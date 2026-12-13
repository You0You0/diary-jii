// ============================================================
// 日记姬 (Diary Jii) — 消息/回调/Cron/Setup 事件处理器
// ============================================================

import { MAX_TG_MSG_LEN, MOODS, MEDIA_LABELS } from './constants.js';
import { today, nowTime, shiftMonth, esc, pick } from './utils.js';
import { markdownToHtml } from './markdown.js';
import { personaSpeak, getPersonaState, getPersonaStateFast, randomPersonaState } from './persona.js';
import { aiGenerateReminder } from './ai.js';
import { autoTagEntry } from './tags.js';
import { extractMemories, aiAgentManageProfiles } from './profiles.js';
import { runMemoryPipeline } from './memory.js';
import { fmtMonthHeader } from './format.js';
import { getConvSession, resolveOwnerId, createBindCode, redeemBindCode, listLinkedAccounts, unlinkAccount, getNotifyChatIds } from './db.js';
import { checkRate } from './ratelimit.js';
import { convStart, convHandleMessage, convDone, convCancel, convCallback } from './conversation.js';
import { cmdNovel, novelShowStyles, novelShowRanges, novelGenerate } from './novel.js';
import { generateDailyQuestions, rememberAskedQuestions } from './questions.js';
import { analyzeSingleEntry, inferMoodFromEmotions } from './insights.js';
import { agentRun, agentContinueAfterConfirm } from './agent.js';
import {
  AGENT_SESSION_MINUTES, agentSessionMarkup, readAgentSession, openAgentSession, extendAgentSession,
  closeAgentSession, queueExpiredAgentMessage, claimExpiredAgentMessage,
} from './agent_session.js';
import { describeTelegramImage, pickVisionFileId } from './vision.js';
import {
  getEntry, saveEntry, getAllUsers, hasEntryForDate, exportEntries,
  getTagNameById, toggleEntryTag, saveEntryInsight, saveEntryMedia, updateEntryMediaDesc,
} from './db.js';
import {
  cmdStart, cmdRead, cmdSearch, cmdList, cmdStats, cmdExport, cmdMoods,
  cmdAnalyze, cmdInsights, handleInsightPublish, handleInsightRefresh,
  cmdTags, cmdTagSearch, cmdTagManage, cmdPeople, cmdPerson, cmdQuestion,
  cmdMedia, respond, menuCard,
} from './commands.js';

// ── Telegram API ──

async function tg(env, method, body = {}) {
  const token = env.BOT_TOKEN;
  if (!token) throw new Error('BOT_TOKEN not set');
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return resp.json();
}

// ── 日记写入 ──

export async function handleDiaryEntry(env, chatId, userId, text, ctx) {
  let mood = null;
  let content = text.trim();
  const firstWord = content.split(/[\s　]+/)[0];
  if (MOODS[firstWord] !== undefined) {
    mood = firstWord;
    content = content.slice(firstWord.length).trim();
  }
  if (!content) {
    const msState = randomPersonaState();
    if (mood) {
      return respond(env, chatId,
        personaSpeak(msState, 'mood_selected', { mood, moodEmoji: MOODS[mood] })
      );
    }
    return respond(env, chatId, personaSpeak(msState, 'write_prompt'));
  }

  // 安全：服务器端内容长度上限（约 5 万中文字符），防止存储膨胀
  const MAX_CONTENT_LENGTH = 50000;
  if (content.length > MAX_CONTENT_LENGTH) {
    content = content.slice(0, MAX_CONTENT_LENGTH) + '\n\n[...内容过长已截断]';
  }

  const result = await saveEntry(env, userId, content, mood);
  const hasAI = !!env.DEEPSEEK_API_KEY;
  console.log(`[handleDiaryEntry] entry=${result.id} action=${result.action} hasAI=${hasAI} hasCtx=${!!ctx} content_len=${content.length}`);

  const personaState = await getPersonaStateFast(env, userId);
  let reply = personaSpeak(personaState, result.action === 'appended' ? 'save_append' : 'save_new', {
    moodEmoji: mood ? MOODS[mood] : '',
    moodName: mood || '',
    wordCount: result.length,
    date: today(),
    action: result.action,
  });
  if (hasAI) reply += `\n${personaSpeak(personaState, 'ai_tagging_hint')}`;

  if (result.id) {
    const isAppend = result.action === 'appended';
    let writeSeq = 0;
    if (hasAI && isAppend) {
      // 用 content segment 数量计算 writeSeq（最后一个 segment 的 index），
      // 避免空标签批次跳过编号导致后续标签错位
      writeSeq = (result.segCount ?? 0) - 1;
    }
    if (hasAI && ctx) {
      ctx.waitUntil(autoTagEntry(env, userId, result.id, content, isAppend, writeSeq));
    }
    if (ctx) {
      ctx.waitUntil(aiAgentManageProfiles(env, userId, result.id, today(), content));
      // 每次写日记后自动进行逐篇心理分析
      if (hasAI) ctx.waitUntil(analyzeAndSaveEntryInsight(env, userId, result.id, content));
      // ── 长期记忆引擎 v2: 提取 → 整合 + 链接 → 演化，必须串行 ──
      if (hasAI) ctx.waitUntil(runMemoryPipeline(env, userId, result.id, today(), content, { isAppend }));
    }
  }

  return respond(env, chatId, reply, {
    reply_markup: {
      inline_keyboard: [[
        { text: '📖 读今天', callback_data: 'read_today' },
        { text: '📊 看统计', callback_data: 'stats_this_month' },
        { text: '✏️ 继续写', callback_data: 'write_more' },
      ], [
        { text: '🤖 问 Agent', callback_data: 'agent_session_start' },
        { text: '🏷️ 标签', callback_data: 'tags' },
        { text: '🏠 菜单', callback_data: 'start' },
      ]],
    },
  });
}

// ── 多媒体日记写入 ──

