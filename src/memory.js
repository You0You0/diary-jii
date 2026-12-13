// ============================================================
// 日记姬 (Diary Jii) — 长期记忆引擎 (Memory Engine)
// ============================================================
// 理论依据：
//   - MemGPT (Packer et al., 2023): 三层记忆架构 + 自编辑记忆
//   - A-Mem (Xu et al., 2025): Zettelkasten 笔记链接 + 记忆演化
//   - MemoryBank (AAAI 2024): Ebbinghaus 遗忘曲线 + 重要性评分
//   - Sumida & Inoue (2025): 心理记忆模型 — 情绪显著性 + 自适应遗忘
// ============================================================

import { DEEPSEEK_API, DEEPSEEK_MODEL } from './constants.js';
import { safeJsonParse, extractKeywords } from './utils.js';
import {
  getMemoryIndex, upsertMemoryIndex, searchMemoryIndex,
  getMemoryLinks, upsertMemoryLink, getLinkedMemories,
  getMemoryStats, updateMemoryRecall,
} from './db.js';

// ── Ebbinghaus 遗忘曲线参数 ──
// 核心公式: R = e^(-t / S)
//    R: 保持率 (0-1)
//    t: 天数
//    S: 记忆强度
// 每次回忆: S_new = S_old × (1 + α × recall_boost)

const EBBIHAUS_BASE_STRENGTH = 30;     // S₀ = 30 天（中等记忆半衰期约21天）
const EBBIHAUS_RECALL_ALPHA = 0.5;     // 每次回忆强度增幅系数
const EBBIHAUS_MIN_STRENGTH = 7;       // 最低强度（7天半衰期）
const EBBIHAUS_MAX_STRENGTH = 365;     // 最大强度（1年半衰期）

// ── 重要性评分权重 ──
const WEIGHT_EMOTIONAL = 0.35;         // 情绪强度权重
const WEIGHT_FREQUENCY = 0.30;         // 提及频率权重
const WEIGHT_RECENCY = 0.20;           // 时间新近度权重
const WEIGHT_SPECIFICITY = 0.15;       // 信息具体度权重

// ── 记忆分层 (MemGPT-inspired) ──
// L1 "核心记忆": importance >= 0.7 — 始终注入 Agent system prompt
// L2 "工作记忆": importance 0.3-0.7 — 按需检索
// L3 "存档记忆": importance < 0.3 — 仅精确搜索时检索

export const MEMORY_TIERS = {
  CORE: { min: 0.7, label: '核心记忆', maxInject: 5 },
  WORKING: { min: 0.3, label: '工作记忆', maxInject: 10 },
  ARCHIVE: { min: 0, label: '存档记忆', maxInject: 0 },
};

// ── 情绪强度映射 (emotion → base strength multiplier) ──
const EMOTION_INTENSITY = {
  '狂喜': 1.0, '愤怒': 0.95, '崩溃': 0.95, '恐惧': 0.9,
  '兴奋': 0.85, '悲伤': 0.85, '焦虑': 0.8, '感动': 0.8,
  '开心': 0.7, '难过': 0.75, '生气': 0.75, '期待': 0.65,
  '感恩': 0.65, '疲惫': 0.5, '平静': 0.4, '无聊': 0.3,
};

// ═══════════════════════════════════════════════════
// 1. 记忆重要性评分引擎
// ═══════════════════════════════════════════════════

/**
 * 计算一条记忆的重要性分数 (0-1)
 * 综合：情绪强度 × 提及频率 × 时间新近度 × 信息具体度
 */
