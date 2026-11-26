import { createHash } from 'node:crypto';
import { openChatbotCache, answerKey, normalizeQuestion } from './store.mjs';
import { createKnowledge } from './knowledge.mjs';
import { buildPrompt, clampReply, NO_REPLY, FORMAT_VERSION, MAX_MESSAGE_CHARS } from './prompt.mjs';
import { createProvider, isTestMode } from './providers.mjs';
import { normalizeChatbotSettings } from './settings.mjs';

const TOP_K = 4, MAX_QUEUE = 100, MAX_SEEN = 5000, MAX_COOLDOWNS = 1000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Idempotency key `bot:<jid>:<messageId>` (8-120 chars as jobs.submit requires); an over-long key is replaced by a hash of itself. */
export function replyKey(jid, messageId) {
  const raw = `bot:${jid}:${messageId}`;
  return raw.length >= 8 && raw.length <= 120 ? raw : `bot:${createHash('sha256').update(raw).digest('hex').slice(0, 48)}`;
}

/** Version of everything that shapes an answer apart from the question and provider (global rules, format rules, length cap). */
const rulesVersion = cfg => createHash('sha256').update(JSON.stringify([FORMAT_VERSION, cfg.systemRules, cfg.maxReplyChars])).digest('hex').slice(0, 16);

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
export function createChatbot({ store, wa, jobs, directory, now = Date.now, log = line => console.log(line), testMode = isTestMode(), providerFactory = createProvider, timeoutMs = 30000, laneTimeoutMs = 60000, lanePollMs = 25, syncIntervalMs = 60000 }) {
  const stats = { received: 0, queued: 0, replied: 0, cacheHits: 0, providerCalls: 0, providerErrors: 0, noReply: 0, sendFailures: 0, ignored: {} };
  const queue = [], seen = new Set(), lastReply = new Map(), adapters = new Map(), idleWaiters = [];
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

  /** Synchronous, non-throwing filter. Returns after enqueueing at most one item. */
  function accept(message) {
    stats.received++;
    const cfg = settings();
    if (!running || !cfg.enabled) return ignore('disabled');
    if (!message || typeof message !== 'object') return ignore('invalid');
    if (message.fromMe === true) return ignore('from_me');
    if (message.history === true) return ignore('history');
    const text = typeof message.text === 'string' ? message.text.trim() : '';
    if (!text) return ignore('no_text');
    const { jid, id } = message;
    if (typeof jid !== 'string' || typeof id !== 'string' || !id) return ignore('invalid');
    if (message.mode && message.mode !== wa.mode) return ignore('wrong_mode');
    if (jid.endsWith('@g.us') && !cfg.allowGroups) return ignore('group_blocked');
    if (!cfg.allowedJids.includes(jid)) return ignore('not_allowed');
    if (!store.state.targets.some(target => target.jid === jid && target.mode === wa.mode)) return ignore('not_target');
    const key = replyKey(jid, id), seenKey = `${jid}\n${id}`;
    if (seen.has(seenKey) || store.state.runs.some(run => run.key === key)) return ignore('duplicate');
    remember(seenKey);
    const t = now(), last = lastReply.get(jid);
    if (last !== undefined && t - last < cfg.cooldownMs) return ignore('cooldown');
    if (queue.length >= MAX_QUEUE) return ignore('queue_full');
    lastReply.set(jid, t);
    if (lastReply.size > MAX_COOLDOWNS) for (const [other, at] of lastReply) if (t - at >= cfg.cooldownMs) lastReply.delete(other);
    queue.push({ jid, id, key, text: text.slice(0, MAX_MESSAGE_CHARS) });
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
    const sig = JSON.stringify(cfg.knowledgeFolders);
    if (now() - lastSyncAt < syncIntervalMs && sig === lastSyncSig) return;
    lastSyncAt = now(); lastSyncSig = sig;
    try { if ((await knowledge.sync(cfg.knowledgeFolders)).changed) cache.clearAnswers(); }
    catch (error) { report('knowledge_error', error.code || error.name); }
  }

  /** Wait for the single send lane instead of failing with 409, then submit once. Never retries a submission that reached the provider. */
  async function sendReply(item, reply) {
    const deadline = Date.now() + laneTimeoutMs;
    for (;;) {
      if (!enabled()) return 'disabled';
      if (!jobs.isBusy()) {
        try { return (await jobs.submit(item.jid, { text: reply }, { key: item.key, name: 'ChatBot' })).status; }
        catch (error) { if (!(error.status === 409 && /in progress/i.test(error.message))) throw error; }
      }
      if (Date.now() >= deadline) return 'lane_timeout';
      await sleep(lanePollMs);
    }
  }

  async function processOne(item) {
    const cfg = settings(), db = cache, kb = knowledge, signal = abort?.signal;
    if (!db || !enabled()) return 'disabled';
    if (cfg.provider === 'none') return 'no_provider';
    if (!wa.ready()) return 'not_ready';
    if (cfg.knowledgeFolders.length) await syncKnowledge(cfg);
    const key = answerKey({ question: normalizeQuestion(item.text), rulesVersion: rulesVersion(cfg), provider: cfg.provider });
    let reply = db.getAnswer(key), cached = reply !== null;
    if (cached) stats.cacheHits++;
    else {
      let raw;
      try {
        let adapter = adapters.get(cfg.provider);
        if (!adapter) { adapter = providerFactory(cfg.provider, { testMode }); adapters.set(cfg.provider, adapter); }
        const prompt = buildPrompt({ systemRules: cfg.systemRules, chunks: cfg.knowledgeFolders.length ? kb.search(item.text, TOP_K) : [], message: item.text, maxReplyChars: cfg.maxReplyChars });
        stats.providerCalls++;
        raw = await callProvider(adapter, { system: prompt.system, user: prompt.user, maxReplyChars: cfg.maxReplyChars }, { timeoutMs, signal });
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

  async function runItem(item) {
    let outcome;
    try { outcome = await processOne(item); }
    catch (error) { stats.sendFailures++; outcome = 'error'; report(outcome, error.status || error.code || error.name); return; }
    if (outcome !== 'provider_error') report(outcome);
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
    get running() { return running; },
    get lastError() { return lastError; }
  };
}
