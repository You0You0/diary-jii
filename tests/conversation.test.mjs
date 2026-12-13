import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, callbacks } from './webhook-fixture.mjs';

// Use the real webhook route, SQL schema and transactional batches for the diary flow.
const chatSession = f => f.db.prepare('SELECT * FROM diary_sessions').get();
const chatDraft = f => JSON.parse(chatSession(f).context).draft;
const userTurns = f => f.db.prepare("SELECT content FROM diary_chat_messages WHERE role = 'user' ORDER BY id").all().map(row => row.content);
const chatButton = (f, action) => {
  const prefix = `conv:${action}:`;
  const button = f.telegramCalls.flatMap(callbacks).findLast(value => value.startsWith(prefix));
  assert.ok(button, `Missing ${action} button`);
  return button;
};
const firstTurn = '今天在路上遇到了老朋友。';
const supplement = '晚上我们又约了下次见面的时间。';

function diaryFixture(t, options) {
  const f = fixture(t, options);
  if (!options) delete f.env.DEEPSEEK_API_KEY;
  return f;
}

test('diary keeps all short, negated, and ordinary keyword replies beyond eight turns', async t => {
  const f = diaryFixture(t);
  await f.send('/chat');
  const turns = ['嗯', '好', '会议结束后我去吃饭', '不要结束，我还没说完', '我帮同事保存了一份文件', '取消', '下雨', '到家', '还有一件事', '先这样想着，明天再决定'];
  for (const turn of turns) {
    await f.send(turn);
    assert.equal(chatSession(f).state, 'chatting');
  }
  assert.deepEqual(userTurns(f), turns);
  assert.equal(chatSession(f).round, turns.length);
  assert.equal(chatDraft(f), undefined);
  assert.equal(f.diary(), '');
});

test('even a model requesting should_wrap cannot generate a diary; only an explicit command can', async t => {
  const f = diaryFixture(t, { aiReply: body => body.response_format
    ? JSON.stringify({ reply: '还有呢？', should_wrap: true }) : 'AI 文本' });
  await f.send('/chat');
  await f.send(firstTurn);
  assert.equal(chatSession(f).state, 'chatting');
  assert.equal(f.otherAiCalls.length, 2);
  assert.doesNotMatch(f.otherAiCalls.at(-1).messages[0].content, /should_wrap|超过5轮/);
  await f.send('/done');
  assert.equal(chatSession(f).state, 'confirming');
  assert.equal(f.otherAiCalls.length, 3);
  assert.deepEqual(userTurns(f), [firstTurn]);
});

test('preview never interprets an ordinary reply as a save or as replacement', async t => {
  const f = diaryFixture(t);
  await f.send('/chat');
  await f.send(firstTurn);
  await f.send('就这样吧！');
  const oldSave = chatButton(f, 'save');
  assert.equal(chatDraft(f), firstTurn);
  await f.send('嗯');
  assert.equal(chatSession(f).state, 'chatting');
  assert.deepEqual(userTurns(f), [firstTurn, '嗯']);
  assert.equal(chatDraft(f), undefined);
  await f.send(supplement);
  await f.click(chatButton(f, 'make'));
  assert.equal(chatDraft(f), [firstTurn, '嗯', supplement].join('\n\n'));
  await f.click(oldSave);
  assert.equal(f.diary(), '');
  assert.equal(chatSession(f).state, 'confirming');
  await f.click(chatButton(f, 'continue'));
  assert.equal(chatSession(f).state, 'chatting');
  assert.equal(userTurns(f).length, 3);
});

test('explicit replace enters edit mode and old preview cannot save the replacement', async t => {
  const f = diaryFixture(t);
  await f.send('/chat');
  await f.send(firstTurn);
  await f.send('/done');
  const oldSave = chatButton(f, 'save');
  await f.click(chatButton(f, 'edit'));
  assert.equal(chatSession(f).state, 'editing');
  const replacement = '我手动写的整篇正文。';
  await f.send(replacement);
  assert.equal(chatSession(f).state, 'confirming');
  assert.equal(chatDraft(f), replacement);
  assert.deepEqual(userTurns(f), [firstTurn]);
  await f.click(oldSave);
  assert.equal(f.diary(), '');
  await f.click(chatButton(f, 'save'));
  assert.ok(f.diary().endsWith(replacement));
});

