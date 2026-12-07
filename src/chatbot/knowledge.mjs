import { opendir, lstat, realpath, open } from 'node:fs/promises';
import { join, extname, sep } from 'node:path';
import { constants } from 'node:fs';
import { maxFileSize, normalizeFolder } from '../file-source.mjs';
import { isWithin, canonicalSync } from './paths.mjs';

export const KNOWLEDGE_EXTENSIONS = Object.freeze(['.txt', '.md', '.csv', '.json']);
export const CHUNK_SIZE = 800;
export const CHUNK_OVERLAP = 100;
const LIMITS = Object.freeze({ maxFiles: 2000, maxDepth: 4, maxTotalBytes: 200 * 1024 * 1024 });
const STOP_WORDS = new Set(['the', 'and', 'for', 'are', 'was', 'were', 'you', 'your', 'with', 'this', 'that', 'what', 'when', 'where', 'how', 'who', 'why', 'can', 'could', 'would', 'should', 'does', 'have', 'has', 'from', 'about', 'please', 'hello', 'hi', 'ครับ', 'ค่ะ', 'คะ', 'นะ', 'ที่', 'และ', 'ของ', 'ใน', 'ได้', 'ไหม', 'หรือ']);
const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'word' }) : null;

/**
 * Split text into chunks of about `size` characters that overlap by `overlap` characters.
 * Chunk ends prefer a whitespace boundary within the last 120 characters; surrogate pairs are never split.
 */
export function chunkText(input, { size = CHUNK_SIZE, overlap = CHUNK_OVERLAP } = {}) {
  const text = String(input);
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + size, text.length);
    if (end < text.length) {
      const floor = Math.max(start + size - 120, start + overlap + 1);
      for (let i = end; i > floor; i--) if (/\s/.test(text[i - 1])) { end = i; break; }
      if (text.charCodeAt(end - 1) >= 0xD800 && text.charCodeAt(end - 1) <= 0xDBFF) end--;
    }
    const piece = text.slice(start, end);
    if (piece.trim()) chunks.push(piece);
    if (end >= text.length) break;
    let next = end - overlap;
    if (next <= start) next = end;
    if (text.charCodeAt(next) >= 0xDC00 && text.charCodeAt(next) <= 0xDFFF && next - 1 > start) next--;
    start = next;
  }
  return chunks;
}

/** Distinct lower-case search terms (word-segmented, so Thai text works) without stop words, at most `max`. */
export function queryTerms(question, max = 16) {
  const lower = String(question ?? '').normalize('NFKC').toLowerCase();
  const words = segmenter ? [...segmenter.segment(lower)].filter(part => part.isWordLike).map(part => part.segment) : lower.match(/[\p{L}\p{N}]+/gu) ?? [];
  // ASCII words need 3+ characters (numbers 2+) so fillers like "is"/"do" do not match everywhere; other scripts need 2+ characters.
  const long = word => /^[\x00-\x7f]+$/.test(word) ? word.length >= 3 || /^\d{2,}$/.test(word) : Array.from(word).length >= 2;
  return [...new Set(words.filter(word => long(word) && !STOP_WORDS.has(word)))].slice(0, max);
}

const countOccurrences = (haystack, needle) => { let count = 0, at = haystack.indexOf(needle); while (at !== -1) { count++; at = haystack.indexOf(needle, at + needle.length); } return count; };

/**
 * Knowledge index over text files, stored in the chatbot cache database.
 * Retrieval is plain keyword scoring (no embeddings, no network).
 * @param {{cache:object, blockedFolders?:string[], maxFileBytes?:number}} options `blockedFolders` are never read or descended into.
 */