export function calcImportance(memory, entryCount = 0) {
  // 1) 情绪强度 — 取所有 emotion 中最高的强度
  let emotionalScore = 0.4; // 默认中等偏低
  try {
    const emotions = safeJsonParse(memory.emotions) || [];
    if (emotions.length > 0) {
      const intensities = emotions.map(e => {
        const name = typeof e === 'string' ? e : (e.emotion || e.name || '');
        return EMOTION_INTENSITY[name] || 0.4;
      });
      emotionalScore = Math.max(...intensities);
    }
  } catch {}

  // 2) 频率 — mention_count 越高越重要 (log 压缩)
  const mentionCount = memory.mention_count || 1;
  const frequencyScore = Math.min(1, Math.log2(mentionCount + 1) / Math.log2(12));

  // 3) 新近度 — 指数衰减，7天内接近1，30天约0.5
  const daysAgo = memory.daysAgo || 0;
  const recencyScore = Math.exp(-0.0231 * daysAgo); // 30天半衰

  // 4) 具体度 — facts/events 数量越多越具体 (但不是越多越好，上限8)
  let specificityScore = 0.5;
  try {
    const facts = safeJsonParse(memory.facts) || [];
    const events = safeJsonParse(memory.events) || [];
    const detailCount = facts.length + events.length;
    specificityScore = Math.min(1, detailCount / 8);
  } catch {}

  const rawScore =
    emotionalScore * WEIGHT_EMOTIONAL +
    frequencyScore * WEIGHT_FREQUENCY +
    recencyScore * WEIGHT_RECENCY +
    specificityScore * WEIGHT_SPECIFICITY;

  // 用户总日记数很少时适当提升（信息密度高）
  const densityBoost = entryCount < 10 ? 0.15 : entryCount < 30 ? 0.08 : 0;

  return Math.min(1, Math.round((rawScore + densityBoost) * 100) / 100);
}

/**
 * 计算记忆保持率 (Ebbinghaus 遗忘曲线)
 * R = e^(-t / S) where S evolves with each recall
 */
export function calcRetention(daysAgo, strength, recallCount = 0) {
  // 每次回忆增强记忆强度
  const effectiveStrength = strength * (1 + EBBIHAUS_RECALL_ALPHA * recallCount);
  const clampedStrength = Math.max(EBBIHAUS_MIN_STRENGTH, Math.min(EBBIHAUS_MAX_STRENGTH, effectiveStrength));
  return Math.exp(-daysAgo / clampedStrength);
}

/**
 * 根据回忆次数更新记忆强度
 */
export function evolveStrength(baseStrength, recallCount) {
  const evolved = baseStrength * (1 + EBBIHAUS_RECALL_ALPHA * recallCount);
  return Math.round(Math.max(EBBIHAUS_MIN_STRENGTH, Math.min(EBBIHAUS_MAX_STRENGTH, evolved)));
}

// ═══════════════════════════════════════════════════
// 2. 记忆整合引擎 (A-Mem inspired linking)
// ═══════════════════════════════════════════════════

/**
 * 为新建/更新的 memory 寻找相关链接
 * 使用关键词重叠 + 人物重叠 + 话题重叠 三重匹配
 */
