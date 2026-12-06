import { loadSettings, saveSettings, DEFAULT_SECRETS, loadLegacySecrets, clearLegacySecrets, cleanServerUrl, upsertByName, demoDataIn, isLocalSite } from './lib/settings.js';
import { normalizeSecrets } from './lib/userdata.js';
import {
  createVault, openVault, openVaultWithRawKey, seal, fromBase64, WrongPassphraseError, MIN_PASSPHRASE,
  wrapKeyWithPin, unwrapKeyWithPin, isValidPin, PIN_MAX_TRIES,
} from './lib/vault.js';
import { runTask } from './lib/agent.js';
import { health } from './lib/server.js';
import { faceDetectorAvailable } from './lib/vision.js';

const $ = (id) => document.getElementById(id);
const DETECTORS = ['dom', 'regex', 'known', 'vision'];
const PROFILE_FIELDS = ['fullName', 'email', 'phone', 'password'];

/** Which tab is showing: 'run' | 'profile' | 'settings'. */
function showView(view) {
  document.body.dataset.view = view;
  for (const b of document.querySelectorAll('[data-tab]')) b.toggleAttribute('aria-current', b.dataset.tab === view);
  for (const b of document.querySelectorAll('[data-tab][aria-current]')) b.setAttribute('aria-current', 'true');
  scrollTo(0, 0);
}
const setState = (state) => { document.body.dataset.state = state; }; // idle | running | paused | done | error

// The three counters of the current run.
const stats = { steps: 0, hidden: 0, shots: 0 };
function showStats(change) {
  Object.assign(stats, change);
  for (const [k, v] of Object.entries(stats)) $(`stat-${k}`).textContent = v;
}

let runStarted = 0;
setInterval(() => {
  if (!runController) return;
  const s = Math.floor((Date.now() - runStarted) / 1000);
  $('stat-time').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}, 500);

/** The site Start would work on. */
async function showSite() {
  if (runController || starting) return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let host = '';
  try { const u = new URL(tab.url); if (/^https?:$/.test(u.protocol)) host = u.host; } catch { /* no page */ }
  $('site').textContent = host || 'Open a web page with a form to begin';
  $('site').classList.toggle('none', !host);
}

// What each placeholder stands for, shown as a chip in the activity list.
const TOKEN_NAMES = { NAME: 'your name', FIRSTNAME: 'your first name', LASTNAME: 'your last name', EMAIL: 'your email', PHONE: 'your phone', PHONELOCAL: 'your phone', PASSWORD: 'your password', INFO: 'your saved info', FILE: 'your file' };
/** Text with {PLACEHOLDERS} as chips. Built from text nodes, never HTML: labels come from the page. */
function withChips(text) {
  const box = document.createElement('span');
  box.className = 'txt';
  for (const part of String(text).split(/(\{[A-Z]+_\d+\})/)) {
    const name = TOKEN_NAMES[/^\{([A-Z]+)_\d+\}$/.exec(part)?.[1]];
    if (!name) { box.append(part); continue; }
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.textContent = name;
    chip.title = `The AI saw only ${part}`;
    box.append(chip);
  }
  return box;
}

let settings;
let runController = null;
let starting = false; // Start was pressed and the checks before the run are still going
let pauseReason = 'Paused by you.';
let paused = false;
let resumeRun = null; // resolves the wait of a paused run
let statusBeforePause = '';

function setPaused(on) {
  if (on === paused) return;
  paused = on;
  setState(on ? 'paused' : 'running');
  $('pause').textContent = on ? 'Resume' : 'Pause';
  if (on) {
    statusBeforePause = $('run-status').textContent;
    $('run-status').textContent = 'Paused. You can edit the page; press Resume to continue.';
  } else {
    $('run-status').textContent = statusBeforePause;
    resumeRun?.();
    resumeRun = null;
  }
}

/** Called by the run before each step and before it touches the page. Returns true if it had to wait. */
async function waitIfPaused() {
  if (!paused) return false;
  addLog({ status: 'paused', text: pauseReason });
  pauseReason = 'Paused by you.';
  while (paused) await new Promise((resolve) => { resumeRun = resolve; });
  if (!runController?.signal.aborted) addLog({ status: 'ok', text: 'Resumed.' });
  return true;
}

