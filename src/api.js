// ============================================================
// 日记姬 (Diary Jii) — API 端点 + Web Reader HTML
// ============================================================

import { verifyWebToken } from './db.js';
import { generateInsightHTML } from './insights.js';
import { safeJsonParse } from './utils.js';

// ── Web API：按月返回日记列表 ──

export async function serveDiaryListAPI(env, yearMonth, request) {
  const headers = {
    'Content-Type': 'application/json;charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  };

  const reqUrl = new URL(request.url);
  const webToken = reqUrl.searchParams.get('t');
  const tokenUserId = await verifyWebToken(env, webToken);
  if (!tokenUserId) {
    return new Response(JSON.stringify({ error: 'no_access', message: '需要访问权限，请从 Telegram Bot 获取链接' }), { status: 403, headers });
  }

  try {
    const entries = await env.DB.prepare(
      `SELECT e.id, e.date, e.mood, e.content, e.created_at
       FROM entries e WHERE e.user_id = ? AND e.date LIKE ? ORDER BY e.date ASC`
    ).bind(tokenUserId, yearMonth + '%').all();

    const moods = { '开心': '😊', '难过': '😢', '焦虑': '😰', '平静': '😌', '兴奋': '🤩',
                    '疲惫': '😫', '感恩': '🙏', '生气': '😤', '期待': '✨', '无聊': '🥱' };

    const enriched = [];
    for (const e of (entries.results || [])) {
      let tags = [];
      try {
        const tagRows = await env.DB.prepare(
          `SELECT t.name, et.source FROM tags t
           INNER JOIN entry_tags et ON t.id = et.tag_id WHERE et.entry_id = ?`
        ).bind(e.id).all();
        tags = (tagRows.results || []).map(t => ({ name: t.name, source: t.source }));
      } catch { /* ignore */ }
      enriched.push({ ...e, tags });
    }

    return new Response(JSON.stringify({ entries: enriched, moods }), { headers });
  } catch (err) {
    console.error('serveDiaryListAPI error:', err.message);
    return new Response(JSON.stringify({ error: 'internal_error' }), { status: 500, headers });
  }
}

// ── Web API：报告列表 ──

export async function serveReportsListAPI(env, request) {
  const headers = {
    'Content-Type': 'application/json;charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  };
  const reqUrl = new URL(request.url);
  const webToken = reqUrl.searchParams.get('t');
  const tokenUserId = await verifyWebToken(env, webToken);
  if (!tokenUserId) return new Response(JSON.stringify({ reports: [] }), { headers });

  try {
    const reports = await env.DB.prepare(
      'SELECT id, scope_type, scope_start, scope_end, entry_count, telegraph_url, tokens, created_at FROM insight_reports WHERE user_id = ? ORDER BY created_at DESC LIMIT 50'
    ).bind(tokenUserId).all();
    return new Response(JSON.stringify({ reports: reports.results }), { headers });
  } catch (err) {
    return new Response(JSON.stringify({ reports: [] }), { headers });
  }
}

// ── Web：serve Insight HTML ──

export async function serveInsightHTML(env, pathname, request) {
  const reqUrl = new URL(request.url);
  const webToken = reqUrl.searchParams.get('t');
  const tokenUserId = await verifyWebToken(env, webToken);

  // 安全：未认证一律返回 404，防止通过 HTTP 状态码差异枚举报告 ID
  // 但如果是合法用户访问自己的报告（带有效 token），给出友好提示
  const notFound = () => new Response('Not Found', { status: 404 });

  const rawId = pathname.split('/').pop();
  const id = parseInt(rawId);
  if (!id) return notFound();

  // 同时按 ID + user_id 查询 — 已认证与未认证均返回 404
  const report = await env.DB.prepare(
    'SELECT * FROM insight_reports WHERE id = ? AND user_id = ?'
  ).bind(id, tokenUserId || 0).first();
  if (!report) {
    // 如果是已知用户但报告不属于他（或不存在），返回友好的 403
    if (tokenUserId) {
      return new Response(
        `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>需要登录</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#fcfcfb;color:#333}@media(prefers-color-scheme:dark){body{background:#1a1a19;color:#fff}}.card{text-align:center;max-width:480px;padding:40px}.card h1{font-size:1.5rem}.card p{color:#898781;font-size:.9rem}</style></head>
<body><div class="card"><h1>🔒 需要访问权限</h1><p>请通过 Telegram Bot 发出的链接访问此页面，不要直接分享 URL。</p></div></body></html>`,
        { status: 403, headers: { 'Content-Type': 'text/html;charset=utf-8' } }
      );
    }
    return notFound();
  }

  const rawData = safeJsonParse(report.raw_data);
  if (!rawData) return new Response('Invalid report data', { status: 500 });

  const workerOrigin = `${reqUrl.protocol}//${reqUrl.hostname}`;
  const html = generateInsightHTML(rawData,
    `${report.scope_start} ~ ${report.scope_end}`,
    report.scope_start, report.scope_end, report.entry_count, workerOrigin);

  return new Response(html, {
    headers: { 'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
  });
}

// ── Web Reader 主页 HTML ──

export function makeWebReaderHTML(env) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"><title>日记姬 — Web 阅读器</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="X-Content-Type-Options" content="nosniff">
<meta http-equiv="X-Frame-Options" content="DENY">
<style>
  *,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
  :root{
    --bg:#fcfcfb;--card:#ffffff;--text:#0b0b0b;--text2:#52514e;--muted:#898781;
    --accent:#2a78d6;--border:#e1e0d9;--hover:#f5f4f1;
  }
  @media(prefers-color-scheme:dark){
    :root{
      --bg:#1a1a19;--card:#242423;--text:#ffffff;--text2:#c3c2b7;--muted:#898781;
      --accent:#3987e5;--border:#2c2c2a;--hover:#2a2a28;
    }
  }
  body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--text);min-height:100vh}
  .container{max-width:720px;margin:0 auto;padding:32px 20px 60px}
  h1{font-size:1.8rem;margin-bottom:6px;display:flex;align-items:center;gap:10px}
  h1 .logo{font-size:2rem}
  .subtitle{color:var(--text2);font-size:.9rem;margin-bottom:32px}
  .tabs{display:flex;gap:0;border-bottom:2px solid var(--border);margin-bottom:24px}
  .tab{padding:10px 18px;border:none;background:none;font-size:.9rem;cursor:pointer;color:var(--muted);border-bottom:2px solid transparent;margin-bottom:-2px;transition:color .15s}
  .tab:hover{color:var(--text)}
  .tab.active{color:var(--accent);border-bottom-color:var(--accent);font-weight:600}
  .tab-content{display:none}.tab-content.active{display:block}
  .card{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:20px;margin-bottom:12px}
  .card h2{font-size:1.1rem;margin-bottom:8px}
  .entry{padding:16px 0;border-bottom:1px solid var(--border)}.entry:last-child{border-bottom:none}
  .entry-header{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}
  .entry-date{font-weight:700;font-size:1rem}.entry-mood{font-size:.85rem;color:var(--text2)}
  .entry-content{font-size:.9rem;line-height:1.7;white-space:pre-wrap;color:var(--text2)}
  .entry-content .divider{display:block;text-align:center;color:var(--muted);margin:12px 0;font-size:.8rem}
  .entry-tags{margin-top:8px;font-size:.8rem}
  .entry-tags span{display:inline-block;background:var(--hover);padding:2px 8px;border-radius:5px;margin:2px 3px 2px 0;color:var(--text2)}
  .month-nav{display:flex;align-items:center;gap:12px;margin-bottom:16px}
  .month-nav button{padding:6px 14px;border:1px solid var(--border);border-radius:6px;background:var(--card);color:var(--text);cursor:pointer;font-size:.85rem}
  .month-nav button:hover{background:var(--hover)}
  .month-nav .current{font-weight:700;min-width:120px;text-align:center}
  .date-form{display:flex;gap:8px;align-items:center}
  .date-form input{padding:8px 12px;border:1px solid var(--border);border-radius:6px;background:var(--card);color:var(--text);font-size:.9rem}
  .date-form button,.btn{padding:8px 16px;border:none;border-radius:6px;background:var(--accent);color:#fff;cursor:pointer;font-size:.9rem;font-weight:600}
  .date-form button:hover,.btn:hover{opacity:.9}
  .empty{text-align:center;padding:48px 20px;color:var(--muted)}
  .empty .big{font-size:3rem;display:block;margin-bottom:12px}
  .link-card{display:block;padding:16px 18px;border:1px solid var(--border);border-radius:10px;margin-bottom:8px;text-decoration:none;color:var(--text);transition:background .15s}
  .link-card:hover{background:var(--hover)}.link-card .icon{font-size:1.3rem;margin-right:8px}.link-card .meta{font-size:.8rem;color:var(--muted);margin-top:4px}
  .loading{text-align:center;padding:32px;color:var(--muted)}
  footer{text-align:center;font-size:.75rem;color:var(--muted);padding:20px 0;border-top:1px solid var(--border);margin-top:32px}
  footer a{color:var(--accent);text-decoration:none}
</style>
</head>
<body>
<div class="container">
  <h1><span class="logo">🌸</span> 日记姬</h1>
  <p class="subtitle">Telegram 日记 Bot 的 Web 阅读器 — 查看日记 · 分析报告</p>

  <div class="tabs">
    <button class="tab active" data-tab="diary">📖 日记</button>
    <button class="tab" data-tab="reports">🧠 分析报告</button>
    <button class="tab" data-tab="about">ℹ️ 关于</button>
  </div>

  <div class="tab-content active" id="tab-diary">
    <div class="card" style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px">
      <div class="month-nav">
        <button id="prev-month">← 上月</button>
        <span class="current" id="current-month-display">加载中…</span>
        <button id="next-month">下月 →</button>
      </div>
      <div class="date-form">
        <input type="date" id="date-input" />
        <button id="go-date">跳转</button>
      </div>
    </div>
    <div id="diary-feed"><div class="loading">加载中…</div></div>
  </div>

  <div class="tab-content" id="tab-reports">
    <div class="card">
      <h2>🧠 心理/社交关系分析</h2>
      <p style="font-size:.85rem;color:var(--text2);margin-bottom:12px">
        使用海德尔 P-O-X、认知失调、结构平衡等社会心理学模型，从日记中提取数据，生成可视化分析报告。
      </p>
      <p style="font-size:.8rem;color:var(--muted)">
        💡 在 Telegram Bot 中发送 <code>/insights</code> 即可生成新报告。已有报告会自动出现在这里。
      </p>
    </div>
    <div id="reports-feed"><div class="loading">加载中…</div></div>
  </div>

  <div class="tab-content" id="tab-about">
    <div class="card">
      <h2>ℹ️ 关于日记姬</h2>
      <p style="font-size:.9rem;line-height:1.7;color:var(--text2)">
        日记姬是一个运行在 Cloudflare Workers 上的 Telegram 日记机器人。
        你可以通过 Telegram Bot 写日记，AI 会自动帮你打标签、提取记忆、建立人物档案，
        还能用社会心理学模型分析你的社交关系。
      </p>
      <p style="font-size:.9rem;line-height:1.7;color:var(--text2);margin-top:8px">
        <i>隐私说明：启用 AI 功能后，日记内容将通过加密连接发送至 DeepSeek API 进行分析。</i>
      </p>
      <p style="font-size:.9rem;line-height:1.7;color:var(--text2);margin-top:8px">
        在 Telegram 搜索
        <a href="https://t.me/${env.BOT_USERNAME || 'your_bot'}" style="color:var(--accent)">@${env.BOT_USERNAME || 'your_bot'}</a>
        开始使用。
      </p>
    </div>
    <div class="card">
      <h2>🔗 功能链接</h2>
      <a class="link-card" href="#" id="link-today">
        <span class="icon">📅</span> 查看今天日记
        <div class="meta" id="today-date-display">—</div>
      </a>
      <a class="link-card" href="#" id="link-export">
        <span class="icon">📤</span> 获取月度导出链接
        <div class="meta">在 Bot 中使用 /export 导出日记文件</div>
      </a>
      <a class="link-card" href="https://t.me/${env.BOT_USERNAME || 'your_bot'}" target="_blank" rel="noopener noreferrer">
        <span class="icon">💬</span> 打开 Telegram Bot
        <div class="meta">@${env.BOT_USERNAME || 'your_bot'}</div>
      </a>
    </div>
    <footer>
      <p>🌸 日记姬 · Cloudflare Workers + D1 · AI powered by DeepSeek</p>
    </footer>
  </div>
</div>

<script>
(function(){
  const pageUrl = new URL(location.href);
  const webToken = pageUrl.searchParams.get('t') || '';
  const tokenSuffix = webToken ? '?t=' + encodeURIComponent(webToken) : '';
  if (!webToken) {
    document.getElementById('diary-feed').innerHTML = '<div class="empty"><span class="big">🔒</span><p>需要访问权限</p><p style="font-size:.85rem;margin-top:8px">请从 Telegram Bot 中获取链接</p></div>';
    document.getElementById('reports-feed').innerHTML = '<div class="empty"><span class="big">🔒</span><p>需要访问权限</p></div>';
  }

  document.querySelectorAll('.tab').forEach(t => {
    t.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(x => x.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach(x => x.classList.remove('active'));
      t.classList.add('active');
      const target = document.getElementById('tab-' + t.dataset.tab);
      if (target) target.classList.add('active');
    });
  });

  let currentYM = '';
  function todayStr(){ const d=new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }
  function thisMonth(){ return todayStr().slice(0,7); }
  function fmtMonth(ym){ const [y,m]=ym.split('-'); return y+'年'+parseInt(m)+'月'; }
  function shiftMonth(ym,d){ const d2=new Date(ym+'-01T00:00:00+08:00'); d2.setMonth(d2.getMonth()+d); return d2.getFullYear()+'-'+String(d2.getMonth()+1).padStart(2,'0'); }

  async function loadDiary(ym){
    currentYM = ym;
    document.getElementById('current-month-display').textContent = fmtMonth(ym);
    const feed = document.getElementById('diary-feed');
    feed.innerHTML = '<div class="loading">加载中…</div>';
    try {
      const resp = await fetch('/?list=' + encodeURIComponent(ym) + tokenSuffix);
      if (resp.status === 403) { feed.innerHTML = '<div class="empty"><span class="big">🔒</span><p>访问权限不足</p></div>'; return; }
      const data = await resp.json();
      if (!data.entries || data.entries.length === 0) {
        feed.innerHTML = '<div class="empty"><span class="big">📭</span><p>' + fmtMonth(ym) + '还没有日记</p></div>';
        return;
      }
      let html = '';
      for (const e of data.entries) {
        const mood = data.moods[e.mood] || '';
        const content = e.content || '';
        const parts = content.split(/\\n*─{5,}\\n*/);
        let contentHtml = parts.map((p,i) => {
          p = p.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
          let tagHtml = '';
          const segTags = (e.tags||[]).filter(t => t.source === 'ai');
          if (segTags.length > 0) tagHtml = '<div class="entry-tags">' + segTags.map(t => '<span>#' + t.name.replace(/&/g,'&amp;').replace(/</g,'&lt;') + '</span>').join('') + '</div>';
          return p + tagHtml;
        }).join('<span class="divider">──────────</span>');
        const dateDisplay = e.date;
        const dayOfWeek = ['日','一','二','三','四','五','六'][new Date(e.date + 'T00:00:00+08:00').getDay()];
        html += '<div class="entry"><div class="entry-header"><span class="entry-date">' + dateDisplay + ' 周' + dayOfWeek + '</span>' + (mood ? '<span class="entry-mood">' + mood + '</span>' : '') + '</div><div class="entry-content">' + contentHtml + '</div></div>';
      }
      feed.innerHTML = html;
    } catch(e) {
      feed.innerHTML = '<div class="empty"><span class="big">⚠️</span><p>加载失败</p></div>';
    }
  }

  async function loadReports() {
    const feed = document.getElementById('reports-feed');
    feed.innerHTML = '<div class="loading">加载中…</div>';
    try {
      const resp = await fetch('/?reports=1' + tokenSuffix);
      const data = await resp.json();
      const reports = data.reports || [];
      if (reports.length === 0) {
        feed.innerHTML = '<div class="empty"><span class="big">📭</span><p>暂无分析报告</p><p style="font-size:.85rem;margin-top:8px">在 Bot 中发送 /insights 生成报告</p></div>';
        return;
      }
      let html = '';
      for (const r of reports) {
        const scopeLabel = r.scope_start + ' ~ ' + r.scope_end;
        html += '<a class="link-card" href="/insight/' + r.id + tokenSuffix + '"><span class="icon">🧠</span> ' + scopeLabel + '<div class="meta">' + r.entry_count + ' 篇日记 · ' + new Date(r.created_at + 'Z').toLocaleDateString('zh-CN') + (r.telegraph_url ? ' · 已发布到 Telegraph' : '') + '</div></a>';
      }
      feed.innerHTML = html;
    } catch(e) {
      feed.innerHTML = '<div class="empty"><span class="big">⚠️</span><p>加载失败</p></div>';
    }
  }

  document.getElementById('prev-month').addEventListener('click', () => loadDiary(shiftMonth(currentYM || thisMonth(), -1)));
  document.getElementById('next-month').addEventListener('click', () => loadDiary(shiftMonth(currentYM || thisMonth(), 1)));
  document.getElementById('go-date').addEventListener('click', () => {
    const v = document.getElementById('date-input').value;
    if (v) loadDiary(v.slice(0,7));
  });

  document.getElementById('link-today').addEventListener('click', (e) => { e.preventDefault(); loadDiary(todayStr().slice(0,7)); });
  document.getElementById('link-export').addEventListener('click', (e) => { e.preventDefault(); loadDiary(thisMonth()); });

  document.getElementById('date-input').value = todayStr();
  document.getElementById('today-date-display').textContent = todayStr();
  loadDiary(thisMonth());
  loadReports();
})();
</script>
</body>
</html>`;
}
