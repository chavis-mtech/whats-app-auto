import { assert, targetJid } from '../security.mjs';
import { normalizeExpectedPhone } from '../phone.mjs';
import { normalizeFolder } from '../file-source.mjs';
import { PROVIDER_NAMES, isTestMode, normalizeOllamaUrl, OLLAMA_DEFAULT_URL, CLAUDE_DEFAULT_MODEL } from './providers.mjs';
import { canonicalSync, isWithin } from './paths.mjs';

/** Bounds enforced on every chatbot setting. */
export const CHATBOT_LIMITS = Object.freeze({ maxJids: 200, maxFolders: 20, maxRulesChars: 8000, maxModelChars: 200, maxSendersPerGroup: 50, maxPhrases: 10, maxPhraseChars: 60, followupWindowHours: [1, 72], followupMaxReplies: [0, 20], cooldownMs: [0, 3600000], cacheTtlSec: [0, 2592000], maxReplyChars: [50, 4000], ollamaTimeoutMs: [5000, 300000] });

/**
 * Global defaults stored under `settings.chatbot`. The chatbot is off and answers nobody until a chat is switched on.
 * Everything that differs between chats (who may talk to it, which AI, the prompt, the follow-up check) lives in `chats[jid]`.
 * `provider`, `ollamaModel`, `claudeModel` and `systemRules` here are the defaults that a chat inherits unless it overrides them.
 */
export const chatbotDefaults = () => ({ enabled: false, provider: 'none', ollamaUrl: OLLAMA_DEFAULT_URL, ollamaModel: '', claudeModel: CLAUDE_DEFAULT_MODEL, systemRules: '', knowledgeFolders: [], ollamaTimeoutMs: 120000, cooldownMs: 3000, cacheTtlSec: 86400, maxReplyChars: 1000, chats: {} });

/** Settings of one chat. `provider: 'default'` and empty `ollamaModel` / `claudeModel` / `systemRules` mean "use the global value". */
export const chatRuleDefaults = () => ({ enabled: true, senders: [], requireMention: true, provider: 'default', ollamaModel: '', claudeModel: '', systemRules: '', knowledgeFolders: [], followupEnabled: false, followupPhrases: ['ไม่มีงานค้าง'], followupWindowHours: 24, followupMaxReplies: 10, summaryFolder: '' });

/** A person allowed to talk to the bot in a group: an international phone number (digits) or a WhatsApp LID (`digits@lid`). */
export function normalizeSender(value) {
  assert(typeof value === 'string', 'ผู้ที่ตอบได้ต้องเป็นเบอร์โทรหรือ LID');
  const text = value.trim(), lid = /^(\d{5,25})(?::\d+)?@lid$/.exec(text);
  return lid ? `${lid[1]}@lid` : normalizeExpectedPhone(text.replace(/@s\.whatsapp\.net$/, ''));
}

const flag = name => v => { assert(typeof v === 'boolean', `chatbot.${name} must be true or false.`); return v; };
const intIn = (name, [lo, hi]) => v => { assert(Number.isInteger(v) && v >= lo && v <= hi, `chatbot.${name} must be an integer from ${lo} to ${hi}.`); return v; };
const modelName = (name, { allowEmpty }) => v => {
  assert(typeof v === 'string' && v.length <= CHATBOT_LIMITS.maxModelChars && !/\s[^\s]|[\0-\x1f\x7f]/.test(v.trim()), `${name} must be a model name of at most ${CHATBOT_LIMITS.maxModelChars} characters with no spaces.`);
  const trimmed = v.trim();
  assert(allowEmpty || trimmed, `${name} must not be empty.`);
  return trimmed;
};
const rulesText = name => v => {
  assert(typeof v === 'string' && v.length <= CHATBOT_LIMITS.maxRulesChars && !v.includes('\0'), `${name} must be text of at most ${CHATBOT_LIMITS.maxRulesChars} characters.`);
  return v.replace(/\r\n?/g, '\n');
};
const folderRule = (label, blocked, { allowEmpty }) => v => {
  if (allowEmpty && v === '') return '';
  const folder = normalizeFolder(v);
  assert(!blocked.some(b => isWithin(b, canonicalSync(folder))), `The application's private data folder cannot be used as the ${label}.`);
  return folder;
};

