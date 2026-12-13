// ============================================================
// 日记姬 (Diary Jii) — 心理分析引擎 v2
// ============================================================
// v2 原则：
// 1. 确定性数据优先 — 情绪/人物/关系/时间线全部从数据库可验证计算
// 2. AI 只做两件事：单篇证据提取（人物/情绪/关系描述）+ 基于确定数据写叙述
// 3. 跨篇关系禁止 AI 推导 — 只画有证据的边（共现/累积情感/多数投票）
// 4. 双层展示 — 直觉层（趋势/网络/时间线）+ 高级层（理论计算，可折叠）

import { DEEPSEEK_API, DEEPSEEK_MODEL, SINGLE_ENTRY_MAX_CHARS, SINGLE_ENTRY_MAX_TOKENS, SYNTHESIS_MAX_TOKENS } from './constants.js';
import { safeJsonParse, calcStreak } from './utils.js';
import { getTelegraphToken, getPersonProfiles } from './db.js';
import { escHtml, _svgBalanceBar, _svgDissoBar, _svgNetworkGraph } from './svg.js';

// ═══════════════════════════════════════════════════
// 1.5 心情自动推断 — 从 AI 细粒度情绪映射到 MOODS
// ═══════════════════════════════════════════════════

// AI 情绪词 → MOODS 键映射（情绪词可能超出 MOODS 的 10 个词）
const EMOTION_TO_MOOD = [
  { mood: '开心', words: ['开心', '高兴', '愉快', '快乐', '喜悦', '欣喜', '舒畅', '满足'] },
  { mood: '兴奋', words: ['兴奋', '激动', '热血', '亢奋', '跃跃欲试'] },
  { mood: '期待', words: ['期待', '盼望', '憧憬', '向往', '希望'] },
  { mood: '平静', words: ['平静', '淡定', '安心', '放松', '宁静', '释然'] },
  { mood: '感恩', words: ['感恩', '感谢', '感激'] },
  { mood: '疲惫', words: ['疲惫', '累', '疲劳', '困', '疲倦', '精力耗尽', '瘫'] },
  { mood: '难过', words: ['难过', '伤心', '悲伤', '沮丧', '失落', '委屈', '想哭', '低落', '痛苦'] },
  { mood: '焦虑', words: ['焦虑', '紧张', '不安', '担心', '害怕', '心慌', '压力', '烦躁'] },
  { mood: '生气', words: ['生气', '愤怒', '恼火', '不爽', '气愤', '火大'] },
  { mood: '无聊', words: ['无聊', '乏味', '没意思', '枯燥'] },
];

const INTENSITY_WEIGHT = { high: 3, medium: 2, low: 1 };

/**
 * 从 AI 提取的情绪列表推断一个 MOODS 键。
 * 策略：情绪词精确/包含匹配 → 取强度最高者；tie 时取先出现的。
 * 无匹配返回 null（宁缺毋滥，不瞎猜）。
 */
export function inferMoodFromEmotions(emotions) {
  if (!Array.isArray(emotions) || emotions.length === 0) return null;

  let best = null, bestScore = -1, bestIndex = Infinity;
  emotions.forEach((em, idx) => {
    const label = (typeof em === 'string' ? em : em.emotion || '') || '';
    if (!label) return;
    for (const { mood, words } of EMOTION_TO_MOOD) {
      if (words.some(w => label.includes(w) || w.includes(label))) {
        const score = INTENSITY_WEIGHT[em.intensity] || INTENSITY_WEIGHT.medium;
        if (score > bestScore || (score === bestScore && idx < bestIndex)) {
          best = mood; bestScore = score; bestIndex = idx;
        }
        break;
      }
    }
  });
  return best;
}

const SINGLE_ENTRY_SYSTEM = `你是一位严谨的社会心理学分析助手。你的任务是从<一篇日记>中提取**文中明确出现**的信息，绝不推测、绝不编造。

输出 JSON（只使用这些字段，空数组就留空数组）：

{
  "people": [
    {"name": "人物名", "role": "人物与我的关系（如"同事""妈妈"）", "mention_type": "提及语境"}
  ],
  "emotions": [
    {"emotion": "情绪词（开心/难过/焦虑/平静/兴奋/疲惫/感恩/生气/期待/无聊 或更多细分）", "intensity": "high|medium|low", "cause": "导致该情绪的事由（文中可见）"}
  ],
  "person_relations": [
    {"from": "人物A", "to": "人物B", "sign": "+|-", "relationship": "关系描述（文中可见，如"一起吃饭""吵了一架"）", "intensity": "high|medium|low", "evidence": "从文中哪句话推断"}
  ],
  "events": [
    {"summary": "本篇核心事件（一句话）", "date": "YYYY-MM-DD（填入日记日期）"}
  ],
  "key_observations": ["本篇 1-3 条核心观察"]
}

硬性规则：
- people 仅列出本文中**出现名字或明确指代**的人物（"我"不列）
- person_relations 只收录文中**直接描述**的关系（含"我→他"）。没有人物间互动的就留空数组
- evidence 必须引用原文可对应的内容，无法对应就删除该条
- 用中文表达`;

