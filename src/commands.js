// ============================================================
// 日记姬 (Diary Jii) — 命令处理 (全部支持 messageId 原地更新)
// ============================================================

import { MOODS, MOOD_LIST, MAX_TG_MSG_LEN, DEEPSEEK_API, DEEPSEEK_MODEL } from './constants.js';
import { today, shiftDate, shiftMonth, esc, chunk, pick, safeJsonParse, getBotUsername } from './utils.js';
import { markdownToHtml } from './markdown.js';
import { personaSpeak, randomPersonaState, getPersonaState } from './persona.js';
import { fmtMonthHeader, fmtList, fmtStats, fmtEntry } from './format.js';
import {
  getEntry, searchEntries, listEntries, getStats, exportEntries,
  getUserTags, getAllTagsGlobal, getEntryTags,
  searchByTag, getTagNameById, toggleEntryTag,
  getPersonProfiles, getPersonProfile,
  getInsightReport, saveInsightReport, getOrCreateWebToken, listEntriesInRange,
  getEntryInsightsInRange, getAllMemories as dbGetAllMemories,
  getEntryMedia,
} from './db.js';
import { aiGeneratePersonNotes } from './profiles.js';
import { generateInsightHTML, publishToTelegraph, buildDeterministicInsights, generateReportNarrative } from './insights.js';
import { generateDailyQuestions, rememberAskedQuestions } from './questions.js';

// Telegram helpers — need to be provided by the main module or defined here
// We define them as imports from conversation which has respond/... but actually
// we'll have these helpers defined at the top via the respond function.

// For now define locally (they'll be exported from index.js and used by commands)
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

export async function respond(env, chatId, text, opts = {}, messageId) {
  if (messageId) {
    try {
      return await tg(env, 'editMessageText', {
        chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML',
        reply_markup: opts.reply_markup,
      });
    } catch { /* fall through */ }
  }
  if (text.length <= MAX_TG_MSG_LEN) {
    return tg(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...opts });
  }
  const results = [];
  let remaining = text, first = true;
  while (remaining.length > 0) {
    let splitAt = MAX_TG_MSG_LEN;
    if (remaining.length > MAX_TG_MSG_LEN) {
      splitAt = remaining.lastIndexOf('\n', MAX_TG_MSG_LEN);
      if (splitAt < MAX_TG_MSG_LEN / 2) splitAt = remaining.lastIndexOf(' ', MAX_TG_MSG_LEN);
      if (splitAt < MAX_TG_MSG_LEN / 2) splitAt = MAX_TG_MSG_LEN;
    }
    const chunk = remaining.slice(0, splitAt);
    remaining = remaining.slice(splitAt);
    results.push(await tg(env, 'sendMessage', {
      chat_id: chatId, text: chunk, parse_mode: 'HTML', ...(first ? opts : {}),
    }));
    first = false;
  }
  return results[0];
}

export function menuCard() {
  return {
    inline_keyboard: [
      [{ text: '✍️ 写日记', callback_data: 'write_more' }, { text: '🤖 问 Agent', callback_data: 'agent_session_start' }],
      [{ text: '💬 对话写日记', callback_data: 'conv_start' }, { text: '📖 读今天', callback_data: 'read_today' }],
      [{ text: '📊 本月统计', callback_data: 'stats_this_month' }, { text: '📚 日记列表', callback_data: 'list_this_month' }],
      [{ text: '🎭 心情', callback_data: 'moods' }, { text: '🏷️ 标签', callback_data: 'tags' }],
      [{ text: '👤 人物档案', callback_data: 'people_list' }, { text: '📖 生成小说', callback_data: 'novel_start' }],
      [{ text: '🧠 AI分析', callback_data: 'analyze' }, { text: '💭 提问', callback_data: 'question' }],
      [{ text: '📤 导出', callback_data: 'export_this_month' }, { text: '🔄 刷新', callback_data: 'start' }],
    ],
  };
}

// ── /start /help ──

export async function cmdStart(env, chatId, messageId) {
  const hasAI = !!env.DEEPSEEK_API_KEY;
  const aiNote = hasAI
    ? '\n🏷️ AI 自动打标签：写日记后自动分类\n💭 AI 每日提问：早上好时带来个性化提问'
    : '';
  const personaIntro = personaSpeak(randomPersonaState(), 'start_intro');
  return respond(env, chatId,
    `${personaIntro}\n\n💬 <code>/chat</code> — AI 对话式日记（像和朋友聊天一样写日记）\n✍️ 日记模式：直接发文字或图片/视频/语音即可记录\n🤖 想提问就点「问 Agent」，点一次可连续追问\n心情标记：<code>开心 今天做了什么…</code>\n\n` +
    `<b>🎭 心情标签</b>\n` +
    chunk(MOOD_LIST, 5).map(row =>
      row.map(m => `${MOODS[m]}${m}`).join('  ')
    ).join('\n') +
    `\n\n🔍 搜索：<code>/search 关键词</code>` +
    `\n🏷️ 标签搜索：<code>/tag 标签名</code> | <code>/tags</code> 查看全部` +
    `\n📎 查看附件：<code>/media</code>` +
    `\n💭 随机提问：<code>/question</code> 基于日记的个性化提问` +
    `\n📖 生成小说：<code>/novel</code> 把日记变成自传/诗集/故事` +
    `\n🔗 绑定新账号：<code>/bind</code> | 已绑定：<code>/accounts</code>` +
    aiNote,
    { reply_markup: menuCard() },
    messageId
  );
}

// ── /read ──