/** 从 Telegram 消息中提取多媒体信息（photo 取最大尺寸） */
export function pickMediaFromMessage(msg) {
  if (!msg) return null;
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const p = msg.photo[msg.photo.length - 1];
    return { type: 'photo', fileId: p.file_id, fileUniqueId: p.file_unique_id };
  }
  const singles = ['video', 'voice', 'audio', 'document', 'video_note', 'animation', 'sticker'];
  for (const key of singles) {
    const m = msg[key];
    if (m && m.file_id) return { type: key, fileId: m.file_id, fileUniqueId: m.file_unique_id };
  }
  return null;
}

/**
 * 多媒体消息写入日记：
 * - 有 caption → caption 作为日记正文（含心情词解析），媒体归入该 segment
 * - 无 caption → 附加到当天最后一个 segment；当天无日记则以 "[📷 图片]" 占位建篇
 */
export async function handleDiaryMedia(env, chatId, userId, msg, ctx) {
  const media = pickMediaFromMessage(msg);
  if (!media) return respond(env, chatId, personaSpeak(randomPersonaState(), 'non_text'), { reply_markup: menuCard() });
  const label = MEDIA_LABELS[media.type] || { emoji: '📎', label: media.type };

  // caption 即日记正文，首词支持心情标记
  let mood = null;
  let content = (msg.caption || '').trim();
  const firstWord = content.split(/[\s　]+/)[0];
  if (MOODS[firstWord] !== undefined) {
    mood = firstWord;
    content = content.slice(firstWord.length).trim();
  }
  const hasCaption = content.length > 0;
  if (!hasCaption) content = `[${label.emoji} ${label.label}]`;

  const MAX_CONTENT_LENGTH = 50000;
  if (content.length > MAX_CONTENT_LENGTH) {
    content = content.slice(0, MAX_CONTENT_LENGTH) + '\n\n[...内容过长已截断]';
  }

  let result;
  let writeSeq = 0;
  if (hasCaption) {
    // caption 走正常保存/追加流程（与文字日记一致，保证 write_seq 对齐）
    result = await saveEntry(env, userId, content, mood);
    writeSeq = result.segCount != null ? result.segCount - 1 : 0;
    if (result.action === 'created') writeSeq = 0;
  } else {
    const existing = await getEntry(env, userId, today());
    if (existing) {
      // 无 caption：附加到最后一个 segment，不新建 text segment（并发追加时 write_seq 已由 saveEntry 保证）
      result = { action: 'attached', id: existing.id, segCount: existing.content.split(/\n*─{5,}\n*/).length };
      writeSeq = result.segCount - 1;
      if (writeSeq < 0) writeSeq = 0;
      // caption 只有心情词（如"开心"）时，将心情应用到当天日记
      if (mood && existing.mood !== mood) {
        await env.DB.prepare('UPDATE entries SET mood = ? WHERE id = ?').bind(mood, existing.id).run().catch(() => {});
      }
    } else {
      // 当天还没有日记：用占位文本建篇（这样媒体也有归属；mood 从"无caption但有心情词"的场景保留）
      result = await saveEntry(env, userId, content, mood);
      writeSeq = 0;
    }
  }

  const hasAI = !!env.DEEPSEEK_API_KEY;
  const visionFileId = pickVisionFileId(msg, media.type, media.fileId);
  if (result.id) {
    const mediaRowId = await saveEntryMedia(env, {
      entryId: result.id, userId,
      mediaType: media.type, fileId: media.fileId, fileUniqueId: media.fileUniqueId,
      thumbFileId: visionFileId && visionFileId !== media.fileId ? visionFileId : null,
      caption: hasCaption ? content : null,
      writeSeq,
    }).catch(e => { console.error('[handleDiaryMedia] saveEntryMedia error:', e.message); return null; });
    if (mediaRowId && ctx && hasAI) {
      // 多模态：图片/视频封面 → 视觉模型描述 → ai_desc；若当天正文仍是纯占位符，则用描述跑知识管线
      if (visionFileId) {
        ctx.waitUntil((async () => {
          const vres = await describeTelegramImage(env, visionFileId);
          if (vres?.desc) {
            await updateEntryMediaDesc(env, mediaRowId, vres.desc);
            if (!hasCaption) {
              // 只在"当天正文=纯媒体占位"时才用描述构建记忆/标签；否则会覆盖已有文字的记忆
              const entryNow = await getEntry(env, userId, today());
              const segs = (entryNow?.content || '').split(/\n*─{5,}\n*/);
              const placeholderOnly = segs.every(s =>
                /^\[\d{2}:\d{2}\] \[.+\]$/.test(s.trim()) || s.trim() === ''
              );
              if (placeholderOnly) {
                const aiContent = `[${label.emoji} ${label.label}] ${vres.desc}`;
                await runMemoryPipeline(env, userId, result.id, today(), aiContent);
                await aiAgentManageProfiles(env, userId, result.id, today(), aiContent);
                await autoTagEntry(env, userId, result.id, vres.desc, false, writeSeq);
              }
            }
          } else if (vres) {
            console.log(`[vision] skip: ${vres.reason}${vres.format ? ` (${vres.format})` : ''}`);
          }
          console.log(`[vision] entry=${result.id} type=${media.type} desc="${(vres?.desc || '').slice(0, 40)}"`);
        })());
      }
    }
  }

  // 无 caption 时不跑 AI 管线（占位文本无分析价值），有 caption 与文字日记一致
  if (hasCaption && result.id && ctx) {
    const isAppend = result.action === 'appended';
    if (hasAI) ctx.waitUntil(autoTagEntry(env, userId, result.id, content, isAppend, writeSeq));
    ctx.waitUntil(aiAgentManageProfiles(env, userId, result.id, today(), content));
    if (hasAI) ctx.waitUntil(analyzeAndSaveEntryInsight(env, userId, result.id, content));
    if (hasAI) ctx.waitUntil(runMemoryPipeline(env, userId, result.id, today(), content, { isAppend }));
  }
  console.log(`[handleDiaryMedia] entry=${result.id} action=${result.action} type=${media.type} hasCaption=${hasCaption}`);

  const personaState = await getPersonaStateFast(env, userId);
  let reply = personaSpeak(personaState, 'media_saved', {
    mediaEmoji: label.emoji, mediaLabel: label.label,
    moodEmoji: mood ? MOODS[mood] : '', moodName: mood || '',
    date: today(), action: result.action === 'appended' ? 'appended' : (result.action === 'created' ? 'created' : 'attached'),
  });
  if (hasCaption && hasAI) reply += `\n${personaSpeak(personaState, 'ai_tagging_hint')}`;

  return respond(env, chatId, reply, {
    reply_markup: {
      inline_keyboard: [[
        { text: '📖 读今天', callback_data: 'read_today' },
        { text: '📊 看统计', callback_data: 'stats_this_month' },
        { text: '✏️ 继续写', callback_data: 'write_more' },
      ], [
        { text: '📎 查看附件', callback_data: `media_${result.id}_0` },
        { text: '🤖 问 Agent', callback_data: 'agent_session_start' },
        { text: '🏠 菜单', callback_data: 'start' },
      ]],
    },
  });
}