export async function analyzeSingleEntry(env, userId, entryContent, entryDate) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return null;

  // 加载已知人物档案，让 AI 在已知信息基础上更新（仅作参照，不许编造新人物）
  let profileContext = '';
  try {
    const profiles = await getPersonProfiles(env, userId);
    if (profiles && profiles.length > 0) {
      profileContext = '\n\n【已知人物档案】（仅作参照，不要因为档案就推断本篇关系；本篇没有就不写）：\n';
      for (const p of profiles) {
        const traits = safeJsonParse(p.traits) || [];
        profileContext += `- ${p.name}：关系=${p.relationship || '未知'}，特征=${traits.join('、') || '无'}，情感=${p.sentiment}\n`;
      }
    }
  } catch { /* ignore */ }

  const userPrompt = `📅 ${entryDate}\n\n${entryContent.slice(0, SINGLE_ENTRY_MAX_CHARS).replace(/\n+/g, '\n')}${profileContext}`;

  try {
    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SINGLE_ENTRY_SYSTEM },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.2, max_tokens: SINGLE_ENTRY_MAX_TOKENS,
        thinking: { type: 'disabled' },
      }),
    });

    if (!resp.ok) { console.error('analyzeSingleEntry error:', resp.status); return null; }
    const data = await resp.json();
    const rawContent = data.choices?.[0]?.message?.content;
    if (!rawContent) return null;

    let parsed;
    try { parsed = JSON.parse(rawContent); } catch {
      const match = rawContent.match(/\{[\s\S]*\}/);
      if (!match) return null;
      try { parsed = JSON.parse(match[0]); } catch { return null; }
    }

    if (!parsed || typeof parsed !== 'object') return null;
    parsed._tokens = data.usage?.total_tokens || 0;
    parsed._model = DEEPSEEK_MODEL;
    return parsed;
  } catch (err) {
    console.error('analyzeSingleEntry error:', err.message);
    return null;
  }
}

// ═══════════════════════════════════════════════════
// 2. 确定性数据层 — 纯 SQL/JSON 聚合，无 AI 参与
// ═══════════════════════════════════════════════════

/**
 * 从数据库确定性计算分析数据（不调用任何 AI）。
 * 输入：日记条目 + 逐篇洞察 + 人物档案 + 记忆
 * 输出：结构化确定性数据（供直觉层/高级层/给 AI 叙述用）
 */