export async function cmdRead(env, chatId, userId, args, messageId) {
  const date = args || today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return respond(env, chatId, '⚠️ 日期格式：<code>YYYY-MM-DD</code>', { reply_markup: menuCard() }, messageId);
  }
  const entry = await getEntry(env, userId, date);
  const prevDate = shiftDate(date, -1);
  const nextDate = shiftDate(date, 1);

  if (!entry) {
    const emptyState = randomPersonaState();
    return respond(env, chatId,
      date === today()
        ? personaSpeak(emptyState, 'empty_today')
        : personaSpeak(emptyState, 'empty_date', { date }),
      {
        reply_markup: {
          inline_keyboard: [[
            { text: '⬅️ 前一天', callback_data: `read_${prevDate}` },
            { text: '🏠 菜单', callback_data: 'start' },
            { text: '➡️ 后一天', callback_data: `read_${nextDate}` },
          ]],
        },
      }, messageId
    );
  }

  const tags = await getEntryTags(env, entry.id);
  const media = await getEntryMedia(env, entry.id);

  // 有附件时正文内的媒体标记是 t.me 深链（各段独立）；无用户名则退化为纯标记
  const botUsername = await getBotUsername(env);

  return respond(env, chatId, fmtEntry(entry, tags, media, botUsername), {
    reply_markup: {
      inline_keyboard: [[
        { text: '⬅️ 前一天', callback_data: `read_${prevDate}` },
        { text: '📊 统计', callback_data: `stats_${date.slice(0, 7)}` },
        { text: '➡️ 后一天', callback_data: `read_${nextDate}` },
      ], [
        { text: '🏠 菜单', callback_data: 'start' },
      ]],
    },
  }, messageId);
}

// ── /media — 多媒体附件查看 ──

const MEDIA_SEND_METHODS = {
  photo:      'sendPhoto',
  video:      'sendVideo',
  voice:      'sendVoice',
  audio:      'sendAudio',
  document:   'sendDocument',
  video_note: 'sendVideoNote',
  animation:  'sendAnimation',
  sticker:    'sendSticker',
};

/** 逐批发送某篇日记的媒体附件（file_id 对同一 bot 永久有效，可直接重发）
 *  writeSeq: 只发送指定 segment 的媒体（null = 全部） */
export async function cmdMedia(env, chatId, userId, entryId, offset = 0, messageId, writeSeq = null) {
  if (!entryId) return respond(env, chatId, '⚠️ 参数无效', { reply_markup: menuCard() }, messageId);

  // 安全：校验 entry 归属
  const owner = await env.DB.prepare('SELECT id, date, user_id FROM entries WHERE id = ?').bind(entryId).first();
  if (!owner || String(owner.user_id) !== String(userId)) {
    return respond(env, chatId, '⚠️ 日记不存在或无权访问', { reply_markup: menuCard() }, messageId);
  }
  const entryDate = owner.date;
  const mSeq = writeSeq != null ? parseInt(writeSeq) : null;

  const BATCH = 10;
  const media = await getEntryMedia(env, entryId, 0, 200);
  const filtered = mSeq == null ? media : media.filter(m => m.write_seq === mSeq);
  if (filtered.length === 0) {
    return respond(env, chatId, mSeq == null ? '📭 这篇日记没有附件' : '📭 该段落没有附件', { reply_markup: menuCard() }, messageId);
  }
  const total = filtered.length;
  const batch = filtered.slice(offset, offset + BATCH);
  if (batch.length === 0) {
    return respond(env, chatId, '📭 没有更多附件了', { reply_markup: menuCard() }, messageId);
  }

  let sent = 0, failed = 0;
  for (const m of batch) {
    const method = MEDIA_SEND_METHODS[m.media_type];
    if (!method) { failed++; continue; }
    try {
      await tg(env, method, { chat_id: chatId, [m.media_type]: m.file_id });
      sent++;
    } catch (e) {
      console.error(`[cmdMedia] send ${m.media_type} error:`, e.message);
      failed++;
    }
  }

  const remaining = total - (offset + batch.length);
  const suffix = mSeq == null ? '' : `_${mSeq}`;
  const moreRow = remaining > 0
    ? [{ text: `⏭️ 更多附件 (${remaining})`, callback_data: `media_${entryId}${suffix}_${offset + BATCH}` }]
    : [];
  const summary = `📎 已发送 <b>${sent}</b> 个附件${failed > 0 ? `，<b>${failed}</b> 个发送失败` : ''}${remaining > 0 ? `，还有 <b>${remaining}</b> 个` : ''}`;
  return respond(env, chatId, summary, {
    reply_markup: {
      inline_keyboard: [
        moreRow,
        [{ text: '📖 返回日记', callback_data: `read_${entryDate}` }, { text: '🏠 菜单', callback_data: 'start' }],
      ].filter(row => row.length > 0),
    },
  }, messageId);
}

// ── /search ──

export async function cmdSearch(env, chatId, userId, query, messageId) {
  if (!query) {
    return respond(env, chatId, '⚠️ 请输入关键词\n例如 <code>/search 咖啡</code>', { reply_markup: menuCard() }, messageId);
  }
  const entries = await searchEntries(env, userId, query);
  if (entries.length === 0) {
    const emptyState = randomPersonaState();
    return respond(env, chatId, personaSpeak(emptyState, 'empty_search', { query }), { reply_markup: menuCard() }, messageId);
  }
  let text = `🔍 "<b>${esc(query)}</b>" — 找到 <b>${entries.length}</b> 篇\n\n`;
  const buttons = [];
  for (const entry of entries) {
    const emoji = entry.mood ? MOODS[entry.mood] || '📝' : '📝';
    const preview = entry.content.length > 100 ? esc(entry.content.slice(0, 100)) + '…' : esc(entry.content);
    text += `${emoji} <b>${entry.date}</b>\n${preview}\n\n`;
    buttons.push([{ text: `📅 ${entry.date}`, callback_data: `read_${entry.date}` }]);
  }
  buttons.push([{ text: '🏠 菜单', callback_data: 'start' }]);
  return respond(env, chatId, text, { reply_markup: { inline_keyboard: buttons } }, messageId);
}

// ── /list ──

