import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DEEPSEEK_API } from '../src/constants.js';
import { handleWebhook } from '../src/handlers.js';
import { aiAgentManageProfiles } from '../src/profiles.js';

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const date = '2026-12-07';
const owner = 101;
const otherUser = 102;
const chatId = 9001;

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  t.after(() => db.close());
  // D1 wrapper executes the production SQL against an in-memory SQLite database.
  const DB = {
    prepare(sql) {
      const statement = db.prepare(sql);
      function bind(...args) {
        return {
          bind,
          async first() { return statement.get(...args) ?? null; },
          async all() { return { results: statement.all(...args) }; },
          async run() { return { meta: statement.run(...args) }; },
        };
      }
      return bind();
    },
  };
  const env = { DB, DEEPSEEK_API_KEY: 'fake-key', BOT_TOKEN: 'fake-token', ALLOWED_USERS: `${owner},${otherUser}` };
  return {
    db, env,
    addProfile(name, userId = owner) {
      return db.prepare('INSERT INTO person_profiles (user_id, name, first_seen, last_seen) VALUES (?, ?, ?, ?)')
        .run(userId, name, date, date).lastInsertRowid;
    },
    names(userId = owner) {
      return db.prepare('SELECT name FROM person_profiles WHERE user_id = ? ORDER BY id').all(userId).map(row => row.name);
    },
  };
}

const modelMessage = message => Response.json({ choices: [{ message }] });
const modelJson = object => modelMessage({ content: JSON.stringify(object) });

const falsePositives = [
  '最近在公司和家来回跑。',
  '要提交证明才能免考。',
  '长沙准备降温了。',
];

test('valid empty people result never creates a profile for the former regex false positives', async t => {
  const { env, names } = fixture(t);
  const inputs = [];
  t.mock.method(globalThis, 'fetch', async (_url, req) => {
    inputs.push(JSON.parse(req.body).messages[1].content);
    return modelJson({ people: [] });
  });
  for (const [i, text] of falsePositives.entries()) {
    await aiAgentManageProfiles(env, owner, i + 1, date, text);
    assert.deepEqual(names(), []);
    assert.ok(inputs[i].includes(text));
  }
});

test('no key, network or HTTP failure, and invalid responses do not create profiles', async t => {
  const { env, names } = fixture(t);
  const outcomes = [
    () => new Response('', { status: 503 }),
    () => { throw new Error('simulated network error'); },
    () => modelMessage({ content: '' }),
    () => modelMessage({ content: 'not JSON' }),
    () => modelJson({}),
    () => modelJson({ people: { action: 'create', name: '家来回跑' } }),
    () => modelJson({ people: [{ action: 'create', name: '家来回跑', aliases: 'wrong type' }] }),
  ];
  const mock = t.mock.method(globalThis, 'fetch', async () => outcomes.shift()());
  await aiAgentManageProfiles({ ...env, DEEPSEEK_API_KEY: undefined }, owner, 1, date, falsePositives[0]);
  assert.equal(mock.mock.callCount(), 0);
  while (outcomes.length) {
    await aiAgentManageProfiles(env, owner, 1, date, falsePositives[0]);
    assert.deepEqual(names(), []);
  }
});

test('valid names come from AI, and update/merge of a missing target cannot create a profile', async t => {
  const { db, env, names } = fixture(t);
  const outcomes = [
    { people: [{ action: 'create', name: '李明', interaction: { summary: '一起吃饭', mood: '开心' } }, { action: 'create', name: 'Alice' }] },
    { people: [{ action: 'update', name: '李明' }, { action: 'update', name: '不存在的档案' }, { action: 'merge', name: '李小明', merge_from: '不存在的旧档案' }] },
  ];
  t.mock.method(globalThis, 'fetch', async () => modelJson(outcomes.shift()));
  await aiAgentManageProfiles(env, owner, 1, date, '我和李明一起吃饭，遇到了 Alice。');
  await aiAgentManageProfiles(env, owner, 2, date, '李明说下周再见。');
  assert.deepEqual(names(), ['李明', 'Alice']);
  const profile = db.prepare("SELECT mention_count, interactions FROM person_profiles WHERE name = '李明'").get();
  assert.equal(profile.mention_count, 2);
  assert.equal(JSON.parse(profile.interactions)[0].date, date);
});

function mockAgent(t, name, reason = '') {
  const telegram = [];
  const aiRequests = [];
  t.mock.method(globalThis, 'fetch', async (url, req) => {
    const body = JSON.parse(req.body);
    if (url === DEEPSEEK_API) {
      aiRequests.push(body);
      assert.ok(body.tools, 'explicit Agent session must bypass intent classification');
      if (body.messages.some(msg => msg.role === 'tool')) return modelMessage({ content: '请核对操作。' });
      return modelMessage({ tool_calls: [{
        id: 'call_delete', type: 'function',
        function: { name: 'delete_person_profile', arguments: JSON.stringify({ name, reason }) },
      }] });
    }
    assert.ok(url.startsWith('https://api.telegram.org/'));
    telegram.push({ method: url.split('/').at(-1), ...body });
    return Response.json({ ok: true, result: { message_id: telegram.length } });
  });
  return { telegram, aiRequests };
}

