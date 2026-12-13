// ============================================================
// 日记姬 (Diary Jii) — 复盘报告 Cron 预生成
// ============================================================
// 每周一自动为每个用户预生成「上周 + 本周 + 上月」复盘报告缓存，
// 用户 /insights 时即可秒开。失败静默（不为难用户）。

import { today, shiftDate } from './utils.js';
import { listEntriesInRange, getEntryInsightsInRange, getPersonProfiles, getAllMemories, getInsightReport, saveInsightReport, getAllUsers } from './db.js';
import { buildDeterministicInsights, generateReportNarrative } from './insights.js';

// 安全：与 cron_locks 同思路，防止 Cron 意外重复触发时重复烧 token
async function acquireLock(env) {
  try {
    const last = await env.DB.prepare(
      "SELECT last_run FROM cron_locks WHERE cron_name = 'weekly_insight'"
    ).bind().first();
    // 22 小时内只跑一次
    const MIN_INTERVAL_MS = 22 * 60 * 60 * 1000;
    const now = Date.now();
    if (last && (now - new Date(last.last_run + 'Z').getTime()) < MIN_INTERVAL_MS) {
      return false;
    }
    await env.DB.prepare(
      "INSERT OR REPLACE INTO cron_locks (cron_name, last_run) VALUES ('weekly_insight', datetime('now'))"
    ).run();
    return true;
  } catch (e) {
    console.warn('[handleCronInsight] lock check failed:', e.message);
    return false;
  }
}

export async function handleCronInsight(env) {
  if (!(await acquireLock(env))) {
    console.log('[handleCronInsight] too soon, skip');
    return new Response(JSON.stringify({ ok: true, skipped: true }), { headers: { 'Content-Type': 'application/json' } });
  }

  const users = await getAllUsers(env);
  let generated = 0;

  for (const userId of users) {
    try {
      // 上周 + 本周：7 天窗口（含今日本周），生成两份
      const now = today();
      const weekStart = shiftDate(now, -6);
      const lastWeekEnd = shiftDate(now, -7);
      const lastWeekStart = shiftDate(now, -13);

      const scopes = [
        { scopeType: 'week', start: weekStart, end: now, label: '本周（最近 7 天）' },
        { scopeType: 'week', start: lastWeekStart, end: lastWeekEnd, label: '上周' },
      ];

      for (const scope of scopes) {
        // 已有缓存则跳过（不重复生成）
        const cached = await getInsightReport(env, userId, scope.start, scope.end);
        if (cached) continue;

        const [entries, entryInsights, profiles, memoriesAll] = await Promise.all([
          listEntriesInRange(env, userId, scope.start, scope.end),
          getEntryInsightsInRange(env, userId, scope.start, scope.end),
          getPersonProfiles(env, userId).catch(() => []),
          getAllMemories(env, userId).catch(() => []),
        ]);
        if (entries.length < 3) continue; // 数据太少不生成

        const memories = memoriesAll.filter(m => m.date >= scope.start && m.date <= scope.end);
        const deterministic = buildDeterministicInsights(entries, entryInsights, profiles, memories);
        const narrative = await generateReportNarrative(env, userId, deterministic, scope.label).catch(() => null);

        const rawData = {
          version: 2,
          entry_count: entries.length,
          deterministic,
          narrative: narrative || { summary: '', highlights: [], suggestions: [], _failed: true },
          tokens: narrative?._tokens || 0,
        };
        await saveInsightReport(env, userId, scope.scopeType, scope.start, scope.end,
          entries.length, rawData, narrative?._tokens || 0);
        generated++;
      }
    } catch (e) {
      console.error(`[handleCronInsight] user ${userId} failed:`, e.message);
    }
  }

  console.log(`[handleCronInsight] done, generated=${generated} users=${users.length}`);
  return new Response(JSON.stringify({ ok: true, generated, users: users.length }), {
    headers: { 'Content-Type': 'application/json' },
  });
}
