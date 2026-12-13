// ============================================================
// 日记姬 (Diary Jii) — 日记→小说/诗集 自动生成
// ============================================================

import { DEEPSEEK_API, DEEPSEEK_MODEL, NOVEL_MODES, NOVEL_RANGES } from './constants.js';
import { today, nowTime, esc } from './utils.js';
import { getPersonaState, randomPersonaState } from './persona.js';

// ── Telegram 辅助 ──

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

async function respond(env, chatId, text, opts = {}, messageId) {
  if (messageId) {
    try {
      return await tg(env, 'editMessageText', {
        chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML',
        reply_markup: opts.reply_markup,
      });
    } catch { /* fall through */ }
  }
  return tg(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...opts });
}

// ── 内部函数 ──

async function novelProgress(env, chatId, messageId, text) {
  try {
    await tg(env, 'editMessageText', {
      chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML',
    });
  } catch { /* ignore */ }
}

export function compressEntries(entries, maxCharsPerEntry = 500) {
  let text = '';
  for (const e of entries) {
    const moodTag = e.mood ? ` [${e.mood}]` : '';
    const content = e.content.length > maxCharsPerEntry
      ? e.content.slice(0, maxCharsPerEntry) + '…'
      : e.content;
    text += `📅 ${e.date}${moodTag}\n${content.replace(/\n+/g, ' ')}\n\n`;
  }
  return text;
}

async function callDeepSeek(env, messages, maxTokens = 2000, temperature = 0.7, tokenCounter = null) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return null;
  try {
    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL, messages, temperature, max_tokens: maxTokens,
        thinking: { type: 'disabled' },
      }),
    });
    if (!resp.ok) { console.error('DeepSeek novel error:', resp.status); return null; }
    const data = await resp.json();
    const content = data.choices?.[0]?.message?.content?.trim();
    if (content && tokenCounter) { tokenCounter.used += (data.usage?.total_tokens || 0); }
    return content || null;
  } catch (err) { console.error('callDeepSeek error:', err.message); return null; }
}

// ── AI 生成：自传 ──

