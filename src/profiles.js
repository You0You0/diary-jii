// ============================================================
// 日记姬 (Diary Jii) — 人物档案 + RAG 记忆 AI 提取
// ============================================================

import { DEEPSEEK_API, DEEPSEEK_MODEL } from './constants.js';
import { safeJsonParse, recalcSentiment } from './utils.js';
import {
  saveMemories, getPersonProfiles, getPersonProfile, upsertPersonProfile,
  searchMemories, getAllMemories
} from './db.js';

// ── RAG 记忆提取 ──

export async function extractMemories(env, userId, entryId, date, content, opts = {}) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) { console.error('[extractMemories] DEEPSEEK_API_KEY not set, skipping'); return; }

  // merge=true：追加写入时只把新段落的提取结果并入已有记忆（否则会用最新一段覆盖整篇的记忆）
  const { merge = false, maxChars = 1500 } = opts;
  const snippet = content.slice(0, maxChars);
  console.log(`[extractMemories] entry=${entryId} date=${date} content_len=${content.length}`);

  try {
    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages: [{
          role: 'system',
          content: `你是一个细心的记忆提取助手。从日记中提取关键信息，用于长期记忆检索。

提取以下维度（JSON 格式）：
- facts: 值得记住的事实片段（每条10-20字，提取3-6条核心事实）
- people: 提到的人物。每个人物一个对象，包含以下字段：
  * name: 人物的主要称呼
  * aliases: 同一人物的其他称呼（数组，没有就[]）
  * relationship: 与作者的关系，不确定写"未知"
  * traits: 性格特征（数组，只提取文中明确体现的，没有就[]）
  * key_facts: 关于此人的关键信息（数组，每条15字内，没有就[]）
  * interaction: {summary:"本次互动摘要", mood:"情绪"}，如无互动则{summary:"仅在日记中被提及", mood:"neutral"}
  * sentiment: "positive"/"negative"/"neutral"
- events: 关键事件简述
- topics: 主题标签
- emotions: 细粒度情绪

规则：
1. 只提取明确提到的内容，不要编造
2. people 只提取具体的人名或明确身份，不要"朋友""同事"这种泛称
3. 如果日记中没有具体人物，people 返回 []
4. 每个维度数组空值返回 []
5. 只返回 JSON，不要其他文字`,
        }, {
          role: 'user',
          content: `日记内容：\n${snippet}\n\n请提取记忆片段。`,
        }],
        temperature: 0.3,
        max_tokens: 600,
        response_format: { type: 'json_object' },
        thinking: { type: 'disabled' },
      }),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      console.error(`[extractMemories] API ${resp.status}: ${errText.slice(0, 300)}`);
      return;
    }
    const data = await resp.json();
    const text = data.choices?.[0]?.message?.content;
    if (!text) { console.error('[extractMemories] empty response content'); return; }

    let result;
    try {
      result = JSON.parse(text);
    } catch {
      const match = text.match(/\{[\s\S]*\}/);
      if (!match) { console.error(`[extractMemories] JSON parse failed, raw: ${text.slice(0, 200)}`); return; }
      result = JSON.parse(match[0]);
    }

    let facts = result.facts || [];
    let people = result.people || [];
    let events = result.events || [];
    let topics = result.topics || [];
    let emotions = result.emotions || [];

    if (merge) {
      const old = await env.DB.prepare(
        'SELECT * FROM entry_memories WHERE entry_id = ? AND user_id = ?'
      ).bind(entryId, userId).first().catch(() => null);
      if (old) {
        const union = (a, b, keyFn = x => (typeof x === 'string' ? x : JSON.stringify(x))) => {
          const seen = new Set();
          const out = [];
          for (const x of [...(safeJsonParse(a) || []), ...b]) {
            const k = keyFn(x);
            if (!k || seen.has(k)) continue;
            seen.add(k);
            out.push(x);
          }
          return out;
        };
        const personKey = p => (typeof p === 'string' ? p : (p?.name || '')).trim();
        facts = union(old.facts, facts).slice(-20);
        people = union(old.people, people, personKey);
        events = union(old.events, events).slice(-15);
        topics = union(old.topics, topics).slice(-15);
        emotions = union(old.emotions, emotions).slice(-12);
      }
    }

    await saveMemories(env, entryId, userId, date, facts, people, events, topics, emotions);
    console.log(`[extractMemories] saved: ${facts.length} facts, ${people.length} people (merge=${merge})`);
  } catch (err) {
    console.error('extractMemories error:', err.message, err.stack);
  }
}

