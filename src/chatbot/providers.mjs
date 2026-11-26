import { extractUserMessage, NO_REPLY } from './prompt.mjs';

/** Provider names accepted in settings. "fake" is further restricted to test mode. */
export const PROVIDER_NAMES = Object.freeze(['none', 'fake', 'claude', 'openai']);
export const NOT_CONFIGURED = 'provider not configured in this build';

/** Test mode is enabled by NODE_ENV=test or the explicit WAA_CHATBOT_TEST=1 switch. */
export const isTestMode = (env = process.env) => env.NODE_ENV === 'test' || env.WAA_CHATBOT_TEST === '1';

export const CLAUDE_API_URL = 'https://api.anthropic.com/v1/messages';
export const CLAUDE_DEFAULT_MODEL = 'claude-sonnet-5-5';
const CLAUDE_API_VERSION = '2023-06-01';
const CLAUDE_TIMEOUT_MS = 25000;
const CLAUDE_DEFAULT_MAX_TOKENS = 512, CLAUDE_MAX_TOKENS_CAP = 1024;

/**
 * Adapter interface: `{ name, complete({system, user, signal}) -> Promise<string|null> }`.
 * Returning null means "no reply". The openai adapter is still a stub in this build: it makes no network call
 * and reads no API key. `keyEnvName` documents which environment variable a future real adapter must use.
 */
const stub = (name, keyEnvName) => ({ name, keyEnvName, async complete() { throw new Error(`${name} ${NOT_CONFIGURED}`); } });

/** Error carrying a short machine-readable code. The message is a fixed string: never a response body, a key or a prompt. */
const claudeError = (code, message = code) => Object.assign(new Error(message), { code });

/** Character budget -> token budget (1 token per character is a safe upper bound), bounded to 1..1024; 512 when unknown. */
const maxTokensFor = chars => (Number.isFinite(chars) && chars >= 1 ? Math.min(CLAUDE_MAX_TOKENS_CAP, Math.floor(chars)) : CLAUDE_DEFAULT_MAX_TOKENS);

/** Join the text blocks of a Messages API response. Non-text blocks (thinking, tool use) are ignored. */
const textOf = data => (Array.isArray(data?.content) ? data.content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('') : '').trim();

/**
 * Claude adapter: one POST to the Anthropic Messages API per call, never retried.
 * - The API key is read from process.env.ANTHROPIC_API_KEY at call time and only ever placed in the x-api-key header.
 * - Failures surface as short codes (claude_http_<status>, claude_network, claude_timeout, claude_aborted, claude_bad_response);
 *   response bodies, the key and the original low-level error text are never copied into the thrown error.
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl] injectable fetch (default: globalThis.fetch, resolved at call time)
 * @param {number} [options.timeoutMs] request timeout; the pipeline has its own, longer outer timeout
 * @param {number} [options.maxReplyChars] default reply budget when `complete` is not given one
 */
function createClaudeProvider({ fetchImpl, timeoutMs = CLAUDE_TIMEOUT_MS, maxReplyChars } = {}) {
  return {
    name: 'claude',
    keyEnvName: 'ANTHROPIC_API_KEY',
    async complete({ system, user, signal, maxReplyChars: callChars } = {}) {
      const key = String(process.env.ANTHROPIC_API_KEY ?? '').trim();
      if (!key) throw claudeError('claude_no_key', `claude ${NOT_CONFIGURED} or environment: ANTHROPIC_API_KEY is not set.`);
      const doFetch = fetchImpl ?? globalThis.fetch;
      if (typeof doFetch !== 'function') throw claudeError('claude_network');
      if (signal?.aborted) throw claudeError('claude_aborted');

      const body = { model: String(process.env.WAA_CHATBOT_CLAUDE_MODEL ?? '').trim() || CLAUDE_DEFAULT_MODEL, max_tokens: maxTokensFor(callChars ?? maxReplyChars) };
      if (system) body.system = String(system);
      body.messages = [{ role: 'user', content: String(user ?? '') }];

      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
      const onAbort = () => controller.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      const failure = () => claudeError(timedOut ? 'claude_timeout' : controller.signal.aborted ? 'claude_aborted' : 'claude_network');
      try {
        let response;
        try {
          response = await doFetch(CLAUDE_API_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': CLAUDE_API_VERSION },
            body: JSON.stringify(body),
            redirect: 'error', // never forward the key to another host
            signal: controller.signal
          });
        } catch { throw failure(); }
        if (!response || typeof response.status !== 'number') throw claudeError('claude_bad_response');
        if (response.status < 200 || response.status > 299) {
          try { await response.body?.cancel(); } catch { /* the body is deliberately never read */ }
          throw claudeError(`claude_http_${response.status}`);
        }
        let data;
        try { data = await response.json(); } catch { throw timedOut || controller.signal.aborted ? failure() : claudeError('claude_bad_response'); }
        const text = textOf(data);
        return !text || text.toUpperCase() === NO_REPLY ? null : text;
      } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
    }
  };
}

export function createProvider(name, { testMode = isTestMode(), fetchImpl, timeoutMs, maxReplyChars } = {}) {
  switch (name) {
    case 'none': return { name: 'none', async complete() { return null; } };
    case 'fake':
      if (!testMode) throw new Error('The fake provider is available only in test mode.');
      return { name: 'fake', async complete({ user }) { return `echo: ${extractUserMessage(user)}`; } };
    case 'claude': return createClaudeProvider({ fetchImpl, ...(timeoutMs === undefined ? {} : { timeoutMs }), maxReplyChars });
    case 'openai': return stub('openai', 'OPENAI_API_KEY');
    default: throw new Error(`Unknown chatbot provider: ${String(name).slice(0, 40)}`);
  }
}