function chatRules({ testMode, blockedFolders }) {
  const blocked = blockedFolders.map(canonicalSync);
  return {
    enabled: flag('chat.enabled'),
    senders: v => {
      assert(Array.isArray(v) && v.length <= CHATBOT_LIMITS.maxSendersPerGroup, `Each chat can allow at most ${CHATBOT_LIMITS.maxSendersPerGroup} people.`);
      return [...new Set(v.map(normalizeSender))];
    },
    requireMention: flag('chat.requireMention'),
    provider: v => {
      assert(v === 'default' || (typeof v === 'string' && PROVIDER_NAMES.includes(v)), `Unknown chatbot provider. Use "default" or one of: ${PROVIDER_NAMES.join(', ')}.`);
      assert(v !== 'fake' || testMode, 'The fake provider is available only in test mode.');
      return v;
    },
    ollamaModel: v => { assert(typeof v === 'string' && v.length <= CHATBOT_LIMITS.maxModelChars && !/\s|[\0-\x1f\x7f]/.test(v), `chat.ollamaModel must be a local model name of at most ${CHATBOT_LIMITS.maxModelChars} characters with no spaces.`); return v.trim(); },
    claudeModel: modelName('chat.claudeModel', { allowEmpty: true }),
    systemRules: rulesText('chat.systemRules'),
    knowledgeFolders: v => {
      assert(Array.isArray(v) && v.length <= CHATBOT_LIMITS.maxFolders, `chat.knowledgeFolders must be a list of at most ${CHATBOT_LIMITS.maxFolders} absolute folder paths.`);
      const check = folderRule('knowledge folder', blocked, { allowEmpty: false });
      return [...new Set(v.map(check))];
    },
    followupEnabled: flag('chat.followupEnabled'),
    followupPhrases: v => {
      assert(Array.isArray(v) && v.length <= CHATBOT_LIMITS.maxPhrases && v.every(p => typeof p === 'string' && p.trim().length >= 1 && p.length <= CHATBOT_LIMITS.maxPhraseChars && !/[\0-\x1f\x7f]/.test(p)), `chat.followupPhrases must be at most ${CHATBOT_LIMITS.maxPhrases} phrases of 1-${CHATBOT_LIMITS.maxPhraseChars} characters.`);
      return [...new Set(v.map(p => p.trim()))];
    },
    followupWindowHours: intIn('chat.followupWindowHours', CHATBOT_LIMITS.followupWindowHours),
    followupMaxReplies: intIn('chat.followupMaxReplies', CHATBOT_LIMITS.followupMaxReplies),
    summaryFolder: folderRule('summary folder', blocked, { allowEmpty: true })
  };
}

/**
 * Validate one chat's settings.
 * - `input` is strict (unknown keys, wrong types, out-of-range numbers throw a 400 error) and is merged over `current`.
 * - `current` (stored) is re-checked leniently field by field: an invalid stored value falls back to its default.
 */
export function normalizeChatRule(input, current, { testMode = isTestMode(), blockedFolders = [] } = {}) {
  const rules = chatRules({ testMode, blockedFolders });
  const result = chatRuleDefaults();
  if (current && typeof current === 'object' && !Array.isArray(current)) {
    for (const key of Object.keys(result)) {
      if (!Object.hasOwn(current, key)) continue;
      let stored = current[key];
      if (key === 'senders' && Array.isArray(stored)) stored = stored.filter(p => { try { normalizeSender(p); return true; } catch { return false; } }).slice(0, CHATBOT_LIMITS.maxSendersPerGroup);
      if (key === 'followupPhrases' && Array.isArray(stored)) stored = stored.filter(p => typeof p === 'string' && p.trim() && p.length <= CHATBOT_LIMITS.maxPhraseChars && !/[\0-\x1f\x7f]/.test(p)).slice(0, CHATBOT_LIMITS.maxPhrases);
      if (key === 'knowledgeFolders' && Array.isArray(stored)) stored = stored.filter(item => { try { rules.knowledgeFolders([item]); return true; } catch { return false; } });
      try { result[key] = rules[key](stored); } catch { /* keep the default */ }
    }
  }
  if (input === undefined) return result;
  assert(input && typeof input === 'object' && !Array.isArray(input), 'chat settings must be an object.');
  for (const key of Object.keys(input)) {
    assert(Object.hasOwn(rules, key), `Unknown chat setting: ${key.slice(0, 40)}.`);
    result[key] = rules[key](input[key]);
  }
  if (result.followupEnabled) assert(result.followupPhrases.length > 0, 'Add at least one phrase (for example "ไม่มีงานค้าง") before enabling the follow-up check.');
  return result;
}

/** Chat settings before they became per chat: one global allow-list plus global sender/follow-up fields. */
function migrateLegacyChats(current, options) {
  const chats = {};
  const groupsAllowed = current.allowGroups === true;
  for (const jid of Array.isArray(current.allowedJids) ? current.allowedJids : []) {
    let normalized;
    try { normalized = targetJid(jid); } catch { continue; }
    if (normalized.endsWith('@g.us') && !groupsAllowed) continue;
    chats[normalized] = normalizeChatRule(undefined, {
      enabled: true, provider: 'default',
      senders: current.groupSenders?.[normalized] ?? [], requireMention: current.groupRequireMention !== false,
      followupEnabled: current.followupEnabled === true, followupPhrases: current.followupPhrases, followupWindowHours: current.followupWindowHours,
      followupMaxReplies: current.followupMaxReplies, summaryFolder: current.summaryFolder ?? ''
    }, options);
  }
  return chats;
}

