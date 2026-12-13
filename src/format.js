// ============================================================
// 日记姬 (Diary Jii) — 格式化输出
// ============================================================

import { MOODS, MAX_TG_MSG_LEN, MEDIA_LABELS } from './constants.js';
import { esc, cleanPreview, fmtTime, today } from './utils.js';

// ── 标签格式 ──

export function fmtTags(tags) {
  if (!tags || tags.length === 0) return '';
  const ai = tags.filter(t => t.source === 'ai');
  const manual = tags.filter(t => t.source === 'manual');
  const aiGroups = new Map();
  for (const t of ai) {
    const seq = t.write_seq ?? 0;
    if (!aiGroups.has(seq)) aiGroups.set(seq, []);
    aiGroups.get(seq).push(t);
  }
  let out = '';
  const sortedSeqs = [...aiGroups.keys()].sort((a, b) => a - b);
  for (const seq of sortedSeqs) {
    const items = aiGroups.get(seq).map(t => `#${esc(t.name)}`);
    const label = seq === 0 ? '🤖' : `🤖${seq}`;
    out += `\n${label} ${items.join('  ')}`;
  }
  if (manual.length > 0) {
    out += '\n✋ ' + manual.map(t => `#${esc(t.name)}`).join('  ');
  }
  return '\n🏷️' + out;
}

export function fmtEntry(entry, tags, media = [], botUsername = null) {
  const moodStr = entry.mood ? `${MOODS[entry.mood] || ''} <b>${esc(entry.mood)}</b>\n\n` : '';

  const tagBySeq = new Map();
  for (const t of (tags || [])) {
    if (t.source !== 'ai') continue;
    const seq = t.write_seq ?? 0;
    if (!tagBySeq.has(seq)) tagBySeq.set(seq, []);
    tagBySeq.get(seq).push(t);
  }

  // 媒体按 write_seq 分组：标记内联到对应 segment 之后
  const mediaBySeq = new Map();
  for (const m of (media || [])) {
    const seq = m.write_seq ?? 0;
    if (!mediaBySeq.has(seq)) mediaBySeq.set(seq, []);
    mediaBySeq.get(seq).push(m);
  }

  const segments = entry.content.split(/\n*─{5,}\n*/);

  let contentWithTags = '';
  for (let i = 0; i < segments.length; i++) {
    contentWithTags += esc(segments[i]);
    const seqTags = tagBySeq.get(i);
    if (seqTags && seqTags.length > 0) {
      contentWithTags += '\n🤖 ' + seqTags.map(t => `#${esc(t.name)}`).join('  ');
    }
    // 内联媒体标记（深度链接点击只发该段）
    const seqMedia = mediaBySeq.get(i);
    if (seqMedia && seqMedia.length > 0) {
      const counts = {};
      for (const m of seqMedia) counts[m.media_type] = (counts[m.media_type] || 0) + 1;
      const label = Object.entries(counts).map(([t, c]) => `${MEDIA_LABELS[t]?.emoji || '📎'}×${c}`).join('  ');
      const link = botUsername
        ? ` <a href="https://t.me/${botUsername}?start=att_${entry.id}_${i}">点击查看</a>`
        : '';
      contentWithTags += `\n📎 ${label}${link}`;
    }
    if (i < segments.length - 1) {
      contentWithTags += '\n\n' + '─'.repeat(10) + '\n\n';
    }
  }

  return `<b>📅 ${entry.date}</b>\n${moodStr}${contentWithTags}`;
}

export function fmtMonthHeader(yearMonth) {
  const [y, m] = yearMonth.split('-');
  return `${y}年${parseInt(m, 10)}月`;
}

export function fmtList(entries, yearMonth) {
  if (entries.length === 0) return `📭 <b>${fmtMonthHeader(yearMonth)}</b> 还没有日记记录`;
  let text = `📚 <b>${fmtMonthHeader(yearMonth)} 日记列表</b>\n\n`;
  for (const e of entries) {
    const emoji = e.mood ? MOODS[e.mood] || '📝' : '📝';
    const time = e.created_at ? ` <code>${fmtTime(e.created_at)}</code>` : '';
    const preview = e.preview ? esc(cleanPreview(e.preview)) : '';
    text += `${emoji} <b>${e.date.slice(5)}</b>${time}\n<i>${preview}</i>\n\n`;
  }
  text += `<b>共 ${entries.length} 篇</b>`;
  return text;
}

export function fmtStats(stats, yearMonth) {
  if (stats.total === 0) return `📊 <b>${fmtMonthHeader(yearMonth)}</b>\n\n还没有日记记录 ✍️`;
  const [y, m] = yearMonth.split('-');
  const daysInMonth = new Date(parseInt(y), parseInt(m), 0).getDate();
  const todayDay = today().startsWith(yearMonth) ? parseInt(today().slice(8)) : daysInMonth;
  const rate = Math.round((stats.total / Math.min(todayDay, daysInMonth)) * 100);
  const bar = makeBar(rate, 10);
  let text = `📊 <b>${fmtMonthHeader(yearMonth)} 写作统计</b>\n\n`;
  text += `📝 日记数: <b>${stats.total}</b>\n📈 写作率: ${bar} <b>${rate}%</b>\n🔥 连续天数: <b>${stats.streak} 天</b>`;
  if (stats.moods.length > 0 && stats.moods.some(m => m.mood)) {
    text += `\n\n🎭 <b>情绪分布</b>\n`;
    for (const { mood, count } of stats.moods) {
      if (mood) text += `  ${MOODS[mood] || ''} ${mood}: <b>${count}</b> 天\n`;
    }
    const unmarked = stats.moods.find(m => !m.mood);
    if (unmarked) text += `  ❓ 未标记: <b>${unmarked.count}</b> 天\n`;
  }
  return text;
}

export function makeBar(percent, width) {
  const filled = Math.round(percent / 100 * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}
