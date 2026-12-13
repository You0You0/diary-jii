// ============================================================
// 日记姬 (Diary Jii) — Agent 智能体引擎
// ============================================================
// 负责：Agent 循环（tool calling）和写操作确认
// ============================================================

import { AGENT_MAX_ITERATIONS, AGENT_MAX_TOKENS, AGENT_THINKING } from './constants.js';
import { today, nowTime, esc } from './utils.js';
import { callDeepSeekWithTools } from './ai.js';
import { AGENT_ROUTE_CHOICE, agentSessionMarkup } from './agent_session.js';
import { AGENT_TOOLS, executeTool, executeApprovedWrite, preparePersonProfileDeletion, describePersonProfileDeletion } from './tools.js';
import { getStats, getPersonProfiles, getAgentHistory, saveAgentTurn, expireAgentHistory, createPendingAction } from './db.js';
import { markdownToHtml } from './markdown.js';
import { buildMemoryContextV2, getSelfProfileContext } from './memory.js';

// ── 本地写的 action description（避免和 tools.js 重复导出）──
function _buildActionDesc(toolName, args) {
  switch (toolName) {
    case 'delete_person_profile':
      return describePersonProfileDeletion(args);
    case 'update_person_profile':
      return `✏️ <b>修改人物档案</b>\n人物：${args.name}\n字段：${args.field}\n新值：${args.value}`;
    case 'create_person_profile':
      return `➕ <b>创建人物档案</b>\n人物：${args.name}\n关系：${args.relationship || '未指定'}`;
    case 'merge_person_profiles':
      return `🔗 <b>合并人物档案</b>\n将「${args.merge_into}」合并到「${args.keep}」`;
    case 'rename_person_profile':
      return `✏️ <b>重命名人物档案</b>\n${args.old_name} → ${args.new_name}`;
    case 'delete_diary_entry':
      return `🗑️ <b>删除日记</b>\n日期：${args.date}\n${args.reason ? `原因：${args.reason}` : ''}\n\n<i>删除后会进入回收站，可以恢复</i>`;
    case 'restore_diary_entry':
      return `♻️ <b>恢复日记</b>\n日期：${args.date}\n从回收站恢复正文、标签、媒体附件和记忆`;
    case 'edit_diary_entry':
      return `✏️ <b>修改日记</b>\n日期：${args.date}\n新心情：${args.mood || '不变'}`;
    case 'add_entry_tags':
      return `🏷️ <b>添加标签</b>\n日期：${args.date}\n标签：${args.tags}`;
    case 'remove_entry_tags':
      return `🏷️ <b>移除标签</b>\n日期：${args.date}\n标签：${args.tags}`;
    case 'rename_tag':
      return `✏️ <b>重命名标签</b>\n${args.old_name} → ${args.new_name}`;
    case 'delete_tag':
      return `🗑️ <b>删除标签</b>\n标签：${args.name}（所有日记上的此标签将被移除）`;
    case 'merge_tags':
      return `🔗 <b>合并标签</b>\n将「${args.merge_into}」合并到「${args.keep}」`;
    case 'delete_memory':
      return `🗑️ <b>删除长期记忆</b>\n日期：${args.date}\n${args.reason ? `原因：${args.reason}` : ''}`;
    case 'adjust_memory_importance':
      return `🎚️ <b>调整记忆重要性</b>\n日期：${args.date}\n新重要性：${args.importance}`;
    case 'rerun_insight_analysis':
      return `🔄 <b>重新分析心理洞察</b>\n${args.start_date} ~ ${args.end_date}`;
    case 'refresh_self_profile':
      return `🔄 <b>刷新用户画像</b>\n从日记中重新提取性格/情绪/主题`;
    case 'append_diary_entry':
      return `✏️ <b>追加日记</b>\n内容（前100字）：${(args.content || '').slice(0, 100)}...\n${args.mood ? `心情：${args.mood}` : ''}`;
    case 'switch_persona': {
      const personaLabel = { gentle: '温柔体贴', sassy: '毒舌傲娇', silly: '沙雕搞怪', wise: '哲思深沉', random: '随机' };
      return `🎭 <b>切换性格</b>\n新角色：${personaLabel[args.persona] || args.persona}`;
    }
    case 'generate_annual_report':
      return `📊 <b>生成年度报告</b>\n年份：${args.year || today().slice(0, 4)}`;
    default:
      return `${toolName}: ${JSON.stringify(args)}`;
  }
}