/** The server or the model stopped answering: pause instead of losing the run. */
function connectionLost(message) {
  pauseReason = `Connection lost (${message}). Start the server again (start-cloud.bat or start.bat), then press Resume.`;
  setPaused(true);
  $('run-status').textContent = 'Connection lost, so the run is paused. Start the server again, then press Resume.';
}
let approvalResolve = null;
let lastRunLog = null;
let previewUrl = null;
// Unlocked vault: { key (non-extractable CryptoKey), raw (key bytes, to wrap with a PIN), salt, iterations,
// data: { profile, background, documents, custom } }. Memory only. Closing the side panel or pressing Lock forgets it.
let vault = null;
let usePassphrase = false; // the user chose "Use passphrase instead" on the PIN screen
// The PIN-wrapped key lives in chrome.storage.session: in memory only, cleared when Chrome closes.
const getPinWrap = async () => (await chrome.storage.session.get('pinWrap')).pinWrap || null;

function fillForm() {
  $('server-url').value = settings.serverUrl;
  $('masking').checked = settings.masking;
  for (const d of DETECTORS) $(`det-${d}`).checked = !!settings.detectors[d];
  $('max-steps').value = settings.maxSteps;
  $('shot-mode').value = settings.screenshotMode;
}

function showCounts() {
  const n = PROFILE_FIELDS.filter((f) => $(`p-${f}`).value.trim()).length;
  $('count-basics').textContent = `${n} of ${PROFILE_FIELDS.length}`;
  $('count-documents').textContent = vault?.data.documents.length || '';
  $('count-custom').textContent = vault?.data.custom.length || '';
  $('count-about').textContent = `${$('background').value.length} / 1500`;
}

function fillProfile() {
  $('save-profile').classList.remove('unsaved');
  for (const f of PROFILE_FIELDS) $(`p-${f}`).value = vault?.data.profile[f] || '';
  $('background').value = vault?.data.background || '';
  renderItems('doc-list', vault?.data.documents || [], (d) => `${d.name} — ${d.file.name} (${Math.ceil(d.file.size / 1024)} KB)`,
    'No documents yet. If a form asks for a file you have not added, the assistant asks you to attach it.', 'documents');
  renderItems('info-list', vault?.data.custom || [], (c) => `${c.name}: ${c.private === false ? c.value : '•••••• (private)'}`,
    'Nothing added yet.', 'custom');
  showCounts();
}

/** One row per item with a Remove button. Text is set with textContent, never as HTML. */
function renderItems(listId, items, describe, emptyText, key) {
  const list = $(listId);
  list.replaceChildren();
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = emptyText;
    list.append(li);
    return;
  }
  items.forEach((item, i) => {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = describe(item);
    const btn = document.createElement('button');
    btn.textContent = 'Remove';
    btn.addEventListener('click', async () => {
      vault.data[key] = vault.data[key].filter((_, j) => j !== i);
      await saveSecrets('Removed.');
    });
    li.append(span, btn);
    list.append(li);
  });
}

function readForm() {
  return {
    serverUrl: cleanServerUrl($('server-url').value) || settings.serverUrl,
    masking: $('masking').checked,
    detectors: Object.fromEntries(DETECTORS.map((d) => [d, $(`det-${d}`).checked])),
    maxSteps: Math.max(1, Math.min(100, Number($('max-steps').value) || 40)),
    screenshotMode: $('shot-mode').value === 'every' ? 'every' : 'on-change',
  };
}

async function persist() {
  const urlOk = !!cleanServerUrl($('server-url').value);
  settings = readForm();
  $('server-url').value = settings.serverUrl; // an address that makes no sense goes back to the last good one
  $('max-steps').value = settings.maxSteps;
  await saveSettings(settings);
  await checkServer();
  return urlOk;
}

async function checkServer() {
  const el = $('server-status');
  const h = await health(settings.serverUrl);
  if (!h.online) {
    el.textContent = 'server offline';
    el.className = 'status offline';
    return;
  }
  const state = !h.ollama_reachable ? ' (unreachable)' : h.ollama_busy ? ' · working…' : '';
  el.textContent = h.planner === 'ollama' ? `ollama · ${h.model}${state}` : `${h.planner} planner`;
  el.title = el.textContent;
  el.className = `status ${h.planner === 'ollama' && !h.ollama_reachable ? 'offline' : 'online'}`;
}

