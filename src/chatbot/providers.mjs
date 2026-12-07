import { extractUserMessage, NO_REPLY } from './prompt.mjs';

/** Provider names accepted in settings. "fake" is further restricted to test mode. */
export const PROVIDER_NAMES = Object.freeze(['none', 'fake', 'claude', 'ollama', 'openai']);
export const NOT_CONFIGURED = 'provider not configured in this build';

/** Test mode is enabled by NODE_ENV=test or the explicit WAA_CHATBOT_TEST=1 switch. */
export const isTestMode = (env = process.env) => env.NODE_ENV === 'test' || env.WAA_CHATBOT_TEST === '1';

export const CLAUDE_API_URL = 'https://api.anthropic.com/v1/messages';
export const CLAUDE_DEFAULT_MODEL = 'claude-sonnet-5-5';
/** Models offered as suggestions in the settings page; any model name is accepted. */
export const CLAUDE_MODEL_SUGGESTIONS = Object.freeze(['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-fable-5-2']);
export const OLLAMA_DEFAULT_URL = 'http://127.0.0.1:11434';
const CLAUDE_API_VERSION = '2023-06-01';
const CLAUDE_TIMEOUT_MS = 25000;
const CLAUDE_DEFAULT_MAX_TOKENS = 512, CLAUDE_MAX_TOKENS_CAP = 1024;
const OLLAMA_TIMEOUT_MS = 120000;

/**
 * Adapter interface: `{ name, complete({system, user, signal}) -> Promise<string|null> }`.
 * Returning null means "no reply". The openai adapter is still a stub in this build: it makes no network call
 * and reads no API key. A future real adapter must take its key from the settings page, never from the environment.
 */
const stub = name => ({ name, async complete() { throw new Error(`${name} ${NOT_CONFIGURED}`); } });

/** Error carrying a short machine-readable code. The message is a fixed string: never a response body, a key or a prompt. */
const claudeError = (code, message = code) => Object.assign(new Error(message), { code });

/** Character budget -> token budget (1 token per character is a safe upper bound), bounded to 1..1024; 512 when unknown. */
const maxTokensFor = chars => (Number.isFinite(chars) && chars >= 1 ? Math.min(CLAUDE_MAX_TOKENS_CAP, Math.floor(chars)) : CLAUDE_DEFAULT_MAX_TOKENS);

/** Join the text blocks of a Messages API response. Non-text blocks (thinking, tool use) are ignored. */
const textOf = data => (Array.isArray(data?.content) ? data.content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('') : '').trim();