export async function cmdList(env, chatId, userId, args, messageId) {
  const yearMonth = args || today().slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(yearMonth)) {
    return respond(env, chatId, '⚠️ 格式：<code>YYYY-MM</code>', { reply_markup: menuCard() }, messageId);
  }
  const entries = await listEntries(env, userId, yearMonth);
  const prevMonth = shiftMonth(yearMonth, -1);
  const nextMonth = shiftMonth(yearMonth, 1);

  const dayButtons = [];
  for (const e of entries) {
    const emoji = e.mood ? MOODS[e.mood] || '📝' : '📝';
    const moodLabel = e.mood ? ` ${e.mood}` : '';
    dayButtons.push([{ text: `${emoji}${moodLabel}  ${e.date.slice(5)}`, callback_data: `read_${e.date}` }]);
  }
  const trimmed = dayButtons.slice(0, 30);
  trimmed.push([
    { text: '⬅️ 上月', callback_data: `list_${prevMonth}` },
    { text: '📊 统计', callback_data: `stats_${yearMonth}` },
    { text: '➡️ 下月', callback_data: `list_${nextMonth}` },
  ]);
  trimmed.push([{ text: '🏠 菜单', callback_data: 'start' }]);

  return respond(env, chatId, fmtList(entries, yearMonth), { reply_markup: { inline_keyboard: trimmed } }, messageId);
}

// ── /stats ──

export async function cmdStats(env, chatId, userId, args, messageId) {
  const yearMonth = args || today().slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(yearMonth)) {
    return respond(env, chatId, '⚠️ 格式：<code>YYYY-MM</code>', { reply_markup: menuCard() }, messageId);
  }
  const stats = await getStats(env, userId, yearMonth);
  const prevMonth = shiftMonth(yearMonth, -1);
  const nextMonth = shiftMonth(yearMonth, 1);
  return respond(env, chatId, fmtStats(stats, yearMonth), {
    reply_markup: {
      inline_keyboard: [[
        { text: '⬅️ 上月', callback_data: `stats_${prevMonth}` },
        { text: '📚 列表', callback_data: `list_${yearMonth}` },
        { text: '➡️ 下月', callback_data: `stats_${nextMonth}` },
      ], [
        { text: '📖 读今天', callback_data: 'read_today' },
        { text: '🏠 菜单', callback_data: 'start' },
      ]],
    },
  }, messageId);
}

// ── /export ──

export async function cmdExport(env, chatId, userId, args, messageId) {
  const yearMonth = args || today().slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(yearMonth)) {
    return respond(env, chatId, '⚠️ 格式：<code>YYYY-MM</code>', { reply_markup: menuCard() }, messageId);
  }
  const entries = await exportEntries(env, userId, yearMonth);
  if (entries.length === 0) {
    const exState = randomPersonaState();
    return respond(env, chatId, personaSpeak(exState, 'export_empty', { yearMonth }), { reply_markup: menuCard() }, messageId);
  }
  const [y, m] = yearMonth.split('-');
  let text = `📖 <b>${y}年${parseInt(m)}月 日记</b>\n${'═'.repeat(30)}\n\n`;
  for (const entry of entries) {
    const moodTag = entry.mood ? ` [${entry.mood}]` : '';
    text += `📅 <b>${entry.date}</b>${moodTag}\n${'─'.repeat(20)}\n${esc(entry.content)}\n\n`;
  }
  text += `${'═'.repeat(30)}\n共 ${entries.length} 篇`;

  if (text.length > MAX_TG_MSG_LEN) {
    const encoder = new TextEncoder();
    const data = encoder.encode(text);
    const blob = new Blob([data], { type: 'text/plain;charset=utf-8' });
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('document', blob, `diary_${yearMonth}.txt`);
    form.append('caption', `📖 ${fmtMonthHeader(yearMonth)} 日记导出（${entries.length}篇）`);
    await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: 'POST', body: form });
    return respond(env, chatId, '📤 导出完成 ✅', { reply_markup: menuCard() }, messageId);
  }
  return respond(env, chatId, text, { reply_markup: menuCard() }, messageId);
}

// ── /moods ──

export async function cmdMoods(env, chatId, messageId) {
  const buttons = [];
  const items = Object.entries(MOODS);
  for (let i = 0; i < items.length; i += 2) {
    const row = [{ text: `${items[i][1]} ${items[i][0]}`, callback_data: `mood_${items[i][0]}` }];
    if (items[i + 1]) row.push({ text: `${items[i + 1][1]} ${items[i + 1][0]}`, callback_data: `mood_${items[i + 1][0]}` });
    buttons.push(row);
  }
  buttons.push([{ text: '🏠 菜单', callback_data: 'start' }]);
  const moodsState = randomPersonaState();
  return respond(env, chatId, personaSpeak(moodsState, 'moods_prompt'), { reply_markup: { inline_keyboard: buttons } }, messageId);
}

// ── /analyze ──