export function findMemoryLinks(newMemory, existingMemories, maxLinks = 5) {
  const newKeywords = new Set([
    ...(safeJsonParse(newMemory.topics) || []),
    ...(safeJsonParse(newMemory.facts) || []).flatMap(f =>
      extractKeywords(typeof f === 'string' ? f : (f.text || ''))
    ),
    ...(safeJsonParse(newMemory.events) || []).flatMap(e =>
      extractKeywords(typeof e === 'string' ? e : (e.summary || ''))
    ),
  ].map(k => k.toLowerCase()));

  const newPeople = new Set(
    (safeJsonParse(newMemory.people) || []).map(p =>
      (typeof p === 'string' ? p : (p.name || '')).toLowerCase()
    ).filter(Boolean)
  );

  if (newKeywords.size === 0 && newPeople.size === 0) return [];

  const scored = existingMemories.map(m => {
    let score = 0;
    const mTopics = new Set([
      ...(safeJsonParse(m.topics) || []),
      ...(safeJsonParse(m.facts) || []).flatMap(f =>
        extractKeywords(typeof f === 'string' ? f : (f.text || ''))
      ),
    ].map(k => k.toLowerCase()));

    const mPeople = new Set(
      (safeJsonParse(m.people) || []).map(p =>
        (typeof p === 'string' ? p : (p.name || '')).toLowerCase()
      ).filter(Boolean)
    );

    // 关键词 Jaccard 相似度
    const kwIntersect = [...newKeywords].filter(k => mTopics.has(k)).length;
    const kwUnion = new Set([...newKeywords, ...mTopics]).size;
    if (kwUnion > 0) score += (kwIntersect / kwUnion) * 0.6;

    // 人物重叠
    const pIntersect = [...newPeople].filter(p => mPeople.has(p)).length;
    const pUnion = new Set([...newPeople, ...mPeople]).size;
    if (pUnion > 0) score += (pIntersect / pUnion) * 0.4;

    // 时间越近越可能相关
    if (m.date === newMemory.date) score += 0.15;

    return { memory: m, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.filter(s => s.score > 0.15).slice(0, maxLinks);
}

// ═══════════════════════════════════════════════════
// 3. 记忆上下文构建 (取代 profiles.js 的 buildMemoryContext)
// ═══════════════════════════════════════════════════

/**
 * 构建分层记忆上下文，注入 Agent system prompt
 * L1 核心记忆: 始终注入 (最多 5 条)
 * L2 工作记忆: 按需注入 (最多 10 条)
 */
export async function buildMemoryContextV2(env, userId, context = '', opts = {}) {
  const { maxCore = 5, maxWorking = 10, maxTotal = 15 } = opts;

  try {
    // 同时获取重要性排序的 + 关键词相关的
    const [coreMemories, contextMemories] = await Promise.all([
      getMemoryIndex(env, userId, { minImportance: 0.5, limit: maxCore }),
      context ? searchMemoryIndex(env, userId, context, maxWorking) : Promise.resolve([]),
    ]);

    // 合并去重
    const seen = new Set();
    const all = [];
    for (const m of [...coreMemories, ...contextMemories]) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      all.push(m);
    }
    const selected = all.slice(0, maxTotal);

    if (!selected.length) return '';

    let text = '\n\n📚 <memory_context>\n## 用户的长期记忆（从历史日记中提取）\n';
    for (const m of selected) {
      const facts = safeJsonParse(m.facts) || [];
      const people = safeJsonParse(m.people) || [];
      const events = safeJsonParse(m.events) || [];
      const topics = safeJsonParse(m.topics) || [];
      const tier = m.importance >= 0.7 ? '🔴核心' : m.importance >= 0.3 ? '🟡工作' : '🟢存档';

      const parts = [];
      if (people.length) {
        parts.push(`👤 ${people.map(p => typeof p === 'string' ? p : p.name || p).join('、')}`);
      }
      if (events.length) parts.push(`📌 ${events.slice(0, 2).join('；')}`);
      if (topics.length) parts.push(`🏷️ ${topics.slice(0, 3).join('、')}`);
      // 事实是回答"有哪些人/几个"类问题的关键：取前 4 条而不是 2 条，减少枚举截断
      if (facts.length) parts.push(`💡 ${facts.slice(0, 4).join('；')}`);

      if (parts.length) {
        text += `- ${tier} 📅 ${m.date} | ${parts.join(' | ')}\n`;
      }
    }
    text += '\n你可以自然地在对话中引用这些信息，让用户感到被了解和记住。对于核心记忆(🔴)，可以在恰当的时候主动提及。对于工作记忆(🟡)，当话题相关时自然带入。\n</memory_context>';
    text += '\n⚠️ <i>注意：以上记忆是抽样摘要，不保证完整。当用户询问"有哪些/几个/全部"这类需要穷举的问题时，<b>必须先用 search_diary / fuzzy_search / memory_timeline / search_by_tag 工具在原始日记中核实完整名单</b>，不要仅凭摘要回答。</i>';
    return text;
  } catch (err) {
    console.error('[buildMemoryContextV2] error:', err.message);
    return '';
  }
}

// ═══════════════════════════════════════════════════
// 4. 记忆写时整合 (Write-time consolidation)
// ═══════════════════════════════════════════════════

/**
 * 每次写入 entry_memories 后触发
 * - 计算重要性分数
 * - 建立链接
 * - 触发记忆演化 (更新相关旧记忆)
 */
export async function consolidateMemory(env, userId, entryId, date, opts = {}) {
  if (!env.DEEPSEEK_API_KEY) return false;

  try {
    // 获取刚写入的 memory（必须在 extractMemories 完成之后调用，见 runMemoryPipeline）
    const row = opts.row || await env.DB.prepare(
      'SELECT * FROM entry_memories WHERE entry_id = ? AND user_id = ?'
    ).bind(entryId, userId).first();
    if (!row) {
      console.log(`[consolidateMemory] entry=${entryId} 无 entry_memories，跳过`);
      return false;
    }

    const daysAgo = daysBetween(date, todayUTC());
    const totalEntries = opts.totalEntries ?? await getTotalEntryCount(env, userId);
    const importance = calcImportance({ ...row, daysAgo }, totalEntries);
    const baseStrength = Math.round(EBBIHAUS_BASE_STRENGTH * (0.5 + importance));

    // Upsert 到 memory_index
    await upsertMemoryIndex(env, {
      user_id: userId,
      entry_id: entryId,
      date,
      facts: row.facts, people: row.people, events: row.events,
      topics: row.topics, emotions: row.emotions,
      importance,
      base_strength: baseStrength,
      current_strength: baseStrength,
    });

    // 寻找链接 (A-Mem inspired)。候选池：调用方可传入（回填时复用，省查询）
    const existing = opts.pool || await getMemoryIndex(env, userId, { minImportance: 0.2, limit: 30 });
    const links = findMemoryLinks(
      { ...row, date },
      existing.filter(m => m.entry_id !== entryId),
      5
    );

    for (const link of links) {
      await upsertMemoryLink(env, {
        user_id: userId,
        source_entry_id: entryId,
        target_entry_id: link.memory.entry_id,
        link_type: link.score > 0.5 ? 'strong' : 'weak',
        weight: Math.round(link.score * 100) / 100,
      });
    }

    console.log(`[consolidateMemory] entry=${entryId} importance=${importance} links=${links.length}`);
    return true;
  } catch (err) {
    console.error('[consolidateMemory] error:', err.message);
    return false;
  }
}

/**
 * 写日记后的记忆管线：提取 → 整合 → 演化，必须串行。
 * 以前三步分别丢进 ctx.waitUntil 并发执行，consolidateMemory 总是先于 AI 提取完成，
 * 新日记查不到 entry_memories 直接 return，导致约一半日记从未进入 memory_index、也没有链接。
 */
export async function runMemoryPipeline(env, userId, entryId, date, content, opts = {}) {
  if (!env.DEEPSEEK_API_KEY) return;
  const { extractMemories } = await import('./profiles.js');
  await extractMemories(env, userId, entryId, date, content, { merge: !!opts.isAppend });
  const ok = await consolidateMemory(env, userId, entryId, date);
  if (ok) await evolveLinkedMemories(env, userId, entryId);
}

// 纯媒体占位内容（如 "[15:05] [📷 图片]"）没有提取价值
function isPlaceholderOnly(content) {
  return (content || '').split(/\n*─{5,}\n*/).every(s =>
    s.trim() === '' || /^\[\d{2}:\d{2}\] \[.+\]$/.test(s.trim()) || /^\[.+\]$/.test(s.trim())
  );
}

/**
 * 记忆回填（可重复执行，每次处理一批）：
 *   1. 有 entry_memories 但不在 memory_index 的日记 → 直接整合（不调 AI）
 *   2. 连 entry_memories 都没有的日记 → AI 提取全文后整合
 * 每批数量有上限，避免单次 Worker 调用的子请求/查询数超限；剩余的下次继续。
 */
export async function backfillMemories(env, userId, opts = {}) {
  const { maxIndex = 8, maxExtract = 3 } = opts;
  const result = { indexed: 0, extracted: 0, remaining_index: 0, remaining_extract: 0 };
  if (!env.DEEPSEEK_API_KEY) return result;

  const totalEntries = await getTotalEntryCount(env, userId);

  // 1) 需 AI 提取的
  const noMem = (await env.DB.prepare(
    `SELECT e.id, e.date, e.content FROM entries e
     LEFT JOIN entry_memories em ON em.entry_id = e.id
     WHERE e.user_id = ? AND em.entry_id IS NULL
     ORDER BY e.date ASC`
  ).bind(userId).all()).results.filter(e => !isPlaceholderOnly(e.content));
  result.remaining_extract = noMem.length;

  const { extractMemories } = await import('./profiles.js');
  for (const e of noMem.slice(0, maxExtract)) {
    // 整篇（含多次追加）一次提取，放宽长度上限
    await extractMemories(env, userId, e.id, e.date, e.content, { maxChars: 4000 });
    result.extracted++;
  }
  result.remaining_extract -= result.extracted;

  // 2) 需整合进 memory_index 的
  const unindexed = (await env.DB.prepare(
    `SELECT em.* FROM entry_memories em
     LEFT JOIN memory_index mi ON mi.entry_id = em.entry_id
     WHERE em.user_id = ? AND mi.entry_id IS NULL
     ORDER BY em.date ASC`
  ).bind(userId).all()).results;
  result.remaining_index = unindexed.length;

  if (unindexed.length) {
    // 候选池一次加载，处理过程中把新整合的记忆加进去，让回填的日记之间也能互相链接
    const pool = await getMemoryIndex(env, userId, { minImportance: 0, limit: 200 });
    for (const row of unindexed.slice(0, maxIndex)) {
      const ok = await consolidateMemory(env, userId, row.entry_id, row.date, { row, pool, totalEntries });
      if (ok) {
        pool.push({ ...row });
        result.indexed++;
      }
    }
    result.remaining_index -= result.indexed;
  }

  console.log(`[backfillMemories] user=${userId} ${JSON.stringify(result)}`);
  return result;
}

// ═══════════════════════════════════════════════════
// 5. 记忆检索 (带遗忘曲线 + 重要性排序)
// ═══════════════════════════════════════════════════

/**
 * 智能记忆检索 — 综合关键词匹配 + 重要性 + 遗忘曲线
 */
export async function smartRecallMemories(env, userId, query, opts = {}) {
  const { limit = 10, minImportance = 0, includeArchive = false } = opts;

  const minImp = includeArchive ? 0 : Math.max(minImportance, 0.1);
  const candidates = query
    ? await searchMemoryIndex(env, userId, query, limit * 2)
    : await getMemoryIndex(env, userId, { minImportance: minImp, limit: limit * 2 });

  // 计算综合得分 = 重要性 × 保持率
  const now = new Date();
  const scored = candidates.map(m => {
    const daysAgo = daysBetween(m.date, todayUTC());
    const retention = calcRetention(daysAgo, m.current_strength || m.base_strength || 30, m.recall_count || 0);
    const finalScore = (m.importance || 0.3) * retention;
    return { ...m, retention: Math.round(retention * 100) / 100, finalScore: Math.round(finalScore * 1000) / 1000 };
  });

  scored.sort((a, b) => b.finalScore - a.finalScore);
  return scored.slice(0, limit);
}

// ═══════════════════════════════════════════════════
// 6. 记忆演化触发器 (A-Mem: new info → update old notes)
// ═══════════════════════════════════════════════════

/**
 * 当相关新记忆出现时，更新旧记忆的 importance 和 strength
 * 被链接到的旧记忆：重要性微升 (+0.05)、强度微升 (+5天)
 */
export async function evolveLinkedMemories(env, userId, entryId) {
  try {
    const links = await getMemoryLinks(env, entryId);
    for (const link of links) {
      const target = link.target_entry_id;
      await env.DB.prepare(
        `UPDATE memory_index SET
           importance = MIN(1, importance + 0.03),
           current_strength = MIN(${EBBIHAUS_MAX_STRENGTH}, current_strength + 3),
           updated_at = ?
         WHERE entry_id = ? AND user_id = ?`
      ).bind(new Date().toISOString(), target, userId).run();
    }
    if (links.length > 0) {
      console.log(`[evolveLinkedMemories] evolved ${links.length} linked memories from entry=${entryId}`);
    }
  } catch (err) {
    console.error('[evolveLinkedMemories] error:', err.message);
  }
}

// ═══════════════════════════════════════════════════
// 7. AI 驱动深度整合 (Cron 任务 — 周/月)
// ═══════════════════════════════════════════════════

/**
 * AI 驱动的记忆深度整合
 * - 去重合并相似记忆
 * - 发现跨条目模式
 * - 提炼长期趋势
 */
export async function aiDeepConsolidate(env, userId) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return null;

  try {
    // 获取最近 30 天的高重要性记忆
    const recent = await getMemoryIndex(env, userId, { minImportance: 0.3, limit: 30 });
    if (recent.length < 5) return { consolidated: 0, patterns: [] };

    // 格式化为 AI 输入
    const memoryList = recent.map((m, i) => {
      const facts = safeJsonParse(m.facts) || [];
      const events = safeJsonParse(m.events) || [];
      const topics = safeJsonParse(m.topics) || [];
      return `${i + 1}. [${m.date}] ${topics.join(', ')}\n   事实: ${facts.join('; ')}\n   事件: ${events.join('; ')}`;
    }).join('\n');

    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages: [{
          role: 'system',
          content: `你是日记姬的记忆整合引擎。分析用户的记忆片段，发现跨日记的模式和趋势。

返回 JSON：
{
  "patterns": ["发现的模式1", "模式2", ...],  // 跨日记的重复主题、情感趋势、行为模式
  "consolidations": [                           // 可合并的记忆组
    {
      "merged_fact": "合并后的事实陈述",
      "source_dates": ["2026-07-01", "2026-07-15"],
      "confidence": 0.8
    }
  ],
  "key_insight": "对这段时间最重要的1-2句话概括（可为null）"
}

只返回 JSON。`
        }, {
          role: 'user',
          content: `最近30天的高重要性记忆（共${recent.length}条）：\n\n${memoryList}`,
        }],
        temperature: 0.3, max_tokens: 600,
        response_format: { type: 'json_object' },
        thinking: { type: 'disabled' },
      }),
    });

    if (!resp.ok) return null;
    const data = await resp.json();
    const text = data.choices?.[0]?.message?.content;
    if (!text) return null;

    let result;
    try { result = JSON.parse(text); } catch {
      const match = text.match(/\{[\s\S]*\}/);
      if (!match) return null;
      result = JSON.parse(match[0]);
    }

    console.log(`[aiDeepConsolidate] user=${userId} patterns=${(result.patterns||[]).length} consolidations=${(result.consolidations||[]).length}`);
    return result;
  } catch (err) {
    console.error('[aiDeepConsolidate] error:', err.message);
    return null;
  }
}

