// Content script: runs inside the web page.
// 1. scan:    read the DOM, list interactive elements, run the DOM / regex / known-value detectors.
// 2. execute: perform one already-validated action (click, type, scroll).
// Raw values found here go back only to the side panel (same device). Nothing here talks to the server.
(() => {
  if (window.__pbaLoaded) return;
  window.__pbaLoaded = true;

  const INTERACTIVE = 'input, textarea, select, button, a[href], [role="button"], [role="checkbox"], [role="link"], [role="radio"], '
    + '[role="switch"], [role="combobox"], [role="option"], [role="menuitem"], [contenteditable="true"]';
  const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
  const PHONE_RE = /\+?\d[\d\s().-]{8,}\d/g;
  const FACE_HINT = /avatar|profile|photo|face|headshot|portrait|selfie|user-?pic/i;
  const SUBMIT_TEXT = /\b(submit|apply|send|pay|sign ?up|register|place order|confirm|finish)\b/i;
  const RISKY_TEXT = /\b(delete|withdraw|deactivate|buy|purchase|check ?out|transfer|close (my )?account|remove (my )?account|cancel (my |the )?(application|order|account|subscription))\b/i;
  const SKIP_TEXT_PARENTS = /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|OPTION|TEMPLATE)$/;
  // Element ids live only in the extension's isolated world. (A data-* attribute would let the page
  // copy an id onto another element and redirect our clicks or typing.)
  let nextId = 1;
  // A new page starts counting from 1 again. The side panel uses this to tell "field 5" here from "field 5" there.
  const docId = `${Date.now()}-${Math.random()}`;
  const idOf = new WeakMap();
  const elById = new Map();

  const isPhone = (s) => { const n = s.replace(/\D/g, '').length; return n >= 10 && n <= 13; };
  const rectOf = (r) => ({ x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
  const inViewport = (r) => r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;

  function isVisible(el) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    // Honeypots: fields hidden from people (aria-hidden, 1-pixel, or pushed far off the page) to catch bots.
    if (el.closest('[aria-hidden="true"]')) return false;
    if (r.width <= 1 && r.height <= 1) return false;
    if (r.right + scrollX < 0 || r.bottom + scrollY < 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0;
  }

  /**
   * What the user sees of a control. Many sites hide the real checkbox, radio or file input and show a styled label or
   * button instead. Text fields get no such exception: a hidden one is usually a trap for bots.
   */
  function shownAs(el) {
    if (isVisible(el)) return el;
    if (el.tagName !== 'INPUT' || !/^(checkbox|radio|file)$/.test(el.type) || el.closest('[aria-hidden="true"]') || (el.type !== 'file' && el.tabIndex < 0)) return null;
    return [...(el.labels || []), el.type === 'file' ? el.parentElement : null].find((x) => x && isVisible(x)) || null;
  }

  /** Text just before a field when no <label> is linked to it, e.g. <div>First name *</div><input>. */
  function nearbyText(el) {
    const pick = (n) => {
      for (let i = 0; n && i < 3; i++, n = n.previousElementSibling) {
        if (n.matches(INTERACTIVE) || n.querySelector(INTERACTIVE)) continue;
        const t = (n.innerText || '').trim();
        if (t && t.length < 120) return t;
      }
      return '';
    };
    return pick(el.previousElementSibling) || pick(el.parentElement?.previousElementSibling) || '';
  }

  function labelFor(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return aria.trim();
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ').trim();
      if (t) return t;
    }
    if (el.labels && el.labels.length) return el.labels[0].innerText.trim();
    const tag = el.tagName;
    if (tag === 'INPUT' && (el.type === 'submit' || el.type === 'button')) return el.value || '';
    if (tag === 'BUTTON' || tag === 'A' || el.getAttribute('role')) return (el.innerText || '').trim();
    return nearbyText(el) || el.placeholder || el.name || el.title || '';
  }

  /** Radios with no fieldset: the text above the block that holds all of them. */
  function questionAbove(el) {
    if (!el.name) return '';
    const all = [...(el.form || document).querySelectorAll(`input[type="radio"][name="${CSS.escape(el.name)}"]`)];
    if (all.length < 2) return '';
    let box = el.parentElement;
    while (box && !all.every((x) => box.contains(x))) box = box.parentElement;
    if (!box || box === document.body || box.tagName === 'FORM') return '';
    return nearbyText([...box.children].find((c) => c.contains(all[0])) || box);
  }

  /** Radio buttons say only "Yes"/"No": prefix the group's question (fieldset legend or radiogroup label). */
  function withGroupQuestion(el, label) {
    if (el.type !== 'radio' && el.getAttribute('role') !== 'radio') return label;
    const group = el.closest('fieldset, [role="radiogroup"]');
    const by = group?.getAttribute('aria-labelledby');
    const q = group?.querySelector('legend')?.innerText?.trim() || group?.getAttribute('aria-label')
      || (by && by.split(/\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ').trim()) || questionAbove(el);
    return q ? `${q} → ${label}` : label;
  }

  const isCustomCombo = (el) => el.getAttribute('role') === 'combobox' && !/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName);

  /** The option list of a custom dropdown, even while it is closed (aria-controls / aria-owns / next sibling). */
  function listboxOf(el) {
    const id = el.getAttribute('aria-controls') || el.getAttribute('aria-owns');
    const byId = id && document.getElementById(id);
    if (byId) return byId;
    const next = el.nextElementSibling;
    return next?.getAttribute('role') === 'listbox' ? next : null;
  }

  /** Choose an option in a custom dropdown: open it, wait for the options, click the matching one. */
  async function chooseCustomOption(el, value) {
    const want = String(value).trim().toLowerCase();
    if (el.getAttribute('aria-expanded') !== 'true') el.click();
    for (let i = 0; i < 15; i++) {
      const opts = [...document.querySelectorAll('[role="option"]')].filter(isVisible);
      const text = (o) => (o.innerText || o.textContent || '').trim().toLowerCase();
      const o = opts.find((x) => text(x) === want) || opts.find((x) => want && text(x).includes(want));
      if (o) { o.click(); return { ok: true }; }
      if (i === 14) return { ok: false, error: `no matching option; the options are: ${opts.map(text).slice(0, 15).join(', ')}` };
      await new Promise((r) => setTimeout(r, 100));
    }
    return { ok: false, error: 'no matching option' };
  }

  /** Common date spellings -> the YYYY-MM-DD a date input needs. Day-first, as used in India. */
  function toIsoDate(v) {
    const s = String(v).trim();
    let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
    if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
    if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return s;
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function fieldKind(el, label) {
    const t = (el.type || '').toLowerCase();
    const hint = `${label} ${el.name || ''} ${el.id || ''} ${el.autocomplete || ''}`.toLowerCase();
    if (t === 'password' || /password|passcode|\bpin\b/.test(hint)) return 'PASSWORD';
    if (t === 'email' || /e-?mail/.test(hint)) return 'EMAIL';
    if (t === 'tel' || /phone|mobile|\btel\b|contact number/.test(hint)) return 'PHONE';
    return null;
  }

  function isSubmit(el) {
    const tag = el.tagName;
    const t = (el.type || '').toLowerCase();
    if (tag === 'INPUT' && t === 'submit') return true;
    if (tag === 'BUTTON' && t === 'submit' && el.form) return true;
    const isButtonLike = tag === 'BUTTON' || tag === 'A' || el.getAttribute('role') === 'button';
    return isButtonLike && SUBMIT_TEXT.test(el.innerText || el.value || '');
  }

  /** Where a known value appears in a text, whatever its capital letters; short values only as whole words. */
  function positions(text, value) {
    const s = text.toLowerCase().length === text.length ? text.toLowerCase() : text;
    const v = value.toLowerCase();
    const isWord = (c) => !!c && /[\p{L}\p{N}]/u.test(c);
    const out = [];
    for (let i = s.indexOf(v); i >= 0; i = s.indexOf(v, i + v.length)) {
      if (v.length >= 5 || (!isWord(s[i - 1]) && !isWord(s[i + v.length]))) out.push(i);
    }
    return out;
  }

  function rangeRects(node, start, end) {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    return [...range.getClientRects()].filter(inViewport).map(rectOf);
  }

  function scan({ knownValues = [], detectors = {} }) {
    const elements = [];
    const findings = [];
    const known = knownValues.filter((k) => k.value && k.value.length >= 3);
    elById.clear(); // only elements from the latest scan can be targeted

    // --- Interactive elements + page-structure (DOM) rules ---
    document.querySelectorAll(INTERACTIVE).forEach((el) => {
      const shown = el.type === 'hidden' || el.disabled ? null : shownAs(el);
      if (!shown) return;
      let id = idOf.get(el);
      if (!id) { id = nextId++; idOf.set(el, id); }
      elById.set(id, el);
      const r = shown.getBoundingClientRect();
      const tag = el.tagName;
      const role = tag === 'INPUT' ? '' : el.getAttribute('role') || '';
      const choice = role === 'switch' ? 'checkbox' : /^(radio|checkbox)$/.test(role) ? role : ''; // not a real input, but acts like one
      // Cut generously here; the final cut happens AFTER masking (sanitize.js), so a value is never split in half.
      const label = withGroupQuestion(el, labelFor(el)).replace(/\s+/g, ' ').slice(0, 1000);
      const isFile = tag === 'INPUT' && el.type === 'file';
      // Checkboxes, radios and buttons are inputs too, but their value ("on", "Yes") is not user data: a box
      // labelled "Send me promotional emails" must not turn its value "on" into an email address.
      const isTextField = (tag === 'INPUT' && !isFile
        && !/^(checkbox|radio|submit|button|reset|image|range|color|hidden)$/.test(el.type)) || tag === 'TEXTAREA';
      const kind = isTextField ? fieldKind(el, label) : null;
      const d = {
        id,
        tag: tag.toLowerCase(),
        // Editable <div>s get type "contenteditable" so the validator allows typing into them.
        type: choice || (!isTextField && tag !== 'SELECT' && el.isContentEditable ? 'contenteditable' : (el.type || el.getAttribute('role') || '')).toLowerCase(),
        label,
        name: el.name || '',
        placeholder: el.placeholder || '',
        // Many sites mark required fields only with aria-required or a "*" at the end of the label (or of a radio
        // group's question), sometimes followed by a character counter such as "0/200".
        required: !!el.required || el.getAttribute('aria-required') === 'true'
          || (choice === 'radio' && el.closest('[role="radiogroup"]')?.getAttribute('aria-required') === 'true')
          || /\*\s*(\d+\s*\/\s*\d+\s*)?$/.test(label.split(' → ')[0]),
        isSubmit: isSubmit(el),
        risky: /^(BUTTON|A)$/.test(tag) || role === 'button' || /^(submit|button)$/.test(el.type) ? RISKY_TEXT.test(label) : false, // local only
        sensitiveKind: kind,
        inViewport: inViewport(r),
        rect: rectOf(r),
        // Local only (not sent): which form the element belongs to, for the "required fields empty" check.
        form: el.form ? [...document.forms].indexOf(el.form) : -1,
      };
      if (tag === 'A' && el.href) {
        // Local-only flag (not sent to the server): following this link leaves the current site.
        try { d.leavesSite = new URL(el.href).origin !== location.origin; } catch { d.leavesSite = true; }
      }
      if (el.maxLength > 0) d.maxLength = el.maxLength;
      if (isCustomCombo(el)) {
        d.value = (el.innerText || '').trim().slice(0, 200); // custom dropdown: shows its current choice
        d.expanded = el.getAttribute('aria-expanded') === 'true';
        const lb = listboxOf(el);
        if (lb) {
          d.options = [...lb.querySelectorAll('[role="option"]')].slice(0, 40).map((o) => (o.innerText || o.textContent || '').trim());
          d.filled = d.options.includes(d.value);
        }
      }
      if (isFile) {
        // Never send el.value: it is "C:\fakepath\<file name>", and file names often contain the user's name.
        d.filled = el.files.length > 0;
        d.accept = (el.accept || '').slice(0, 100);
      } else if (tag === 'SELECT') {
        d.options = [...el.options].slice(0, 400).map((o) => o.text.trim());
        d.value = el.selectedIndex >= 0 ? el.options[el.selectedIndex].text.trim() : '';
        d.filled = el.selectedIndex > 0 || (el.selectedIndex === 0 && el.value !== '');
      } else if (choice) {
        d.checked = el.getAttribute('aria-checked') === 'true';
        d.filled = choice === 'radio' ? !!el.closest('[role="radiogroup"]')?.querySelector('[role="radio"][aria-checked="true"]') || d.checked : d.checked;
      } else if (el.type === 'checkbox' || el.type === 'radio') {
        d.checked = el.checked;
        // A radio group counts as answered when any radio with the same name is chosen.
        d.filled = el.type === 'radio' && el.name
          ? !!(el.form || document).querySelector(`input[type="radio"][name="${CSS.escape(el.name)}"]:checked`)
          : el.checked;
      } else if (isTextField) {
        d.value = el.value;
        d.filled = el.value.length > 0;
      }
      elements.push(d);

      if (!isTextField || !el.value) return;
      if (detectors.dom && kind) {
        findings.push({ kind, value: el.value, source: 'dom', rects: [d.rect], elementId: d.id });
      }
      if (detectors.regex) {
        for (const m of el.value.matchAll(EMAIL_RE)) findings.push({ kind: 'EMAIL', value: m[0], source: 'regex', rects: [d.rect], elementId: d.id });
        for (const m of el.value.matchAll(PHONE_RE)) if (isPhone(m[0])) findings.push({ kind: 'PHONE', value: m[0].trim(), source: 'regex', rects: [d.rect], elementId: d.id });
      }
      if (detectors.known) {
        for (const k of known) if (positions(el.value, k.value).length) findings.push({ kind: k.kind, value: k.value, source: 'known', rects: [d.rect], elementId: d.id });
      }
    });

    // --- Images that look like profile photos (DOM heuristic; the vision detector runs in the side panel) ---
    if (detectors.dom) {
      document.querySelectorAll('img, video, canvas, [role="img"]').forEach((el) => {
        if (!isVisible(el)) return;
        const r = el.getBoundingClientRect();
        if (r.width < 24 || r.height < 24 || !inViewport(r)) return;
        const hint = `${el.getAttribute('alt') || ''} ${el.getAttribute('src') || ''} ${el.getAttribute('class') || ''} ${el.id || ''} ${el.getAttribute('aria-label') || ''}`;
        if (FACE_HINT.test(hint)) findings.push({ kind: 'FACE', value: null, source: 'dom', rects: [rectOf(r)] });
      });
    }

    // --- Text on the page: regex patterns + known profile values ---
    if (detectors.regex || detectors.known) {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
        acceptNode(n) {
          const p = n.parentElement;
          if (!p || SKIP_TEXT_PARENTS.test(p.tagName)) return NodeFilter.FILTER_REJECT;
          return n.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        },
      });
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const s = node.nodeValue;
        if (detectors.regex) {
          for (const m of s.matchAll(EMAIL_RE)) {
            findings.push({ kind: 'EMAIL', value: m[0], source: 'regex', rects: rangeRects(node, m.index, m.index + m[0].length) });
          }
          for (const m of s.matchAll(PHONE_RE)) {
            if (!isPhone(m[0])) continue;
            const v = m[0].trim();
            const start = m.index + m[0].indexOf(v);
            findings.push({ kind: 'PHONE', value: v, source: 'regex', rects: rangeRects(node, start, start + v.length) });
          }
        }
        if (detectors.known) {
          for (const k of known) {
            for (const i of positions(s, k.value)) {
              findings.push({ kind: k.kind, value: k.value, source: 'known', rects: rangeRects(node, i, i + k.value.length) });
            }
          }
        }
      }
    }

    return {
      docId,
      url: location.href,
      title: document.title,
      viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
      scrollY: Math.round(scrollY),
      pageHeight: document.documentElement.scrollHeight,
      text: (document.body.innerText || '').slice(0, 20000), // final 6000-char cut happens after masking

      elements,
      findings,
    };
  }

  function flash(el) {
    const prev = el.style.outline;
    el.style.outline = '3px solid #f59e0b';
    setTimeout(() => { el.style.outline = prev; }, 900);
  }

  function setNativeValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /** Search-as-you-type fields (city, college, skills) count only once a suggestion is picked. No suggestion: keep the text. */
  async function pickSuggestion(el, text) {
    const want = text.trim().toLowerCase();
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const id = el.getAttribute('aria-controls') || el.getAttribute('aria-owns');
      const box = (id && document.getElementById(id)) || document;
      const opts = [...box.querySelectorAll('[role="option"]')].filter(isVisible);
      const name = (o) => (o.innerText || '').trim().toLowerCase();
      const o = opts.find((x) => name(x) === want) || opts.find((x) => name(x).startsWith(want));
      if (o) { o.click(); return; }
    }
  }

  async function execute({ action, elementId, value, direction }) {
    if (action === 'scroll') {
      window.scrollBy({ top: (direction === 'up' ? -1 : 1) * innerHeight * 0.8, behavior: 'instant' });
      return { ok: true };
    }
    const el = elById.get(Number(elementId));
    if (!el || !el.isConnected) return { ok: false, error: 'element not found' };
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    flash(el);

    if (action === 'click') {
      el.focus?.();
      el.click();
      return { ok: true };
    }
    if (action === 'type') {
      el.focus?.();
      if (isCustomCombo(el)) return chooseCustomOption(el, value);
      if (el.tagName === 'SELECT') {
        const want = String(value).trim().toLowerCase();
        const opts = [...el.options];
        const opt = opts.find((o) => o.text.trim().toLowerCase() === want)
          || opts.find((o) => o.value.toLowerCase() === want)
          || opts.find((o) => want && o.text.toLowerCase().includes(want));
        if (!opt) return { ok: false, error: 'no matching option' };
        el.value = opt.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true };
      }
      if (el.isContentEditable) {
        el.textContent = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return { ok: true };
      }
      const text = el.type === 'date' ? toIsoDate(value) : String(value);
      // Setting .value from a script ignores maxlength, so the page would reject it later: refuse here instead.
      if (el.maxLength > 0 && text.length > el.maxLength) {
        return { ok: false, error: `text is ${text.length} characters; this field allows at most ${el.maxLength}` };
      }
      setNativeValue(el, text);
      if (el.getAttribute('role') === 'combobox' || /^(list|both)$/.test(el.getAttribute('aria-autocomplete') || '')) {
        await pickSuggestion(el, text);
        return { ok: true };
      }
      // Some fields reject or shorten input (number fields, date fields, script-controlled inputs).
      const norm = (s) => String(s).replace(/\r\n/g, '\n');
      if (norm(el.value) !== norm(text)) return { ok: false, error: 'field did not accept the value' }; // never echo the value
      return { ok: true };
    }
    if (action === 'upload') {
      // value = { name, type, base64 }: the user's own file, attached locally. It never goes to the server.
      if (el.type !== 'file') return { ok: false, error: 'not a file input' };
      if (!value?.base64) return { ok: false, error: 'no file given' };
      const bytes = Uint8Array.from(atob(value.base64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], value.name, { type: value.type || 'application/octet-stream' }));
      el.files = dt.files;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return el.files.length === 1 ? { ok: true } : { ok: false, error: 'the page did not accept the file' };
    }
    return { ok: false, error: 'unknown action' };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    try {
      if (msg?.type === 'pba.scan') sendResponse({ ok: true, data: scan(msg) });
      else if (msg?.type === 'pba.execute') {
        // execute is async (custom dropdowns wait for their options); keep the channel open for the answer.
        execute(msg.action).then(sendResponse, (err) => sendResponse({ ok: false, error: String(err) }));
        return true;
      } else return false;
    } catch (err) {
      sendResponse({ ok: false, error: String(err) });
    }
    return false;
  });
})();