export async function cmdAnalyze(env, chatId, userId, args, messageId) {
  let scopeLabel, scopeType, yearMonth, date;
  if (args && /^\d{4}-\d{2}$/.test(args)) {
    yearMonth = args; scopeLabel = fmtMonthHeader(args); scopeType = 'month';
  } else if (args && /^\d{4}-\d{2}-\d{2}$/.test(args)) {
    date = args; scopeLabel = args; scopeType = 'date';
  } else {
    date = today(); scopeLabel = '今天'; scopeType = 'today';
  }

  const loading = await respond(env, chatId,
    `🧠 <b>AI 日记分析</b>\n\n📊 正在分析 <b>${scopeLabel}</b>…\n⏳ 请稍候`,
    {}, messageId
  );
  const editId = loading?.result?.message_id || messageId;

  let entries;
  if (scopeType === 'month') {
    entries = await exportEntries(env, userId, yearMonth);
  } else {
    const d = date || today();
    const entry = await getEntry(env, userId, d);
    entries = entry ? [entry] : [];
    scopeLabel = scopeType === 'today' ? '今天' : d;
  }

  if (entries.length === 0) {
    return respond(env, chatId,
      `🧠 <b>AI 日记分析</b>\n\n📭 <b>${scopeLabel}</b> 没有日记记录，无法分析 ✍️`,
      { reply_markup: menuCard() }, editId
    );
  }

  const analysisText = await deepAnalyze(env, entries, scopeLabel);

  let navMarkup = menuCard();
  if (scopeType === 'month') {
    const prev = shiftMonth(yearMonth, -1);
    const next = shiftMonth(yearMonth, 1);
    navMarkup = {
      inline_keyboard: [[
        { text: '⬅️ 上月', callback_data: `analyze_${prev}` },
        { text: '📊 统计', callback_data: `stats_${yearMonth}` },
        { text: '➡️ 下月', callback_data: `analyze_${next}` },
      ], [
        { text: '📚 列表', callback_data: `list_${yearMonth}` },
        { text: '🏠 菜单', callback_data: 'start' },
      ]],
    };
  } else {
    const theDate = date || today();
    const prev = shiftDate(theDate, -1);
    const next = shiftDate(theDate, 1);
    navMarkup = {
      inline_keyboard: [[
        { text: '⬅️ 前一天', callback_data: `analyze_${prev}` },
        { text: '📅 本月', callback_data: `analyze_${theDate.slice(0, 7)}` },
        { text: '➡️ 后一天', callback_data: `analyze_${next}` },
      ], [
        { text: '📖 读日记', callback_data: `read_${theDate}` },
        { text: '🏠 菜单', callback_data: 'start' },
      ]],
    };
  }

  return respond(env, chatId, analysisText, { reply_markup: navMarkup }, editId);
}

async function deepAnalyze(env, entries, scopeLabel) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    return `🧠 <b>AI 日记分析</b>\n\n⚠️ 未配置 DEEPSEEK_API_KEY\n请在 Cloudflare Dashboard → Workers → 变量 中添加`;
  }

  let diaryText = '';
  for (const e of entries) {
    const moodTag = e.mood ? ` [${e.mood}]` : '';
    diaryText += `📅 ${e.date}${moodTag}\n${e.content.slice(0, 600).replace(/\n+/g, '\n')}\n\n`;
  }

  const count = entries.length;
  const moods = entries.filter(e => e.mood).map(e => e.mood);

  const systemPrompt = count > 1
    ? `你是一个温暖的日记分析助手。请根据多篇日记内容给出洞察。
要求：
1. 📊 情绪变化：分析情绪起伏和变化趋势
2. 🔍 高频主题：提取反复出现的关键词和主题
3. 💡 温暖建议：基于日记内容给出有建设性的个性化建议
4. 📝 阶段小结：对这段时间做简要总结
5. 🎯 写作习惯：观察写作频率、时段、长度等
语气：温暖、像朋友一样，简洁有力。每部分 2-4 行。`
    : `你是一个温暖的日记分析助手。请根据这篇日记给出洞察。
要求：
1. 🔍 关键词与主题：提炼核心关键词和主题
2. 💡 温暖回应：对日记内容给出共情的回应或建议
3. 📝 内容解读：简要解读这篇日记
语气：温暖、像朋友一样，简洁有力。每部分 2-4 行。`;

  const moodHint = moods.length > 0 ? `\n情绪记录：${[...new Set(moods)].join('、')}` : '';
  const userPrompt = `【${scopeLabel} · 共 ${count} 篇】${moodHint}\n\n${diaryText.slice(0, 4000)}`;

  try {
    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.7, max_tokens: 1500,
        thinking: { type: 'disabled' },
      }),
    });
    if (!resp.ok) return `🧠 <b>AI 日记分析</b>\n\n⚠️ AI 服务暂时不可用（${resp.status}），请稍后重试`;
    const data = await resp.json();
    const rawContent = data.choices?.[0]?.message?.content;
    if (!rawContent) return `🧠 <b>AI 日记分析</b>\n\n⚠️ AI 返回为空，请稍后重试`;
    const content = markdownToHtml(rawContent);
    return `🧠 <b>AI 日记分析</b> — ${scopeLabel}\n${'─'.repeat(20)}\n\n${content}\n\n${'─'.repeat(20)}\n📝 共分析 <b>${count}</b> 篇日记`;
  } catch (err) {
    console.error('deepAnalyze error:', err.message);
    return `🧠 <b>AI 日记分析</b>\n\n⚠️ 分析出错，请稍后重试`;
  }
}

// ── /insights ──