// ═══════════════════════════════════════════════════
// 8. 用户自我画像 (Self-Profile)
// ═══════════════════════════════════════════════════

/**
 * AI 提取用户自我画像 — 从 insights + memories 中聚合
 */
export async function aiExtractSelfProfile(env, userId) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return null;

  try {
    // 数据源 1：逐篇心理分析（可能为空：老日记没跑过 insight、或 insight 调用失败）
    const insights = await env.DB.prepare(
      `SELECT date, emotions, key_observations, people FROM entry_insights
       WHERE user_id = ? ORDER BY date DESC LIMIT 20`
    ).bind(userId).all().catch(() => ({ results: [] }));

    // 数据源 2：记忆（entry_memories 覆盖面最广）。以前只用 insights，为空就直接 return null，
    // 画像因此从未生成过
    const memories = await env.DB.prepare(
      `SELECT date, facts, events, topics, emotions FROM entry_memories
       WHERE user_id = ? ORDER BY date DESC LIMIT 40`
    ).bind(userId).all().catch(() => ({ results: [] }));

    // 获取记忆统计
    const stats = await getMemoryStats(env, userId);

    if (!insights.results?.length && !memories.results?.length) {
      console.log(`[aiExtractSelfProfile] user=${userId} 无 insights 也无 memories，跳过`);
      return null;
    }

    const emotionsAll = [];
    const observations = [];
    for (const row of insights.results || []) {
      try { emotionsAll.push(...(JSON.parse(row.emotions || '[]'))); } catch {}
      try { observations.push(...(JSON.parse(row.key_observations || '[]'))); } catch {}
    }
    const topicsAll = [];
    const memoryLines = [];
    for (const m of memories.results || []) {
      const topics = safeJsonParse(m.topics) || [];
      const emotions = safeJsonParse(m.emotions) || [];
      const facts = safeJsonParse(m.facts) || [];
      const events = safeJsonParse(m.events) || [];
      topicsAll.push(...topics);
      emotionsAll.push(...emotions);
      const line = [...events.slice(0, 2), ...facts.slice(0, 2)]
        .map(x => (typeof x === 'string' ? x : (x?.summary || x?.text || '')))
        .filter(Boolean).join('；');
      if (line && memoryLines.length < 25) memoryLines.push(`[${m.date}] ${line}`);
    }

    const topEmotions = topN(emotionsAll.map(e => (typeof e === 'string' ? e : (e?.emotion || e?.name || ''))), 6);
    const topTopics = topN(topicsAll, 10);

    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages: [{
          role: 'system',
          content: `你是日记姬的用户画像引擎。从心理分析数据和日记记忆片段中提炼用户的自我画像。

返回 JSON：
{
  "traits": ["性格特征1", "特征2", ...],          // 从心理观察中推断的性格特征
  "dominant_emotions": ["情绪1", "情绪2"],        // 近期主导情绪
  "life_themes": ["近期生活主题1", "主题2"],       // 反复出现的生活主题
  "writing_style": "日记风格描述（一句话）",
  "growth_areas": ["可能在成长的领域"],            // 或空数组
  "summary": "用户近期状态的简短总结（30-50字）"
}

基于数据推断，不要编造。如果数据不足，相应字段返回空。只返回 JSON。`
        }, {
          role: 'user',
          content: `近期情绪分布: ${topEmotions.join('、') || '（无）'}
高频主题: ${topTopics.join('、') || '（无）'}
关键心理观察: ${observations.slice(0, 10).map(o => (typeof o === 'string' ? o : JSON.stringify(o))).join('；') || '（无）'}
近期记忆片段（新→旧）:
${memoryLines.join('\n') || '（无）'}
总日记数: ${stats?.totalEntries || 0}
总记忆数: ${stats?.totalMemories || 0}
核心记忆数: ${stats?.coreMemories || 0}

请提取用户自我画像。`,
        }],
        temperature: 0.4, max_tokens: 700,
        response_format: { type: 'json_object' },
        thinking: { type: 'disabled' },
      }),
    });

    if (!resp.ok) {
      console.error(`[aiExtractSelfProfile] API ${resp.status}: ${(await resp.text().catch(() => '')).slice(0, 200)}`);
      return null;
    }
    const data = await resp.json();
    const text = data.choices?.[0]?.message?.content;
    if (!text) return null;

    let result;
    try { result = JSON.parse(text); } catch {
      const match = text.match(/\{[\s\S]*\}/);
      if (!match) return null;
      result = JSON.parse(match[0]);
    }

    // Upsert self_profile（懒建表：老库可能没跑过 v2 schema）
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS self_profile (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         user_id BIGINT NOT NULL UNIQUE,
         traits TEXT DEFAULT '[]', dominant_emotions TEXT DEFAULT '[]', life_themes TEXT DEFAULT '[]',
         writing_style TEXT DEFAULT '', growth_areas TEXT DEFAULT '[]', summary TEXT DEFAULT '',
         total_entries INTEGER DEFAULT 0, total_memories INTEGER DEFAULT 0,
         updated_at TEXT NOT NULL DEFAULT (datetime('now'))
       )`
    ).run().catch(() => {});
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT OR REPLACE INTO self_profile
       (user_id, traits, dominant_emotions, life_themes, writing_style, growth_areas, summary, total_entries, total_memories, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      userId,
      JSON.stringify(result.traits || []),
      JSON.stringify(result.dominant_emotions || []),
      JSON.stringify(result.life_themes || []),
      result.writing_style || '',
      JSON.stringify(result.growth_areas || []),
      result.summary || '',
      stats?.totalEntries || 0,
      stats?.totalMemories || 0,
      now
    ).run();

    console.log(`[aiExtractSelfProfile] user=${userId} traits=${(result.traits||[]).length}`);
    return result;
  } catch (err) {
    console.error('[aiExtractSelfProfile] error:', err.message);
    return null;
  }
}

/**
 * 获取用户自我画像 (用于 Agent context 注入)
 */
export async function getSelfProfileContext(env, userId) {
  try {
    const profile = await env.DB.prepare(
      'SELECT * FROM self_profile WHERE user_id = ?'
    ).bind(userId).first();
    if (!profile) return '';

    const traits = safeJsonParse(profile.traits) || [];
    const emotions = safeJsonParse(profile.dominant_emotions) || [];
    const themes = safeJsonParse(profile.life_themes) || [];

    let text = '\n## 用户画像（从日记中推断）\n';
    if (traits.length) text += `- 性格特征：${traits.join('、')}\n`;
    if (emotions.length) text += `- 近期情绪：${emotions.join('、')}\n`;
    if (themes.length) text += `- 生活主题：${themes.join('、')}\n`;
    if (profile.summary) text += `- 近期概况：${profile.summary}\n`;
    return text;
  } catch {
    return '';
  }
}

// ═══════════════════════════════════════════════════
// 9. 记忆维护 (Cron) — 回填 + 自画像定期刷新
// ═══════════════════════════════════════════════════

const SELF_PROFILE_REFRESH_DAYS = 7;

/**
 * 每个用户：回填一批未入库记忆；画像不存在或超过 7 天未刷新则重新生成。
 * 可重复调用，返回各用户剩余未处理数量。
 */
export async function handleCronMemory(env, opts = {}) {
  const { getAllUsers, getSelfProfile } = await import('./db.js');
  const users = await getAllUsers(env);
  const report = [];
  for (const userId of users) {
    const r = { user_id: userId };
    try {
      r.backfill = await backfillMemories(env, userId, opts);
      const profile = await getSelfProfile(env, userId);
      const ageDays = profile?.updated_at
        ? (new Date() - new Date(profile.updated_at)) / 86400000
        : Infinity;
      if (opts.forceProfile || ageDays >= SELF_PROFILE_REFRESH_DAYS) {
        r.self_profile = (await aiExtractSelfProfile(env, userId)) ? 'refreshed' : 'failed_or_no_data';
      } else {
        r.self_profile = 'fresh';
      }
    } catch (e) {
      r.error = e.message;
      console.error(`[handleCronMemory] user ${userId} failed:`, e.message);
    }
    report.push(r);
  }
  console.log(`[handleCronMemory] ${JSON.stringify(report)}`);
  return new Response(JSON.stringify({ ok: true, users: report }), {
    headers: { 'Content-Type': 'application/json' },
  });
}

// ═══════════════════════════════════════════════════
// 工具函数
// ═══════════════════════════════════════════════════

function todayUTC() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function daysBetween(d1, d2) {
  const a = new Date(d1 + 'T00:00:00Z');
  const b = new Date(d2 + 'T00:00:00Z');
  return Math.max(0, Math.round((b - a) / 86400000));
}

function topN(arr, n) {
  const freq = {};
  for (const item of arr) {
    if (!item || typeof item !== 'string') continue;
    const k = item.trim();
    if (k) freq[k] = (freq[k] || 0) + 1;
  }
  return Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, n).map(e => e[0]);
}

async function getTotalEntryCount(env, userId) {
  try {
    const r = await env.DB.prepare(
      'SELECT COUNT(*) as c FROM entries WHERE user_id = ?'
    ).bind(userId).first();
    return r?.c || 0;
  } catch { return 0; }
}
