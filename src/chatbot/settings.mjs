import { assert, targetJid } from '../security.mjs';
import { normalizeFolder } from '../file-source.mjs';
import { PROVIDER_NAMES, isTestMode } from './providers.mjs';
import { canonicalSync, isWithin } from './paths.mjs';

/** Bounds enforced on every chatbot setting. */
export const CHATBOT_LIMITS = Object.freeze({ maxJids: 200, maxFolders: 20, maxRulesChars: 8000, cooldownMs: [0, 3600000], cacheTtlSec: [0, 2592000], maxReplyChars: [50, 4000] });

/** Defaults stored under `settings.chatbot`. The chatbot is off and answers nobody until explicitly configured. */
export const chatbotDefaults = () => ({ enabled: false, allowedJids: [], allowGroups: false, systemRules: '', knowledgeFolders: [], provider: 'none', cooldownMs: 3000, cacheTtlSec: 86400, maxReplyChars: 1000 });

const flag = name => v => { assert(typeof v === 'boolean', `chatbot.${name} must be true or false.`); return v; };
const intIn = (name, [lo, hi]) => v => { assert(Number.isInteger(v) && v >= lo && v <= hi, `chatbot.${name} must be an integer from ${lo} to ${hi}.`); return v; };

function fieldRules({ testMode, blockedFolders }) {
  const blocked = blockedFolders.map(canonicalSync);
  return {
    enabled: flag('enabled'),
    allowGroups: flag('allowGroups'),
    allowedJids: v => {
      assert(Array.isArray(v) && v.length <= CHATBOT_LIMITS.maxJids, `chatbot.allowedJids must be a list of at most ${CHATBOT_LIMITS.maxJids} WhatsApp JIDs.`);
      return [...new Set(v.map(targetJid))];
    },
    systemRules: v => {
      assert(typeof v === 'string' && v.length <= CHATBOT_LIMITS.maxRulesChars && !v.includes('\0'), `chatbot.systemRules must be text of at most ${CHATBOT_LIMITS.maxRulesChars} characters.`);
      return v.replace(/\r\n?/g, '\n');
    },
    knowledgeFolders: v => {
      assert(Array.isArray(v) && v.length <= CHATBOT_LIMITS.maxFolders, `chatbot.knowledgeFolders must be a list of at most ${CHATBOT_LIMITS.maxFolders} absolute folder paths.`);
      const folders = [...new Set(v.map(normalizeFolder))];
      for (const folder of folders) assert(!blocked.some(b => isWithin(b, canonicalSync(folder))), "The application's private data folder cannot be used as a knowledge folder.");
      return folders;
    },
    provider: v => {
      assert(typeof v === 'string' && PROVIDER_NAMES.includes(v), `Unknown chatbot provider. Use one of: ${PROVIDER_NAMES.join(', ')}.`);
      assert(v !== 'fake' || testMode, 'The fake provider is available only in test mode.');
      return v;
    },
    cooldownMs: intIn('cooldownMs', CHATBOT_LIMITS.cooldownMs),
    cacheTtlSec: intIn('cacheTtlSec', CHATBOT_LIMITS.cacheTtlSec),
    maxReplyChars: intIn('maxReplyChars', CHATBOT_LIMITS.maxReplyChars)
  };
}

/**
 * Validate a (possibly partial) chatbot settings patch and merge it over the stored values.
 * - `input === undefined` keeps the stored settings (existing clients never send a `chatbot` key).
 * - Stored values are re-checked leniently: an invalid stored value falls back to its safe default instead of throwing.
 * - `input` is checked strictly: wrong types, out-of-range numbers, unknown keys and unknown providers throw a 400 error.
 */
export function normalizeChatbotSettings(input, current, { testMode = isTestMode(), blockedFolders = [] } = {}) {
  const rules = fieldRules({ testMode, blockedFolders });
  const result = chatbotDefaults();
  if (current && typeof current === 'object' && !Array.isArray(current)) {
    for (const key of Object.keys(result)) {
      if (!Object.hasOwn(current, key)) continue;
      let stored = current[key];
      if (['allowedJids', 'knowledgeFolders'].includes(key) && Array.isArray(stored)) stored = stored.filter(item => { try { rules[key]([item]); return true; } catch { return false; } });
      try { result[key] = rules[key](stored); } catch { /* keep the safe default */ }
    }
  }
  if (input === undefined) return result;
  assert(input && typeof input === 'object' && !Array.isArray(input), 'chatbot settings must be an object.');
  for (const key of Object.keys(input)) {
    assert(Object.hasOwn(rules, key), `Unknown chatbot setting: ${key.slice(0, 40)}.`);
    result[key] = rules[key](input[key]);
  }
  return result;
}
