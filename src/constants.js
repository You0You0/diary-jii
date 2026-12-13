// ============================================================
// 日记姬 (Diary Jii) — 常量定义
// ============================================================

// ── 心情系统 ──
export const MOODS = {
  '开心': '😊', '难过': '😢', '焦虑': '😰', '平静': '😌', '兴奋': '🤩',
  '疲惫': '😫', '感恩': '🙏', '生气': '😤', '期待': '✨', '无聊': '🥱',
};
export const MOOD_LIST = Object.keys(MOODS);
export const MAX_TG_MSG_LEN = 3800;

// ── DeepSeek API 配置 ──
export const DEEPSEEK_MODEL = 'deepseek-v4-flash';
export const DEEPSEEK_VISION_MODEL = 'deepseek-v4-flash-vision-exp';  // 多模态视觉（仅图片）
export const DEEPSEEK_API = 'https://api.deepseek.com/v1/chat/completions';
export const VISION_DESC_MAX_CHARS = 40;         // 图片描述最长字数
export const VISION_DESC_FILE_MAX_BYTES = 30 * 1024 * 1024;  // 30MiB 上限（保护 48MiB 请求体）

// ── Agent 智能体 ──
export const AGENT_MAX_ITERATIONS = 10;      // Agent 循环最大轮数
export const AGENT_MAX_TOKENS = 4000;        // Agent 单次响应 token（升级：2000→4000）
export const AGENT_THINKING = true;           // 是否开启 thinking 模式（true=开, false=关）
                                              // DeepSeek thinking 会显著提升推理质量但增加 ~2s 延迟

// ── 关系心理分析 — 截断/窗口参数 ──
export const SINGLE_ENTRY_MAX_CHARS = 3000;      // 逐篇分析截断
export const SYNTHESIS_MAX_CHARS = 12000;         // 精炼合成输入截断
export const FULL_ANALYSIS_MAX_CHARS = 10000;     // 全量分析总截断
export const FULL_ANALYSIS_PER_ENTRY = 800;       // 全量分析每篇截断
export const SINGLE_ENTRY_MAX_TOKENS = 4096;      // 逐篇分析输出 token
export const SYNTHESIS_MAX_TOKENS = 8000;         // 精炼合成输出 token
export const FULL_ANALYSIS_MAX_TOKENS = 8000;     // 全量分析输出 token

// ── 人格引擎 ──
export const PERSONA_TRAITS = {
  gentle: {
    label: '温柔体贴',
    emojis: ['🌸','💕','🍀','✨','🥺','🍵','🌙','💝','🎀','🍃'],
    endings: ['～','呢','哦','呀','呐','呢～','❤️'],
  },
  sassy: {
    label: '毒舌傲娇',
    emojis: ['😏','🤨','💅','🙄','🫠','😮‍💨','😤','🤷','👀'],
    endings: ['哼','啧','呗','咯','是吧','…（盯）','嗯？'],
  },
  silly: {
    label: '沙雕搞怪',
    emojis: ['🤪','💀','🤡','🔥','🎉','🍿','👻','🐒','🦄','🍄'],
    endings: ['hhhh','草','绝了','离谱','笑死','（狗头）','（拍桌）','awwww'],
  },
  wise: {
    label: '哲思深沉',
    emojis: ['🌌','📖','🕯️','🌊','🍂','⏳','💭','🪐','🎋','🌓'],
    endings: ['吧','或许','大概','——','…','罢了','也未可知'],
  },
};
export const TRAIT_KEYS = Object.keys(PERSONA_TRAITS);

// ── 对话模式 ──
export const CONV_STATES = {
  GREETING: 'greeting',
  CHATTING: 'chatting',
  GENERATING: 'generating',
  CONFIRMING: 'confirming',
  EDITING: 'editing',
};