function fieldRules({ testMode, blockedFolders }) {
  const blocked = blockedFolders.map(canonicalSync);
  return {
    enabled: flag('enabled'),
    systemRules: rulesText('chatbot.systemRules'),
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
    ollamaUrl: v => normalizeOllamaUrl(v),
    ollamaModel: v => { assert(typeof v === 'string' && v.length <= CHATBOT_LIMITS.maxModelChars && !/\s|[\0-\x1f\x7f]/.test(v), `chatbot.ollamaModel must be a local model name of at most ${CHATBOT_LIMITS.maxModelChars} characters with no spaces.`); return v.trim(); },
    claudeModel: v => modelName('chatbot.claudeModel', { allowEmpty: true })(v) || CLAUDE_DEFAULT_MODEL,
    ollamaTimeoutMs: intIn('ollamaTimeoutMs', CHATBOT_LIMITS.ollamaTimeoutMs),
    cooldownMs: intIn('cooldownMs', CHATBOT_LIMITS.cooldownMs),
    cacheTtlSec: intIn('cacheTtlSec', CHATBOT_LIMITS.cacheTtlSec),
    maxReplyChars: intIn('maxReplyChars', CHATBOT_LIMITS.maxReplyChars),
    chats: v => {
      assert(v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length <= CHATBOT_LIMITS.maxJids, `chatbot.chats must map at most ${CHATBOT_LIMITS.maxJids} WhatsApp JIDs to chat settings.`);
      const out = {};
      for (const [jid, rule] of Object.entries(v)) out[targetJid(jid)] = normalizeChatRule(rule, undefined, { testMode, blockedFolders });
      return out;
    }
  };
}

/**
 * Validate a (possibly partial) chatbot settings patch and merge it over the stored values.
 * - `input === undefined` keeps the stored settings (existing clients never send a `chatbot` key).
 * - Stored values are re-checked leniently: an invalid stored value falls back to its safe default instead of throwing.
 *   Settings saved before chats became per-chat (`allowedJids`, `groupSenders`, ...) are converted into `chats` once.
 * - `input` is checked strictly: wrong types, out-of-range numbers, unknown keys and unknown providers throw a 400 error.
 */
export function normalizeChatbotSettings(input, current, { testMode = isTestMode(), blockedFolders = [] } = {}) {
  const rules = fieldRules({ testMode, blockedFolders });
  const result = chatbotDefaults();
  if (current && typeof current === 'object' && !Array.isArray(current)) {
    for (const key of Object.keys(result)) {
      if (!Object.hasOwn(current, key)) continue;
      let stored = current[key];
      if (key === 'knowledgeFolders' && Array.isArray(stored)) stored = stored.filter(item => { try { rules[key]([item]); return true; } catch { return false; } });
      if (key === 'chats') {
        if (!stored || typeof stored !== 'object' || Array.isArray(stored)) continue;
        const kept = {};
        for (const [jid, rule] of Object.entries(stored)) { try { kept[targetJid(jid)] = normalizeChatRule(undefined, rule, { testMode, blockedFolders }); } catch { /* drop an invalid chat */ } }
        result.chats = kept;
        continue;
      }
      try { result[key] = rules[key](stored); } catch { /* keep the safe default */ }
    }
    if (!Object.hasOwn(current, 'chats')) result.chats = migrateLegacyChats(current, { testMode, blockedFolders });
  }
  if (input === undefined) return result;
  assert(input && typeof input === 'object' && !Array.isArray(input), 'chatbot settings must be an object.');
  for (const key of Object.keys(input)) {
    assert(Object.hasOwn(rules, key), `Unknown chatbot setting: ${key.slice(0, 40)}.`);
    result[key] = rules[key](input[key]);
  }
  if (result.provider === 'ollama') assert(result.ollamaModel, 'Select an installed Ollama model before saving.');
  return result;
}

/**
 * What one chat actually uses: its own provider/model/prompt where set, otherwise the global defaults.
 * Knowledge folders are additive: the shared folders from Settings plus the chat's own.
 */
export function effectiveChat(global, rule) {
  const provider = !rule || rule.provider === 'default' ? global.provider : rule.provider;
  return { provider, ollamaModel: rule?.ollamaModel || global.ollamaModel, claudeModel: rule?.claudeModel || global.claudeModel, systemRules: rule?.systemRules?.trim() ? rule.systemRules : global.systemRules, knowledgeFolders: [...new Set([...global.knowledgeFolders, ...(rule?.knowledgeFolders ?? [])])] };
}
