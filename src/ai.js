// ============================================================
// 日记姬 (Diary Jii) — AI 调用层 (DeepSeek)
// ============================================================

import { DEEPSEEK_API, DEEPSEEK_MODEL } from './constants.js';
import { nowTime } from './utils.js';
import { getRecentEntries, getAllMemories, searchMemories } from './db.js';
import { safeJsonParse, calcStreak } from './utils.js';

/**
 * 统一 DeepSeek API 调用
 */
export async function callDeepSeek(env, messages, maxTokens = 2000, temperature = 0.7, tokenCounter = null) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return null;

  try {
    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages,
        temperature,
        max_tokens: maxTokens,
        thinking: { type: 'disabled' },
      }),
    });

    if (!resp.ok) {
      console.error('DeepSeek API error:', resp.status);
      return null;
    }

    const data = await resp.json();
    const content = data.choices?.[0]?.message?.content?.trim();
    if (content && tokenCounter) {
      tokenCounter.used += (data.usage?.total_tokens || 0);
    }
    return content || null;
  } catch (err) {
    console.error('callDeepSeek error:', err.message);
    return null;
  }
}

/**
 * DeepSeek API 调用（带 tools / function calling 支持）
 * 返回完整 message 对象而非仅文本字符串
 */
export async function callDeepSeekWithTools(env, messages, tools, maxTokens = 2000, temperature = 0.7, enableThinking = false) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return null;

  try {
    const body = {
      model: DEEPSEEK_MODEL,
      messages,
      tools,
      tool_choice: 'auto',
      temperature,
      max_tokens: maxTokens,
    };
    // thinking 模式：按需要开启
    if (enableThinking) {
      body.thinking = { type: 'enabled' };
    } else {
      body.thinking = { type: 'disabled' };
    }

    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      console.error('DeepSeek API (tools) error:', resp.status);
      return null;
    }

    const data = await resp.json();
    const msg = data.choices?.[0]?.message;
    if (!msg) return null;

    return {
      content: msg.content?.trim() || null,
      tool_calls: msg.tool_calls || null,
      finish_reason: data.choices[0].finish_reason || null,
      usage: data.usage || null,
    };
  } catch (err) {
    console.error('callDeepSeekWithTools error:', err.message);
    return null;
  }
}

/**
 * AI 润色关键回复（可选增强，异步非阻塞）。
 */
export async function aiPolishResponse(env, state, userText, context) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return null;

  try {
    const traitDef = state.traitDef;
    const intimacyDesc = state.intimacy >= 4 ? '灵魂伴侣级别，可以无比亲密、毒舌、撒娇'
      : state.intimacy >= 3 ? '非常熟悉的老朋友，可以随意开玩笑'
      : state.intimacy >= 2 ? '比较熟了，说话自然亲切不做作'
      : '还不太熟，保持礼貌温暖但不疏远';

    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages: [
          {
            role: 'system',
            content: `你是日记姬，一个${traitDef.label}的日记助手。用户刚写了日记，你要回应。

风格设定：${traitDef.label}。亲密度：${intimacyDesc}
用中文，自然不做作，2-3句话，30-50字。包含确认收到日记的意思。可以加1-2个emoji。禁止说"你的日记已保存"这种机器人话。
只返回回复文本，不要解释。`
          },
          {
            role: 'user',
            content: `用户日记内容：${userText.slice(0, 200)}\n场景：${context}\n\n用日记姬的风格回应。`
          }
        ],
        temperature: 0.85, max_tokens: 200,
        thinking: { type: 'disabled' },
      }),
    });

    if (!resp.ok) return null;
    const data = await resp.json();
    return data.choices?.[0]?.message?.content?.trim() || null;
  } catch { return null; }
}

/**
 * AI 生成个性化晚间提醒
 */
export async function aiGenerateReminder(env, userId, personaState) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return null;

  try {
    const [recentEntries, streakDates, allMems] = await Promise.all([
      getRecentEntries(env, userId, 3),
      env.DB.prepare("SELECT date FROM entries WHERE user_id = ? ORDER BY date DESC LIMIT 60").bind(userId).all(),
      getAllMemories(env, userId).catch(() => []),
    ]);

    if (!recentEntries.length) return null;

    const streak = calcStreak(streakDates?.results?.map(r => r.date) || []);
    const traitDef = personaState.traitDef;

    let diarySummary = '';
    for (const e of recentEntries) {
      const moodTag = e.mood ? ` [${e.mood}]` : '';
      diarySummary += `📅 ${e.date}${moodTag}\n${e.content.slice(0, 300).replace(/\n+/g, ' ')}\n\n`;
    }

    const recentMems = allMems.filter(m => {
      const daysAgo = (new Date() - new Date(m.date + 'T00:00:00+08:00')) / 86400000;
      return daysAgo <= 30;
    });
    let memContext = '';
    if (recentMems.length > 0) {
      const flatFacts = recentMems.flatMap(m => {
        const f = safeJsonParse(m.facts); return f ? f.slice(0, 2) : [];
      }).slice(0, 8);
      if (flatFacts.length) memContext = `\n用户近期生活线索：${flatFacts.join('；')}`;
    }

    let writingHabit = '';
    if (recentEntries.length >= 2) {
      const times = recentEntries.map(e => {
        try { const t = e.created_at || e.updated_at; return t ? new Date(t).getHours() : null; }
        catch { return null; }
      }).filter(Boolean);
      if (times.length >= 2) {
        const avgHour = Math.round(times.reduce((a, b) => a + b, 0) / times.length);
        writingHabit = `用户通常在 ${avgHour}:00 左右写日记`;
      }
    }

    const hour = parseInt(nowTime().split(':')[0]);
    const timeWord = hour < 20 ? '傍晚' : hour < 22 ? '晚上' : '深夜';

    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages: [{
          role: 'system',
          content: `你是日记姬，一个${traitDef.label}的日记助手。

现在到了${timeWord}，用户今天还没有写日记。你需要生成一条个性化的提醒消息。

要求：
1. 短小精悍，60-100 字
2. 如果用户有连续写作记录（streak），自然提及并鼓励
3. 如果用户近期日记有具体事件/人物/情绪，巧妙引用
4. 语气符合你的人格设定${memContext}
5. 包含一个具体的、低门槛的写作提示（基于用户实际生活）
6. 不要用"亲爱的"之类的肉麻称呼
7. 回复末尾加一个合适的 emoji
8. 只返回提醒文本，不要加前缀或引号`,
        }, {
          role: 'user',
          content: `用户信息：
- 连续写作 ${streak} 天 streak（今天中断则为 0）
${writingHabit ? `- ${writingHabit}` : ''}
- 最近日记：
${diarySummary.slice(0, 1500)}

请生成个性化晚间提醒。`,
        }],
        temperature: 0.8, max_tokens: 200,
        thinking: { type: 'disabled' },
      }),
    });

    if (!resp.ok) return null;
    return data.choices?.[0]?.message?.content?.trim() || null;
  } catch (err) {
    console.error('aiGenerateReminder error:', err.message);
    return null;
  }
}
