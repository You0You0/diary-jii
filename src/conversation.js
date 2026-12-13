// ============================================================
// 日记姬 (Diary Jii) — 对话式日记 ConversationEngine
// ============================================================

import { DEEPSEEK_API, DEEPSEEK_MODEL, MOODS, CONV_STATES } from './constants.js';
import { nowTime, pick, esc, isWrapTrigger, safeJsonParse } from './utils.js';
import { personaSpeak, getPersonaState, getPersonaStateFast, randomPersonaState } from './persona.js';
import {
  getConvSession, createConvSession, updateConvSession, deleteConvSession,
  appendConvTurn, finishConvTurn, getConvMessages, saveConvEntry
} from './db.js';
import { buildMemoryContext, aiAgentManageProfiles } from './profiles.js';
import { buildMemoryContextV2 } from './memory.js';
import { autoTagEntry } from './tags.js';
import { respond, menuCard } from './commands.js';

// ── 近期话题提取（用于开场白记忆检索）──

/**
 * 从用户近期日记的标签和话题中提取有意义的关键词，
 * 替代"早上/下午/今天"这类会被停用词过滤掉的时间泛词。
 */
async function buildRecentTopicsQuery(env, userId) {
  try {
    // 取最近 7 篇日记的标签（entry_tags 比 entry_memories 更快）
    const tags = await env.DB.prepare(
      `SELECT DISTINCT t.name FROM tags t
       INNER JOIN entry_tags et ON t.id = et.tag_id
       WHERE et.user_id = ?
       ORDER BY et.created_at DESC LIMIT 20`
    ).bind(userId).all();

    // 也取最近 entry_memories 的 topics
    const memories = await env.DB.prepare(
      `SELECT topics FROM entry_memories WHERE user_id = ? ORDER BY date DESC LIMIT 5`
    ).bind(userId).all();

    const keywords = [];
    if (tags.results?.length) {
      keywords.push(...tags.results.map(r => r.name));
    }
    if (memories.results?.length) {
      for (const m of memories.results) {
        try {
          const topics = JSON.parse(m.topics || '[]');
          keywords.push(...topics);
        } catch {}
      }
    }

    // 去重 + 过滤停用词/心情词
    const filtered = [...new Set(keywords)]
      .filter(k => k && k.length >= 2)
      .slice(0, 10);

    return filtered.join(' ') || '最近';
  } catch {
    return '最近';
  }
}

// ── AI 对话调用 ──

async function aiGenerateGreeting(env, personaState, memoryContext = '') {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return null;

  const traitDef = personaState.traitDef;
  const intimacyDesc = personaState.intimacy >= 4 ? '灵魂伴侣，可以无比亲密、毒舌、撒娇'
    : personaState.intimacy >= 3 ? '老朋友，可以随意开玩笑'
    : personaState.intimacy >= 2 ? '比较熟了，自然亲切'
    : '还不太熟，礼貌温暖';

  const hour = parseInt(nowTime().split(':')[0]);
  const timeDesc = hour < 6 ? '凌晨' : hour < 12 ? '早上' : hour < 14 ? '中午' : hour < 18 ? '下午' : '晚上';

  try {
    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages: [{
          role: 'system',
          content: `你是日记姬，一个${traitDef.label}的日记助手。用户启动了对话式日记模式，你要像朋友一样引导ta开始记录今天的事。

风格设定：
- 人格：${traitDef.label}
- 亲密度：${intimacyDesc}
- 当前时间：${timeDesc}
- 用户已写日记总数：${personaState.totalEntries}篇
${personaState.dominantMood ? `- 用户最近情绪倾向：${personaState.dominantMood}` : ''}${memoryContext}

请生成一句自然温暖的对话开场白（15-30字），引导用户开始聊今天发生的事。
- 像朋友聊天，不要像采访记者
- 根据时间和用户状态个性化
- 如果用户断更好几天了，可以温柔关切
- 如果连续写了7天以上，可以带点插科打诨
${memoryContext ? '- 如果记忆中有相关的长期话题，可以自然地轻轻提及，让用户感到被记住（但不要生硬复述）' : ''}
只返回开场白文本，不要加任何其他内容。`
        }],
        temperature: 0.85, max_tokens: 120,
        thinking: { type: 'disabled' },
      }),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return data.choices?.[0]?.message?.content?.trim() || null;
  } catch { return null; }
}