async function requestDelete(env, name) {
  await click(env, 'agent_session_start');
  return handleWebhook(env, {
    message: { message_id: 1, chat: { id: chatId }, from: { id: owner }, text: `帮我删除「${name}」这个人物档案` },
  });
}

const click = (env, data, userId = owner, targetChat = chatId) => handleWebhook(env, {
  callback_query: { id: 'callback', data, from: { id: userId }, message: { chat: { id: targetChat }, message_id: 2 } },
});

const pendingActions = db => db.prepare('SELECT * FROM agent_pending').all();
const approvalCard = telegram => telegram.find(msg => msg.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith('agent_appr_'));

test('natural-language delete shows an exact confirmation, then deletes only that profile once', async t => {
  const { db, env, names, addProfile } = fixture(t);
  const name = '家来回跑';
  const profileId = addProfile(name);
  addProfile('李明');
  addProfile(name, otherUser);
  const entry = db.prepare('INSERT INTO entries (date, user_id, content) VALUES (?, ?, ?)').run(date, owner, '原始日记');
  db.prepare('INSERT INTO entry_memories (entry_id, user_id, date, facts) VALUES (?, ?, ?, ?)')
    .run(entry.lastInsertRowid, owner, date, '["原始记忆"]');
  const { telegram, aiRequests } = mockAgent(t, name, '<误识别>');
  await requestDelete(env, name);
  assert.equal(aiRequests.length, 2);
  assert.ok(aiRequests[0].tools.some(tool => tool.function.name === 'delete_person_profile'));
  assert.match(aiRequests[0].messages[0].content, /删除人物档案/);
  const card = approvalCard(telegram);
  assert.ok(card);
  assert.match(card.text, /<b>家来回跑<\/b>/);
  assert.match(card.text, /&lt;误识别&gt;/);
  const approve = card.reply_markup.inline_keyboard[0][0].callback_data;
  assert.equal(JSON.parse(pendingActions(db)[0].tool_args).profile_id, profileId);
  assert.deepEqual(names(), [name, '李明']);

  await click(env, approve, otherUser);
  await click(env, approve, owner, chatId + 1);
  assert.deepEqual(names(), [name, '李明']);
  assert.equal(pendingActions(db)[0].status, 'pending');

  await Promise.all([click(env, approve), click(env, approve)]);
  assert.deepEqual(names(), ['李明']);
  assert.deepEqual(names(otherUser), [name]);
  assert.equal(pendingActions(db)[0].status, 'approved');
  assert.equal(telegram.filter(msg => msg.text?.includes('操作完成')).length, 1);
  assert.equal(db.prepare('SELECT content FROM entries').get().content, '原始日记');
  assert.equal(db.prepare('SELECT facts FROM entry_memories').get().facts, '["原始记忆"]');
});

test('denying a delete leaves the profile unchanged', async t => {
  const { db, env, names, addProfile } = fixture(t);
  addProfile('长沙');
  const { telegram } = mockAgent(t, '长沙');
  await requestDelete(env, '长沙');
  await click(env, approvalCard(telegram).reply_markup.inline_keyboard[0][1].callback_data);
  assert.deepEqual(names(), ['长沙']);
  assert.equal(pendingActions(db)[0].status, 'denied');
  assert.ok(telegram.some(msg => msg.text?.includes('操作已取消')));
});

test('missing exact match never offers a delete confirmation for a similar profile', async t => {
  const { db, env, names, addProfile } = fixture(t);
  addProfile('李明');
  const { telegram, aiRequests } = mockAgent(t, '李');
  await requestDelete(env, '李');
  assert.equal(approvalCard(telegram), undefined);
  assert.deepEqual(pendingActions(db), []);
  assert.deepEqual(names(), ['李明']);
  assert.match(aiRequests.at(-1).messages.at(-1).content, /未找到名称完全匹配的档案/);
});

test('a pending delete cannot delete a replacement with the same name', async t => {
  const { db, env, names, addProfile } = fixture(t);
  const name = '明才能免';
  const id = addProfile(name);
  const { telegram } = mockAgent(t, name);
  await requestDelete(env, name);
  db.prepare('DELETE FROM person_profiles WHERE id = ?').run(id);
  assert.notEqual(addProfile(name), id);
  await click(env, approvalCard(telegram).reply_markup.inline_keyboard[0][0].callback_data);
  assert.deepEqual(names(), [name]);
  assert.equal(pendingActions(db)[0].status, 'denied');
  assert.ok(telegram.some(msg => msg.text?.includes('操作失败')));
});
