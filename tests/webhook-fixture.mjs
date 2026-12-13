import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { DEEPSEEK_API } from '../src/constants.js';
import { handleWebhook } from '../src/handlers.js';

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const userId = 100;
const chatId = 110;
const modeKey = `agent_session:${chatId}`;

export function fixture(t, { aiStatus = 200, aiReply } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(schema);
  t.after(() => db.close());
  const env = {
    ALLOWED_USERS: `${userId},200`, BOT_TOKEN: 'fake', DEEPSEEK_API_KEY: 'fake',
    DB: {
      async batch(statements) {
        db.exec('BEGIN');
        try {
          const results = statements.map(stmt => stmt.execute());
          db.exec('COMMIT');
          return results;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
      prepare(sql) {
        const statement = db.prepare(sql);
        function bind(...args) {
          return {
            bind,
            async first() { return statement.get(...args) ?? null; },
            async all() { return { results: statement.all(...args) }; },
            async run() { return { meta: statement.run(...args) }; },
            execute() {
              if (!statement.columns().length) return { results: [], meta: statement.run(...args) };
              const results = statement.all(...args);
              return { results, meta: db.prepare('SELECT changes() AS changes').get() };
            },
          };
        }
        return bind();
      },
    },
  };
  const agentCalls = [];
  const otherAiCalls = [];
  const telegramCalls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    if (url === DEEPSEEK_API) {
      (body.tools ? agentCalls : otherAiCalls).push(body);
      if (aiStatus !== 200) return new Response('', { status: aiStatus });
      const content = aiReply ? await aiReply(body) : '收到问题。';
      return Response.json({ choices: [{ message: { content } }] });
    }
    assert.ok(url.startsWith('https://api.telegram.org/'));
    telegramCalls.push({ method: url.split('/').at(-1), ...body });
    return Response.json({ ok: true, result: { message_id: telegramCalls.length + 500 } });
  });

  let nextId = 1;
  return {
    db, env, agentCalls, otherAiCalls, telegramCalls,
    send(text, { chat = chatId, from = userId, messageId = nextId++ } = {}) {
      return handleWebhook(env, { message: { text, chat: { id: chat }, from: { id: from }, message_id: messageId } });
    },
    media({ chat = chatId } = {}) {
      return handleWebhook(env, { message: {
        photo: [{ file_id: 'photo' }], chat: { id: chat }, from: { id: userId }, message_id: nextId++,
      } });
    },
    click(data, { chat = chatId, from = userId } = {}) {
      const id = String(nextId++);
      return handleWebhook(env, { callback_query: {
        id, data, from: { id: from }, message: { chat: { id: chat }, message_id: 410 },
      } });
    },
    mode() {
      return db.prepare('SELECT value FROM user_preferences WHERE key = ? AND user_id = ?').get(modeKey, userId)?.value;
    },
    expire() { db.prepare("UPDATE user_preferences SET value = '1' WHERE key = ? AND user_id = ?").run(modeKey, userId); },
    diary() { return db.prepare('SELECT content FROM entries ORDER BY id').all().map(row => row.content).join('\n'); },
    pending() { return db.prepare('SELECT * FROM agent_pending').all(); },
  };
}

export const callbacks = response => response.reply_markup?.inline_keyboard?.flat().map(button => button.callback_data) || [];
