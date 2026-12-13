// ============================================================
// 日记姬 (Diary Jii) — SVG 图表生成辅助函数
// ============================================================

export function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function _svgBalanceBar(balanced, unbalanced) {
  const total = balanced + unbalanced;
  if (total === 0) return '<svg width="400" height="40"><text x="0" y="20" fill="#898781" font-size="12">无数据</text></svg>';
  const W = 400, H = 40, pad = 2;
  const balW = total > 0 ? Math.max((balanced / total) * (W - pad), balanced > 0 ? 4 : 0) : 0;
  const unbW = total > 0 ? Math.max((unbalanced / total) * (W - pad), unbalanced > 0 ? 4 : 0) : 0;
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="平衡/不平衡占比">
  <rect x="0" y="4" width="${balW}" height="32" rx="4" fill="#1baf7a"/>
  <text x="${Math.max(balW / 2, 14)}" y="25" fill="#fff" font-size="12" font-weight="700" text-anchor="middle">✅ ${balanced} 平衡</text>
  <rect x="${balW + pad}" y="4" width="${unbW}" height="32" rx="4" fill="#e34948"/>
  ${unbalanced > 0 ? `<text x="${balW + pad + Math.max(unbW / 2, 14)}" y="25" fill="#fff" font-size="12" font-weight="700" text-anchor="middle">⚠️ ${unbalanced} 不平衡</text>` : ''}
</svg>`;
}

export function _svgDissoBar(disso) {
  if (disso.length === 0) return '<svg width="400" height="40"><text x="0" y="20" fill="#898781" font-size="12">无数据</text></svg>';
  const counts = { high: 0, medium: 0, low: 0 };
  disso.forEach(d => { if (counts[d.severity] !== undefined) counts[d.severity]++; });
  const maxC = Math.max(1, ...Object.values(counts));
  const W = 300, H = 120, barW = 60, gap = 30;
  const colors = { high: '#e34948', medium: '#eda100', low: '#1baf7a' };
  const labels = { high: '高', medium: '中', low: '低' };
  let svg = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="失调严重度分布">`;
  let x = 20;
  for (const sev of ['high', 'medium', 'low']) {
    const h = (counts[sev] / maxC) * (H - 30);
    const y = H - h - 16;
    svg += `<rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="4" fill="${colors[sev]}"/>`;
    svg += `<text x="${x + barW / 2}" y="${y - 6}" fill="currentColor" font-size="12" font-weight="700" text-anchor="middle">${counts[sev]}</text>`;
    svg += `<text x="${x + barW / 2}" y="${H - 2}" fill="#898781" font-size="11" text-anchor="middle">${labels[sev]}严重度</text>`;
    x += barW + gap;
  }
  svg += '</svg>';
  return svg;
}