test('/chat resumes text and drafts; restart requires confirmation; old and pre-upgrade cards are inert', async t => {
  const f = diaryFixture(t);
  await f.send('/chat');
  const first = chatSession(f).id;
  const oldCancel = chatButton(f, 'cancel');
  await f.send(firstTurn);
  await f.send('/chat');
  assert.equal(chatSession(f).id, first);
  assert.deepEqual(userTurns(f), [firstTurn]);
  await f.send('/done');
  await f.send('/chat');
  assert.equal(chatSession(f).id, first);
  assert.equal(chatDraft(f), firstTurn);
  await f.click(chatButton(f, 'restart'));
  assert.equal(chatDraft(f), firstTurn);
  await f.click(chatButton(f, 'reset'));
  assert.notEqual(chatSession(f).id, first);
  assert.deepEqual(userTurns(f), []);
  await f.click(oldCancel);
  await f.click('conv_cancel');
  await f.click('conv_save');
  assert.ok(chatSession(f));
  assert.equal(chatSession(f).state, 'greeting');
  assert.equal(f.diary(), '');
});

test('generating with no content does not exit and a stale generation does not block /done', async t => {
  const f = diaryFixture(t);
  await f.send('/chat');
  const first = chatSession(f).id;
  await f.send('/done');
  assert.equal(chatSession(f).id, first);
  assert.equal(chatSession(f).state, 'chatting');
  await f.send(firstTurn);
  f.db.exec("UPDATE diary_sessions SET state = 'generating', updated_at = '2020-01-01T00:00:00.000Z'");
  await f.send('/done');
  assert.equal(chatSession(f).state, 'confirming');
  assert.equal(chatDraft(f), firstTurn);
});

test('supplement during generation invalidates the in-flight preview and is included on retry', { timeout: 3000 }, async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let count = 0;
  let latestPrompt;
  const f = diaryFixture(t, { aiReply: async body => {
    if (body.response_format) return JSON.stringify({ reply: '我听着呢。' });
    if (!body.messages[0].content.includes('第一人称日记')) return '你好！';
    latestPrompt = body.messages.at(-1).content;
    if (++count === 1) {
      started.resolve();
      await release.promise;
      return '旧的预览';
    }
    return '含补充的新预览';
  } });
  await f.send('/chat');
  await f.send(firstTurn);
  const pending = f.send('/done');
  await started.promise;
  try {
    assert.equal(chatSession(f).state, 'generating');
    await Promise.all([f.send(supplement), f.send('补充的第二句。')]);
    assert.equal(userTurns(f).length, 3);
  } finally {
    release.resolve();
    await pending;
  }
  assert.equal(chatSession(f).state, 'chatting');
  assert.equal(chatDraft(f), undefined);
  await f.send('/done');
  assert.ok(latestPrompt.includes(supplement) && latestPrompt.includes('补充的第二句。'));
  assert.equal(chatDraft(f), '含补充的新预览');
});

test('failed save rolls back and preserves the draft; concurrent save retries append exactly once', async t => {
  const f = diaryFixture(t);
  await f.send('这是之前写的正文。');
  await f.send('/chat');
  await f.send(firstTurn);
  await f.send('/done');
  const save = chatButton(f, 'save');
  // Fail after the entry write: both the append and session close must roll back.
  f.db.exec("CREATE TRIGGER block_close BEFORE DELETE ON diary_sessions BEGIN SELECT RAISE(ABORT, 'test failure'); END");
  await f.click(save);
  assert.equal(chatSession(f).state, 'confirming');
  assert.equal(chatDraft(f), firstTurn);
  assert.ok(!f.diary().includes(firstTurn));
  assert.match(f.telegramCalls.at(-1).text, /可以重试/);
  f.db.exec('DROP TRIGGER block_close');
  await Promise.all([f.click(save), f.click(save)]);
  assert.equal(f.diary().split(firstTurn).length, 2);
  assert.ok(f.diary().includes('这是之前写的正文。'));
  assert.equal(chatSession(f), undefined);
  assert.deepEqual(userTurns(f), []);
});

test('supplementing an explicitly replaced draft preserves the handwritten text verbatim', async t => {
  const f = diaryFixture(t);
  await f.send('/chat');
  await f.send(firstTurn);
  await f.send('/done');
  await f.click(chatButton(f, 'edit'));
  const replacement = '这才是我想留下的正文。';
  await f.send(replacement);
  await f.send(supplement);
  await f.send('/done');
  assert.equal(chatDraft(f), [replacement, supplement].join('\n\n'));
  await f.click(chatButton(f, 'save'));
  assert.ok(f.diary().endsWith([replacement, supplement].join('\n\n')));
  assert.ok(!f.diary().includes(firstTurn));
});