export async function aiGenerateAutobio(env, entries, styleKey, personaState, progressMsgId, chatId) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return null;

  const styleLabel = NOVEL_MODES.autobio.styles[styleKey] || '平实自然';
  const diaryDigest = compressEntries(entries, 400);
  const traitDef = personaState.traitDef;
  const moodCounts = {};
  for (const e of entries) { if (e.mood) moodCounts[e.mood] = (moodCounts[e.mood] || 0) + 1; }
  const topMoods = Object.entries(moodCounts).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([m, c]) => `${m}(${c}篇)`).join('、');

  const totalTokens = { used: 0 };

  await novelProgress(env, chatId, progressMsgId,
    `📖 <b>自传生成中…</b>\n\n🧠 AI 正在阅读你的 ${entries.length} 篇日记，构思大纲…\n\n<i>这一步需要 5-10 秒</i>`
  );

  const outlineResp = await callDeepSeek(env, [
    { role: 'system', content: `你是资深传记作家。从日记中提取主线，为自传拟定章节大纲。

要求：
1. 分析日记中的核心主题、关键事件、情感弧线
2. 按主题（而非时间）组织 3-5 个章节
3. 每个章节包含：标题、主题概述、覆盖的日记日期范围
4. 写作风格：${styleLabel}
5. 保留用户原始口吻，不要过度美化

返回 JSON：
{"title": "自传标题（有文学感，10字以内）", "chapters": [{"chapter_title": "章标题", "theme": "主题概述", "date_range": "涉及日期", "key_diary_dates": ["YYYY-MM-DD", ...]}]}` },
    { role: 'user', content: `日记作者是一个${traitDef.label}的人。\n主要情绪：${topMoods}\n\n日记摘要：\n${diaryDigest.slice(0, 5000)}\n\n请分析并拟大纲。` },
  ], 2000, 0.7, totalTokens);

  if (!outlineResp) return null;
  let outline;
  try { outline = JSON.parse(outlineResp.match(/\{[\s\S]*\}/)?.[0] || outlineResp); } catch { return null; }
  if (!outline.chapters?.length) return null;

  const chapters = [];
  for (let i = 0; i < outline.chapters.length; i++) {
    const ch = outline.chapters[i];
    await novelProgress(env, chatId, progressMsgId,
      `📖 <b>自传生成中…</b>\n\n✍️ 正在撰写第 ${i + 1}/${outline.chapters.length} 章：<b>${esc(ch.chapter_title)}</b>\n\n<i>${styleLabel} · ${traitDef.label}</i>`
    );

    const chDates = ch.key_diary_dates || [];
    const chEntries = chDates.length > 0
      ? entries.filter(e => chDates.includes(e.date))
      : entries.slice(Math.floor(i * entries.length / outline.chapters.length), Math.floor((i + 1) * entries.length / outline.chapters.length));

    const chDigest = compressEntries(chEntries, 500);

    const chResp = await callDeepSeek(env, [
      { role: 'system', content: `你是资深传记作家。为自传撰写一个章节。

写作要求：
- 风格：${styleLabel}
- 以第一人称"我"展开叙事
- 用 AI 生成的流畅叙事作为骨架，自然穿插原始日记片段作为"引文"（用「」括起来引用）
- 本章主题：${ch.theme}
- 不要写成流水账，要有起承转合
- 600-1200 字
- 开头用 "## ${ch.chapter_title}" 作为章节标题` },
      { role: 'user', content: `本章主题：${ch.theme}\n涉及日记：\n${chDigest.slice(0, 3000)}\n\n请撰写第${i + 1}章。` },
    ], 2000, 0.8, totalTokens);

    if (chResp) chapters.push(chResp.trim());
  }

  if (chapters.length === 0) return null;

  let book = `╔══════════════════════════════════════╗\n`;
  book += `║     📖  ${outline.title || '我的故事'}     ║\n`;
  book += `║   日记姬 · 自动生成自传                  ║\n`;
  book += `╚══════════════════════════════════════╝\n\n`;
  book += `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`;
  book += `  基于 ${entries.length} 篇日记 · ${styleLabel}风格\n`;
  book += `  生成时间：${today()} ${nowTime()}\n`;
  book += `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n\n`;

  for (const ch of chapters) { book += ch + '\n\n' + '─'.repeat(40) + '\n\n'; }

  book += `\n📖 — 全书完 —\n`;
  book += `感谢你记录下这些珍贵的时光。\n日记姬 永远在这里倾听 🌸\n`;

  return { content: book, title: outline.title || '我的故事', tokens: totalTokens.used };
}

// ── AI 生成：诗集 ──

export async function aiGeneratePoetry(env, entries, styleKey, personaState, progressMsgId, chatId) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return null;

  const styleLabel = NOVEL_MODES.poetry.styles[styleKey] || '现代诗';
  const styleGuide = {
    m: '现代诗风格：自由分行，意象丰富，语言凝练，每首 8-16 行',
    g: '古风风格：五言或七言为主，可押韵，有古典意境，每首 4-8 句',
    h: '俳句风格：三行，5-7-5 音节，有季语感，留白深远',
    f: '自由诗风格：完全不拘形式，意识流，语言可以破碎而美',
  };
  const totalTokens = { used: 0 };

  await novelProgress(env, chatId, progressMsgId,
    `📝 <b>诗集生成中…</b>\n\n🧠 AI 正在将 ${entries.length} 篇日记提炼为诗句…\n\n<i>${styleLabel} · 逐篇转化</i>`
  );

  const moodGroups = {};
  for (const e of entries) {
    const mood = e.mood || '未分类';
    if (!moodGroups[mood]) moodGroups[mood] = [];
    moodGroups[mood].push(e);
  }

  const groupNames = {
    '开心': '🌼 喜悦之章', '兴奋': '🌼 喜悦之章', '期待': '🌼 喜悦之章',
    '难过': '🌧️ 悲伤之章', '焦虑': '🌧️ 悲伤之章', '生气': '🌧️ 悲伤之章', '疲惫': '🌧️ 悲伤之章',
    '平静': '🍃 宁静之章', '感恩': '🍃 宁静之章',
    '无聊': '🌫️ 日常之章', '未分类': '🌫️ 日常之章',
  };

  const poems = [];
  const moodOrder = ['🌼 喜悦之章', '🌧️ 悲伤之章', '🍃 宁静之章', '🌫️ 日常之章'];

  for (const chapterName of moodOrder) {
    const groupEntries = [];
    for (const [mood, label] of Object.entries(groupNames)) {
      if (label === chapterName && moodGroups[mood]) { groupEntries.push(...moodGroups[mood]); }
    }
    if (groupEntries.length === 0) continue;

    const selected = groupEntries.slice(0, 7);
    const digest = compressEntries(selected, 300);

    const poemResp = await callDeepSeek(env, [
      { role: 'system', content: `你是诗人。将日记片段转化为诗歌。

风格：${styleGuide[styleKey] || styleGuide.m}
章节：${chapterName}

要求：
- 为每篇日记写一首短诗（标出日期）
- 保持日记中的核心情感和意象，但用诗的语言重新表达
- 每首诗之间用空行分隔
- 先写章节标题 "## ${chapterName}"，再写各首诗` },
      { role: 'user', content: `${chapterName}的日记：\n${digest.slice(0, 3000)}\n\n请为每篇日记写一首${styleLabel}。` },
    ], 2500, 0.9, totalTokens);

    if (poemResp) poems.push(`## ${chapterName}\n\n${poemResp.trim()}`);
  }

  if (poems.length === 0) return null;

  let book = `╔══════════════════════════════════════╗\n`;
  book += `║     📝  诗集：时光的切片                ║\n`;
  book += `║   日记姬 · ${styleLabel}集              ║\n`;
  book += `╚══════════════════════════════════════╝\n\n`;
  book += `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`;
  book += `  基于 ${entries.length} 篇日记 · ${styleLabel}\n`;
  book += `  生成时间：${today()} ${nowTime()}\n`;
  book += `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n\n`;

  book += poems.join('\n\n' + '─'.repeat(40) + '\n\n');
  book += `\n\n📝 — 诗集完 —\n每一首诗，都是你活过的证据。\n日记姬 🌸\n`;

  return { content: book, title: '时光的切片', tokens: totalTokens.used };
}

