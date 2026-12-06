// Agent loop: capture -> detect -> mask -> send -> suggest -> validate -> fill -> approve -> execute -> repeat.
import { PlaceholderMap } from './placeholders.js';
import { buildSanitizer, buildPagePayload, findingsInText } from './sanitize.js';
import { loadBitmap, renderScreenshot, blobToBase64 } from './mask.js';
import { detectFaces } from './vision.js';
import { validateAction } from './validate.js';
import { requestNextAction } from './server.js';
import { upsertByName } from './settings.js';
import { buildUserData, normalizeSecrets, bestDocumentFor, matchScore } from './userdata.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const ms = (t) => Math.round(now() - t);

async function ensureContentScript(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
}

async function sendToTab(tabId, msg) {
  const res = await chrome.tabs.sendMessage(tabId, msg);
  if (!res) throw new Error('no response from the page');
  return res;
}

/** Reads the page. A page that is just loading or being replaced gets a few more tries before the run gives up. */
async function scanTab(tabId, msg) {
  for (let attempt = 1; ; attempt++) {
    try {
      await waitForTabLoad(tabId);
      await ensureContentScript(tabId);
      return await sendToTab(tabId, msg);
    } catch (err) {
      await getTaskTab(tabId);
      if (attempt >= 4) throw err;
      await sleep(800);
    }
  }
}

/** Does one action in the page. A click that opens a new page often cuts the connection before the page can answer. */
async function executeInTab(tabId, action) {
  try {
    return await sendToTab(tabId, { type: 'pba.execute', action });
  } catch {
    await getTaskTab(tabId);
    return action.action === 'click' ? { ok: true } : { ok: false, error: 'the page changed before this was done' };
  }
}

/**
 * Chrome allows two screenshots a second and refuses more. Returns null then: the caller must scan the page again
 * rather than photograph it later, because the covered areas come from the scan and the page may have moved.
 */
async function captureTab(windowId) {
  try {
    return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
  } catch (err) {
    if (!/MAX_CAPTURE_VISIBLE_TAB/.test(err.message)) throw err;
    await sleep(1100);
    return null;
  }
}

async function waitForTabLoad(tabId, timeoutMs = 10_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete') return;
    await sleep(250);
  }
}

async function getTaskTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    throw new Error('The task tab was closed, so the run stopped. Nothing else was touched.');
  }
}

/** Is the task tab the one the user is looking at (active tab of a focused-or-not window)? */
async function taskTabVisible(tabId) {
  const tab = await getTaskTab(tabId); // also follows the tab if it was dragged into another window
  const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  return active?.id === tabId ? tab : null;
}

/**
 * Pause until the task tab is visible again. Two reasons: captureVisibleTab photographs whatever tab is in
 * front, which would be a page that was never scanned or masked; and actions should happen where the user
 * can see them. Returns the tab, or null if the user pressed Stop.
 */
async function waitForTaskTab(tabId, ui, signal) {
  await ui.waitIfPaused?.();
  if (signal?.aborted) return null;
  let tab = await taskTabVisible(tabId);
  if (tab) return tab;
  ui.log({ status: 'paused', text: 'Paused: the task tab is not in front. Switch back to it to continue (or press Stop).' });
  while (!signal?.aborted) {
    await sleep(500);
    tab = await taskTabVisible(tabId);
    if (tab) { ui.log({ status: 'ok', text: 'Resumed: the task tab is back in front.' }); await sleep(300); return tab; }
  }
  return null;
}

const originOf = (url) => { try { return new URL(url).origin; } catch { return url; } };

/** What the user is about to send, so a one-line instruction never submits something unseen. Local only. */
const radioOption = (e) => e.label.split(' → ').at(-1).trim();

/** What the side panel needs to ask about a field: the question, its options, and whether the form requires it. */
export function askDetails(el, scan) {
  const raw = el.label.split(' → ')[0];
  const group = el.type === 'radio' ? scan.elements.filter((e) => e.type === 'radio' && e.label.split(' → ')[0] === raw) : [el];
  // "Expected salary (LPA) *" -> without the "*" or a "0/200" counter; a radio "Question * → Yes" -> just the question.
  const question = raw.replace(/\s*\d+\s*\/\s*\d+\s*$/, '').replace(/[\s*:]+$/, '') || 'this field';
  const options = el.type === 'radio' ? group.map(radioOption)
    : (el.options || []).filter((o) => o && !/^(-+|(please )?(select|choose)\b.*|(select|choose)…)$/i.test(o));
  return { question, group, options, required: group.some((e) => e.required) };
}