// ── 记忆上下文构建 ──

export async function buildMemoryContext(env, userId, context, limit = 5) {
  if (!env.DEEPSEEK_API_KEY) return '';

  try {
    const memories = await searchMemories(env, userId, context, limit);
    if (!memories.length) return '';

    let text = '\n\n📚 用户长期记忆（从历史日记中检索到的相关信息）：\n';
    for (const m of memories) {
      const facts = safeJsonParse(m.facts) || [];
      const people = safeJsonParse(m.people) || [];
      const events = safeJsonParse(m.events) || [];
      const topics = safeJsonParse(m.topics) || [];

      const parts = [];
      if (people.length) parts.push(`人物：${people.map(p => typeof p === 'string' ? p : p.name || p).join('、')}`);
      if (events.length) parts.push(`事件：${events.join('、')}`);
      if (topics.length) parts.push(`主题：${topics.join('、')}`);
      if (facts.length) parts.push(`细节：${facts.join('；')}`);

      if (parts.length) {
        text += `- 📅 ${m.date} | ${parts.join(' | ')}\n`;
      }
    }
    text += '\n可以在对话中自然引用这些信息，让用户感到被了解和记住。但不要生硬地逐条复述。';
    return text;
  } catch {
    return '';
  }
}

// ── AI 人物档案管理 Agent ──