// ── AI 生成：改编小说 ──

export async function aiGenerateFiction(env, entries, styleKey, personaState, progressMsgId, chatId) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return null;

  const styleLabel = NOVEL_MODES.fiction.styles[styleKey] || '现实主义';
  const styleGuide = {
    r: '现实主义风格：细腻真实，注重日常生活的质感和人物内心',
    x: '悬疑氛围：埋下伏笔，营造紧张感，让读者忍不住想知道接下来发生什么',
    f: '奇幻色彩：在真实基础上增添魔幻元素，现实与超现实交织',
  };
  const diaryDigest = compressEntries(entries, 350);
  const totalTokens = { used: 0 };

  await novelProgress(env, chatId, progressMsgId,
    `📚 <b>小说生成中…</b>\n\n🧠 AI 正在分析 ${entries.length} 篇日记，构思故事情节…\n\n<i>${styleLabel} · 隐私保护模式</i>`
  );

  const fictionResp = await callDeepSeek(env, [
    { role: 'system', content: `你是短篇小说作家。基于真实日记改编虚构故事。

要求：
- 风格：${styleGuide[styleKey] || styleGuide.r}
- 使用第三人称（"他/她"），不再使用"我"
- 自动模糊隐私信息：真实人名→化名，具体地名→模糊描述
- 基于日记中的真实经历和情感，但可以适当虚构情节增加戏剧性
- 1500-2500 字，完整的短篇结构：开头、发展、高潮、结尾
- 给故事取一个标题
- 开头用 "## 标题" 的格式
- 在故事末尾加一段"作者注"：说明这个故事基于哪些真实日记（日期列表）

日记中的情感和事件是真实的，请尊重它们，虚构只发生在连接和表达层面。` },
    { role: 'user', content: `日记素材：\n${diaryDigest.slice(0, 6000)}\n\n请基于这些真实日记，创作一篇${styleLabel}改编短篇小说。` },
  ], 4000, 0.85, totalTokens);

  if (!fictionResp) return null;

  const titleMatch = fictionResp.match(/^##\s*(.+?)(?:\n|$)/);
  const title = titleMatch ? titleMatch[1].trim() : '改编故事';

  let book = `╔══════════════════════════════════════╗\n`;
  book += `║     📚  改编小说                      ║\n`;
  book += `║   日记姬 · ${styleLabel}              ║\n`;
  book += `╚══════════════════════════════════════╝\n\n`;
  book += `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`;
  book += `  基于 ${entries.length} 篇真实日记改编\n`;
  book += `  风格：${styleLabel} · 第三人称 · 隐私保护\n`;
  book += `  生成时间：${today()} ${nowTime()}\n`;
  book += `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n\n`;
  book += fictionResp.trim();
  book += `\n\n📚 — 故事完 —\n\n`;
  book += `<i>本故事基于真实日记改编，人物和地名已做模糊化处理。</i>\n日记姬 🌸\n`;

  return { content: book, title, tokens: totalTokens.used };
}

