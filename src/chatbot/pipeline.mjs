import { createHash, randomBytes } from 'node:crypto';
import { openChatbotCache, answerKey, normalizeQuestion } from './store.mjs';
import { createKnowledge } from './knowledge.mjs';
import { buildPrompt, clampReply, NO_REPLY, FORMAT_VERSION, MAX_MESSAGE_CHARS } from './prompt.mjs';
import { createProvider, isTestMode } from './providers.mjs';
import { normalizeChatbotSettings, effectiveChat } from './settings.mjs';
import { isFollowupPhrase, buildFollowupPrompt, parseFollowupReply, formatFollowupReport, formatNudge, readLatestSummary } from './followup.mjs';

const TOP_K = 4, MAX_QUEUE = 100, MAX_SEEN = 5000, MAX_COOLDOWNS = 1000, FOLLOWUP_MIN_GAP_MS = 120000, MAX_FOLLOWUPS = 50, MAX_AUDITED = 20, MAX_LOG_ROWS = 1500;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Idempotency key `bot:<jid>:<messageId>` (8-120 chars as jobs.submit requires); an over-long key is replaced by a hash of itself. */
export function replyKey(jid, messageId) {
  const raw = `bot:${jid}:${messageId}`;
  return raw.length >= 8 && raw.length <= 120 ? raw : `bot:${createHash('sha256').update(raw).digest('hex').slice(0, 48)}`;
}

/** Idempotency key for one message of a follow-up run (`part` = 'sum' or 'n<ref>'); same 8-120 character rule as replyKey. */
export function followupKey(jid, id, part = '') {
  const raw = `fu:${jid}:${id}${part ? `:${part}` : ''}`;
  return raw.length >= 8 && raw.length <= 120 ? raw : `fu:${createHash('sha256').update(raw).digest('hex').slice(0, 48)}`;
}

const digitsOf = jid => /^(\d{5,25})(?::\d+)?@(?:s\.whatsapp\.net|c\.us|lid)$/.exec(String(jid ?? ''))?.[1] ?? '';
/** Identities of a message sender comparable with `groupSenders` entries: phone digits and `digits@lid`. */
export function senderIds(message) {
  const ids = new Set();
  const phone = String(message?.senderPhone ?? '').replace(/\D/g, '');
  if (phone) ids.add(phone);
  const lid = String(message?.senderLid ?? '');
  if (/^\d{5,25}@lid$/.test(lid)) ids.add(lid);
  return ids;
}
/** True when any identity of the sender is in the allowed list of that group. */
export const senderAllowed = (message, entries) => { const ids = senderIds(message); return (entries || []).some(entry => ids.has(entry)); };
/** True when the message @mentions one of this account's own JIDs (real mention metadata, or a typed `@number` of this account). */
export function mentionsAccount(message, selfIds) {
  const own = (selfIds || []).map(String).filter(Boolean);
  if (!own.length) return false;
  const ownBare = new Set(own.map(jid => jid.replace(/:\d+@/, '@')));
  if ((Array.isArray(message?.mentions) ? message.mentions : []).some(jid => ownBare.has(String(jid).replace(/:\d+@/, '@')))) return true;
  const ownDigits = new Set(own.map(digitsOf).filter(Boolean));
  for (const [, digits] of String(message?.text ?? '').matchAll(/@(\d{5,25})/g)) if (ownDigits.has(digits)) return true;
  return false;
}
/** Remove @number tokens (mentions) from the text the AI will see. */
export const stripMentions = text => String(text ?? '').replace(/@\d{5,25}/g, ' ').replace(/\s+/g, ' ').trim();

/** Version of everything that shapes an answer apart from the question and provider (global rules, format rules, length cap). */
const providerIdentity = cfg => cfg.provider === 'ollama' ? `${cfg.provider}:${cfg.ollamaUrl}:${cfg.ollamaModel}:${cfg.ollamaTimeoutMs}` : cfg.provider === 'claude' ? `claude:${cfg.claudeModel}` : cfg.provider;
const rulesVersion = cfg => createHash('sha256').update(JSON.stringify([FORMAT_VERSION, cfg.systemRules, cfg.maxReplyChars, providerIdentity(cfg), [...cfg.knowledgeFolders].sort()])).digest('hex').slice(0, 16);
/** Every folder that has to be indexed: the shared ones plus those of every chat that is switched on. */
const indexedFolders = cfg => [...new Set([...cfg.knowledgeFolders, ...Object.values(cfg.chats).filter(rule => rule.enabled).flatMap(rule => rule.knowledgeFolders)])];

