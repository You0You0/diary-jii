// ============================================================
// 日记姬 (Diary Jii) — 人格引擎 PersonaEngine
// ============================================================

import { PERSONA_TRAITS, TRAIT_KEYS } from './constants.js';
import { pick, today, esc } from './utils.js';

export { PERSONA_TRAITS, TRAIT_KEYS };

/** 创建一个随机的默认人格状态（无需查库） */
export function randomPersonaState() {
  const trait = pick(TRAIT_KEYS);
  return { trait, traitDef: PERSONA_TRAITS[trait], intimacy: 1, totalEntries: 0 };
}

/** 根据用户近期情绪分布推断日记姬的人格倾向权重 */
export function inferTraitWeight(moodDistribution) {
  const weights = { gentle: 0.25, sassy: 0.25, silly: 0.25, wise: 0.25 };
  if (!moodDistribution || moodDistribution.length === 0) return weights;

  const total = moodDistribution.reduce((s, m) => s + m.count, 0) || 1;
  const moodMap = {};
  for (const m of moodDistribution) {
    if (m.mood) moodMap[m.mood] = m.count / total;
  }

  const happyRatio = (moodMap['开心'] || 0) + (moodMap['兴奋'] || 0) + (moodMap['期待'] || 0);
  const sadRatio = (moodMap['难过'] || 0) + (moodMap['焦虑'] || 0) + (moodMap['疲惫'] || 0) + (moodMap['生气'] || 0);
  const calmRatio = (moodMap['平静'] || 0) + (moodMap['感恩'] || 0);

  weights.gentle += sadRatio * 0.5;
  weights.sassy  += happyRatio * 0.3;
  weights.silly  += happyRatio * 0.3;
  weights.wise   += calmRatio * 0.4;

  const sum = Object.values(weights).reduce((a, b) => a + b, 0);
  for (const k in weights) weights[k] /= sum;
  return weights;
}

export function pickWeighted(weights) {
  const r = Math.random();
  let cumulative = 0;
  for (const [key, w] of Object.entries(weights)) {
    cumulative += w;
    if (r <= cumulative) return key;
  }
  return TRAIT_KEYS[TRAIT_KEYS.length - 1];
}

/**
 * 获取日记姬对用户的人格状态（快速版，仅查总数 → 亲密度 + 随机人格）
 */
export async function getPersonaStateFast(env, userId) {
  const totalRes = await env.DB.prepare(
    'SELECT COUNT(*) as total FROM entries WHERE user_id = ?'
  ).bind(userId).first();
  const totalEntries = totalRes?.total || 0;

  let intimacy = 1;
  if (totalEntries > 100) intimacy = 4;
  else if (totalEntries > 30) intimacy = 3;
  else if (totalEntries > 7) intimacy = 2;

  const trait = pick(TRAIT_KEYS);
  const traitDef = PERSONA_TRAITS[trait];

  return { trait, traitLabel: traitDef.label, intimacy, totalEntries, traitDef };
}

/**
 * 获取日记姬对用户的人格状态（完整版，含情绪推断）
 */
export async function getPersonaState(env, userId) {
  const [totalRes, monthStats] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) as total FROM entries WHERE user_id = ?').bind(userId).first(),
    env.DB.prepare(
      'SELECT mood, COUNT(*) as count FROM entries WHERE user_id = ? AND date LIKE ? GROUP BY mood ORDER BY count DESC'
    ).bind(userId, `${today().slice(0, 7)}%`).all(),
  ]);

  const totalEntries = totalRes?.total || 0;

  let intimacy = 1;
  if (totalEntries > 100) intimacy = 4;
  else if (totalEntries > 30) intimacy = 3;
  else if (totalEntries > 7) intimacy = 2;

  const moodDist = monthStats?.results || [];
  const traitWeights = inferTraitWeight(moodDist);

  for (const k in traitWeights) {
    traitWeights[k] += (Math.random() - 0.5) * 0.15;
  }
  const sum = Object.values(traitWeights).reduce((a, b) => a + b, 0);
  for (const k in traitWeights) traitWeights[k] = Math.max(0, traitWeights[k] / sum);

  const trait = pickWeighted(traitWeights);
  const traitDef = PERSONA_TRAITS[trait];
  const dominantMood = moodDist.filter(m => m.mood).sort((a, b) => b.count - a.count)[0];

  return {
    trait, traitLabel: traitDef.label, intimacy, totalEntries, traitDef,
    dominantMood: dominantMood?.mood || null,
  };
}

/**
 * 日记姬说话！根据人格状态 + 场景返回人格化文本。
 */