export async function aiAgentManageProfiles(env, userId, entryId, date, content) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    console.warn('[aiAgentManageProfiles] DEEPSEEK_API_KEY not set; skipping');
    return;
  }

  console.log(`[aiAgentManageProfiles] entry=${entryId} date=${date} content_len=${content.length}`);

  const snippet = content.slice(0, 2000);

  let profilesContext = '(暂无已有人物档案)';
  try {
    const existing = await getPersonProfiles(env, userId);
    if (existing.length > 0) {
      profilesContext = existing.map(p => {
        const aliases = safeJsonParse(p.aliases) || [];
        const aliasStr = aliases.length ? ` [别名:${aliases.join(',')}]` : '';
        return `- ${p.name}${aliasStr} | 关系:${p.relationship || '?'} | 特征:${(safeJsonParse(p.traits)||[]).join('、') || '?'} | 提及${p.mention_count}次 | ${p.first_seen}~${p.last_seen}`;
      }).join('\n');
    }
  } catch (e) {
    console.error('[aiAgentManageProfiles] failed to get existing profiles:', e.message);
  }

  try {
    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages: [{
          role: 'system',
          content: `你是日记姬的「人物档案管理 Agent」。你的任务是从日记中识别所有具体人物，对比现有人物档案，智能决定创建/更新/合并。

输出 JSON 格式：
{
  "people": [
    {
      "action": "create|update|merge",
      "merge_from": "被合并的旧名字（仅merge时填写）",
      "name": "人物最主要、最常用的称呼",
      "aliases": ["其他称呼或曾用名"],
      "relationship": "与作者的关系，不确定填推测+?",
      "traits": ["文中明确体现的性格特征"],
      "key_facts": ["关于此人的关键信息", "每条15字内"],
      "interaction": {"summary": "本次日记中与此人的互动或提及内容", "mood": "情绪词"},
      "sentiment": "positive|negative|neutral"
    }
  ]
}

判断逻辑：
1. 根据整句语义判断谁是具体人物。人名、昵称和能明确指向某人的称呼可以提取；地名、机构名、泛称、普通词组和句子残片不提取。不要因为某个词看起来像人名就收录。
2. "在公司和家来回跑"、"提交证明才能免考"、"长沙准备降温"都没有提到具体人物，应返回 {"people":[]}。"在长沙见到了李明"只提取李明。没有明确的人物时一律返回空数组。
3. 名字或别名明确匹配现有档案 → action="update"，name 填档案现有的主称呼。只有原文明确说明新旧称呼是同一人且确实需要改用新称呼时，才用 action="merge"，merge_from 填旧档案主称呼。
4. 日记里明确提及的全新人物 → action="create"。现有档案只是匹配参考，不是本篇提及的依据。
5. traits 和 key_facts 必须严格从日记内容中获取，不能编造。
6. 只返回 JSON，不要多余文字。`
        }, {
          role: 'user',
          content: `📖 日记内容：\n${snippet}\n\n📁 现有人物档案：\n${profilesContext}\n\n请分析并返回人物档案更新方案。`,
        }],
        temperature: 0.3,
        max_tokens: 800,
        response_format: { type: 'json_object' },
        thinking: { type: 'disabled' },
      }),
    });

    if (!resp.ok) {
      console.error(`[aiAgentManageProfiles] API ${resp.status}; skipping`);
      return;
    }

    const data = await resp.json();
    const text = data.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) {
      console.error('[aiAgentManageProfiles] empty response; skipping');
      return;
    }

    const people = safeJsonParse(text)?.people;
    if (!Array.isArray(people) || !people.every(isValidProfileCandidate)) {
      console.error('[aiAgentManageProfiles] invalid JSON or people schema; skipping');
      return;
    }
    if (people.length === 0) {
      console.log(`[aiAgentManageProfiles] no people found in entry ${entryId}`);
      return;
    }

    for (const candidate of people) {
      const person = { ...candidate, name: candidate.name.trim() };
      if (person.interaction) person.interaction = { ...person.interaction, date };
      try {
        if (person.action === 'merge') {
          const oldName = person.merge_from.trim();
          if (oldName === person.name) continue;
          const oldProfile = await getPersonProfile(env, userId, oldName);
          if (!oldProfile) continue;

          const oldAliases = safeJsonParse(oldProfile.aliases) || [];
          const newAliases = [...new Set([...oldAliases, oldName, ...(person.aliases || [])])];
          const oldTraits = safeJsonParse(oldProfile.traits) || [];
          const oldFacts = safeJsonParse(oldProfile.key_facts) || [];
          const oldInteractions = safeJsonParse(oldProfile.interactions) || [];
          const mergedTraits = [...new Set([...(person.traits || []), ...oldTraits])].slice(0, 8);
          const mergedFacts = [...new Set([...(person.key_facts || []), ...oldFacts])].slice(0, 10);
          const mergedInteractions = [...(person.interaction ? [person.interaction] : []), ...oldInteractions].slice(0, 12);
          const mergedSentiment = recalcSentiment(mergedInteractions);
          const newRelationship = person.relationship || oldProfile.relationship || '';
          const totalMentions = (oldProfile.mention_count || 0) + 1;

          await env.DB.prepare(
            `UPDATE person_profiles SET name = ?, aliases = ?, relationship = ?, traits = ?, key_facts = ?,
             interactions = ?, mention_count = ?, last_seen = ?, sentiment = ?, updated_at = ? WHERE id = ? AND user_id = ?`
          ).bind(
            person.name, JSON.stringify(newAliases), newRelationship,
            JSON.stringify(mergedTraits), JSON.stringify(mergedFacts),
            JSON.stringify(mergedInteractions), totalMentions, date, mergedSentiment,
            new Date().toISOString(), oldProfile.id, userId
          ).run();
          continue;
        }

        await upsertPersonProfile(env, userId, date, person, { updateOnly: person.action === 'update' });
      } catch (error) {
        console.error('[aiAgentManageProfiles] profile write failed:', error.message);
      }
    }
  } catch (error) {
    console.error('[aiAgentManageProfiles] request failed; skipping:', error.message);
  }
}

