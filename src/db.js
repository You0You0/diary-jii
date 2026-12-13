// ============================================================
// 日记姬 (Diary Jii) — 数据库操作层
// ============================================================

import { today, nowTime, safeJsonParse, recalcSentiment, calcStreak, shiftDate, extractKeywords } from './utils.js';
import { CONV_STATES } from './constants.js';

// ── 日记主表 ──

export async function getEntry(env, userId, date) {
  return env.DB.prepare(
    'SELECT * FROM entries WHERE user_id = ? AND date = ?'
  ).bind(userId, date).first();
}

export async function saveEntry(env, userId, content, mood) {
  const date = today();
  const now = new Date().toISOString();
  const timePrefix = `[${nowTime()}] `;
  const timestampedContent = timePrefix + content;
  const existing = await getEntry(env, userId, date);
  if (existing) {
    const newContent = existing.content + '\n\n' + '─'.repeat(10) + '\n\n' + timePrefix + content;
    const newMood = mood || existing.mood;
    await env.DB.prepare(
      'UPDATE entries SET content = ?, mood = ?, updated_at = ? WHERE id = ?'
    ).bind(newContent, newMood, now, existing.id).run();
    const segCount = newContent.split(/\n*─{5,}\n*/).length;
    return { action: 'appended', mood: newMood, length: content.length, id: existing.id, segCount };
  }
  await env.DB.prepare(
    'INSERT INTO entries (user_id, date, content, mood, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(userId, date, timestampedContent, mood || null, now, now).run();
  const created = await getEntry(env, userId, date);
  return { action: 'created', mood, length: content.length, id: created?.id };
}

export async function searchEntries(env, userId, query) {
  const r = await env.DB.prepare(
    'SELECT * FROM entries WHERE user_id = ? AND content LIKE ? ORDER BY date DESC LIMIT 10'
  ).bind(userId, `%${query}%`).all();
  return r.results;
}

export async function listEntries(env, userId, yearMonth) {
  const r = await env.DB.prepare(
    'SELECT date, mood, created_at, substr(content, 1, 100) as preview FROM entries WHERE user_id = ? AND date LIKE ? ORDER BY date DESC'
  ).bind(userId, `${yearMonth}%`).all();
  return r.results;
}

export async function getStats(env, userId, yearMonth) {
  const [moodStats, total, streak] = await Promise.all([
    env.DB.prepare('SELECT mood, COUNT(*) as count FROM entries WHERE user_id = ? AND date LIKE ? GROUP BY mood ORDER BY count DESC')
      .bind(userId, `${yearMonth}%`).all(),
    env.DB.prepare('SELECT COUNT(*) as total FROM entries WHERE user_id = ? AND date LIKE ?')
      .bind(userId, `${yearMonth}%`).first(),
    env.DB.prepare("SELECT date FROM entries WHERE user_id = ? AND date <= date('now') ORDER BY date DESC LIMIT 60")
      .bind(userId).all(),
  ]);
  return { total: total.total, moods: moodStats.results, streak: calcStreak(streak.results.map(r => r.date)) };
}

export async function exportEntries(env, userId, yearMonth) {
  const r = await env.DB.prepare(
    'SELECT * FROM entries WHERE user_id = ? AND date LIKE ? ORDER BY date ASC'
  ).bind(userId, `${yearMonth}%`).all();
  return r.results;
}

export async function getAllUsers(env) {
  const r = await env.DB.prepare('SELECT DISTINCT user_id FROM entries').all();
  return r.results.map(r => r.user_id);
}

// ── 多账号绑定 ──
// account_links: 别名账号 → 主账号（数据所属 user_id）。bind_codes: 一次性绑定码。
// 懒创建，幂等，未手动迁移 schema 也能用。

async function ensureLinkTables(env) {
  try {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS account_links (
        alias_id   BIGINT PRIMARY KEY,
        owner_id   BIGINT NOT NULL,
        created_at TEXT   NOT NULL DEFAULT (datetime('now'))
      )`
    ).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS bind_codes (
        code       TEXT PRIMARY KEY,
        owner_id   BIGINT NOT NULL,
        expires_at TEXT   NOT NULL
      )`
    ).run();
  } catch (e) {
    console.warn('[account_links] ensure table failed:', e.message);
  }
}

// 返回该 Telegram 账号实际使用的数据 user_id（未绑定则是自己）
export async function resolveOwnerId(env, tgId) {
  try {
    await ensureLinkTables(env);
    const r = await env.DB.prepare('SELECT owner_id FROM account_links WHERE alias_id = ?').bind(tgId).first();
    return r ? r.owner_id : tgId;
  } catch (e) {
    console.warn('[resolveOwnerId] failed:', e.message);
    return tgId;
  }
}

export async function createBindCode(env, ownerId) {
  await ensureLinkTables(env);
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const code = Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
  await env.DB.prepare("DELETE FROM bind_codes WHERE expires_at < datetime('now') OR owner_id = ?").bind(ownerId).run();
  await env.DB.prepare("INSERT INTO bind_codes (code, owner_id, expires_at) VALUES (?, ?, datetime('now', '+10 minutes'))")
    .bind(code, ownerId).run();
  return code;
}

// 兑换绑定码。返回 { ok, ownerId } 或 { ok:false, reason }
export async function redeemBindCode(env, code, aliasId) {
  await ensureLinkTables(env);
  const row = await env.DB.prepare("SELECT owner_id FROM bind_codes WHERE code = ? AND expires_at >= datetime('now')")
    .bind(code.toUpperCase()).first();
  if (!row) return { ok: false, reason: 'invalid' };
  if (String(row.owner_id) === String(aliasId)) return { ok: false, reason: 'self' };
  const own = await env.DB.prepare('SELECT COUNT(*) as c FROM entries WHERE user_id = ?').bind(aliasId).first();
  if (own && own.c > 0) return { ok: false, reason: 'has_entries' };
  // 先消耗绑定码（单次有效），消耗成功才写入关联
  const del = await env.DB.prepare('DELETE FROM bind_codes WHERE code = ?').bind(code.toUpperCase()).run();
  if (!del.meta || del.meta.changes < 1) return { ok: false, reason: 'invalid' };
  await env.DB.prepare('INSERT OR REPLACE INTO account_links (alias_id, owner_id) VALUES (?, ?)')
    .bind(aliasId, row.owner_id).run();
  return { ok: true, ownerId: row.owner_id };
}

