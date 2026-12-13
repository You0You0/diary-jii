// ============================================================
// 日记姬 (Diary Jii) — 工具函数
// ============================================================

import { STOP_WORDS } from './constants.js';

// ── 日期/时间 ──

export function today() {
  const now = new Date();
  const shanghai = new Date(now.getTime() + 8 * 3600 * 1000);
  return shanghai.toISOString().split('T')[0];
}

export function nowTime() {
  const now = new Date();
  const shanghai = new Date(now.getTime() + 8 * 3600 * 1000);
  return `${String(shanghai.getUTCHours()).padStart(2, '0')}:${String(shanghai.getUTCMinutes()).padStart(2, '0')}`;
}

export function fmtTime(isoStr) {
  const d = new Date(isoStr);
  const shanghai = new Date(d.getTime() + 8 * 3600 * 1000);
  return `${String(shanghai.getUTCHours()).padStart(2, '0')}:${String(shanghai.getUTCMinutes()).padStart(2, '0')}`;
}

export function shiftDate(dateStr, offset) {
  const parts = dateStr.split('-').map(Number);
  const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + offset));
  return d.toISOString().split('T')[0];
}

export function shiftMonth(yearMonth, offset) {
  const [y, m] = yearMonth.split('-').map(Number);
  const d = new Date(y, m - 1 + offset, 1);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

// ── 数组/字符串 ──

export function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

export function cleanPreview(content) {
  return content
    .replace(/\n+─{5,}\n+/g, '\n')
    .replace(/\n+/g, ' · ')
    .slice(0, 60);
}

export function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

// ── HTML 转义 ──

export function esc(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escapeHtmlCode(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── JSON ──

export function safeJsonParse(str) {
  if (!str || typeof str !== 'string') return null;
  try { return JSON.parse(str); } catch { return null; }
}

// ── 连续天数 ──

export function calcStreak(dates) {
  if (dates.length === 0) return 0;
  let streak = 0;
  const daySet = new Set(dates);
  let check = today();
  while (daySet.has(check)) {
    streak++;
    const d = new Date(check + 'T00:00:00+08:00');
    d.setDate(d.getDate() - 1);
    check = d.toISOString().split('T')[0];
  }
  return streak;
}

// ── 情绪重算 ──

export function recalcSentiment(interactions) {
  if (!interactions || !interactions.length) return 'neutral';
  const moods = interactions.map(i => i.mood || '').filter(Boolean);
  if (!moods.length) return 'neutral';

  let pos = 0, neg = 0;
  const positiveSet = new Set(['开心','兴奋','感恩','期待','温暖','愉快','感动','欣慰','惊喜','满足']);
  const negativeSet = new Set(['难过','焦虑','生气','疲惫','失望','烦躁','委屈','伤心','愤怒','沮丧']);

  for (const mood of moods) {
    if (positiveSet.has(mood)) pos++;
    else if (negativeSet.has(mood)) neg++;
  }

  if (pos > neg * 2) return 'positive';
  if (neg > pos * 2) return 'negative';
  if (pos > 0 && neg > 0) return 'mixed';
  return 'neutral';
}

// ── Telegram Bot 元信息 ──

let _botUsernameCache = null;
let _botUsernameAt = 0;
const BOT_USERNAME_TTL_MS = 60 * 60 * 1000; // 1 小时缓存

/**
 * 获取 bot 用户名（getMe + 内存缓存）。
 * 用于生成 t.me 深链 (start 参数)，纯 fetch 无 DB 依赖。
 */
export async function getBotUsername(env) {
  if (_botUsernameCache && (Date.now() - _botUsernameAt) < BOT_USERNAME_TTL_MS) return _botUsernameCache;
  try {
    const resp = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getMe`);
    const data = await resp.json();
    if (data.ok && data.result?.username) {
      _botUsernameCache = data.result.username;
      _botUsernameAt = Date.now();
      return _botUsernameCache;
    }
  } catch (e) {
    console.warn('[getBotUsername] failed:', e.message);
  }
  return _botUsernameCache; // 保留旧缓存（可能为 null）
}

// ── 关键词提取（中文分词）──

export function extractKeywords(text) {
  if (!text) return [];
  const terms = [];
  // 2-gram
  for (let i = 0; i < text.length - 1; i++) {
    const bigram = text.slice(i, i + 2);
    if (/^[一-鿿]{2}$/.test(bigram) && !STOP_WORDS.has(bigram)) {
      terms.push(bigram);
    }
  }
  // 3-gram
  for (let i = 0; i < text.length - 2; i++) {
    const trigram = text.slice(i, i + 3);
    if (/^[一-鿿]{3}$/.test(trigram) && !STOP_WORDS.has(trigram)) {
      terms.push(trigram);
    }
  }
  return [...new Set(terms)];
}

// ── 对话收束触发词检测 ──

export function isWrapTrigger(text) {
  return /^(就这样吧|生成日记)[。！!]*$/.test(text.trim());
}