/**
 * A field asking which job or job title ("Position", "Current job title", "Role applying for"). The user is always
 * asked for these, and the answer is never saved. Other questions that only mention a role do not count.
 */
export function isJobTitleField(el) {
  if (!el || (['textarea', 'button', 'a'].includes(el.tag) && el.type !== 'combobox') || ['checkbox', 'file', 'password', 'submit', 'button', 'number', 'date'].includes(el.type) || el.isSubmit) return false;
  const q = String(el.label || '').split(' → ')[0];
  return /\b(position|designation|job (title|role|profile)|role|post applied|applying for)\b/i.test(q)
    && !/\b(why|how|interest\w*|describe|experience|years?|salary|ctc|hear|heard|willing|relocat\w*|notice|start|date|eligib\w*|authori[sz]\w*|search|filter)\b/i.test(q);
}

/** Must the user choose this job title? Yes, unless their own instruction names it or they already answered. */
export function mustAskJobTitle(action, el, task) {
  if (!isJobTitleField(el)) return false;
  // Opening the list is the first step of choosing from it.
  if (action.action === 'click' && (el.tag === 'select' || el.type === 'combobox')) return true;
  const value = action.action === 'type' ? action.text : action.action === 'click' && el.type === 'radio' ? radioOption(el) : null;
  const text = String(value || '').trim().toLowerCase();
  return !!text && !String(task).toLowerCase().includes(text);
}

/** The option an answer means: an exact match, else the only one that starts with it (or that it starts with). */
export function matchOption(answer, options) {
  const want = answer.trim().toLowerCase();
  const exact = options.find((o) => o.toLowerCase() === want);
  if (exact || !want) return exact;
  const near = options.filter((o) => o.toLowerCase().startsWith(want) || want.startsWith(o.toLowerCase()));
  return near.length === 1 ? near[0] : undefined;
}

/** The user's saved answer to exactly this question, if it fits the field's options. */
export function savedAnswer(custom, question, options) {
  const same = (s) => s.trim().toLowerCase() === question.trim().toLowerCase();
  const value = (custom || []).findLast((c) => c?.name && same(c.name))?.value;
  if (!value) return null;
  return (options.length ? matchOption(String(value), options) : String(value)) ?? null;
}

/**
 * Ask the user about one field. Skipping a required field asks once more and says why; an answer that is not one of
 * the options asks again. Returns { answer, remember }, or null if the user skipped (twice, when required).
 */
export async function askUntilAnswered(ui, signal, { question, field, options, required, canSave = true }) {
  if (!ui.askUser) return null;
  let note = '';
  let skips = 0;
  while (!signal?.aborted) {
    const reply = await ui.askUser({ question, field, options, required, note, canSave, lastChance: skips > 0 });
    if (signal?.aborted) return null;
    if (!reply?.answer) {
      if (!required || ++skips >= 2) return null;
      note = 'This field is required to move to the next page. Please answer it.';
      continue;
    }
    if (!options.length) return reply;
    const option = matchOption(reply.answer, options);
    if (option) return { ...reply, answer: option };
    note = `Please choose one of these: ${options.join(', ')}.`;
  }
  return null;
}

const requiredFileText = (target) => `${target} is required to move to the next page. Attach the file in the page yourself, then click Approve. Decline tries to go on without it.`;

/** A button that leaves this page of the form. */
export const isForward = (e) => !!e && (e.isSubmit || /^\s*(next|continue|save (and|&) continue|proceed)\b/i.test(e.label || ''));

function submitSummary(scan, submitEl, aiAnswers) {
  const inForm = scan.elements.filter((e) => e.form === submitEl.form && !e.isSubmit);
  const fields = inForm.filter((e) => e.type !== 'checkbox' && e.type !== 'radio' && e.filled !== undefined);
  const filled = fields.filter((e) => e.filled).length;
  const short = (s) => (s.length > 60 ? `${s.slice(0, 57)}…` : s);
  const ticked = inForm.filter((e) => e.type === 'checkbox' && e.checked).map((e) => `"${short(e.label)}"`);
  const files = inForm.filter((e) => e.type === 'file' && e.filled).length;
  const emptyReq = fields.filter((e) => e.required && !e.filled).length;
  return [
    // A multi-page form's last page often shows no fields at all (only a review): then do not say "0 of 0".
    fields.length ? `This submits the form: ${filled} of ${fields.length} fields filled${emptyReq ? `, ${emptyReq} required still empty` : ''}`
      : 'This submits the form (fields filled on earlier pages are sent too)',
    files ? `, ${files} file${files > 1 ? 's' : ''} attached` : '',
    `. Boxes ticked: ${ticked.length ? ticked.join(', ') : 'none'}.`,
    aiAnswers.size ? ` ${aiAnswers.size} answer${aiAnswers.size > 1 ? 's were' : ' was'} written by the AI: read ${aiAnswers.size > 1 ? 'them' : 'it'}.` : '',
    ' Check the page before approving.',
  ].join('');
}