// ── 小说生成 ──
export const NOVEL_MODES = {
  autobio: {
    label: '📖 自传', emoji: '📖',
    desc: '将散落日记整合为流畅的第一人称叙事，按主题分章。保留原始日记片段作为"引文"，AI 生成连接叙事',
    styles: { p: '平实自然', l: '文学诗意', h: '幽默自嘲' },
    minEntries: 10,
  },
  poetry: {
    label: '📝 诗集', emoji: '📝',
    desc: '每篇日记的精华提炼成一首短诗，按情绪分章（喜悦之章、悲伤之章、希望之章等）',
    styles: { m: '现代诗', g: '古风', h: '俳句', f: '自由诗' },
    minEntries: 5,
  },
  fiction: {
    label: '📚 改编小说', emoji: '📚',
    desc: '基于真实经历改编成虚构短篇故事。自动模糊隐私信息、转换第三视角',
    styles: { r: '现实主义', x: '悬疑氛围', f: '奇幻色彩' },
    minEntries: 10,
  },
};
export const NOVEL_RANGES = {
  a: { label: '全部日记', sql: '1=1' },
  y: { label: '最近一年', sql: "date >= date('now', '-1 year')" },
  s: { label: '最近半年', sql: "date >= date('now', '-6 months')" },
  q: { label: '最近三月', sql: "date >= date('now', '-3 months')" },
};

// ── 多媒体记录 ──
export const MEDIA_LABELS = {
  photo:      { emoji: '📷', label: '图片' },
  video:      { emoji: '🎬', label: '视频' },
  voice:      { emoji: '🎙️', label: '语音' },
  audio:      { emoji: '🎵', label: '音频' },
  document:   { emoji: '📄', label: '文件' },
  video_note: { emoji: '🎥', label: '视频消息' },
  animation:  { emoji: '🌀', label: '动图' },
  sticker:    { emoji: '🖼️', label: '贴纸' },
};

// ── 停用词（关键词提取）──
export const STOP_WORDS = new Set([
  '今天', '昨天', '明天', '这个', '那个', '什么', '怎么', '为什么',
  '可以', '应该', '已经', '还是', '不是', '没有', '一个', '一下',
  '觉得', '可能', '因为', '所以', '不过', '但是', '然后', '而且',
  '真的', '有点', '比较', '特别', '非常', '就是', '的话', '啦',
]);

// ── 长期记忆引擎 v2 (2026-07-21) ──

// Ebbinghaus 遗忘曲线参数
export const EBBIHAUS_BASE_STRENGTH = 30;      // 基础记忆半衰期 (天)
export const EBBIHAUS_RECALL_BOOST = 5;        // 每次回忆增加的强度
export const EBBIHAUS_MIN_STRENGTH = 7;        // 最小半衰期
export const EBBIHAUS_MAX_STRENGTH = 365;      // 最大半衰期

// 记忆分层阈值 (MemGPT-inspired)
export const MEMORY_TIER = {
  CORE: 0.7,           // 核心记忆 — 始终注入
  WORKING: 0.3,        // 工作记忆 — 按需检索
  ARCHIVE: 0,           // 存档记忆 — 精确搜索
};

// 重要性权重
export const IMPORTANCE_WEIGHTS = {
  emotional: 0.35,
  frequency: 0.30,
  recency: 0.20,
  specificity: 0.15,
};

// Agent memory context 注入上限
export const MEMORY_CONTEXT_MAX_CORE = 3;      // L1 核心记忆最多注入
export const MEMORY_CONTEXT_MAX_WORKING = 5;   // L2 工作记忆最多注入
export const MEMORY_CONTEXT_MAX_TOTAL = 15;    // 总计最多注入

// 记忆链接相似度阈值
export const MEMORY_LINK_MIN_SIMILARITY = 0.15;

// ── AI 打标签黑名单 ──
export const BLOCKED_TAGS = new Set([
  '日记', '日常', '生活', '记录', '文字', '心情', '随笔', '杂记', '日志',
  '今天', '每日', '个人', '随便', '其他', '未分类', 'diary', 'note', 'misc',
]);