function addLog({ step, status, text, reason, timing }) {
  const li = document.createElement('li');
  li.className = status;
  li.dataset.step = step || '•';
  if (step) showStats({ steps: Math.max(stats.steps, step) });
  const txt = withChips(text);
  li.append(txt);
  if (text.length > 130) {
    txt.classList.add('long');
    txt.tabIndex = 0;
    txt.setAttribute('role', 'button');
    txt.title = 'Show all';
    const toggle = () => txt.classList.toggle('open');
    txt.addEventListener('click', toggle);
    txt.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
  }
  const meta = [];
  if (reason) meta.push(reason);
  if (timing) {
    const parts = Object.entries(timing);
    li.title = parts.map(([k, v]) => `${k.replace(/Ms$/, '')} ${v} ms`).join(' · '); // full detail on hover
    const total = parts.reduce((n, [, v]) => n + v, 0);
    if (total >= 100) meta.push(`${(total / 1000).toFixed(1)} s`);
  }
  if (meta.length) {
    const span = document.createElement('span');
    span.className = 'meta';
    span.textContent = meta.join(' · ');
    li.append(span);
  }
  $('log').append(li);
  li.scrollIntoView({ block: 'nearest' });
}

function showPreview(blob, meta) {
  if (!blob) { $('preview-meta').textContent = meta; return; } // text-only step: keep the last image
  showStats({ shots: stats.shots + 1, hidden: Number(/(\d+) region/.exec(meta)?.[1] || 0) });
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = URL.createObjectURL(blob);
  $('preview').src = previewUrl;
  $('preview').hidden = false;
  $('preview-meta').textContent = meta;
}

// ---------------------------------------------------------------- the assistant asks the user a question
let askResolve = null;

function askUser({ question, field, options = [], required = false, note = '', lastChance = false, canSave = true }) {
  $('ask-question').textContent = question;
  $('ask-note').textContent = note;
  $('ask-note').hidden = !note;
  // A question with fixed options is answered from a list, so the answer always fits.
  $('ask-option').hidden = !options.length;
  $('ask-answer').hidden = !!options.length;
  $('ask-option').replaceChildren(new Option('Choose…', ''), ...options.map((o) => new Option(o, o)));
  $('ask-skip').textContent = lastChance ? 'Stop the run' : 'Skip this field';
  $('ask-field').textContent = field ? `For the field "${field}" on the page${required ? ' (required)' : ''}.` : '';
  $('ask-remember').parentElement.hidden = !canSave;
  $('ask-nosave').hidden = canSave;
  $('ask-answer').value = '';
  $('zoom').close(); // the enlarged screenshot would cover the question
  $('ask').hidden = false;
  setTimeout(() => $(options.length ? 'ask-option' : 'ask-answer').focus(), 0);
  return new Promise((resolve) => { askResolve = resolve; });
}

function settleAsk(reply) {
  $('ask').hidden = true;
  $('ask-answer').value = '';
  if (askResolve) askResolve(reply);
  askResolve = null;
}

function askApproval(text) {
  $('approval-text').textContent = text;
  $('zoom').close();
  $('approval').hidden = false;
  return new Promise((resolve) => { approvalResolve = resolve; });
}

function settleApproval(answer) {
  $('approval').hidden = true;
  $('approval-text').textContent = ''; // it may show the user's own values
  if (approvalResolve) approvalResolve(answer);
  approvalResolve = null;
}

const PRIVACY_SWITCHES = ['masking', ...DETECTORS.map((d) => `det-${d}`)];
const lockSwitches = (on) => { for (const id of PRIVACY_SWITCHES) $(id).disabled = on; };

/** A protection cannot be switched off by a stray click. The switch stays on until the user approves. */
async function protectionChanged(id) {
  const box = $(id);
  if (!box.checked) {
    box.checked = true;
    settleApproval(false); // a second switch replaces the first question
    const ok = await askApproval(id !== 'masking'
      ? `Turn off "${box.closest('label').querySelector('b').textContent}"? Private data that only this detector finds will then be sent to the AI server.`
      : 'Turn masking off? Your name, email, password and anything else on the page will then be sent to the AI server unprotected. Only do this with made-up data.');
    if (!ok || runController || starting) return;
    box.checked = false;
  }
  await persist();
}