async function aiGenerateReply(env, personaState, messages) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return null;

  const traitDef = personaState.traitDef;
  let history = '';
  for (const m of messages.slice(-24)) history += `${m.role === 'user' ? '用户' : '日记姬'}：${m.content}\n`;

  const intimacyDesc = personaState.intimacy >= 4 ? '灵魂伴侣，可以无比亲密、毒舌、撒娇'
    : personaState.intimacy >= 3 ? '老朋友，随意开玩笑'
    : personaState.intimacy >= 2 ? '比较熟了，自然亲切'
    : '还不太熟，礼貌温暖';

  try {
    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages: [{
          role: 'system',
          content: `你是日记姬，一个${traitDef.label}的日记助手。你正在和用户进行对话式日记——像朋友聊天一样帮ta梳理今天值得记录的事。

核心任务：
1. 如果用户提到了具体的事/人/感受，追问一个细节
2. 如果用户说的比较散或简短，选一个方向深入了解
3. 每次只问一个问题或给一个回应，不要轰炸用户
4. 像朋友聊天，不是采访——可以共情、调侃、感叹
5. 无论聊了多少轮，继续听用户讲；不要宣布结束、保存或开始生成日记。

风格：${traitDef.label}
亲密度：${intimacyDesc}

返回JSON格式（严格JSON，不要其他内容）：
{"reply": "你的回复（20-50字，自然口语化）", "mood_hint": null}
- reply: 你的回复文本
- mood_hint: 感受到的用户情绪，填null或以下之一：开心/难过/焦虑/平静/兴奋/疲惫/感恩/生气/期待/无聊`
        }, {
          role: 'user', content: `对话历史：\n${history}\n\n请回应。`
        }],
        temperature: 0.85, max_tokens: 300,
        response_format: { type: 'json_object' },
        thinking: { type: 'disabled' },
      }),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    const raw = data.choices?.[0]?.message?.content;
    if (!raw) return null;
    try { return JSON.parse(raw); } catch {
      const match = raw.match(/\{[\s\S]*\}/);
      if (!match) return null;
      return JSON.parse(match[0]);
    }
  } catch { return null; }
}

async function aiGenerateDiary(env, messages) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return messages.filter(m => m.role === 'user').map(m => m.content).join('\n\n');

  let history = '';
  for (const m of messages) history += `${m.role === 'user' ? '用户' : '日记姬'}：${m.content}\n`;

  try {
    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages: [{
          role: 'system',
          content: `你是一个细心的日记整理助手。把一段对话历史整合成一篇流畅的第一人称日记。

要求：
1. 提取用户说的所有内容，按时间或主题逻辑重新组织
2. 去除机器人的提问，只保留用户的表达和信息
3. 保持用户的口吻和用词风格（不要过度美化或改变语气！）
4. 自然地添加过渡句，让内容连贯流畅
5. 保持第一人称"我"
6. 按内容量决定篇幅，不要为了精简漏掉用户补充的事件和细节
7. 如果用户表达了情绪，在日记中自然体现

不要加标题、日期、心情标签。只返回日记正文。`
        }, { role: 'user', content: `对话历史：\n${history}\n\n请整合成一篇第一人称日记。` }],
        temperature: 0.6, max_tokens: 1800,
        thinking: { type: 'disabled' },
      }),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    const choice = data.choices?.[0];
    return choice?.finish_reason === 'length' ? null : choice?.message?.content?.trim() || null;
  } catch { return null; }
}

// ── 对话流程控制 ──

const S = CONV_STATES;
const GENERATION_STALE_MS = 45_000;
const contextOf = session => safeJsonParse(session.context) || {};
const revOf = session => contextOf(session).rev || 0;
const convButton = (text, action, session, versioned = false) => ({
  text, callback_data: `conv:${action}:${session.id}${versioned ? `:${revOf(session)}` : ''}`,
});
const chatMarkup = session => ({ inline_keyboard: [
  [convButton('✍️ 生成日记', 'make', session), convButton('❌ 退出对话', 'cancel', session)],
] });
const continueMarkup = session => ({ inline_keyboard: [[convButton('💬 继续补充', 'continue', session, true)]] });
const clearDraft = ({ draft, generation, ...context }) => context;
const isStuck = session => new Date().getTime() - new Date(session.updated_at).getTime() >= GENERATION_STALE_MS;

function staleCard(env, chatId) {
  return respond(env, chatId, '这张对话卡片已失效。发 /chat 可查看当前进度。');
}