// ── 命令入口 ──

async function menuCard() {
  return {
    inline_keyboard: [
      [{ text: '💬 对话写日记', callback_data: 'conv_start' }, { text: '📖 读今天', callback_data: 'read_today' }],
      [{ text: '📊 本月统计', callback_data: 'stats_this_month' }, { text: '📚 日记列表', callback_data: 'list_this_month' }],
      [{ text: '🎭 心情', callback_data: 'moods' }, { text: '🏷️ 标签', callback_data: 'tags' }],
      [{ text: '👤 人物档案', callback_data: 'people_list' }, { text: '📖 生成小说', callback_data: 'novel_start' }],
      [{ text: '🧠 AI分析', callback_data: 'analyze' }, { text: '💭 提问', callback_data: 'question' }],
      [{ text: '📤 导出', callback_data: 'export_this_month' }, { text: '🔄 刷新', callback_data: 'start' }],
    ],
  };
}

export async function cmdNovel(env, chatId, userId, messageId) {
  const countRes = await env.DB.prepare(
    'SELECT COUNT(*) as total FROM entries WHERE user_id = ?'
  ).bind(userId).first();
  const total = countRes?.total || 0;

  if (total < 3) {
    const { personaSpeak } = await import('./persona.js');
    const pState = randomPersonaState();
    const msg = personaSpeak(pState, 'question_no_data').replace('想不出好问题', '生成小说') +
      `\n\n📖 目前只有 <b>${total}</b> 篇日记\n至少需要 3 篇才能开始哦～继续写吧 ✍️`;
    return respond(env, chatId, msg, { reply_markup: menuCard() }, messageId);
  }

  let text = `📖 <b>日记自动生成小说</b>\n\n📚 你已写了 <b>${total}</b> 篇日记\n\n<b>选择生成模式：</b>`;

  const buttons = [];
  for (const [key, mode] of Object.entries(NOVEL_MODES)) {
    const ok = total >= mode.minEntries;
    const hint = ok ? '' : `（需≥${mode.minEntries}篇）`;
    const label = `${mode.emoji} ${mode.label}${hint}`;
    if (ok) buttons.push([{ text: label, callback_data: `nov_m_${key}` }]);
    else buttons.push([{ text: `🔒 ${mode.label}${hint}`, callback_data: 'nov_insufficient' }]);
  }
  buttons.push([{ text: '🏠 菜单', callback_data: 'start' }]);

  return respond(env, chatId, text, { reply_markup: { inline_keyboard: buttons } }, messageId);
}

export async function novelShowStyles(env, chatId, userId, modeKey, messageId) {
  const mode = NOVEL_MODES[modeKey];
  if (!mode) return respond(env, chatId, '⚠️ 模式不存在', { reply_markup: menuCard() }, messageId);

  const countRes = await env.DB.prepare(
    'SELECT COUNT(*) as total FROM entries WHERE user_id = ?'
  ).bind(userId).first();
  const total = countRes?.total || 0;

  let text = `📖 <b>日记生成小说</b>\n\n模式：<b>${mode.label}</b>\n${mode.desc}\n📚 可用日记：<b>${total}</b> 篇\n\n<b>选择风格：</b>`;

  const buttons = [];
  for (const [sk, sl] of Object.entries(mode.styles)) {
    buttons.push([{ text: sl, callback_data: `nov_s_${modeKey}_${sk}` }]);
  }
  buttons.push([{ text: '↩️ 返回选择模式', callback_data: 'novel_start' }]);

  return respond(env, chatId, text, { reply_markup: { inline_keyboard: buttons } }, messageId);
}