export function buildDeterministicInsights(entries, entryInsights, profiles, memories) {
  const r = {
    entry_count: entries.length,
    date_range: entries.length > 0
      ? { start: entries[0].date, end: entries[entries.length - 1].date }
      : { start: '', end: '' },
    // ── 情绪趋势（确定性）──
    moods: {},
    emotions: {},         // 细粒度情绪（含强度加权）
    emotion_series: [],   // 按日期序列 [{date, mood, moodEmoji}]
    // ── 人物与关系（确定性）──
    people: {},           // {name: {name, mention_count, dates[], first, last, relationship, sentiment, traits}}
    relations: [],        // 有证据的方向性关系 [{from,to,sign,relationship,count,last_date,evidence[]}]
    cooccurrences: [],    // 人物同篇共现 [{a,b,count}]
    // ── 时间线（确定性）──
    events: [],           // [{date, summary}]
    observations: [],     // [{date, text}]
    // ── 写作统计（确定性）──
    stats: null,
    // ── 高级层：理论计算（从有证据的 relations 推导，不编造）──
    triads: [],
    abx: [],
    dissonances: [],
  };

  // 情绪统计
  for (const e of entries) {
    if (e.mood) {
      r.moods[e.mood] = (r.moods[e.mood] || 0) + 1;
      r.emotion_series.push({ date: e.date, mood: e.mood });
    }
  }
  for (const ei of entryInsights) {
    const ems = safeJsonParse(ei.emotions) || [];
    const wMap = { high: 1.0, medium: 0.6, low: 0.3 };
    for (const em of ems) {
      const key = em.emotion || '';
      if (!key) continue;
      const w = wMap[em.intensity] || 0.5;
      r.emotions[key] = (r.emotions[key] || 0) + w;
    }
    // 时间线事件/观察
    if (ei.date) {
      const evs = safeJsonParse(ei.events) || [];
      for (const ev of evs) r.events.push({ date: ei.date, summary: ev.summary || '', raw: ev });
      const obs = safeJsonParse(ei.key_observations) || [];
      for (const o of obs) r.observations.push({ date: ei.date, text: o });
    }
    // 人物与关系（单篇证据）
    const people = safeJsonParse(ei.people) || [];
    for (const p of people) {
      const name = p.name;
      if (!name) continue;
      if (!r.people[name]) {
        r.people[name] = { name, mention_count: 0, dates: [], roles: new Set(), mention_types: new Set(), relationship: '', sentiment: null };
      }
      r.people[name].mention_count++;
      if (p.role) r.people[name].roles.add(p.role);
      if (p.mention_type) r.people[name].mention_types.add(p.mention_type);
      if (!r.people[name].dates.includes(ei.date)) r.people[name].dates.push(ei.date);
    }
    const rels = safeJsonParse(ei.person_relations) || [];
    for (const rel of rels) {
      if (!rel.from || !rel.to) continue;
      const key = `${rel.from}→${rel.to}`;
      let item = r.relations.find(x => `${x.from}→${x.to}` === key);
      if (!item) {
        item = { from: rel.from, to: rel.to, sign: null, relationship: '', count: 0, last_date: '', evidence: [] };
        r.relations.push(item);
      }
      item.count++;
      const sign = rel.sign === '+' ? '+' : rel.sign === '-' ? '-' : null;
      if (sign) item.sign = sign; // 最新一次为准（单篇内部一致）
      if (rel.relationship && !item.relationship.includes(rel.relationship)) item.relationship = rel.relationship;
      if (rel.evidence && rel.evidence.length > 5) item.evidence.push(rel.evidence.slice(0, 40));
      if (ei.date > item.last_date) item.last_date = ei.date;
    }
  }

  // 人物档案例充：relation/sentiment/traits/时间跨度（覆盖面可能比逐篇大）
  for (const p of profiles || []) {
    if (r.people[p.name]) {
      r.people[p.name].relationship = p.relationship || r.people[p.name].relationship;
      r.people[p.name].sentiment = p.sentiment || null;
      r.people[p.name].traits = safeJsonParse(p.traits) || [];
    } else {
      r.people[p.name] = {
        name: p.name, mention_count: p.mention_count || 0,
        dates: p.first_seen ? [p.first_seen] : [], roles: new Set(), mention_types: new Set(),
        relationship: p.relationship || '', sentiment: p.sentiment || null,
        traits: safeJsonParse(p.traits) || [],
      };
    }
  }

  // 共现：同篇提到的人物两两成对
  {
    const pairCount = new Map();
    for (const ei of entryInsights) {
      const names = [...new Set((safeJsonParse(ei.people) || []).map(p => p.name).filter(Boolean))];
      for (let i = 0; i < names.length; i++) {
        for (let j = i + 1; j < names.length; j++) {
          const key = [names[i], names[j]].sort().join('︱');
          pairCount.set(key, (pairCount.get(key) || 0) + 1);
        }
      }
    }
    r.cooccurrences = [...pairCount.entries()]
      .map(([k, count]) => {
        const [a, b] = k.split('︱');
        return { a, b, count };
      })
      .filter(x => x.count >= 2)  // 至少同篇出现 2 次才算边（防偶然）
      .sort((x, y) => y.count - x.count);
  }

  // 关系边补充：共现对 + 我方情感 → 可推导 A-B 边（标注推导）
  for (const co of r.cooccurrences) {
    const exists = r.relations.some(x =>
      (x.from === co.a && x.to === co.b) || (x.from === co.b && x.to === co.a));
    if (!exists) {
      const sA = r.people[co.a]?.sentiment;
      const sB = r.people[co.b]?.sentiment;
      let sign = null;
      if (sA === 'positive' && sB === 'positive') sign = '+';
      if (sA === 'negative' && sB === 'negative') sign = '-';
      if (sign) {
        r.relations.push({
          from: co.a, to: co.b, sign, relationship: '共现推导', count: co.count,
          last_date: '', evidence: [`同篇共现 ${co.count} 次`],
        });
      }
    }
  }

  // 写作统计（确定性）
  r.stats = buildWritingStats(entries);

  // 高级层：三元组（我-A-B，仅当 A-B 有证据边）/ ABX / 失调（确定性规则）
  r.triads = buildTriads(r);
  r.abx = buildAbx(r);
  r.dissonances = buildDissonances(entries, r.emotion_series);

  // Sets → 数组（JSON 序列化安全，供缓存/HTML 使用）
  r.people = Object.fromEntries(Object.entries(r.people).map(([name, p]) => [name, {
    ...p,
    roles: [...p.roles],
    mention_types: [...p.mention_types],
    dates: [...new Set(p.dates)].sort(),
  }]));

  return r;
}

