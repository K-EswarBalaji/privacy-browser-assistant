// The user's own data as the model sees it: names + placeholders, never private values or file contents.
//   profile    fixed fields (name, email, phone, password)       -> {NAME_1}, {EMAIL_1}, ...
//   custom     user-defined facts ("College", "Date of birth")   -> {INFO_1}, ... (value shared only if not private)
//   documents  user-defined files ("Resume", "10th Mark list")   -> {FILE_1}, ... (attached locally, never sent)
import { PROFILE_KINDS } from './settings.js';

/** Brings older vault contents up to date: the single `resume` becomes a document named "Resume". */
export function normalizeSecrets(data) {
  const out = { profile: {}, background: '', documents: [], custom: [], ...data };
  if (out.resume?.base64 && !out.documents.some((d) => d.file?.base64 === out.resume.base64)) {
    out.documents = [{ name: 'Resume', file: out.resume }, ...out.documents];
  }
  delete out.resume;
  return out;
}

/**
 * @returns userData (sent, after the names are sanitised), knownValues (local detectors), docsByToken (local).
 */
export function buildUserData(secrets, map, masked) {
  const userData = [];
  const knownValues = [];
  const docsByToken = new Map();
  for (const [field, kind] of Object.entries(PROFILE_KINDS)) {
    const value = secrets.profile?.[field];
    if (!value) continue;
    const placeholder = map.tokenFor(kind, value);
    knownValues.push({ kind, value });
    userData.push(masked ? { field, kind, placeholder } : { field, kind, placeholder, value });
  }
  // Parts that forms often ask for separately: first/last name, a 10-digit mobile number and its country code.
  const derived = [];
  const nameParts = String(secrets.profile?.fullName || '').trim().split(/\s+/).filter(Boolean);
  if (nameParts.length >= 2) {
    derived.push(['first name', 'FIRSTNAME', nameParts.slice(0, -1).join(' ')], ['last name', 'LASTNAME', nameParts.at(-1)]);
  }
  const digits = String(secrets.profile?.phone || '').replace(/\D/g, '');
  if (digits.length > 10) {
    derived.push(['mobile number, 10 digits without country code', 'PHONELOCAL', digits.slice(-10)]);
    // A country code is not personal on its own, so it is shared: the model needs it to pick "+91" in a dropdown.
    userData.push({ field: 'phone country code', kind: 'INFO', placeholder: map.tokenFor('INFO', `+${digits.slice(0, -10)}`), value: `+${digits.slice(0, -10)}` });
  }
  for (const [field, kind, value] of derived) {
    const placeholder = map.tokenFor(kind, value);
    if (value.length >= 3) knownValues.push({ kind, value });
    userData.push(masked ? { field, kind, placeholder } : { field, kind, placeholder, value });
  }
  for (const item of secrets.custom || []) {
    if (!item?.name?.trim() || !String(item.value ?? '').trim()) continue;
    const value = String(item.value).trim();
    const placeholder = map.tokenFor('INFO', value);
    const isPrivate = item.private !== false;
    // ("Yes" or "No" saved as an answer is not worth hiding, and would hide every "Yes" on the page.)
    if (isPrivate && value.length >= 3 && !/^\p{L}{1,3}$/u.test(value)) {
      // Masked wherever it appears, also in the other common spellings of a date (a review page may show
      // "2001-02-14" for a date the user saved as "14/02/2001").
      for (const v of new Set([value, ...dateSpellings(value)])) knownValues.push({ kind: 'INFO', value: v });
    }
    // A non-private fact is shared so the model can reason with it (e.g. choose a matching dropdown option).
    userData.push(masked && isPrivate ? { field: item.name.trim(), kind: 'INFO', placeholder } : { field: item.name.trim(), kind: 'INFO', placeholder, value });
  }
  (secrets.documents || []).forEach((doc, i) => {
    if (!doc?.name?.trim() || !doc.file?.base64) return;
    const placeholder = map.tokenFor('FILE', `doc${i}:${doc.name}`);
    docsByToken.set(placeholder, doc);
    // Once attached, many forms show the file name ("demo-resume.pdf"): that is masked too.
    if (doc.file.name && doc.file.name.length >= 3) knownValues.push({ kind: 'INFO', value: doc.file.name });
    userData.push({ field: doc.name.trim(), kind: 'FILE', placeholder });
  });
  return { userData, knownValues, docsByToken };
}

/** "14/02/2001", "14-02-2001", "2001-02-14", "14.02.2001" -> all of these spellings (day first, as in India). */
export function dateSpellings(value) {
  let d, m, y;
  let r = String(value).trim().match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (r) [, d, m, y] = r;
  else if ((r = String(value).trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) [, y, m, d] = r;
  else return [];
  const dd = d.padStart(2, '0'), mm = m.padStart(2, '0');
  return [`${y}-${mm}-${dd}`, `${dd}/${mm}/${y}`, `${dd}-${mm}-${y}`, `${dd}.${mm}.${y}`];
}

// ---------------------------------------------------------------- local name matching (backup for the model)
const STOP = new Set(['the', 'a', 'an', 'of', 'your', 'my', 'and', 'or', 'for', 'to', 'in', 'please', 'upload', 'attach',
  'file', 'document', 'doc', 'docx', 'pdf', 'copy', 'scan', 'scanned', 'only', 'max', 'mb', 'kb', 'word', 'here']);
const SYNONYMS = {
  ssc: '10th', sslc: '10th', tenth: '10th', x: '10th', class10: '10th',
  hsc: '12th', twelfth: '12th', xii: '12th', inter: '12th', intermediate: '12th', puc: '12th', class12: '12th',
  cv: 'resume', 'résumé': 'resume', biodata: 'resume',
  mark: 'marks', marksheet: 'marks', marksheets: 'marks', memo: 'marks', grade: 'marks', grades: 'marks', scorecard: 'marks', result: 'marks',
  university: 'college', institute: 'college', institution: 'college', school: 'college',
  dob: 'birth', birthday: 'birth', mobile: 'phone', cell: 'phone',
};

export function nameTokens(s) {
  return String(s || '').toLowerCase().replace(/class\s+(10|12)/g, 'class$1')
    .replace(/curriculum\s+vitae/g, 'resume').replace(/mark\s+sheet/g, 'marksheet').replace(/class\s+x\b/g, 'class10')
    .split(/[^a-z0-9é]+/)
    .filter((t) => t && !STOP.has(t)).map((t) => SYNONYMS[t] || (/^(10|12)$/.test(t) ? `${t}th` : t));
}

/** 0..1: how much of the field label the item name covers. Numbers ("10th" vs "12th") must agree. */
export function matchScore(label, name) {
  const a = new Set(nameTokens(label));
  const b = new Set(nameTokens(name));
  if (!a.size || !b.size) return 0;
  const nums = (set) => [...set].filter((t) => /\d/.test(t));
  const na = nums(a); const nb = nums(b);
  if (na.length && nb.length && !na.some((t) => nb.includes(t))) return 0; // "10th list" is never "12th marks"
  let common = 0;
  for (const t of a) if (b.has(t)) common++;
  return common / Math.min(a.size, b.size);
}

/** The document whose name best fits the field label, or null when nothing fits well enough. */
export function bestDocumentFor(label, docsByToken) {
  let best = null; let bestScore = 0;
  for (const [token, doc] of docsByToken) {
    const s = matchScore(label, doc.name);
    if (s > bestScore) { best = { token, doc }; bestScore = s; }
  }
  return bestScore >= 0.5 ? best : null;
}