export function personaSpeak(state, context, vars = {}) {
  const { traitDef, intimacy, trait } = state;
  const emoji = () => pick(traitDef.emojis);
  const end = () => pick(traitDef.endings);

  switch (context) {

    // ── 日记保存确认 ──
    case 'save_new':
    case 'save_append': {
      const { moodEmoji, moodName, wordCount, date, action } = vars;
      const moodStr = moodName
        ? `${moodEmoji || ''} <b>${esc(moodName)}</b> · `
        : '';

      const intros = {
        gentle: [
          `嗯嗯～今天的日记收到啦 ${emoji()}\n会好好帮你保管的`,
          `写下来就是释怀的开始呢 ${emoji()}\n今天也好好面对了自己`,
          `收到了！轻轻放进记忆箱子里 ${emoji()}\n你的每一天都值得珍藏`,
        ],
        sassy: [
          `行了行了，记下了！${emoji()}\n让本姬看看你今天写了什么好东西`,
          `哼，终于想起来写日记了？${emoji()}\n不过写得还不错，朕准了`,
          `哦？今天这么有表达欲？${emoji()}\n不错不错，继续保持这个势头`,
        ],
        silly: [
          `叮！日记已入库！${emoji()}\n今天的碎碎念已安全降落`,
          `芜湖～收到收到！${emoji()}\n记忆存储完毕，请查收`,
          `滴——记忆胶囊已封装！${emoji()}\n今天的你也被好好记住了`,
        ],
        wise: [
          `文字落下，时光便有了重量 ${emoji()}\n记录是与未来自己的对话`,
          `收到了 ${emoji()}\n每一个字都是时间的锚，沉入记忆的海`,
          `好的 ${emoji()}\n今日的碎片已拼入生命的版图`,
        ],
      };

      const intro = pick(intros[trait] || intros.gentle);
      const actionLabel = action === 'appended' ? '✏️ 追加到' : '✅ 保存了';
      let text = `${actionLabel}今天的日记\n\n${intro}\n\n📅 <b>${date}</b>\n${moodStr}📝 ${wordCount} 字`;

      if (intimacy >= 3) {
        const closings = {
          gentle: ['今天也好好面对了自己，真的很棒 💕', '无论开心还是难过，我都在这儿呢～'],
          sassy: ['写得还不错嘛，继续保持 😏', '朕已阅。准了。明天也要来 💅'],
          silly: ['666，今天的你也是一部精彩连续剧 🤪', '已加入豪华记忆套餐！🍿'],
          wise: ['他日回望，此刻的悲喜皆成风景 🌊', '时间会告诉你，哪些瞬间真正重要 🕯️'],
        };
        text += `\n\n${pick(closings[trait] || closings.gentle)}`;
      }

      return text;
    }

    // ── 多媒体保存确认 ──
    case 'media_saved': {
      const { mediaEmoji, mediaLabel, moodEmoji, moodName, date, action } = vars;
      const moodStr = moodName ? `${moodEmoji || ''} <b>${esc(moodName)}</b> · ` : '';

      const intros = {
        gentle: [
          `图片影像也是记忆的一部分呢 ${emoji()}\n已和今天的日记收在一起了`,
          `收到！连同这份画面一起帮你保管 ${emoji()}\n镜头前的瞬间，也值得被记住`,
        ],
        sassy: [
          `嗯？终于不只是打字了？${emoji()}\n本姬不止会读字，也会收图的好吗`,
          `行吧，收下了 ${emoji()}\n有图有真相，日记更有说服力了`,
        ],
        silly: [
          `叮！多媒体已入库！${emoji()}\n今天的日记是图文豪华版！`,
          `滴滴——画面已附加到日记！${emoji()}\n格调直接拉满 hhh`,
        ],
        wise: [
          `一张画面，胜过千言 ${emoji()}\n它也被轻柔地放进了今天的记录里`,
          `影像与文字一同封存 ${emoji()}\n未来的你会感谢现在留存这一刻的你`,
        ],
      };

      const intro = pick(intros[trait] || intros.gentle);
      const actionLabel = action === 'appended' ? '✏️ 追加到' : action === 'created' ? '✅ 保存了' : '📎 附加到';
      let text = `${actionLabel}今天的日记\n\n${intro}\n\n📅 <b>${date}</b>\n${moodStr}${mediaEmoji} <b>${esc(mediaLabel)}</b> 已记录`;

      if (intimacy >= 3) {
        const closings = {
          gentle: ['这些画面，以后翻起来会心一笑的吧 🌸', '记忆因这些光亮而更加丰盈 💕'],
          sassy: ['啧，还挺会记录生活嘛 😏', '存好了，以后可别问本姬要原件 💅'],
          silly: ['已加入豪华记忆套餐！🍿', '图文并茂，拿来吧你！🤪'],
          wise: ['每个片段，都是时间留下的注脚 🕯️', '留存本身，就是一种深情 🌊'],
        };
        text += `\n\n${pick(closings[trait] || closings.gentle)}`;
      }

      return text;
    }

    // ── 智能标签提示 ──
    case 'ai_tagging_hint': {
      const hints = {
        gentle: [`🤖 AI 正在仔细读你的日记，马上打好标签… ${emoji()}`],
        sassy: [`🤖 AI 正在分析你的大作…别紧张，让它看看 😏`],
        silly: [`🤖 AI 读日记中…滋滋滋——分析完毕！${emoji()}`],
        wise: [`🤖 AI 正在理解你的文字，提取那些隐藏的脉络… ${emoji()}`],
      };
      return pick(hints[trait] || hints.gentle);
    }

    // ── /start 开场白 ──
    case 'start_intro': {
      const intros = {
        gentle: [`🌸 <b>日记姬</b>——你的树洞，你的镜子，你的朋友`],
        sassy: [`🌸 <b>日记姬</b>——来了？别磨蹭，快写日记！😏`],
        silly: [`🌸 <b>日记姬</b>——你的 24h 在线记忆存储姬！🤪`],
        wise: [`🌸 <b>日记姬</b>——每一刻都值得被铭刻 🌌`],
      };
      return pick(intros[trait] || intros.gentle);
    }

    // ── 今天还没写日记 ──
    case 'empty_today': {
      const msgs = {
        gentle: [`📝 今天还没写日记呢 ${emoji()}\n\n不急不急～想写的时候随时来\n直接发文字就能写 ✍️`],
        sassy: [`📝 今天还没写日记哦 ${emoji()}\n\n还没动笔？在等什么灵感降临吗？😏\n直接发文字就能写 ✍️`],
        silly: [`📝 今天份的日记还在待发货！${emoji()}\n\n快来填满今天的记忆格子～\n直接发文字就能写 ✍️`],
        wise: [`📝 今天还没留下痕迹 ${emoji()}\n\n空白也是生活的一部分\n但如果你想说，我就在这里\n直接发文字就能写 ✍️`],
      };
      return pick(msgs[trait] || msgs.gentle);
    }

    // ── 指定日期没有日记 ──
    case 'empty_date': {
      const { date } = vars;
      const msgs = {
        gentle: [`📭 <b>${date}</b> 没有日记记录\n\n那一天很安静呢 ${emoji()}`],
        sassy: [`📭 <b>${date}</b> 一片空白\n\n那天你干嘛去了？😏`],
        silly: [`📭 <b>${date}</b> 记忆缺失！\n\n这一天被你跳过了 hhh 🤪`],
        wise: [`📭 <b>${date}</b> 没有记录\n\n有些日子选择沉默，那也是一种语言 ${emoji()}`],
      };
      return pick(msgs[trait] || msgs.gentle);
    }

    // ── 搜索无结果 ──
    case 'empty_search': {
      const { query } = vars;
      const msgs = {
        gentle: [`🔍 没有找到关于 "<b>${esc(query)}</b>" 的日记\n\n也许那段记忆还没被写下来呢 ${emoji()}`],
        sassy: [`🔍 "<b>${esc(query)}</b>" ？不存在的！\n\n你是不是记错了？还是根本没写过？🤨`],
        silly: [`🔍 搜索 "<b>${esc(query)}</b>" 返回 0 条结果！\n\n你的记忆库里没有这东西 hhh 🤪`],
        wise: [`🔍 关于 "<b>${esc(query)}</b>"，没有找到记录\n\n有些事物，记在心里比写在纸上更深刻 ${emoji()}`],
      };
      return pick(msgs[trait] || msgs.gentle);
    }

    // ── 心情选中提示 ──
    case 'mood_selected': {
      const { mood, moodEmoji } = vars;
      const msgs = {
        gentle: [`已选心情 ${moodEmoji} <b>${mood}</b>\n现在发一条消息写今天的日记吧～ ✍️\n\n<i>（直接发文字，不用加心情词）</i>`],
        sassy: [`${moodEmoji} <b>${mood}</b> 是吧？行！\n来，写吧——今天发生了什么？😏\n\n<i>（直接发文字，不用加心情词）</i>`],
        silly: [`${moodEmoji} <b>${mood}</b> 模式已激活！\n开始你的表演～ 🎤\n\n<i>（直接发文字，不用加心情词）</i>`],
        wise: [`${moodEmoji} <b>${mood}</b>\n情绪是水，文字是舟\n写下来吧\n\n<i>（直接发文字，不用加心情词）</i>`],
      };
      return pick(msgs[trait] || msgs.gentle);
    }

    // ── 情绪选择面板提示 ──
    case 'moods_prompt': {
      const msgs = {
        gentle: [`🎭 <b>选一个今天的心情</b>\n\n选好后直接发文字写日记 👇 ${emoji()}`],
        sassy: [`🎭 <b>今天是什么心情？</b>\n\n说实话，别敷衍我 😏👇`],
        silly: [`🎭 <b>来，给你的今天打个 tag！</b>\n\n选完就能开始输出了 🤪👇`],
        wise: [`🎭 <b>此刻的你，是哪一种颜色？</b>\n\n选好后直接发文字写日记 👇 ${emoji()}`],
      };
      return pick(msgs[trait] || msgs.gentle);
    }

    // ── 继续写提示 ──
    case 'write_prompt': {
      const msgs = {
        gentle: [`继续写吧～直接发文字就会追加到今天的日记 ✍️ ${emoji()}`],
        sassy: [`来吧，继续写！别让本姬等太久 😏\n直接发文字就会追加到今天的日记 ✍️`],
        silly: [`请开始你的表演！🎤\n直接发文字就会追加到今天的日记 ✍️ ${emoji()}`],
        wise: [`还有什么想说的吗？\n直接发文字，它会和今天的日记融为一体 ✍️ ${emoji()}`],
      };
      return pick(msgs[trait] || msgs.gentle);
    }

    // ── 早安问候 ──
    case 'morning': {
      const msgs = {
        gentle: [
          `早安呀！新的一天开始了 ☀️ ${emoji()}\n\n今天有什么想记录的吗？\n开心的、期待的、想做的事——都值得被记住 ✍️`,
          `早上好～又是崭新的一天呢 ${emoji()}\n\n愿你今天遇到美好的小事\n记得写下来告诉我哦 ✍️`,
        ],
        sassy: [
          `早！起床了！😏\n\n别睡了，今天的日记还等着你呢\n让本姬看看你今天能写出什么花样 ✍️`,
          `早啊～今天居然自己醒了？不错嘛 💅\n\n快来写日记，别让本姬的连续天数统计断掉 ✍️`,
        ],
        silly: [
          `叮咚叮咚！你的日记姬闹钟响了！⏰🤪\n\n新的一天，新的吐槽素材！\n快来填充今天的记忆格子 ✍️`,
          `早！今天的日记副本已刷新！📜🤪\n\n请玩家前往记忆大厅领取今日任务 ✍️`,
        ],
        wise: [
          `早安 ${emoji()}\n\n每一个清晨都是重新开始的机会\n今天，你想写下什么故事？✍️`,
          `晨光已至 ${emoji()}\n\n昨日已归档，今日尚空白\n你准备在其中填入什么？✍️`,
        ],
      };
      return pick(msgs[trait] || msgs.gentle);
    }

    // ── 晚间提醒 ──
    case 'evening_reminder': {
      const msgs = {
        gentle: [
          `🌙 晚上好～${emoji()}\n\n今天还没有写日记哦\n开心的、难过的、有趣的——都值得被记住 ✍️`,
          `🌙 夜深了 ${emoji()}\n\n今天很忙吗？别忘了给自己留几句话的时间\n写下来，然后安心睡吧 ✍️`,
        ],
        sassy: [
          `🌙 喂！今天还没写日记呢！😤\n\n别偷懒，快来补上！\n本姬可不想看到你的连续天数断掉 💅`,
          `🌙 还在刷手机？🙄\n\n今天的日记格子还空着呢\n快点写完再去玩 ✍️`,
        ],
        silly: [
          `🌙 滴滴——记忆危机警告！⚠️🤪\n\n今天的日记格子还是空的！\n再不写今天的记忆就要蒸发了 hhh ✍️`,
          `🌙 检测到日记缺失！🛸🤪\n\n本姬的记忆雷达在报警\n请立即投放今日记忆 ✍️`,
        ],
        wise: [
          `🌙 一天即将过去 ${emoji()}\n\n今天有什么想对自己说的吗？\n文字是时间的锚，写下来吧 ✍️`,
          `🌙 夜深了 ${emoji()}\n\n回望今天，有没有一个瞬间\n值得在记忆里多停留一会儿？✍️`,
        ],
      };
      return pick(msgs[trait] || msgs.gentle);
    }

    // ── 非文字消息（图片/视频/语音已支持；这里是位置、名片、投票等不支持的类型）──
    case 'non_text': {
      const msgs = {
        gentle: [`📝 这个类型的消息日记姬还接不住呢～${emoji()}\n文字、图片、视频、语音都可以直接发 ★`],
        sassy: [`📝 这什么奇怪消息？😏\n文字、图片、视频、语音才收，别的免谈`],
        silly: [`📝 404 格式拒绝接收！🤪\n文字图片视频语音通通可以，这个不行～`],
        wise: [`📝 这类消息无法入录 ${emoji()}\n文字、影像、声音，才是日记的归处`],
      };
      return pick(msgs[trait] || msgs.gentle);
    }

    // ── 未知命令 ──
    case 'unknown_command': {
      const msgs = {
        gentle: [`🤔 不认识的命令呢～\n点下方按钮操作吧 👇 ${emoji()}`],
        sassy: [`🤔 这什么命令？本姬不认识 😏\n老实点用下面的按钮吧 👇`],
        silly: [`🤔 404 命令未找到！🤪\n你是不是在试图 hack 本姬？\n老实点用按钮吧 👇`],
        wise: [`🤔 这个指令尚未被记录\n不妨从下面的按钮开始 👇 ${emoji()}`],
      };
      return pick(msgs[trait] || msgs.gentle);
    }

    // ── 每日提问引导 ──
    case 'question_intro': {
      const msgs = {
        gentle: [`💭 <b>日记姬的提问</b>\n\n`],
        sassy: [`💭 <b>来，问你个问题</b>\n\n`],
        silly: [`💭 <b>今日灵魂拷问！</b>\n\n`],
        wise: [`💭 <b>今日之问</b>\n\n`],
      };
      return pick(msgs[trait] || msgs.gentle);
    }

    // ── 没有足够日记提问 ──
    case 'question_no_data': {
      const msgs = {
        gentle: [`💭 最近日记不多，还没想到好问题～\n多写几篇日记，我就能更好地了解你啦 ✍️ ${emoji()}`],
        sassy: [`💭 日记太少，本姬想不出好问题！😤\n多写几篇再来～现在脑子空空 💅`],
        silly: [`💭 数据库不足！无法生成问题 🤪\n请投喂更多日记以解锁此功能 ✍️`],
        wise: [`💭 素材尚浅，难以成问\n继续写吧，积累本身就是答案 ✍️ ${emoji()}`],
      };
      return pick(msgs[trait] || msgs.gentle);
    }

    // ── 发出空日记提示 ──
    case 'export_empty': {
      const { yearMonth } = vars;
      const [y, m] = (yearMonth || '').split('-');
      const label = y && m ? `${y}年${parseInt(m, 10)}月` : '该月';
      const msgs = {
        gentle: [`📭 <b>${label}</b> 没有日记，无需导出 ${emoji()}`],
        sassy: [`📭 <b>${label}</b> 空空如也！\n导出什么？导出寂寞吗？😏`],
        silly: [`📭 <b>${label}</b> 零条记录！\n导出文件大小为 0KB hhh 🤪`],
        wise: [`📭 <b>${label}</b> 一片空白\n空白也是一种完整 ${emoji()}`],
      };
      return pick(msgs[trait] || msgs.gentle);
    }

    // ── 人物档案为空 ──
    case 'people_empty': {
      const msgs = {
        gentle: [`👥 还没有认识任何人呢～\n在日记里提到朋友、家人、同事，我会帮你记住他们的一切 💕 ${emoji()}`],
        sassy: [`👥 社交圈为零！😏\n日记里多提提身边的人，本姬帮你建档案～`],
        silly: [`👥 人物档案库：空！🤪\n快去日记里写写你的朋友家人～\n本姬想认识他们！`],
        wise: [`👥 你世界里的人，尚未被记录\n在日记中提起他们吧——每一次提及，都是一次确认 ${emoji()}`],
      };
      return pick(msgs[trait] || msgs.gentle);
    }

    // ── 人物不存在 ──
    case 'person_not_found': {
      const { name } = vars;
      const msgs = {
        gentle: [`🤔 没有找到 "<b>${esc(name)}</b>" 的档案呢～\n用 /people 看看我认识谁？${emoji()}`],
        sassy: [`🤔 "<b>${esc(name)}</b>" 是谁？本姬不认识！😏\n用 /people 查查我认识的人吧～`],
        silly: [`🤔 404 人物未找到！"<b>${esc(name)}</b>" 不在数据库中 🤪\n/people 查看现有人物列表～`],
        wise: [`🤔 "<b>${esc(name)}</b>" 尚未被记录\n他/她也许还未来到你的日记中 ${emoji()}`],
      };
      return pick(msgs[trait] || msgs.gentle);
    }

    default:
      return '';
  }
}
