import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleMorningGreeting } from '../src/handlers.js';
import { generateDailyQuestions } from '../src/questions.js';
import { today, shiftDate } from '../src/utils.js';
import { callbacks, fixture } from './webhook-fixture.mjs';

const entry = (f, date, content, userId = 100) => f.db.prepare(
  'INSERT INTO entries (user_id, date, content) VALUES (?, ?, ?)'
).run(userId, date, content);
const legacyQuestion = (f, date, question, asked, userId = 100) => f.db.prepare(
  'INSERT INTO daily_questions (user_id, date, question, asked) VALUES (?, ?, ?, ?)'
).run(userId, date, question, asked);
const history = f => f.db.prepare('SELECT date, question, asked FROM daily_questions WHERE user_id = 100 ORDER BY id').all();
const reflection = text => ({ kind: 'reflection', text });
const followUp = (text, source_date, evidence, deadline) => ({ kind: 'follow_up', text, source_date, evidence, deadline });
const reply = (...questions) => JSON.stringify({ questions });

// Real SQL and webhook routing; DeepSeek and Telegram are stubbed.
test('/question and its refresh button regenerate from current diary, not either kind of legacy row', async t => {
  const date = today();
  const yesterday = shiftDate(date, -1);
  const evidence = '明天交插画稿，还有最后一页没画完。';
  const statusUpdate = '补记：插画稿已经交了，和编辑确认已验收。';
  const q1 = '最后一页你最想画出什么气氛？';
  const q2 = '今天你想给哪件小事留出一段不被打断的时间？';
  let count = 0;
  const f = fixture(t, { aiReply: () => ++count === 1
    ? reply(followUp(q1, yesterday, evidence, date))
    : reply(reflection(q1.replace('？', '?')), reflection('已经问过的老问题?'), reflection(q2)) });
  entry(f, yesterday, evidence);
  legacyQuestion(f, yesterday, '已经问过的老问题？', 1);
  legacyQuestion(f, date, '同一天旧版留下的待发问题？', 0);
  legacyQuestion(f, date, '其他用户的私有问题？', 1, 200);

  await f.send('/question');
  assert.ok(f.telegramCalls.at(-1).text.includes(q1));
  const firstPrompt = f.otherAiCalls[0].messages[1].content;
  assert.ok(firstPrompt.includes(`现在是 ${date}`));
  assert.ok(firstPrompt.includes('同一天旧版留下的待发问题？'));
  assert.ok(!firstPrompt.includes('其他用户的私有问题？'));
  assert.equal(history(f).at(-1).asked, 1);

  entry(f, date, `早上还在画插画稿。\n${'很长的日记。'.repeat(900)}\n${statusUpdate}`);
  await f.click('question');
  const lastMessage = f.telegramCalls.at(-1).text;
  assert.ok(lastMessage.includes(q2));
  assert.ok(!lastMessage.includes(q1));
  assert.equal(count, 2);
  const latestPrompt = f.otherAiCalls.at(-1).messages[1].content;
  assert.ok(latestPrompt.includes(q1));
  assert.ok(latestPrompt.indexOf(evidence) < latestPrompt.indexOf(statusUpdate));
  assert.ok(latestPrompt.includes(statusUpdate), 'the tail of the latest diary must not be truncated');
  assert.deepEqual(history(f).map(row => [row.question, row.asked]), [
    ['已经问过的老问题？', 1], ['同一天旧版留下的待发问题？', 0], [q1, 1], [q2, 1],
  ]);
});