// 按日期查看附件：/media 或 /media YYYY-MM-DD
async function cmdMediaByDate(env, chatId, userId, args) {
  const date = args || today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return respond(env, chatId, '⚠️ 日期格式：<code>YYYY-MM-DD</code>', { reply_markup: menuCard() });
  }
  const entry = await getEntry(env, userId, date);
  if (!entry) {
    return respond(env, chatId, personaSpeak(randomPersonaState(), 'empty_date', { date }), { reply_markup: menuCard() });
  }
  return cmdMedia(env, chatId, userId, entry.id, 0);
}

// ── 普通日记 / 短时 Agent 问答 ──

function routeError(env, chatId) {
  return respond(env, chatId, '⚠️ 暂时无法确定消息去向，请稍后重试。没有自动存成日记。', { reply_markup: menuCard() });
}

async function enterAgentSession(env, chatId, userId, ctx, { text, messageId } = {}) {
  if (!env.DEEPSEEK_API_KEY) {
    return respond(env, chatId, '🤖 智能助手当前不可用。没有写入日记。', { reply_markup: menuCard() }, messageId);
  }
  const diaryChat = await getConvSession(env, userId);
  if (diaryChat && !text) {
    return respond(env, chatId, '💬 对话式日记还没结束。请先保存日记或用 /cancel 退出；也可以用 /agent 加问题临时问一次。', {
      reply_markup: menuCard(),
    }, messageId);
  }
  // /agent 加问题可在 /chat 中临时问一次，不打断原有日记会话。
  if (!diaryChat) await openAgentSession(env, userId, chatId);
  if (text) return agentRun(env, chatId, userId, text, ctx);
  return respond(env, chatId,
    `🤖 <b>问答中</b> · 消息不会写进日记\n\n直接发问题，可以连续追问。${AGENT_SESSION_MINUTES} 分钟没发问题就会暂停。要记日记，点下方按钮。`,
    { reply_markup: agentSessionMarkup() }, messageId);
}

async function returnToDiary(env, chatId, userId, messageId) {
  await closeAgentSession(env, userId, chatId);
  const diaryChat = await getConvSession(env, userId);
  const text = diaryChat
    ? '💬 已退出 Agent，返回未结束的对话式日记。可以继续聊，或用 /cancel 退出。'
    : '✍️ <b>已回到日记</b> · 直接发文字或附件就能记录。';
  return respond(env, chatId, text, { reply_markup: menuCard() }, messageId);
}

async function showExpiredAgentChoice(env, chatId, userId, msg, text) {
  const id = await queueExpiredAgentMessage(env, userId, chatId, msg.message_id, text);
  const preview = text.length > 100 ? text.slice(0, 100) + '…' : text;
  return respond(env, chatId, `⏸️ <b>Agent 问答已暂停</b>\n这条还没有处理：「${esc(preview)}」`, {
    reply_markup: { inline_keyboard: [[
      { text: '🤖 继续问 Agent', callback_data: `route_agent_${id}` },
      { text: '✍️ 存成日记', callback_data: `route_diary_${id}` },
    ]] },
  });
}

async function resolveExpiredAgentChoice(env, chatId, userId, messageId, route, actionId, ctx) {
  if (route === 'agent' && !env.DEEPSEEK_API_KEY) {
    return respond(env, chatId, '🤖 智能助手当前不可用。这条消息未处理，可以稍后再选。');
  }
  const text = await claimExpiredAgentMessage(env, userId, chatId, actionId);
  if (text === null) {
    return respond(env, chatId, '⚠️ 这条消息已处理，或选择卡已过期。');
  }
  if (route === 'agent') {
    await openAgentSession(env, userId, chatId);
    // 更新选择卡，原始用户消息仍保留在聊天记录中。
    await respond(env, chatId, '🤖 <b>已继续问答</b> · 消息不会写进日记。',
      { reply_markup: agentSessionMarkup() }, messageId).catch(() => {});
    return agentRun(env, chatId, userId, text, ctx);
  }
  await closeAgentSession(env, userId, chatId);
  await handleDiaryEntry(env, chatId, userId, text, ctx);
  return respond(env, chatId, '✍️ <b>已按日记处理该消息</b> · 问答模式已退出。', { reply_markup: menuCard() }, messageId);
}

// ── 回调查询 ──

