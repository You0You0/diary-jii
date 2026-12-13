// ============================================================
// 日记姬 (Diary Jii) — Agent 工具定义与执行
// ============================================================

import { getUserTags, searchByTag, getEntry, getPersonProfile, searchEntries, getRecentEntries, getStats, getPersonProfiles, searchMemories, listEntries, listEntriesInRange, searchMemoryIndex, getMemoryStats, getLinkedMemories, getMemoryLinks, deletePersonProfile, upsertPersonProfile, setEntryTags, getEntryTags, getOrCreateTag, deleteMemoriesForEntry, saveEntry, listAllEntryDates, getUserPreference, setUserPreference, getEntryMedia, getSelfProfile, backupEntryForDelete, restoreDeletedEntry, listDeletedEntries, getDeletedEntryByDate } from './db.js';
import { extractKeywords, safeJsonParse, nowTime, today, calcStreak, esc } from './utils.js';
import { MEDIA_LABELS } from './constants.js';

// ── 工具定义（OpenAI / DeepSeek function calling 兼容格式）──

export const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_tags',
      description: '查询用户的所有标签及其使用次数。返回标签名称和对应的日记篇数。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_by_tag',
      description: '根据标签名查询该标签下的所有日记。返回日记日期、心情、内容预览（前200字）。',
      parameters: {
        type: 'object',
        properties: {
          tag_name: { type: 'string', description: '要查询的标签名称，例如"工作"、"旅行"、"张三"' },
        },
        required: ['tag_name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_diary_entry',
      description: '根据日期查看指定日期的完整日记内容。日期格式为YYYY-MM-DD，例如2026-07-01。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '日记日期，格式YYYY-MM-DD，例如2026-07-01' },
        },
        required: ['date'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_person_profile',
      description: '根据姓名查询人物档案，返回该人物的关系、特征、关键信息、互动记录和情感基调。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '要查询的人物姓名，例如"小明"、"妈妈"、"张三"' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_diary',
      description: '通过关键词全文搜索日记内容，返回包含该关键词的日记列表（日期、心情、内容摘要）。精确子串匹配，适合搜具体词。',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: '搜索关键词' },
        },
        required: ['keyword'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fuzzy_search',
      description: '模糊搜索日记——将用户的自然语言问题拆分为多个关键词，分别搜索后按相关度排序合并结果。适合搜索概念、语义模糊的查询，例如"驾照考试怎么样了"会被拆成"驾照""考试"等词分别搜索。返回日记日期、心情、内容摘要和相关度评分。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '自然语言搜索问题，例如"关于学车的事情"、"旅行相关的记忆"、"最近工作上的事"' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_recent_entries',
      description: '获取最近几天的日记列表。返回日期、心情和内容摘要。',
      parameters: {
        type: 'object',
        properties: {
          count: { type: 'number', description: '要获取的最近日记数量，默认为5，最大20' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_mood_stats',
      description: '获取指定月份的心情统计数据。返回该月日记总数、情绪分布饼图数据（每种心情的篇数）、连续写作天数。用于分析用户整体情绪趋势。',
      parameters: {
        type: 'object',
        properties: {
          year_month: { type: 'string', description: '月份，格式YYYY-MM，例如2026-07。不填则默认当前月。' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_person_profiles',
      description: '列出用户全部人物档案的概要列表（姓名、关系、提及次数、最近出现时间），按提及次数降序。用于快速浏览或当用户问"我认识哪些人"时使用。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_memories',
      description: '搜索长期记忆（RAG 记忆检索）。从日记中提取的关键事实、人物、事件、话题中进行语义匹配。用于回答"我之前是不是提过..."、"我是不是说过..."之类的问题。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '记忆搜索关键词或问题，例如"旅行"、"驾照"、"关于工作的想法"' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_diary_dates',
      description: '获取用户所有日记的日期列表（仅日期字符串，不含内容）。返回按日期倒序排列的数组。用于随机回顾、计算写作频率、找断更日、统计总天数等。拿到日期后可用 get_diary_entry 查看具体内容。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_timeline',
      description: '追踪某个话题/人物的时间线回忆。搜索长期记忆中与关键词相关的记忆，按时间排序展示该话题在日记中的演变历程。适合回答"我以前是怎么想的""对某人的态度变化"之类的问题。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要追踪的话题或人物关键词' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_stats',
      description: '获取用户的长期记忆统计概览——总记忆数、核心记忆数、记忆分布等。用于回答"我有多少记忆""你的记忆系统怎么样"之类的问题。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  // ── 多媒体附件读工具 ──
  {
    type: 'function',
    function: {
      name: 'get_entry_media',
      description: '查询某天日记的多媒体附件清单（图片/视频/语音/音频/文件/动图/贴纸）。返回每个附件的类型、AI 内容描述和所在段落。用于回答"那天发的图片还在吗""那天的照片有几张"之类的问题。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '日记日期，格式YYYY-MM-DD。不填则查今天。' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'describe_entry_media',
      description: '查看/生成某天日记中图片附件的 AI 描述。优先返回已缓存的描述（ai_desc）；没有缓存时调用视觉模型现场识别（可能耗时数秒）。提供 question 时，无论有无缓存都会重新看图回答该问题（适合追问表格/截图细节，如"里面有哪些人""表格里写了什么"）。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '日记日期，格式YYYY-MM-DD。不填则查今天。' },
          question: { type: 'string', description: '针对图片的具体问题（可选）。有值时强制重新看图回答，不读缓存。' },
        },
        required: [],
      },
    },
  },
  // ── 自我画像读工具 ──
  {
    type: 'function',
    function: {
      name: 'get_self_profile_full',
      description: '获取完整的用户自我画像——性格特征、主导情绪、生活主题、写作风格、成长领域、总体总结。比注入到上下文的画像摘要更完整。用于回答"你觉得我是个什么样的人""你的完整画像是什么"。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  // ── 记忆链接解读工具 ──
  {
    type: 'function',
    function: {
      name: 'memory_link_detail',
      description: '解释某天日记的记忆与哪些记忆建立了链接、为什么被链接（共享关键词/人物/话题）、链接强度和类型。用于回答"为什么你觉得这两件事有关联""这两篇记忆之间是什么关系"。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '日记日期，格式YYYY-MM-DD。不填则查今天。' },
        },
        required: [],
      },
    },
  },
  // ── 回收站 ──
  {
    type: 'function',
    function: {
      name: 'list_deleted_entries',
      description: '列出回收站中被删除的日记（日期、心情、正文预览、删除时间）。删除的日记会先进入回收站，可随时恢复。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  // ── 人物档案写工具 ──
  {
    type: 'function',
    function: {
      name: 'delete_person_profile',
      description: '按精确的档案名称删除一个指定人物档案（例如错误识别的条目）。只删除人物档案，不删除日记或长期记忆；需要用户点击确认。用户没有指明具体档案时先询问，不要按相似名字猜测。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '用户指定的档案主称呼，必须与档案名称完全一致（可为地名或误识别的词组）' },
          reason: { type: 'string', description: '删除原因（会显示给用户）' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_person_profile',
      description: '修改人物档案的字段。⚠️ 需要用户确认。可修改 relationship/traits/key_facts。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '要修改的人物姓名' },
          field: { type: 'string', description: '字段名：relationship/traits/key_facts' },
          value: { type: 'string', description: '新值。traits/key_facts 用逗号分隔多个值' },
        },
        required: ['name', 'field', 'value'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_person_profile',
      description: '手动创建一个人物档案。⚠️ 需要用户确认。当用户说"这是我朋友张三"但AI没自动识别到时使用。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '人物姓名' },
          relationship: { type: 'string', description: '关系描述（如"大学室友""同事"），不确定填"未知"' },
          traits: { type: 'string', description: '性格特征，逗号分隔（如"幽默,细心,急性子"），没信息留空' },
          key_facts: { type: 'string', description: '关键信息，逗号分隔（如"在字节跳动工作,喜欢摄影"），没信息留空' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'merge_person_profiles',
      description: '合并两个人物档案（同一人的不同名字）。⚠️ 需要用户确认。例如"小明"和"明明"是同一人。',
      parameters: {
        type: 'object',
        properties: {
          keep: { type: 'string', description: '保留的名字（主档案）' },
          merge_into: { type: 'string', description: '要合并进去的名字（会被删除）' },
        },
        required: ['keep', 'merge_into'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'rename_person_profile',
      description: '重命名一个人物档案。⚠️ 需要用户确认。旧的 name 变为 alias。',
      parameters: {
        type: 'object',
        properties: {
          old_name: { type: 'string', description: '当前名字' },
          new_name: { type: 'string', description: '新名字' },
        },
        required: ['old_name', 'new_name'],
      },
    },
  },
  // ── 日记编辑工具 ──
  {
    type: 'function',
    function: {
      name: 'delete_diary_entry',
      description: '删除某一天的日记。⚠️ 需要用户确认。删除的日记会进入回收站，可随时恢复（删除前已完整备份正文/标签/媒体/记忆）。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '日记日期 YYYY-MM-DD' },
          reason: { type: 'string', description: '删除原因' },
        },
        required: ['date'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'restore_diary_entry',
      description: '从回收站恢复某一天被删除的日记，连同标签、媒体附件、记忆一起恢复。⚠️ 需要用户确认。用于误删找回。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '要恢复的日记日期 YYYY-MM-DD' },
        },
        required: ['date'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_diary_entry',
      description: '修改某天日记的正文或心情。⚠️ 需要用户确认。仅限替换整个正文（分段追加请用 append_diary_entry）。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '日记日期 YYYY-MM-DD' },
          content: { type: 'string', description: '新的完整日记正文' },
          mood: { type: 'string', description: '新的心情标签（可选），如"开心""难过"' },
        },
        required: ['date', 'content'],
      },
    },
  },
  // ── 标签管理工具 ──
  {
    type: 'function',
    function: {
      name: 'add_entry_tags',
      description: '给某天日记添加标签。⚠️ 需要用户确认。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '日记日期 YYYY-MM-DD' },
          tags: { type: 'string', description: '要添加的标签名，逗号分隔（如"工作,灵感,重要"）' },
        },
        required: ['date', 'tags'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'remove_entry_tags',
      description: '移除某天日记的某些标签。⚠️ 需要用户确认。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '日记日期 YYYY-MM-DD' },
          tags: { type: 'string', description: '要移除的标签名，逗号分隔' },
        },
        required: ['date', 'tags'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'rename_tag',
      description: '重命名一个标签（所有使用该标签的日记都会更新）。⚠️ 需要用户确认。',
      parameters: {
        type: 'object',
        properties: {
          old_name: { type: 'string', description: '当前标签名' },
          new_name: { type: 'string', description: '新标签名' },
        },
        required: ['old_name', 'new_name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_tag',
      description: '删除一个标签（所有日记的该标签被移除）。⚠️ 需要用户确认。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '要删除的标签名' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'merge_tags',
      description: '合并两个相似标签（如"工作"和"工作任务"）。⚠️ 需要用户确认。',
      parameters: {
        type: 'object',
        properties: {
          keep: { type: 'string', description: '保留的标签名' },
          merge_into: { type: 'string', description: '要合并掉的标签名（会被删除）' },
        },
        required: ['keep', 'merge_into'],
      },
    },
  },
  // ── 记忆管理工具 ──
  {
    type: 'function',
    function: {
      name: 'delete_memory',
      description: '删除一条长期记忆（按日记日期删除该天的记忆索引）。⚠️ 需要用户确认。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '记忆对应的日记日期 YYYY-MM-DD' },
          reason: { type: 'string', description: '删除原因' },
        },
        required: ['date'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'adjust_memory_importance',
      description: '手动调整某天日记记忆的重要性分数。⚠️ 需要用户确认。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '日记日期 YYYY-MM-DD' },
          importance: { type: 'number', description: '新重要性值 (0-1)，0.7以上为核心记忆' },
        },
        required: ['date', 'importance'],
      },
    },
  },
  // ── 数据操作杂项 ──
  {
    type: 'function',
    function: {
      name: 'export_diary_range',
      description: '导出指定日期范围的日记文本。不修改数据，仅生成导出内容。',
      parameters: {
        type: 'object',
        properties: {
          start_date: { type: 'string', description: '起始日期 YYYY-MM-DD' },
          end_date: { type: 'string', description: '结束日期 YYYY-MM-DD' },
        },
        required: ['start_date', 'end_date'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'rerun_insight_analysis',
      description: '重新分析指定范围的日记心理洞察。⚠️ 需要用户确认（可能消耗较多token）。',
      parameters: {
        type: 'object',
        properties: {
          start_date: { type: 'string', description: '起始日期 YYYY-MM-DD' },
          end_date: { type: 'string', description: '结束日期 YYYY-MM-DD' },
        },
        required: ['start_date', 'end_date'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'refresh_self_profile',
      description: '手动刷新用户自我画像（从日记中重新提取性格/情绪/主题）。⚠️ 需要用户确认。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  // ── 新增工具 (2026-07-23) ──
  {
    type: 'function',
    function: {
      name: 'on_this_day',
      description: '查看"那年今日"——查询历史上同月同日的日记，或随机推荐一篇老日记。用于回答"去年的今天我在干嘛""给我看一篇老日记"之类的问题。如果没提供日期参数，自动查找往年的今天。如果往年今天也没有日记，就随机挑一篇老日记。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '查询日期（可选）。YYYY-MM-DD查指定日期，MM-DD查所有年份的该月日。不填则用今天日期查往年。' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'start_conversational_diary',
      description: '邀请用户进入对话式日记模式。检查用户今天的日记状态，返回引导性的提示文本，告诉Agent如何邀请用户。用户如果说"好"需指导ta点击菜单中的"💬 对话写日记"。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'compare_periods',
      description: '对比两个时间段的日记数据——总数、心情分布、平均字数。用于回答"对比一下这周和上周""这个月和上个月有什么不同"。',
      parameters: {
        type: 'object',
        properties: {
          period1: { type: 'string', description: '第一个时间段。YYYY-MM（月份）、YYYY-MM-DD（该日期所在整周）或 YYYY-MM-DD/YYYY-MM-DD（自定义范围）。' },
          period2: { type: 'string', description: '第二个时间段，格式与 period1 相同。' },
        },
        required: ['period1', 'period2'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_writing_habits',
      description: '分析用户的日记写作习惯统计：总篇数、写作频率（天/周/月）、平均字数、最长/最短篇、最常见心情、最佳连续天数、写作时段偏好。用于回答"我写日记有什么习惯""我多久写一次日记"。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'character_relationship_graph',
      description: '分析人物之间的关系网络。基于人物档案和逐篇心理分析数据生成关系描述。用于回答"我和小明、小红三个人什么关系""帮我分析一下我的社交圈"。',
      parameters: {
        type: 'object',
        properties: {
          names: { type: 'string', description: '要分析的人物姓名，逗号分隔。不填则包含所有已知人物。如"小明,小红"' },
        },
        required: [],
      },
    },
  },
  // ── 新增写工具 ──
  {
    type: 'function',
    function: {
      name: 'append_diary_entry',
      description: '追加内容到今天的日记（如果没有日记则自动创建）。⚠️ 需要用户确认。',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: '要追加的日记正文内容' },
          mood: { type: 'string', description: '心情标签（可选），如"开心""难过"' },
        },
        required: ['content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'generate_novel_or_poem',
      description: '根据日记自动生成小说、诗集或改编故事。⚠️ 需要用户确认（消耗较多 token）。type: autobio(自传)/poetry(诗集)/fiction(改编小说)。style 视类型而定。range: a(全部)/y(最近一年)/s(半年)/q(三月)，默认 a。',
      parameters: {
        type: 'object',
        properties: {
          type: { type: 'string', description: '生成类型：autobio、poetry 或 fiction' },
          style: { type: 'string', description: '风格键值。自传=p/l/h，诗集=m/g/h/f，小说=r/x/f' },
          range: { type: 'string', description: '日记范围：a/y/s/q，默认 a' },
        },
        required: ['type', 'style'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'switch_persona',
      description: '切换日记姬的性格/说话风格。⚠️ 需要用户确认。可选：gentle（温柔体贴）、sassy（毒舌傲娇）、silly（沙雕搞怪）、wise（哲思深沉）、random（随机）。',
      parameters: {
        type: 'object',
        properties: {
          persona: { type: 'string', description: '角色键值：gentle/sassy/silly/wise/random' },
        },
        required: ['persona'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'generate_annual_report',
      description: '生成指定年份的年度日记报告。⚠️ 需要用户确认（操作密集）。包含：全年概览、情绪趋势、高频标签、最常提及人物、写作统计、重要节点。',
      parameters: {
        type: 'object',
        properties: {
          year: { type: 'number', description: '要生成报告的年份，如 2026。默认当前年份。' },
        },
        required: [],
      },
    },
  },
];

// ── 工具执行调度 ──

/**
 * 执行指定的工具调用，返回格式化的结果字符串。
 * @param {object} env - Cloudflare Worker env
 * @param {number} userId - Telegram 用户 ID
 * @param {string} toolName - 工具名称
 * @param {object} args - 工具参数
 * @returns {Promise<string>} JSON 字符串格式的结果
 */
export async function executeTool(env, userId, toolName, args) {
  try {
    switch (toolName) {
      case 'list_tags':
        return await toolListTags(env, userId);
      case 'search_by_tag':
        return await toolSearchByTag(env, userId, args);
      case 'get_diary_entry':
        return await toolGetDiaryEntry(env, userId, args);
      case 'get_person_profile':
        return await toolGetPersonProfile(env, userId, args);
      case 'search_diary':
        return await toolSearchDiary(env, userId, args);
      case 'fuzzy_search':
        return await toolFuzzySearch(env, userId, args);
      case 'get_recent_entries':
        return await toolGetRecentEntries(env, userId, args);
      case 'get_mood_stats':
        return await toolGetMoodStats(env, userId, args);
      case 'list_person_profiles':
        return await toolListPersonProfiles(env, userId);
      case 'search_memories':
        return await toolSearchMemories(env, userId, args);
      case 'list_diary_dates':
        return await toolListDiaryDates(env, userId);
      case 'memory_timeline':
        return await toolMemoryTimeline(env, userId, args);
      case 'memory_stats':
        return await toolMemoryStats(env, userId);
      case 'get_entry_media':
        return await toolGetEntryMedia(env, userId, args);
      case 'describe_entry_media':
        return await toolDescribeEntryMedia(env, userId, args);
      case 'get_self_profile_full':
        return await toolGetSelfProfileFull(env, userId);
      case 'memory_link_detail':
        return await toolMemoryLinkDetail(env, userId, args);
      case 'list_deleted_entries':
        return await toolListDeletedEntries(env, userId);
      // ── 新增读工具 ──
      case 'on_this_day':
        return await toolOnThisDay(env, userId, args);
      case 'start_conversational_diary':
        return await toolStartConversationalDiary(env, userId);
      case 'compare_periods':
        return await toolComparePeriods(env, userId, args);
      case 'get_writing_habits':
        return await toolGetWritingHabits(env, userId);
      case 'character_relationship_graph':
        return await toolCharacterRelationshipGraph(env, userId, args);
      case 'generate_novel_or_poem':
        return await toolGenerateNovelOrPoem(env, userId, args);
      // ── 写工具：返回 NEED_CONFIRM 标记 ──
      case 'delete_person_profile':
      case 'update_person_profile':
      case 'create_person_profile':
      case 'merge_person_profiles':
      case 'rename_person_profile':
      case 'delete_diary_entry':
      case 'edit_diary_entry':
      case 'restore_diary_entry':
      case 'add_entry_tags':
      case 'remove_entry_tags':
      case 'rename_tag':
      case 'delete_tag':
      case 'merge_tags':
      case 'delete_memory':
      case 'adjust_memory_importance':
      case 'rerun_insight_analysis':
      case 'refresh_self_profile':
      case 'append_diary_entry':
      case 'switch_persona':
      case 'generate_annual_report':
        return JSON.stringify({
          needs_confirmation: true,
          tool: toolName,
          args,
          description: _buildActionDescription(toolName, args),
        });
      // ── 读工具但涉及数据导出（不需要确认）──
      case 'export_diary_range':
        return await toolExportDiaryRange(env, userId, args);
      default:
        return JSON.stringify({ error: `未知工具: ${toolName}` });
    }
  } catch (err) {
    console.error(`[executeTool] ${toolName} error:`, err.message);
    return JSON.stringify({ error: `工具执行出错: ${err.message}` });
  }
}

// ── 各工具实现 ──

async function toolListTags(env, userId) {
  const tags = await getUserTags(env, userId);
  if (!tags?.length) return JSON.stringify({ result: '你还没有任何标签。写几篇日记后，AI 会自动帮你打标签～' });
  const list = tags.slice(0, 30).map(t => ({ name: t.name, count: t.usage_count || t.count || 0 }));
  return JSON.stringify({ tags: list, total: tags.length });
}

async function toolSearchByTag(env, userId, args) {
  const tagName = (args?.tag_name || '').trim();
  if (!tagName) return JSON.stringify({ error: '请提供标签名称' });
  const entries = await searchByTag(env, userId, tagName);
  if (!entries?.length) return JSON.stringify({ result: `没有找到标签为"${tagName}"的日记` });
  const list = entries.slice(0, 15).map(e => ({
    date: e.date,
    mood: e.mood || '',
    preview: (e.content || '').replace(/\n+/g, ' ').slice(0, 200),
  }));
  return JSON.stringify({ tag: tagName, count: entries.length, entries: list });
}

async function toolGetDiaryEntry(env, userId, args) {
  const date = (args?.date || '').trim();
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return JSON.stringify({ error: '日期格式错误，请使用 YYYY-MM-DD 格式，例如 2026-07-01' });
  }
  const entry = await getEntry(env, userId, date);
  if (!entry) return JSON.stringify({ result: `${date} 没有日记记录` });

  // 附赠媒体摘要：让 Agent 读日记时自然感知附件
  let mediaSummary = [];
  try {
    const media = await getEntryMedia(env, entry.id, 0, 100);
    const byType = {};
    for (const m of media) {
      const label = MEDIA_LABELS[m.media_type];
      const key = label ? `${label.emoji}${label.label}` : m.media_type;
      byType[key] = (byType[key] || 0) + 1;
    }
    mediaSummary = Object.entries(byType).map(([k, c]) => ({ type: k, count: c }));
  } catch {}

  return JSON.stringify({
    date: entry.date,
    mood: entry.mood || '',
    content: (entry.content || '').slice(0, 2000),
    truncated: (entry.content || '').length > 2000,
    media: mediaSummary,
  });
}

async function toolGetPersonProfile(env, userId, args) {
  const name = (args?.name || '').trim();
  if (!name) return JSON.stringify({ error: '请提供人物姓名' });
  const profile = await getPersonProfile(env, userId, name);
  if (!profile) return JSON.stringify({ result: `未找到"${name}"的人物档案` });
  let aliases = [];
  let traits = [];
  let keyFacts = [];
  let interactions = [];
  try { aliases = JSON.parse(profile.aliases || '[]'); } catch {}
  try { traits = JSON.parse(profile.traits || '[]'); } catch {}
  try { keyFacts = JSON.parse(profile.key_facts || '[]'); } catch {}
  try { interactions = JSON.parse(profile.interactions || '[]'); } catch {}
  return JSON.stringify({
    name: profile.name,
    aliases,
    relationship: profile.relationship || '',
    traits,
    key_facts: keyFacts.slice(0, 10),
    interactions: (interactions || []).slice(0, 8).map(i => ({
      date: i.date, summary: i.summary, mood: i.mood,
    })),
    sentiment: profile.sentiment || 'neutral',
    mention_count: profile.mention_count || 0,
    first_seen: profile.first_seen,
    last_seen: profile.last_seen,
    notes: (profile.notes || '').slice(0, 500),
  });
}

async function toolSearchDiary(env, userId, args) {
  const keyword = (args?.keyword || '').trim();
  if (!keyword) return JSON.stringify({ error: '请提供搜索关键词' });
  const entries = await searchEntries(env, userId, keyword);
  if (!entries?.length) return JSON.stringify({ result: `没有找到包含"${keyword}"的日记` });
  const list = entries.slice(0, 15).map(e => ({
    date: e.date,
    mood: e.mood || '',
    preview: (e.content || '').replace(/\n+/g, ' ').slice(0, 200),
  }));
  return JSON.stringify({ keyword, count: entries.length, entries: list });
}

async function toolFuzzySearch(env, userId, args) {
  const query = (args?.query || '').trim();
  if (!query || query.length < 2) return JSON.stringify({ error: '搜索内容太短，至少需要2个字符' });

  const keywords = extractKeywords(query);
  const rawTerms = query.split(/[\s，,。！？、；：""''（）\s]+/).filter(t => t.length >= 2);
  const allTerms = [...new Set([...keywords, ...rawTerms])].slice(0, 8);

  if (!allTerms.length) {
    return await toolSearchDiary(env, userId, { keyword: query });
  }

  const seen = new Map();
  for (const term of allTerms) {
    try {
      const entries = await searchEntries(env, userId, term);
      for (const e of entries) {
        const existing = seen.get(e.date);
        if (existing) {
          existing.score += 1;
          if ((e.content || '').slice(0, 100).includes(term)) existing.score += 0.5;
        } else {
          seen.set(e.date, {
            date: e.date,
            mood: e.mood || '',
            preview: (e.content || '').replace(/\n+/g, ' ').slice(0, 200),
            score: 1 + ((e.content || '').slice(0, 100).includes(term) ? 0.5 : 0),
          });
        }
      }
    } catch {}
  }

  const results = [...seen.values()].sort((a, b) => b.score - a.score).slice(0, 15);
  if (!results.length) return JSON.stringify({ result: `没有找到与"${query}"相关的日记` });

  return JSON.stringify({
    query,
    keywords: allTerms,
    count: results.length,
    entries: results.map(r => ({
      date: r.date,
      mood: r.mood,
      score: Math.round(r.score * 100) / 100,
      preview: r.preview,
    })),
  });
}

async function toolGetRecentEntries(env, userId, args) {
  const count = Math.min(Math.max(parseInt(args?.count) || 5, 1), 20);
  const entries = await getRecentEntries(env, userId, count);
  if (!entries?.length) return JSON.stringify({ result: '最近没有日记记录' });
  const list = entries.map(e => ({
    date: e.date,
    mood: e.mood || '',
    preview: (e.content || '').replace(/\n+/g, ' ').slice(0, 200),
  }));
  return JSON.stringify({ count: entries.length, entries: list });
}

async function toolGetMoodStats(env, userId, args) {
  const yearMonth = (args?.year_month || '').trim();
  if (yearMonth && !/^\d{4}-\d{2}$/.test(yearMonth)) {
    return JSON.stringify({ error: '月份格式错误，请使用 YYYY-MM 格式，例如 2026-07' });
  }
  const stats = await getStats(env, userId, yearMonth);
  if (!stats) return JSON.stringify({ result: '没有找到该月的日记数据' });
  return JSON.stringify({
    year_month: yearMonth || '当前月',
    total: stats.total || 0,
    mood_distribution: (stats.moods || []).map(m => ({ mood: m.mood, count: m.count })),
    streak: stats.streak || 0,
  });
}

async function toolListPersonProfiles(env, userId) {
  const profiles = await getPersonProfiles(env, userId);
  if (!profiles?.length) return JSON.stringify({ result: '还没有人物档案。写几篇涉及具体人物的日记后，AI 会自动建立档案～' });
  // 以前只返回按 last_seen 排序的前 20 条，其余人物 Agent 看不到。
  // 现在全量返回（字段精简），按提及次数排序，高频人物在前
  const LIMIT = 200;
  const sorted = [...profiles].sort((a, b) =>
    (b.mention_count || 0) - (a.mention_count || 0) || String(b.last_seen || '').localeCompare(String(a.last_seen || ''))
  );
  const list = sorted.slice(0, LIMIT).map(p => ({
    name: p.name,
    relationship: p.relationship || '',
    sentiment: p.sentiment || 'neutral',
    mention_count: p.mention_count || 0,
    last_seen: p.last_seen,
  }));
  return JSON.stringify({
    profiles: list,
    total: profiles.length,
    returned: list.length,
    hint: profiles.length > LIMIT ? `只列出提及最多的 ${LIMIT} 人，其余可用 get_person_profile 按名字查` : undefined,
  });
}

async function toolSearchMemories(env, userId, args) {
  const query = (args?.query || '').trim();
  if (!query) return JSON.stringify({ error: '请提供搜索关键词' });
  const memories = await searchMemories(env, userId, query, 8);
  if (!memories?.length) return JSON.stringify({ result: `没有找到与"${query}"相关的记忆` });

  const items = [];
  for (const m of memories) {
    let facts = [], events = [], topics = [];
    try { facts = JSON.parse(m.facts || '[]'); } catch {}
    try { events = JSON.parse(m.events || '[]'); } catch {}
    try { topics = JSON.parse(m.topics || '[]'); } catch {}
    items.push({
      date: m.date,
      facts: facts.slice(0, 3),
      events: events.slice(0, 2),
      topics: topics.slice(0, 3),
      relevance: Math.round((m.score || 0) * 100) / 100,
    });
  }
  return JSON.stringify({ query, total: memories.length, memories: items.slice(0, 5) });
}

async function toolListDiaryDates(env, userId) {
  const result = await env.DB.prepare(
    'SELECT date FROM entries WHERE user_id = ? ORDER BY date DESC'
  ).bind(userId).all();
  if (!result?.results?.length) return JSON.stringify({ dates: [], total: 0, info: '还没有写过日记' });
  const dates = result.results.map(r => r.date);
  return JSON.stringify({
    dates,
    total: dates.length,
    first: dates[dates.length - 1],
    latest: dates[0],
  });
}

async function toolMemoryTimeline(env, userId, args) {
  const query = (args?.query || '').trim();
  if (!query) return JSON.stringify({ error: '请提供要追踪的话题关键词' });

  const memories = await searchMemoryIndex(env, userId, query, 30);
  if (!memories?.length) return JSON.stringify({
    query,
    result: `没有找到与"${query}"相关的长期记忆`,
    timeline: [],
  });

  const allIds = new Set(memories.map(m => m.entry_id));
  for (const m of memories.slice(0, 5)) {
    try {
      const links = await getMemoryLinks(env, m.entry_id);
      for (const l of links) {
        allIds.add(l.source_entry_id);
        allIds.add(l.target_entry_id);
      }
    } catch {}
  }

  const timeline = memories
    .map(m => {
      let facts = [], events = [], topics = [];
      try { facts = JSON.parse(m.facts || '[]'); } catch {}
      try { events = JSON.parse(m.events || '[]'); } catch {}
      try { topics = JSON.parse(m.topics || '[]'); } catch {}
      return {
        date: m.date,
        facts: facts.slice(0, 3),
        events: events.slice(0, 2),
        topics,
        importance: m.importance || 0.3,
        retention: Math.round((m.retention || 1) * 100) / 100,
      };
    })
    .sort((a, b) => a.date.localeCompare(b.date));

  return JSON.stringify({
    query,
    total: timeline.length,
    first_mention: timeline[0]?.date,
    last_mention: timeline[timeline.length - 1]?.date,
    timeline,
    hint: '时间线按日期升序排列。importance 越高越重要，retention 越低越模糊。可结合 get_diary_entry 查看具体日记。',
  });
}

async function toolMemoryStats(env, userId) {
  const stats = await getMemoryStats(env, userId);
  if (!stats) return JSON.stringify({ error: '暂无记忆数据' });

  // 两层分开统计：entry_memories（AI 提取结果，search_memories 用）与 memory_index（记忆引擎，memory_timeline/链接用）
  const [indexSpan, extracted, links] = await Promise.all([
    env.DB.prepare('SELECT MIN(date) as first, MAX(date) as last FROM memory_index WHERE user_id = ?').bind(userId).first(),
    env.DB.prepare('SELECT COUNT(*) as c, MIN(date) as first, MAX(date) as last FROM entry_memories WHERE user_id = ?').bind(userId).first(),
    env.DB.prepare('SELECT COUNT(*) as c FROM memory_links WHERE user_id = ?').bind(userId).first().catch(() => null),
  ]);
  const pct = (n) => (stats.totalEntries > 0 ? Math.round((n / stats.totalEntries) * 100) : 0);

  return JSON.stringify({
    total_entries: stats.totalEntries,
    extracted_memories: extracted?.c || 0,
    extracted_coverage: pct(extracted?.c || 0),
    indexed_memories: stats.totalMemories,
    indexed_coverage: pct(stats.totalMemories),
    core_memories: stats.coreMemories,
    memory_links: links?.c || 0,
    first_memory: extracted?.first || indexSpan?.first || null,
    last_memory: extracted?.last || indexSpan?.last || null,
    first_indexed: indexSpan?.first || null,
    info: '核心记忆(🔴) = importance ≥ 0.7。extracted = 已被 AI 提取事实的日记；indexed = 已进入记忆引擎（重要性评分 + 链接）的日记。两者少于日记数说明有日记尚未处理（没有重要性阈值，所有日记都应被处理），后台会每天分批回填。',
  });
}

// ═══════════════════════════════════════════════════
// 新增读工具实现（媒体/自我画像/记忆链接解读/回收站）
// ═══════════════════════════════════════════════════

async function toolGetEntryMedia(env, userId, args) {
  const date = (args?.date || '').trim() || today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return JSON.stringify({ error: '日期格式错误，请使用 YYYY-MM-DD 格式，例如 2026-07-01' });
  }
  const entry = await getEntry(env, userId, date);
  if (!entry) return JSON.stringify({ result: `${date} 没有日记记录` });

  const media = await getEntryMedia(env, entry.id, 0, 200);
  if (media.length === 0) {
    return JSON.stringify({ date, result: `${date} 的日记没有多媒体附件` });
  }

  const items = media.map(m => {
    const label = MEDIA_LABELS[m.media_type];
    return {
      media_type: m.media_type,
      label: label ? `${label.emoji} ${label.label}` : m.media_type,
      caption: m.caption || '',
      ai_desc: m.ai_desc || '',
      write_seq: m.write_seq ?? 0,
      uploaded_at: m.created_at || null,
    };
  });

  return JSON.stringify({
    date,
    total: media.length,
    by_segment: (() => {
      const map = {};
      for (const m of items) {
        const s = m.write_seq;
        if (!map[s]) map[s] = [];
        map[s].push(`${m.label}${m.ai_desc ? `(${m.ai_desc.slice(0, 30)})` : m.caption ? `(${m.caption.slice(0, 30)})` : ''}`);
      }
      return map;
    })(),
    items: items.slice(0, 30),
    hint: '附件用 Telegram file_id 存储（同 bot 永久有效）。用户可点击日记中的"点击查看"链接或 /media 命令查看附件。ai_desc 是视觉模型对图片内容的描述。',
  });
}

async function toolDescribeEntryMedia(env, userId, args) {
  const date = (args?.date || '').trim() || today();
  const question = (args?.question || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return JSON.stringify({ error: '日期格式错误，请使用 YYYY-MM-DD 格式，例如 2026-07-01' });
  }
  const entry = await getEntry(env, userId, date);
  if (!entry) return JSON.stringify({ result: `${date} 没有日记记录` });

  const media = await getEntryMedia(env, entry.id, 0, 50);
  // document 也可能是图片（电脑端"以文件发送"），交给 describeTelegramImage 的魔数嗅探兜底
  const images = media.filter(m => ['photo', 'video', 'animation', 'video_note', 'sticker', 'document'].includes(m.media_type));
  if (images.length === 0) {
    return JSON.stringify({ date, result: `${date} 没有图片类附件可以描述` });
  }

  // ── 带问题追问：强制重新看图（最多 2 张，不读缓存）──
  if (question) {
    const { askImageQuestion } = await import('./vision.js');
    const results = [];
    let asked = 0;
    for (const m of images.slice(0, 5)) {
      if (asked >= 2) {
        results.push({ media_id: m.id, skipped: true, note: '单次最多追问 2 张图' });
        continue;
      }
      const label = MEDIA_LABELS[m.media_type];
      const name = label ? `${label.emoji}${label.label}` : m.media_type;
      const visionId = m.thumb_file_id
        || (['photo', 'sticker', 'document'].includes(m.media_type) ? m.file_id : null);
      if (!visionId) {
        results.push({ media_id: m.id, type: name, answer: null, note: '该附件没有可用于识别的图片（视频类无封面）' });
        continue;
      }
      if (m.ai_desc) asked++; // 有缓存的图优先追问（说明用户指的就是它）
      const qres = await askImageQuestion(env, visionId, question);
      results.push({
        media_id: m.id, type: name, question,
        answer: qres?.answer || null,
        note: qres ? '' : '重新看图失败（文件过大、格式不支持或 API 问题）',
        has_cache: !!m.ai_desc,
      });
      asked++;
    }
    return JSON.stringify({ date, mode: 'question', question, total_images: images.length, results });
  }

  // ── 无问题：优先缓存，最多现场识别 2 张 ──
  const results = [];
  let liveDescribed = 0;
  for (const m of images.slice(0, 10)) {
    const label = MEDIA_LABELS[m.media_type];
    const name = label ? `${label.emoji}${label.label}` : m.media_type;
    if (m.ai_desc) {
      results.push({ media_id: m.id, type: name, description: m.ai_desc, source: 'cached' });
      continue;
    }
    if (liveDescribed < 2) {
      const { describeTelegramImage } = await import('./vision.js');
      // 视频类附件用封面缩略图识别（视觉模型只吃图片）；photo/sticker/document 直接用本体，魔数嗅探兜底
      const visionId = m.thumb_file_id
        || (['photo', 'sticker', 'document'].includes(m.media_type) ? m.file_id : null);
      if (!visionId) {
        results.push({ media_id: m.id, type: name, description: null, source: 'unanalysed', note: '该附件没有可用于识别的图片（视频类无封面）' });
        liveDescribed++;
        continue;
      }
      const vres = await describeTelegramImage(env, visionId);
      if (vres?.desc) {
        // 顺手缓存，下次直接命中
        const { updateEntryMediaDesc } = await import('./db.js');
        await updateEntryMediaDesc(env, m.id, vres.desc).catch(() => {});
        results.push({ media_id: m.id, type: name, description: vres.desc, source: 'live' });
        liveDescribed++;
        continue;
      }
      // 失败时带上诊断原因，让 Agent 能告诉用户该怎么处理
      results.push({
        media_id: m.id, type: name, description: null,
        source: 'live_failed',
        reason: vres?.reason || 'unknown',
        format: vres?.format || null,
        hint: vres?.hint || '现场识别失败，可直接告诉用户用 /media 自己查看。',
      });
      liveDescribed++;
      continue;
    }
    results.push({ media_id: m.id, type: name, description: null, source: 'unanalysed', note: '未生成描述（单次最多识别2张，可再次调用或直接告诉用户用 /media 查看）' });
  }

  return JSON.stringify({
    date,
    total_images: images.length,
    described: results.filter(r => r.description).length,
    results,
    cached_count: results.filter(r => r.source === 'cached').length,
  });
}

async function toolGetSelfProfileFull(env, userId) {
  let profile = await getSelfProfile(env, userId);
  if (!profile) {
    // 首次读取时现场生成（画像是派生缓存，不改动用户数据）
    const { aiExtractSelfProfile } = await import('./memory.js');
    if (await aiExtractSelfProfile(env, userId)) profile = await getSelfProfile(env, userId);
  }
  if (!profile) {
    return JSON.stringify({ result: '自我画像生成失败或日记数据不足。可以稍后让我"刷新画像"再试。' });
  }
  return JSON.stringify({
    traits: safeJsonParse(profile.traits) || [],
    dominant_emotions: safeJsonParse(profile.dominant_emotions) || [],
    life_themes: safeJsonParse(profile.life_themes) || [],
    writing_style: profile.writing_style || '',
    growth_areas: safeJsonParse(profile.growth_areas) || [],
    summary: profile.summary || '',
    based_on: { total_entries: profile.total_entries || 0, total_memories: profile.total_memories || 0 },
    updated_at: profile.updated_at || null,
  });
}

async function toolMemoryLinkDetail(env, userId, args) {
  const date = (args?.date || '').trim() || today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return JSON.stringify({ error: '日期格式错误，请使用 YYYY-MM-DD 格式' });
  }
  const entry = await getEntry(env, userId, date);
  if (!entry) return JSON.stringify({ result: `${date} 没有日记记录` });

  const links = await getMemoryLinks(env, entry.id);
  if (links.length === 0) {
    return JSON.stringify({ date, result: `${date} 的日记没有与其他记忆建立链接` });
  }

  // 为每条链接补充对端日记的日期/摘要 + 共享关键词
  const detail = [];
  for (const l of links) {
    const otherId = l.source_entry_id === entry.id ? l.target_entry_id : l.source_entry_id;
    const otherEntry = await env.DB.prepare('SELECT id, date FROM entries WHERE id = ?').bind(otherId).first().catch(() => null);
    const thisMi = await env.DB.prepare('SELECT * FROM memory_index WHERE entry_id = ?').bind(entry.id).first().catch(() => null);
    const otherMi = await env.DB.prepare('SELECT * FROM memory_index WHERE entry_id = ?').bind(otherId).first().catch(() => null);

    // 共享关键词（topics 交集）
    let shared = [];
    try {
      const a = new Set(safeJsonParse(thisMi?.topics) || []);
      const b = new Set(safeJsonParse(otherMi?.topics) || []);
      shared = [...a].filter(t => b.has(t)).slice(0, 8);
    } catch {}

    detail.push({
      linked_date: otherEntry?.date || `entry_${otherId}`,
      link_type: l.link_type || 'weak',
      weight: l.weight ?? 0.5,
      shared_topics: shared,
      direction: l.source_entry_id === entry.id ? 'out' : 'in',
    });
  }

  return JSON.stringify({
    date,
    total_links: links.length,
    links_detail: detail,
    hint: '链接由关键词/人物/话题重叠度计算建立（A-Mem 风格）。weight 越高关联越强，strong 表示高度相关。',
  });
}

async function toolListDeletedEntries(env, userId) {  const rows = await listDeletedEntries(env, userId, 20);
  if (rows.length === 0) {
    return JSON.stringify({ result: '回收站是空的 🎉 你没有被删除的日记' });
  }
  return JSON.stringify({
    total: rows.length,
    entries: rows.map(r => ({
      date: r.date,
      mood: r.mood || '',
      preview: (r.content || '').replace(/[\[\]]/g, ' ').replace(/\n+/g, ' ').slice(0, 80),
      deleted_at: r.deleted_at || null,
    })),
    hint: '可以用 restore_diary_entry 恢复其中任意一篇（连同标签/媒体/记忆一起恢复）。',
  });
}

// ═══════════════════════════════════════════════════
// 写工具：真正的执行实现（审批通过后调用）
// ═══════════════════════════════════════════════════

export async function preparePersonProfileDeletion(env, userId, args) {
  const name = typeof args?.name === 'string' ? args.name.trim() : '';
  if (!name) return { ok: false, error: '请指定要删除的档案名称' };
  const profile = await getPersonProfile(env, userId, name);
  if (!profile) return { ok: false, error: `未找到名称完全匹配的档案「${name}」，请核对档案名称，不要猜测其他档案。` };
  const reason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 300) : '';
  return { ok: true, args: { name: profile.name, profile_id: profile.id, reason } };
}

export function describePersonProfileDeletion({ name, reason }) {
  const reasonLine = reason ? `\n原因：${esc(reason)}` : '';
  return `🗑️ <b>删除人物档案</b>\n档案：<b>${esc(name)}</b>${reasonLine}\n\n<i>只删除此档案，日记和长期记忆不受影响。档案不进入日记回收站。</i>`;
}

export async function executeApprovedWrite(env, userId, toolName, args) {
  switch (toolName) {
    // ── 人物档案 ──
    case 'delete_person_profile': {
      const name = typeof args?.name === 'string' ? args.name.trim() : '';
      const profileId = args?.profile_id;
      if (!name || !Number.isSafeInteger(profileId) || profileId < 1) {
        return { ok: false, error: '确认卡缺少档案标识，请重新发起删除请求。' };
      }
      const deleted = await deletePersonProfile(env, userId, name, { profileId });
      if (!deleted) return { ok: false, error: '档案已不存在或名称已变，请重新核对。' };
      return { ok: true, action: 'deleted', name };
    }
    case 'update_person_profile': {
      const { name, field, value } = args;
      if (!name || !field || !value) return { ok: false, error: '缺少参数' };
      const profile = await getPersonProfile(env, userId, name.trim());
      if (!profile) return { ok: false, error: `未找到人物档案"${name}"` };
      const allowed = ['relationship', 'traits', 'key_facts'];
      if (!allowed.includes(field)) return { ok: false, error: `不可修改的字段: ${field}` };
      if (field === 'relationship') {
        const v = value.trim();
        await env.DB.prepare(
          'UPDATE person_profiles SET relationship = ?, updated_at = ? WHERE id = ? AND user_id = ?'
        ).bind(v, new Date().toISOString(), profile.id, userId).run();
        return { ok: true, action: 'updated', field, old: profile.relationship, new: v };
      }
      const colName = field === 'traits' ? 'traits' : 'key_facts';
      const oldArr = safeJsonParse(profile[colName]) || [];
      const newVals = value.split(/[,，]/).map(s => s.trim()).filter(Boolean);
      const merged = [...new Set([...oldArr, ...newVals])].slice(0, field === 'traits' ? 8 : 10);
      await env.DB.prepare(
        `UPDATE person_profiles SET ${colName} = ?, updated_at = ? WHERE id = ? AND user_id = ?`
      ).bind(JSON.stringify(merged), new Date().toISOString(), profile.id, userId).run();
      return { ok: true, action: 'updated', field, old: oldArr, new: merged };
    }
    case 'create_person_profile': {
      const { name, relationship, traits, key_facts } = args;
      if (!name || !name.trim()) return { ok: false, error: '缺少人物姓名' };
      const existing = await getPersonProfile(env, userId, name.trim());
      if (existing) return { ok: false, error: `人物档案"${name}"已存在` };
      const personData = {
        name: name.trim(),
        relationship: relationship || '',
        traits: traits ? traits.split(/[,，]/).map(s => s.trim()).filter(Boolean) : [],
        key_facts: key_facts ? key_facts.split(/[,，]/).map(s => s.trim()).filter(Boolean) : [],
      };
      const result = await upsertPersonProfile(env, userId, today(), personData);
      return { ok: true, ...result, name: name.trim() };
    }
    case 'merge_person_profiles': {
      const keep = (args.keep || '').trim();
      const mergeInto = (args.merge_into || '').trim();
      if (!keep || !mergeInto) return { ok: false, error: '缺少参数 keep 或 merge_into' };
      if (keep === mergeInto) return { ok: false, error: '两个名字相同，无需合并' };
      const fromProfile = await getPersonProfile(env, userId, mergeInto);
      if (!fromProfile) return { ok: false, error: `未找到"${mergeInto}"` };
      const toProfile = await getPersonProfile(env, userId, keep);
      if (!toProfile) return { ok: false, error: `未找到"${keep}"` };

      // 合并字段
      const fromTraits = safeJsonParse(fromProfile.traits) || [];
      const toTraits = safeJsonParse(toProfile.traits) || [];
      const fromFacts = safeJsonParse(fromProfile.key_facts) || [];
      const toFacts = safeJsonParse(toProfile.key_facts) || [];
      const fromAliases = safeJsonParse(fromProfile.aliases) || [];
      const toAliases = safeJsonParse(toProfile.aliases) || [];
      const fromInteractions = safeJsonParse(fromProfile.interactions) || [];
      const toInteractions = safeJsonParse(toProfile.interactions) || [];

      const mergedAliases = [...new Set([...toAliases, ...fromAliases, mergeInto, ...(safeJsonParse(fromProfile.aliases_extra) || [])])];
      const mergedTraits = [...new Set([...toTraits, ...fromTraits])].slice(0, 8);
      const mergedFacts = [...new Set([...toFacts, ...fromFacts])].slice(0, 10);
      const mergedInteractions = [...toInteractions, ...fromInteractions].slice(0, 12);
      const mergedRelationship = toProfile.relationship || fromProfile.relationship || '';
      const newMentionCount = (toProfile.mention_count || 0) + (fromProfile.mention_count || 0);

      await env.DB.prepare(
        `UPDATE person_profiles SET
          aliases = ?, relationship = ?, traits = ?, key_facts = ?,
          interactions = ?, mention_count = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`
      ).bind(
        JSON.stringify(mergedAliases), mergedRelationship, JSON.stringify(mergedTraits),
        JSON.stringify(mergedFacts), JSON.stringify(mergedInteractions),
        newMentionCount, new Date().toISOString(), toProfile.id, userId
      ).run();

      await deletePersonProfile(env, userId, mergeInto);
      return { ok: true, action: 'merged', from: mergeInto, into: keep };
    }
    case 'rename_person_profile': {
      const oldName = (args.old_name || '').trim();
      const newName = (args.new_name || '').trim();
      if (!oldName || !newName) return { ok: false, error: '缺少参数' };
      if (oldName === newName) return { ok: false, error: '新旧名字相同' };
      const profile = await getPersonProfile(env, userId, oldName);
      if (!profile) return { ok: false, error: `未找到人物档案"${oldName}"` };
      const existingNew = await getPersonProfile(env, userId, newName);
      if (existingNew) return { ok: false, error: `人物档案"${newName}"已存在，请用合并功能` };

      const aliases = safeJsonParse(profile.aliases) || [];
      if (!aliases.includes(oldName)) aliases.push(oldName);

      await env.DB.prepare(
        'UPDATE person_profiles SET name = ?, aliases = ?, updated_at = ? WHERE id = ? AND user_id = ?'
      ).bind(newName, JSON.stringify(aliases), new Date().toISOString(), profile.id, userId).run();
      return { ok: true, action: 'renamed', old: oldName, new: newName };
    }

    // ── 日记编辑 ──
    case 'delete_diary_entry': {
      const date = (args.date || '').trim();
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: '日期格式错误' };
      const entry = await getEntry(env, userId, date);
      if (!entry) return { ok: false, error: `${date} 没有日记` };
      // 软删除：先完整备份到回收站（正文/标签/媒体/记忆），再物理删除
      const backedUp = await backupEntryForDelete(env, entry.id);
      if (!backedUp) return { ok: false, error: '备份失败，已取消删除（请稍后重试）' };
      // 物理删除（保留 entry_media / entry_insights 等由 FK 级联或手动清理）
      await env.DB.prepare('DELETE FROM entries WHERE id = ? AND user_id = ?').bind(entry.id, userId).run();
      return { ok: true, action: 'deleted', date, id: entry.id, trashed: true, hint: '日记已移入回收站，可用 restore_diary_entry 恢复' };
    }
    case 'restore_diary_entry': {
      const date = (args.date || '').trim();
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: '日期格式错误' };
      const backupRow = await getDeletedEntryByDate(env, userId, date);
      if (!backupRow) return { ok: false, error: `回收站中没有 ${date} 的日记` };
      const result = await restoreDeletedEntry(env, backupRow);
      return { ok: true, action: 'restored', date, ...result };
    }
    case 'edit_diary_entry': {
      const date = (args.date || '').trim();
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: '日期格式错误' };
      const entry = await getEntry(env, userId, date);
      if (!entry) return { ok: false, error: `${date} 没有日记` };
      const newContent = (args.content || '').trim();
      const newMood = (args.mood || '').trim();
      if (!newContent && !newMood) return { ok: false, error: '缺少修改内容' };

      if (newMood) {
        await env.DB.prepare(
          'UPDATE entries SET mood = ? WHERE id = ? AND user_id = ?'
        ).bind(newMood, entry.id, userId).run();
      }
      if (newContent) {
        const timePrefix = `[${nowTime()}] `;
        const finalContent = newContent.startsWith('[') ? newContent : timePrefix + newContent;
        await env.DB.prepare(
          'UPDATE entries SET content = ? WHERE id = ? AND user_id = ?'
        ).bind(finalContent, entry.id, userId).run();
      }
      return { ok: true, action: 'edited', date, moodChanged: !!newMood, contentChanged: !!newContent };
    }

    // ── 标签管理 ──
    case 'add_entry_tags': {
      const date = (args.date || '').trim();
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: '日期格式错误' };
      const tagNames = (args.tags || '').split(/[,，]/).map(s => s.trim().replace(/^#/, '')).filter(Boolean);
      if (!tagNames.length) return { ok: false, error: '缺少标签名' };
      const entry = await getEntry(env, userId, date);
      if (!entry) return { ok: false, error: `${date} 没有日记` };
      // merge=true: 追加到已有标签，不清除现有
      await setEntryTags(env, entry.id, userId, tagNames, 'manual', true, 0);
      return { ok: true, action: 'tags_added', date, tags: tagNames };
    }
    case 'remove_entry_tags': {
      const date = (args.date || '').trim();
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: '日期格式错误' };
      const tagNames = (args.tags || '').split(/[,，]/).map(s => s.trim().replace(/^#/, '')).filter(Boolean);
      if (!tagNames.length) return { ok: false, error: '缺少标签名' };
      const entry = await getEntry(env, userId, date);
      if (!entry) return { ok: false, error: `${date} 没有日记` };
      for (const tn of tagNames) {
        const tag = await env.DB.prepare('SELECT * FROM tags WHERE name = ?').bind(tn).first();
        if (tag) {
          await env.DB.prepare(
            'DELETE FROM entry_tags WHERE entry_id = ? AND tag_id = ?'
          ).bind(entry.id, tag.id).run();
        }
      }
      return { ok: true, action: 'tags_removed', date, tags: tagNames };
    }
    case 'rename_tag': {
      const oldName = (args.old_name || '').trim().replace(/^#/, '');
      const newName = (args.new_name || '').trim().replace(/^#/, '');
      if (!oldName || !newName) return { ok: false, error: '缺少参数' };
      if (oldName === newName) return { ok: false, error: '新旧标签名相同' };
      const oldTag = await env.DB.prepare('SELECT * FROM tags WHERE name = ?').bind(oldName).first();
      if (!oldTag) return { ok: false, error: `标签"${oldName}"不存在` };
      const existingNew = await env.DB.prepare('SELECT * FROM tags WHERE name = ?').bind(newName).first();
      if (existingNew) return { ok: false, error: `标签"${newName}"已存在，请用合并功能` };

      await env.DB.prepare('UPDATE tags SET name = ? WHERE id = ?').bind(newName, oldTag.id).run();
      return { ok: true, action: 'tag_renamed', old: oldName, new: newName };
    }
    case 'delete_tag': {
      const tagName = (args.name || '').trim().replace(/^#/, '');
      if (!tagName) return { ok: false, error: '缺少标签名' };
      const tag = await env.DB.prepare('SELECT * FROM tags WHERE name = ?').bind(tagName).first();
      if (!tag) return { ok: false, error: `标签"${tagName}"不存在` };
      // 删除所有关联的 entry_tags
      await env.DB.prepare('DELETE FROM entry_tags WHERE tag_id = ?').bind(tag.id).run();
      await env.DB.prepare('DELETE FROM tags WHERE id = ?').bind(tag.id).run();
      return { ok: true, action: 'tag_deleted', name: tagName };
    }
    case 'merge_tags': {
      const keep = (args.keep || '').trim().replace(/^#/, '');
      const mergeInto = (args.merge_into || '').trim().replace(/^#/, '');
      if (!keep || !mergeInto) return { ok: false, error: '缺少参数' };
      if (keep === mergeInto) return { ok: false, error: '两个标签相同' };
      const keepTag = await env.DB.prepare('SELECT * FROM tags WHERE name = ?').bind(keep).first();
      const fromTag = await env.DB.prepare('SELECT * FROM tags WHERE name = ?').bind(mergeInto).first();
      if (!keepTag || !fromTag) return { ok: false, error: `标签不存在` };

      // 把 merge_into 的 entry_tags 迁移到 keep，处理冲突
      const fromEntries = await env.DB.prepare(
        'SELECT * FROM entry_tags WHERE tag_id = ?'
      ).bind(fromTag.id).all();
      for (const et of fromEntries.results) {
        await env.DB.prepare(
          `INSERT INTO entry_tags (entry_id, tag_id, user_id, source, write_seq)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(entry_id, tag_id) DO NOTHING`
        ).bind(et.entry_id, keepTag.id, et.user_id, et.source, et.write_seq).run();
      }
      await env.DB.prepare('DELETE FROM entry_tags WHERE tag_id = ?').bind(fromTag.id).run();
      await env.DB.prepare(
        'UPDATE tags SET usage_count = (SELECT COUNT(*) FROM entry_tags WHERE tag_id = ?) WHERE id = ?'
      ).bind(keepTag.id, keepTag.id).run();
      await env.DB.prepare('DELETE FROM tags WHERE id = ?').bind(fromTag.id).run();
      return { ok: true, action: 'tags_merged', from: mergeInto, into: keep };
    }

    // ── 记忆管理 ──
    case 'delete_memory': {
      const date = (args.date || '').trim();
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: '日期格式错误' };
      const entry = await getEntry(env, userId, date);
      if (!entry) return { ok: false, error: `${date} 没有日记` };
      await deleteMemoriesForEntry(env, entry.id);
      // 同时清理 memory_index 和 memory_links
      await env.DB.prepare('DELETE FROM memory_index WHERE entry_id = ? AND user_id = ?').bind(entry.id, userId).run();
      await env.DB.prepare('DELETE FROM memory_links WHERE source_entry_id = ? OR target_entry_id = ?').bind(entry.id, entry.id).run();
      return { ok: true, action: 'memory_deleted', date, entry_id: entry.id };
    }
    case 'adjust_memory_importance': {
      const date = (args.date || '').trim();
      const importance = parseFloat(args.importance);
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: '日期格式错误' };
      if (isNaN(importance) || importance < 0 || importance > 1) return { ok: false, error: '重要性必须是 0-1 之间的数字' };
      const entry = await getEntry(env, userId, date);
      if (!entry) return { ok: false, error: `${date} 没有日记` };
      // 更新 memory_index 的 importance 和 current_strength
      const updated = await env.DB.prepare(
        'UPDATE memory_index SET importance = ?, current_strength = ? WHERE entry_id = ? AND user_id = ?'
      ).bind(importance, 30 + importance * 60, entry.id, userId).run();
      if (updated.changes === 0) return { ok: false, error: `${date} 没有记忆索引记录` };
      return { ok: true, action: 'importance_adjusted', date, importance };
    }

    // ── 分析与画像 ──
    case 'rerun_insight_analysis': {
      const startDate = (args.start_date || '').trim();
      const endDate = (args.end_date || '').trim();
      if (!startDate || !endDate) return { ok: false, error: '缺少日期范围' };
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        return { ok: false, error: '日期格式错误' };
      }
      // 动态导入避免循环依赖
      const { analyzeAndSaveEntryInsight } = await import('./handlers.js');
      const entries = await listEntriesInRange(env, userId, startDate, endDate);
      if (!entries || !entries.length) return { ok: false, error: `${startDate}~${endDate} 没有日记` };
      let count = 0;
      for (const e of entries) {
        try {
          await analyzeAndSaveEntryInsight(env, userId, e.id, e.content);
          count++;
        } catch (err) { console.error(`[executeApprovedWrite] insight failed for ${e.date}:`, err.message); }
      }
      return { ok: true, action: 'insight_rerun', range: `${startDate}~${endDate}`, analyzed: count, total: entries.length };
    }
    case 'refresh_self_profile': {
      const { aiExtractSelfProfile } = await import('./memory.js');
      try {
        const r = await aiExtractSelfProfile(env, userId);
        if (!r) return { ok: false, error: '画像生成失败（AI 调用失败或没有可用的日记记忆）' };
        return { ok: true, action: 'profile_refreshed' };
      } catch (err) {
        return { ok: false, error: `刷新失败: ${err.message}` };
      }
    }
    // ── 新增写工具 ──
    case 'append_diary_entry': {
      const content = (args.content || '').trim();
      if (!content) return { ok: false, error: '缺少日记内容' };
      const mood = (args.mood || '').trim() || null;
      const result = await saveEntry(env, userId, content, mood);
      return { ok: true, action: result.action, id: result.id, length: result.length, segCount: result.segCount };
    }
    case 'switch_persona': {
      const persona = (args.persona || '').trim().toLowerCase();
      const validPersonas = ['gentle', 'sassy', 'silly', 'wise', 'random'];
      if (!validPersonas.includes(persona)) return { ok: false, error: `无效角色: ${persona}。可选: gentle/sassy/silly/wise/random` };
      const { PERSONA_TRAITS } = await import('./constants.js');
      let finalPersona = persona;
      if (persona === 'random') {
        const keys = Object.keys(PERSONA_TRAITS);
        finalPersona = keys[crypto.getRandomValues(new Uint8Array(1))[0] % keys.length];
      }
      const traitLabel = PERSONA_TRAITS[finalPersona]?.label || finalPersona;
      await setUserPreference(env, userId, 'agent_persona', finalPersona);
      return { ok: true, action: 'persona_switched', persona: finalPersona, label: traitLabel };
    }
    case 'generate_annual_report': {
      const year = parseInt(args.year) || parseInt(today().slice(0, 4));
      const startDate = `${year}-01-01`;
      const endDate = `${year}-12-31`;
      const entries = await listEntriesInRange(env, userId, startDate, endDate);
      if (!entries || !entries.length) return { ok: false, error: `${year} 年没有日记记录` };
      // 聚合基础数据
      const profiles = await getPersonProfiles(env, userId);
      const monthsData = [];
      for (let m = 1; m <= 12; m++) {
        const ym = `${year}-${String(m).padStart(2, '0')}`;
        try { monthsData.push(await getStats(env, userId, ym)); } catch { monthsData.push(null); }
      }
      // AI 生成年度总结
      const { DEEPSEEK_API, DEEPSEEK_MODEL } = await import('./constants.js');
      const compressed = entries.slice(0, 60).map(e => {
        const preview = (e.content || '').slice(0, 500);
        return `${e.date} [${e.mood || '无'}]: ${preview}`;
      }).join('\n\n---\n\n');
      const personaNames = profiles.slice(0, 10).map(p => `${p.name}(${p.relationship || '未知'})`).join('、');
      const totalEntries = entries.length;
      const allMoods = {};
      for (const m of monthsData) {
        if (m && m.moods) {
          for (const moodEntry of m.moods) {
            allMoods[moodEntry.mood] = (allMoods[moodEntry.mood] || 0) + moodEntry.count;
          }
        }
      }
      const topMoods = Object.entries(allMoods).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([m, c]) => `${m}(${c})`).join(', ');
      const resp = await fetch(DEEPSEEK_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${env.DEEPSEEK_API_KEY}` },
        body: JSON.stringify({
          model: DEEPSEEK_MODEL,
          messages: [
            { role: 'system', content: '你是日记姬，用户的日记陪伴者。请根据提供的日记数据生成一份温馨、有洞察力的年度日记报告。使用第二人称"你"，像朋友在聊天一样。不编造任何数据中没有的内容。' },
            { role: 'user', content: `请为我的 ${year} 年日记生成年度报告。\n\n总篇数：${totalEntries} 篇\n高频心情：${topMoods}\n人物：${personaNames || '无'}\n\n日记摘录：\n${compressed.slice(0, 8000)}\n\n请生成一份年度报告，包含：1)年度概览 2)情绪变化轨迹 3)重要人物回顾 4)写作习惯 5)来年的一句话寄语。保持真诚，不要煽情。` },
          ],
          temperature: 0.7,
          max_tokens: 3000,
          thinking: { type: 'disabled' },
        }),
      });
      if (!resp.ok) return { ok: false, error: `AI 请求失败: ${resp.status}` };
      const data = await resp.json();
      const reportText = data.choices?.[0]?.message?.content;
      if (!reportText) return { ok: false, error: 'AI 生成报告内容为空' };
      return { ok: true, action: 'annual_report_generated', year, entry_count: totalEntries, report: reportText };
    }
    default:
      return { ok: false, error: `未知操作: ${toolName}` };
  }
}

// ═══════════════════════════════════════════════════
// 导出工具（只读，不需要确认）
// ═══════════════════════════════════════════════════

async function toolExportDiaryRange(env, userId, args) {
  const start = (args.start_date || '').trim();
  const end = (args.end_date || '').trim();
  if (!start || !end) return JSON.stringify({ error: '请提供日期范围' });
  const entries = await listEntriesInRange(env, userId, start, end);
  if (!entries?.length) return JSON.stringify({ result: `${start}~${end} 没有日记` });
  let text = '';
  for (const e of entries) {
    const moodTag = e.mood ? ` [${e.mood}]` : '';
    text += `📅 ${e.date}${moodTag}\n${e.content}\n\n`;
  }
  return JSON.stringify({ date_range: `${start}~${end}`, count: entries.length, content: text });
}

// ═══════════════════════════════════════════════════
// 新增读工具实现
// ═══════════════════════════════════════════════════

async function toolOnThisDay(env, userId, args) {
  const date = (args?.date || '').trim();
  const td = today();

  // 完整日期
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const entry = await getEntry(env, userId, date);
    if (entry) {
      return JSON.stringify({
        found: true, date: entry.date, mood: entry.mood || '',
        content: (entry.content || '').slice(0, 2000),
        truncated: (entry.content || '').length > 2000,
      });
    }
    return JSON.stringify({ found: false, date, message: `${date} 没有日记记录` });
  }

  // MM-DD 部分日期
  if (date && /^\d{2}-\d{2}$/.test(date)) {
    const mmdd = date;
    const all = await listAllEntryDates(env, userId);
    const matches = all.filter(e => e.date.slice(5) === mmdd && e.date !== td);
    if (matches.length > 0) {
      const entry = await getEntry(env, userId, matches[0].date);
      return JSON.stringify({
        found: true, date: entry.date, mood: entry.mood || '',
        content: (entry.content || '').slice(0, 2000),
        truncated: (entry.content || '').length > 2000,
        same_day_entries: matches.map(e => e.date),
        total_same_day: matches.length,
      });
    }
    return JSON.stringify({ found: false, message: `历史上 ${date} 没有日记记录` });
  }

  // 无参数：查往年今天
  const todayMMDD = td.slice(5);
  const allEntries = await listAllEntryDates(env, userId);
  const sameDay = allEntries.filter(e => e.date.slice(5) === todayMMDD && e.date !== td);

  if (sameDay.length > 0) {
    const entry = await getEntry(env, userId, sameDay[0].date);
    return JSON.stringify({
      found: true, date: entry.date, mood: entry.mood || '',
      content: (entry.content || '').slice(0, 2000),
      truncated: (entry.content || '').length > 2000,
      same_day_entries: sameDay.map(e => e.date),
      total_same_day: sameDay.length,
      hint: `历史上今天（${todayMMDD}）共有 ${sameDay.length} 篇日记`,
    });
  }

  // 随机挑一篇老日记
  if (allEntries.length > 0) {
    const rng = new Uint8Array(1);
    crypto.getRandomValues(rng);
    const randomDate = allEntries[rng[0] % allEntries.length].date;
    const entry = await getEntry(env, userId, randomDate);
    return JSON.stringify({
      found: true, date: entry.date, mood: entry.mood || '',
      content: (entry.content || '').slice(0, 2000),
      truncated: (entry.content || '').length > 2000,
      is_random: true,
      note: '今天（同月同日）没有历史日记，随机为你选了一篇老日记',
    });
  }

  return JSON.stringify({ found: false, message: '还没有任何日记记录' });
}

async function toolStartConversationalDiary(env, userId) {
  const td = today();
  const existing = await getEntry(env, userId, td);
  const hasEntryToday = !!existing;
  const totalRes = await env.DB.prepare(
    'SELECT COUNT(*) as total FROM entries WHERE user_id = ?'
  ).bind(userId).first();
  const totalEntries = totalRes?.total || 0;

  return JSON.stringify({
    action: 'invite_conversational_diary',
    has_entry_today: hasEntryToday,
    total_entries: totalEntries,
    message: hasEntryToday
      ? '用户今天已经写过日记了（可能想追加）。如果用户看起来还有话想说，可以自然地邀请ta："感觉你今天好像还有很多话没说？要不要像聊天一样，我来引导你把心里的事理一理？" 告诉ta在菜单中点"💬 对话写日记"。'
      : '用户今天还没有写日记。可以友善地邀请ta："嗨～感觉今天有很多想说的？要不要像和朋友聊天一样写日记？我来问你一些问题，你慢慢说就好～" 告诉ta在菜单中点击"💬 对话写日记"按钮。',
  });
}

async function toolComparePeriods(env, userId, args) {
  const parsePeriod = (p) => {
    if (!p) return null;
    if (p.includes('/')) {
      const [a, b] = p.split('/');
      return { start: a.trim(), end: b.trim() };
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(p)) {
      // 扩展到该日期所在整周（周一~周日）
      const parts = p.split('-').map(Number);
      const d = new Date(parts[0], parts[1] - 1, parts[2]);
      const day = d.getDay();
      const monday = new Date(d);
      monday.setDate(d.getDate() - (day === 0 ? 6 : day - 1));
      const sunday = new Date(monday);
      sunday.setDate(monday.getDate() + 6);
      const fmt = (dt) => dt.toISOString().split('T')[0];
      return { start: fmt(monday), end: fmt(sunday) };
    }
    if (/^\d{4}-\d{2}$/.test(p)) {
      const [y, m] = p.split('-').map(Number);
      const lastDay = new Date(y, m, 0).getDate();
      return { start: `${p}-01`, end: `${p}-${String(lastDay).padStart(2, '0')}` };
    }
    return null;
  };

  const p1 = parsePeriod(args?.period1);
  const p2 = parsePeriod(args?.period2);
  if (!p1 || !p2) return JSON.stringify({ error: '时间段格式无效。请使用 YYYY-MM、YYYY-MM-DD 或 YYYY-MM-DD/YYYY-MM-DD 格式' });

  const [entries1, entries2] = await Promise.all([
    listEntriesInRange(env, userId, p1.start, p1.end),
    listEntriesInRange(env, userId, p2.start, p2.end),
  ]);

  const analyze = (entries) => {
    if (!entries.length) return { total: 0, moods: [], avg_len: 0 };
    const moodCounts = {};
    let totalLen = 0;
    for (const e of entries) {
      if (e.mood) moodCounts[e.mood] = (moodCounts[e.mood] || 0) + 1;
      totalLen += (e.content || '').length;
    }
    const sortedMoods = Object.entries(moodCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([mood, count]) => ({ mood, count }));
    return {
      total: entries.length,
      moods: sortedMoods,
      avg_len: Math.round(totalLen / entries.length),
      dates: entries.map(e => e.date),
    };
  };

  const r1 = analyze(entries1);
  const r2 = analyze(entries2);

  return JSON.stringify({
    period1: { range: `${p1.start}~${p1.end}`, ...r1 },
    period2: { range: `${p2.start}~${p2.end}`, ...r2 },
    comparison: {
      total_change: r2.total - r1.total,
      avg_len_change: r2.avg_len - r1.avg_len,
    },
  });
}

async function toolGetWritingHabits(env, userId) {
  const allDates = await listAllEntryDates(env, userId);
  if (!allDates.length) return JSON.stringify({ result: '还没有写过日记，无法分析写作习惯' });

  const totalEntries = allDates.length;

  // 写作时间分布
  const hourCounts = {};
  for (const d of allDates) {
    if (d.created_at) {
      const hour = new Date(d.created_at + 'Z').getUTCHours();
      hourCounts[hour] = (hourCounts[hour] || 0) + 1;
    }
  }
  const topHours = Object.entries(hourCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([h, c]) => ({ hour: parseInt(h), count: c }));

  // 长度统计
  const lengths = allDates.map(d => d.len || 0);
  const avgLen = Math.round(lengths.reduce((a, b) => a + b, 0) / lengths.length);
  const maxLen = Math.max(...lengths);
  const minLen = Math.min(...lengths.filter(l => l > 0));
  const longestDate = allDates.find(d => d.len === maxLen)?.date;
  const shortestDate = allDates.find(d => d.len === minLen)?.date;

  // 历史最长连续
  const datesOnly = allDates.map(d => d.date);
  let maxStreak = 0;
  if (datesOnly.length > 0) {
    const sorted = [...datesOnly].sort();
    let current = 1;
    for (let i = 1; i < sorted.length; i++) {
      const prev = new Date(sorted[i - 1] + 'T00:00:00+08:00');
      const curr = new Date(sorted[i] + 'T00:00:00+08:00');
      if ((curr - prev) / 86400000 === 1) current++;
      else { maxStreak = Math.max(maxStreak, current); current = 1; }
    }
    maxStreak = Math.max(maxStreak, current);
  }
  const currentStreak = calcStreak(datesOnly);

  // 心情排行
  const moodRes = await env.DB.prepare(
    'SELECT mood, COUNT(*) as count FROM entries WHERE user_id = ? AND mood IS NOT NULL GROUP BY mood ORDER BY count DESC LIMIT 5'
  ).bind(userId).all();
  const topMoods = (moodRes.results || []).map(r => ({ mood: r.mood, count: r.count }));

  // 周几写作分布
  const dayCounts = [0, 0, 0, 0, 0, 0, 0];
  for (const d of allDates) {
    const jsDate = new Date(d.date + 'T00:00:00+08:00');
    dayCounts[jsDate.getDay()]++;
  }
  const dayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const dayDistribution = dayCounts.map((c, i) => ({ day: dayNames[i], count: c }));

  // 频率估算
  const firstDate = allDates[allDates.length - 1].date;
  const lastDate = allDates[0].date;
  const totalDays = Math.max(1, (new Date(lastDate + 'T00:00:00+08:00') - new Date(firstDate + 'T00:00:00+08:00')) / 86400000 + 1);
  const perWeek = Math.round((totalEntries / totalDays) * 7 * 10) / 10;
  const perMonth = Math.round((totalEntries / totalDays) * 30 * 10) / 10;

  return JSON.stringify({
    total_entries: totalEntries,
    date_range: { first: firstDate, last: lastDate, total_days: Math.round(totalDays) },
    frequency: { per_week: perWeek, per_month: perMonth },
    top_writing_hours: topHours,
    top_writing_days: dayDistribution.sort((a, b) => b.count - a.count),
    avg_entry_length: avgLen,
    longest_entry: { date: longestDate, length: maxLen },
    shortest_entry: { date: shortestDate, length: minLen },
    best_streak: maxStreak,
    current_streak: currentStreak,
    top_moods: topMoods,
  });
}

async function toolCharacterRelationshipGraph(env, userId, args) {
  const namesStr = (args?.names || '').trim();
  let targetNames = [];
  if (namesStr) {
    targetNames = namesStr.split(/[,，]/).map(s => s.trim()).filter(Boolean);
  }

  const profiles = await getPersonProfiles(env, userId);
  if (!profiles.length) {
    return JSON.stringify({ result: '还没有人物档案。写几篇涉及具体人物的日记后，AI 会自动建立档案～' });
  }

  // 获取最近逐篇分析
  const recentInsights = await env.DB.prepare(
    'SELECT * FROM entry_insights WHERE user_id = ? ORDER BY date DESC LIMIT 30'
  ).bind(userId).all();

  const insights = recentInsights.results || [];
  let personRelations = [];
  for (const ei of insights) {
    try { personRelations.push(...(JSON.parse(ei.person_relations || '[]') || [])); } catch {}
  }

  // 构建关系描述
  const relationshipDescriptions = [];
  if (targetNames.length > 0) {
    for (let i = 0; i < targetNames.length; i++) {
      for (let j = i + 1; j < targetNames.length; j++) {
        const a = targetNames[i], b = targetNames[j];
        const rels = personRelations.filter(pr =>
          (pr.from === a && pr.to === b) || (pr.from === b && pr.to === a)
        );
        if (rels.length > 0) {
          const posCount = rels.filter(r => r.sign === '+' || r.sign === 'positive').length;
          const negCount = rels.filter(r => r.sign === '-' || r.sign === 'negative').length;
          const majoritySign = posCount >= negCount ? '+' : '-';
          relationshipDescriptions.push({
            from: a, to: b, sign: majoritySign,
            positive_mentions: posCount, negative_mentions: negCount,
            sample: rels[0]?.relationship || '',
          });
        } else {
          const pA = profiles.find(p => p.name === a);
          const pB = profiles.find(p => p.name === b);
          relationshipDescriptions.push({
            from: a, to: b, sign: 'unknown',
            profile_a_rel: pA?.relationship || '未知',
            profile_b_rel: pB?.relationship || '未知',
            note: '没有足够心理分析数据推断二人直接关系',
          });
        }
      }
    }
  } else {
    // 全体人物概览
    for (const p of profiles.slice(0, 15)) {
      let traits = [];
      try { traits = JSON.parse(p.traits || '[]'); } catch {}
      relationshipDescriptions.push({
        name: p.name, relationship: p.relationship || '未知',
        sentiment: p.sentiment || 'neutral', mention_count: p.mention_count || 0,
        traits: traits.slice(0, 5), first_seen: p.first_seen, last_seen: p.last_seen,
      });
    }
  }

  return JSON.stringify({
    profiles_count: profiles.length,
    insights_count: insights.length,
    relationships: relationshipDescriptions.slice(0, 20),
    note: '如需查看完整的可视化关系网络图，可使用 /analyze 命令。',
  });
}

// ── toolGenerateNovelOrPoem (读工具，直接生成) ──
async function toolGenerateNovelOrPoem(env, userId, args) {
  const type = (args.type || '').trim().toLowerCase();
  const style = (args.style || '').trim().toLowerCase();
  const range = (args.range || '').trim().toLowerCase() || 'a';
  const validTypes = ['autobio', 'poetry', 'fiction'];
  const validRanges = ['a', 'y', 's', 'q'];
  if (!validTypes.includes(type)) return JSON.stringify({ error: `无效类型: ${type}。可选: autobio/poetry/fiction` });
  if (!validRanges.includes(range)) return JSON.stringify({ error: `无效范围: ${range}。可选: a/y/s/q` });
  const { NOVEL_MODES, NOVEL_RANGES } = await import('./constants.js');
  const mode = NOVEL_MODES[type];
  const rangeDef = NOVEL_RANGES[range];
  if (!mode || !rangeDef) return JSON.stringify({ error: '生成参数无效' });
  const validStyles = Object.keys(mode.styles);
  if (!validStyles.includes(style)) return JSON.stringify({ error: `无效风格: ${style}。可选: ${validStyles.join('/')}` });
  const { aiGenerateAutobio, aiGeneratePoetry, aiGenerateFiction } = await import('./novel.js');
  const entries = await env.DB.prepare(
    'SELECT * FROM entries WHERE user_id = ? ORDER BY date ASC'
  ).bind(userId).all();
  const allEntries = entries.results || [];
  const modeMin = mode.min_entries || 2;
  if (allEntries.length < modeMin) return JSON.stringify({ error: `日记不足（${allEntries.length} 篇），至少需要 ${modeMin} 篇` });
  const { getPersonaState, randomPersonaState } = await import('./persona.js');
  const personaState = await getPersonaState(env, userId).catch(() => randomPersonaState());
  let genResult;
  if (type === 'autobio') genResult = await aiGenerateAutobio(env, allEntries, style, personaState, null, null);
  else if (type === 'poetry') genResult = await aiGeneratePoetry(env, allEntries, style, personaState, null, null);
  else genResult = await aiGenerateFiction(env, allEntries, style, personaState, null, null);
  if (!genResult || !genResult.content) return JSON.stringify({ error: 'AI 生成失败，请稍后重试' });
  try {
    await env.DB.prepare(
      'INSERT INTO generated_books (user_id, mode, style, date_range, title, content, entry_count, tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(userId, type, mode.styles[style] || style, rangeDef.label, genResult.title || '未命名', genResult.content, allEntries.length, genResult.tokens || 0).run();
  } catch {}
  return JSON.stringify({
    ok: true, action: 'novel_generated', type, style, range: rangeDef.label,
    title: genResult.title, entry_count: allEntries.length, tokens: genResult.tokens,
    content: genResult.content.slice(0, 3500),
    truncated: genResult.content.length > 3500,
    note: genResult.content.length > 3500 ? `内容太长已截断（${genResult.content.length}字→3500字）。用导出功能获取全文。` : '',
  });
}

function _buildActionDescription(toolName, args) {
  switch (toolName) {
    // 人物档案
    case 'delete_person_profile':
      return describePersonProfileDeletion(args);
    case 'update_person_profile':
      return `✏️ <b>修改人物档案</b>\n人物：${args.name}\n字段：${args.field}\n新值：${args.value}`;
    case 'create_person_profile':
      return `➕ <b>创建人物档案</b>\n人物：${args.name}\n关系：${args.relationship || '未指定'}\n特征：${args.traits || '无'}\n关键信息：${args.key_facts || '无'}`;
    case 'merge_person_profiles':
      return `🔗 <b>合并人物档案</b>\n将「${args.merge_into}」合并到「${args.keep}」（${args.merge_into}会被删除）`;
    case 'rename_person_profile':
      return `✏️ <b>重命名人物档案</b>\n${args.old_name} → ${args.new_name}`;
    // 日记
    case 'delete_diary_entry':
      return `🗑️ <b>删除日记</b>\n日期：${args.date}\n${args.reason ? `原因：${args.reason}` : ''}\n\n<i>删除后会进入回收站，可以恢复</i>`;
    case 'restore_diary_entry':
      return `♻️ <b>恢复日记</b>\n日期：${args.date}\n从回收站恢复正文、标签、媒体附件和记忆`;
    case 'edit_diary_entry':
      return `✏️ <b>修改日记</b>\n日期：${args.date}\n新心情：${args.mood || '不变'}\n新内容（前100字）：${(args.content || '').slice(0, 100)}...`;
    // 标签
    case 'add_entry_tags':
      return `🏷️ <b>添加标签</b>\n日期：${args.date}\n标签：${args.tags}`;
    case 'remove_entry_tags':
      return `🏷️ <b>移除标签</b>\n日期：${args.date}\n标签：${args.tags}`;
    case 'rename_tag':
      return `✏️ <b>重命名标签</b>\n${args.old_name} → ${args.new_name}`;
    case 'delete_tag':
      return `🗑️ <b>删除标签</b>\n标签：${args.name}（将移除所有日记上的此标签）`;
    case 'merge_tags':
      return `🔗 <b>合并标签</b>\n将「${args.merge_into}」合并到「${args.keep}」（${args.merge_into}会被删除）`;
    // 记忆
    case 'delete_memory':
      return `🗑️ <b>删除长期记忆</b>\n日期：${args.date}\n${args.reason ? `原因：${args.reason}` : ''}`;
    case 'adjust_memory_importance':
      return `🎚️ <b>调整记忆重要性</b>\n日期：${args.date}\n新重要性：${args.importance}（0-1）`;
    // 数据
    case 'rerun_insight_analysis':
      return `🔄 <b>重新分析心理洞察</b>\n日期范围：${args.start_date} ~ ${args.end_date}（可能消耗较多token）`;
    case 'refresh_self_profile':
      return `🔄 <b>刷新用户画像</b>\n从日记中重新提取性格特征/情绪/生活主题`;
    // ── 新增 ──
    case 'append_diary_entry':
      return `✏️ <b>追加日记</b>\n内容（前100字）：${(args.content || '').slice(0, 100)}...\n${args.mood ? `心情：${args.mood}` : ''}`;
    case 'switch_persona': {
      const personaLabel = { gentle: '温柔体贴', sassy: '毒舌傲娇', silly: '沙雕搞怪', wise: '哲思深沉', random: '随机' };
      return `🎭 <b>切换性格</b>\n新角色：${personaLabel[args.persona] || args.persona}`;
    }
    case 'generate_annual_report':
      return `📊 <b>生成年度报告</b>\n年份：${args.year || today().slice(0, 4)}\n（将花费较多 token）`;
    default:
      return `${toolName}: ${JSON.stringify(args)}`;
  }
}