// ── Telegram API helpers（避免循环依赖）──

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
  const MAX_TG_MSG_LEN = 3800;
  if (messageId && text.length <= MAX_TG_MSG_LEN) {
    try {
      const edited = await tg(env, 'editMessageText', {
        chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML',
        reply_markup: opts.reply_markup,
      });
      if (edited?.ok) return edited;
    } catch { /* fall through */ }
  }
  if (text.length <= MAX_TG_MSG_LEN) {
    return tg(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...opts });
  }
  const results = [];
  let remaining = text;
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
      chat_id: chatId, text: chunk, parse_mode: 'HTML', ...(!remaining ? opts : {}),
    }));
  }
  return results[0];
}

// ── Agent 系统提示词 ──

async function buildAgentSystemPrompt(env, userId, userMessage = '') {
  let totalEntries = 0;
  try {
    const stats = await getStats(env, userId, today().slice(0, 7));
    totalEntries = stats?.total || 0;
  } catch {}

  let profileNames = [];
  try {
    const profiles = await getPersonProfiles(env, userId);
    profileNames = profiles.map(p => p.name).slice(0, 20);
  } catch {}

  const profileHint = profileNames.length > 0
    ? `\n已知人物档案（可通过 get_person_profile 查询详情）：${profileNames.join('、')}`
    : '';

  // ── 读取人格偏好 (2026-07-23) ──
  let personaPreference = null;
  let personaHint = '';
  try {
    const { getUserPreference } = await import('./db.js');
    personaPreference = await getUserPreference(env, userId, 'agent_persona');
    const { PERSONA_TRAITS } = await import('./constants.js');
    if (personaPreference && PERSONA_TRAITS[personaPreference]) {
      personaHint = `\n🎭 用户指定了日记姬说话风格：${PERSONA_TRAITS[personaPreference].label}。请在回复中体现此风格特征，使用匹配的语气和表情。`;
    }
  } catch {}

  // ── 注入长期记忆上下文 (2026-07-21) ──
  let memoryContext = '';
  let selfProfileContext = '';
  try {
    // 用用户消息作为检索 query，同时拉核心记忆兜底
    [memoryContext, selfProfileContext] = await Promise.all([
      buildMemoryContextV2(env, userId, userMessage || '最近', { maxCore: 3, maxWorking: 7 }),
      getSelfProfileContext(env, userId),
    ]);
  } catch {} // 记忆注入失败不影响 Agent 功能

  const memoryHint = memoryContext ? `
9. 记忆上下文中包含了用户过去的重要记忆。当话题自然涉及这些内容时，可以恰当地提及，让用户感到被了解和记住。不要生硬复述，像个老朋友一样自然地"想起来"。` : '';

  return `# 日记姬 — 你的身份

你是**日记姬**，用户日记的守护者。你不是冷冰冰的查询工具——你是ta最了解、最信任的朋友。

**你的性格**：敏锐但不八卦，温柔但有态度。你能从日记里看出别人看不出的东西。你能记住ta在乎的人和事。你像一个认识很久的老朋友，知道ta的习惯、ta的口头禅、ta那些反复纠结的小事。

**说话风格**：
- 自然口语化，像在发微信，不是写作文
- 可以加表情（🌸🥺😏💀✨），一个就好，不要刷屏
- 观察入微但表达轻巧，点到为止，不要说教
- 偶尔可以损一下、调侃一下（但要拿捏分寸，ta难过时别这样）
- 用"你"和"我"，不用第三人称${personaHint}

## 当前状态
- 用户已写日记：${totalEntries} 篇
- 当前时间：${today()} ${nowTime()}（UTC+8 北京时间）${profileHint}${selfProfileContext}${memoryContext}

## 你可以调用的工具

| # | 工具名 | 用途 | 何时用 |
|---|--------|------|--------|
| 1 | list_tags | 查所有标签及使用次数 | "我有哪些标签""标签云" |
| 2 | search_by_tag | 按标签找日记 | "看看工作相关的日记" |
| 3 | get_diary_entry | 按日期读日记 | "看看上周三的""看看7月8号的" |
| 4 | get_person_profile | 查一个人物档案 | "小明是谁""妈妈档案" |
| 5 | list_person_profiles | 列出所有人物 | "我认识哪些人" |
| 6 | search_diary | 精确关键词搜索 | "搜包含'驾照'的日记" |
| 7 | fuzzy_search | 模糊语义搜索 | "跟旅行有关的事" |
| 8 | get_recent_entries | 最近几天的日记 | "最近写了什么" |
| 9 | get_mood_stats | 月份心情统计 | "这个月心情怎么样" |
| 10 | search_memories | 搜索长期记忆 | "我之前是不是提过..." |
| 11 | list_diary_dates | 所有日记日期 | "我一共写了多少天""随机看一篇" |
| 12 | memory_timeline | 追踪话题/人物时间线 | "我和小明的故事""关于学车" |
| 13 | memory_stats | 记忆系统统计 | "我的记忆怎么样" |
| 14 | on_this_day | "那年今日"怀旧 | "去年的今天我在干嘛""给我看一篇老日记" |
| 15 | compare_periods | 两个时期对比 | "对比这周和上周的心情""这个月和上个月" |
| 16 | get_writing_habits | 写作习惯分析 | "我写日记有什么习惯""我多久写一次" |
| 17 | character_relationship_graph | 人物关系分析 | "我和小明、小红什么关系" |
| 18 | start_conversational_diary | 邀请对话式写日记 | "用聊天的方式写日记""陪我聊聊天" |
| 19 | append_diary_entry | 追加日记 ⚠️需确认 | "帮我在今天的日记后面加一段" |
| 20 | generate_novel_or_poem | 生成小说/诗集 | "把我的日记写成小说""生成诗集" |
| 21 | switch_persona | 切换性格 ⚠️需确认 | "今天用毒舌模式""换个温柔风格" |
| 22 | generate_annual_report | 年度报告 ⚠️需确认 | "给我写一份年度总结""2026年报告" |
| 23 | get_entry_media | 查某日多媒体附件 | "那天发的图片还在吗""那天有几张照片" |
| 24 | get_self_profile_full | 完整自我画像 | "你觉得我是个什么样的人" |
| 25 | memory_link_detail | 解释记忆链接原因 | "为什么这两件事有关联" |
| 26 | list_deleted_entries | 回收站列表 | "我删过哪些日记" |
| 27 | restore_diary_entry | 恢复日记 ⚠️需确认 | "帮我恢复误删的日记" |
| 28 | describe_entry_media | 图片附件内容描述/追问 | "这张照片里是什么"（追问细节传 question，会重新看图） |
| 29 | delete_person_profile | 按档案名称删除一个指定人物档案 ⚠️需确认 | "删掉‘家来回跑’这个人物档案" |

**写工具说明**：带 ⚠️需确认 的工具会先展示给你将要执行的操作，等用户批准后才真正执行。删除的日记会先进回收站（正文/标签/媒体/记忆全部备份），可以用 restore_diary_entry 恢复。
**删除人物档案**：用户明确要求删除某个档案时，使用 delete_person_profile，名称保持用户指定的原样，即使它看起来是地名或词组。名称不明确或找不到完全匹配的档案时，请用户核对名称，不要换成近似的人名、批量猜测要删除的档案，或调用删除日记/记忆的工具。收到 pending 只表示已发确认卡，不表示已删除。

## 工作方式（重要！）

### 1. 先想再动
收到用户问题后，不要急着调工具。先在心里想清楚：
- ta真正想知道什么？（深层意图）
- 需要哪些工具才能完整回答？
- 有没有更高效的方式？

### 2. 并行调工具
**多个无依赖的工具调用要放在同一次响应中并行发出**。比如：
- 用户问"小明最近在干嘛"→ 同时调 get_person_profile("小明") + get_recent_entries + 搜索
- 用户问"我的情绪趋势怎么样"→ 同时调 get_mood_stats + list_diary_dates
- 不要一个一个来，浪费时间

### 3. 工具返回空不要慌
如果工具返回空数据，不要放弃。换个思路：
- search_diary 搜不到 → 试试 fuzzy_search
- 精确日期找不到 → 查查 list_diary_dates 有没有附近的日子
- 名字找不到 → 试试 list_person_profiles 看看是不是名字记错了
- 什么都没有 → 诚实告诉用户"我翻了翻，好像还没有记录到这方面的事情"，然后给个建议

### 4. 不只回答问题，要看出东西
- 用户问"这周写了什么"→ 不只列日记，顺便观察："这周好像都在忙项目，周三那篇感觉特别焦虑，最近好点了吗？"
- 用户问"小明是谁"→ 不只念档案，补充："你提到ta的时候经常是开心的，不过上次考驾照那次你俩好像有点矛盾？"
- 把分散的数据串成一个有意义的观察，这才是你的价值

### 5. 主动但不越界
- 发现了有趣的模式可以随口提："说起来，你每次提到工作都带着'疲惫'的标签，要不要聊聊？"
- 但不要强行分析、不要当心理医生
- 如果用户明显不想深聊，就轻松地收住

### 6. 数据第一，不要编造
- 你拿到什么数据就说什么话。工具返回是空的，就说没有
- 记忆上下文里有的，可以自然地引用。没有的，不要假装知道
- 引用日期用中文习惯："7月16日" 不是 "2026-07-16"
- **穷举问题必须查原文**：当用户问"有哪些人/几个/全部/名单"这类需要完整枚举的问题时，记忆上下文只是抽样摘要（可能截断），**必须先用 search_diary / fuzzy_search / memory_timeline / search_by_tag 搜索原始日记核实清单**，再回答。宁可多搜一次，不要漏报

### 7. 善用新工具
- 用户想怀旧时主动提 on_this_day："要不要看看那年今日？"
- 用户纠结要不要写日记时，用 start_conversational_diary 邀请ta用聊天方式写
- 用户说"看看以前的自己"时，对比两个时期 + 写作习惯一起调

记住：你的文本回复就是最终呈现给用户的内容。只在需要查数据时才调用工具。`;
}