export async function handleCallback(env, cb, ctx) {
  const chatId = cb.message.chat.id;
  const userId = cb.from.id;
  const messageId = cb.message.message_id;
  await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });

  const d = cb.data;
  const routeChoice = /^route_(agent|diary)_(route:-?\d+:\d+)$/.exec(d);
  if (routeChoice) return resolveExpiredAgentChoice(env, chatId, userId, messageId, routeChoice[1], routeChoice[2], ctx);

  // ── 固定回调 ──
  switch (d) {
    case 'start':             return cmdStart(env, chatId, messageId);
    case 'read_today':        return cmdRead(env, chatId, userId, today(), messageId);
    case 'stats_this_month':  return cmdStats(env, chatId, userId, today().slice(0, 7), messageId);
    case 'list_this_month':   return cmdList(env, chatId, userId, today().slice(0, 7), messageId);
    case 'export_this_month': return cmdExport(env, chatId, userId, today().slice(0, 7), messageId);
    case 'moods':             return cmdMoods(env, chatId, messageId);
    case 'tags':              return cmdTags(env, chatId, userId, messageId);
    case 'people_list':       return cmdPeople(env, chatId, userId, messageId);
    case 'analyze':           return cmdAnalyze(env, chatId, userId, '', messageId);
    case 'question':          return cmdQuestion(env, chatId, userId, messageId);
    case 'conv_start': {
      tg(env, 'deleteMessage', { chat_id: chatId, message_id: messageId }).catch(() => {});
      try {
        await closeAgentSession(env, userId, chatId);
        return await convStart(env, chatId, userId);
      } catch (e) { console.error('convStart callback error:', e.message); return respond(env, chatId, '💬 启动对话失败，请稍后重试～', { reply_markup: menuCard() }, messageId); }
    }
    case 'agent_session_start': return enterAgentSession(env, chatId, userId, ctx, { messageId });
    case 'agent_session_end':
    case 'write_more': return returnToDiary(env, chatId, userId, messageId);
    case 'novel_start': return cmdNovel(env, chatId, userId, messageId);
    case 'nov_insufficient': {
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: '📭 日记数量不足，继续写日记积累素材吧 ✍️', show_alert: true });
      return;
    }
  }

  if (d.startsWith('conv:') || /^conv_(generate|save|regenerate|cancel)$/.test(d)) {
    try { return await convCallback(env, chatId, userId, d, messageId, ctx); }
    catch (e) {
      console.error('[diary chat] callback failed:', e.message);
      return respond(env, chatId, '⚠️ 操作未确认，请发 /chat 查看当前进度。');
    }
  }

  // ── 带参数的回调 ──
  if (d.startsWith('read_'))    return cmdRead(env, chatId, userId, d.slice(5), messageId);
  if (d.startsWith('stats_'))   return cmdStats(env, chatId, userId, d.slice(6), messageId);
  if (d.startsWith('list_'))    return cmdList(env, chatId, userId, d.slice(5), messageId);
  if (d.startsWith('analyze_')) return cmdAnalyze(env, chatId, userId, d.slice(8), messageId);

  // ── 心理分析回调 ──
  if (d.startsWith('insight_pub_')) return handleInsightPublish(env, chatId, userId, parseInt(d.slice(13)), messageId, ctx);
  if (d.startsWith('insight_ref_')) {
    const reportId = parseInt(d.slice(12));
    const report = await env.DB.prepare('SELECT * FROM insight_reports WHERE id = ? AND user_id = ?').bind(reportId, userId).first();
    if (!report) return respond(env, chatId, '⚠️ 报告不存在', { reply_markup: menuCard() }, messageId);
    return handleInsightRefresh(env, chatId, userId, reportId, report.scope_start, report.scope_end, messageId, ctx);
  }

  // ── 小说生成回调 ──
  if (d.startsWith('nov_m_')) return novelShowStyles(env, chatId, userId, d.slice(6), messageId);
  if (d.startsWith('nov_s_')) {
    const payload = d.slice(6);
    const lastUnderscore = payload.lastIndexOf('_');
    if (lastUnderscore < 0) return respond(env, chatId, '⚠️ 参数无效', { reply_markup: menuCard() }, messageId);
    return novelShowRanges(env, chatId, userId, payload.slice(0, lastUnderscore), payload.slice(lastUnderscore + 1), messageId);
  }
  if (d.startsWith('nov_r_')) {
    const parts = d.slice(6).split('_');
    if (parts.length < 3) return respond(env, chatId, '⚠️ 参数无效', { reply_markup: menuCard() }, messageId);
    return novelGenerate(env, chatId, userId, parts[0], parts[1], parts[2], messageId);
  }
  if (d.startsWith('mood_')) {
    const mood = d.slice(5);
    const msState = randomPersonaState();
    return respond(env, chatId, personaSpeak(msState, 'mood_selected', { mood, moodEmoji: MOODS[mood] }), { reply_markup: { inline_keyboard: [[{ text: '🏠 菜单', callback_data: 'start' }]] } }, messageId);
  }

  // ── 人物档案 ──
  if (d.startsWith('pp_')) return cmdPerson(env, chatId, userId, d.slice(3), messageId);
  if (d.startsWith('people_p')) return cmdPeople(env, chatId, userId, messageId, parseInt(d.slice(8)));

  // ── 标签回调 ──
  if (d.startsWith('tags_p')) return cmdTags(env, chatId, userId, messageId, parseInt(d.slice(6)));
  if (d.startsWith('tagsearch_p')) {
    const rest = d.slice(11);
    const underscoreIdx = rest.indexOf('_');
    if (underscoreIdx < 0) return respond(env, chatId, '⚠️ 参数无效', { reply_markup: menuCard() }, messageId);
    const page = parseInt(rest.slice(0, underscoreIdx));
    const tagName = decodeURIComponent(rest.slice(underscoreIdx + 1));
    return cmdTagSearch(env, chatId, userId, tagName, messageId, page);
  }
  if (d.startsWith('tag_sid_')) {
    const tagId = parseInt(d.slice(8));
    const name = await getTagNameById(env, tagId);
    if (!name) return respond(env, chatId, '⚠️ 标签不存在', { reply_markup: menuCard() }, messageId);
    return cmdTagSearch(env, chatId, userId, name, messageId);
  }
  if (d.startsWith('tag_search_')) return cmdTagSearch(env, chatId, userId, decodeURIComponent(d.slice(11)), messageId);
  if (d.startsWith('tag_mgr_')) return cmdTagManage(env, chatId, userId, parseInt(d.slice(8)), messageId);
  if (d.startsWith('tag_tgl_')) {
    const rest = d.slice(8);
    const underscoreIdx = rest.indexOf('_');
    if (underscoreIdx < 0) return respond(env, chatId, '⚠️ 操作无效', { reply_markup: menuCard() }, messageId);
    const entryId = parseInt(rest.slice(0, underscoreIdx));
    const tagId = parseInt(rest.slice(underscoreIdx + 1));
    const tagName = await getTagNameById(env, tagId);
    if (!tagName) return respond(env, chatId, '⚠️ 标签不存在', { reply_markup: menuCard() }, messageId);
    const result = await toggleEntryTag(env, entryId, userId, tagName);
    if (result.action === 'no_tag') return respond(env, chatId, `⚠️ 标签 "#${esc(tagName)}" 不存在`, { reply_markup: menuCard() }, messageId);
    await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: result.action === 'added' ? `✅ 已添加 #${tagName}` : `❌ 已移除 #${tagName}` });
    return cmdTagManage(env, chatId, userId, entryId, messageId);
  }
  if (d.startsWith('tag_toggle_')) {
    const rest = d.slice(11);
    const underscoreIdx = rest.indexOf('_');
    if (underscoreIdx < 0) return respond(env, chatId, '⚠️ 操作无效', { reply_markup: menuCard() }, messageId);
    const entryId = parseInt(rest.slice(0, underscoreIdx));
    const tagName = decodeURIComponent(rest.slice(underscoreIdx + 1));
    const result = await toggleEntryTag(env, entryId, userId, tagName);
    if (result.action === 'no_tag') return respond(env, chatId, `⚠️ 标签 "#${esc(tagName)}" 不存在`, { reply_markup: menuCard() }, messageId);
    await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: result.action === 'added' ? `✅ 已添加 #${tagName}` : `❌ 已移除 #${tagName}` });
    return cmdTagManage(env, chatId, userId, entryId, messageId);
  }

  // ── 多媒体附件查看 ──
  // 格式1: media_<entryId>_<offset>          → 全部附件（旧格式，兼容）
  // 格式2: media_<entryId>_<writeSeq>_<offset> → 仅该段附件（深链翻页）
  if (d.startsWith('media_')) {
    const parts = d.slice(6).split('_');
    if (parts.length >= 2) {
      const entryId = parseInt(parts[0]);
      if (parts.length >= 3) {
        const writeSeq = parseInt(parts[1]) || 0;
        const offset = parseInt(parts[2]) || 0;
        return cmdMedia(env, chatId, userId, entryId, offset, messageId, writeSeq);
      }
      const offset = parseInt(parts[1]) || 0;
      return cmdMedia(env, chatId, userId, entryId, offset, messageId);
    }
    return respond(env, chatId, '⚠️ 参数无效', { reply_markup: menuCard() }, messageId);
  }

  // ── Agent 写操作审批回调 ──
  if (d.startsWith('agent_appr_')) {
    const actionId = d.slice(11);
    return agentContinueAfterConfirm(env, chatId, userId, actionId, true, ctx);
  }
  if (d.startsWith('agent_deny_')) {
    const actionId = d.slice(11);
    return agentContinueAfterConfirm(env, chatId, userId, actionId, false, ctx);
  }

  return respond(env, chatId, '⚠️ 操作已过期\n请重新发送 /start', { reply_markup: menuCard() }, messageId);
}