/** Only one start at a time: a double click must not launch two runs. */
async function start() {
  if (starting || runController) return;
  starting = true;
  settleApproval(false); // an unanswered "turn masking off?" counts as no
  $('start').disabled = true;
  lockSwitches(true);
  try {
    await startRun();
  } finally {
    starting = false;
    $('start').disabled = !vault;
    lockSwitches(false);
  }
}

async function startRun() {
  await persist();
  if (!vault) { $('run-status').textContent = 'Unlock your profile first (top of the panel).'; return; }
  // An empty box means the usual job: complete the form on this page.
  const task = $('task').value.trim() || 'Fill in and submit the form on this page.';
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !/^https?:/.test(tab.url || '')) {
    $('run-status').textContent = 'Open a normal web page (http/https) in this window first.';
    return;
  }
  const h = await health(settings.serverUrl);
  if (!h.online) {
    $('run-status').textContent = `The server at ${settings.serverUrl} is not running. Double-click start-cloud.bat (Kaggle) or start.bat (this laptop) in the project folder, then try again.`;
    return;
  }
  if (h.planner === 'ollama' && !h.ollama_reachable) {
    $('run-status').textContent = 'The server cannot reach the AI model. With Kaggle: check that the notebook is still running, then run start-cloud.bat with its current address. On this laptop: start the Ollama app.';
    return;
  }

  const demo = isLocalSite(tab.url) ? [] : demoDataIn(vault?.data || {});
  if (demo.length && !(await askApproval(`Your profile still has made-up demo data (${demo.join(', ')}), and ${new URL(tab.url).host} is a real website. Use it there anyway? Decline to update your Profile first.`))) {
    $('run-status').textContent = 'Not started. Replace the demo data in the Profile tab first.';
    return;
  }
  if (!vault) { $('run-status').textContent = 'Unlock your profile first (top of the panel).'; return; } // locked meanwhile

  $('log').replaceChildren();
  showStats({ steps: 0, hidden: 0, shots: 0 });
  runStarted = Date.now();
  $('stat-time').textContent = '0:00';
  $('task-line').textContent = task;
  $('site').textContent = new URL(tab.url).host;
  $('site').classList.remove('none');
  showView('run');
  setState('running');
  $('start').disabled = true;
  $('stop').disabled = false;
  $('pause').disabled = false;
  $('export').disabled = true;
  runController = new AbortController();
  $('run-status').textContent = settings.masking ? 'Running (masked)…' : 'Running RAW baseline — the server sees everything.';

  lastRunLog = null; // "Export log" must never give an older run's log
  let endState = 'error';
  try {
    lastRunLog = await runTask({
      task,
      settings,
      secrets: vault.data,
      tabId: tab.id,
      windowId: tab.windowId,
      ui: { log: addLog, preview: showPreview, askApproval, askUser, waitIfPaused, connectionLost, saveSecrets: () => saveSecrets('Your answer was saved to your profile (encrypted).') },
      signal: runController.signal,
    });
    endState = lastRunLog.outcome === 'done' ? 'done' : 'idle';
    $('run-status').textContent = lastRunLog.outcome === 'done' ? 'Finished.' : `Ended: ${lastRunLog.outcome}`;
  } catch (err) {
    addLog({ status: 'error', text: `Error: ${err.message}` });
    $('run-status').textContent = 'Stopped because of an error.';
  } finally {
    settleApproval(false);
    settleAsk(null);
    const status = $('run-status').textContent;
    setPaused(false);
    $('run-status').textContent = status;
    setState(endState);
    runController = null;
    $('pause').disabled = true;
    $('stop').disabled = true;
    $('export').disabled = !lastRunLog;
  }
}