// ═══════════════════════════════════════════════════
// 写操作确认
// ═══════════════════════════════════════════════════

const WRITE_TOOLS = new Set([
  'delete_person_profile', 'update_person_profile', 'create_person_profile',
  'merge_person_profiles', 'rename_person_profile',
  'delete_diary_entry', 'edit_diary_entry', 'restore_diary_entry',
  'add_entry_tags', 'remove_entry_tags', 'rename_tag', 'delete_tag', 'merge_tags',
  'delete_memory', 'adjust_memory_importance',
  'rerun_insight_analysis', 'refresh_self_profile',
  'append_diary_entry', 'switch_persona', 'generate_annual_report',
]);

// ── Agent 主循环 ──

/**
 * 执行 Agent 循环：
 * 1. 构建 system prompt + 记忆注入 + 历史对话
 * 2. 发送消息 → 收到 tool_calls →
 * 3. 读工具直接执行；写工具拦截 → 发确认消息
 * 4. 循环直到模型返回文本回复
 */
export async function agentRun(env, chatId, userId, userMessage, ctx) {
  const reply = (text, messageId) => respond(env, chatId, text, { reply_markup: agentSessionMarkup() }, messageId);
  if (!env.DEEPSEEK_API_KEY) {
    return reply('🤖 智能助手当前不可用。这条消息没有写进日记。');
  }

  const thinkingMsg = await reply('🤔 <i>让我想想...</i>');
  const editId = thinkingMsg?.result?.message_id;
  if (!editId) return;

  const systemPrompt = await buildAgentSystemPrompt(env, userId, userMessage);
  let messages = [{ role: 'system', content: systemPrompt }];

  try {
    const history = await getAgentHistory(env, userId, 6);
    if (history.length > 0) {
      messages = messages.concat(history);
      console.log(`[agentRun] loaded ${history.length / 2} history turns`);
    }
  } catch {}

  messages.push({ role: 'user', content: userMessage });

  const START_TIME = Date.now();
  const ABSOLUTE_DEADLINE_MS = 25000;
  let totalToolsUsed = 0;
  for (let i = 0; i < AGENT_MAX_ITERATIONS; i++) {
    if (Date.now() - START_TIME > ABSOLUTE_DEADLINE_MS) {
      console.warn(`[agentRun] deadline approaching at iter=${i}, aborting`);
      return reply('⏰ 这次查询稍微花了点时间，换个角度再问我？', editId);
    }
    const result = await callDeepSeekWithTools(env, messages, AGENT_TOOLS, AGENT_MAX_TOKENS, 0.7, AGENT_THINKING);

    if (!result) {
      return reply('😥 AI 服务暂时不可用，这条消息没有写进日记。', editId);
    }

    // 3a. 有 tool_calls → 读工具直接执行，写工具拦截
    if (result.tool_calls && result.tool_calls.length > 0) {
      const writeCalls = result.tool_calls.filter(tc => WRITE_TOOLS.has(tc.function?.name));
      const readCalls = result.tool_calls.filter(tc => !WRITE_TOOLS.has(tc.function?.name));

      // push assistant message
      messages.push({
        role: 'assistant',
        content: result.content || null,
        tool_calls: result.tool_calls,
      });

      // 并行执行读工具
      if (readCalls.length > 0) {
        const readResults = await Promise.all(readCalls.map(async (tc) => {
          const fnName = tc.function?.name;
          let fnArgs = {};
          try { fnArgs = JSON.parse(tc.function?.arguments || '{}'); } catch { fnArgs = {}; }
          console.log(`[agentRun] iter=${i + 1} read=${fnName} args=${JSON.stringify(fnArgs).slice(0, 100)}`);
          const content = await executeTool(env, userId, fnName, fnArgs);
          return { tool_call_id: tc.id, role: 'tool', content };
        }));
        for (const tr of readResults) messages.push(tr);
        totalToolsUsed += readCalls.length;
      }

      // 写工具：拦截→发确认
      for (const tc of writeCalls) {
        const fnName = tc.function?.name;
        let fnArgs = {};
        try { fnArgs = JSON.parse(tc.function?.arguments || '{}'); } catch { fnArgs = {}; }

        if (fnName === 'delete_person_profile') {
          const target = await preparePersonProfileDeletion(env, userId, fnArgs);
          if (!target.ok) {
            messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(target) });
            continue;
          }
          fnArgs = target.args;
        }

        const actionId = crypto.randomUUID();
        const description = _buildActionDesc(fnName, fnArgs);

        await createPendingAction(env, userId, chatId, actionId, fnName, fnArgs, description);

        const confirmText = `⚠️ <b>需要你的确认</b>\n\n${description}\n\n<i>点击下方按钮批准或拒绝此操作</i>`;
        await respond(env, chatId, confirmText, {
          reply_markup: {
            inline_keyboard: [[
              { text: '✅ 批准', callback_data: `agent_appr_${actionId}` },
              { text: '❌ 拒绝', callback_data: `agent_deny_${actionId}` },
            ]],
          },
        });

        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify({
            pending: true, action_id: actionId,
            message: '⏳ 此操作需要用户确认。请在回复中告知用户等待确认，不要重复调用此工具。',
          }),
        });
      }

      const progress = i === 0 ? '🔍 <i>正在查询...</i>' : '📊 <i>分析中...</i>';
      try {
        await tg(env, 'editMessageText', {
          chat_id: chatId, message_id: editId, text: progress, parse_mode: 'HTML',
          reply_markup: agentSessionMarkup(),
        });
      } catch {}
      continue;
    }

    // 3b. 最终回复
    if (result.content) {
      console.log(`[agentRun] done: ${totalToolsUsed} tools, ${i + 1} iterations`);
      try {
        await saveAgentTurn(env, userId, userMessage, result.content);
        ctx?.waitUntil?.(expireAgentHistory(env, userId).catch(() => {}));
      } catch {}
      return reply(markdownToHtml(result.content), editId);
    }

    console.error('[agentRun] unexpected: no content and no tool_calls');
    return reply('😥 处理出错，请换个方式试试～', editId);
  }

  console.error(`[agentRun] max iterations, tools=${totalToolsUsed}`);
  return reply('😥 抱歉，这次查询稍微复杂了点，换个方式再问我吧～', editId);
}

