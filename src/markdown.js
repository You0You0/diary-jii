// ============================================================
// 日记姬 (Diary Jii) — Markdown → Telegram HTML 转换
// ============================================================

import { escapeHtmlCode } from './utils.js';

/**
 * 将 AI 返回的 Markdown 文本转换为 Telegram 兼容的 HTML。
 * 参考 telegramllm.js 的 markdownToTelegramHTML，做简化适配。
 *
 * 策略：保护代码 → HTML 转义 → 转换行首标记 → 行内格式化 → 恢复代码
 */
export function markdownToHtml(text) {
  if (!text || typeof text !== 'string') return text;

  const PCB = '\x00CB';  // code block placeholder
  const PIC = '\x00IC';  // inline code placeholder
  const PHD = '\x00HD';  // heading placeholder
  const PBQ = '\x00BQ';  // blockquote placeholder
  const PLI = '\x00LI';  // list item placeholder
  const PEND = '\x00';

  // ── Step 1: 保护代码块（``` ... ```）──
  const codeBlocks = [];
  text = text.replace(/```(\S*)\n?([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push({ lang: lang || '', code });
    return `${PCB}${idx}${PEND}`;
  });

  // ── Step 2: 保护行内代码（`...`）──
  const inlineCodes = [];
  text = text.replace(/(?<!`)`([^`\n]+)`(?!`)/g, (_m, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(code);
    return `${PIC}${idx}${PEND}`;
  });

  // ── Step 2.5: 保护 markdown 表格（Telegram 不支持表格，转成友好文本）──
  // 识别连续的 | x | y | 行块；分隔行 |---|---| 删除；列间用全角 ｜ 分隔
  text = text.replace(/(?:^|\n)((?:\|[^\n]*\|\s*\n?)+)/g, (match, table) => {
    const lines = table.trim().split('\n').map(l => l.trim()).filter(Boolean);
    const out = [];
    for (const line of lines) {
      // 分隔行（| --- | --- | / |:---:|）→ 跳过；数据行含非 |:- 空白 字符
      if (/^[\s|:-]+$/.test(line)) continue;
      // 拆分单元格（去掉首尾空单元格）
      const cells = line.split('|').map(c => c.trim()).filter((c, i, arr) => !(i === 0 && c === '') && !(i === arr.length - 1 && c === ''));
      if (cells.length === 0) continue;
      out.push(cells.join(' ｜ '));
    }
    // 首行是表头 → 加粗（先剥内层 **/__ 防嵌套冲突）；行内不残留 | 以防 spoiler 规则误伤
    if (out.length > 1) out[0] = `**${out[0].replace(/\*\*/g, '').replace(/__/g, '')}**`;
    return `\n${out.join('\n')}\n`;
  });

  // ── Step 3: 保护行首标记（在 HTML 转义之前）──
  text = text.replace(/^(#{1,6})\s+(.+)$/gm, (_m, hashes, content) =>
    `${PHD}${hashes.length}${PEND}${content.trim()}${PHD}E${PEND}`);
  text = text.replace(/(?:^|\n)((?:>\s?[^\n]*\n?)+)/g, (match) => {
    const inner = match.replace(/^>\s?/gm, '').replace(/\n$/, '');
    return `\n${PBQ}${PEND}${inner}${PBQ}E${PEND}\n`;
  });
  text = text.replace(/^([\s]*)[-*+]\s+(.+)$/gm, (_m, indent, content) =>
    `${indent}${PLI}${PEND}${content}`);

  // ── Step 4: HTML 转义剩余文本 ──
  text = text.replace(/[&<>]/g, m =>
    m === '&' ? '&amp;' : m === '<' ? '&lt;' : '&gt;');

  // ── Step 5: 转换行首标记为 HTML ──
  text = text.replace(new RegExp(`${PHD}\\d${PEND}(.+?)${PHD}E${PEND}`, 'g'), '<b>$1</b>');
  text = text.replace(new RegExp(`${PBQ}${PEND}([\\s\\S]*?)${PBQ}E${PEND}`, 'g'), '<blockquote>$1</blockquote>');
  text = text.replace(new RegExp(`${PLI}${PEND}`, 'g'), '• ');

  // ── Step 6: 行内格式化 ──
  text = text.replace(/^[\s]*[-*_]{3,}\s*$/gm, '─'.repeat(20));
  text = text.replace(/\|\|(.+?)\|\|/g, '<span class="tg-spoiler">$1</span>');
  text = text.replace(/\*\*\*(.+?)\*\*\*/g, '<b><i>$1</i></b>');
  text = text.replace(/~~(.+?)~~/g, '<s>$1</s>');
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label, url) => {
    const trimmed = url.trim();
    // 安全：过滤危险 URL scheme，只允许 http/https
    if (/^(javascript|data|vbscript):/i.test(trimmed)) return label;
    const safeUrl = trimmed.replace(/"/g, '&quot;');
    return `<a href="${safeUrl}">${label}</a>`;
  });
  text = text.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  text = text.replace(/(?<!\w)__(.+?)__(?!\w)/g, '<b>$1</b>');
  text = text.replace(/(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g, '<i>$1</i>');
  text = text.replace(/(?<!\w)_(.+?)_(?!\w)/g, '<i>$1</i>');
  text = text.replace(/(?<!=")(https?:\/\/[^\s<>"']+)(?!"\s*>)/g, '<a href="$1">$1</a>');

  // ── Step 7: 恢复代码 ──
  for (let i = 0; i < inlineCodes.length; i++) {
    const placeholder = `${PIC}${i}${PEND}`;
    text = text.replace(placeholder, `<code>${escapeHtmlCode(inlineCodes[i])}</code>`);
  }
  for (let i = 0; i < codeBlocks.length; i++) {
    const placeholder = `${PCB}${i}${PEND}`;
    text = text.replace(placeholder, `<pre><code>${escapeHtmlCode(codeBlocks[i].code)}</code></pre>`);
  }

  return text;
}