/** Only a same-machine Ollama service is accepted; remote/LAN hosts and URL credentials are deliberately refused. */
export function normalizeOllamaUrl(value = OLLAMA_DEFAULT_URL) {
  let url;
  try { url = new URL(String(value).trim()); } catch { throw Object.assign(new Error('Ollama URL must be a valid loopback HTTP URL.'), { status: 400 }); }
  if (url.protocol !== 'http:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw Object.assign(new Error('Ollama URL must use http://127.0.0.1, http://localhost or http://[::1] with no path or credentials.'), { status: 400 });
  return url.origin;
}

const ollamaError = code => Object.assign(new Error(code), { code, status: code === 'ollama_timeout' ? 504 : 502 });
const ollamaEndpoint = (baseUrl, path) => `${normalizeOllamaUrl(baseUrl)}${path}`;

/** OCR/embedding models answer poorly (or not at all) as chat bots. Capabilities are only present on newer Ollama versions. */
const NON_CHAT_NAME = /ocr|embed|rerank|bge-|nomic|minilm/i;
export const isChatModel = (name, capabilities = []) => !NON_CHAT_NAME.test(name) && (!capabilities.length || capabilities.includes('completion'));
/** Preferred general-purpose models for short Thai/English customer replies, best first. Matched by name prefix. */
export const OLLAMA_RECOMMENDED = Object.freeze(['qwen3:8b', 'qwen3.5', 'gemma3', 'llama3.1', 'qwen2.5', 'llama3.2', 'qwen3']);
/** Pick the best installed chat model, or '' when none is suitable. */
export function recommendOllamaModel(models) {
  const chat = (models || []).filter(model => model.chat);
  for (const prefix of OLLAMA_RECOMMENDED) { const hit = chat.find(model => model.name === prefix || model.name.startsWith(prefix)); if (hit) return hit.name; }
  return chat[0]?.name ?? '';
}

/** Query the local Ollama model inventory. Used by the authenticated settings UI. */
export async function listOllamaModels({ baseUrl = OLLAMA_DEFAULT_URL, fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  if (typeof fetchImpl !== 'function') throw ollamaError('ollama_network');
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try { response = await fetchImpl(ollamaEndpoint(baseUrl, '/api/tags'), { method: 'GET', redirect: 'error', signal: controller.signal }); }
    catch { throw ollamaError(controller.signal.aborted ? 'ollama_timeout' : 'ollama_network'); }
    if (!response || typeof response.status !== 'number') throw ollamaError('ollama_bad_response');
    if (!response.ok) { try { await response.body?.cancel(); } catch {} throw ollamaError(`ollama_http_${response.status}`); }
    if (Number(response.headers?.get?.('content-length') || 0) > 1024 * 1024) throw ollamaError('ollama_bad_response');
    let data;
    try { data = await response.json(); } catch { throw ollamaError('ollama_bad_response'); }
    if (!Array.isArray(data?.models)) throw ollamaError('ollama_bad_response');
    return data.models.slice(0, 500).map(item => {
      const name = String(item?.name || item?.model || '').trim(), capabilities = Array.isArray(item?.capabilities) ? item.capabilities.filter(c => typeof c === 'string').slice(0, 10) : [];
      return { name, size: Number(item?.size || 0), modifiedAt: String(item?.modified_at || ''), parameterSize: String(item?.details?.parameter_size || '').slice(0, 20), capabilities, chat: isChatModel(name, capabilities) };
    }).filter(item => item.name && item.name.length <= 200 && !/\s|[\0-\x1f\x7f]/.test(item.name));
  } finally { clearTimeout(timer); }
}

function createOllamaProvider({ baseUrl = OLLAMA_DEFAULT_URL, model, fetchImpl, timeoutMs = OLLAMA_TIMEOUT_MS } = {}) {
  const url = normalizeOllamaUrl(baseUrl), selected = String(model || '').trim();
  if (!selected) throw ollamaError('ollama_no_model');
  return {
    name: 'ollama',
    async complete({ system, user, signal } = {}) {
      const doFetch = fetchImpl ?? globalThis.fetch;
      if (typeof doFetch !== 'function') throw ollamaError('ollama_network');
      if (signal?.aborted) throw ollamaError('ollama_aborted');
      const controller = new AbortController(); let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs), onAbort = () => controller.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        let response;
        try {
          response = await doFetch(`${url}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: selected, messages: [...(system ? [{ role: 'system', content: String(system) }] : []), { role: 'user', content: String(user ?? '') }], stream: false, think: false }), redirect: 'error', signal: controller.signal });
        } catch { throw ollamaError(timedOut ? 'ollama_timeout' : controller.signal.aborted ? 'ollama_aborted' : 'ollama_network'); }
        if (!response || typeof response.status !== 'number') throw ollamaError('ollama_bad_response');
        if (!response.ok) { try { await response.body?.cancel(); } catch {} throw ollamaError(`ollama_http_${response.status}`); }
        let data;
        try { data = await response.json(); } catch { throw ollamaError('ollama_bad_response'); }
        const text = typeof data?.message?.content === 'string' ? data.message.content.trim() : '';
        return !text || text.toUpperCase() === NO_REPLY ? null : text;
      } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
    }
  };
}

/**
 * Claude adapter: one POST to the Anthropic Messages API per call, never retried.
 * - The API key (a string or a function returning one, resolved at call time) comes from the settings page, never from the
 *   environment, and is only ever placed in the x-api-key header.
 * - Failures surface as short codes (claude_http_<status>, claude_network, claude_timeout, claude_aborted, claude_bad_response);
 *   response bodies, the key and the original low-level error text are never copied into the thrown error.
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl] injectable fetch (default: globalThis.fetch, resolved at call time)
 * @param {number} [options.timeoutMs] request timeout; the pipeline has its own, longer outer timeout
 * @param {number} [options.maxReplyChars] default reply budget when `complete` is not given one
 */
function createClaudeProvider({ fetchImpl, timeoutMs = CLAUDE_TIMEOUT_MS, maxReplyChars, apiKey, model } = {}) {
  return {
    name: 'claude',
    async complete({ system, user, signal, maxReplyChars: callChars } = {}) {
      const key = String((typeof apiKey === 'function' ? apiKey() : apiKey) ?? '').trim();
      if (!key) throw claudeError('claude_no_key', 'Claude API key is not set. Add it in Settings > ChatBot.');
      const doFetch = fetchImpl ?? globalThis.fetch;
      if (typeof doFetch !== 'function') throw claudeError('claude_network');
      if (signal?.aborted) throw claudeError('claude_aborted');

      const body = { model: String(model ?? '').trim() || CLAUDE_DEFAULT_MODEL, max_tokens: maxTokensFor(callChars ?? maxReplyChars) };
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

export function createProvider(name, { testMode = isTestMode(), fetchImpl, timeoutMs, maxReplyChars, ollamaUrl, ollamaModel, claudeApiKey, claudeModel } = {}) {
  switch (name) {
    case 'none': return { name: 'none', async complete() { return null; } };
    case 'fake':
      if (!testMode) throw new Error('The fake provider is available only in test mode.');
      return { name: 'fake', async complete({ user }) { return `echo: ${extractUserMessage(user)}`; } };
    case 'claude': return createClaudeProvider({ fetchImpl, ...(timeoutMs === undefined ? {} : { timeoutMs }), maxReplyChars, apiKey: claudeApiKey, model: claudeModel });
    case 'ollama': return createOllamaProvider({ baseUrl: ollamaUrl, model: ollamaModel, fetchImpl, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    case 'openai': return stub('openai');
    default: throw new Error(`Unknown chatbot provider: ${String(name).slice(0, 40)}`);
  }
}