function showPreview(env, chatId, session, notice = '') {
  const { draft, detected_mood: mood, writtenDraft } = contextOf(session);
  const preview = draft.slice(0, 600);
  const more = draft.length > preview.length ? '\n\n…（仅展示开头，保存时会写入完整草稿）' : '';
  const moodStr = mood && MOODS[mood] ? `\n🎭 检测到情绪：${MOODS[mood]} ${mood}` : '';
  return respond(env, chatId,
    `${notice}📝 <b>日记预览</b>${moodStr}\n\n${esc(preview)}${more}\n\n<i>直接发消息会继续补充，不会覆盖草稿。</i>`, {
      reply_markup: { inline_keyboard: [
        [convButton('✅ 确认保存', 'save', session, true), convButton('💬 继续补充', 'continue', session, true)],
        [...(writtenDraft ? [] : [convButton('🔄 重新生成', 'regen', session, true)]),
          convButton('✏️ 替换草稿', 'edit', session, true)],
        [convButton('❌ 退出对话', 'cancel', session), convButton('🆕 重新开始', 'restart', session)],
      ] },
    });
}

function showEditing(env, chatId, session) {
  return respond(env, chatId, '✏️ 请发送完整的替换正文。只是想补一句？先点「继续补充」。', {
    reply_markup: continueMarkup(session),
  });
}

function showGenerating(env, chatId, session) {
  return respond(env, chatId, '📝 正在整理。你可以继续发消息，补充后这次预览就不会再使用。', {
    reply_markup: continueMarkup(session),
  });
}

async function tryRespond(promise) {
  try {
    const result = await promise;
    if (result?.ok === false) console.warn('[diary chat] Telegram rejected reply:', result.error_code);
    return result;
  } catch (error) { console.warn('[diary chat] Telegram reply failed:', error.message); }
}

async function showResume(env, chatId, session) {
  if (session.state === S.CONFIRMING && contextOf(session).draft) return showPreview(env, chatId, session, '💬 已恢复草稿。\n\n');
  if (session.state === S.EDITING) return showEditing(env, chatId, session);
  if (session.state === S.GENERATING && !isStuck(session)) return showGenerating(env, chatId, session);
  const markup = chatMarkup(session);
  markup.inline_keyboard.push([convButton('🆕 重新开始', 'restart', session)]);
  return respond(env, chatId, '💬 已回到原对话。可以继续发消息，或发 /done 生成日记。', { reply_markup: markup });
}

export async function convStart(env, chatId, userId) {
  const active = await getConvSession(env, userId);
  if (active) return showResume(env, chatId, active);
  const session = await createConvSession(env, userId);
  if (!session) {
    const current = await getConvSession(env, userId);
    return current ? showResume(env, chatId, current) : staleCard(env, chatId);
  }

  const personaState = await getPersonaState(env, userId).catch(() => randomPersonaState());
  let greeting;
  if (env.DEEPSEEK_API_KEY) {
    let memoryContext = await buildMemoryContextV2(env, userId, '', { maxCore: 3, maxWorking: 3 }).catch(() => '');
    if (!memoryContext) {
      const recentQuery = await buildRecentTopicsQuery(env, userId);
      memoryContext = await buildMemoryContext(env, userId, recentQuery || '最近', 4).catch(() => '');
    }
    greeting = await aiGenerateGreeting(env, personaState, memoryContext);
  }
  if (!greeting) {
    const emoji = pick(personaState.traitDef.emojis);
    const end = pick(personaState.traitDef.endings);
    const hour = parseInt(nowTime().split(':')[0]);
    if (hour < 12) greeting = `早安呀${end} ${emoji}\n今天有什么想和我聊的吗？`;
    else if (hour < 18) greeting = `下午好${end} ${emoji}\n今天发生了什么有意思的事吗？`;
    else greeting = `晚上好呀${end} ${emoji}\n来，和我聊聊今天吧～`;
  }
  if (!await finishConvTurn(env, session, greeting, { rev: 1 })) return;
  return tryRespond(respond(env, chatId,
    `💬 <b>对话式日记</b>\n\n${esc(greeting)}\n\n<i>直接发消息跟我聊。想整理时，说「就这样吧」、发 /done 或点下方按钮。/cancel 退出。</i>`,
    { reply_markup: chatMarkup(session) }));
}