function isValidProfileCandidate(person) {
  if (!person || typeof person !== 'object' || !['create', 'update', 'merge'].includes(person.action)) return false;
  if (typeof person.name !== 'string' || !person.name.trim()) return false;
  if (person.action === 'merge' && (typeof person.merge_from !== 'string' || !person.merge_from.trim())) return false;
  for (const field of ['aliases', 'traits', 'key_facts']) {
    const value = person[field];
    if (value != null && (!Array.isArray(value) || !value.every(item => typeof item === 'string'))) return false;
  }
  for (const field of ['relationship', 'sentiment']) {
    if (person[field] != null && typeof person[field] !== 'string') return false;
  }
  const interaction = person.interaction;
  return interaction == null || (typeof interaction === 'object'
    && typeof interaction.summary === 'string' && typeof interaction.mood === 'string');
}

// ── AI 人物笔记生成 ──

export async function aiGeneratePersonNotes(env, userId, profile) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return null;

  const interactions = safeJsonParse(profile.interactions) || [];
  const facts = safeJsonParse(profile.key_facts) || [];
  const traits = safeJsonParse(profile.traits) || [];

  const needsEnrichment = !profile.relationship && traits.length === 0 && facts.length === 0;

  let interactionText = '';
  for (const ix of interactions.slice(0, 8)) {
    interactionText += `- ${ix.date}: ${ix.summary} [${ix.mood || '无情绪'}]\n`;
  }

  if (interactions.length === 0 && needsEnrichment) {
    return `👋 刚认识 <b>${profile.name}</b>！\n多写几篇提到ta的日记，本姬会慢慢了解ta的～`;
  }

  // ── 丰富上下文：原始日记片段 + 记忆引擎数据 ──
  let diaryExcerpts = '';
  let memoryContext = '';

  try {
    // 1) 从 entry_memories 中搜提及此人且重要性较高的记忆
    const memRows = await env.DB.prepare(
      `SELECT mi.facts, mi.events, mi.topics, mi.emotions, mi.importance, mi.date
       FROM memory_index mi
       WHERE mi.user_id = ? AND mi.people LIKE ?
       ORDER BY mi.importance DESC LIMIT 6`
    ).bind(userId, `%${profile.name}%`).all();

    if (memRows.results?.length) {
      memoryContext = '\n📚 记忆引擎中关于此人的记录：\n';
      for (const m of memRows.results) {
        const mFacts = safeJsonParse(m.facts) || [];
        const mEvents = safeJsonParse(m.events) || [];
        const mTopics = safeJsonParse(m.topics) || [];
        const parts = [];
        if (mEvents.length) parts.push(mEvents.slice(0, 2).join('；'));
        if (mFacts.length) parts.push(mFacts.slice(0, 2).join('；'));
        if (parts.length) {
          memoryContext += `- [${m.date}] importance=${m.importance} ${parts.join(' | ')}\n`;
        }
      }
    }

    // 2) 如果新表没数据，退化查旧表
    if (!memoryContext) {
      const oldMemRows = await env.DB.prepare(
        `SELECT facts, events, topics, date FROM entry_memories
         WHERE user_id = ? AND people LIKE ? ORDER BY date DESC LIMIT 6`
      ).bind(userId, `%${profile.name}%`).all();
      if (oldMemRows.results?.length) {
        memoryContext = '\n📚 旧版记忆中关于此人的记录：\n';
        for (const m of oldMemRows.results) {
          const mFacts = safeJsonParse(m.facts) || [];
          const mEvents = safeJsonParse(m.events) || [];
          const parts = [];
          if (mEvents.length) parts.push(mEvents.slice(0, 2).join('；'));
          if (mFacts.length) parts.push(mFacts.slice(0, 2).join('；'));
          if (parts.length) memoryContext += `- [${m.date}] ${parts.join(' | ')}\n`;
        }
      }
    }

    // 3) 拉取提到此人的日记原文片段（前 2 篇，每篇前 600 字符）
    const diaryRows = await env.DB.prepare(
      `SELECT date, content FROM entries WHERE user_id = ? AND content LIKE ? ORDER BY date DESC LIMIT 2`
    ).bind(userId, `%${profile.name}%`).all();
    if (diaryRows.results?.length) {
      diaryExcerpts = '\n📖 日记原文片段：\n';
      for (const e of diaryRows.results) {
        const excerpt = e.content.slice(0, 600);
        diaryExcerpts += `--- [${e.date}] ---\n${excerpt}\n`;
      }
    }
  } catch (e) {
    console.warn('[aiGeneratePersonNotes] context enrichment failed:', e.message);
  }

  try {
    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages: [{
          role: 'system',
          content: `你是日记姬，一个温暖又带点调皮的人格化日记助手。你在帮用户整理ta生活中的人物档案。

你有以下数据来源来分析一个人：
1. 互动记录摘要（每次日记中与此人互动的简短总结）
2. 记忆引擎中关于此人的核心事实和事件
3. 日记原文片段（最直接的素材）

请完成两项任务：
1. 综合所有数据，补全/更新：relationship, traits, key_facts
2. 写一段 observation 观察笔记（2-3 句话，50-100 字），要具体、有个性、有洞见
   - ❌ 不要泛泛的"是个很好的人""关系不错"
   - ✅ 要像朋友观察朋友："小明虽然总把事搞砸但从不气馁，有种莫名的乐观感染力"
   - 从日记原文里找具体的细节、习惯、口头禅、行为模式
   - 如果数据确实不足，诚实地说"信息还不够"，不要硬编

返回 JSON：
{"relationship":"...","traits":["..."],"key_facts":["..."],"observation":"观察笔记文本"}

如果某个字段无法推断，用空字符串或空数组。只返回 JSON。`
        }, {
          role: 'user',
          content: `人物：${profile.name}
当前关系：${profile.relationship || '未知'}
当前特征：${traits.join('、') || '无'}
当前关键信息：${facts.join('，') || '无'}
提及次数：${profile.mention_count}次
从 ${profile.first_seen} 到 ${profile.last_seen}

互动记录：
${interactionText || '(暂无互动记录)'}
${memoryContext}${diaryExcerpts}

请综合以上所有数据，分析并返回 JSON。`,
        }],
        temperature: 0.75, max_tokens: 500,
        response_format: { type: 'json_object' },
        thinking: { type: 'disabled' },
      }),
    });

    if (!resp.ok) return null;
    const data = await resp.json();
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) return null;

    let result;
    try {
      result = JSON.parse(text);
    } catch {
      const match = text.match(/\{[\s\S]*\}/);
      if (!match) return text;
      result = JSON.parse(match[0]);
    }

    const newRelationship = result.relationship || profile.relationship || '';
    const newTraits = [...new Set([...traits, ...(result.traits || [])])].slice(0, 8);
    const newFacts = [...new Set([...(result.key_facts || []), ...facts])].slice(0, 10);

    if (newRelationship !== (profile.relationship || '') ||
        JSON.stringify(newTraits) !== JSON.stringify(traits) ||
        JSON.stringify(newFacts) !== JSON.stringify(facts)) {
      await env.DB.prepare(
        `UPDATE person_profiles SET relationship = ?, traits = ?, key_facts = ?, updated_at = ? WHERE id = ?`
      ).bind(newRelationship, JSON.stringify(newTraits), JSON.stringify(newFacts), new Date().toISOString(), profile.id).run();
    }

    return result.observation || text;
  } catch (err) {
    console.error('aiGeneratePersonNotes error:', err.message);
    return null;
  }
}
