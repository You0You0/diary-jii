// ============================================================
// 日记姬 (Diary Jii) — Worker 入口
// 部署目标: Cloudflare Workers + D1
// ============================================================

import { today } from './utils.js';
import {
  handleWebhook, handleSetup, handleCronReminder,
  handleMorningGreeting, handleMonthlyBackup,
} from './handlers.js';
import { handleCronInsight } from './insight_cron.js';
import { handleCronMemory } from './memory.js';
import { serveDiaryListAPI, serveReportsListAPI, serveInsightHTML, makeWebReaderHTML } from './api.js';
import { checkRate, getClientIP } from './ratelimit.js';

export default {
  // Cron 定时触发
  async scheduled(event, env, ctx) {
    switch (event.cron) {
      case '0 0 * * *':     // 每天早上 08:00 UTC+8
        await handleMorningGreeting(env);
        // 记忆回填 + 自画像刷新（失败不影响早安推送）
        try { await handleCronMemory(env); } catch (e) { console.error('[scheduled] memory cron failed:', e.message); }
        break;
      case '0 13 * * *':   // 每晚 21:00 UTC+8
        await handleCronReminder(env);
        break;
      case '0 2 1 * *':    // 每月 1 号
        await handleMonthlyBackup(env);
        break;
      case '0 4 * * 1':    // 每周一 12:00 UTC+8 — 预生成上周+本周复盘报告
        await handleCronInsight(env);
        break;
      default:
        console.log('Unknown cron pattern:', event.cron);
    }
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      switch (path) {
        case '/webhook': {
          if (request.method !== 'POST') return new Response('Use POST', { status: 405 });
          const update = await request.json();
          await handleWebhook(env, update, ctx);
          return new Response('OK');
        }
        case '/cron/reminder': {
          const reqUrl = new URL(request.url);
          // 如果配置了 CRON_SECRET 则校验，未配置时拒绝外部访问
          const secret = env.CRON_SECRET;
          if (secret && reqUrl.searchParams.get('key') !== secret) {
            return new Response('Forbidden', { status: 403 });
          }
          if (!secret) {
            return new Response('Forbidden — set CRON_SECRET to enable this endpoint', { status: 403 });
          }
          return handleCronReminder(env);
        }
        case '/cron/morning': {
          const reqUrl = new URL(request.url);
          const secret = env.CRON_SECRET;
          if (secret && reqUrl.searchParams.get('key') !== secret) {
            return new Response('Forbidden', { status: 403 });
          }
          if (!secret) {
            return new Response('Forbidden — set CRON_SECRET to enable this endpoint', { status: 403 });
          }
          return handleMorningGreeting(env);
        }
        case '/cron/memory': {
          // 手动触发记忆回填：/cron/memory?key=CRON_SECRET[&n=8&ai=3&profile=1]
          // 每次处理一批，返回 remaining_*；不为 0 就再访问一次
          const reqUrl = new URL(request.url);
          const secret = env.CRON_SECRET;
          if (!secret || reqUrl.searchParams.get('key') !== secret) {
            return new Response('Forbidden — set CRON_SECRET to enable this endpoint', { status: 403 });
          }
          const clamp = (v, d, max) => Math.min(Math.max(parseInt(v) || d, 0), max);
          return handleCronMemory(env, {
            maxIndex: clamp(reqUrl.searchParams.get('n'), 8, 50),
            maxExtract: clamp(reqUrl.searchParams.get('ai'), 3, 10),
            forceProfile: reqUrl.searchParams.get('profile') === '1',
          });
        }
        case '/cron/backup': {
          const reqUrl = new URL(request.url);
          const secret = env.CRON_SECRET;
          if (secret && reqUrl.searchParams.get('key') !== secret) {
            return new Response('Forbidden', { status: 403 });
          }
          if (!secret) {
            return new Response('Forbidden — set CRON_SECRET to enable this endpoint', { status: 403 });
          }
          return handleMonthlyBackup(env);
        }
        case '/cron': {
          const reqUrl = new URL(request.url);
          const secret = env.CRON_SECRET;
          if (secret && reqUrl.searchParams.get('key') !== secret) {
            return new Response('Forbidden', { status: 403 });
          }
          if (!secret) {
            return new Response('Forbidden — set CRON_SECRET to enable this endpoint', { status: 403 });
          }
          return handleCronReminder(env);
        }
        case '/setup': {
          const reqUrl = new URL(request.url);
          const secret = env.CRON_SECRET;
          if (secret && reqUrl.searchParams.get('key') !== secret) {
            return new Response('Forbidden', { status: 403 });
          }
          if (!secret) {
            return new Response('Forbidden — set CRON_SECRET to enable this endpoint', { status: 403 });
          }
          return handleSetup(env, request);
        }
        case '/health':
          return new Response(JSON.stringify({
            status: 'ok',
            time: new Date().toISOString(),
            today: today(),
          }), { headers: { 'Content-Type': 'application/json' } });
        default:
          // API 端点 — 应用速率限制
          if (path === '/' || path === '') {
            const qs = url.searchParams;
            if (qs.has('list') || qs.has('reports')) {
              const ip = getClientIP(request);
              const { allowed } = checkRate(`api:${ip}`, 60);
              if (!allowed) {
                return new Response(JSON.stringify({ error: 'rate_limited' }), {
                  status: 429,
                  headers: { 'Content-Type': 'application/json', 'Retry-After': '60' },
                });
              }
            }
            if (qs.has('list')) return serveDiaryListAPI(env, qs.get('list'), request);
            if (qs.has('reports')) return serveReportsListAPI(env, request);
          }
          // 心理分析报告 HTML 页面
          if (path.startsWith('/insight/')) {
            const ip = getClientIP(request);
            const { allowed } = checkRate(`insight:${ip}`, 30);
            if (!allowed) {
              return new Response('Too Many Requests', {
                status: 429,
                headers: { 'Content-Type': 'text/plain', 'Retry-After': '60' },
              });
            }
            return serveInsightHTML(env, path, request);
          }

          // Web Reader 主页
          return new Response(makeWebReaderHTML(env), {
            headers: { 'Content-Type': 'text/html;charset=utf-8' },
          });
      }
    } catch (err) {
      console.error('fetch error:', err.message);
      return new Response('Internal Server Error', { status: 500 });
    }
  },
};