// ── 消息路由 ──

export function isAllowedUser(env, userId) {
  const list = (env.ALLOWED_USERS || '').trim();
  if (!list) return false;  // 安全：未配置白名单时拒绝所有人
  const ids = list.split(',').map(s => s.trim()).filter(Boolean);
  return ids.includes(String(userId));
}

// ── 多账号绑定 ──

async function cmdBindRedeem(env, chatId, tgId, code) {
  if (!checkRate(`bind:${tgId}`, 5, 10 * 60 * 1000).allowed) {
    return respond(env, chatId, '⚠️ 尝试次数过多，请 10 分钟后再试');
  }
  const r = await redeemBindCode(env, code, tgId);
  if (r.ok) {
    return respond(env, chatId, '✅ <b>绑定成功！</b>\n\n这个账号现在和主账号共用同一份日记数据，可以直接开始使用了～', { reply_markup: menuCard() });
  }
  const msg = {
    invalid: '⚠️ 绑定码无效或已过期，请在旧账号重新发送 /bind 获取',
    self: '⚠️ 不能把账号绑定到自己',
    has_entries: '⚠️ 这个账号下已经有自己的日记，绑定会让它们无法访问，已拒绝',
  }[r.reason] || '⚠️ 绑定失败';
  return respond(env, chatId, msg);
}

async function cmdBind(env, chatId, userId) {
  const code = await createBindCode(env, userId);
  return respond(env, chatId,
    `🔗 <b>绑定新账号</b>\n\n在新账号里对本 Bot 发送：\n<code>/bind ${code}</code>\n\n绑定码 10 分钟内有效，只能用一次。\n绑定后新账号与本账号共用同一份日记。`);
}

async function cmdAccounts(env, chatId, userId) {
  const list = await listLinkedAccounts(env, userId);
  if (!list.length) return respond(env, chatId, '🔗 还没有绑定其他账号。发送 /bind 开始绑定', { reply_markup: menuCard() });
  const lines = list.map(a => `• <code>${a.alias_id}</code>（${esc(a.created_at)}）`).join('\n');
  return respond(env, chatId, `🔗 <b>已绑定账号</b>\n\n${lines}\n\n解绑：<code>/unbind 账号ID</code>`, { reply_markup: menuCard() });
}

async function cmdUnbind(env, chatId, userId, args) {
  if (!/^\d+$/.test(args)) return respond(env, chatId, '⚠️ 用法：<code>/unbind 账号ID</code>（ID 见 /accounts）');
  const ok = await unlinkAccount(env, userId, args);
  return respond(env, chatId, ok ? '✅ 已解绑，该账号将无法再访问这份日记' : '⚠️ 没找到这个绑定账号');
}