export async function novelShowRanges(env, chatId, userId, modeKey, styleKey, messageId) {
  const mode = NOVEL_MODES[modeKey];
  if (!mode) return respond(env, chatId, '⚠️ 模式不存在', { reply_markup: menuCard() }, messageId);

  const styleLabel = mode.styles[styleKey] || '默认';

  let text = `📖 <b>日记生成小说</b>\n\n模式：<b>${mode.label}</b>\n风格：<b>${styleLabel}</b>\n\n<b>选择日记范围：</b>`;

  const buttons = [];
  for (const [rk, rd] of Object.entries(NOVEL_RANGES)) {
    buttons.push([{ text: rd.label, callback_data: `nov_r_${modeKey}_${styleKey}_${rk}` }]);
  }
  buttons.push([{ text: `↩️ 返回选风格`, callback_data: `nov_m_${modeKey}` }]);

  return respond(env, chatId, text, { reply_markup: { inline_keyboard: buttons } }, messageId);
}

export async function novelGenerate(env, chatId, userId, modeKey, styleKey, rangeKey, messageId) {
  const mode = NOVEL_MODES[modeKey];
  const range = NOVEL_RANGES[rangeKey];
  if (!mode || !range) {
    return respond(env, chatId, '⚠️ 参数无效，请重新 /novel', { reply_markup: menuCard() }, messageId);
  }

  const styleLabel = mode.styles[styleKey] || '默认';

  const loading = await respond(env, chatId,
    `📖 <b>${mode.label}生成中…</b>\n\n📚 正在读取日记…`,
    {}, messageId
  );
  const progressMsgId = loading?.result?.message_id || messageId;

  const entries = (await env.DB.prepare(
    `SELECT * FROM entries WHERE user_id = ? AND ${range.sql} ORDER BY date ASC`
  ).bind(userId).all()).results;

  if (entries.length < 2) {
    return respond(env, chatId,
      `📖 <b>${mode.label}</b>\n\n📭 ${range.label}内日记不足（${entries.length} 篇）\n至少需要 2 篇才能生成～`,
      { reply_markup: menuCard() }, progressMsgId
    );
  }

  const personaState = await getPersonaState(env, userId).catch(() => randomPersonaState());

  let result;
  switch (modeKey) {
    case 'autobio': result = await aiGenerateAutobio(env, entries, styleKey, personaState, progressMsgId, chatId); break;
    case 'poetry':  result = await aiGeneratePoetry(env, entries, styleKey, personaState, progressMsgId, chatId); break;
    case 'fiction': result = await aiGenerateFiction(env, entries, styleKey, personaState, progressMsgId, chatId); break;
    default: return respond(env, chatId, '⚠️ 未知模式', { reply_markup: menuCard() }, progressMsgId);
  }

  if (!result || !result.content) {
    return respond(env, chatId,
      `📖 <b>${mode.label}</b>\n\n⚠️ AI 生成失败，请稍后重试\n<i>可能是 API 暂时不可用</i>`,
      { reply_markup: menuCard() }, progressMsgId
    );
  }

  await env.DB.prepare(
    'INSERT INTO generated_books (user_id, mode, style, date_range, title, content, entry_count, tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(userId, modeKey, styleLabel, range.label, result.title, result.content, entries.length, result.tokens).run();

  await novelProgress(env, chatId, progressMsgId,
    `📖 <b>${mode.label}</b>\n\n✅ 生成完成！\n📚 ${entries.length} 篇日记 · ${styleLabel} · ${range.label}\n🧠 消耗约 ${result.tokens} tokens\n\n📦 正在打包文件…`
  );

  const encoder = new TextEncoder();
  const data = encoder.encode(result.content);
  const safeFilename = `${mode.label.replace(/[^\w一-鿿]/g, '_')}_${today()}.txt`;
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('document', new Blob([data], { type: 'text/plain;charset=utf-8' }), safeFilename);
  form.append('caption', `${mode.emoji} <b>${result.title}</b>\n${styleLabel} · ${range.label} · 基于 ${entries.length} 篇日记`);

  const fileResp = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: 'POST', body: form });

  const fileOk = fileResp.ok;
  await novelProgress(env, chatId, progressMsgId,
    `📖 <b>${mode.label} — ${result.title}</b>\n\n✅ 生成完成！\n📚 ${entries.length} 篇日记\n🎨 ${styleLabel} · ${range.label}\n🧠 ~${result.tokens} tokens\n${fileOk ? '📤 文件已发送 ↓' : '⚠️ 文件发送失败，请稍后重试'}\n\n<i>/novel 再次生成</i>`
  );

  await respond(env, chatId, '📖 生成完成！', { reply_markup: menuCard() });
  return fileResp;
}
