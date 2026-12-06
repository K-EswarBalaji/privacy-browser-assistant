// Text side of masking: swap every detected sensitive value for its placeholder
// and build the page description that is sent to the server.

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_RE = /\+?\d[\d\s().-]{8,}\d/g;
const isPhone = (s) => { const n = s.replace(/\D/g, '').length; return n >= 10 && n <= 13; };

/**
 * Sensitive values inside text the USER wrote (the task), which may not appear on the page,
 * e.g. "use my email x@y.com". Same detectors as the page, minus positions.
 */
export function findingsInText(text, knownValues, detectors) {
  const out = [];
  const s = String(text || '');
  if (detectors.known) {
    for (const k of knownValues) if (k.value && k.value.length >= 3 && s.toLowerCase().includes(k.value.toLowerCase())) out.push({ kind: k.kind, value: k.value, source: 'task', rects: [] });
  }
  if (detectors.regex) {
    for (const m of s.matchAll(EMAIL_RE)) out.push({ kind: 'EMAIL', value: m[0], source: 'task', rects: [] });
    for (const m of s.matchAll(PHONE_RE)) if (isPhone(m[0])) out.push({ kind: 'PHONE', value: m[0].trim(), source: 'task', rects: [] });
  }
  return out;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * Replaces sensitive values in any string that is sent. Besides what the page scan found, it always looks for the user's
 * known values and (with regex) for emails and phone numbers: they can also sit in a title, an attribute or a dropdown
 * option, which the scan's position-finding does not visit. Capital letters do not matter.
 */
export function buildSanitizer(map, findings, { knownValues = [], regex = false } = {}) {
  const tokens = new Map();
  for (const f of [...findings, ...knownValues]) {
    const key = f.value?.toLowerCase();
    if (key && !tokens.has(key)) tokens.set(key, map.tokenFor(f.kind, f.value));
  }
  // Longest first, so a value that contains another is replaced whole. Short values only as whole words: a field that
  // holds just "on" must not turn "Education" into "Educati{EMAIL_3}".
  const parts = [...tokens.keys()].sort((a, b) => b.length - a.length)
    .map((v) => (v.length < 5 ? `(?<![\\p{L}\\p{N}])${escapeRe(v)}(?![\\p{L}\\p{N}])` : escapeRe(v)));
  // One pass over the text, so a placeholder that was just inserted is never searched again.
  const re = parts.length ? new RegExp(parts.join('|'), 'giu') : null;
  return (s) => {
    if (s === undefined || s === null || s === '') return s;
    let out = String(s);
    if (re) out = out.replace(re, (m) => tokens.get(m.toLowerCase()) ?? '[hidden]');
    if (regex) {
      out = out.replace(EMAIL_RE, (m) => map.tokenFor('EMAIL', m));
      out = out.replace(PHONE_RE, (m) => (isPhone(m) ? map.tokenFor('PHONE', m.trim()) : m));
    }
    return out;
  };
}

/** The address without "?..." and "#...", which often carry emails, names and session tokens. */
function plainUrl(url) {
  try { const u = new URL(url); return u.origin + u.pathname; } catch { return ''; }
}

const cut = (s, n) => (typeof s === 'string' ? s.slice(0, n) : s);

/**
 * The page description sent to the server.
 * masked=true: all strings sanitised, password values never included.
 * masked=false: raw baseline used only for the comparison experiment.
 */
export function buildPagePayload(scan, sanitize, masked) {
  const elements = scan.elements.map((e) => {
    const o = {
      id: e.id,
      tag: e.tag,
      type: e.type,
      label: cut(sanitize(e.label), 160), // mask first, then cut: never split a sensitive value
      name: sanitize(e.name),
      placeholder: sanitize(e.placeholder),
      required: e.required,
      isSubmit: e.isSubmit,
      filled: e.filled,
      inViewport: e.inViewport,
      form: e.form, // index of the element's form, -1 if none
    };
    if (e.options) o.options = e.options.slice(0, 40).map(sanitize);
    if (e.checked !== undefined) o.checked = e.checked;
    if (e.value !== undefined) o.value = masked && e.type === 'password' ? '' : sanitize(e.value);
    if (e.sensitiveKind) o.sensitiveKind = e.sensitiveKind;
    if (e.accept !== undefined) o.accept = sanitize(e.accept);
    if (e.maxLength) o.maxLength = e.maxLength;
    if (e.expanded !== undefined) o.expanded = e.expanded;
    return o;
  });
  return {
    url: sanitize(masked ? plainUrl(scan.url) : scan.url),
    title: sanitize(scan.title),
    text: cut(sanitize(scan.text), 6000),
    scroll: { y: scan.scrollY, viewportHeight: scan.viewport.h, pageHeight: scan.pageHeight },
    elements,
  };
}