export async function handleWebhook(env, update, ctx) {
  const requesterId = update.callback_query?.from?.id
    ?? update.message?.from?.id
    ?? update.inline_query?.from?.id;
  if (requesterId) {
    const ownerId = await resolveOwnerId(env, requesterId);
    const linked = String(ownerId) !== String(requesterId);
    if (!isAllowedUser(env, linked ? ownerId : requesterId)) {
      // 未授权账号只放行 "/bind 绑定码"
      const m = (update.message?.text || '').trim().match(/^\/bind(?:@\w+)?\s+(\S+)$/i);
      if (m && !linked) return cmdBindRedeem(env, update.message.chat.id, requesterId, m[1]);
      console.log(`[whitelist] blocked user ${requesterId}`);
      return;
    }
    // 已绑定账号：把身份换成主账号，后续所有逻辑都读写主账号数据（chat.id 不变，回复仍发到当前账号）
    if (linked) {
      if (update.callback_query) update.callback_query.from = { ...update.callback_query.from, id: ownerId };
      if (update.message) update.message.from = { ...update.message.from, id: ownerId };
    }
  }

  if (update.callback_query) return handleCallback(env, update.callback_query, ctx);

  if (update.message && update.message.text) {
    const msg = update.message;
    const chatId = msg.chat.id;
    const userId = msg.from.id;
    const text = msg.text.trim();

    if (text.startsWith('/')) {
      const space = text.search(/\s/);
      const cmdPart = space > 0 ? text.slice(0, space) : text;
      const args = space > 0 ? text.slice(space + 1).trim() : '';
      const command = cmdPart.split('@')[0].toLowerCase();

      switch (command) {
        case '/start':
        case '/help': {
          tg(env, 'deleteMessage', { chat_id: chatId, message_id: msg.message_id }).catch(() => {});
          // t.me 深度链接：/start att_<entryId>_<writeSeq> → 只发送该段的附件
          if (args.startsWith('att_')) {
            const parts = args.split('_');
            if (parts.length === 3) {
              const dcEntryId = parseInt(parts[1]);
              const dcWriteSeq = parseInt(parts[2]) || 0;
              if (dcEntryId) return cmdMedia(env, chatId, userId, dcEntryId, 0, null, dcWriteSeq);
            }
          }
          return cmdStart(env, chatId);
        }
        case '/read':    return cmdRead(env, chatId, userId, args);
        case '/media':   return cmdMediaByDate(env, chatId, userId, args);
        case '/search':  return cmdSearch(env, chatId, userId, args);
        case '/list':    return cmdList(env, chatId, userId, args);
        case '/stats':   return cmdStats(env, chatId, userId, args);
        case '/export':  return cmdExport(env, chatId, userId, args);
        case '/moods':   return cmdMoods(env, chatId);
        case '/tags':    return cmdTags(env, chatId, userId);
        case '/tag':     return cmdTagSearch(env, chatId, userId, args);
        case '/people':  return cmdPeople(env, chatId, userId);
        case '/person':  return cmdPerson(env, chatId, userId, args);
        case '/analyze':  return cmdAnalyze(env, chatId, userId, args);
        case '/insights': return cmdInsights(env, chatId, userId, args, null, ctx);
        case '/question': return cmdQuestion(env, chatId, userId);
        case '/morning':
          tg(env, 'deleteMessage', { chat_id: chatId, message_id: msg.message_id }).catch(() => {});
          return handleMorningGreetingForUser(env, chatId, userId);
        case '/chat':
          tg(env, 'deleteMessage', { chat_id: chatId, message_id: msg.message_id }).catch(() => {});
          try {
            await closeAgentSession(env, userId, chatId);
            return await convStart(env, chatId, userId);
          } catch (e) { console.error('convStart error:', e.message); return respond(env, chatId, '💬 对话模式启动失败，请稍后再试～', { reply_markup: menuCard() }); }
        case '/done':
          return convDone(env, chatId, userId);
        case '/novel':
          tg(env, 'deleteMessage', { chat_id: chatId, message_id: msg.message_id }).catch(() => {});
          return cmdNovel(env, chatId, userId);
        case '/agent':
          return enterAgentSession(env, chatId, userId, ctx, { text: args });
        case '/cancel':
          if ((await readAgentSession(env, userId, chatId)).mode !== 'diary') return returnToDiary(env, chatId, userId);
          return convCancel(env, chatId, userId);
        case '/bind':
          tg(env, 'deleteMessage', { chat_id: chatId, message_id: msg.message_id }).catch(() => {});
          return args ? cmdBindRedeem(env, chatId, userId, args.split(/\s+/)[0]) : cmdBind(env, chatId, userId);
        case '/accounts': return cmdAccounts(env, chatId, userId);
        case '/unbind':   return cmdUnbind(env, chatId, userId, args);
        default:
          const ucState = randomPersonaState();
          return respond(env, chatId, personaSpeak(ucState, 'unknown_command'), { reply_markup: menuCard() });
      }
    }

    let agentSession;
    try { agentSession = await readAgentSession(env, userId, chatId); }
    catch (error) {
      console.error('[handleWebhook] Agent session read failed:', error.message);
      return routeError(env, chatId);
    }
    if (agentSession.mode === 'agent') {
      await extendAgentSession(env, userId, chatId, agentSession.value);
      return agentRun(env, chatId, userId, text, ctx);
    }
    if (agentSession.mode === 'expired') {
      return showExpiredAgentChoice(env, chatId, userId, msg, text);
    }

    // /chat 保持独立，其余普通消息是日记，不调用意图分类。
    let activeSession;
    try { activeSession = await getConvSession(env, userId); }
    catch (error) {
      console.error('[handleWebhook] Diary session read failed:', error.message);
      return routeError(env, chatId);
    }
    if (activeSession) return convHandleMessage(env, chatId, userId, text, activeSession);
    return handleDiaryEntry(env, chatId, userId, text, ctx);
  }

  if (update.message) {
    const msg = update.message;
    const media = pickMediaFromMessage(msg);
    if (media) {
      let session;
      try { session = await readAgentSession(env, msg.from.id, msg.chat.id); }
      catch (error) {
        console.error('[handleWebhook] Agent session read failed:', error.message);
        return routeError(env, msg.chat.id);
      }
      if (session.mode !== 'diary') {
        return respond(env, msg.chat.id, '📎 Agent 问答暂不接收直接发送的附件。这份附件未保存；如果要记录，请先回到日记，再发一次。', {
          reply_markup: agentSessionMarkup(),
        });
      }
      const mState = randomPersonaState();
      try {
        return await handleDiaryMedia(env, msg.chat.id, msg.from.id, msg, ctx);
      } catch (e) {
        console.error('handleDiaryMedia error:', e.message);
        return respond(env, msg.chat.id, personaSpeak(mState, 'non_text'), { reply_markup: menuCard() });
      }
    }
    const ntState = randomPersonaState();
    return respond(env, msg.chat.id, personaSpeak(ntState, 'non_text'), { reply_markup: menuCard() });
  }
}