function countBy(findings) {
  const out = {};
  for (const f of findings) {
    const key = `${f.kind}/${f.source}`;
    out[key] = (out[key] || 0) + 1;
  }
  return out;
}

function describeAction(action, el, docName) {
  const target = el ? `"${el.label || el.tag}"` : '';
  if (action.action === 'click') return `Click ${target}`;
  if (action.action === 'type') return `Type ${action.text} into ${target}`;
  if (action.action === 'scroll') return `Scroll ${action.direction || 'down'}`;
  if (action.action === 'upload') return docName ? `Attach "${docName}" to ${target}` : `Attach a file to ${target}`;
  if (action.action === 'ask_user') return `Ask you about ${target}`;
  return action.action;
}

/**
 * @param ui     { log(entry), preview(blob, meta), askApproval(text) => Promise<boolean> }
 * @param signal AbortSignal: Stop aborts it, which also cancels an in-flight model request.
 */
/**
 * @param secrets { profile, background, documents, custom } decrypted from the vault by the side panel; memory only.
 *                ui.askUser({ question, field, options, required, note, lastChance }) => { answer, remember } | null, ui.saveSecrets() are optional.
 */
export async function runTask({ task, settings, secrets: rawSecrets, tabId, windowId, ui, signal }) {
  if (!rawSecrets?.profile) throw new Error('The profile is locked. Unlock it with your passphrase first.');
  const secrets = normalizeSecrets(rawSecrets);
  const masked = settings.masking;
  const detectors = masked ? settings.detectors : { dom: false, regex: false, known: false, vision: false };
  const map = new PlaceholderMap();
  const sessionId = crypto.randomUUID();

  // The user's own data, referenced by the model only through names and placeholders. Documents are attached
  // straight from this device to the website after the user approves; their contents never go to the server.
  const { userData, knownValues, docsByToken } = buildUserData(secrets, map, masked);
  const aiAnswers = new Set(); // ids of fields the model wrote free text into (flagged at submit)
  // Fields filled from private data: element id -> { text: placeholder text, resolved: real value }. Later scans
  // send the placeholder instead of the field's value, even for values too short for the text detectors ("12").
  const filledWith = new Map();
  const skippedIds = new Set(); // fields the user chose to leave empty: never filled, never block submit
  const jobAnswered = new Set(); // job-title questions the user answered on this page
  const savedTried = new Set(); // questions already tried with a saved answer
  const emptyFiles = new Set(); // required file fields the user declined: asked again at "Next"
  const forwardTried = new Set(); // of those, the ones where "Next" was already tried with the field empty
  const manualAsked = new Set(); // file fields the user was already asked to fill by hand

  // Values in text the user wrote (task, About me, names of their own fields) that may never appear on the page.
  const background = (secrets.background || '').trim();
  const userText = [task, background, ...userData.map((d) => d.field)].join('\n');
  const taskFindings = masked ? findingsInText(userText, knownValues, detectors) : [];

  const runLog = {
    sessionId,
    startedAt: new Date().toISOString(),
    mode: masked ? 'masked' : 'raw',
    detectors,
    serverUrl: settings.serverUrl,
    steps: [],
    outcome: 'unfinished',
  };
  const history = [];
  let rejectsInARow = 0;
  let lastSignature = '';
  let needFreshShot = false; // set after a rejected/failed action, so the model gets to look again
  let docId = null;            // which loaded page the field numbers belong to
  let earlierAiAnswers = 0;    // answers the model wrote on earlier pages
  const passwordOk = new Set(); // sites the user allowed the saved password on, for this run
  let currentOrigin = null;    // site of the task tab at the last scan
  let leavingApproved = false; // the user approved a link that leaves the site, so a new origin is expected

  for (let step = 1; step <= settings.maxSteps; step++) {
    if (signal?.aborted) { runLog.outcome = 'stopped by user'; break; }
    const timing = {};
    const entry = { step, timing };
    runLog.steps.push(entry);

    // 1. Capture: DOM scan + screenshot of the visible tab.
    if (!(await waitForTaskTab(tabId, ui, signal))) { runLog.outcome = 'stopped by user'; break; }
    let t = now();
    const scanRes = await scanTab(tabId, { type: 'pba.scan', knownValues: detectors.known ? knownValues : [], detectors });
    if (!scanRes.ok) throw new Error(`page scan failed: ${scanRes.error}`);
    const scan = scanRes.data;
    if (docId && scan.docId !== docId) {
      // A new page: its fields are numbered from 1 again, so nothing remembered by number is valid any more.
      for (const c of [filledWith, skippedIds, manualAsked, emptyFiles, forwardTried, jobAnswered]) c.clear();
      earlierAiAnswers += aiAnswers.size;
      aiAnswers.clear();
      for (const h of history) h.action = { ...h.action, element_id: null };
    }
    docId = scan.docId;
    for (const e of scan.elements) if (skippedIds.has(e.id)) e.required = false;
    timing.scanMs = ms(t);

    // The tab moved to another website without the assistant asking for it (the user typed an address,
    // the site redirected, ...). Never continue on a new site silently.
    const origin = originOf(scan.url);
    if (currentOrigin && origin !== currentOrigin && !leavingApproved) {
      const go = await ui.askApproval(`The task tab is now on ${origin} (it was on ${currentOrigin}). Continue the task on this site? Decline stops the run.`);
      if (signal?.aborted || !go) { runLog.outcome = signal?.aborted ? 'stopped by user' : 'stopped: tab moved to another site'; break; }
    }
    currentOrigin = origin;
    leavingApproved = false;

    // 2. Decide whether this step needs a fresh screenshot. On CPU the image is ~85% of the model's time,
    //    and the element list already describes a form, so by default an image is sent only when the page
    //    changes (new URL/title or a different set of elements) or after an action failed.
    const signature = `${scan.url}|${scan.title}|${scan.elements.map((e) => e.id).join(',')}`;
    const shotMode = settings.screenshotMode || 'on-change';
    const sendShot = shotMode === 'every' || (step === 1 || signature !== lastSignature || needFreshShot);
    lastSignature = signature;
    needFreshShot = false;
    entry.screenshotSent = sendShot;

    const findings = [...scan.findings, ...taskFindings];
    let screenshot = null;
    if (sendShot) {
      t = now();
      // After any wait (paused, or another tab in front) the page may differ from the scan, and the masks come from the
      // scan: redo the step rather than photograph a changed page.
      const shotTab = await taskTabVisible(tabId);
      if (!shotTab || await ui.waitIfPaused?.()) { needFreshShot = true; step--; runLog.steps.pop(); continue; }
      const dataUrl = await captureTab(shotTab.windowId);
      // The user may switch tabs in the milliseconds of the capture: if so, throw the image away and redo the step.
      if (!dataUrl || !(await taskTabVisible(tabId))) { needFreshShot = true; step--; runLog.steps.pop(); continue; }
      const bitmap = await loadBitmap(dataUrl);
      timing.captureMs = ms(t);

      // 3. Detect in the image: add the vision detector's findings to the page findings.
      if (detectors.vision) {
        t = now();
        const faces = await detectFaces(bitmap);
        const scale = bitmap.width / scan.viewport.w;
        for (const b of faces.boxes) {
          findings.push({ kind: 'FACE', value: null, source: 'vision', rects: [{ x: b.x / scale, y: b.y / scale, w: b.width / scale, h: b.height / scale }] });
        }
        timing.visionMs = ms(t);
        entry.visionAvailable = faces.available;
      }

      // 4. Mask the image: covered regions labelled with placeholders.
      t = now();
      const regions = findings.map((f) => ({ label: f.value ? map.tokenFor(f.kind, f.value) : `[${f.kind}]`, rects: f.rects }));
      // Also cover every field filled from private data (short values like "12" escape the text detectors).
      if (masked) {
        for (const [id, f] of filledWith) {
          const e = scan.elements.find((x) => x.id === id);
          if (e?.rect) regions.push({ label: f.text.slice(0, 24), rects: [e.rect] });
        }
        // A filled file input shows the file's name, which often contains the user's name.
        for (const e of scan.elements) if (e.type === 'file' && e.filled && e.rect) regions.push({ label: '[FILE]', rects: [e.rect] });
      }
      const shot = await renderScreenshot(bitmap, scan.viewport, regions, { mask: masked });
      bitmap.close();
      screenshot = await blobToBase64(shot.blob);
      timing.maskMs = ms(t);
      entry.regionsCovered = shot.covered;
      ui.preview(shot.blob, `Step ${step} · ${shot.width}×${shot.height} · ${shot.covered} region(s) covered · ${masked ? 'masked' : 'RAW (baseline)'}`);
    } else {
      ui.preview(null, `Step ${step} · no screenshot sent (page unchanged) · text only. Image above is from an earlier step.`);
    }

    // Mask the text: placeholders in everything the server will read.
    const sanitize = masked ? buildSanitizer(map, findings, { knownValues: detectors.known ? knownValues : [], regex: detectors.regex }) : (s) => s;
    const page = buildPagePayload(scan, sanitize, masked);
    if (masked) {
      for (const e of page.elements) {
        const f = filledWith.get(e.id);
        // Any non-empty value in a field we filled from private data is sent as the placeholder, even if the
        // page reformatted it (a date input turns 14-02-2001 into 2001-02-14).
        if (f && e.value) e.value = f.text;
      }
    }
    entry.findings = countBy(findings);

    // 4. Send to server, get one suggested action.
    const payload = {
      session_id: sessionId,
      step,
      mode: runLog.mode,
      task: sanitize(task),
      background: sanitize(background),
      screenshot,
      page,
      user_data: userData.map((d) => ({ ...d, field: sanitize(d.field) })),
      history: history.slice(-10).map((h) => ({ ...h, outcome: sanitize(h.outcome) })), // an error may quote the page
    };
    // One automatic retry. If that fails too, the run pauses until the user has fixed the connection.
    let data, lost = false, roundTripMs;
    for (let attempt = 1; ; attempt++) {
      try {
        ({ data, roundTripMs } = await requestNextAction(settings.serverUrl, payload, { signal }));
        break;
      } catch (err) {
        if (signal?.aborted) break;
        if (attempt >= 2) {
          if (!ui.connectionLost) throw err;
          ui.connectionLost(err.message);
          lost = true;
          break;
        }
        entry.retried = true;
        ui.log({ step, status: 'failed', text: `No answer from the server/model (${err.message}). Retrying this step once…` });
        await sleep(3000);
      }
    }
    if (signal?.aborted) { runLog.outcome = 'stopped by user'; break; }
    // Paused while the model was thinking: the user may have edited the page since, so look again instead of acting.
    if ((await ui.waitIfPaused?.()) || lost) { needFreshShot = true; step--; runLog.steps.pop(); continue; }
    const action = data.action || {};
    timing.modelMs = Math.round(data.timing?.model_ms ?? 0);
    timing.networkMs = Math.max(0, Math.round(roundTripMs - timing.modelMs));
    entry.action = action;
    if (data.model_stats && Object.keys(data.model_stats).length) entry.modelStats = data.model_stats; // tokens + where the model time went

    const elOf = () => scan.elements.find((e) => e.id === Number(action.element_id));
    let label = describeAction(action, elOf());
    if (action.action === 'done') {
      // The model can be wrong about that, so check: never show "Finished" over a form with required gaps.
      const gaps = String(history.at(-1)?.outcome || '').startsWith('ok: submitted') ? []
        : scan.elements.filter((e) => e.required && !e.isSubmit && e.filled === false);
      if (gaps.length) {
        const names = [...new Set(gaps.map((e) => `"${askDetails(e, scan).question}"`))].slice(0, 4).join(', ');
        ui.log({ step, status: 'declined', text: `The assistant stopped, but required fields are still empty: ${names}.`, timing });
        runLog.outcome = 'not complete: some required fields are still empty';
        break;
      }
      ui.log({ step, status: 'done', text: 'Model reports the task is complete.', reason: action.reason, timing });
      runLog.outcome = 'done';
      break;
    }

    // 4b. The model keeps returning to a field the user left empty. If nothing else required is empty, go to the next page.
    let el = elOf();
    if (skippedIds.has(Number(action.element_id)) && ['type', 'ask_user', 'upload'].includes(action.action)) {
      const next = scan.elements.find((e) => isForward(e) && !e.isSubmit);
      if (next && !scan.elements.some((e) => e.required && e.filled === false)) {
        Object.assign(action, { action: 'click', element_id: next.id, text: null, reason: 'that field was left empty; going on' });
        el = next;
        label = describeAction(action, el);
      }
    }

    // 4c. Which job or job title: never the model's guess. (Once answered, the answer stays.)
    // Remembered per field: a work-history form asks "Job title" once for every job.
    const jobQuestion = isJobTitleField(el) ? (el.type === 'radio' ? askDetails(el, scan).question : `#${el.id}`) : null;
    if (mustAskJobTitle(action, el, task) && !jobAnswered.has(jobQuestion)) {
      Object.assign(action, { action: 'ask_user', text: null, reason: 'only you decide this' });
      label = describeAction(action, el);
    }

    // 5. Validate (locally, against the raw scan).
    let v = jobAnswered.has(jobQuestion) && ['type', 'ask_user', 'click'].includes(action.action)
      ? { ok: false, reason: 'the user already answered this; move on to another field' }
      : skippedIds.has(Number(action.element_id)) && ['type', 'ask_user', 'upload'].includes(action.action)
      ? { ok: false, reason: 'the user chose to leave this field empty; move on' }
      : validateAction(action, scan, map);
    // The model got the same kind of thing wrong twice on an empty required field: it does not know, so ask the user.
    if (!v.ok && rejectsInARow >= 1 && action.action === 'type' && el?.required && !el.filled && el.type !== 'password' && el.sensitiveKind !== 'PASSWORD') {
      const ask = { ...action, action: 'ask_user', text: null };
      const asked = validateAction(ask, scan, map);
      if (asked.ok) { Object.assign(action, ask); v = asked; label = describeAction(action, el); }
    }
    if (!v.ok) {
      entry.outcome = `rejected: ${v.reason}`;
      history.push({ step, action: { action: action.action, element_id: action.element_id ?? null, text: action.text ?? null }, outcome: entry.outcome });
      ui.log({ step, status: 'rejected', text: `${label} — rejected: ${v.reason}`, reason: action.reason, timing });
      if (++rejectsInARow >= 3) { runLog.outcome = 'stopped: 3 invalid actions in a row'; break; }
      continue;
    }
    rejectsInARow = 0;

    // 5b. The model has no data for this field: ask the user in the side panel.
    if (action.action === 'ask_user') {
      const { question, group, options, required } = askDetails(el, scan);
      // Answered in an earlier run and saved: use that instead of asking again (once, in case the page refuses it).
      const saved = savedTried.has(question) || jobQuestion ? null : savedAnswer(secrets.custom, question, options);
      savedTried.add(question);
      const reply = saved ? { answer: saved, remember: false } : await askUntilAnswered(ui, signal, {
        // The wording is ours, not the model's: a hostile page must not be able to make it ask for something else.
        question: options.length ? question : `What should I enter for "${question}"?`, field: question, options, required, canSave: !jobQuestion,
      });
      if (reply && jobQuestion) reply.remember = false; // a job title is used once and forgotten
      if (signal?.aborted) { runLog.outcome = 'stopped by user'; break; }
      if (!reply?.answer && required) {
        entry.outcome = 'stopped: the user left a required field empty';
        ui.log({ step, status: 'declined', text: `"${question}" is required to move to the next page, and you skipped it twice. Fill it on the page, then press Start again.`, timing });
        runLog.outcome = `stopped: "${question}" is required to move to the next page`;
        break;
      }
      if (!reply?.answer) {
        entry.outcome = 'skipped by user: leave this field empty and do not ask again';
        skippedIds.add(Number(action.element_id));
        history.push({ step, action: { action: 'ask_user', element_id: action.element_id, text: null }, outcome: entry.outcome });
        ui.log({ step, status: 'declined', text: `${label}: you skipped it`, timing });
        continue;
      }
      // From now on the answer is masked like any other private value, and the model only sees its placeholder.
      const token = map.tokenFor('INFO', reply.answer);
      // (A choice from the page's own list is public text; hiding it would only garble the page.)
      if (reply.answer.length >= 3 && !options.length) knownValues.push({ kind: 'INFO', value: reply.answer });
      if (reply.remember) {
        const name = question.slice(0, 80);
        // A new answer replaces an older one to the same question.
        // Start from the panel's copy: the user may have added or removed items while the run was going.
        rawSecrets.custom = upsertByName(rawSecrets.custom || [], { name, value: reply.answer, private: true });
        secrets.custom = rawSecrets.custom;
        await ui.saveSecrets?.();
        const old = userData.findIndex((u) => u.kind === 'INFO' && u.field === name);
        if (old >= 0) userData.splice(old, 1);
        userData.push({ field: name, kind: 'INFO', placeholder: token });
      }
      if (!(await waitForTaskTab(tabId, ui, signal))) { runLog.outcome = 'stopped by user'; break; }
      // A radio question: click the option whose text matches the answer.
      let target = { action: 'type', elementId: action.element_id, value: reply.answer };
      if (el.type === 'radio') {
        const pick = group.find((e) => radioOption(e) === reply.answer);
        target = pick ? { action: 'click', elementId: pick.id } : null;
      }
      const exec = target ? await executeInTab(tabId, target)
        : { ok: false, error: 'your answer matches none of the options' };
      if (exec.ok && el.type !== 'radio') filledWith.set(Number(action.element_id), { text: token, resolved: reply.answer });
      if (exec.ok && jobQuestion) jobAnswered.add(jobQuestion);
      entry.outcome = exec.ok ? 'ok: filled with the user\'s answer' : `failed: ${exec.error}`;
      history.push({ step, action: { action: 'type', element_id: action.element_id, text: token }, outcome: entry.outcome });
      ui.log({ step, status: exec.ok ? 'ok' : 'failed', text: exec.ok ? `Filled "${el.label}" with your answer${reply.remember ? ' (saved to your profile)' : ''}` : `${label} — ${exec.error}`, timing });
      await sleep(600);
      continue;
    }

    // 5c. Which document to attach: only one whose name fits the field. Having a single saved document is no reason to
    //     attach it everywhere (a resume is not a 10th marksheet).
    let doc = null;
    if (action.action === 'upload') {
      doc = v.docToken ? docsByToken.get(v.docToken) : null;
      const local = bestDocumentFor(el?.label, docsByToken)?.doc ?? null;
      if (!doc || !local || matchScore(el?.label, doc.name) < matchScore(el?.label, local.name)) doc = local;
      label = describeAction(action, el, doc?.name);
    }
    if (action.action === 'type' && el?.tag === 'textarea' && !map.tokensIn(action.text || '').length && (action.text || '').length >= 40) {
      aiAnswers.add(el.id);
    }

    // 5d. Leaving this page with a required file still empty: ask again now, because this is where it matters. If the
    //     user declines again, try the button once; if the page refuses, stop and say which field is missing.
    if (action.action === 'click' && isForward(el)) {
      const missing = scan.elements.find((e) => emptyFiles.has(e.id) && !e.filled);
      if (missing) {
        const target = `"${missing.label}"`;
        if (forwardTried.has(missing.id)) {
          entry.outcome = 'stopped: the page needs a file the user left empty';
          ui.log({ step, status: 'declined', text: `The page did not move on because ${target} is required. Attach the file on the page, then press Start again.`, timing });
          runLog.outcome = `stopped: ${target} is required to move to the next page`;
          break;
        }
        const attached = await ui.askApproval(requiredFileText(target));
        if (signal?.aborted) { runLog.outcome = 'stopped by user'; break; }
        if (attached) {
          entry.outcome = 'ok: user attached the missing file';
          ui.log({ step, status: 'ok', text: `${target}: checking the file you attached`, timing });
          continue; // scan again: the button is clicked once the file is there
        }
        forwardTried.add(missing.id);
      }
    }

    // 6. Approval gate before anything that submits.
    const manualUpload = action.action === 'upload' && !doc;
    if (manualUpload && manualAsked.has(Number(action.element_id))) {
      // Asked once already and the field is still empty: go on; a required one is asked about again at "Next".
      if (el?.required) emptyFiles.add(Number(action.element_id));
      skippedIds.add(Number(action.element_id));
      entry.outcome = 'skipped: the user did not attach a file here; leave it empty';
      history.push({ step, action: { action: 'upload', element_id: action.element_id ?? null, text: null }, outcome: entry.outcome });
      ui.log({ step, status: 'declined', text: `Left "${el?.label || 'file field'}" empty: no file was attached`, timing });
      continue;
    }
    if (manualUpload) manualAsked.add(Number(action.element_id));
    if (manualUpload && !el?.required) {
      // Optional file field and nothing fits: leave it empty instead of interrupting the user.
      skippedIds.add(Number(action.element_id));
      entry.outcome = 'skipped: optional file field and no matching document; leave it empty';
      history.push({ step, action: { action: 'upload', element_id: action.element_id ?? null, text: null }, outcome: entry.outcome });
      ui.log({ step, status: 'ok', text: `Left "${el?.label || 'file field'}" empty: optional, and none of your documents fits`, timing });
      continue;
    }
    // The saved password is typed on a site only after the user allows that site, once per run.
    if (action.action === 'type' && v.resolved && map.tokensIn(action.text || '').some((k) => map.kindOf(k) === 'PASSWORD') && !passwordOk.has(origin)) {
      const allowed = await ui.askApproval(`Type your saved password into "${el?.label || 'the password field'}" on ${origin}? Decline leaves it empty.`);
      if (signal?.aborted) { runLog.outcome = 'stopped by user'; break; }
      if (!allowed) {
        skippedIds.add(Number(action.element_id));
        entry.outcome = 'skipped by user: leave this field empty and fill the others';
        history.push({ step, action: { action: 'type', element_id: action.element_id, text: null }, outcome: entry.outcome });
        ui.log({ step, status: 'declined', text: `"${el?.label}": you declined, so your password was not typed.`, timing });
        continue;
      }
      passwordOk.add(origin);
    }
    if (v.needsApproval) {
      const target = `"${el?.label || 'file field'}"`;
      let question;
      if (action.action === 'upload') {
        question = manualUpload
          ? `${target} needs a file, and none of your saved documents matches it. Attach the file in the page yourself, then click Approve. Decline leaves it empty for now and continues with the other fields.`
          : `Attach your document "${doc.name}" (${doc.file.name}) to ${target}? The file goes to this website only, never to the model server. Decline leaves it empty for now and continues.`;
      } else {
        question = el?.leavesSite ? `${label}. This link leaves the current site. Allow it?` : `${label}. ${submitSummary(scan, el, { size: aiAnswers.size + earlierAiAnswers })} Allow it?`;
        if (el?.risky) question = `${label}. This may be impossible to undo. Allow it?`;
      }
      const approved = await ui.askApproval(question);
      if (signal?.aborted) { runLog.outcome = 'stopped by user'; break; }
      entry.approval = approved ? 'approved' : 'declined';
      if (approved && el?.leavesSite) leavingApproved = true;
      if (!approved && action.action === 'upload') {
        // Declining a file only skips that field; the rest of the form goes on.
        if (el?.required) emptyFiles.add(Number(action.element_id));
        skippedIds.add(Number(action.element_id));
        entry.outcome = 'skipped by user: leave this field empty and fill the others';
        history.push({ step, action: { action: 'upload', element_id: action.element_id ?? null, text: null }, outcome: entry.outcome });
        ui.log({ step, status: 'declined', text: `${target}: you declined, so it was left empty. Continuing with the other fields.`, timing });
        continue;
      }
      if (!approved) {
        ui.log({ step, status: 'declined', text: `${label} — declined by you. Nothing was submitted.`, timing });
        runLog.outcome = 'stopped: submission declined';
        break;
      }
    }

    if (manualUpload) {
      // The user attached the file themselves; the next scan shows whether the field is filled.
      entry.outcome = 'ok: user attached the file';
      history.push({ step, action: { action: 'upload', element_id: action.element_id ?? null, text: null }, outcome: entry.outcome });
      ui.log({ step, status: 'ok', text: `${label}: you attached it yourself`, timing });
      needFreshShot = true;
      continue;
    }

    // 7. Fill + execute. Real values exist only in this message to the page.
    if (await ui.waitIfPaused?.()) { leavingApproved = false; needFreshShot = true; step--; runLog.steps.pop(); continue; }
    //    Act only where the user can see it: wait if they switched tabs while an approval was open.
    if (!(await waitForTaskTab(tabId, ui, signal))) { runLog.outcome = 'stopped by user'; break; }
    t = now();
    const exec = await executeInTab(tabId, {
      action: action.action, elementId: action.element_id, value: action.action === 'upload' ? doc.file : v.resolved, direction: v.direction,
    });
    timing.executeMs = ms(t);
    entry.outcome = !exec.ok ? `failed: ${exec.error}` : action.action === 'click' && el?.isSubmit ? 'ok: submitted' : 'ok';
    if (exec.ok && action.action === 'type' && map.tokensIn(action.text || '').length) {
      filledWith.set(Number(action.element_id), { text: action.text, resolved: v.resolved });
    }
    if (!exec.ok) needFreshShot = true; // the page did not behave as expected: let the model look again
    history.push({
      step,
      action: { action: action.action, element_id: action.element_id ?? null, text: action.text ?? null, direction: action.direction ?? null },
      outcome: entry.outcome,
    });
    ui.log({ step, status: exec.ok ? 'ok' : 'failed', text: exec.ok ? label : `${label} — ${exec.error}`, reason: action.reason, timing });

    await sleep(600);
  }

  if (runLog.outcome === 'unfinished') runLog.outcome = `stopped: reached ${settings.maxSteps} steps`;
  runLog.finishedAt = new Date().toISOString();
  return runLog;
}
