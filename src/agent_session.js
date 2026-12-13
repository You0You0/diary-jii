import { getUserPreference, setUserPreference } from './db.js';

export const AGENT_SESSION_MINUTES = 10;
export const AGENT_ROUTE_CHOICE = 'route_expired_agent_text';
const sessionKey = chatId => `agent_session:${chatId}`;
const nextExpiry = () => String(Date.now() + AGENT_SESSION_MINUTES * 60_000);

export async function readAgentSession(env, userId, chatId) {
  const value = await getUserPreference(env, userId, sessionKey(chatId));
  if (value === null) return { mode: 'diary' };
  const expiresAt = Number(value);
  if (!Number.isSafeInteger(expiresAt) || expiresAt < 1) throw new Error('Invalid Agent session expiry');
  return { mode: expiresAt > Date.now() ? 'agent' : 'expired', value };
}

export function openAgentSession(env, userId, chatId) {
  return setUserPreference(env, userId, sessionKey(chatId), nextExpiry());
}

export async function extendAgentSession(env, userId, chatId, previousValue) {
  // A delayed request must not recreate a session after the user switches to diary.
  await env.DB.prepare(
    "UPDATE user_preferences SET value = ?, updated_at = datetime('now') WHERE user_id = ? AND key = ? AND value = ?"
  ).bind(nextExpiry(), userId, sessionKey(chatId), previousValue).run();
}

export async function closeAgentSession(env, userId, chatId) {
  await env.DB.prepare('DELETE FROM user_preferences WHERE user_id = ? AND key = ?')
    .bind(userId, sessionKey(chatId)).run();
}

export function agentSessionMarkup() {
  return { inline_keyboard: [[
    { text: '✍️ 回到日记', callback_data: 'agent_session_end' },
    { text: '🏠 菜单', callback_data: 'start' },
  ]] };
}

export async function queueExpiredAgentMessage(env, userId, chatId, messageId, text) {
  // Deduplicate Telegram redelivery of the same message. Keep one card target per message.
  const actionId = `route:${chatId}:${messageId}`;
  await env.DB.prepare(
    `DELETE FROM agent_pending WHERE user_id = ? AND chat_id = ? AND tool_name = ?
     AND created_at < datetime('now', '-1 day')`
  ).bind(userId, chatId, AGENT_ROUTE_CHOICE).run();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO agent_pending (user_id, chat_id, action_id, tool_name, tool_args, description)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(userId, chatId, actionId, AGENT_ROUTE_CHOICE, JSON.stringify({ text }), 'Agent 会话过期后的消息去向').run();
  return actionId;
}

export async function claimExpiredAgentMessage(env, userId, chatId, actionId) {
  const scope = `action_id = ? AND user_id = ? AND chat_id = ? AND tool_name = ? AND status = 'pending'
    AND created_at >= datetime('now', '-1 day')`;
  const args = [actionId, userId, chatId, AGENT_ROUTE_CHOICE];
  const row = await env.DB.prepare(`SELECT tool_args FROM agent_pending WHERE ${scope}`).bind(...args).first();
  if (!row) return null;
  const { text } = JSON.parse(row.tool_args);
  if (typeof text !== 'string' || !text) return null;
  const result = await env.DB.prepare(
    `UPDATE agent_pending SET status = 'routed', tool_args = '{}' WHERE ${scope}`
  ).bind(...args).run();
  return result.meta?.changes === 1 ? text : null;
}