// ── 早安问候 ──

function formatMorningGreeting(generated, personaState, hasAI) {
  const questions = generated?.questions || [];
  const text = questions.length
    ? `🌅 <b>${esc(generated.greeting) || '早安！新的一天开始了 ☀️'}</b>\n\n<i>今天的提问：</i>\n\n${questions.map((q, i) => `${i + 1}️⃣ ${markdownToHtml(q)}`).join('\n\n')}\n\n<i>💡 回复这条消息就能写日记，或者用 /question 换一个问题</i>`
    : personaSpeak(personaState || randomPersonaState(), 'morning') + (hasAI ? ''
        : `\n\n<i>💡 配置 DeepSeek API Key 后可以收到个性化早安提问哦</i>`);
  return {
    text,
    options: {
      reply_markup: {
        inline_keyboard: [
          [{ text: '✍️ 写日记', callback_data: 'write_more' }],
          questions.length
            ? [{ text: '🔄 换一个问题', callback_data: 'question' }, { text: '🏠 菜单', callback_data: 'start' }]
            : [{ text: '🏠 菜单', callback_data: 'start' }],
        ],
      },
    },
  };
}

export async function handleMorningGreetingForUser(env, chatId, userId) {
  const hasAI = !!env.DEEPSEEK_API_KEY;
  const loading = await respond(env, chatId, '🌅 正在为你准备早安问候…');
  const generated = hasAI ? await generateDailyQuestions(env, userId) : null;
  const personaState = generated ? null : await getPersonaState(env, userId).catch(() => null);
  const { text, options } = formatMorningGreeting(generated, personaState, hasAI);
  const result = await respond(env, chatId, text, options, loading?.result?.message_id);
  if (result?.ok) await rememberAskedQuestions(env, userId, generated);
  return result;
}

// ── Cron 处理器 ──