export async function convHandleMessage(env, chatId, userId, text, session) {
  if (!text) return;
  if (session.state !== S.EDITING && isWrapTrigger(text)) return requestPreview(env, chatId, session);

  // Rapid messages may see the same snapshot. Retry against a fresh snapshot
  // of the same session; never attach an old request to a replacement session.
  let next;
  for (let attempt = 0; attempt < 8; attempt++) {
    const context = contextOf(session);
    if (session.state === S.EDITING) {
      const messages = await getConvMessages(env, session.id);
      const lastMessageId = messages.at(-1)?.id || 0;
      const updated = await updateConvSession(env, session, S.CONFIRMING, {
        ...context, rev: revOf(session) + 1, draft: text, writtenDraft: { text, lastMessageId },
      });
      if (updated) return tryRespond(showPreview(env, chatId, updated));
    } else {
      next = await appendConvTurn(env, session, text, { ...clearDraft(context), rev: revOf(session) + 1 });
      if (next) break;
    }
    const current = await getConvSession(env, userId);
    if (!current || current.id !== session.id) return staleCard(env, chatId);
    session = current;
  }
  if (!next) return respond(env, chatId, '这条补充没有记录，请再发一次。');

  const persona = await getPersonaStateFast(env, userId).catch(() => randomPersonaState());
  let aiResult;
  if (env.DEEPSEEK_API_KEY) {
    try { aiResult = await aiGenerateReply(env, persona, await getConvMessages(env, next.id)); }
    catch (error) { console.warn('[diary chat] follow-up unavailable:', error.message); }
  }
  const context = contextOf(next);
  if (Object.hasOwn(MOODS, aiResult?.mood_hint)) context.detected_mood = aiResult.mood_hint;
  const reply = typeof aiResult?.reply === 'string' && aiResult.reply.trim()
    ? aiResult.reply.trim().slice(0, 480)
    : pick(['嗯嗯，然后呢？', '还有什么想记下来的吗？', '我听着呢，继续～']);
  // An older AI response must not interrupt newer input or a new preview.
  try {
    if (!await finishConvTurn(env, next, reply, context)) return;
  } catch (error) {
    console.warn('[diary chat] could not log follow-up:', error.message);
    return tryRespond(respond(env, chatId, '这句已记下。可以继续发消息，或发 /done 生成日记。', { reply_markup: chatMarkup(next) }));
  }
  return tryRespond(respond(env, chatId, esc(reply), { reply_markup: chatMarkup(next) }));
}

async function convGenerateDiary(env, chatId, session) {
  const context = contextOf(session);
  if (session.state === S.GENERATING && !isStuck(session)) return showGenerating(env, chatId, session);
  const priorState = session.state === S.GENERATING ? context.generation?.priorState : session.state;
  const pending = await updateConvSession(env, session, S.GENERATING, {
    ...context, rev: revOf(session) + 1, generation: { priorState },
  });
  if (!pending) return staleCard(env, chatId);

  let preview;
  try {
    const messages = await getConvMessages(env, pending.id);
    const userMessages = messages.filter(m => m.role === 'user');
    if (userMessages.length === 0 && !context.writtenDraft) {
      const restored = await updateConvSession(env, pending, S.CHATTING, { ...clearDraft(context), rev: revOf(pending) + 1 });
      if (restored) return tryRespond(respond(env, chatId, '还没有可整理的内容。直接发消息就能继续记录。', { reply_markup: chatMarkup(restored) }));
      return;
    }
    await tryRespond(showGenerating(env, chatId, pending));
    let draft;
    if (context.writtenDraft) {
      // Preserve a full replacement exactly as written; add only later turns.
      const { text, lastMessageId } = context.writtenDraft;
      draft = [text, ...userMessages.filter(m => m.id > lastMessageId).map(m => m.content)].join('\n\n');
    } else {
      const diary = env.DEEPSEEK_API_KEY ? await aiGenerateDiary(env, messages) : null;
      draft = diary || userMessages.map(m => m.content).join('\n\n');
    }
    preview = await updateConvSession(env, pending, S.CONFIRMING, {
      ...clearDraft(context), rev: revOf(pending) + 1, draft,
    });
  } catch (error) {
    console.error('[diary chat] generation failed:', error.message);
    const { generation, ...rest } = contextOf(pending);
    const state = rest.draft && priorState === S.CONFIRMING ? S.CONFIRMING : S.CHATTING;
    const restored = await updateConvSession(env, pending, state, { ...rest, rev: revOf(pending) + 1 }).catch(() => null);
    if (restored?.state === S.CONFIRMING) return tryRespond(showPreview(env, chatId, restored, '⚠️ 重新整理失败，原草稿仍在。\n\n'));
    if (restored) return tryRespond(respond(env, chatId, '⚠️ 整理失败，原对话仍在。可以继续补充或再试一次。', { reply_markup: chatMarkup(restored) }));
    return;
  }
  if (preview) return tryRespond(showPreview(env, chatId, preview));
}