export function createKnowledge({ cache, blockedFolders = [], maxFileBytes = maxFileSize, limits = {} }) {
  const cap = { ...LIMITS, ...limits };

  async function canonicalBlocked() {
    return Promise.all(blockedFolders.map(async folder => { try { return await realpath(folder); } catch { return folder; } }));
  }

  async function readText(path) {
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size <= 0 || before.size > maxFileBytes) return null;
      const buffer = Buffer.alloc(before.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const after = await handle.stat();
      if (bytesRead !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) return null;
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)); } catch { return null; }
      if (text.includes('\0') || !text.trim()) return null;
      return { text: text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n'), mtime: Math.trunc(before.mtimeMs) };
    } finally { await handle.close().catch(() => {}); }
  }

  /** Bounded, symlink-free walk. Returns candidate files plus counters; blocked folders are skipped, not entered. */
  async function walk(root, blocked, counters) {
    const files = [];
    const stack = [{ dir: root, depth: 0 }];
    while (stack.length) {
      const { dir, depth } = stack.pop();
      let handle;
      try { handle = await opendir(dir); } catch { counters.skipped++; continue; }
      for await (const entry of handle) {
        if (files.length >= cap.maxFiles) { counters.skipped++; break; }
        if (entry.name.startsWith('.') || entry.name.startsWith('~$') || entry.name === 'node_modules' || entry.isSymbolicLink()) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth >= cap.maxDepth) continue;
          const real = await realpath(full).catch(() => null);
          if (!real || !isWithin(root, real) || blocked.some(b => isWithin(b, real))) { counters.refused += real ? 1 : 0; continue; }
          stack.push({ dir: real, depth: depth + 1 });
        } else if (entry.isFile() && KNOWLEDGE_EXTENSIONS.includes(extname(entry.name).toLowerCase())) {
          const stat = await lstat(full).catch(() => null);
          if (!stat || !stat.isFile() || stat.size <= 0 || stat.size > maxFileBytes) { counters.skipped++; continue; }
          files.push({ path: full, mtime: Math.trunc(stat.mtimeMs), size: stat.size });
        }
      }
    }
    return files;
  }

  return {
    /**
     * Bring the index in line with `folders`: index new/changed files (mtime comparison), drop vanished files and
     * folders no longer configured. Files over the size cap, binary/non-UTF-8 files and the private data dir are skipped.
     * @returns {Promise<{indexed:number,unchanged:number,skipped:number,removed:number,refused:number,chunks:number,changed:boolean}>}
     */
    async sync(folders) {
      const result = { indexed: 0, unchanged: 0, skipped: 0, removed: 0, refused: 0, chunks: 0, changed: false };
      const blocked = await canonicalBlocked();
      const roots = [];
      for (const raw of folders) {
        let real;
        try { real = await realpath(normalizeFolder(raw)); } catch { result.skipped++; continue; }
        if (blocked.some(b => isWithin(b, real))) { result.refused++; continue; }
        if (!roots.some(root => isWithin(root, real))) roots.push(real);
      }
      let totalBytes = 0;
      for (const root of roots) {
        const files = await walk(root, blocked, result);
        const seen = new Set();
        for (const file of files) {
          seen.add(file.path);
          if (cache.fileMtime(file.path) === file.mtime) { result.unchanged++; continue; }
          totalBytes += file.size;
          if (totalBytes > cap.maxTotalBytes) { result.skipped++; continue; }
          const canonical = await realpath(file.path).catch(() => null);
          if (!canonical || !isWithin(root, canonical) || blocked.some(b => isWithin(b, canonical))) { result.refused++; continue; }
          let loaded = null;
          try { loaded = await readText(file.path); } catch { /* unreadable file: skipped */ }
          if (!loaded) { result.skipped++; continue; }
          const chunks = chunkText(loaded.text);
          cache.replaceFile({ source: root, path: file.path, mtime: loaded.mtime, chunks });
          result.indexed++; result.chunks += chunks.length;
        }
        for (const path of cache.pathsForSource(root)) if (!seen.has(path)) { cache.removePath(path); result.removed++; }
      }
      result.removed += cache.removeSourcesExcept(roots);
      result.changed = result.indexed > 0 || result.removed > 0;
      return result;
    },

    /** Read-only check of folders (what a person typed in settings): how many files would be indexed. Never indexes or stores anything. */
    async inspect(folders) {
      const blocked = await canonicalBlocked();
      const out = [];
      for (const raw of folders) {
        let real;
        try { real = await realpath(normalizeFolder(raw)); } catch { out.push({ folder: String(raw), ok: false, error: 'ไม่พบโฟลเดอร์นี้หรือเปิดไม่ได้' }); continue; }
        if (blocked.some(b => isWithin(b, real))) { out.push({ folder: String(raw), ok: false, error: 'เป็นโฟลเดอร์ข้อมูลส่วนตัวของแอป ใช้ไม่ได้' }); continue; }
        const counters = { skipped: 0, refused: 0 };
        const files = await walk(real, blocked, counters);
        out.push({ folder: real, ok: true, files: files.length, bytes: files.reduce((sum, file) => sum + file.size, 0), skipped: counters.skipped });
      }
      return out;
    },

    /**
     * Top-k chunks for a question, scored by weighted term frequency (rarer terms weigh more).
     * `folders` (optional) restricts the search to files inside those folders; an empty list matches nothing.
     */
    search(question, k = 4, folders = null) {
      const terms = queryTerms(question);
      if (!terms.length) return [];
      const prefixes = Array.isArray(folders) ? folders.map(folder => { try { return canonicalSync(normalizeFolder(folder)) + sep; } catch { return null; } }).filter(Boolean) : null;
      const rows = cache.candidates(terms, 300, prefixes).map(row => ({ ...row, lower: row.text.toLowerCase() }));
      const weights = terms.map(term => Math.log(1 + (rows.length + 1) / (rows.filter(row => row.lower.includes(term)).length + 0.5)));
      return rows
        .map(row => ({ row, score: terms.reduce((sum, term, index) => { const tf = countOccurrences(row.lower, term); return tf ? sum + weights[index] * (1 + Math.log(tf)) : sum; }, 0) }))
        .filter(item => item.score > 0)
        .sort((a, b) => b.score - a.score || a.row.id - b.row.id)
        .slice(0, k)
        .map(({ row, score }) => ({ source: row.source, path: row.path, chunkIndex: row.chunk_index, text: row.text, score }));
    }
  };
}