function exportLog() {
  if (!lastRunLog) return;
  const blob = new Blob([JSON.stringify(lastRunLog, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `run-${lastRunLog.mode}-${lastRunLog.sessionId.slice(0, 8)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------------------------------------------------------------- encrypted vault
const MAX_FILE_BYTES = 5 * 1024 * 1024;

function showPassword(on) {
  $('p-password').type = on ? 'text' : 'password';
  $('show-password').textContent = on ? 'Hide' : 'Show';
  $('show-password').setAttribute('aria-pressed', String(on));
}

/** Locked: nothing private may stay in the panel, not even in hidden boxes. */
function clearProfileUI() {
  showPassword(false);
  for (const id of [...PROFILE_FIELDS.map((f) => `p-${f}`), 'background', 'doc-name', 'doc-file', 'info-name', 'info-value', 'pin-new']) $(id).value = '';
  for (const id of ['doc-list', 'info-list']) $(id).replaceChildren();
  $('profile-msg').textContent = '';
}

async function refreshVaultUI() {
  const { vault: record } = await chrome.storage.local.get('vault');
  const pinWrap = record ? await getPinWrap() : null;
  const unlocked = !!vault;
  const showPin = !unlocked && !!pinWrap && !usePassphrase;
  $('vault-box').hidden = unlocked;
  $('profile-box').hidden = !unlocked;
  $('start').disabled = !unlocked || !!runController || starting;
  $('vault-create').hidden = unlocked || !!record;
  $('vault-unlock').hidden = unlocked || !record || showPin;
  $('vault-pin').hidden = !showPin;
  if (unlocked) {
    fillProfile();
    $('pin-status').textContent = pinWrap ? 'PIN active until Chrome closes.' : 'No PIN set.';
    $('pin-forget').hidden = !pinWrap;
    return;
  }
  clearProfileUI();
  if (showPin) {
    $('vault-title').textContent = 'Profile locked';
    $('vault-help').textContent = `Enter your quick-unlock PIN (${pinWrap.triesLeft} ${pinWrap.triesLeft === 1 ? 'try' : 'tries'} left).`;
    setTimeout(() => $('vault-pin-input').focus(), 0);
    return;
  }
  if (record) {
    $('vault-title').textContent = 'Profile locked';
    $('vault-help').textContent = 'Your profile, About me, documents and other information are encrypted on this device. Enter your passphrase to use them.';
    setTimeout(() => $('vault-pass').focus(), 0);
  } else {
    const legacy = await loadLegacySecrets();
    $('vault-title').textContent = 'Protect your profile';
    $('vault-help').textContent = legacy
      ? 'Your saved profile is stored unencrypted. Choose a passphrase to encrypt it; the unencrypted copy is then deleted.'
      : 'Choose a passphrase. Your profile, About me, documents and other information will be stored encrypted (AES-256-GCM). It starts with made-up demo data.';
  }
}

async function createFlow(e) {
  e.preventDefault();
  const pass = $('vault-new').value;
  if (pass.length < MIN_PASSPHRASE) { $('vault-msg').textContent = `Use at least ${MIN_PASSPHRASE} characters.`; return; }
  if (pass !== $('vault-confirm').value) { $('vault-msg').textContent = 'The two passphrases do not match.'; return; }
  $('vault-msg').textContent = 'Encrypting…';
  const data = (await loadLegacySecrets()) || structuredClone(DEFAULT_SECRETS);
  const { record, key, raw } = await createVault(pass, data);
  await chrome.storage.local.set({ vault: record });
  await clearLegacySecrets(); // only after the encrypted copy is saved
  vault = { key, raw, salt: fromBase64(record.salt), iterations: record.iterations, data: normalizeSecrets(data) };
  $('vault-new').value = ''; $('vault-confirm').value = '';
  $('vault-msg').textContent = '';
  await refreshVaultUI();
}

async function unlockFlow(e) {
  e.preventDefault();
  const { vault: record } = await chrome.storage.local.get('vault');
  $('vault-msg').textContent = 'Unlocking…';
  try {
    const { data, key, raw, salt, iterations } = await openVault(record, $('vault-pass').value);
    vault = { key, raw, salt, iterations, data: normalizeSecrets(data) };
    usePassphrase = false;
    $('vault-msg').textContent = '';
  } catch (err) {
    $('vault-msg').textContent = err instanceof WrongPassphraseError ? 'Wrong passphrase. Try again.' : err.message;
  }
  $('vault-pass').value = '';
  await refreshVaultUI();
}

async function pinUnlockFlow(e) {
  e.preventDefault();
  const pin = $('vault-pin-input').value;
  $('vault-pin-input').value = '';
  const pinWrap = await getPinWrap();
  if (!pinWrap) { await refreshVaultUI(); return; }
  // Count the try BEFORE checking, so rapid repeated attempts cannot get past the limit.
  const triesLeft = pinWrap.triesLeft - 1;
  if (triesLeft <= 0) await chrome.storage.session.remove('pinWrap');
  else await chrome.storage.session.set({ pinWrap: { ...pinWrap, triesLeft } });
  $('vault-msg').textContent = 'Unlocking…';
  try {
    const raw = await unwrapKeyWithPin(pin, pinWrap);
    const { vault: record } = await chrome.storage.local.get('vault');
    const { data, key, salt, iterations } = await openVaultWithRawKey(record, raw);
    vault = { key, raw, salt, iterations, data: normalizeSecrets(data) };
    await chrome.storage.session.set({ pinWrap: { ...pinWrap, triesLeft: PIN_MAX_TRIES } }); // reset the count
    $('vault-msg').textContent = '';
  } catch (err) {
    if (!(err instanceof WrongPassphraseError)) $('vault-msg').textContent = err.message;
    else $('vault-msg').textContent = triesLeft <= 0
      ? 'Too many wrong PINs. The PIN was removed; unlock with your passphrase.'
      : `Wrong PIN. ${triesLeft} ${triesLeft === 1 ? 'try' : 'tries'} left.`;
  }
  await refreshVaultUI();
}

async function setPin() {
  const pin = $('pin-new').value;
  $('pin-new').value = '';
  if (!vault?.raw) return;
  if (!isValidPin(pin)) { $('pin-status').textContent = 'The PIN must be 4 to 6 digits.'; return; }
  await chrome.storage.session.set({ pinWrap: await wrapKeyWithPin(pin, vault.raw) });
  await refreshVaultUI();
}

async function forgetPin() {
  await chrome.storage.session.remove('pinWrap');
  await refreshVaultUI();
}

async function lock() {
  if (runController) { runController.abort(); setPaused(false); settleApproval(false); settleAsk(null); }
  vault?.raw?.fill(0); // overwrite the key bytes before letting go of them
  if (starting) settleApproval(false);
  vault = null;
  usePassphrase = false;
  $('vault-msg').textContent = '';
  await refreshVaultUI();
}

async function resetVault() {
  if (!confirm('Delete the encrypted profile, About me, documents and other information? This cannot be undone. You will then choose a new passphrase.')) return;
  await chrome.storage.local.remove('vault');
  await chrome.storage.session.remove('pinWrap');
  vault = null;
  $('vault-msg').textContent = 'Deleted. Choose a new passphrase.';
  await refreshVaultUI();
}

/** Re-encrypts the vault with a fresh IV after any change. */
async function saveSecrets(message = 'Saved (encrypted).') {
  if (!vault) return;
  vault.data.profile = Object.fromEntries(PROFILE_FIELDS.map((f) => [f, $(`p-${f}`).value]));
  vault.data.background = $('background').value.trim().slice(0, 1500);
  await chrome.storage.local.set({ vault: await seal(vault.key, vault.salt, vault.iterations, vault.data) });
  $('profile-msg').textContent = message;
  fillProfile();
}

const readFileBase64 = async (file) => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

async function addDocument() {
  const file = $('doc-file').files[0];
  if (!vault) return;
  if (!file) { $('profile-msg').textContent = 'Choose a file first.'; return; }
  if (file.size > MAX_FILE_BYTES) { $('profile-msg').textContent = 'That file is over 5 MB; choose a smaller one.'; return; }
  const name = ($('doc-name').value.trim() || file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ')).slice(0, 80);
  const doc = { name, file: { name: file.name, type: file.type, size: file.size, base64: await readFileBase64(file) } };
  if (!vault) return; // locked while the file was being read
  const before = vault.data.documents.length;
  vault.data.documents = upsertByName(vault.data.documents, doc);
  $('doc-name').value = ''; $('doc-file').value = '';
  await saveSecrets(`Document "${name}" ${vault.data.documents.length === before ? 'replaced' : 'saved'} (encrypted).`);
}

async function addInfo() {
  if (!vault) return;
  const name = $('info-name').value.trim().slice(0, 80);
  const value = $('info-value').value.trim().slice(0, 1000);
  if (!name || !value) { $('profile-msg').textContent = 'Give both a name and a value.'; return; }
  const before = vault.data.custom.length;
  vault.data.custom = upsertByName(vault.data.custom, { name, value, private: $('info-private').checked });
  $('info-name').value = ''; $('info-value').value = ''; $('info-private').checked = true;
  await saveSecrets(`"${name}" ${vault.data.custom.length === before ? 'replaced' : 'saved'} (encrypted).`);
}

async function init() {
  settings = await loadSettings();
  fillForm();
  $('vault-create').addEventListener('submit', createFlow);
  $('vault-unlock').addEventListener('submit', unlockFlow);
  $('vault-reset').addEventListener('click', resetVault);
  $('vault-lock').addEventListener('click', lock);
  $('vault-pin').addEventListener('submit', pinUnlockFlow);
  $('vault-use-pass').addEventListener('click', async () => { usePassphrase = true; $('vault-msg').textContent = ''; await refreshVaultUI(); });
  $('pin-set').addEventListener('click', setPin);
  $('pin-forget').addEventListener('click', forgetPin);
  await refreshVaultUI();
  $('vision-note').textContent = faceDetectorAvailable()
    ? 'Face detector: Chrome FaceDetector available.'
    : 'Face detector: Chrome FaceDetector not available here (try chrome://flags → Experimental Web Platform features). Profile-photo images are still covered by the DOM rule.';
  for (const b of document.querySelectorAll('[data-tab]')) b.addEventListener('click', () => showView(b.dataset.tab));
  for (const b of document.querySelectorAll('[data-task]')) b.addEventListener('click', () => { $('task').value = b.dataset.task; });
  $('show-password').addEventListener('click', () => showPassword($('p-password').type === 'password'));
  for (const id of [...PROFILE_FIELDS.map((f) => `p-${f}`), 'background']) {
    $(id).addEventListener('input', () => { showCounts(); $('save-profile').classList.add('unsaved'); $('profile-msg').textContent = 'You have unsaved changes.'; });
  }
  $('preview-open').addEventListener('click', () => { $('zoom-img').src = $('preview').src; $('zoom').showModal(); const z = $('zoom-img').parentElement; z.scrollTo((z.scrollWidth - z.clientWidth) / 2, 0); });
  $('task').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !$('start').disabled) start(); });
  chrome.tabs.onActivated.addListener(showSite);
  chrome.tabs.onUpdated.addListener((_, change) => { if (change.url || change.status === 'complete') showSite(); });
  showSite();
  $('start').addEventListener('click', start);
  $('pause').addEventListener('click', () => { if (runController) setPaused(!paused); });
  $('stop').addEventListener('click', () => { runController?.abort(); setPaused(false); settleApproval(false); settleAsk(null); $('run-status').textContent = 'Stopping…'; });
  $('approve').addEventListener('click', () => settleApproval(true));
  $('decline').addEventListener('click', () => settleApproval(false));
  $('export').addEventListener('click', exportLog);
  $('save-settings').addEventListener('click', async () => { $('settings-msg').textContent = (await persist()) ? 'Saved.' : 'That server URL is not valid, so the previous one was kept.'; });
  $('save-profile').addEventListener('click', () => saveSecrets());
  for (const id of PRIVACY_SWITCHES) $(id).addEventListener('change', () => protectionChanged(id));
  $('doc-add').addEventListener('click', addDocument);
  $('info-add').addEventListener('click', addInfo);
  $('ask-fill').addEventListener('click', () => {
    const answer = ($('ask-option').hidden ? $('ask-answer') : $('ask-option')).value.trim();
    if (answer) settleAsk({ answer, remember: $('ask-remember').checked });
  });
  $('ask-skip').addEventListener('click', () => settleAsk(null));
  await checkServer();
  setInterval(checkServer, 15_000);
}

init();