export async function cmdInsights(env, chatId, userId, args, messageId, ctx) {
  let scopeType, scopeStart, scopeEnd, scopeLabel;
  const now = today();

  if (!args || args === 'week') {
    const end = new Date(now + 'T00:00:00+08:00');
    const start = new Date(end);
    start.setDate(start.getDate() - 6);
    scopeType = 'week'; scopeStart = start.toISOString().split('T')[0]; scopeEnd = now;
    scopeLabel = '本周（最近 7 天）';
  } else if (args === 'month') {
    const start = now.slice(0, 7) + '-01';
    scopeType = 'month'; scopeStart = start; scopeEnd = now;
    scopeLabel = '本月';
  } else if (args === 'quarter') {
    const end = new Date(now + 'T00:00:00+08:00');
    const start = new Date(end); start.setDate(start.getDate() - 89);
    scopeType = 'quarter'; scopeStart = start.toISOString().split('T')[0]; scopeEnd = now;
    scopeLabel = '近三个月';
  } else if (/^\d{4}-\d{2}$/.test(args)) {
    scopeType = 'month'; scopeStart = args + '-01'; scopeEnd = args + '-31';
    scopeLabel = fmtMonthHeader(args);
  } else if (/^\d{4}-\d{2} \d{4}-\d{2}$/.test(args)) {
    const [s, e] = args.split(' ');
    scopeType = 'range'; scopeStart = s; scopeEnd = e;
    scopeLabel = `${s} ~ ${e}`;
  } else {
    const end = new Date(now + 'T00:00:00+08:00');
    const start = new Date(end); start.setDate(start.getDate() - 6);
    scopeType = 'week'; scopeStart = start.toISOString().split('T')[0]; scopeEnd = now;
    scopeLabel = '本周（最近 7 天）';
  }

  // ── 1. 确定性数据（SQL 聚合 + 规则计算，毫秒级）──
  const [scopeEntries, entryInsights, profiles, memories] = await Promise.all([
    listEntriesInRange(env, userId, scopeStart, scopeEnd),
    getEntryInsightsInRange(env, userId, scopeStart, scopeEnd),
    getPersonProfiles(env, userId).catch(() => []),
    dbGetAllMemories(env, userId).catch(() => []),
  ]);
  const dbMemories = memories.filter(m => m.date >= scopeStart && m.date <= scopeEnd);

  if (scopeEntries.length === 0) {
    return respond(env, chatId,
      `🧠 <b>复盘报告</b>\n\n📭 <b>${scopeLabel}</b> 还没有日记，多写几篇再来复盘吧 ✍️`,
      { reply_markup: menuCard() }, messageId
    );
  }
  if (!env.DEEPSEEK_API_KEY) {
    return respond(env, chatId,
      `🧠 <b>复盘报告</b>\n\n⚠️ 未配置 DEEPSEEK_API_KEY\n统计部分仍可生成，叙述需要 AI。请在 Cloudflare Dashboard → Workers → 变量中添加。`,
      { reply_markup: menuCard() }, messageId
    );
  }

  const deterministic = buildDeterministicInsights(scopeEntries, entryInsights, profiles, dbMemories);

  // ── 2. 缓存检查：有缓存且篇数一致 → 秒开 ──
  const cached = await getInsightReport(env, userId, scopeStart, scopeEnd);
  let rawData = null;
  if (cached) {
    const parsed = safeJsonParse(cached.raw_data);
    if (parsed && parsed.version === 2 && parsed.entry_count === scopeEntries.length) {
      rawData = parsed; // 复用缓存（含叙述）
      console.log(`[cmdInsights] cache hit: ${scopeStart}~${scopeEnd}`);
    }
  }

  let editId = null;
  if (!rawData) {
    const loading = await respond(env, chatId,
      `🧠 <b>${scopeLabel} 复盘</b>\n\n📊 ${scopeEntries.length} 篇日记已聚合\n✍️ 正在写叙述…`,
      {}, messageId
    );
    editId = loading?.result?.message_id || messageId;

    // ── 3. AI 叙述（只基于确定性数据，禁止编造）──
    const narrative = await generateReportNarrative(env, userId, deterministic, scopeLabel)
      .catch(() => null);

    rawData = {
      version: 2,
      entry_count: scopeEntries.length,
      deterministic,
      narrative: narrative || { summary: '', highlights: [], suggestions: [], _failed: true },
      tokens: narrative?._tokens || 0,
    };
    await saveInsightReport(env, userId, scopeType, scopeStart, scopeEnd,
      scopeEntries.length, rawData, narrative?._tokens || 0);
    const saved = await getInsightReport(env, userId, scopeStart, scopeEnd);
    if (saved?.id) rawData.reportId = saved.id;
  } else {
    const report = await getInsightReport(env, userId, scopeStart, scopeEnd);
    if (report?.id) rawData.reportId = report.id;
  }

  return _showInsightResult(env, chatId, userId, rawData, scopeLabel, scopeStart, scopeEnd, editId || messageId, ctx);
}

async function _showInsightResult(env, chatId, userId, data, scopeLabel, scopeStart, scopeEnd, messageId, ctx) {
  const det = data.deterministic || {};
  const narr = data.narrative || {};
  const stats = det.stats || {};
  const reportId = data.reportId || null;
  const workerOrigin = env.WORKER_URL || '';

  // Telegram 卡片：概览 + 高光 + 建议（控制长度）
  let text = `🧠 <b>${scopeLabel} 复盘</b>\n📊 ${data.entry_count || 0} 篇日记 · ${esc(scopeStart)} ~ ${esc(scopeEnd)}\n${'─'.repeat(16)}\n\n`;
  if (narr.summary) {
    text += `${esc(narr.summary.slice(0, 300))}\n\n`;
  }
  if ((narr.highlights || []).length) {
    text += `✨ <b>值得回味的瞬间</b>\n${narr.highlights.slice(0, 3).map((h, i) => `${i + 1}. ${esc(h.slice(0, 60))}`).join('\n')}\n\n`;
  }
  if ((narr.suggestions || []).length) {
    text += `💬 <b>温柔建议</b>\n${narr.suggestions.slice(0, 2).map(s => `• ${esc(s.slice(0, 60))}`).join('\n')}\n\n`;
  }
  text += `📊 统计：${stats.total || 0} 篇 · 最长连续 ${stats.best_streak || 0} 天 · 关系边 ${(det.relations || []).length} 条`;
  if (narr._failed) text += `\n\n<i>（AI 叙述暂不可用，统计部分仍完整）</i>`;

  const buttons = [];
  if (reportId && workerOrigin) {
    const webToken = await getOrCreateWebToken(env, userId);
    const tokenParam = webToken ? `?t=${webToken}` : '';
    buttons.push([{ text: '🔗 浏览器查看完整报告', url: `${workerOrigin}/insight/${reportId}${tokenParam}` }]);
  }
  buttons.push([{ text: '📡 发布到 Telegraph', callback_data: `insight_pub_${reportId}` }]);
  buttons.push([{ text: '🔄 刷新分析', callback_data: `insight_ref_${reportId}` }, { text: '🏠 菜单', callback_data: 'start' }]);

  return respond(env, chatId, text, {
    reply_markup: { inline_keyboard: buttons },
  }, messageId);
}