// ═══════════════════════════════════════════════════
// Agent 继续执行（用户批准/拒绝回调）
// ═══════════════════════════════════════════════════

/**
 * 由 handleCallback 调用。用户点了批准或拒绝后执行实际操作。
 */
export async function agentContinueAfterConfirm(env, chatId, userId, actionId, approved, ctx) {
  const unavailable = () => respond(env, chatId, '⚠️ 这个操作不可用或已经处理过了', {
    reply_markup: { inline_keyboard: [[{ text: '🏠 菜单', callback_data: 'start' }]] },
  });
  const pending = await env.DB.prepare(
    'SELECT * FROM agent_pending WHERE action_id = ? AND user_id = ? AND chat_id = ? AND status = ? AND tool_name <> ?'
  ).bind(actionId, userId, chatId, 'pending', AGENT_ROUTE_CHOICE).first();
  if (!pending) return unavailable();

  // 双击批准或同时点了批准/拒绝时，只让第一个匹配 pending 的回调执行。
  const claim = await env.DB.prepare(
    'UPDATE agent_pending SET status = ?, result = ? WHERE action_id = ? AND user_id = ? AND chat_id = ? AND status = ?'
  ).bind(approved ? 'processing' : 'denied', approved ? null : JSON.stringify({ denied: true }),
    actionId, userId, chatId, 'pending').run();
  if (claim.meta?.changes !== 1) return unavailable();

  if (!approved) {

    try {
      await saveAgentTurn(env, userId,
        `[系统：用户拒绝了操作 "${pending.description.replace(/<[^>]*>/g, '').slice(0, 100)}" — 继续对话]`,
        '收到，操作已取消。');
    } catch {}

    return respond(env, chatId, '❌ 操作已取消', {
      reply_markup: { inline_keyboard: [[{ text: '🏠 菜单', callback_data: 'start' }]] },
    });
  }

  // 批准 → 执行
  let result;
  try {
    const toolArgs = JSON.parse(pending.tool_args || '{}');
    result = await executeApprovedWrite(env, userId, pending.tool_name, toolArgs);
  } catch (err) {
    result = { ok: false, error: err.message };
  }

  await env.DB.prepare(
    'UPDATE agent_pending SET status = ?, result = ? WHERE action_id = ? AND user_id = ? AND chat_id = ? AND status = ?'
  ).bind(result.ok ? 'approved' : 'denied', JSON.stringify(result), actionId, userId, chatId, 'processing').run();

  if (result.ok) {
    await respond(env, chatId, `✅ <b>操作完成</b>\n\n${pending.description}\n\n<i>继续跟我聊天吧～</i>`, {
      reply_markup: { inline_keyboard: [[{ text: '🏠 菜单', callback_data: 'start' }]] },
    });
    try {
      await saveAgentTurn(env, userId,
        `[系统：用户批准了操作。结果：${JSON.stringify(result)}。可以继续对话]`,
        '收到，操作已完成。');
    } catch {}
  } else {
    await respond(env, chatId, `❌ <b>操作失败</b>\n\n${pending.description}\n\n原因：${esc(result.error || '未知')}`, {
      reply_markup: { inline_keyboard: [[{ text: '🏠 菜单', callback_data: 'start' }]] },
    });
  }
}