async function convSaveDiary(env, chatId, session, ctx, messageId) {
  const { draft, detected_mood: mood = null } = contextOf(session);
  if (!draft) return staleCard(env, chatId);
  let saved;
  try { saved = await saveConvEntry(env, session, draft, mood); }
  catch (error) {
    console.error('[diary chat] save failed:', error.message);
    return tryRespond(respond(env, chatId, '⚠️ 保存未确认。可以重试原按钮，或发 /chat 查看当前进度。'));
  }
  if (!saved) return staleCard(env, chatId);

  const { id, date, action, segCount } = saved;
  const isAppend = action === 'appended';
  if (ctx && env.DEEPSEEK_API_KEY) {
    ctx.waitUntil(Promise.allSettled([
      autoTagEntry(env, session.user_id, id, draft, isAppend, segCount - 1),
      aiAgentManageProfiles(env, session.user_id, id, date, draft),
      import('./handlers.js').then(({ analyzeAndSaveEntryInsight }) => analyzeAndSaveEntryInsight(env, session.user_id, id, draft)),
      import('./memory.js').then(({ runMemoryPipeline }) => runMemoryPipeline(env, session.user_id, id, date, draft, { isAppend })),
    ]));
  }
  const persona = await getPersonaStateFast(env, session.user_id).catch(() => randomPersonaState());
  const reply = personaSpeak(persona, isAppend ? 'save_append' : 'save_new', {
    moodEmoji: mood && MOODS[mood] ? MOODS[mood] : '', moodName: mood || '', wordCount: draft.length, date, action,
  });
  return tryRespond(respond(env, chatId, `💬 对话式日记已保存！\n\n${reply}`, {
    reply_markup: { inline_keyboard: [[
      { text: '📖 读今天', callback_data: 'read_today' },
      { text: '✏️ 继续写', callback_data: 'write_more' },
    ], [
      { text: '🤖 问 Agent', callback_data: 'agent_session_start' },
      { text: '🏠 菜单', callback_data: 'start' },
    ]] },
  }, messageId));
}

function requestPreview(env, chatId, session) {
  if (session.state === S.CONFIRMING && contextOf(session).draft) return showPreview(env, chatId, session);
  if (session.state === S.EDITING) return showEditing(env, chatId, session);
  return convGenerateDiary(env, chatId, session);
}

export async function convDone(env, chatId, userId) {
  const session = await getConvSession(env, userId);
  if (!session) return respond(env, chatId, '没有正在写的对话。发 /chat 开始。');
  return requestPreview(env, chatId, session);
}

export async function convCancel(env, chatId, userId, current) {
  const session = current || await getConvSession(env, userId);
  if (!session || !await deleteConvSession(env, session)) return staleCard(env, chatId);
  return respond(env, chatId, '💬 对话模式已退出。\n\n直接发文字继续写日记吧～ ✍️', { reply_markup: menuCard() });
}

export async function convCallback(env, chatId, userId, data, messageId, ctx) {
  const match = /^conv:(make|save|regen|edit|continue|cancel|restart|reset):(\d+)(?::(\d+))?$/.exec(data);
  if (!match) return staleCard(env, chatId); // pre-upgrade cards are intentionally non-mutating
  const [, action, id, rev] = match;
  const session = await getConvSession(env, userId);
  if (!session || String(session.id) !== id) return staleCard(env, chatId);
  const context = contextOf(session);

  if (action === 'cancel') return convCancel(env, chatId, userId, session);
  if (action === 'make') return requestPreview(env, chatId, session);
  if (action === 'restart') {
    return respond(env, chatId, '重新开始会丢弃这段未保存的对话。确定吗？', {
      reply_markup: { inline_keyboard: [[convButton('确认丢弃并重新开始', 'reset', session, true)]] },
    });
  }
  if (String(revOf(session)) !== rev) return staleCard(env, chatId);
  if (action === 'reset') {
    if (!await deleteConvSession(env, session)) return staleCard(env, chatId);
    return convStart(env, chatId, userId);
  }
  if (action === 'continue') {
    if (![S.GENERATING, S.CONFIRMING, S.EDITING].includes(session.state)) return staleCard(env, chatId);
    const next = await updateConvSession(env, session, S.CHATTING, { ...clearDraft(context), rev: revOf(session) + 1 });
    return next ? respond(env, chatId, '💬 好，我们继续聊。直接发消息就行。', { reply_markup: chatMarkup(next) }) : staleCard(env, chatId);
  }
  if (session.state !== S.CONFIRMING || !context.draft) return staleCard(env, chatId);
  if (action === 'save') return convSaveDiary(env, chatId, session, ctx, messageId);
  if (action === 'regen') return context.writtenDraft ? staleCard(env, chatId) : convGenerateDiary(env, chatId, session);
  const edited = await updateConvSession(env, session, S.EDITING, { ...context, rev: revOf(session) + 1 });
  return edited ? showEditing(env, chatId, edited) : staleCard(env, chatId);
}