export async function handleInsightPublish(env, chatId, userId, reportId, messageId, ctx) {
  const report = await env.DB.prepare('SELECT * FROM insight_reports WHERE id = ? AND user_id = ?')
    .bind(reportId, userId).first();
  if (!report) return respond(env, chatId, '⚠️ 报告不存在或已过期', { reply_markup: menuCard() }, messageId);

  if (report.telegraph_url) {
    return respond(env, chatId,
      `📡 报告已发布 ✅\n\n🔗 <a href="${report.telegraph_url}">查看 Telegraph 页面</a>`,
      { reply_markup: { inline_keyboard: [[{ text: '🔗 打开页面', url: report.telegraph_url }], [{ text: '🏠 菜单', callback_data: 'start' }]] } }, messageId
    );
  }

  const workerOrigin = env.WORKER_URL || '';
  const rawData = safeJsonParse(report.raw_data);
  const scopeLabel = `${report.scope_start} ~ ${report.scope_end}`;
  const htmlContent = generateInsightHTML(rawData, scopeLabel, report.scope_start, report.scope_end, report.entry_count, workerOrigin);
  const title = `🧠 日记姬心理分析 · ${report.scope_start} ~ ${report.scope_end}`;
  const telegraphUrl = await publishToTelegraph(env, userId, title, htmlContent, workerOrigin, reportId);

  if (telegraphUrl) {
    return respond(env, chatId,
      `📡 发布成功 ✅\n\n🔗 <a href="${telegraphUrl}">查看 Telegraph 页面</a>\n\n<i>图表在 Telegraph 中为文字版，完整可视化请用浏览器打开</i>`,
      { reply_markup: { inline_keyboard: [[{ text: '🔗 打开 Telegraph', url: telegraphUrl }], workerOrigin ? [{ text: '📊 完整可视化', url: `${workerOrigin}/insight/${reportId}?t=${webToken}` }] : null, [{ text: '🏠 菜单', callback_data: 'start' }]].filter(Boolean) } }, messageId
    );
  }

  return respond(env, chatId, '⚠️ Telegraph 发布失败，请稍后重试', { reply_markup: menuCard() }, messageId);
}

export async function handleInsightRefresh(env, chatId, userId, reportId, scopeStart, scopeEnd, messageId, ctx) {
  if (reportId) {
    await env.DB.prepare('DELETE FROM insight_reports WHERE id = ? AND user_id = ?')
      .bind(reportId, userId).run();
    // 同时删除该范围内的逐篇分析缓存，强制重新分析
    await env.DB.prepare('DELETE FROM entry_insights WHERE user_id = ? AND date >= ? AND date <= ?')
      .bind(userId, scopeStart, scopeEnd).run();
  }
  return cmdInsights(env, chatId, userId, `${scopeStart} ${scopeEnd}`, messageId, ctx);
}

// ── 标签命令 ──

export async function cmdTags(env, chatId, userId, messageId, page = 0) {
  const tags = await getUserTags(env, userId);
  if (tags.length === 0) {
    return respond(env, chatId,
      `🏷️ <b>我的标签</b>\n\n还没有标签\n写日记后 AI 会自动打标签 ✍️\n也可以手动搜索：<code>/tag 标签名</code>`,
      { reply_markup: menuCard() }, messageId
    );
  }

  const PAGE_SIZE = 12;
  const displayTags = tags.slice(0, 50); // cap text display at 50
  const totalPages = Math.ceil(displayTags.length / PAGE_SIZE);
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * PAGE_SIZE;
  const pageTags = displayTags.slice(start, start + PAGE_SIZE);

  let text = `🏷️ <b>我的标签</b>（${tags.length} 个）\n`;
  if (totalPages > 1) text += `📄 第 ${safePage + 1}/${totalPages} 页\n`;
  text += '\n';

  const maxCount = tags[0]?.my_count || 1;
  for (const t of pageTags) {
    const intensity = Math.ceil((t.my_count / maxCount) * 3);
    const bar = '●'.repeat(intensity) + '○'.repeat(3 - intensity);
    text += `${bar}  #${esc(t.name)}  <b>${t.my_count}</b>篇\n`;
  }

  const btnRows = chunk(pageTags.map(t => ({
    text: `#${t.name}`, callback_data: `tag_sid_${t.id}`,
  })), 3);

  // 翻页导航
  if (totalPages > 1) {
    const navRow = [];
    if (safePage > 0) navRow.push({ text: '⬅️ 上一页', callback_data: `tags_p${safePage - 1}` });
    navRow.push({ text: `📄 ${safePage + 1}/${totalPages}`, callback_data: 'tags' });
    if (safePage < totalPages - 1) navRow.push({ text: '➡️ 下一页', callback_data: `tags_p${safePage + 1}` });
    btnRows.push(navRow);
  }

  btnRows.push([{ text: '🏠 菜单', callback_data: 'start' }]);

  return respond(env, chatId, text, { reply_markup: { inline_keyboard: btnRows } }, messageId);
}

