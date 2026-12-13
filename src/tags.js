// ============================================================
// 日记姬 (Diary Jii) — 标签系统 + AI 自动打标签
// ============================================================

import { DEEPSEEK_API, DEEPSEEK_MODEL, BLOCKED_TAGS } from './constants.js';
import { getUserTags, getAllTagsGlobal, setEntryTags } from './db.js';

/**
 * AI 自动给日记打标签
 */
export async function autoTagEntry(env, userId, entryId, content, merge = false, writeSeq = 0) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey || !entryId) return null;

  try {
    const [userTags, allTags] = await Promise.all([
      getUserTags(env, userId),
      getAllTagsGlobal(env),
    ]);

    const existingNames = [...new Set([
      ...userTags.map(t => t.name),
      ...allTags.slice(0, 50).map(t => t.name),
    ])];

    const systemPrompt = `你是一个日记标签助手。根据日记内容，从现有标签中选择合适的，也可以创建新标签。
标签用于分类整理过往知识，典型类型：人名、地名、事件、活动、主题、物品等。

规则：
1. 优先使用现有标签，只在必要时创建新标签
2. 标签应简洁具体（1-4个汉字或单词，不要包含空格）
3. 每篇日记 1-5 个标签
4. 禁止使用过于通用的标签，如"日记""日常""生活""记录""心情"——这些没有区分度
5. 只返回 JSON，不要其他文字`;

    const userPrompt = `现有标签：${existingNames.join('、') || '（暂无）'}

日记内容：
${content.slice(0, 2000)}

请分析这篇日记并打标签。返回格式：{"tags": ["标签1","标签2"], "new_tags": ["新标签"]}`;

    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.3,
        max_tokens: 300,
        response_format: { type: 'json_object' },
        thinking: { type: 'disabled' },
      }),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      console.error('DeepSeek API error:', resp.status, errText);
      return null;
    }

    const data = await resp.json();
    const content_text = data.choices?.[0]?.message?.content;
    if (!content_text) return null;

    let result;
    try {
      result = JSON.parse(content_text);
    } catch {
      const match = content_text.match(/\{[\s\S]*\}/);
      if (!match) return null;
      result = JSON.parse(match[0]);
    }

    const tagNames = [...new Set([
      ...(Array.isArray(result.tags) ? result.tags : []),
      ...(Array.isArray(result.new_tags) ? result.new_tags : []),
    ])].filter(t => !BLOCKED_TAGS.has(t)).slice(0, 8);

    if (tagNames.length > 0) {
      await setEntryTags(env, entryId, userId, tagNames, 'ai', merge, writeSeq);
    }

    return tagNames;
  } catch (err) {
    console.error('autoTagEntry error:', err.message);
    return null;
  }
}