/** Run one provider call with a timeout and an abort signal; the call is never retried. */
async function callProvider(adapter, request, { timeoutMs, signal }) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  let timer;
  const call = Promise.resolve().then(() => adapter.complete({ ...request, signal: controller.signal }));
  call.catch(() => {});
  try {
    return await Promise.race([
      call,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => { reject(Object.assign(new Error('Provider timed out.'), { code: 'timeout' })); controller.abort(); }, timeoutMs);
        controller.signal.addEventListener('abort', () => reject(Object.assign(new Error('Provider call aborted.'), { code: 'aborted' })), { once: true });
      })
    ]);
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}

/**
 * ChatBot reply pipeline. Subscribes to the WhatsApp provider's 'message' event, filters incoming messages,
 * and answers allowed ones one at a time through an in-memory FIFO queue using the existing jobs.submit send path.
 * It sends only while running AND settings.chatbot.enabled is true (re-checked immediately before every send).
 *
 * @param {object} options
 * @param {{state:object}} options.store app store (settings.chatbot, targets, runs)
 * @param {object} options.wa WhatsApp provider (EventEmitter with mode, ready())
 * @param {{submit:Function,isBusy:Function}} options.jobs jobs API (single send lane)
 * @param {string} options.directory private data directory (cache location; never indexed)
 */
