// Action validator: the server is not trusted. Every suggested action is checked
// against the RAW local scan before anything happens in the page.

const ALLOWED = new Set(['click', 'type', 'scroll', 'upload', 'ask_user', 'done']);
const NOT_TYPEABLE = new Set(['checkbox', 'radio', 'submit', 'button', 'file', 'hidden', 'image', 'reset']);
const EMAIL_FULL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isPhone = (s) => { const n = s.replace(/\D/g, '').length; return n >= 10 && n <= 13; };

const fail = (reason) => ({ ok: false, reason });

export function validateAction(a, scan, map) {
  if (!a || !ALLOWED.has(a.action)) return fail('action type not allowed');
  if (a.action === 'done') return { ok: true };
  if (a.action === 'scroll') {
    return { ok: true, direction: a.direction === 'up' ? 'up' : 'down' };
  }

  const el = scan.elements.find((e) => e.id === Number(a.element_id));
  if (!el) return fail('target element does not exist');

  if (a.action === 'upload') {
    if (el.type !== 'file') return fail('upload works only on a file input');
    // The text only names which of the user's documents to attach. Anything else in it (a made-up file name,
    // another placeholder) is ignored, which means "no matching document".
    const fileTokens = typeof a.text === 'string' ? map.tokensIn(a.text).filter((t) => map.kindOf(t) === 'FILE') : [];
    const docToken = fileTokens.length === 1 ? fileTokens[0] : null;
    // Attaching a file shares it with the website, so the user always confirms it.
    return { ok: true, needsApproval: true, element: el, docToken };
  }

  const typeable = el.tag === 'textarea' || el.tag === 'select' || el.type === 'contenteditable' || el.type === 'combobox'
    || (el.tag === 'input' && !NOT_TYPEABLE.has(el.type));

  if (a.action === 'ask_user') {
    // The model has no data for this field: the user answers it in the side panel.
    if (!typeable && el.type !== 'radio') return fail('ask_user works only on a field you can type into or a radio question');
    return { ok: true, element: el };
  }

  if (a.action === 'click') {
    if (el.type === 'file') return fail('use "upload" for file inputs');
    if (el.isSubmit) {
      // Small models often try to submit early. Ids only: labels here come from the raw scan.
      const empty = scan.elements.filter((e) => e.required && !e.isSubmit && e.filled === false && e.form === el.form).map((e) => e.id);
      if (empty.length) return fail(`required fields still empty: ids ${empty.join(', ')}`);
    }
    return { ok: true, needsApproval: el.isSubmit || !!el.leavesSite || !!el.risky, element: el };
  }

  // type
  const text = typeof a.text === 'string' ? a.text : '';
  if (!text.trim()) return fail('empty text');
  if (!typeable) return fail('target is not a text field');
  // Also catches invented ones such as {EXPECTED_ANNUAL_CTC_1}, which would otherwise be typed as plain text.
  if ((text.match(/\{[A-Za-z][A-Za-z0-9_ ]*\}/g) || []).some((t) => !map.has(t))) return fail('unknown placeholder');

  const tokens = map.tokensIn(text);
  if (tokens.some((t) => map.kindOf(t) === 'FILE')) return fail('documents can only be attached with "upload"');
  const isPasswordField = el.type === 'password' || el.sensitiveKind === 'PASSWORD';
  if (isPasswordField) {
    if (!(tokens.length === 1 && text.trim() === tokens[0] && map.kindOf(tokens[0]) === 'PASSWORD')) {
      return fail('password fields accept only a password placeholder');
    }
  } else if (tokens.some((t) => map.kindOf(t) === 'PASSWORD')) {
    return fail('password placeholder into a non-password field');
  }

  const resolved = map.resolve(text);
  if (el.sensitiveKind === 'EMAIL' && !EMAIL_FULL.test(resolved.trim())) return fail('value is not an email address');
  if (el.sensitiveKind === 'PHONE' && !isPhone(resolved)) return fail('value is not a phone number');
  if (el.type === 'number' && !/^-?\d+(\.\d+)?$/.test(resolved.trim())) return fail('value is not a number');
  if (el.tag === 'select' || (el.type === 'combobox' && el.options?.length)) {
    const want = resolved.trim().toLowerCase();
    if (!el.options.some((o) => o.toLowerCase() === want || (want && o.toLowerCase().includes(want)))) {
      return fail('no such option in dropdown');
    }
  }
  return { ok: true, resolved, element: el };
}