test('follow-ups require current, verifiable evidence and cannot have passed deadlines', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-07T04:30:00Z') });
  const date = today();
  const yesterday = shiftDate(date, -1);
  const older = shiftDate(date, -7);
  const upcoming = shiftDate(date, 1);
  const expired = '今天要交材料。';
  const ongoing = '租房还没定，这两天继续看房。';
  const oldNote = '还在准备线下课程。';
  const valid = '下一次看房，你最想留意哪个以前没注意的细节？';
  const f = fixture(t, { aiReply: () => reply(
    followUp('材料交得怎么样？', yesterday, expired, yesterday),
    followUp('上午的报名报上了吗？', date, ongoing, `${date} 09:00`),
    followUp('线下课程准备得怎么样？', older, oldNote, null),
    followUp('何时开工作室？', date, '这句不在日记里', null),
    followUp('要怎么开始收拾？', date, ongoing),
    followUp('周末要去看房吗？', date, ongoing, '2026-02-30'),
    followUp('日程怎么样？', upcoming, '尚未到今天的记录。', null),
    followUp(valid, date, ongoing, `${date} 18:00`),
    reflection(valid.replace('？', '?')),
  ) });
  entry(f, date, ongoing);
  entry(f, yesterday, expired);
  entry(f, older, oldNote);
  entry(f, upcoming, '尚未到今天的记录。');
  entry(f, shiftDate(date, -14), '不在近期范围的记录。');
  const generated = await generateDailyQuestions(f.env, 100);
  assert.deepEqual(generated.questions, [valid]);
  assert.deepEqual(generated.contextDates, [older, yesterday, date]);
  assert.equal(history(f).length, 0, 'generation alone does not mean the question was shown');
});

test('manual and scheduled morning questions both become history, including across linked chats', async t => {
  const [q1, q2, q3] = [
    '今天你想留意哪个新的生活细节？', '有什么小决定想留给今天的自己？', '今天你想试着用哪个不同的方式放松？',
  ];
  let count = 0;
  const f = fixture(t, { aiReply: () => ++count === 1
    ? reply(reflection(q1), reflection(q2))
    : reply(reflection(q2), reflection(q3)) });
  entry(f, today(), '最近我在记录日常里观察到的小变化。');
  await f.send('/morning');
  assert.ok(f.telegramCalls.at(-1).text.includes(q1));
  assert.ok(f.telegramCalls.at(-1).text.includes(q2));
  f.db.prepare('INSERT INTO account_links (alias_id, owner_id) VALUES (?, ?)').run(200, 100);

  const { sent, questionsGenerated } = await (await handleMorningGreeting(f.env)).json();
  assert.equal(sent, 1);
  assert.equal(questionsGenerated, 1);
  const scheduled = f.telegramCalls.slice(-2);
  assert.deepEqual(scheduled.map(call => call.chat_id), [100, 200]);
  assert.ok(scheduled.every(call => call.text.includes(q3) && !call.text.includes(q2)));
  assert.deepEqual(history(f).map(row => [row.question, row.asked]), [[q1, 1], [q2, 1], [q3, 1]]);
});

test('no suitable questions or no recent diary leaves a greeting or a write invitation, not old questions', async t => {
  const f = fixture(t, { aiReply: () => reply() });
  const date = today();
  legacyQuestion(f, date, '过期的行程怎么样了？', 0);
  await f.send('/question');
  assert.equal(f.otherAiCalls.length, 0);
  assert.match(f.telegramCalls.at(-1).text, /没找到适合现在的提问/);
  entry(f, date, '前面记的事都办完了，结果也写过了。');
  await f.send('/question');
  assert.match(f.telegramCalls.at(-1).text, /没找到适合现在的提问/);
  await f.send('/morning');
  const morning = f.telegramCalls.at(-1);
  assert.ok(!morning.text.includes('今天的提问'));
  assert.ok(!morning.text.includes('过期的行程'));
  assert.ok(!callbacks(morning).includes('question'));
  assert.equal(history(f).length, 1);
});

test('an undelivered question is not marked as asked', async t => {
  const question = '今天你想慢下来看看什么？';
  const f = fixture(t, { aiReply: () => reply(reflection(question)) });
  entry(f, today(), '最近想多散散步。');
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url.endsWith('/editMessageText') && JSON.parse(options.body).text.includes(question)) {
      return Response.json({ ok: false, description: 'simulated delivery failure' });
    }
    return originalFetch(url, options);
  });
  await f.send('/question');
  assert.equal(history(f).length, 0);
});