function buildWritingStats(entries) {
  if (entries.length === 0) return null;
  const total = entries.length;
  const dates = entries.map(e => e.date);
  const first = dates[dates.length - 1];
  const last = dates[0];
  const totalDays = Math.max(1, Math.round(
    (new Date(last + 'T00:00:00+08:00') - new Date(first + 'T00:00:00+08:00')) / 86400000 + 1
  ));
  const lens = entries.map(e => (e.content || '').length);
  return {
    total,
    date_range: { first, last, span_days: totalDays },
    per_week: Math.round((total / totalDays) * 7 * 10) / 10,
    avg_length: Math.round(lens.reduce((a, b) => a + b, 0) / total),
    longest: { date: dates[lens.indexOf(Math.max(...lens))], length: Math.max(...lens) },
    best_streak: calcBestStreak(dates),
    current_streak: calcStreak(dates),
  };
}

function calcBestStreak(dates) {
  if (!dates.length) return 0;
  const sorted = [...new Set(dates)].sort();
  let best = 1, cur = 1;
  for (let i = 1; i < sorted.length; i++) {
    const prev = new Date(sorted[i - 1] + 'T00:00:00+08:00');
    const curr = new Date(sorted[i] + 'T00:00:00+08:00');
    if ((curr - prev) / 86400000 === 1) cur++;
    else { best = Math.max(best, cur); cur = 1; }
  }
  return Math.max(best, cur);
}

/** 高级层：海德尔三元组（我-A-B），仅当我→A、我→B、A→B 三条边都有证据 */
function buildTriads(r) {
  const triads = [];
  const relations = r.relations;
  // 我→某人的边
  const meEdges = relations.filter(x => x.from === '我' && x.sign);
  // A-B 边（两端都非我）
  const abEdges = relations.filter(x => x.from !== '我' && x.to !== '我' && x.sign);

  for (const meA of meEdges) {
    for (const meB of meEdges) {
      if (meA.to === meB.to) continue;
      // 找 A-B 边（任一方向）
      const ab = abEdges.find(x =>
        (x.from === meA.to && x.to === meB.to) || (x.from === meB.to && x.to === meA.to));
      if (!ab) continue;
      const s1 = meA.sign, s2 = meB.sign, s3 = ab.sign;
      const balanced = (s1 === s2) === (s3 === '+');
      triads.push({
        p: '我', o: meA.to, x: meB.to,
        p_to_o: s1, p_to_x: s2, o_to_x: s3,
        balanced,
        narrative: `我${s1 === '+' ? '喜欢' : '反感'}${meA.to}，我${s2 === '+' ? '喜欢' : '反感'}${meB.to}，${meA.to}与${meB.to}关系${s3 === '+' ? '好' : '差'} → ${balanced ? '关系平衡' : '存在张力（不平衡）'}`,
      });
    }
  }
  return triads.slice(0, 20);
}

/** 高级层：纽科姆 A-B-X（有证据时） */
function buildAbx(r) {
  const abx = [];
  for (const rel of r.relations) {
    if (rel.from !== '我' || !rel.sign) continue;
    const x = rel.evidence[0] || rel.relationship || '待定话题';
    const meSign = rel.sign;
    // 找 B→X 无独立证据 → 用 A-B 关系推断兴趣方向是不允许的（不编造），
    // 这里仅输出已知部分：我→B 关系 + 该人相关话题提及
    const person = r.people[rel.to];
    if (!person) continue;
    const relatedEvents = r.events.filter(ev => (ev.summary || '').includes(rel.to));
    abx.push({
      a: '我', b: rel.to, x: x.slice(0, 20),
      attraction: meSign === '+' ? 'high' : 'low',
      agreement: null,
      communication_pressure: 'medium',
      predicted_outcome: null,
      note: relatedEvents.length > 0 ? `相关事件 ${relatedEvents.length} 次` : '',
    });
  }
  return abx.slice(0, 12);
}

/** 高级层：认知失调 — 相邻两天心情反转（确定性规则，有数据才记录） */
function buildDissonances(entries, emotionSeries) {
  const dissonances = [];
  const seen = new Set();
  // 规则：相邻两天 mood 反转（开心→难过 或 难过→开心）记一次情绪波动
  for (let i = 1; i < emotionSeries.length; i++) {
    if (dissonances.length >= 6) break;
    const prev = emotionSeries[i - 1], cur = emotionSeries[i];
    if (!prev.mood || !cur.mood) continue;
    const neg = new Set(['难过', '焦虑', '生气', '疲惫', '无聊']);
    const pos = new Set(['开心', '兴奋', '期待', '感恩']);
    if ((neg.has(prev.mood) && pos.has(cur.mood)) || (pos.has(prev.mood) && neg.has(cur.mood))) {
      const key = `${prev.date}→${cur.date}`;
      if (seen.has(key)) continue;
      seen.add(key);
      dissonances.push({
        type: '情绪波动',
        cognition_a: `${prev.date} 的心情：${prev.mood}`,
        cognition_b: `${cur.date} 的心情：${cur.mood}`,
        severity: 'medium', resolved: false,
        resolution: '',
        date: cur.date,
      });
    }
  }
  return dissonances;
}

// ═══════════════════════════════════════════════════
// 3. AI 叙述层 — 只基于确定性数据写报告文字
// ═══════════════════════════════════════════════════

