// ============================================================
// 日记姬 (Diary Jii) — 简易速率限制
// 基于内存计数器，适合 Cloudflare Workers 单实例场景
// ============================================================

const rateMap = new Map();

/**
 * 检查给定 key 是否超过速率限制
 * @param {string} key - 限流标识（如 IP 地址）
 * @param {number} maxRequests - 时间窗口内最大请求数
 * @param {number} windowMs - 时间窗口（毫秒）
 * @returns {{ allowed: boolean, remaining: number }}
 */
export function checkRate(key, maxRequests = 60, windowMs = 60000) {
  const now = Date.now();
  let entry = rateMap.get(key);

  if (!entry || now > entry.resetTime) {
    entry = { count: 0, resetTime: now + windowMs };
    rateMap.set(key, entry);
  }

  entry.count++;
  const remaining = Math.max(0, maxRequests - entry.count);
  const allowed = entry.count <= maxRequests;

  // 定期清理过期条目（每 1000 次检查触发一次）
  if (Math.random() < 0.001) {
    for (const [k, v] of rateMap) {
      if (now > v.resetTime) rateMap.delete(k);
    }
  }

  return { allowed, remaining };
}

/**
 * 从 Request 中提取客户端 IP
 */
export function getClientIP(request) {
  // Cloudflare 始终会设置 CF-Connecting-IP 头，优先使用
  const cfConnectingIP = request.headers.get('CF-Connecting-IP');
  if (cfConnectingIP) return cfConnectingIP;
  // 回退链
  const forwarded = request.headers.get('X-Forwarded-For')
    || request.headers.get('X-Real-IP');
  if (forwarded) return forwarded.split(',')[0].trim();
  // 最终回退：CF 数据中心代号（仅用于区分流量来源，非精确 IP）
  const cf = request.cf;
  if (cf) return cf.colo || 'unknown';
  return 'unknown';
}
