import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

/** Lower-case, NFKC-normalised, whitespace-collapsed question text used for cache keys. */
export const normalizeQuestion = text => String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/** Cache key = sha256 of the normalised question, the rules version and the provider name. */
export const answerKey = ({ question, rulesVersion, provider }) => createHash('sha256').update(JSON.stringify([normalizeQuestion(question), String(rulesVersion), String(provider)])).digest('hex');

const escapeLike = value => value.replace(/[\\%_]/g, m => '\\' + m);

/**
 * Open (and create if missing) the chatbot's own SQLite cache file inside the app data directory.
 * This is the app's private cache, separate from state.json and from any user database. Tables are created with
 * CREATE TABLE IF NOT EXISTS; expired answers are purged on open and ignored on read.
 * `node:sqlite` is imported lazily so a missing module only disables the chatbot, never the whole app.
 */
export async function openChatbotCache(directory, { now = Date.now, fileName = 'chatbot-cache.sqlite' } = {}) {
  const { DatabaseSync } = await import('node:sqlite');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, fileName));
  let closed = false;
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=2000;
      CREATE TABLE IF NOT EXISTS answer_cache(key TEXT PRIMARY KEY, reply TEXT, created_at INTEGER, expires_at INTEGER);
      CREATE TABLE IF NOT EXISTS knowledge_chunks(id INTEGER PRIMARY KEY, source TEXT, path TEXT, chunk_index INTEGER, text TEXT, mtime INTEGER, UNIQUE(path, chunk_index));
      CREATE TABLE IF NOT EXISTS group_log(jid TEXT NOT NULL, id TEXT NOT NULL, sender_phone TEXT, sender_lid TEXT, sender_name TEXT, text TEXT, ts INTEGER NOT NULL, from_me INTEGER NOT NULL, reply_to TEXT, sender_jid TEXT, PRIMARY KEY(jid, id));
      CREATE INDEX IF NOT EXISTS idx_group_log_ts ON group_log(jid, ts);
      CREATE INDEX IF NOT EXISTS idx_answer_cache_expires ON answer_cache(expires_at);
      CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_source ON knowledge_chunks(source);`);
    if (!db.prepare('PRAGMA table_info(group_log)').all().some(column => column.name === 'sender_jid')) db.exec('ALTER TABLE group_log ADD COLUMN sender_jid TEXT');
  } catch (error) { db.close(); throw error; }
  const sql = {
    getAnswer: db.prepare('SELECT reply FROM answer_cache WHERE key = ? AND expires_at > ?'),
    putAnswer: db.prepare('INSERT OR REPLACE INTO answer_cache(key, reply, created_at, expires_at) VALUES(?, ?, ?, ?)'),
    purge: db.prepare('DELETE FROM answer_cache WHERE expires_at <= ?'),
    clearAnswers: db.prepare('DELETE FROM answer_cache'),
    fileMtime: db.prepare('SELECT mtime FROM knowledge_chunks WHERE path = ? LIMIT 1'),
    deletePath: db.prepare('DELETE FROM knowledge_chunks WHERE path = ?'),
    insertChunk: db.prepare('INSERT INTO knowledge_chunks(source, path, chunk_index, text, mtime) VALUES(?, ?, ?, ?, ?)'),
    pathsForSource: db.prepare('SELECT DISTINCT path FROM knowledge_chunks WHERE source = ?'),
    sources: db.prepare('SELECT DISTINCT source FROM knowledge_chunks'),
    deleteSource: db.prepare('DELETE FROM knowledge_chunks WHERE source = ?'),
    countSourceFiles: db.prepare('SELECT COUNT(DISTINCT path) AS n FROM knowledge_chunks WHERE source = ?'),
    countAnswers: db.prepare('SELECT COUNT(*) AS n FROM answer_cache'),
    countChunks: db.prepare('SELECT COUNT(*) AS n FROM knowledge_chunks'),
    countFiles: db.prepare('SELECT COUNT(DISTINCT path) AS n FROM knowledge_chunks'),
    logInsert: db.prepare('INSERT OR IGNORE INTO group_log(jid, id, sender_phone, sender_lid, sender_name, text, ts, from_me, reply_to, sender_jid) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    logRead: db.prepare('SELECT * FROM (SELECT * FROM group_log WHERE jid = ? AND ts >= ? ORDER BY ts DESC, rowid DESC LIMIT ?) ORDER BY ts ASC'),
    logPrune: db.prepare('DELETE FROM group_log WHERE ts < ?'),
    logTrim: db.prepare('DELETE FROM group_log WHERE jid = ? AND rowid NOT IN (SELECT rowid FROM group_log WHERE jid = ? ORDER BY ts DESC, rowid DESC LIMIT ?)'),
    logJids: db.prepare('SELECT DISTINCT jid FROM group_log'),
    logClear: db.prepare('DELETE FROM group_log')
  };
  let logWrites = 0;
  const candidateStatements = new Map();
  const live = fn => (...args) => { if (closed) throw new Error('Chatbot cache is closed.'); return fn(...args); };
  const tx = fn => { db.exec('BEGIN IMMEDIATE'); try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { try { db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw error; } };
  const purgeExpired = live(() => Number(sql.purge.run(now()).changes));
  purgeExpired();
  const LOG_KEEP_MS = 96 * 3600 * 1000, LOG_MAX_PER_GROUP = 5000;
  sql.logPrune.run(now() - LOG_KEEP_MS);
  return {
    /** Cached reply for `key`, or null when absent or expired. */
    getAnswer: live(key => sql.getAnswer.get(key, now())?.reply ?? null),
    /** Store a reply for `ttlSec` seconds; a TTL of 0 or less stores nothing. */
    putAnswer: live((key, reply, ttlSec) => { if (!(ttlSec > 0)) return; const t = now(); sql.putAnswer.run(key, String(reply), t, t + ttlSec * 1000); }),
    clearAnswers: live(() => Number(sql.clearAnswers.run().changes)),
    purgeExpired,
    /** Stored mtime (ms) of an indexed file, or null when the file is not indexed. */
    fileMtime: live(path => sql.fileMtime.get(path)?.mtime ?? null),
    /** Atomically replace all chunks of one file. */
    replaceFile: live(({ source, path, mtime, chunks }) => tx(() => { sql.deletePath.run(path); chunks.forEach((text, index) => sql.insertChunk.run(source, path, index, text, mtime)); })),
    removePath: live(path => Number(sql.deletePath.run(path).changes)),
    pathsForSource: live(source => sql.pathsForSource.all(source).map(row => row.path)),
    /** Remove every chunk whose source folder is not in `keep`; returns the number of files dropped. */
    removeSourcesExcept: live(keep => { const set = new Set(keep); let removed = 0; for (const { source } of sql.sources.all()) if (!set.has(source)) { removed += sql.countSourceFiles.get(source).n; sql.deleteSource.run(source); } return removed; }),
    /** Chunks containing at least one of the (lower-case) terms, ordered by number of distinct terms matched. */
    /** `prefixes` (optional) limits the search to files whose path starts with one of these folder prefixes (each ending in the path separator). */
    candidates: live((terms, limit = 300, prefixes = null) => {
      const scoped = Array.isArray(prefixes) ? prefixes : null;
      if (scoped && !scoped.length) return [];
      const key = `${terms.length}:${scoped ? scoped.length : '*'}`;
      let statement = candidateStatements.get(key);
      if (!statement) {
        const hits = terms.map(() => "(CASE WHEN lower(text) LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END)").join('+');
        const where = scoped ? `WHERE (${scoped.map(() => "path LIKE ? ESCAPE '\\'").join(' OR ')})` : '';
        statement = db.prepare(`SELECT id, source, path, chunk_index, text, hits FROM (SELECT id, source, path, chunk_index, text, (${hits}) AS hits FROM knowledge_chunks ${where}) WHERE hits > 0 ORDER BY hits DESC, id LIMIT ?`);
        candidateStatements.set(key, statement);
      }
      return statement.all(...terms.map(term => `%${escapeLike(term)}%`), ...(scoped ? scoped.map(prefix => `${escapeLike(prefix)}%`) : []), limit).map(row => ({ ...row }));
    }),
    /** Record one group message for the follow-up check. Duplicate (jid, id) pairs are ignored. Old rows are pruned periodically. */
    logMessage: live(row => {
      sql.logInsert.run(String(row.jid), String(row.id), row.senderPhone || '', row.senderLid || '', String(row.senderName || '').slice(0, 80), String(row.text ?? '').slice(0, 4000), Number(row.ts) || now(), row.fromMe ? 1 : 0, row.replyTo || '', row.senderJid || '');
      if (++logWrites % 200 === 0) { sql.logPrune.run(now() - LOG_KEEP_MS); for (const { jid } of sql.logJids.all()) sql.logTrim.run(jid, jid, LOG_MAX_PER_GROUP); }
    }),
    /** Chronological messages of one group since `sinceMs` (newest `limit` kept). */
    groupLog: live((jid, sinceMs, limit = 1500) => sql.logRead.all(String(jid), Number(sinceMs) || 0, Math.min(5000, Math.max(1, limit))).map(r => ({ id: r.id, senderPhone: r.sender_phone, senderLid: r.sender_lid, senderName: r.sender_name, text: r.text, ts: r.ts, fromMe: r.from_me === 1, replyTo: r.reply_to, senderJid: r.sender_jid || '' }))),
    clearLog: live(() => Number(sql.logClear.run().changes)),
    stats: live(() => ({ answers: sql.countAnswers.get().n, chunks: sql.countChunks.get().n, files: sql.countFiles.get().n })),
    close() { if (closed) return; closed = true; db.close(); }
  };
}