/**
 * 基于确定性数据生成报告叙述（AI 只写文字，禁止编造数字/关系）。
 * @returns {Promise<object|null>} { overview{summary, highlights[]}, suggestions[], _tokens }
 */
export async function generateReportNarrative(env, userId, deterministic, scopeLabel) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return null;

  // 供 AI 使用的紧凑数据摘要
  const digest = {
    scope: scopeLabel,
    stats: deterministic.stats,
    top_moods: Object.entries(deterministic.moods).sort((a, b) => b[1] - a[1]).slice(0, 6)
      .map(([mood, count]) => ({ mood, count })),
    top_emotions: Object.entries(deterministic.emotions).sort((a, b) => b[1] - a[1]).slice(0, 8)
      .map(([emotion, weight]) => ({ emotion, weight: Math.round(weight * 10) / 10 })),
    people: Object.values(deterministic.people).map(p => ({
      name: p.name, mentions: p.mention_count,
      relationship: p.relationship || '', sentiment: p.sentiment || null,
    })).sort((a, b) => b.mentions - a.mentions).slice(0, 12),
    relations: deterministic.relations.map(x => `${x.from}→${x.to}(${x.sign || '?'})×${x.count}`).slice(0, 15),
    cooccurrences: deterministic.cooccurrences.slice(0, 10)
      .map(c => `${c.a}+${c.b}×${c.count}`),
    events: deterministic.events.slice(-12).map(ev => `${ev.date} ${(ev.summary || '').slice(0, 40)}`),
    triads_balanced: deterministic.triads.filter(t => t.balanced).length,
    triads_total: deterministic.triads.length,
    dissonance_count: deterministic.dissonances.length,
  };

  try {
    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: `你是日记姬，一位温暖、敏锐的日记陪伴者。用户给你一份<确定性的数据统计>（来自他们真实的日记数据库），请你写一段报告叙述。

要求：
1. **只基于给定数据**，不得新增任何数字、人物、事件。数据里没有的就说没有
2. 写 120-200 字的一段总览（overview.summary），像一个懂他的老朋友在说话：提及情绪走向、反复出现的人物、值得一提的转折
3. 提取最多 4 条有画面感的回顾（highlights），每条引自给定数据里的真实事件/观察
4. 给 2-3 条温柔而具体的建议（suggestions）
5. 不要使用心理学黑话（"三元组""认知失调"等），用大白话
6. 只输出 JSON：{"summary": "...", "highlights": ["..."], "suggestions": ["..."]}
7. 用中文`,
          },
          { role: 'user', content: `【确定性数据】\n${JSON.stringify(digest, null, 1)}\n\n请写报告叙述。` },
        ],
        temperature: 0.6, max_tokens: SYNTHESIS_MAX_TOKENS,
        thinking: { type: 'disabled' },
      }),
    });

    if (!resp.ok) { console.error('generateReportNarrative error:', resp.status); return null; }
    const data = await resp.json();
    const raw = data.choices?.[0]?.message?.content;
    if (!raw) return null;

    let parsed;
    try { parsed = JSON.parse(raw); } catch {
      const m = raw.match(/\{[\s\S]*\}/);
      if (!m) return null;
      try { parsed = JSON.parse(m[0]); } catch { return null; }
    }
    if (!parsed || typeof parsed !== 'object') return null;
    parsed._tokens = data.usage?.total_tokens || 0;
    return parsed;
  } catch (err) {
    console.error('generateReportNarrative error:', err.message);
    return null;
  }
}

// ═══════════════════════════════════════════════════
// 4. HTML 渲染 — 双层：直觉层默认 + 高级层折叠
// ═══════════════════════════════════════════════════