export async function listLinkedAccounts(env, ownerId) {
  await ensureLinkTables(env);
  const r = await env.DB.prepare('SELECT alias_id, created_at FROM account_links WHERE owner_id = ? ORDER BY created_at').bind(ownerId).all();
  return r.results;
}

// 定时消息的接收方：主账号 + 所有绑定账号
export async function getNotifyChatIds(env, ownerId) {
  try {
    const aliases = await listLinkedAccounts(env, ownerId);
    return [ownerId, ...aliases.map(a => a.alias_id)];
  } catch {
    return [ownerId];
  }
}

export async function unlinkAccount(env, ownerId, aliasId) {
  await ensureLinkTables(env);
  const r = await env.DB.prepare('DELETE FROM account_links WHERE alias_id = ? AND owner_id = ?').bind(aliasId, ownerId).run();
  return (r.meta?.changes || 0) > 0;
}

export async function hasEntryForDate(env, userId, date) {
  const r = await env.DB.prepare(
    'SELECT COUNT(*) as c FROM entries WHERE user_id = ? AND date = ?'
  ).bind(userId, date).first();
  return r.c > 0;
}

// ── 多媒体附件 ──

// 安全：懒创建 + 幂等 + 兼容旧表缺列，兼容未手动迁移 schema.sql 的部署
async function ensureMediaTable(env) {
  try {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS entry_media (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id       INTEGER NOT NULL,
        user_id        BIGINT  NOT NULL,
        media_type     TEXT    NOT NULL,
        file_id        TEXT    NOT NULL,
        file_unique_id TEXT,
        thumb_file_id  TEXT,
        caption        TEXT,
        write_seq      INTEGER NOT NULL DEFAULT 0,
        ai_desc        TEXT,
        created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
      )`
    ).run();
    // 兼容已创建的旧表：补列（列已存在时会抛错，忽略即可）
    try {
      await env.DB.prepare('ALTER TABLE entry_media ADD COLUMN ai_desc TEXT').run();
    } catch { /* 列已存在 */ }
    try {
      await env.DB.prepare('ALTER TABLE entry_media ADD COLUMN thumb_file_id TEXT').run();
    } catch { /* 列已存在 */ }
  } catch (e) {
    console.warn('[entry_media] ensure table failed:', e.message);
  }
}

export async function saveEntryMedia(env, data) {
  const { entryId, userId, mediaType, fileId, fileUniqueId, thumbFileId, caption, writeSeq = 0 } = data;
  await ensureMediaTable(env);
  const r = await env.DB.prepare(
    `INSERT INTO entry_media (entry_id, user_id, media_type, file_id, file_unique_id, thumb_file_id, caption, write_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(entryId, userId, mediaType, fileId, fileUniqueId || null, thumbFileId || null, caption || null, writeSeq).run();
  return r?.meta?.last_row_id || null;
}

export async function getEntryMedia(env, entryId, offset = 0, limit = 50) {
  if (!entryId) return [];
  try {
    const r = await env.DB.prepare(
      'SELECT * FROM entry_media WHERE entry_id = ? ORDER BY id ASC LIMIT ? OFFSET ?'
    ).bind(entryId, limit, offset).all();
    return r.results;
  } catch (e) {
    // 表可能尚未创建（未迁移 schema），当作没有附件
    console.warn('[entry_media] get failed (table missing?):', e.message);
    return [];
  }
}

/** 写入媒体的 AI 描述（图片/视频封面识别结果，幂等） */
export async function updateEntryMediaDesc(env, mediaId, aiDesc) {
  if (!mediaId || !aiDesc) return false;
  try {
    await env.DB.prepare('UPDATE entry_media SET ai_desc = ? WHERE id = ?').bind(aiDesc.slice(0, 500), mediaId).run();
    return true;
  } catch (e) {
    console.warn('[entry_media] update ai_desc failed:', e.message);
    return false;
  }
}

// 安全：仅按 entry_id 查询，调用方需确保已校验 user_id 归属
export async function countEntryMedia(env, entryId) {
  if (!entryId) return 0;
  try {
    const r = await env.DB.prepare(
      'SELECT COUNT(*) as c FROM entry_media WHERE entry_id = ?'
    ).bind(entryId).first();
    return r?.c || 0;
  } catch {
    return 0;
  }
}

// ── 自我画像 ──

export async function getSelfProfile(env, userId) {
  try {
    return await env.DB.prepare(
      'SELECT * FROM self_profile WHERE user_id = ?'
    ).bind(userId).first();
  } catch {
    return null;
  }
}

// ── 回收站（软删除）──

async function ensureDeletedTable(env) {
  try {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS deleted_entries (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id    BIGINT NOT NULL,
        entry_id   INTEGER NOT NULL,
        date       TEXT NOT NULL,
        content    TEXT NOT NULL,
        mood       TEXT,
        backup     TEXT NOT NULL,
        deleted_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(entry_id)
      )`
    ).run();
  } catch (e) {
    console.warn('[deleted_entries] ensure table failed:', e.message);
  }
}

/**
 * 删除前将日记完整快照（正文/标签/媒体/记忆/记忆索引/记忆链接）备份到回收站。
 * 返回备份记录 entry_id 或 null（无该日记/备份失败）。
 */
export async function backupEntryForDelete(env, entryId) {
  const entry = await env.DB.prepare('SELECT * FROM entries WHERE id = ?').bind(entryId).first();
  if (!entry) return null;

  const [tagsRes, mediaRes, mem, mi, linksRes] = await Promise.all([
    env.DB.prepare(
      `SELECT t.name, et.source, et.write_seq FROM entry_tags et
       INNER JOIN tags t ON et.tag_id = t.id WHERE et.entry_id = ?`
    ).bind(entryId).all().catch(() => ({ results: [] })),
    env.DB.prepare('SELECT * FROM entry_media WHERE entry_id = ?').bind(entryId).all().catch(() => ({ results: [] })),
    env.DB.prepare('SELECT * FROM entry_memories WHERE entry_id = ?').bind(entryId).first().catch(() => null),
    env.DB.prepare('SELECT * FROM memory_index WHERE entry_id = ?').bind(entryId).first().catch(() => null),
    env.DB.prepare(
      'SELECT * FROM memory_links WHERE source_entry_id = ? OR target_entry_id = ?'
    ).bind(entryId, entryId).all().catch(() => ({ results: [] })),
  ]);

  const stripRow = (row) => {
    if (!row) return null;
    const { id, ...rest } = row;
    return rest;
  };

  const backup = JSON.stringify({
    tags: tagsRes?.results || [],
    media: mediaRes?.results || [],
    memories: stripRow(mem),
    memory_index: stripRow(mi),
    links: (linksRes?.results || []).map(stripRow),
  });

  await ensureDeletedTable(env);
  await env.DB.prepare(
    `INSERT INTO deleted_entries (user_id, entry_id, date, content, mood, backup)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(entry_id) DO UPDATE SET
       backup = excluded.backup, deleted_at = datetime('now')`
  ).bind(entry.user_id, entry.id, entry.date, entry.content, entry.mood, backup).run();

  return entry.id;
}

export async function getDeletedEntryByDate(env, userId, date) {
  try {
    return await env.DB.prepare(
      'SELECT * FROM deleted_entries WHERE user_id = ? AND date = ?'
    ).bind(userId, date).first();
  } catch {
    return null;
  }
}

export async function listDeletedEntries(env, userId, limit = 20) {
  try {
    const r = await env.DB.prepare(
      'SELECT date, mood, content, deleted_at FROM deleted_entries WHERE user_id = ? ORDER BY deleted_at DESC LIMIT ?'
    ).bind(userId, limit).all();
    return r.results;
  } catch {
    return [];
  }
}

/**
 * 从回收站完整恢复一篇日记（正文/标签/媒体/记忆/记忆索引/记忆链接）。
 * 返回 { ok, restored, skipped } 或 { ok: false, error }。
 */
export async function restoreDeletedEntry(env, backupRow) {
  // 安全：该日期已有新日记时禁止恢复（entries 有 UNIQUE(user_id, date)）
  const conflict = await env.DB.prepare(
    'SELECT id FROM entries WHERE user_id = ? AND date = ?'
  ).bind(backupRow.user_id, backupRow.date).first();
  if (conflict) {
    return { ok: false, error: `${backupRow.date} 已有新日记，无法覆盖恢复。可先删除当天日记或用文字把它们合并。` };
  }

  const backup = JSON.parse(backupRow.backup || '{}');
  try {
    await env.DB.prepare(
      `INSERT INTO entries (id, user_id, date, content, mood, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`
    ).bind(
      backupRow.entry_id, backupRow.user_id, backupRow.date,
      backupRow.content, backupRow.mood, backupRow.deleted_at, new Date().toISOString()
    ).run();
  } catch (e) {
    return { ok: false, error: `恢复正文失败: ${e.message}` };
  }

  let restored = 0, skipped = 0;

  // 标签（getOrCreateTag 会恢复 usage_count）
  for (const t of backup.tags || []) {
    try {
      const tag = await getOrCreateTag(env, t.name, backupRow.user_id);
      if (!tag) { skipped++; continue; }
      await env.DB.prepare(
        `INSERT INTO entry_tags (entry_id, tag_id, user_id, source, write_seq)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT(entry_id, tag_id) DO NOTHING`
      ).bind(backupRow.entry_id, tag.id, backupRow.user_id, t.source || 'manual', t.write_seq || 0).run();
      restored++;
    } catch { skipped++; }
  }

  // 媒体附件
  for (const m of backup.media || []) {
    try {
      await saveEntryMedia(env, {
        entryId: backupRow.entry_id, userId: backupRow.user_id,
        mediaType: m.media_type, fileId: m.file_id, fileUniqueId: m.file_unique_id,
        caption: m.caption, writeSeq: m.write_seq || 0,
      });
      restored++;
    } catch { skipped++; }
  }

  // 记忆提取
  if (backup.memories) {
    try {
      const mem = backup.memories;
      await env.DB.prepare(
        `INSERT OR REPLACE INTO entry_memories (entry_id, user_id, date, facts, people, events, topics, emotions)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        backupRow.entry_id, backupRow.user_id, mem.date || backupRow.date,
        mem.facts || '[]', mem.people || '[]', mem.events || '[]',
        mem.topics || '[]', mem.emotions || '[]'
      ).run();
      restored++;
    } catch { skipped++; }
  }

  // 记忆索引
  if (backup.memory_index) {
    try {
      const mi = backup.memory_index;
      await env.DB.prepare(
        `INSERT OR REPLACE INTO memory_index
         (entry_id, user_id, date, facts, people, events, topics, emotions,
          importance, base_strength, current_strength, recall_count, last_recalled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        backupRow.entry_id, backupRow.user_id, mi.date || backupRow.date,
        mi.facts || '[]', mi.people || '[]', mi.events || '[]',
        mi.topics || '[]', mi.emotions || '[]',
        mi.importance ?? 0.3, mi.base_strength ?? 30, mi.current_strength ?? 30,
        mi.recall_count || 0, mi.last_recalled || null, mi.created_at || backupRow.deleted_at,
        new Date().toISOString()
      ).run();
      restored++;
    } catch { skipped++; }
  }

  // 记忆链接（仅恢复两端都存在时）
  for (const l of backup.links || []) {
    try {
      await env.DB.prepare(
        `INSERT INTO memory_links (user_id, source_entry_id, target_entry_id, link_type, weight)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(source_entry_id, target_entry_id) DO UPDATE SET
           link_type = excluded.link_type, weight = excluded.weight`
      ).bind(backupRow.user_id, l.source_entry_id, l.target_entry_id, l.link_type || 'weak', l.weight ?? 0.5).run();
      restored++;
    } catch { skipped++; }
  }

  // 全部成功后移除回收站记录
  await env.DB.prepare('DELETE FROM deleted_entries WHERE entry_id = ?').bind(backupRow.entry_id).run();
  return { ok: true, restored, skipped };
}

// ── 时间范围查询 ──

export async function listAllEntryDates(env, userId) {
  const r = await env.DB.prepare(
    'SELECT date, LENGTH(content) as len, created_at FROM entries WHERE user_id = ? ORDER BY date DESC'
  ).bind(userId).all();
  return r.results;
}

export async function getRecentEntries(env, userId, days = 5) {
  const dates = [];
  for (let i = 1; i <= days; i++) {
    dates.push(shiftDate(today(), -i));
  }
  const placeholders = dates.map(() => '?').join(',');
  const r = await env.DB.prepare(
    `SELECT * FROM entries WHERE user_id = ? AND date IN (${placeholders}) ORDER BY date DESC`
  ).bind(userId, ...dates).all();
  return r.results;
}

export async function listEntriesInRange(env, userId, start, end) {
  const r = await env.DB.prepare(
    'SELECT * FROM entries WHERE user_id = ? AND date >= ? AND date <= ? ORDER BY date ASC'
  ).bind(userId, start, end).all();
  return r.results;
}

// ── RAG 长期记忆 ──

export async function saveMemories(env, entryId, userId, date, facts, people, events, topics, emotions) {
  await env.DB.prepare(
    `INSERT OR REPLACE INTO entry_memories (entry_id, user_id, date, facts, people, events, topics, emotions)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    entryId, userId, date,
    JSON.stringify(facts || []),
    JSON.stringify(people || []),
    JSON.stringify(events || []),
    JSON.stringify(topics || []),
    JSON.stringify(emotions || [])
  ).run();
}

export async function getAllMemories(env, userId) {
  const r = await env.DB.prepare(
    'SELECT * FROM entry_memories WHERE user_id = ? ORDER BY date DESC'
  ).bind(userId).all();
  return r.results;
}

export async function searchMemories(env, userId, query, limit = 5) {
  const all = await getAllMemories(env, userId);
  if (!all.length) return [];

  const queryTerms = extractKeywords(query);

  const scored = all.map(m => {
    let score = 0;
    const searchText = [
      (m.facts || ''), (m.people || ''), (m.events || ''),
      (m.topics || ''), (m.emotions || ''),
    ].join(' ');

    for (const term of queryTerms) {
      if (searchText.includes(term)) {
        score += 1;
        const regex = new RegExp(term, 'gi');
        const matches = searchText.match(regex);
        if (matches) score += matches.length * 0.5;
      }
    }

    const daysAgo = Math.max(0, (new Date() - new Date(m.date + 'T00:00:00+08:00')) / 86400000);
    const timeWeight = Math.exp(-0.0231 * daysAgo);

    return { ...m, score: score * timeWeight };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.filter(m => m.score > 0).slice(0, limit);
}

// 安全：该函数缺少 user_id 隔离，仅可通过可信内部路径调用
export async function deleteMemoriesForEntry(env, entryId) {
  await env.DB.prepare('DELETE FROM entry_memories WHERE entry_id = ?').bind(entryId).run();
}

// ── 人物档案 ──

export async function getPersonProfiles(env, userId) {
  const r = await env.DB.prepare(
    'SELECT * FROM person_profiles WHERE user_id = ? ORDER BY last_seen DESC, mention_count DESC'
  ).bind(userId).all();
  return r.results;
}

export async function getPersonProfile(env, userId, name) {
  return env.DB.prepare(
    'SELECT * FROM person_profiles WHERE user_id = ? AND name = ?'
  ).bind(userId, name).first();
}

export async function upsertPersonProfile(env, userId, date, personData, { updateOnly = false } = {}) {
  const { name, aliases, relationship, traits, key_facts, interaction, sentiment } = personData;
  const existing = await getPersonProfile(env, userId, name);
  if (!existing && updateOnly) return { action: 'not_found' };

  if (existing) {
    const oldAliases = safeJsonParse(existing.aliases) || [];
    const oldTraits = safeJsonParse(existing.traits) || [];
    const oldFacts = safeJsonParse(existing.key_facts) || [];
    const oldInteractions = safeJsonParse(existing.interactions) || [];

    const mergedAliases = [...new Set([...oldAliases, ...(aliases || [])])];
    const mergedTraits = [...new Set([...oldTraits, ...(traits || [])])].slice(0, 8);
    const mergedFacts = [...new Set([...(key_facts || []), ...oldFacts])].slice(0, 10);
    const mergedInteractions = [
      ...(interaction ? [interaction] : []),
      ...oldInteractions,
    ].slice(0, 12);

    const newRelationship = relationship || existing.relationship || '';
    const newSentiment = recalcSentiment(mergedInteractions);
    const newMentionCount = (existing.mention_count || 0) + 1;

    await env.DB.prepare(
      `UPDATE person_profiles SET
        aliases = ?, relationship = ?, traits = ?, key_facts = ?,
        interactions = ?, last_seen = ?, mention_count = ?,
        sentiment = ?, updated_at = ?
       WHERE id = ?`
    ).bind(
      JSON.stringify(mergedAliases), newRelationship, JSON.stringify(mergedTraits),
      JSON.stringify(mergedFacts), JSON.stringify(mergedInteractions),
      date, newMentionCount, newSentiment, new Date().toISOString(),
      existing.id
    ).run();

    return { action: 'updated', id: existing.id };
  } else {
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO person_profiles
       (user_id, name, aliases, relationship, traits, key_facts, interactions,
        first_seen, last_seen, mention_count, sentiment, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
    ).bind(
      userId, name, JSON.stringify(aliases || []),
      relationship || '',
      JSON.stringify(traits || []), JSON.stringify(key_facts || []),
      JSON.stringify(interaction ? [interaction] : []),
      date, date,
      sentiment || 'neutral', now, now
    ).run();

    const created = await getPersonProfile(env, userId, name);
    return { action: 'created', id: created?.id };
  }
}

export async function deletePersonProfile(env, userId, name, { profileId } = {}) {
  const sql = 'DELETE FROM person_profiles WHERE user_id = ? AND name = ?';
  // 确认卡需要同时核对 ID 和当时的主称呼，避免误删重建或改名的档案。
  const deletion = profileId == null
    ? env.DB.prepare(sql).bind(userId, name)
    : env.DB.prepare(sql + ' AND id = ?').bind(userId, name, profileId);
  const result = await deletion.run();
  return result.meta?.changes === 1;
}

// ── 心理/社交关系分析报告 ──

export async function getInsightReport(env, userId, scopeStart, scopeEnd) {
  return env.DB.prepare(
    'SELECT * FROM insight_reports WHERE user_id = ? AND scope_start = ? AND scope_end = ?'
  ).bind(userId, scopeStart, scopeEnd).first();
}

export async function saveInsightReport(env, userId, scopeType, scopeStart, scopeEnd, entryCount, rawData, tokens) {
  await env.DB.prepare(
    `INSERT OR REPLACE INTO insight_reports
     (user_id, scope_type, scope_start, scope_end, entry_count, raw_data, tokens, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))`
  ).bind(userId, scopeType, scopeStart, scopeEnd, entryCount, JSON.stringify(rawData), tokens).run();
}

// ── Telegraph 账号 ──

export async function getTelegraphToken(env, userId) {
  const existing = await env.DB.prepare(
    'SELECT access_token FROM telegraph_accounts WHERE user_id = ?'
  ).bind(userId).first();
  if (existing) return existing.access_token;

  const params = new URLSearchParams({
    short_name: `diary_jii_${userId}`,
    author_name: '日记姬',
  });
  try {
    const resp = await fetch('https://api.telegra.ph/createAccount?' + params);
    const data = await resp.json();
    if (data.ok && data.result?.access_token) {
      await env.DB.prepare(
        'INSERT OR REPLACE INTO telegraph_accounts (user_id, access_token, author_name) VALUES (?, ?, ?)'
      ).bind(userId, data.result.access_token, '日记姬').run();
      return data.result.access_token;
    }
  } catch (e) {
    console.error('getTelegraphToken error:', e.message);
  }
  return null;
}

// ── Web 访问令牌 ──

export async function getOrCreateWebToken(env, userId) {
  const existing = await env.DB.prepare(
    'SELECT token FROM web_tokens WHERE user_id = ?'
  ).bind(userId).first();
  if (existing) {
    await env.DB.prepare('UPDATE web_tokens SET last_used = datetime("now") WHERE user_id = ?')
      .bind(userId).run().catch(() => {});
    return existing.token;
  }
  // 使用 Web Crypto API 生成加密安全随机数（不依赖 Math.random()）
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const token = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  await env.DB.prepare(
    'INSERT INTO web_tokens (user_id, token, last_used) VALUES (?, ?, datetime("now"))'
  ).bind(userId, token).run();
  return token;
}

export async function verifyWebToken(env, token) {
  if (!token) return null;
  const row = await env.DB.prepare(
    'SELECT user_id FROM web_tokens WHERE token = ?'
  ).bind(token).first();
  if (!row) return null;
  await env.DB.prepare('UPDATE web_tokens SET last_used = datetime("now") WHERE token = ?')
    .bind(token).run().catch(() => {});
  return row.user_id;
}

// ── 每日提问 ──

export async function getRecentQuestionHistory(env, userId, since, date) {
  // 旧版早安展示后没有标记 asked，也应纳入去重，不再作为出题来源。
  const r = await env.DB.prepare(
    'SELECT question FROM daily_questions WHERE user_id = ? AND date BETWEEN ? AND ? ORDER BY date DESC, id DESC LIMIT 60'
  ).bind(userId, since, date).all();
  return r.results.map(row => row.question);
}

export async function saveAskedQuestions(env, userId, { date, questions, contextDates }) {
  await env.DB.batch(questions.map(question => env.DB.prepare(
    'INSERT INTO daily_questions (user_id, date, question, context, asked) VALUES (?, ?, ?, ?, 1)'
  ).bind(userId, date, question, contextDates.join(','))));
}

// ── 标签系统 ──

export async function getUserTags(env, userId) {
  const r = await env.DB.prepare(
    `SELECT t.id, t.name, t.usage_count, COUNT(et.id) as my_count
     FROM tags t
     INNER JOIN entry_tags et ON t.id = et.tag_id AND et.user_id = ?
     GROUP BY t.id
     ORDER BY my_count DESC, t.name ASC`
  ).bind(userId).all();
  return r.results;
}

export async function getAllTagsGlobal(env) {
  const r = await env.DB.prepare(
    'SELECT * FROM tags ORDER BY usage_count DESC, name ASC LIMIT 200'
  ).all();
  return r.results;
}

export async function getOrCreateTag(env, name, userId) {
  const normalized = name.trim().replace(/^#/, '').replace(/\s+/g, '');
  if (!normalized || normalized.length > 50) return null;

  const existing = await env.DB.prepare('SELECT * FROM tags WHERE name = ?').bind(normalized).first();
  if (existing) {
    await env.DB.prepare('UPDATE tags SET usage_count = usage_count + 1 WHERE id = ?').bind(existing.id).run();
    return existing;
  }

  await env.DB.prepare(
    'INSERT INTO tags (name, created_by, usage_count) VALUES (?, ?, 1)'
  ).bind(normalized, userId).run();

  return env.DB.prepare('SELECT * FROM tags WHERE name = ?').bind(normalized).first();
}

export async function getEntryTags(env, entryId) {
  if (!entryId) return [];
  const r = await env.DB.prepare(
    `SELECT t.id, t.name, et.source, et.write_seq FROM tags t
     INNER JOIN entry_tags et ON t.id = et.tag_id
     WHERE et.entry_id = ?
     ORDER BY et.write_seq, t.name`
  ).bind(entryId).all();
  return r.results;
}

export async function setEntryTags(env, entryId, userId, tagNames, source, merge = false, writeSeq = 0) {
  if (!entryId) return;
  if (!merge) {
    // 只删除【同一个 write_seq】的标签，避免竞态条件中误删其他批次已写入的标签
    await env.DB.prepare(
      'DELETE FROM entry_tags WHERE entry_id = ? AND source = ? AND write_seq = ?'
    ).bind(entryId, source, writeSeq).run();
  }

  for (const name of tagNames) {
    const tag = await getOrCreateTag(env, name, userId);
    if (tag) {
      // ON CONFLICT DO UPDATE：同一标签多次出现时，更新 write_seq 到最新批次
      await env.DB.prepare(
        `INSERT INTO entry_tags (entry_id, tag_id, user_id, source, write_seq)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(entry_id, tag_id) DO UPDATE SET
           write_seq = excluded.write_seq,
           source = excluded.source`
      ).bind(entryId, tag.id, userId, source, writeSeq).run();
    }
  }
}

export async function searchByTag(env, userId, tagName) {
  const r = await env.DB.prepare(
    `SELECT e.id, e.date, e.mood, e.content, e.created_at FROM entries e
     INNER JOIN entry_tags et ON e.id = et.entry_id
     INNER JOIN tags t ON et.tag_id = t.id
     WHERE e.user_id = ? AND t.name = ?
     ORDER BY e.date DESC
     LIMIT 20`
  ).bind(userId, tagName).all();
  return r.results;
}

export async function getTagNameById(env, tagId) {
  const r = await env.DB.prepare('SELECT name FROM tags WHERE id = ?').bind(tagId).first();
  return r?.name || null;
}

export async function toggleEntryTag(env, entryId, userId, tagName) {
  // 安全：校验 entryId 归属于 userId
  const ownerCheck = await env.DB.prepare(
    'SELECT user_id FROM entries WHERE id = ?'
  ).bind(entryId).first();
  if (!ownerCheck || String(ownerCheck.user_id) !== String(userId)) {
    return { action: 'unauthorized' };
  }

  const tag = await env.DB.prepare('SELECT * FROM tags WHERE name = ?').bind(tagName).first();
  if (!tag) return { action: 'no_tag' };

  const existing = await env.DB.prepare(
    'SELECT * FROM entry_tags WHERE entry_id = ? AND tag_id = ?'
  ).bind(entryId, tag.id).first();

  if (existing) {
    await env.DB.prepare('DELETE FROM entry_tags WHERE id = ?').bind(existing.id).run();
    return { action: 'removed', tag: tagName };
  }

  await env.DB.prepare(
    'INSERT OR IGNORE INTO entry_tags (entry_id, tag_id, user_id, source) VALUES (?, ?, ?, ?)'
  ).bind(entryId, tag.id, userId, 'manual').run();

  await env.DB.prepare('UPDATE tags SET usage_count = usage_count + 1 WHERE id = ?').bind(tag.id).run();

  return { action: 'added', tag: tagName };
}

// ── 逐篇心理分析 ──

// 幂等补偿：entry_insights 可能缺少 events 列（v2 分析引擎事件时间线）
async function ensureInsightTable(env) {
  try {
    await env.DB.prepare('ALTER TABLE entry_insights ADD COLUMN events TEXT DEFAULT \'[]\'').run();
  } catch { /* 列已存在 */ }
}

export async function saveEntryInsight(env, entryId, userId, date, analysisData) {
  const tokens = analysisData._tokens || 0;
  delete analysisData._tokens;
  const model = analysisData._model || 'unknown';
  delete analysisData._model;

  await ensureInsightTable(env);
  await env.DB.prepare(
    `INSERT OR REPLACE INTO entry_insights
     (entry_id, user_id, date, people, emotions, events, triads, dissonances, abx, person_relations, key_observations, raw_json, model, tokens)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    entryId, userId, date,
    JSON.stringify(analysisData.people || []),
    JSON.stringify(analysisData.emotions || []),
    JSON.stringify(analysisData.events || []),
    JSON.stringify(analysisData.triads || []),
    JSON.stringify(analysisData.dissonances || []),
    JSON.stringify(analysisData.abx || []),
    JSON.stringify(analysisData.person_relations || []),
    JSON.stringify(analysisData.key_observations || []),
    JSON.stringify(analysisData),
    model, tokens
  ).run();
}

// 安全：仅按 entry_id 查询，调用方需确保已校验 user_id 归属
export async function getEntryInsight(env, entryId) {
  return env.DB.prepare(
    'SELECT * FROM entry_insights WHERE entry_id = ?'
  ).bind(entryId).first();
}

export async function getEntryInsightsInRange(env, userId, start, end) {
  const r = await env.DB.prepare(
    'SELECT * FROM entry_insights WHERE user_id = ? AND date >= ? AND date <= ? ORDER BY date ASC'
  ).bind(userId, start, end).all();
  return r.results;
}

// 安全：仅按 entry_id 查询，调用方需确保已校验 user_id 归属
export async function hasEntryInsight(env, entryId) {
  const r = await env.DB.prepare(
    'SELECT COUNT(*) as c FROM entry_insights WHERE entry_id = ?'
  ).bind(entryId).first();
  return r.c > 0;
}

// ── 对话会话 ──

export async function getConvSession(env, userId) {
  return env.DB.prepare(
    'SELECT * FROM diary_sessions WHERE user_id = ?'
  ).bind(userId).first();
}

export async function createConvSession(env, userId) {
  const now = new Date().toISOString();
  return env.DB.prepare(
    `INSERT INTO diary_sessions (user_id, state, round, context, created_at, updated_at)
     VALUES (?, ?, 0, '{}', ?, ?) ON CONFLICT(user_id) DO NOTHING RETURNING *`
  ).bind(userId, CONV_STATES.GREETING, now, now).first();
}

// Match the snapshot, not just the user: old work must not mutate a newer revision.
const convMatch = 'id = ? AND user_id = ? AND state = ? AND round = ? AND context IS ?';
const convBindings = session => [session.id, session.user_id, session.state, session.round, session.context];

function convUpdate(env, session, next) {
  return env.DB.prepare(
    `UPDATE diary_sessions SET state = ?, round = ?, context = ?, updated_at = ? WHERE ${convMatch}`
  ).bind(next.state, next.round, next.context, next.updated_at, ...convBindings(session));
}

function convNext(session, state, context, round = session.round) {
  return { ...session, state, round, context: JSON.stringify(context), updated_at: new Date().toISOString() };
}

export async function updateConvSession(env, session, state, context) {
  const next = convNext(session, state, context);
  const result = await convUpdate(env, session, next).run();
  return result.meta.changes === 1 ? next : null;
}

function convInsertMessage(env, session, role, text) {
  return env.DB.prepare(
    `INSERT INTO diary_chat_messages (session_id, role, content)
     SELECT id, ?, ? FROM diary_sessions WHERE ${convMatch}`
  ).bind(role, text, ...convBindings(session));
}

export async function appendConvTurn(env, session, text, context) {
  const next = convNext(session, CONV_STATES.CHATTING, context, session.round + 1);
  const [, result] = await env.DB.batch([
    convInsertMessage(env, session, 'user', text),
    convUpdate(env, session, next),
  ]);
  return result.meta.changes === 1 ? next : null;
}

export async function finishConvTurn(env, session, text, context) {
  const next = convNext(session, session.state, context);
  const [insert] = await env.DB.batch([
    convInsertMessage(env, session, 'bot', text),
    convUpdate(env, session, next),
  ]);
  return insert.meta.changes === 1 ? next : null;
}

function convDelete(env, session) {
  // diary_chat_messages has ON DELETE CASCADE on the session FK.
  return env.DB.prepare(`DELETE FROM diary_sessions WHERE ${convMatch}`).bind(...convBindings(session));
}

export async function deleteConvSession(env, session) {
  const result = await convDelete(env, session).run();
  return result.meta.changes > 0;
}

export async function saveConvEntry(env, session, draft, mood) {
  const date = today();
  const now = new Date().toISOString();
  const divider = '\n\n' + '─'.repeat(10) + '\n\n';
  const [previous, write, closed] = await env.DB.batch([
    env.DB.prepare('SELECT id FROM entries WHERE user_id = ? AND date = ?').bind(session.user_id, date),
    env.DB.prepare(
      `INSERT INTO entries (user_id, date, content, mood, created_at, updated_at)
       SELECT user_id, ?, ?, ?, ?, ? FROM diary_sessions WHERE ${convMatch}
       ON CONFLICT(user_id, date) DO UPDATE SET
         content = entries.content || ? || excluded.content,
         mood = COALESCE(excluded.mood, entries.mood), updated_at = excluded.updated_at
       RETURNING id, content`
    ).bind(date, `[${nowTime()}] ${draft}`, mood, now, now, ...convBindings(session), divider),
    convDelete(env, session),
  ]);
  if (closed.meta.changes === 0) return null;
  const entry = write.results[0];
  return {
    id: entry.id, date, action: previous.results.length ? 'appended' : 'created',
    segCount: entry.content.split(/\n*─{5,}\n*/).length,
  };
}

export async function getConvMessages(env, sessionId) {
  const r = await env.DB.prepare(
    'SELECT * FROM diary_chat_messages WHERE session_id = ? ORDER BY id ASC'
  ).bind(sessionId).all();
  return r.results;
}

// ── Agent 对话上下文 (2026-07-21) ──

/**
 * 保存 Agent 一轮对话（用户消息 → 最终回复）。
 * 存储精简版：只保留 user 和最终 assistant 文本，不存中间 tool_calls。
 */
export async function saveAgentTurn(env, userId, userMessage, assistantReply) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO agent_history (user_id, user_msg, assistant_msg, created_at)
     VALUES (?, ?, ?, ?)`
  ).bind(userId, userMessage, assistantReply, now).run();
}

/**
 * 获取用户最近 N 轮 Agent 对话历史。
 * 返回精简的 { role, content } 对，可直接拼进 messages 数组。
 */
export async function getAgentHistory(env, userId, limit = 6) {
  const r = await env.DB.prepare(
    'SELECT user_msg, assistant_msg FROM agent_history WHERE user_id = ? ORDER BY id DESC LIMIT ?'
  ).bind(userId, limit).all();
  // 反转回时间顺序
  const rows = (r.results || []).reverse();
  const messages = [];
  for (const row of rows) {
    messages.push({ role: 'user', content: row.user_msg });
    messages.push({ role: 'assistant', content: row.assistant_msg });
  }
  return messages;
}

/**
 * 清理过期 Agent 对话历史（>72h）
 */
export async function expireAgentHistory(env, userId) {
  await env.DB.prepare(
    "DELETE FROM agent_history WHERE user_id = ? AND created_at < datetime('now', '-3 days')"
  ).bind(userId).run();
}

// ── Agent 待确认操作 ──

export async function createPendingAction(env, userId, chatId, actionId, toolName, toolArgs, description) {
  await env.DB.prepare(
    `INSERT INTO agent_pending (user_id, chat_id, action_id, tool_name, tool_args, description)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(userId, chatId, actionId, toolName, JSON.stringify(toolArgs), description).run();
}

export async function getPendingAction(env, actionId) {
  return env.DB.prepare(
    'SELECT * FROM agent_pending WHERE action_id = ? AND status = ?'
  ).bind(actionId, 'pending').first();
}

export async function resolvePendingAction(env, actionId, status, result = null) {
  await env.DB.prepare(
    'UPDATE agent_pending SET status = ?, result = ? WHERE action_id = ?'
  ).bind(status, JSON.stringify(result || {}), actionId).run();
}

// ── 长期记忆引擎 v2 — memory_index ──

export async function upsertMemoryIndex(env, data) {
  const {
    user_id, entry_id, date, facts, people, events,
    topics, emotions, importance, base_strength, current_strength,
  } = data;
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO memory_index
     (entry_id, user_id, date, facts, people, events, topics, emotions,
      importance, base_strength, current_strength, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(entry_id) DO UPDATE SET
       date = excluded.date,
       facts = excluded.facts,
       people = excluded.people,
       events = excluded.events,
       topics = excluded.topics,
       emotions = excluded.emotions,
       importance = excluded.importance,
       base_strength = excluded.base_strength,
       current_strength = excluded.current_strength,
       updated_at = excluded.updated_at`
  ).bind(
    entry_id, user_id, date,
    typeof facts === 'string' ? facts : JSON.stringify(facts || []),
    typeof people === 'string' ? people : JSON.stringify(people || []),
    typeof events === 'string' ? events : JSON.stringify(events || []),
    typeof topics === 'string' ? topics : JSON.stringify(topics || []),
    typeof emotions === 'string' ? emotions : JSON.stringify(emotions || []),
    importance || 0.3, base_strength || 30, current_strength || 30,
    now, now
  ).run();
}

export async function getMemoryIndex(env, userId, opts = {}) {
  const { minImportance = 0, limit = 20, offset = 0 } = opts;
  const r = await env.DB.prepare(
    `SELECT * FROM memory_index
     WHERE user_id = ? AND importance >= ?
     ORDER BY importance DESC, date DESC
     LIMIT ? OFFSET ?`
  ).bind(userId, minImportance, limit, offset).all();
  return r.results;
}

export async function searchMemoryIndex(env, userId, query, limit = 10) {
  // SQLite 关键词搜索 + 重要性排序
  const terms = (query || '').split(/[\s,，。！？、；：""''（）]+/).filter(t => t.length >= 1).slice(0, 6);
  if (!terms.length) return getMemoryIndex(env, userId, { minImportance: 0.2, limit });

  // 多关键词 OR 匹配
  // SQL 中每个 term 出现两组 5 个占位符（SELECT 打分 + WHERE 过滤），绑定时必须两组都给，
  // 否则 D1 报参数数量不符（曾导致 memory_timeline / buildMemoryContextV2 全部失败）
  const clauses = terms.map(() =>
    `(facts LIKE ? OR people LIKE ? OR events LIKE ? OR topics LIKE ? OR emotions LIKE ?)`
  );
  const likeParams = terms.flatMap(t => {
    const p = `%${t}%`;
    return [p, p, p, p, p];
  });

  const r = await env.DB.prepare(
    `SELECT *, (
       ${terms.map((_, i) =>
         `(CASE WHEN facts LIKE ? THEN 3 WHEN people LIKE ? THEN 2 WHEN events LIKE ? THEN 2 WHEN topics LIKE ? THEN 1.5 WHEN emotions LIKE ? THEN 1 ELSE 0 END)`
       ).join(' + ')}
     ) as match_score
     FROM memory_index
     WHERE (${clauses.join(' OR ')}) AND user_id = ?
     ORDER BY (importance * 0.6 + MIN(match_score, 10) * 0.04) DESC
     LIMIT ?`
  ).bind(...likeParams, ...likeParams, userId, limit).all();
  return r.results;
}

export async function updateMemoryRecall(env, entryId) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE memory_index SET
       recall_count = recall_count + 1,
       last_recalled = ?,
       current_strength = MIN(365, current_strength + 3),
       updated_at = ?
     WHERE entry_id = ?`
  ).bind(now, now, entryId).run();
}

export async function getMemoryStats(env, userId) {
  const [total, core, entry] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) as c FROM memory_index WHERE user_id = ?').bind(userId).first(),
    env.DB.prepare('SELECT COUNT(*) as c FROM memory_index WHERE user_id = ? AND importance >= 0.7').bind(userId).first(),
    env.DB.prepare('SELECT COUNT(*) as c FROM entries WHERE user_id = ?').bind(userId).first(),
  ]);
  return {
    totalMemories: total?.c || 0,
    coreMemories: core?.c || 0,
    totalEntries: entry?.c || 0,
  };
}

// ── 记忆链接 (memory_links) ──

export async function upsertMemoryLink(env, data) {
  const { user_id, source_entry_id, target_entry_id, link_type, weight } = data;
  await env.DB.prepare(
    `INSERT INTO memory_links (user_id, source_entry_id, target_entry_id, link_type, weight)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(source_entry_id, target_entry_id) DO UPDATE SET
       link_type = excluded.link_type,
       weight = excluded.weight`
  ).bind(user_id, source_entry_id, target_entry_id, link_type || 'weak', weight || 0.5).run();
}

export async function getMemoryLinks(env, entryId) {
  const r = await env.DB.prepare(
    'SELECT * FROM memory_links WHERE source_entry_id = ? OR target_entry_id = ?'
  ).bind(entryId, entryId).all();
  return r.results;
}

export async function getLinkedMemories(env, entryId, userId) {
  const r = await env.DB.prepare(
    `SELECT mi.* FROM memory_index mi
     INNER JOIN memory_links ml ON (ml.target_entry_id = mi.entry_id OR ml.source_entry_id = mi.entry_id)
     WHERE (ml.source_entry_id = ? OR ml.target_entry_id = ?)
       AND mi.entry_id != ? AND mi.user_id = ?
     ORDER BY mi.importance DESC LIMIT 10`
  ).bind(entryId, entryId, entryId, userId).all();
  return r.results;
}

// ── 用户偏好 (Agent 人格切换等持久化偏好) ──

export async function getUserPreference(env, userId, key) {
  const r = await env.DB.prepare(
    'SELECT value FROM user_preferences WHERE user_id = ? AND key = ?'
  ).bind(userId, key).first();
  return r?.value || null;
}

export async function setUserPreference(env, userId, key, value) {
  await env.DB.prepare(
    `INSERT INTO user_preferences (user_id, key, value, updated_at)
     VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(user_id, key) DO UPDATE SET
       value = excluded.value, updated_at = excluded.updated_at`
  ).bind(userId, key, value).run();
}