export function _svgSentimentBar(relationships) {
  if (!relationships || relationships.length === 0) return '<svg width="400" height="40"><text x="0" y="20" fill="#898781" font-size="12">数据不足</text></svg>';
  const rows = relationships.slice(0, 8);
  const H = rows.length * 28 + 10, W = 400, leftW = 110, barMax = W - leftW - 20;
  let svg = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="人物情感分布">`;
  rows.forEach((r, i) => {
    const y = i * 28 + 14;
    const color = r.sentiment === 'positive' ? '#1baf7a' : r.sentiment === 'negative' ? '#e34948' : r.sentiment === 'mixed' ? '#eda100' : '#898781';
    svg += `<text x="0" y="${y + 5}" fill="currentColor" font-size="13">${escHtml(r.name)}</text>`;
    svg += `<text x="${leftW - 5}" y="${y + 5}" fill="#898781" font-size="11" text-anchor="end">${escHtml(r.relationship || '')}</text>`;
    svg += `<rect x="${leftW}" y="${y - 4}" width="${barMax}" height="16" rx="3" fill="none" stroke="var(--gridline, #e1e0d9)" stroke-width="1"/>`;
    svg += `<circle cx="${leftW + barMax / 2}" cy="${y + 4}" r="6" fill="${color}"/>`;
  });
  svg += '</svg>';
  return svg;
}

/**
 * 海德尔 P-O-X 社交关系网络节点-连线图。
 * 力导向布局 + 直线连线 + 人物头像节点 + 暗色背景。
 */
export function _svgNetworkGraph(triads, abx, relationships, sb, personRelations) {
  const W = 1200, H = 900;
  const cx = W / 2, cy = H / 2;

  // 1. 收集所有节点
  const nodeSet = new Map();
  nodeSet.set('我', { name: '我', type: 'self', sentiment: 'neutral' });

  for (const t of triads) {
    if (t.o && !nodeSet.has(t.o)) nodeSet.set(t.o, { name: t.o, type: 'person', sentiment: 'neutral' });
    const xid = `x_${t.x}`;
    if (t.x && !nodeSet.has(xid)) nodeSet.set(xid, { name: t.x, type: 'object', sentiment: 'neutral' });
  }
  for (const a of abx) {
    if (a.b && !nodeSet.has(a.b)) nodeSet.set(a.b, { name: a.b, type: 'person', sentiment: 'neutral' });
    const xid = `x_${a.x}`;
    if (a.x && !nodeSet.has(xid)) nodeSet.set(xid, { name: a.x, type: 'object', sentiment: 'neutral' });
  }
  for (const r of (relationships || [])) {
    if (nodeSet.has(r.name)) nodeSet.get(r.name).sentiment = r.sentiment || 'neutral';
  }
  if (sb && sb.clusters) {
    for (const c of sb.clusters) {
      for (const m of (c.members || [])) {
        if (!nodeSet.has(m)) nodeSet.set(m, { name: m, type: 'person', sentiment: 'neutral' });
      }
    }
  }
  for (const pr of (personRelations || [])) {
    if (pr.from && !nodeSet.has(pr.from)) nodeSet.set(pr.from, { name: pr.from, type: 'person', sentiment: 'neutral' });
    if (pr.to && !nodeSet.has(pr.to)) nodeSet.set(pr.to, { name: pr.to, type: 'person', sentiment: 'neutral' });
  }

  // 2. 收集所有边
  // 策略：四个来源有不同的可信度
  //   person_relations（AI 专门分析）> triads/ABX（从三角关系推导）> clusters（聚合推断）
  //   因此先收集 triads/ABX/聚类，再让 person_relations 覆盖同对人已有的边

  function deriveABXSign(attraction, agreement) {
    // 纽科姆 A-B-X 二维矩阵
    if (agreement) {
      return attraction === 'low' ? 'neutral' : '+';
    } else {
      return attraction === 'high' ? '-' : (attraction === 'low' ? 'neutral' : '-');
    }
  }

  const edges = [];
  const undirectedKey = (a, b) => [a, b].sort().join('|::|');
  const directedKey = (a, b) => `${a}→${b}`;
  const seenUndirected = new Set();  // 用于 triads/ABX/clusters
  const edgeByKey = new Map();       // key → index in edges[]，方便覆盖

  // 第 1 遍：三元组边（无向，优先级最低 — 仅在没有更精确来源时使用）
  for (const t of triads) {
    const xid = `x_${t.x}`;
    for (const [from, to, sign] of [
      ['我', t.o, t.p_to_o],
      ['我', xid, t.p_to_x],
      [t.o, xid, t.o_to_x]
    ]) {
      if (!from || !to) continue;
      const key = undirectedKey(from, to);
      if (!seenUndirected.has(key)) {
        seenUndirected.add(key);
        const idx = edges.length;
        edges.push({ from, to, sign: sign === '-' ? '-' : '+', source: 'triad', balanced: t.balanced, isObjectEdge: true });
        edgeByKey.set(key, idx);
      }
    }
  }

  // 第 2 遍：ABX 边（无向，"我"与其他人的关系，改进的符号推导）
  for (const a of abx) {
    if (!a.b) continue;
    const key = undirectedKey('我', a.b);
    const sign = deriveABXSign(a.attraction, a.agreement);
    if (!seenUndirected.has(key)) {
      seenUndirected.add(key);
      const idx = edges.length;
      edges.push({ from: '我', to: a.b, sign, source: 'abx', balanced: true, isPersonRelation: true });
      edgeByKey.set(key, idx);
    }
  }

  // 第 3 遍：聚类边 — 不再自动给聚类成员之间画边
  // 聚类的作用是视觉分组提示，不是关系断言
  // 如果有人物之间确实存在关系，应该由 person_relations 来表达

  // 第 4 遍：person_relations（有向，可信度最高 — 覆盖同对人已有的边）
  for (const pr of (personRelations || [])) {
    if (!pr.from || !pr.to) continue;
    const key = undirectedKey(pr.from, pr.to);
    const sign = pr.sign === '-' || pr.sign === 'negative' ? '-' : pr.sign === '+' || pr.sign === 'positive' ? '+' : 'neutral';

    if (edgeByKey.has(key)) {
      // 用 AI 给出的人际关系正负号覆盖
      const idx = edgeByKey.get(key);
      edges[idx].sign = sign;
      edges[idx].source = 'person_relation';
      edges[idx].isPersonRelation = true;
    } else {
      seenUndirected.add(key);
      const idx = edges.length;
      edges.push({ from: pr.from, to: pr.to, sign, source: 'person_relation', balanced: true, isPersonRelation: true });
      edgeByKey.set(key, idx);
    }
  }

  // 第 5 遍：从命名模式推导隐含人物关系（如"佳祥妈妈"和"佳祥"）
  // 这些是 AI 可能遗漏但从名字明显能看出的关系
  const personNames = [...nodeSet.keys()].filter(n => n !== '我' && !n.startsWith('x_'));
  for (const a of personNames) {
    for (const b of personNames) {
      if (a === b) continue;
      const key = undirectedKey(a, b);
      if (seenUndirected.has(key)) continue;

      let inferredRel = null;
      // "佳祥妈妈" / "佳祥的父亲" → "佳祥"
      const bareA = a.replace(/的?(妈妈|爸爸|父亲|母亲|家长|女儿|儿子|孩子|老公|老婆|丈夫|妻子)/g, '');
      const bareB = b.replace(/的?(妈妈|爸爸|父亲|母亲|家长|女儿|儿子|孩子|老公|老婆|丈夫|妻子)/g, '');
      if (bareA !== a && bareA === b) inferredRel = '+';
      if (bareB !== b && bareB === a) inferredRel = '+';
      // "张三" 和 "张三妻子" / "李四老公"
      if (!inferredRel && (a.includes(b) || b.includes(a))) {
        // one name fully contained in another — likely related
        const shorter = a.length < b.length ? a : b;
        if (shorter.length >= 2) inferredRel = '+';
      }

      if (inferredRel) {
        seenUndirected.add(key);
        const idx = edges.length;
        edges.push({ from: a, to: b, sign: inferredRel, source: 'inferred_name', balanced: true, isPersonRelation: true });
        edgeByKey.set(key, idx);
      }
    }
  }

  if (edges.length === 0) {
    return `<svg width="${W}" height="60" viewBox="0 0 ${W} 60" role="img"><rect width="${W}" height="60" rx="8" fill="#111"/><text x="${W/2}" y="34" fill="#666" font-size="13" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif">数据不足，无法绘制关系网络图</text></svg>`;
  }

  // 3. 力导向布局
  const allNodes = [...nodeSet.values()];
  const nodeIdx = new Map();
  allNodes.forEach((n, i) => nodeIdx.set(n.name, i));

  const N = allNodes.length;
  const px = new Array(N);
  const py = new Array(N);

  for (let i = 0; i < N; i++) {
    const seed = (i * 2654435761) >>> 0;
    const rng = ((seed * 1103515245 + 12345) >>> 0) / 4294967296;
    px[i] = 80 + (W - 160) * rng;
    const rng2 = (((seed + 1) * 1103515245 + 12345) >>> 0) / 4294967296;
    py[i] = 80 + (H - 160) * rng2;
  }

  const selfIdx = nodeIdx.get('我');
  if (selfIdx !== undefined) {
    px[selfIdx] = cx;
    py[selfIdx] = cy - 40;
  }

  const REPULSION = 8000, SPRING_K = 0.04, IDEAL_LEN = 180, CENTER_K = 0.003, DAMPING = 0.75, ITERATIONS = 400;

  const edgeIndices = [];
  for (const e of edges) {
    const a = nodeIdx.get(e.from), b = nodeIdx.get(e.to);
    if (a !== undefined && b !== undefined) edgeIndices.push([a, b]);
  }

  for (let iter = 0; iter < ITERATIONS; iter++) {
    const fx = new Array(N).fill(0), fy = new Array(N).fill(0);

    for (let i = 0; i < N; i++) {
      for (let j = i + 1; j < N; j++) {
        let dx = px[j] - px[i], dy = py[j] - py[i];
        let dist = Math.sqrt(dx * dx + dy * dy);
        if (dist < 1) dist = 1;
        // 使用 Coulomb 律 F = k/(d²+1)，不截断，保证远距离节点也能互斥散开
        const force = REPULSION / (dist * dist + 1);
        const fx2 = (dx / dist) * force, fy2 = (dy / dist) * force;
        fx[i] -= fx2; fy[i] -= fy2;
        fx[j] += fx2; fy[j] += fy2;
      }
    }

    for (const [a, b] of edgeIndices) {
      let dx = px[b] - px[a], dy = py[b] - py[a];
      let dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < 1) dist = 1;
      const force = (dist - IDEAL_LEN) * SPRING_K;
      const fx2 = (dx / dist) * force, fy2 = (dy / dist) * force;
      fx[a] += fx2; fy[a] += fy2;
      fx[b] -= fx2; fy[b] -= fy2;
    }

    for (let i = 0; i < N; i++) {
      fx[i] += (cx - px[i]) * CENTER_K;
      fy[i] += (cy - py[i]) * CENTER_K;
    }

    for (let i = 0; i < N; i++) {
      if (i === selfIdx) {
        px[i] += fx[i] * DAMPING * 0.5;
        py[i] += fy[i] * DAMPING * 0.5;
      } else {
        px[i] += fx[i] * DAMPING;
        py[i] += fy[i] * DAMPING;
      }
      if (px[i] < 50) px[i] = 50;
      if (px[i] > W - 50) px[i] = W - 50;
      if (py[i] < 50) py[i] = 50;
      if (py[i] > H - 50) py[i] = H - 50;
    }
  }

  // 碰撞解决：推开重叠节点
  const MIN_NODE_DIST = 64;
  for (let pass = 0; pass < 20; pass++) {
    let hasCollision = false;
    for (let i = 0; i < N; i++) {
      for (let j = i + 1; j < N; j++) {
        const dx = px[j] - px[i], dy = py[j] - py[i];
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist < MIN_NODE_DIST && dist > 0.01) {
          hasCollision = true;
          const overlap = MIN_NODE_DIST - dist;
          const ndx = dx / dist, ndy = dy / dist;
          px[i] -= ndx * overlap * 0.5;
          py[i] -= ndy * overlap * 0.5;
          px[j] += ndx * overlap * 0.5;
          py[j] += ndy * overlap * 0.5;
        }
      }
    }
    // 碰撞解决后轻量边界钳制
    for (let i = 0; i < N; i++) {
      if (px[i] < 30) px[i] = 30;
      if (px[i] > W - 30) px[i] = W - 30;
      if (py[i] < 30) py[i] = 30;
      if (py[i] > H - 30) py[i] = H - 30;
    }
    if (!hasCollision) break;
  }

  const positions = new Map();
  for (let i = 0; i < N; i++) positions.set(allNodes[i].name, { x: px[i], y: py[i] });

  const connectedNodes = new Set();
  for (const e of edges) { connectedNodes.add(e.from); connectedNodes.add(e.to); }

  // 4. 构建 SVG
  const svgParts = [
    `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="社交关系网络图" xmlns="http://www.w3.org/2000/svg">`,
    '<defs>',
    '<style>',
    '  text { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Hiragino Sans GB", "Source Han Sans CN", sans-serif; }',
    '</style>',
    '<clipPath id="avatar-clip"><circle cx="0" cy="0" r="28"/></clipPath>',
    '<clipPath id="avatar-clip-small"><circle cx="0" cy="0" r="22"/></clipPath>',
    '</defs>',
    `<rect width="${W}" height="${H}" fill="#0d0d0d" rx="8"/>`,
  ];

  // 画边
  for (const e of edges) {
    const fromPos = positions.get(e.from), toPos = positions.get(e.to);
    if (!fromPos || !toPos) continue;
    let strokeColor, strokeWidth, opacity, dashArray;
    if (e.sign === 'neutral') {
      strokeColor = '#888';
      strokeWidth = e.isObjectEdge ? 1.5 : 2;
      opacity = 0.5;
      dashArray = '6,4';
    } else {
      strokeColor = e.sign === '-' ? '#2ec4e8' : '#e8837a';
      strokeWidth = e.isObjectEdge ? 1.5 : 2.5;
      opacity = 0.7;
      dashArray = '';
    }
    svgParts.push(`<line x1="${fromPos.x.toFixed(1)}" y1="${fromPos.y.toFixed(1)}" x2="${toPos.x.toFixed(1)}" y2="${toPos.y.toFixed(1)}" stroke="${strokeColor}" stroke-width="${strokeWidth}" opacity="${opacity}"${dashArray ? ` stroke-dasharray="${dashArray}"` : ''} stroke-linecap="round"/>`);
  }

  // 画节点
  for (const n of allNodes) {
    const pos = positions.get(n.name);
    if (!pos) continue;

    const isConnected = connectedNodes.has(n.name);
    const isSelf = n.type === 'self';
    const rawLabel = n.name.startsWith('x_') ? n.name.slice(2) : n.name;
    const displayLabel = rawLabel.length > 8 ? rawLabel.slice(0, 7) + '…' : rawLabel;
    const r = isSelf ? 32 : isConnected ? 26 : 20;
    const fillColor = isSelf ? '#5b9ef5' : isConnected ? '#4a4a4a' : '#2a2a2a';
    const strokeColor = isSelf ? '#8fc4ff' : isConnected ? '#888' : '#444';
    const strokeW = isSelf ? 3 : isConnected ? 2 : 1;
    const opacity = isConnected ? 1 : 0.5;

    svgParts.push(`<g transform="translate(${pos.x.toFixed(1)},${pos.y.toFixed(1)})" opacity="${opacity}">`);
    svgParts.push(`<title>${escHtml(isSelf ? '我' : displayLabel)}</title>`);
    svgParts.push(`<circle cx="0" cy="0" r="${r}" fill="${fillColor}" stroke="${strokeColor}" stroke-width="${strokeW}"/>`);

    if (isSelf) {
      svgParts.push(`<text x="0" y="0" fill="#fff" font-size="18" font-weight="700" text-anchor="middle" dominant-baseline="central">我</text>`);
    } else {
      const headCY = -r * 0.32, headR = r * 0.28;
      const bodyTop = headCY + headR, bodyBot = r * 0.45;
      const shoulderW = r * 0.58;
      svgParts.push(`<circle cx="0" cy="${headCY.toFixed(1)}" r="${headR.toFixed(1)}" fill="#999" opacity="0.8"/>`);
      svgParts.push(`<path d="M ${(-shoulderW).toFixed(1)} ${bodyBot.toFixed(1)} Q ${(-shoulderW).toFixed(1)} ${bodyTop.toFixed(1)} 0 ${bodyTop.toFixed(1)} Q ${shoulderW.toFixed(1)} ${bodyTop.toFixed(1)} ${shoulderW.toFixed(1)} ${bodyBot.toFixed(1)} Z" fill="#999" opacity="0.7"/>`);
    }

    if (!isSelf) {
      svgParts.push(`<text x="0" y="${(r + 16).toFixed(1)}" fill="#aaa" font-size="12" font-weight="500" text-anchor="middle">${escHtml(displayLabel)}</text>`);
    }
    svgParts.push('</g>');
  }

  svgParts.push('</svg>');
  return svgParts.join('\n');
}