export async function handleCronReminder(env) {
  // 安全：防止短时间重复触发（至少间隔 20 小时）
  const CRON_MIN_INTERVAL_MS = 20 * 60 * 60 * 1000; // 20 小时
  try {
    const lastRun = await env.DB.prepare(
      'SELECT last_run FROM cron_locks WHERE cron_name = ?'
    ).bind('evening_reminder').first();
    const now = Date.now();
    if (lastRun && (now - new Date(lastRun.last_run + 'Z').getTime()) < CRON_MIN_INTERVAL_MS) {
      console.log('[handleCronReminder] too soon since last run, skipping');
      return new Response(JSON.stringify({ ok: true, skipped: true, reason: 'too_soon' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
  } catch (e) {
    // cron_locks 表可能尚未创建（首次部署），记录日志并继续
    console.warn('[handleCronReminder] cron_locks table not available, skipping dedup check:', e.message);
  }
  // 写入锁记录（如果表存在）
  try {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO cron_locks (cron_name, last_run) VALUES ('evening_reminder', datetime('now'))"
    ).run();
  } catch { /* 表不存在则忽略 */ }

  const date = today();
  const users = await getAllUsers(env);
  const hasAI = !!env.DEEPSEEK_API_KEY;
  let sent = 0, aiGen = 0;
  for (const userId of users) {
    try {
      if (!(await hasEntryForDate(env, userId, date))) {
        const personaState = await getPersonaState(env, userId).catch(() => null);
        const fallbackState = personaState || randomPersonaState();

        let reminderText = null;
        if (hasAI && personaState) {
          reminderText = await aiGenerateReminder(env, userId, personaState);
          if (reminderText) aiGen++;
        }
        if (!reminderText) reminderText = personaSpeak(fallbackState, 'evening_reminder');

        for (const cid of await getNotifyChatIds(env, userId)) {
          await respond(env, cid, reminderText).catch(() => {});
        }
        sent++;
      }
    } catch { /* user may have blocked */ }
  }
  return new Response(JSON.stringify({ ok: true, reminded: sent, total: users.length, aiGenerated: aiGen }), {
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function handleMonthlyBackup(env) {
  const lastMonthStr = shiftMonth(today().slice(0, 7), -1);
  const users = await getAllUsers(env);
  let sent = 0;
  for (const userId of users) {
    try {
      const entries = await exportEntries(env, userId, lastMonthStr);
      if (entries.length === 0) continue;
      const [y, m] = lastMonthStr.split('-');
      let text = `📖 <b>${y}年${parseInt(m)}月 日记备份</b>\n${'═'.repeat(30)}\n\n`;
      for (const entry of entries) {
        const moodTag = entry.mood ? ` [${entry.mood}]` : '';
        text += `📅 <b>${entry.date}</b>${moodTag}\n${'─'.repeat(20)}\n${esc(entry.content)}\n\n`;
      }
      text += `${'═'.repeat(30)}\n共 ${entries.length} 篇`;
      const encoder = new TextEncoder();
      const data = encoder.encode(text);
      for (const cid of await getNotifyChatIds(env, userId)) {
        const blob = new Blob([data], { type: 'text/plain;charset=utf-8' });
        const form = new FormData();
        form.append('chat_id', String(cid));
        form.append('document', blob, `diary_backup_${lastMonthStr}.txt`);
        form.append('caption', `📦 上个月日记自动备份\n${fmtMonthHeader(lastMonthStr)} · ${entries.length} 篇`);
        await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: 'POST', body: form }).catch(() => {});
      }
      sent++;
    } catch { /* user may have blocked */ }
  }
  return new Response(JSON.stringify({ ok: true, backup: lastMonthStr, sent, total: users.length }), {
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function handleMorningGreeting(env) {
  // 安全：防止短时间重复触发（至少间隔 20 小时）
  const CRON_MIN_INTERVAL_MS = 20 * 60 * 60 * 1000;
  try {
    const lastRun = await env.DB.prepare(
      'SELECT last_run FROM cron_locks WHERE cron_name = ?'
    ).bind('morning_greeting').first();
    const now = Date.now();
    if (lastRun && (now - new Date(lastRun.last_run + 'Z').getTime()) < CRON_MIN_INTERVAL_MS) {
      console.log('[handleMorningGreeting] too soon since last run, skipping');
      return new Response(JSON.stringify({ ok: true, skipped: true, reason: 'too_soon' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
  } catch (e) {
    // cron_locks 表可能尚未创建（首次部署），记录日志并继续
    console.warn('[handleMorningGreeting] cron_locks table not available, skipping dedup check:', e.message);
  }
  // 写入锁记录（如果表存在）
  try {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO cron_locks (cron_name, last_run) VALUES ('morning_greeting', datetime('now'))"
    ).run();
  } catch { /* 表不存在则忽略 */ }

  const users = await getAllUsers(env);
  const hasAI = !!env.DEEPSEEK_API_KEY;
  let sent = 0, questionsGen = 0;

  for (const userId of users) {
    try {
      const generated = hasAI ? await generateDailyQuestions(env, userId) : null;
      if (generated) questionsGen++;
      const personaState = generated ? null : await getPersonaState(env, userId).catch(() => null);
      const { text, options } = formatMorningGreeting(generated, personaState, hasAI);
      let delivered = false;
      for (const cid of await getNotifyChatIds(env, userId)) {
        const result = await respond(env, cid, text, options).catch(() => null);
        if (result?.ok) delivered = true;
      }
      if (delivered) {
        await rememberAskedQuestions(env, userId, generated);
        sent++;
      }
    } catch { /* user may have blocked */ }
  }

  return new Response(JSON.stringify({ ok: true, morning: true, sent, total: users.length, questionsGenerated: questionsGen }), { headers: { 'Content-Type': 'application/json' } });
}

// ── Setup ──

export async function handleSetup(env, request) {
  const url = new URL(request.url);
  const webhookUrl = url.searchParams.get('url');
  if (!webhookUrl) return new Response('Usage: /setup?url=https://your-worker.workers.dev/webhook', { status: 400 });
  const [hookResult, cmdResult] = await Promise.all([
    tg(env, 'setWebhook', { url: webhookUrl }),
    tg(env, 'setMyCommands', {
      commands: [
        { command: 'start', description: '打开主菜单' },
        { command: 'read', description: '读指定日期日记 /read 2026-07-01' },
        { command: 'media', description: '📎 查看某日附件 /media 2026-07-01' },
        { command: 'search', description: '全文搜索 /search 关键词' },
        { command: 'list', description: '月度列表 /list 2026-07' },
        { command: 'stats', description: '月度统计 /stats 2026-07' },
        { command: 'export', description: '导出月份日记 /export 2026-07' },
        { command: 'moods', description: '选择心情' },
        { command: 'tags', description: '查看标签云' },
        { command: 'tag', description: '按标签搜索 /tag 标签名' },
        { command: 'people', description: '👤 人物档案列表' },
        { command: 'person', description: '查看人物档案 /person 名字' },
        { command: 'analyze', description: 'AI 日记分析' },
        { command: 'insights', description: '🧠 社交关系心理分析与可视化' },
        { command: 'question', description: '基于日记的个性化提问' },
        { command: 'morning', description: 'AI 早安问候（含个性化提问）' },
        { command: 'done', description: '整理当前对话并预览日记' },
        { command: 'chat', description: '💬 对话式日记 — 像和朋友聊天一样写' },
        { command: 'agent', description: '🤖 打开 Agent 问答（也可加问题）' },
        { command: 'cancel', description: '退出对话模式' },
      ],
    }),
  ]);
  return new Response(JSON.stringify({ webhook: hookResult, commands: cmdResult }, null, 2), {
    headers: { 'Content-Type': 'application/json' },
  });
}

// ── 逐篇心理分析（每次写日记后自动触发）──

export async function analyzeAndSaveEntryInsight(env, userId, entryId, content) {
  try {
    const date = today();
    const analysisData = await analyzeSingleEntry(env, userId, content, date);
    if (!analysisData) { console.log(`[analyzeAndSaveEntryInsight] no data for entry ${entryId}`); return; }

    await saveEntryInsight(env, entryId, userId, date, analysisData);

    // ── 心情自动回填：用户没写心情词时，从细粒度情绪推断（零额外 API 成本）──
    try {
      const row = await env.DB.prepare('SELECT mood FROM entries WHERE id = ?').bind(entryId).first();
      if (row && !row.mood) {
        const inferred = inferMoodFromEmotions(analysisData.emotions);
        if (inferred) {
          await env.DB.prepare('UPDATE entries SET mood = ?, updated_at = ? WHERE id = ?')
            .bind(inferred, new Date().toISOString(), entryId).run();
          console.log(`[autoMood] entry=${entryId} mood="${inferred}" (从情绪推断)`);
        }
      }
    } catch (e) {
      console.warn('[autoMood] backfill failed:', e.message);
    }

    const tokens = analysisData._tokens || 0;
    console.log(`[analyzeAndSaveEntryInsight] saved for entry ${entryId}, tokens=${tokens}`);
  } catch (err) {
    console.error('[analyzeAndSaveEntryInsight] failed:', err.message);
  }
}
