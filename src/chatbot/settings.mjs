import { assert, targetJid } from '../security.mjs';
import { normalizeExpectedPhone } from '../phone.mjs';
import { normalizeFolder } from '../file-source.mjs';
import { PROVIDER_NAMES, isTestMode, normalizeOllamaUrl, OLLAMA_DEFAULT_URL, CLAUDE_DEFAULT_MODEL } from './providers.mjs';
import { canonicalSync, isWithin } from './paths.mjs';

/** Bounds enforced on every chatbot setting. */
export const CHATBOT_LIMITS = Object.freeze({ maxJids: 200, maxFolders: 20, maxRulesChars: 8000, maxModelChars: 200, maxSendersPerGroup: 50, maxPhrases: 10, maxPhraseChars: 60, followupWindowHours: [1, 72], followupMaxReplies: [0, 20], cooldownMs: [0, 3600000], cacheTtlSec: [0, 2592000], maxReplyChars: [50, 4000], ollamaTimeoutMs: [5000, 300000] });

/** Defaults stored under `settings.chatbot`. The chatbot is off and answers nobody until explicitly configured. */
export const chatbotDefaults = () => ({ enabled: false, allowedJids: [], allowGroups: false, systemRules: '', knowledgeFolders: [], provider: 'none', ollamaUrl: OLLAMA_DEFAULT_URL, ollamaModel: '', claudeModel: CLAUDE_DEFAULT_MODEL, groupSenders: {}, groupRequireMention: true, followupEnabled: false, followupPhrases: ['ไม่มีงานค้าง'], followupWindowHours: 24, followupMaxReplies: 10, summaryFolder: '', ollamaTimeoutMs: 120000, cooldownMs: 3000, cacheTtlSec: 86400, maxReplyChars: 1000 });

/** A person allowed to talk to the bot in a group: an international phone number (digits) or a WhatsApp LID (`digits@lid`). */
export function normalizeSender(value) {
  assert(typeof value === 'string', 'ผู้ที่ตอบได้ต้องเป็นเบอร์โทรหรือ LID');
  const text = value.trim(), lid = /^(\d{5,25})(?::\d+)?@lid$/.exec(text);
  return lid ? `${lid[1]}@lid` : normalizeExpectedPhone(text.replace(/@s\.whatsapp\.net$/, ''));
}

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
    ollamaUrl: v => normalizeOllamaUrl(v),
    ollamaModel: v => { assert(typeof v === 'string' && v.length <= CHATBOT_LIMITS.maxModelChars && !/\s|[\0-\x1f\x7f]/.test(v), `chatbot.ollamaModel must be a local model name of at most ${CHATBOT_LIMITS.maxModelChars} characters with no spaces.`); return v.trim(); },
    groupSenders: v => {
      assert(v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length <= CHATBOT_LIMITS.maxJids, 'chatbot.groupSenders must map group JIDs to lists of phone numbers.');
      const out = {};
      for (const [group, list] of Object.entries(v)) {
        assert(targetJid(group).endsWith('@g.us'), 'chatbot.groupSenders keys must be WhatsApp group JIDs.');
        assert(Array.isArray(list) && list.length <= CHATBOT_LIMITS.maxSendersPerGroup, `Each group can allow at most ${CHATBOT_LIMITS.maxSendersPerGroup} people.`);
        const people = [...new Set(list.map(normalizeSender))];
        if (people.length) out[group] = people;
      }
      return out;
    },
    groupRequireMention: flag('groupRequireMention'),
    followupEnabled: flag('followupEnabled'),
    followupPhrases: v => {
      assert(Array.isArray(v) && v.length <= CHATBOT_LIMITS.maxPhrases && v.every(p => typeof p === 'string' && p.trim().length >= 1 && p.length <= CHATBOT_LIMITS.maxPhraseChars && !/[\0-\x1f\x7f]/.test(p)), `chatbot.followupPhrases must be at most ${CHATBOT_LIMITS.maxPhrases} phrases of 1-${CHATBOT_LIMITS.maxPhraseChars} characters.`);
      return [...new Set(v.map(p => p.trim()))];
    },
    followupWindowHours: intIn('followupWindowHours', CHATBOT_LIMITS.followupWindowHours),
    followupMaxReplies: intIn('followupMaxReplies', CHATBOT_LIMITS.followupMaxReplies),
    summaryFolder: v => {
      if (v === '') return '';
      const folder = normalizeFolder(v);
      assert(!blocked.some(b => isWithin(b, canonicalSync(folder))), "The application's private data folder cannot be used as the summary folder.");
      return folder;
    },
    claudeModel: v => { assert(typeof v === 'string' && v.length <= CHATBOT_LIMITS.maxModelChars && !/\s[^\s]|[\0-\x1f\x7f]/.test(v.trim()), `chatbot.claudeModel must be a model name of at most ${CHATBOT_LIMITS.maxModelChars} characters with no spaces.`); return v.trim() || CLAUDE_DEFAULT_MODEL; },
    ollamaTimeoutMs: intIn('ollamaTimeoutMs', CHATBOT_LIMITS.ollamaTimeoutMs),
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
      if (key === 'groupSenders' && stored && typeof stored === 'object' && !Array.isArray(stored)) {
        const kept = {};
        for (const [group, list] of Object.entries(stored)) { try { Object.assign(kept, rules.groupSenders({ [group]: Array.isArray(list) ? list.filter(p => { try { normalizeSender(p); return true; } catch { return false; } }) : [] })); } catch { /* drop an invalid group entry */ } }
        stored = kept;
      }
      if (key === 'followupPhrases' && Array.isArray(stored)) stored = stored.filter(p => typeof p === 'string' && p.trim() && p.length <= CHATBOT_LIMITS.maxPhraseChars && !/[\0-\x1f\x7f]/.test(p)).slice(0, CHATBOT_LIMITS.maxPhrases);
      try { result[key] = rules[key](stored); } catch { /* keep the safe default */ }
    }
  }
  if (input === undefined) return result;
  assert(input && typeof input === 'object' && !Array.isArray(input), 'chatbot settings must be an object.');
  for (const key of Object.keys(input)) {
    assert(Object.hasOwn(rules, key), `Unknown chatbot setting: ${key.slice(0, 40)}.`);
    result[key] = rules[key](input[key]);
  }
  if (result.provider === 'ollama') assert(result.ollamaModel, 'Select an installed Ollama model before saving.');
  if (input.followupEnabled === true) assert(result.followupPhrases.length > 0, 'Add at least one phrase (for example "ไม่มีงานค้าง") before enabling the follow-up check.');
  return result;
}
