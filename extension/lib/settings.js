// Two kinds of stored data, both in chrome.storage.local on this device only:
//  - settings: not sensitive (server URL, detectors, ...), stored as plain JSON;
//  - secrets: profile, "About me" text and resume, stored ENCRYPTED in the vault (see vault.js).
export const DEFAULTS = {
  serverUrl: 'http://127.0.0.1:8000',
  masking: true,
  detectors: { dom: true, regex: true, known: true, vision: true },
  maxSteps: 40, // multi-page application forms need 30+ steps
  screenshotMode: 'on-change', // 'on-change' | 'every'
};

// The first vault starts with this MADE-UP test data, matching test-site/fake_data.json. Never put real data here.
export const DEFAULT_SECRETS = {
  profile: {
    fullName: 'Riya Sharma',
    email: 'riya.sharma.demo@example.com',
    phone: '+91 90000 12345',
    password: 'Demo#Pass2026',
  },
  // Free-text background used to answer open questions ("Why this job?"). Unlike the profile it IS sent to
  // the server, after the same masking as the task.
  background: 'ML engineer with 3 years of experience in Python, PyTorch and scikit-learn. Built a privacy-preserving browser assistant (Chrome extension + vision-language model) and a text classifier that flags scam messages. Enjoys turning ML research into reliable products and cares about user privacy.',
  documents: [], // [{ name: 'Resume', file: { name, type, size, base64 } }]
  // Extra facts. private: true -> the AI sees only {INFO_n}; false -> the value is shared to help it reason.
  custom: [{ name: 'College', value: 'Example Institute of Technology (fictional)', private: false }],
};

// Which placeholder kind each profile field becomes.
export const PROFILE_KINDS = { fullName: 'NAME', email: 'EMAIL', phone: 'PHONE', password: 'PASSWORD' };

const SECRET_KEYS = ['profile', 'background'];

function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? merge(base[k] || {}, v) : v;
  }
  return out;
}

/** A usable server address without a trailing slash, or null. */
export function cleanServerUrl(text) {
  try {
    const u = new URL(String(text).trim());
    return /^https?:$/.test(u.protocol) ? u.href.replace(/[?#].*$/, '').replace(/\/+$/, '') : null;
  } catch {
    return null;
  }
}

/** Adds an item, replacing one with the same name (capitals and spaces ignored). */
export function upsertByName(items, item) {
  const key = (n) => n.trim().replace(/\s+/g, ' ').toLowerCase();
  const i = items.findIndex((x) => key(x.name) === key(item.name));
  return i < 0 ? [...items, item] : items.map((x, j) => (j === i ? item : x));
}

/** Names of the profile parts that still hold the made-up demo data. */
export function demoDataIn(secrets) {
  const names = { fullName: 'name', email: 'email', phone: 'phone', password: 'password' };
  const found = Object.keys(names).filter((k) => secrets.profile?.[k] === DEFAULT_SECRETS.profile[k]).map((k) => names[k]);
  if ((secrets.background || '').trim() === DEFAULT_SECRETS.background) found.push('About me');
  for (const d of DEFAULT_SECRETS.custom) if (secrets.custom?.some((c) => c.value === d.value)) found.push(d.name);
  return found;
}

export function isLocalSite(url) {
  return /^(localhost|127(\.\d+){3}|\[::1\])$/.test(new URL(url).hostname);
}

function withoutSecrets(obj) {
  const out = { ...obj };
  for (const k of SECRET_KEYS) delete out[k];
  return out;
}

export async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  const out = merge(DEFAULTS, withoutSecrets(settings || {}));
  // Once: the old default of 25 steps is too few for long forms. A 25 chosen after that is kept.
  if (settings && !(settings.v >= 2) && out.maxSteps === 25) out.maxSteps = DEFAULTS.maxSteps;
  if (!out.serverUrl) out.serverUrl = DEFAULTS.serverUrl;
  return out;
}

export async function saveSettings(settings) {
  await chrome.storage.local.set({ settings: { ...withoutSecrets(settings), v: 2 } });
}

/** Unencrypted secrets left by versions before the vault, or null. Used once, to move them into the vault. */
export async function loadLegacySecrets() {
  const { settings, resume } = await chrome.storage.local.get(['settings', 'resume']);
  if (!settings?.profile && !settings?.background && !resume) return null;
  return {
    profile: merge(DEFAULT_SECRETS.profile, settings?.profile || {}),
    background: settings?.background ?? DEFAULT_SECRETS.background,
    documents: resume ? [{ name: 'Resume', file: resume }] : [],
    custom: DEFAULT_SECRETS.custom,
  };
}

/** Deletes the unencrypted copies once they are safely inside the vault. */
export async function clearLegacySecrets() {
  const { settings } = await chrome.storage.local.get('settings');
  if (settings) await chrome.storage.local.set({ settings: withoutSecrets(settings) });
  await chrome.storage.local.remove('resume');
}