export function createChatbot({ store, wa, jobs, directory, now = Date.now, log = line => console.log(line), testMode = isTestMode(), providerFactory = createProvider, timeoutMs = 30000, laneTimeoutMs = 60000, lanePollMs = 25, syncIntervalMs = 60000, replyGapMs = 1500 }) {
  const stats = { received: 0, queued: 0, replied: 0, cacheHits: 0, providerCalls: 0, providerErrors: 0, noReply: 0, sendFailures: 0, ignored: {} };
  const queue = [], seen = new Set(), lastReply = new Map(), lastFollowup = new Map(), adapters = new Map(), idleWaiters = [];
  const selfIds = () => (typeof wa.selfIds === 'function' ? wa.selfIds() : []);
  let running = false, draining = false, active = null, cache = null, knowledge = null, abort = null, lastError = '', lastSyncAt = -Infinity, lastSyncSig = '', lifecycle = Promise.resolve(), memoSig = '', memo = null;

  /** Current normalised settings; re-normalised only when the stored object changes. */
  const settings = () => {
    const raw = store.state.settings?.chatbot, sig = JSON.stringify(raw ?? null);
    if (sig !== memoSig) { memo = normalizeChatbotSettings(undefined, raw, { testMode, blockedFolders: [directory] }); memoSig = sig; }
    return memo;
  };
  const enabled = () => running && settings().enabled;
  const total = counts => Object.values(counts).reduce((a, b) => a + b, 0);
  /** Counts-only log line: outcome names and totals, never message text, JIDs or prompts. */
  const report = (outcome, code) => log(`[chatbot] outcome=${outcome}${code ? ` code=${code}` : ''} replied=${stats.replied} cacheHits=${stats.cacheHits} providerErrors=${stats.providerErrors} sendFailures=${stats.sendFailures} ignored=${total(stats.ignored)}`);
  const ignore = reason => { stats.ignored[reason] = (stats.ignored[reason] || 0) + 1; };
  const remember = id => { seen.add(id); if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value); };

  /** Keep a private rolling log of messages in the allowed groups (including history, the owner's and the bot's own) for the follow-up check. */
  function record(message, cfg) {
    try {
      const rule = typeof message.jid === 'string' ? cfg.chats[message.jid] : undefined;
      if (!cache || !rule?.enabled || !rule.followupEnabled || !message.jid.endsWith('@g.us')) return;
      if (message.mode && message.mode !== wa.mode) return;
      const text = (typeof message.text === 'string' ? message.text.trim() : '') || (message.media ? `[ส่งไฟล์ ${String(message.media.fileName || '').slice(0, 60)}]` : '');
      if (!text || typeof message.id !== 'string' || !message.id) return;
      cache.logMessage({ jid: message.jid, id: message.id, senderJid: message.senderJid, senderPhone: message.senderPhone, senderLid: message.senderLid, senderName: message.senderName, text, ts: Number(message.time) || now(), fromMe: message.fromMe === true, replyTo: message.replyTo });
    } catch { /* logging must never break message handling */ }
  }

  /** Synchronous, non-throwing filter. Returns after enqueueing at most one item. */
  function accept(message) {
    stats.received++;
    const cfg = settings();
    if (!running || !cfg.enabled) return ignore('disabled');
    if (!message || typeof message !== 'object') return ignore('invalid');
    record(message, cfg);
    if (message.fromMe === true) return ignore('from_me');
    if (message.history === true) return ignore('history');
    const text = typeof message.text === 'string' ? message.text.trim() : '';
    if (!text) return ignore('no_text');
    const { jid, id } = message;
    if (typeof jid !== 'string' || typeof id !== 'string' || !id) return ignore('invalid');
    if (message.mode && message.mode !== wa.mode) return ignore('wrong_mode');
    const rule = cfg.chats[jid];
    if (!rule?.enabled) return ignore('not_allowed');
    if (!store.state.targets.some(target => target.jid === jid && target.mode === wa.mode)) return ignore('not_target');
    // Groups: only people on this group's allow-list may talk to the bot, and (by default) only when they @mention this account.
    let body = text;
    if (jid.endsWith('@g.us')) {
      const senders = rule.senders;
      if (!senders.length) return ignore('no_senders');
      if (!senderAllowed(message, senders)) return ignore('sender_not_allowed');
      if (rule.requireMention) {
        if (!mentionsAccount(message, selfIds())) return ignore('not_mentioned');
        body = stripMentions(text);
        if (!body) return ignore('no_text');
      }
    }
    const followup = jid.endsWith('@g.us') && rule.followupEnabled && isFollowupPhrase(body, rule.followupPhrases);
    const key = followup ? followupKey(jid, id) : replyKey(jid, id), seenKey = `${jid}\n${id}`;
    if (seen.has(seenKey) || store.state.runs.some(run => run.key === key) || (followup && (store.state.followups || []).some(f => f.jid === jid && f.triggerId === id))) return ignore('duplicate');
    remember(seenKey);
    const t = now();
    if (followup) {
      const lastFu = lastFollowup.get(jid);
      if (lastFu !== undefined && t - lastFu < FOLLOWUP_MIN_GAP_MS) return ignore('followup_cooldown');
      if (queue.length >= MAX_QUEUE) return ignore('queue_full');
      lastFollowup.set(jid, t);
      queue.push({ kind: 'followup', jid, id, key, text: body.slice(0, MAX_MESSAGE_CHARS), asker: message });
      stats.queued++;
      drain();
      return;
    }
    const last = lastReply.get(jid);
    if (last !== undefined && t - last < cfg.cooldownMs) return ignore('cooldown');
    if (queue.length >= MAX_QUEUE) return ignore('queue_full');
    lastReply.set(jid, t);
    if (lastReply.size > MAX_COOLDOWNS) for (const [other, at] of lastReply) if (t - at >= cfg.cooldownMs) lastReply.delete(other);
    queue.push({ jid, id, key, text: body.slice(0, MAX_MESSAGE_CHARS) });
    stats.queued++;
    drain();
  }
  const onMessage = message => { try { accept(message); } catch { ignore('handler_error'); } };

  async function drain() {
    if (draining) return;
    draining = true;
    try { while (running && queue.length) { active = runItem(queue.shift()); await active; } }
    finally { draining = false; active = null; if (!running) queue.length = 0; if (!queue.length) for (const resolve of idleWaiters.splice(0)) resolve(); }
  }

  async function syncKnowledge(cfg) {
    const folders = indexedFolders(cfg), sig = JSON.stringify(folders);
    if (now() - lastSyncAt < syncIntervalMs && sig === lastSyncSig) return;
    lastSyncAt = now(); lastSyncSig = sig;
    try { if ((await knowledge.sync(folders)).changed) cache.clearAnswers(); }
    catch (error) { report('knowledge_error', error.code || error.name); }
  }

  /** Wait for the single send lane instead of failing with 409, then submit once. Never retries a submission that reached the provider. */
  async function sendReply(item, reply) {
    const deadline = Date.now() + laneTimeoutMs;
    for (;;) {
      if (!enabled()) return 'disabled';
      if (!jobs.isBusy()) {
        try { return (await jobs.submit(item.jid, { text: reply, ...(item.quote ? { quote: item.quote } : {}) }, { key: item.key, name: item.name || 'ChatBot' })).status; }
        catch (error) { if (!(error.status === 409 && /in progress/i.test(error.message))) throw error; }
      }
      if (Date.now() >= deadline) return 'lane_timeout';
      await sleep(lanePollMs);
    }
  }

  async function processOne(item) {
    const cfg = settings(), db = cache, kb = knowledge, signal = abort?.signal;
    const rule = cfg.chats[item.jid];
    if (!db || !enabled() || !rule?.enabled) return 'disabled';
    const use = { ...cfg, ...effectiveChat(cfg, rule) };   // this chat's provider / model / prompt, else the global defaults
    if (use.provider === 'none') return 'no_provider';
    if (!wa.ready()) return 'not_ready';
    if (use.knowledgeFolders.length) await syncKnowledge(cfg);
    const identity = providerIdentity(use), key = answerKey({ question: normalizeQuestion(item.text), rulesVersion: rulesVersion(use), provider: identity });
    let reply = db.getAnswer(key), cached = reply !== null;
    if (cached) stats.cacheHits++;
    else {
      let raw;
      try {
        let adapter = adapters.get(identity);
        if (!adapter) { adapter = providerFactory(use.provider, { testMode, ollamaUrl: use.ollamaUrl, ollamaModel: use.ollamaModel, claudeApiKey: () => store.state.secrets?.claudeApiKey ?? '', claudeModel: use.claudeModel, timeoutMs: use.provider === 'ollama' ? use.ollamaTimeoutMs : undefined }); adapters.set(identity, adapter); }
        const prompt = buildPrompt({ systemRules: use.systemRules, chunks: use.knowledgeFolders.length ? kb.search(item.text, TOP_K, use.knowledgeFolders) : [], message: item.text, maxReplyChars: cfg.maxReplyChars });
        stats.providerCalls++;
        raw = await callProvider(adapter, { system: prompt.system, user: prompt.user, maxReplyChars: cfg.maxReplyChars }, { timeoutMs: use.provider === 'ollama' ? use.ollamaTimeoutMs : timeoutMs, signal });
        if (raw !== null && raw !== undefined && typeof raw !== 'string') throw Object.assign(new Error('Provider returned a non-text reply.'), { code: 'bad_reply' });
      } catch (error) { stats.providerErrors++; report('provider_error', error.code || error.name); return 'provider_error'; }
      reply = raw === null || raw === undefined ? '' : clampReply(raw, cfg.maxReplyChars);
      if (!reply || reply.toUpperCase() === NO_REPLY) { stats.noReply++; return 'no_reply'; }
      db.putAnswer(key, reply, cfg.cacheTtlSec);
    }
    const status = await sendReply(item, reply);
    if (status === 'submitted' || status === 'simulated') { stats.replied++; return 'replied'; }
    if (status === 'disabled') return 'disabled';
    stats.sendFailures++;
    return status === 'lane_timeout' ? 'lane_timeout' : `send_${status}`;
  }

  const groupName = jid => wa.groups?.find?.(g => g.id === jid)?.name || store.state.targets.find(t => t.jid === jid)?.name || '';
  const contactName = phone => store.state.contacts?.find?.(c => c.id === `${phone}@s.whatsapp.net`)?.name || '';
  const trimFollowups = () => { const list = store.state.followups; while (list.length > MAX_FOLLOWUPS) list.shift(); list.slice(0, -MAX_AUDITED).forEach(f => { if (f.audit && !f.feedback) delete f.audit; }); };

  /**
   * Read the group's recent messages and ask the AI which requests are still unanswered. Then, with no approval step,
   * post (1) a summary quote-reply to the message that started the check and (2) a quote-reply to each unanswered message.
   * Everything the AI saw and said is kept on the record so a wrong result can be analysed and the prompt/model improved.
   */
  async function processFollowup(item) {
    const cfg = settings(), db = cache, signal = abort?.signal;
    const rule = cfg.chats[item.jid];
    if (!db || !enabled() || !rule?.enabled) return 'disabled';
    const use = { ...cfg, ...effectiveChat(cfg, rule) };
    if (use.provider === 'none') return 'no_provider';
    if (!wa.ready()) return 'not_ready';
    const senders = rule.senders;
    const windowMs = rule.followupWindowHours * 3600 * 1000, t = now();
    const log = db.groupLog(item.jid, t - windowMs, MAX_LOG_ROWS);
    const numbered = new Map();
    const rows = log.map((row, index) => {
      const ids = senderIds({ senderPhone: row.senderPhone, senderLid: row.senderLid });
      const role = row.fromMe ? 'owner' : senders.some(entry => ids.has(entry)) ? 'allowed' : 'other';
      const label = role === 'owner' ? 'เจ้าของบัญชี/บอท' : row.senderName || contactName(row.senderPhone) || row.senderPhone || row.senderLid || 'ไม่ทราบชื่อ';
      const n = index + 1; numbered.set(row.id, n);
      return { n, id: row.id, role, label, text: row.text, ts: row.ts, senderJid: row.senderJid, replyTo: row.replyTo ? numbered.get(row.replyTo) || '' : '' };
    });
    for (const row of rows) { if (row.replyTo && (row.role === 'allowed' || row.role === 'owner')) { const target = rows[row.replyTo - 1]; if (target && !target.answeredBy && target.n !== row.n) target.answeredBy = row.n; } }
    const summary = rule.summaryFolder ? await readLatestSummary(rule.summaryFolder, { blockedFolders: [directory], timezone: store.state.settings.timezone }) : null;
    const usable = summary && !summary.error ? summary : null;
    const identity = providerIdentity(use);
    const entry = { id: randomBytes(8).toString('hex'), mode: wa.mode, jid: item.jid, groupName: groupName(item.jid), createdAt: t, triggerId: item.id, asker: item.asker?.senderName || contactName(item.asker?.senderPhone) || item.asker?.senderPhone || '', windowHours: rule.followupWindowHours, messages: rows.length, model: use.provider === 'ollama' ? `ollama:${use.ollamaModel}` : use.provider === 'claude' ? `claude:${use.claudeModel}` : use.provider, summaryFile: usable?.name || '', summaryNote: summary?.error || '', status: 'checking', text: '', pending: 0, answered: 0, replies: [], audit: { provider: identity, system: '', user: '', raw: '', requests: [], droppedAsAnswered: [], notQuotable: [], skippedByLimit: [] } };
    const list = (store.state.followups ||= []);
    list.push(entry);
    let text, pending = [];
    if (!rows.length) text = formatFollowupReport({ pending: [], windowHours: rule.followupWindowHours });
    else {
      let raw, parsed;
      try {
        let adapter = adapters.get(identity);
        if (!adapter) { adapter = providerFactory(use.provider, { testMode, ollamaUrl: use.ollamaUrl, ollamaModel: use.ollamaModel, claudeApiKey: () => store.state.secrets?.claudeApiKey ?? '', claudeModel: use.claudeModel, timeoutMs: use.provider === 'ollama' ? use.ollamaTimeoutMs : undefined }); adapters.set(identity, adapter); }
        const prompt = buildFollowupPrompt({ rows, windowHours: rule.followupWindowHours, summary: usable, timeZone: store.state.settings.timezone, now: t });
        entry.audit.system = prompt.system; entry.audit.user = prompt.user;
        stats.providerCalls++;
        raw = await callProvider(adapter, { system: prompt.system, user: prompt.user, maxReplyChars: 2000 }, { timeoutMs: use.provider === 'ollama' ? use.ollamaTimeoutMs : Math.max(timeoutMs, 60000), signal });
        entry.audit.raw = String(raw ?? '').slice(0, 8000);
        parsed = parseFollowupReply(raw, new Set(rows.map(r => r.n)));
      } catch (error) {
        stats.providerErrors++; report('followup_error', error.code || error.name);
        Object.assign(entry, { status: 'failed', error: String(error.code || error.name || 'error').slice(0, 60) });
        trimFollowups(); await store.save();
        return 'followup_failed';
      }
      entry.audit.requests = parsed.all;
      // A message an allowed member (or the owner) quote-replied to is answered for certain, whatever the model says.
      pending = parsed.pending.filter(p => { const dropped = p.ref && rows[p.ref - 1]?.answeredBy; if (dropped) entry.audit.droppedAsAnswered.push(p.ref); return !dropped; });
      const timeOf = ref => { const row = rows.find(r => r.n === ref); return row ? new Intl.DateTimeFormat('th-TH', { timeZone: store.state.settings.timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(row.ts)) : ''; };
      text = formatFollowupReport({ pending, answered: parsed.answered, windowHours: rule.followupWindowHours, timeOf });
      entry.pending = pending.length; entry.answered = parsed.answered;
    }
    entry.text = text;
    // Plan the messages: the summary first (quoting the trigger), then one quote-reply per unanswered message (capped).
    const plan = [{ kind: 'sum', ref: 0, text, key: followupKey(item.jid, entry.id, 'sum'), quote: item.asker?.id ? { id: item.id, participant: item.asker.senderJid || '', text: String(item.asker.text || '').slice(0, 500) } : undefined }];
    const seenRefs = new Set();
    for (const p of pending) {
      if (!p.ref || seenRefs.has(p.ref)) continue;
      seenRefs.add(p.ref);
      const row = rows[p.ref - 1];
      if (!row || row.role === 'owner' || !row.senderJid) { entry.audit.notQuotable.push(p.ref); continue; }
      if (plan.length - 1 >= rule.followupMaxReplies) { entry.audit.skippedByLimit.push(p.ref); continue; }
      plan.push({ kind: 'nudge', ref: p.ref, text: formatNudge({ owner: p.owner }), key: followupKey(item.jid, entry.id, `n${p.ref}`), quote: { id: row.id, participant: row.senderJid, text: row.text.slice(0, 500) } });
    }
    entry.status = 'sending'; trimFollowups(); await store.save();
    for (const [index, step] of plan.entries()) {
      if (index && replyGapMs) await sleep(replyGapMs);
      const status = await sendReply({ jid: item.jid, key: step.key, quote: step.quote, name: 'ChatBot ติดตามงาน' }, step.text);
      const ok = status === 'submitted' || status === 'simulated';
      entry.replies.push({ kind: step.kind, ref: step.ref, status, ok });
      if (ok) stats.replied++; else stats.sendFailures++;
      if (status === 'disabled') break;
    }
    const okCount = entry.replies.filter(r => r.ok).length;
    entry.status = okCount === plan.length ? 'sent' : okCount ? 'partial' : 'send_failed';
    entry.sentAt = now();
    trimFollowups(); await store.save();
    return `followup_${entry.status}`;
  }

  /** Owner's verdict on a finished check ("correct" or "wrong" + note), kept with the audit data for later tuning. */
  async function feedbackFollowup(id, { verdict, note = '' } = {}) {
    const entry = (store.state.followups || []).find(f => f.id === id);
    if (!entry) throw Object.assign(new Error('ไม่พบรายงานนี้'), { status: 404 });
    if (verdict !== 'correct' && verdict !== 'wrong') throw Object.assign(new Error('verdict must be "correct" or "wrong"'), { status: 400 });
    entry.feedback = { verdict, note: String(note ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 500), at: now() };
    await store.save();
    return { ok: true };
  }

  async function runItem(item) {
    let outcome;
    try { outcome = item.kind === 'followup' ? await processFollowup(item) : await processOne(item); }
    catch (error) { stats.sendFailures++; outcome = 'error'; report(outcome, error.status || error.code || error.name); return; }
    if (outcome !== 'provider_error' && outcome !== 'followup_failed') report(outcome);
  }

  async function doStart() {
    if (running) return;
    if (typeof wa.on !== 'function') throw new Error('WhatsApp provider cannot emit message events.');
    cache = await openChatbotCache(directory, { now });
    knowledge = createKnowledge({ cache, blockedFolders: [directory] });
    abort = new AbortController(); lastError = ''; lastSyncAt = -Infinity; lastSyncSig = '';
    running = true;
    wa.on('message', onMessage);
  }
  async function doStop() {
    if (!running) return;
    running = false;
    wa.off('message', onMessage);
    abort.abort(); queue.length = 0;
    if (active) await Promise.race([active, sleep(3000)]);
    cache?.close(); cache = null; knowledge = null;
  }
  const chain = operation => { const next = lifecycle.then(operation); lifecycle = next.catch(() => {}); return next; };

  return {
    /** Start listening (opens the cache). Throws if the cache cannot be opened; nothing is sent in that case. */
    start: () => chain(doStart),
    stop: () => chain(doStop),
    /** Align the running state with settings.chatbot.enabled. Never throws: a failure is recorded in `lastError`. */
    apply: () => chain(async () => {
      try { const want = settings().enabled; if (want && !running) await doStart(); else if (!want && running) await doStop(); }
      catch (error) { lastError = `Chatbot could not start (${error.code || error.name}).`; report('start_failed', error.code || error.name); }
    }),
    /** Resolves when the queue is empty and no reply is in flight. */
    idle: () => (!draining && !queue.length ? Promise.resolve() : new Promise(resolve => idleWaiters.push(resolve))),
    stats: () => ({ ...stats, ignored: { ...stats.ignored }, pending: queue.length }),
    feedbackFollowup,
    get running() { return running; },
    get lastError() { return lastError; }
  };
}