export async function cmdTagSearch(env, chatId, userId, tagName, messageId, page = 0) {
  if (!tagName) return cmdTags(env, chatId, userId, messageId);

  const cleanName = tagName.replace(/^#/, '').trim();
  const entries = await searchByTag(env, userId, cleanName);

  if (entries.length === 0) {
    const allTags = await getAllTagsGlobal(env);
    const similarTags = allTags.filter(t => t.name.includes(cleanName) || cleanName.includes(t.name)).slice(0, 10);

    let text = `🏷️ 没有找到标签 "<b>${esc(cleanName)}</b>" 的日记`;
    if (similarTags.length > 0) {
      text += `\n\n💡 你可能想找：\n${similarTags.map(t => `  · #${esc(t.name)}`).join('\n')}`;
      text += `\n\n点击标签名搜索 👇`;
      const buttons = chunk(similarTags.map(t => ({
        text: `#${t.name}`, callback_data: `tag_sid_${t.id}`,
      })), 3);
      buttons.push([{ text: '🏠 菜单', callback_data: 'start' }]);
      return respond(env, chatId, text, { reply_markup: { inline_keyboard: buttons } }, messageId);
    }

    return respond(env, chatId, text, { reply_markup: menuCard() }, messageId);
  }

  const PAGE_SIZE = 8;
  const totalPages = Math.ceil(entries.length / PAGE_SIZE);
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * PAGE_SIZE;
  const pageEntries = entries.slice(start, start + PAGE_SIZE);

  let text = `🏷️ #<b>${esc(cleanName)}</b> — <b>${entries.length}</b> 篇日记`;
  if (totalPages > 1) text += `\n📄 第 ${safePage + 1}/${totalPages} 页`;
  text += '\n\n';

  const buttons = [];
  for (const entry of pageEntries) {
    const emoji = entry.mood ? MOODS[entry.mood] || '📝' : '📝';
    const preview = entry.content.length > 80
      ? esc(entry.content.slice(0, 80).replace(/\n/g, ' ')) + '…'
      : esc(entry.content.replace(/\n/g, ' '));
    text += `${emoji} <b>${entry.date}</b>  ${preview}\n`;
    buttons.push([{ text: `📅 ${entry.date}`, callback_data: `read_${entry.date}` }]);
  }

  // 翻页导航
  if (totalPages > 1) {
    const navRow = [];
    if (safePage > 0) navRow.push({ text: '⬅️ 上一页', callback_data: `tagsearch_p${safePage - 1}_${encodeURIComponent(cleanName)}` });
    navRow.push({ text: `📄 ${safePage + 1}/${totalPages}`, callback_data: `tag_search_${encodeURIComponent(cleanName)}` });
    if (safePage < totalPages - 1) navRow.push({ text: '➡️ 下一页', callback_data: `tagsearch_p${safePage + 1}_${encodeURIComponent(cleanName)}` });
    buttons.push(navRow);
  }

  buttons.push([{ text: '🏷️ 所有标签', callback_data: 'tags' }, { text: '🏠 菜单', callback_data: 'start' }]);
  return respond(env, chatId, text, { reply_markup: { inline_keyboard: buttons } }, messageId);
}

export async function cmdTagManage(env, chatId, userId, entryId, messageId) {
  if (!entryId) return respond(env, chatId, '⚠️ 日记 ID 无效', { reply_markup: menuCard() }, messageId);

  const [entry, allTags] = await Promise.all([
    env.DB.prepare('SELECT * FROM entries WHERE id = ? AND user_id = ?').bind(entryId, userId).first(),
    getEntryTags(env, entryId),
  ]);

  if (!entry) return respond(env, chatId, '⚠️ 日记不存在', { reply_markup: menuCard() }, messageId);

  const seen = new Set();
  const tags = allTags.filter(t => { if (seen.has(t.name)) return false; seen.add(t.name); return true; });
  const tagNames = tags.map(t => t.name);
  let text = `🏷️ <b>管理标签</b>\n📅 ${entry.date}\n\n`;

  if (tags.length === 0) {
    text += `暂无标签\n\n`;
  } else {
    text += `当前标签：\n${tags.map(t => `  · #${esc(t.name)} ${t.source === 'ai' ? '🤖' : '✋'}`).join('\n')}\n\n`;
  }
  text += `点击下方标签可添加/移除 👇`;

  const userTags = await getUserTags(env, userId);
  const suggestedTags = userTags.filter(t => !tagNames.includes(t.name)).slice(0, 12);

  const buttons = [];
  for (const t of tags) buttons.push([{ text: `✅ #${t.name}`, callback_data: `tag_tgl_${entryId}_${t.id}` }]);
  for (const t of suggestedTags) buttons.push([{ text: `➕ #${t.name}`, callback_data: `tag_tgl_${entryId}_${t.id}` }]);

  const trimmed = buttons.slice(0, 24);
  trimmed.push([{ text: '📖 返回日记', callback_data: `read_${entry.date}` }, { text: '🏠 菜单', callback_data: 'start' }]);

  return respond(env, chatId, text, { reply_markup: { inline_keyboard: trimmed } }, messageId);
}

// ── 人物档案命令 ──

export async function cmdPeople(env, chatId, userId, messageId, page = 0) {
  const profiles = await getPersonProfiles(env, userId);
  if (profiles.length === 0) {
    const state = randomPersonaState();
    let text = personaSpeak(state, 'people_empty');
    text += '\n\n<i>💡 在日记中提到具体人物后，日记姬会自动为ta建立档案</i>';
    return respond(env, chatId, text, { reply_markup: menuCard() }, messageId);
  }

  const PAGE_SIZE = 10;
  const totalPages = Math.ceil(profiles.length / PAGE_SIZE);
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * PAGE_SIZE;
  const pageProfiles = profiles.slice(start, start + PAGE_SIZE);

  let text = `👥 <b>我认识的人</b> — <b>${profiles.length}</b> 位\n`;
  if (totalPages > 1) text += `📄 第 ${safePage + 1}/${totalPages} 页\n`;
  text += '\n点击查看详细档案 👇\n';

  const buttons = [];
  for (const p of pageProfiles) {
    const sentEmoji = p.sentiment === 'positive' ? '😊' : p.sentiment === 'negative' ? '😟' : p.sentiment === 'mixed' ? '🤔' : '👤';
    const rel = p.relationship ? ` · ${p.relationship}` : '';
    buttons.push([{ text: `${sentEmoji} ${p.name}${rel} (${p.mention_count})`, callback_data: `pp_${p.id}` }]);
  }

  // 翻页导航
  if (totalPages > 1) {
    const navRow = [];
    if (safePage > 0) navRow.push({ text: '⬅️ 上一页', callback_data: `people_p${safePage - 1}` });
    navRow.push({ text: `📄 ${safePage + 1}/${totalPages}`, callback_data: 'people_list' });
    if (safePage < totalPages - 1) navRow.push({ text: '➡️ 下一页', callback_data: `people_p${safePage + 1}` });
    buttons.push(navRow);
  }

  buttons.push([{ text: '🏠 菜单', callback_data: 'start' }]);

  return respond(env, chatId, text, { reply_markup: { inline_keyboard: buttons } }, messageId);
}

export async function cmdPerson(env, chatId, userId, profileId, messageId) {
  if (!profileId || !String(profileId).trim()) return cmdPeople(env, chatId, userId, messageId);

  let profile;
  if (/^\d+$/.test(String(profileId))) {
    profile = await env.DB.prepare('SELECT * FROM person_profiles WHERE id = ? AND user_id = ?').bind(parseInt(profileId), userId).first();
  } else {
    profile = await getPersonProfile(env, userId, profileId);
  }

  if (!profile) {
    const state = randomPersonaState();
    return respond(env, chatId, personaSpeak(state, 'person_not_found', { name: esc(String(profileId)) }), { reply_markup: menuCard() }, messageId);
  }

  const aliases = safeJsonParse(profile.aliases) || [];
  const traits = safeJsonParse(profile.traits) || [];
  const facts = safeJsonParse(profile.key_facts) || [];
  const interactions = safeJsonParse(profile.interactions) || [];

  const sentLabel = profile.sentiment === 'positive' ? '😊 正面' : profile.sentiment === 'negative' ? '😟 负面' : profile.sentiment === 'mixed' ? '🤔 复杂' : '😐 中性';

  let text = `👤 <b>${esc(profile.name)}</b>\n${'━'.repeat(20)}\n`;
  if (profile.relationship) text += `🔗 <b>关系：</b>${esc(profile.relationship)}\n`;
  if (aliases.length) text += `🏷️ <b>别名：</b>${aliases.map(esc).join('、')}\n`;
  if (traits.length) text += `🎭 <b>特征：</b>${traits.map(esc).join('、')}\n`;
  if (facts.length) text += `\n📝 <b>关键信息：</b>\n${facts.map(f => `  • ${esc(f)}`).join('\n')}\n`;
  text += `\n📅 <b>首次出现：</b>${profile.first_seen}\n📅 <b>最近出现：</b>${profile.last_seen}\n📊 <b>提及次数：</b>${profile.mention_count} 次\n💭 <b>情感基调：</b>${sentLabel}\n`;

  if (interactions.length) {
    text += `\n📖 <b>重要互动：</b>\n`;
    for (const ix of interactions.slice(0, 5)) {
      const moodEmoji = ix.mood && MOODS[ix.mood] ? MOODS[ix.mood] : '';
      text += `  · ${ix.date} ${moodEmoji} ${esc(ix.summary)}\n`;
    }
  }

  if (env.DEEPSEEK_API_KEY && interactions.length >= 1) {
    text += `\n💬 <i>正在生成观察笔记...</i>`;
    const sent = await respond(env, chatId, text, {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🔙 返回人物列表', callback_data: 'people_list' }],
          [{ text: '🏠 菜单', callback_data: 'start' }],
        ],
      },
    }, messageId);

    const notes = await aiGeneratePersonNotes(env, userId, profile);
    if (notes && sent?.result?.message_id) {
      const updatedText = text.replace('\n💬 <i>正在生成观察笔记...</i>', `\n💬 <b>日记姬笔记：</b>\n<i>${esc(notes)}</i>`);
      try {
        await tg(env, 'editMessageText', {
          chat_id: chatId, message_id: sent.result.message_id,
          text: updatedText, parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: '🔙 返回人物列表', callback_data: 'people_list' }],
              [{ text: '🏠 菜单', callback_data: 'start' }],
            ],
          },
        });
      } catch { /* ignore */ }
    }
    return;
  }

  return respond(env, chatId, text, {
    reply_markup: {
      inline_keyboard: [
        [{ text: '🔙 返回人物列表', callback_data: 'people_list' }],
        [{ text: '🏠 菜单', callback_data: 'start' }],
      ],
    },
  }, messageId);
}