export function generateInsightHTML(data, scopeLabel, scopeStart, scopeEnd, entryCount, workerOrigin) {
  const det = data.deterministic || {};
  const narr = data.narrative || {};
  const stats = det.stats || {};
  const moods = det.moods || {};
  const emotions = det.emotions || {};
  const people = Object.values(det.people || {}).sort((a, b) => b.mention_count - a.mention_count);
  const relations = det.relations || [];
  const events = (det.events || []).slice(-10).reverse();
  const triads = det.triads || [];
  const abx = det.abx || [];
  const dissonances = det.dissonances || [];

  const moodEmojiMap = { '开心': '😊', '难过': '😢', '焦虑': '😰', '平静': '😌', '兴奋': '🤩', '疲惫': '😫', '感恩': '🙏', '生气': '😤', '期待': '✨', '无聊': '🥱' };
  const moodRows = Object.entries(moods).sort((a, b) => b[1] - a[1]).map(([m, c]) => {
    const pct = stats.total ? Math.round((c / stats.total) * 100) : 0;
    return `<div class="mood-row"><span class="mood-emoji">${moodEmojiMap[m] || ''}</span><span class="mood-name">${escHtml(m)}</span><div class="mood-bar"><div class="mood-fill" style="width:${pct}%"></div></div><span class="mood-count">${c}天 · ${pct}%</span></div>`;
  }).join('');

  const emotionRows = Object.entries(emotions).sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([e, w], i) => `<span class="emotion-chip" style="opacity:${Math.max(0.45, 1 - i * 0.07)}">${escHtml(e)}<b>${Math.round(w * 10) / 10}</b></span>`).join('');

  const personRows = people.slice(0, 15).map(p => {
    const sent = p.sentiment === 'positive' ? '😊' : p.sentiment === 'negative' ? '😟' : p.sentiment === 'mixed' ? '🤔' : '👤';
    const roles = Array.isArray(p.roles) ? p.roles : (p.roles ? [...p.roles] : []);
    const span = p.dates && p.dates.length > 0 ? `${p.dates[0]} ~ ${p.dates[p.dates.length - 1]}` : '';
    return `<div class="person-row">
      <div class="person-head"><span class="person-name">${sent} ${escHtml(p.name)}</span><span class="person-count">${p.mention_count} 次</span></div>
      <div class="person-sub">${escHtml(p.relationship || '关系未知')}${roles.length ? ' · ' + escHtml(roles.join('、')) : ''}</div>
      ${span ? `<div class="person-sub muted">${escHtml(span)}</div>` : ''}
    </div>`;
  }).join('');

  const relationChips = relations.slice(0, 12).map(x =>
    `<span class="rel-chip ${x.sign === '+' ? 'rel-pos' : x.sign === '-' ? 'rel-neg' : ''}">${escHtml(x.from)}${x.sign === '+' ? '🤝' : x.sign === '-' ? '⚡' : '·'}${escHtml(x.to)}<i>×${x.count}</i></span>`
  ).join('');

  const coocChips = (det.cooccurrences || []).slice(0, 10).map(c =>
    `<span class="cooc-chip">${escHtml(c.a)} + ${escHtml(c.b)}<i>×${c.count}</i></span>`).join('');

  const eventRows = events.map(ev =>
    `<div class="event-row"><span class="event-date">${escHtml(ev.date)}</span><span class="event-text">${escHtml(ev.summary || '')}</span></div>`).join('') ||
    '<div class="muted">暂无事件记录</div>';

  const networkSvg = _svgNetworkGraph(triads, abx, [], {}, relations);

  // 高级层
  const balancedCount = triads.filter(t => t.balanced).length;
  const triadRows = triads.length > 0
    ? triads.map(t => `<tr class="${t.balanced ? 'balanced' : 'unbalanced'}"><td>${t.balanced ? '✅' : '⚠️'}</td><td><b>我 · ${escHtml(t.o)} · ${escHtml(t.x)}</b></td><td><code>${escHtml(t.p_to_o)} ${escHtml(t.p_to_x)} ${escHtml(t.o_to_x)}</code></td><td>${escHtml(t.narrative || '')}</td></tr>`).join('')
    : '<tr><td colspan="4" class="muted">没有足够的证据形成三元组（需要我→A、我→B、A→B 三条边都有数据）</td></tr>';

  const dissoRows = dissonances.map(d =>
    `<div class="disso-item"><b>${escHtml(d.cognition_a)}</b> → <b>${escHtml(d.cognition_b)}</b><div class="disso-meta">${escHtml(d.type)} · ${escHtml(d.date || '')}</div></div>`).join('')
    || '<div class="muted">本周期内未检测到明显情绪反转</div>';

  const abxRows = abx.map(a =>
    `<div class="abx-item"><b>我</b> → <b>${escHtml(a.b)}</b> 对「${escHtml(a.x)}」 : 吸引力 ${a.attraction === 'high' ? '强' : a.attraction === 'low' ? '弱' : '中'}${a.note ? ` · ${escHtml(a.note)}` : ''}</div>`).join('')
    || '<div class="muted">暂无 A-B-X 数据</div>';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>🧠 日记姬 · 分析报告</title>
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
:root{
  --bg:#f7f6f3;--surface:#ffffff;--text:#1a1a18;--text2:#5a5852;--muted:#99968e;
  --accent:#4a72d4;--pos:#1baf7a;--neg:#e34948;--border:#e8e6e0;
  --radius:16px;
}
@media(prefers-color-scheme:dark){
  :root{--bg:#0f0f0e;--surface:#1a1a19;--text:#f2f1ee;--text2:#b3b1a8;--muted:#77756d;--border:#2a2a28}
}
body{font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--text);max-width:760px;margin:0 auto;padding:24px 16px 64px;line-height:1.6}
header{padding:28px 0 16px}
header h1{font-size:1.5rem;display:flex;align-items:center;gap:8px}
header .meta{color:var(--text2);font-size:.85rem;margin-top:4px}
.card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:20px;margin-bottom:14px}
.card h2{font-size:1.02rem;margin-bottom:12px;display:flex;align-items:center;gap:6px}
.summary{font-size:.95rem;color:var(--text2);white-space:pre-wrap}
.highlight{font-size:.9rem;padding:10px 14px;background:var(--bg);border-radius:10px;margin-bottom:8px;border-left:3px solid var(--accent)}
.suggestion{font-size:.9rem;padding:10px 14px;background:var(--bg);border-radius:10px;margin-bottom:8px;border-left:3px solid var(--pos)}
.mood-row{display:flex;align-items:center;gap:10px;padding:6px 0}
.mood-emoji{width:26px;text-align:center}
.mood-name{width:48px;font-size:.9rem}
.mood-bar{flex:1;height:14px;background:var(--bg);border-radius:7px;overflow:hidden}
.mood-fill{height:100%;background:linear-gradient(90deg,var(--accent),#7b9ae8);border-radius:7px}
.mood-count{font-size:.78rem;color:var(--muted);white-space:nowrap}
.emotion-chip{display:inline-block;background:var(--bg);border:1px solid var(--border);border-radius:20px;padding:4px 12px;margin:3px;font-size:.82rem}
.emotion-chip b{color:var(--accent);margin-left:4px}
.person-row{padding:8px 0;border-bottom:1px solid var(--border)}
.person-row:last-child{border-bottom:none}
.person-head{display:flex;justify-content:space-between;align-items:center}
.person-name{font-size:.95rem;font-weight:600}
.person-count{font-size:.75rem;color:var(--text2)}
.person-sub{font-size:.8rem;color:var(--text2)}
.muted{color:var(--muted);font-style:italic;font-size:.85rem}
.rel-chip,.cooc-chip{display:inline-block;background:var(--bg);border-radius:14px;padding:4px 10px;margin:3px;font-size:.8rem;border:1px solid var(--border)}
.rel-pos{border-color:rgba(27,175,122,.4)}
.rel-neg{border-color:rgba(227,73,72,.4)}
.rel-chip i,.cooc-chip i{color:var(--muted);font-style:normal;margin-left:4px;font-size:.7rem}
.event-row{display:flex;gap:12px;padding:7px 0;border-bottom:1px solid var(--border)}
.event-row:last-child{border-bottom:none}
.event-date{color:var(--muted);font-size:.8rem;min-width:88px}
.event-text{font-size:.88rem}
.stat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px}
.stat-tile{background:var(--bg);border-radius:12px;padding:12px 14px;text-align:center}
.stat-tile .v{font-size:1.4rem;font-weight:700;color:var(--accent)}
.stat-tile .l{font-size:.72rem;color:var(--text2);margin-top:2px}
details{border:1px solid var(--border);border-radius:var(--radius);background:var(--surface);margin-bottom:14px;overflow:hidden}
details summary{padding:16px 20px;font-weight:700;font-size:.95rem;cursor:pointer;list-style:none;display:flex;align-items:center;gap:8px}
details summary::after{content:'▾';margin-left:auto;color:var(--muted)}
details[open] summary::after{content:'▴'}
details .inner{padding:0 20px 20px}
table{width:100%;border-collapse:collapse;font-size:.85rem}
th{text-align:left;color:var(--muted);font-size:.72rem;padding:6px;border-bottom:1px solid var(--border)}
td{padding:8px 6px;border-bottom:1px solid var(--border);vertical-align:middle}
tr:last-child td{border-bottom:none}
tr.balanced td:first-child{color:var(--pos)}
tr.unbalanced td:first-child{color:var(--neg)}
code{background:var(--bg);padding:2px 6px;border-radius:4px;font-size:.78rem}
.disso-item{padding:8px 0;font-size:.88rem}
.disso-meta{font-size:.75rem;color:var(--muted)}
.abx-item{padding:8px 0;font-size:.88rem;border-bottom:1px solid var(--border)}
.abx-item:last-child{border-bottom:none}
.network-wrap{border:1px solid var(--border);border-radius:12px;overflow:hidden;background:var(--bg)}
.network-wrap svg{display:block;width:100%;height:auto}
footer{text-align:center;font-size:.72rem;color:var(--muted);margin-top:24px}
</style>
</head>
<body>
<header>
  <h1>🧠 日记姬 · 复盘报告</h1>
  <div class="meta">${escHtml(scopeLabel)} · ${entryCount} 篇日记 · ${escHtml(scopeStart)} ~ ${escHtml(scopeEnd)}</div>
</header>

<section class="card">
  <h2>📖 总览</h2>
  ${narr.summary ? `<p class="summary">${escHtml(narr.summary)}</p>` : '<div class="muted">暂无总览（数据量不足）</div>'}
</section>

${(narr.highlights || []).length ? `<section class="card">
  <h2>✨ 值得回味的瞬间</h2>
  ${narr.highlights.map(h => `<div class="highlight">${escHtml(h)}</div>`).join('')}
</section>` : ''}

<section class="card">
  <h2>📊 情绪走向</h2>
  <div class="stat-grid" style="margin-bottom:14px">
    <div class="stat-tile"><div class="v">${stats.total || 0}</div><div class="l">日记篇数</div></div>
    <div class="stat-tile"><div class="v">${stats.per_week ?? '—'}</div><div class="l">每周平均</div></div>
    <div class="stat-tile"><div class="v">${stats.best_streak || 0}</div><div class="l">最长连续</div></div>
    <div class="stat-tile"><div class="v">${stats.avg_length || 0}</div><div class="l">平均字数</div></div>
  </div>
  ${moodRows || '<div class="muted">没有标记过心情</div>'}
  ${emotionRows ? `<div style="margin-top:12px">${emotionRows}</div>` : ''}
</section>

<section class="card">
  <h2>👥 人物与关系</h2>
  ${personRows || '<div class="muted">这段时间没有提到具体人物</div>'}
  ${relationChips ? `<div style="margin-top:12px">${relationChips}</div>` : ''}
  ${coocChips ? `<div style="margin-top:8px"><div class="muted" style="margin-bottom:4px">经常同框的人：</div>${coocChips}</div>` : ''}
</section>

<section class="card">
  <h2>📅 时间线</h2>
  ${eventRows}
</section>

<section class="card">
  <h2>🕸️ 关系网络</h2>
  <div class="network-wrap">${networkSvg || '<div class="muted">暂无足够数据绘制网络</div>'}</div>
</section>

${(narr.suggestions || []).length ? `<section class="card">
  <h2>💬 温柔的建议</h2>
  ${narr.suggestions.map(s => `<div class="suggestion">${escHtml(s)}</div>`).join('')}
</section>` : ''}

<details>
  <summary>🔬 高级分析（社会心理学模型计算）</summary>
  <div class="inner">
    <h2 style="font-size:.95rem;margin:8px 0">📐 海德尔三元组（有证据时才会出现）</h2>
    <table><thead><tr><th>状态</th><th>三元组</th><th>符号</th><th>情境</th></tr></thead><tbody>${triadRows}</tbody></table>

    <h2 style="font-size:.95rem;margin:16px 0 8px">⚡ 情绪波动事件</h2>
    ${dissoRows}

    <h2 style="font-size:.95rem;margin:16px 0 8px">🔀 纽科姆 A-B-X</h2>
    ${abxRows}

    <div class="muted" style="margin-top:12px">所有关系均来自日记中的实际提及（共现/情感基调/单篇描述），无 AI 推断。数据不足的模型会自动缺失，而不是猜测。</div>
  </div>
</details>

<footer>🤖 由 日记姬 自动生成 · 分析仅供参考</footer>
</body>
</html>`;
}

// ── Telegraph 发布（保持兼容）──

function htmlToTelegraphNodes(html) {
  const nodes = [];
  const blocks = html.split(/\n{2,}/);
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('<h')) {
      const tag = trimmed.startsWith('<h1') || trimmed.startsWith('<h2') ? 'h3' : 'h4';
      const text = trimmed.replace(/<[^>]+>/g, '').trim();
      if (text) nodes.push({ tag, children: [text] });
    } else if (trimmed.startsWith('<ul') || trimmed.startsWith('<ol')) {
      const text = trimmed.replace(/<[^>]+>/g, '').replace(/•/g, '· ').trim();
      if (text) nodes.push({ tag: 'p', children: [text] });
    } else {
      const text = trimmed.replace(/<[^>]+>/g, '').trim();
      if (text) nodes.push({ tag: 'p', children: [text] });
    }
  }
  return nodes;
}

export async function publishToTelegraph(env, userId, title, content, workerOrigin, reportId) {
  const token = await getTelegraphToken(env, userId);
  if (!token) return null;

  const nodes = htmlToTelegraphNodes(content);

  if (workerOrigin && reportId) {
    nodes.push({ tag: 'p', children: [
      '📊 ',
      { tag: 'a', attrs: { href: `${workerOrigin}/insight/${reportId}` }, children: ['在浏览器中查看完整可视化报告'] }
    ]});
  }
  nodes.push({ tag: 'p', children: ['🤖 由 日记姬 自动生成 · 仅供娱乐参考'] });

  const params = new URLSearchParams({
    access_token: token, title, content: JSON.stringify(nodes), return_content: 'false',
  });

  try {
    const resp = await fetch('https://api.telegra.ph/createPage?' + params);
    const data = await resp.json();
    if (data.ok && data.result?.url) {
      await env.DB.prepare('UPDATE insight_reports SET telegraph_url = ? WHERE id = ?')
        .bind(data.result.url, reportId).run();
      return data.result.url;
    }
    console.error('Telegraph createPage failed:', data);
    return null;
  } catch (e) {
    console.error('publishToTelegraph error:', e.message);
    return null;
  }
}
