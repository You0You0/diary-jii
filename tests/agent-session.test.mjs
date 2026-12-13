import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, callbacks } from './webhook-fixture.mjs';

const textSentToAgent = call => call.messages.at(-1).content;
const routeCards = calls => calls.filter(reply => callbacks(reply).some(callback => callback.startsWith('route_agent_')));

test('ordinary text, even a question, defaults to diary without an intent-classification call', async t => {
  const f = fixture(t);
  await f.send('/start');
  assert.ok(f.telegramCalls.some(reply => callbacks(reply).includes('agent_session_start')));
  await f.send('我是不是该换工作了？');
  assert.match(f.diary(), /我是不是该换工作了？/);
  assert.equal(f.agentCalls.length + f.otherAiCalls.length, 0);
  assert.equal(f.mode(), undefined);
});

test('one button opens Agent for multiple turns; each turn renews the deadline; return switches back', async t => {
  const f = fixture(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  await f.click('agent_session_start');
  assert.ok(f.telegramCalls.some(reply => reply.text?.includes('问答中')));
  assert.equal(Number(f.mode()), clock + 600_000);

  clock += 540_000;
  await f.send('帮我查最近工作压力');
  assert.equal(Number(f.mode()), clock + 600_000);
  clock += 540_000;
  await f.send('从哪天开始的？');
  assert.deepEqual(f.agentCalls.map(textSentToAgent), ['帮我查最近工作压力', '从哪天开始的？']);
  assert.deepEqual(f.agentCalls[1].messages.slice(-3).map(message => message.role), ['user', 'assistant', 'user']);
  const finalReply = f.telegramCalls.findLast(reply => reply.text === '收到问题。');
  assert.ok(callbacks(finalReply).includes('agent_session_end'));
  assert.equal(f.diary(), '');

  await f.click('agent_session_end');
  assert.equal(f.mode(), undefined);
  await f.send('下班了，想做饭。');
  assert.match(f.diary(), /下班了，想做饭。/);
  assert.equal(f.agentCalls.length, 2);
});

test('expired turns wait for a choice, and continuing processes the original message once', async t => {
  const f = fixture(t);
  await f.click('agent_session_start');
  f.expire();
  await f.send('那上周呢？');
  const card = routeCards(f.telegramCalls).at(-1);
  const [agent, diary] = callbacks(card);
  assert.ok(card.text.includes('那上周呢？'));
  assert.equal(f.diary(), '');
  assert.equal(f.agentCalls.length, 0);

  await f.click(agent, { from: 200 });
  await f.click(diary, { chat: 999 });
  assert.equal(f.pending()[0].status, 'pending');
  await Promise.all([f.click(agent), f.click(agent)]);
  await f.click(diary);
  assert.deepEqual(f.agentCalls.map(textSentToAgent), ['那上周呢？']);
  assert.equal(f.diary(), '');
  assert.ok(Number(f.mode()) > Date.now());
  assert.equal(f.pending()[0].tool_args, '{}');
});

test('choosing diary after expiry saves that exact message once and returns to diary', async t => {
  const f = fixture(t);
  await f.click('agent_session_start');
  f.expire();
  const original = '我想明天试试 <新办法>\n第二行不能丢。';
  await f.send(original, { messageId: 42 });
  await f.send(original, { messageId: 42 }); // Simulate webhook redelivery before a choice.
  assert.equal(f.pending().length, 1);
  const card = routeCards(f.telegramCalls).at(-1);
  assert.ok(card.text.includes('&lt;新办法&gt;'));
  const [agent, diary] = callbacks(card);
  assert.equal(f.diary(), '');
  await Promise.all([f.click(diary), f.click(diary)]);
  await f.click(agent);
  assert.ok(f.diary().endsWith(original));
  assert.equal(f.diary().split(original).length, 2);
  assert.equal(f.agentCalls.length, 0);
  assert.equal(f.mode(), undefined);
});

test('an old unanswered choice card cannot route a message', async t => {
  const f = fixture(t);
  await f.click('agent_session_start');
  f.expire();
  await f.send('留到明天再说');
  const buttons = callbacks(routeCards(f.telegramCalls).at(-1));
  f.db.prepare("UPDATE agent_pending SET created_at = datetime('now', '-2 day')").run();
  await f.click(buttons[0]);
  await f.click(buttons[1]);
  assert.equal(f.diary(), '');
  assert.equal(f.agentCalls.length, 0);
  assert.ok(f.telegramCalls.at(-1).text.includes('选择卡已过期'));
});

test('a direct /agent command and Agent server failures never fall back to diary', async t => {
  const f = fixture(t, { aiStatus: 503 });
  await f.send('/agent\n帮我总结上周');
  await f.send('继续看看前天');
  assert.deepEqual(f.agentCalls.map(textSentToAgent), ['帮我总结上周', '继续看看前天']);
  assert.equal(f.otherAiCalls.length, 0);
  assert.equal(f.diary(), '');
  assert.ok(f.telegramCalls.at(-1).text.includes('没有写进日记'));
});

test('Agent mode stays in its own chat, and files in that mode are not auto-saved', async t => {
  const f = fixture(t);
  await f.click('agent_session_start');
  await f.media();
  assert.ok(f.telegramCalls.at(-1).text.includes('附件未保存'));
  assert.equal(f.diary(), '');
  await f.send('我在另一个聊天写日记。', { chat: 120 });
  assert.match(f.diary(), /我在另一个聊天写日记/);
  await f.send('继续看工作');
  assert.deepEqual(f.agentCalls.map(textSentToAgent), ['继续看工作']);
});

test('/chat remains separate, and one explicit Agent question does not discard the diary session', async t => {
  const f = fixture(t);
  await f.click('agent_session_start');
  await f.send('/chat');
  assert.equal(f.mode(), undefined);
  const id = f.db.prepare('SELECT id FROM diary_sessions').get().id;
  await f.click('agent_session_start');
  assert.ok(f.telegramCalls.at(-1).text.includes('对话式日记还没结束'));
  assert.equal(f.mode(), undefined);
  await f.send('/agent 查一下上周的日记');
  assert.deepEqual(f.agentCalls.map(textSentToAgent), ['查一下上周的日记']);
  assert.equal(f.db.prepare('SELECT id FROM diary_sessions').get().id, id);
  assert.equal(f.mode(), undefined);
  await f.send('今天在路上遇到了朋友');
  const turns = f.db.prepare('SELECT content FROM diary_chat_messages WHERE session_id = ?').all(id).map(row => row.content);
  assert.ok(turns.includes('今天在路上遇到了朋友'));
  assert.equal(f.diary(), '');
  await f.send('/cancel');
  assert.equal(f.db.prepare('SELECT id FROM diary_sessions').get(), undefined);
});

test('an unreadable routing state fails closed instead of writing a question into the diary', async t => {
  const f = fixture(t);
  await f.click('agent_session_start');
  f.db.exec('DROP TABLE user_preferences');
  await f.send('再查一下细节');
  assert.equal(f.diary(), '');
  assert.equal(f.agentCalls.length, 0);
  assert.ok(f.telegramCalls.at(-1).text.includes('没有自动存成日记'));
});