// ── /question ──

export async function cmdQuestion(env, chatId, userId, messageId) {
  const hasAI = !!env.DEEPSEEK_API_KEY;

  try {
    if (!hasAI) {
      return respond(env, chatId,
        '💭 配置 <code>DEEPSEEK_API_KEY</code> 后，就能根据最新日记收到个性化提问。',
        { reply_markup: menuCard() }, messageId
      );
    }

    const loading = await respond(env, chatId, '💭 让我看看你最近写了什么…', {}, messageId);
    const editId = loading?.result?.message_id || messageId;
    const generated = await generateDailyQuestions(env, userId, { limit: 1 });
    if (!generated) {
      return respond(env, chatId,
        '💭 刚才没找到适合现在的提问。想写什么都可以，不用等我出题 ✍️',
        { reply_markup: menuCard() }, editId
      );
    }

    const text = personaSpeak(randomPersonaState(), 'question_intro') +
      `${markdownToHtml(generated.questions[0])}\n\n<i>回复这条消息就可以写今天的日记 ✍️</i>`;

    const result = await respond(env, chatId, text, {
      reply_markup: {
        inline_keyboard: [
          [{ text: '✍️ 写日记', callback_data: 'write_more' }],
          [{ text: '🔄 换一个问题', callback_data: 'question' }, { text: '🏠 菜单', callback_data: 'start' }],
        ],
      },
    }, editId);
    if (result?.ok) await rememberAskedQuestions(env, userId, generated);
    return result;
  } catch (err) {
    console.error('cmdQuestion error:', err.message);
    return respond(env, chatId,
      '💭 提问功能出错了…\n\n' + esc(err.message) + '\n\n暂时不影响其他功能 ✍️',
      { reply_markup: menuCard() }, messageId
    );
  }
}
