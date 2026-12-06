// Unit tests for the on-device privacy logic. Run from extension/:  node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PlaceholderMap } from '../lib/placeholders.js';
import { buildSanitizer, buildPagePayload, findingsInText } from '../lib/sanitize.js';
import { validateAction } from '../lib/validate.js';

const PROFILE = { NAME: 'Riya Sharma', EMAIL: 'riya.sharma.demo@example.com', PHONE: '+91 90000 12345', PASSWORD: 'Demo#Pass2026' };

function setup() {
  const map = new PlaceholderMap();
  for (const [k, v] of Object.entries(PROFILE)) map.tokenFor(k, v);
  return map;
}

function el(id, extra) {
  return { id, tag: 'input', type: 'text', label: '', name: '', placeholder: '', required: false, isSubmit: false, inViewport: true, filled: false, value: '', ...extra };
}

const SCAN = {
  url: 'http://127.0.0.1:5500/?ref=riya.sharma.demo@example.com',
  title: 'Apply',
  viewport: { w: 1280, h: 800 },
  scrollY: 0,
  pageHeight: 1400,
  text: 'Signed in as Riya Sharma (riya.sharma.demo@example.com). Contact arjun.rao.hr@novatech.example or +91 80 4567 8910.',
  elements: [
    el(1, { label: 'Full name', value: 'Riya Sharma', filled: true }),
    el(2, { type: 'email', label: 'Email address', sensitiveKind: 'EMAIL' }),
    el(3, { type: 'tel', label: 'Phone number', sensitiveKind: 'PHONE' }),
    el(4, { tag: 'select', type: 'select-one', label: 'Position', options: ['Choose', 'Junior ML Engineer'], value: 'Choose' }),
    el(6, { type: 'password', label: 'Create a password', sensitiveKind: 'PASSWORD', value: 'Demo#Pass2026', filled: true }),
    el(9, { type: 'checkbox', label: 'I agree', checked: false }),
    el(10, { tag: 'button', type: 'submit', label: 'Submit application', isSubmit: true }),
    el(11, { tag: 'a', type: '', label: 'Partner site', leavesSite: true }),
  ],
  findings: [
    { kind: 'NAME', value: 'Riya Sharma', source: 'known', rects: [] },
    { kind: 'EMAIL', value: 'riya.sharma.demo@example.com', source: 'regex', rects: [] },
    { kind: 'EMAIL', value: 'arjun.rao.hr@novatech.example', source: 'regex', rects: [] },
    { kind: 'PHONE', value: '+91 80 4567 8910', source: 'regex', rects: [] },
    { kind: 'PASSWORD', value: 'Demo#Pass2026', source: 'dom', rects: [] },
  ],
};

test('placeholders are stable and normalised', () => {
  const map = setup();
  assert.equal(map.tokenFor('EMAIL', 'RIYA.SHARMA.DEMO@example.com'), '{EMAIL_1}');
  assert.equal(map.tokenFor('PHONE', '9000012345'), '{PHONE_1}');
  assert.equal(map.tokenFor('EMAIL', 'other@example.com'), '{EMAIL_2}');
  assert.equal(map.resolve('mail {EMAIL_1}'), 'mail riya.sharma.demo@example.com');
  assert.deepEqual(map.unknownTokens('{EMAIL_1} {PHONE_7}'), ['{PHONE_7}']);
});

test('masked payload contains none of the planted values', () => {
  const map = setup();
  const page = buildPagePayload(SCAN, buildSanitizer(map, SCAN.findings), true);
  const sent = JSON.stringify(page);
  for (const v of [...Object.values(PROFILE), 'arjun.rao.hr@novatech.example', '+91 80 4567 8910']) {
    assert.ok(!sent.includes(v), `leaked: ${v}`);
  }
  assert.ok(sent.includes('{EMAIL_1}') && sent.includes('{NAME_1}'));
  assert.equal(page.elements.find((e) => e.id === 6).value, '');
  assert.ok(!('leavesSite' in page.elements.find((e) => e.id === 11)), 'local-only flag must not be sent');
});

test('raw baseline payload is unmodified', () => {
  const page = buildPagePayload(SCAN, (s) => s, false);
  assert.ok(JSON.stringify(page).includes('riya.sharma.demo@example.com'));
});

test('validator accepts sensible actions', () => {
  const map = setup();
  assert.equal(validateAction({ action: 'type', element_id: 2, text: '{EMAIL_1}' }, SCAN, map).resolved, PROFILE.EMAIL);
  assert.equal(validateAction({ action: 'type', element_id: 6, text: '{PASSWORD_1}' }, SCAN, map).resolved, PROFILE.PASSWORD);
  assert.ok(validateAction({ action: 'type', element_id: 4, text: 'Junior ML Engineer' }, SCAN, map).ok);
  assert.ok(validateAction({ action: 'click', element_id: 9 }, SCAN, map).ok);
  assert.equal(validateAction({ action: 'scroll', direction: 'sideways' }, SCAN, map).direction, 'down');
});

test('submit and off-site links need approval', () => {
  const map = setup();
  assert.equal(validateAction({ action: 'click', element_id: 10 }, SCAN, map).needsApproval, true);
  assert.equal(validateAction({ action: 'click', element_id: 11 }, SCAN, map).needsApproval, true);
  assert.equal(validateAction({ action: 'click', element_id: 9 }, SCAN, map).needsApproval, false);
});

test('validator blocks unsafe actions', () => {
  const map = setup();
  const cases = [
    [{ action: 'type', element_id: 6, text: 'hunter2' }, 'password fields accept only a password placeholder'],
    [{ action: 'type', element_id: 1, text: '{PASSWORD_1}' }, 'password placeholder into a non-password field'],
    [{ action: 'type', element_id: 2, text: '{PHONE_1}' }, 'value is not an email address'],
    [{ action: 'type', element_id: 3, text: '{NAME_1}' }, 'value is not a phone number'],
    [{ action: 'type', element_id: 1, text: '{EMAIL_9}' }, 'unknown placeholder'],
    [{ action: 'type', element_id: 99, text: 'x' }, 'target element does not exist'],
    [{ action: 'navigate', element_id: 1 }, 'action type not allowed'],
    [{ action: 'type', element_id: 4, text: 'CEO' }, 'no such option in dropdown'],
    [{ action: 'type', element_id: 9, text: 'yes' }, 'target is not a text field'],
    [{ action: 'type', element_id: 1, text: '   ' }, 'empty text'],
  ];
  for (const [action, reason] of cases) assert.deepEqual(validateAction(action, SCAN, map), { ok: false, reason });
});

test('sensitive values in the task text are masked even if not on the page', () => {
  const map = setup();
  const task = 'Apply using my phone +91 90000 12345 and cc boss.private@corp.example';
  const known = Object.entries(PROFILE).map(([kind, value]) => ({ kind, value }));
  const all = { dom: true, regex: true, known: true, vision: true };
  const clean = buildSanitizer(map, findingsInText(task, known, all))(task);
  assert.ok(!clean.includes('90000 12345') && !clean.includes('boss.private@corp.example'), clean);
  assert.ok(clean.includes('{PHONE_1}') && clean.includes('{EMAIL_2}'), clean);
  // detectors switched off (ablation): nothing is found
  assert.equal(findingsInText(task, known, { known: false, regex: false }).length, 0);
});

test('contenteditable targets are typeable', () => {
  const map = setup();
  const scan = { ...SCAN, elements: [...SCAN.elements, el(12, { tag: 'div', type: 'contenteditable', label: 'Message' })] };
  assert.ok(validateAction({ action: 'type', element_id: 12, text: 'Hello' }, scan, map).ok);
});

test('number fields only accept numbers', () => {
  const map = setup();
  const scan = { ...SCAN, elements: [...SCAN.elements, el(13, { type: 'number', label: 'Years of experience' })] };
  assert.ok(validateAction({ action: 'type', element_id: 13, text: '3' }, scan, map).ok);
  assert.deepEqual(validateAction({ action: 'type', element_id: 13, text: '3 years' }, scan, map), { ok: false, reason: 'value is not a number' });
});

test('long text is cut only after masking, so a value at the cut point is never half-sent', () => {
  const map = setup();
  const email = 'riya.sharma.demo@example.com';
  const text = 'x'.repeat(5990) + email; // the email straddles the 6000-character cut
  const scan = { ...SCAN, text, elements: [el(1, { label: 'y'.repeat(150) + email })] };
  const findings = [{ kind: 'EMAIL', value: email, source: 'regex', rects: [] }];
  const page = buildPagePayload(scan, buildSanitizer(map, findings), true);
  assert.ok(page.text.length <= 6000);
  assert.ok(page.text.endsWith('{EMAIL_1}'), 'the whole email was replaced before cutting');
  assert.ok(!page.text.includes('riya.sharma'), 'partial email leaked in text');
  assert.ok(!page.elements[0].label.includes('riya.sharma'), 'partial email leaked in label');
});

test('submit is refused while required fields of the same form are empty (ids only, no labels)', () => {
  const map = setup();
  const scan = {
    ...SCAN,
    elements: [
      el(1, { label: 'Riya Sharma confirm', type: 'password', required: true, filled: false, form: 0 }),
      el(2, { type: 'checkbox', label: 'I agree', required: true, filled: false, form: 0 }),
      el(3, { type: 'text', label: 'Search', required: true, filled: false, form: 1 }),
      el(10, { tag: 'button', type: 'submit', label: 'Submit', isSubmit: true, form: 0 }),
    ],
  };
  const r = validateAction({ action: 'click', element_id: 10 }, scan, map);
  assert.deepEqual(r, { ok: false, reason: 'required fields still empty: ids 1, 2' });
  scan.elements[0].filled = true; scan.elements[1].filled = true;
  assert.equal(validateAction({ action: 'click', element_id: 10 }, scan, map).needsApproval, true); // other form's field ignored
});

test('file inputs: only "upload", and it always needs approval', () => {
  const map = setup();
  const scan = { ...SCAN, elements: [el(5, { type: 'file', label: 'Resume', required: true }), el(1, { label: 'Name' })] };
  assert.equal(validateAction({ action: 'upload', element_id: 5 }, scan, map).needsApproval, true);
  assert.deepEqual(validateAction({ action: 'upload', element_id: 1 }, scan, map), { ok: false, reason: 'upload works only on a file input' });
  assert.deepEqual(validateAction({ action: 'click', element_id: 5 }, scan, map), { ok: false, reason: 'use "upload" for file inputs' });
  assert.deepEqual(validateAction({ action: 'type', element_id: 5, text: 'x' }, scan, map), { ok: false, reason: 'target is not a text field' });
});

test('vault: round trip, wrong passphrase, tampering, fresh IV, no plaintext at rest', async () => {
  const { createVault, openVault, seal, fromBase64, WrongPassphraseError } = await import('../lib/vault.js');
  const data = { profile: { ...PROFILE }, background: 'about me', resume: { name: 'cv.pdf', base64: 'JVBERi0=' } };
  const { record, key } = await createVault('correct horse battery', data, 1000); // few iterations: test speed only
  const stored = JSON.stringify(record);
  for (const v of [...Object.values(PROFILE), 'about me', 'cv.pdf']) assert.ok(!stored.includes(v), `plaintext at rest: ${v}`);
  assert.equal(record.kdf, 'PBKDF2-SHA256');

  const opened = await openVault(record, 'correct horse battery');
  assert.deepEqual(opened.data, data);
  await assert.rejects(openVault(record, 'wrong passphrase'), WrongPassphraseError);

  const ct = fromBase64(record.ct); ct[0] ^= 1; // flip one bit
  const { toBase64 } = await import('../lib/vault.js');
  await assert.rejects(openVault({ ...record, ct: toBase64(ct) }, 'correct horse battery'), WrongPassphraseError);

  const again = await seal(key, fromBase64(record.salt), record.iterations, data);
  assert.notEqual(again.iv, record.iv, 'IV must never be reused');
  assert.deepEqual((await openVault(again, 'correct horse battery')).data, data);
  await assert.rejects(createVault('short', data), /at least 8/);
});

test('quick-unlock PIN: wraps the vault key, wrong PIN fails, 4-6 digits only', async () => {
  const v = await import('../lib/vault.js');
  const data = { profile: { ...PROFILE }, background: '', resume: null };
  const { record, raw } = await v.createVault('correct horse battery', data, 1000);
  const wrap = await v.wrapKeyWithPin('4821', raw);
  assert.equal(wrap.triesLeft, v.PIN_MAX_TRIES);
  assert.ok(!JSON.stringify(wrap).includes(v.toBase64(raw)), 'raw key must not appear in the wrap');
  const back = await v.unwrapKeyWithPin('4821', wrap);
  assert.deepEqual((await v.openVaultWithRawKey(record, back)).data, data);
  await assert.rejects(v.unwrapKeyWithPin('4822', wrap), v.WrongPassphraseError);
  for (const bad of ['123', '1234567', 'abcd', '12 4']) await assert.rejects(v.wrapKeyWithPin(bad, raw), /4 to 6 digits/);
});

test('name matching: similar names match, different numbers never do', async () => {
  const { matchScore, bestDocumentFor } = await import('../lib/userdata.js');
  assert.equal(matchScore('10th list (PDF)', '10th Mark list'), 1);
  assert.ok(matchScore('SSC marks memo', '10th Mark list') >= 0.5);
  assert.ok(matchScore('Class X marksheet', '10th Mark list') >= 0.5);
  assert.equal(matchScore('12th marks', '10th Mark list'), 0);
  assert.equal(matchScore('University', 'College'), 1);
  const docs = new Map([['{FILE_1}', { name: 'Resume' }], ['{FILE_2}', { name: '10th Mark list' }]]);
  assert.equal(bestDocumentFor('Upload your CV', docs).token, '{FILE_1}');
  assert.equal(bestDocumentFor('10th list (PDF)', docs).token, '{FILE_2}');
  assert.equal(bestDocumentFor('Passport copy', docs), null);
});

test('user data: documents and private facts reach the model only as names + placeholders', async () => {
  const { buildUserData, normalizeSecrets } = await import('../lib/userdata.js');
  const map = new PlaceholderMap();
  const secrets = normalizeSecrets({
    profile: { fullName: 'Riya Sharma' },
    resume: { name: 'riya_cv.pdf', base64: 'QUJD', size: 3 }, // old format -> document "Resume"
    documents: [{ name: '10th Mark list', file: { name: 'marks.pdf', base64: 'REVG', size: 3 } }],
    custom: [{ name: 'Date of birth', value: '14-02-2001', private: true }, { name: 'College', value: 'Example Institute', private: false }],
  });
  const { userData, knownValues, docsByToken } = buildUserData(secrets, map, true);
  const sent = JSON.stringify(userData);
  for (const secret of ['Riya Sharma', 'riya_cv.pdf', 'marks.pdf', 'QUJD', 'REVG', '14-02-2001']) assert.ok(!sent.includes(secret), `sent: ${secret}`);
  assert.ok(sent.includes('Example Institute'), 'non-private fact is shared');
  assert.deepEqual(userData.filter((d) => d.kind === 'FILE').map((d) => d.field), ['Resume', '10th Mark list']);
  assert.equal(docsByToken.size, 2);
  assert.ok(knownValues.some((k) => k.value === '14-02-2001'), 'private fact is masked if it shows up on a page');
  // documents cannot be typed, only uploaded
  const scan = { ...SCAN, elements: [el(1, { label: 'Name' }), el(5, { type: 'file', label: '10th list' })] };
  const fileToken = userData.find((d) => d.field === '10th Mark list').placeholder;
  assert.deepEqual(validateAction({ action: 'type', element_id: 1, text: fileToken }, scan, map), { ok: false, reason: 'documents can only be attached with "upload"' });
  assert.equal(validateAction({ action: 'upload', element_id: 5, text: fileToken }, scan, map).docToken, fileToken);
  assert.equal(validateAction({ action: 'upload', element_id: 5, text: 'photo.jpg' }, scan, map).docToken, null);
  assert.ok(validateAction({ action: 'ask_user', element_id: 1, text: 'Expected salary?' }, scan, map).ok);
});

test('a saved answer is reused only for the same question and only if it fits the options', async () => {
  const { savedAnswer } = await import('../lib/agent.js');
  const custom = [{ name: 'Notice period', value: 'soon' }, { name: 'Notice period', value: '30 days' }];
  assert.equal(savedAnswer(custom, 'notice period', ['Immediate', '30 days']), '30 days');
  assert.equal(savedAnswer(custom, 'Notice period', ['Immediate', '60 days']), null);
  assert.equal(savedAnswer(custom, 'Expected CTC', []), null);
});

test('an invented placeholder is never typed', () => {
  const map = new PlaceholderMap();
  map.tokenFor('EMAIL', 'a@b.example');
  const scan = { elements: [el(1, { label: 'Expected annual CTC (INR) *', tag: 'input', type: 'text' })] };
  for (const text of ['{EXPECTED_ANNUAL_CTC_1} INR', '{salary}', '{EMAIL_9}']) {
    assert.equal(validateAction({ action: 'type', element_id: 1, text }, scan, map).ok, false, text);
  }
  assert.equal(validateAction({ action: 'type', element_id: 1, text: '{EMAIL_1}' }, scan, map).ok, true);
});

test('a private date is masked in its other spellings, and attached file names are masked', async () => {
  const { buildUserData, dateSpellings } = await import('../lib/userdata.js');
  assert.deepEqual(dateSpellings('14/02/2001'), ['2001-02-14', '14/02/2001', '14-02-2001', '14.02.2001']);
  assert.deepEqual(dateSpellings('2001-2-4'), ['2001-02-04', '04/02/2001', '04-02-2001', '04.02.2001']);
  assert.deepEqual(dateSpellings('B.Tech'), []);
  const secrets = { profile: {}, custom: [{ name: 'Date of birth', value: '14/02/2001', private: true }],
    documents: [{ name: 'Resume', file: { name: 'demo-resume.pdf', base64: 'AA==' } }] };
  const { knownValues } = buildUserData(secrets, new PlaceholderMap(), true);
  const values = knownValues.map((k) => k.value);
  assert.ok(values.includes('2001-02-14') && values.includes('14/02/2001') && values.includes('demo-resume.pdf'));
});

test('skipping a required field asks again with a reason; a wrong option asks again; optional is asked once', async () => {
  const { askUntilAnswered, askDetails, matchOption } = await import('../lib/agent.js');
  const run = async (replies, opts) => {
    const asked = [];
    const ui = { askUser: async (q) => { asked.push(q); return replies.shift() ?? null; } };
    return { result: await askUntilAnswered(ui, undefined, { question: 'Q', field: 'Q', options: [], required: true, ...opts }), asked };
  };
  let r = await run([null, { answer: '30 days' }], { options: ['Immediate', '30 days'] });
  assert.equal(r.result.answer, '30 days');
  assert.match(r.asked[1].note, /required to move to the next page/);
  assert.equal(r.asked[1].lastChance, true);
  r = await run([null, null]);
  assert.equal(r.result, null);
  assert.equal(r.asked.length, 2);
  r = await run([null], { required: false });
  assert.equal(r.asked.length, 1);
  r = await run([{ answer: 'news' }, { answer: 'a friend' }], { options: ['LinkedIn', 'A friend'] });
  assert.equal(r.result.answer, 'A friend');
  assert.match(r.asked[1].note, /choose one of/);
  assert.equal(matchOption('1', ['15 days', '10 days']), undefined);
  const d = askDetails({ id: 1, label: 'Notice period *', type: 'select-one', required: true, options: ['Select…', 'Immediate', '30 days'] }, { elements: [] });
  assert.deepEqual([d.question, d.options, d.required], ['Notice period', ['Immediate', '30 days'], true]);
});

test('private values are masked in any capitals, and in titles, options and addresses the page scan does not visit', () => {
  const map = setup();
  const known = [{ kind: 'NAME', value: 'Riya Sharma' }, { kind: 'EMAIL', value: PROFILE.EMAIL }];
  const clean = buildSanitizer(map, [], { knownValues: known, regex: true });
  const scan = { ...SCAN, findings: [], title: 'RIYA SHARMA - Careers', url: 'https://x.example/apply?user=secret#riya',
    text: 'hello riya sharma, write to boss@corp.example', elements: [el(1, { tag: 'select', label: 'Account', options: ['Riya sharma', 'Guest'] })] };
  const sent = JSON.stringify(buildPagePayload(scan, clean, true));
  assert.ok(!/riya|sharma|secret|corp\.example/i.test(sent), sent);
});

test('short values are masked only as whole words', () => {
  const clean = buildSanitizer(new PlaceholderMap(), [{ kind: 'EMAIL', value: 'on' }]);
  assert.equal(clean('Education is on'), 'Education is {EMAIL_1}');
});

test('buttons that are hard to undo need approval', () => {
  const scan = { elements: [el(1, { tag: 'button', type: 'button', label: 'Delete my account', risky: true }), el(2, { tag: 'button', type: 'button', label: 'Next' })] };
  assert.equal(validateAction({ action: 'click', element_id: 1 }, scan, new PlaceholderMap()).needsApproval, true);
  assert.equal(validateAction({ action: 'click', element_id: 2 }, scan, new PlaceholderMap()).needsApproval, false);
});

test('settings helpers: server address, same-name items, demo data, local sites', async () => {
  const { cleanServerUrl, upsertByName, demoDataIn, isLocalSite, DEFAULT_SECRETS } = await import('../lib/settings.js');
  assert.equal(cleanServerUrl(' http://127.0.0.1:8000/ '), 'http://127.0.0.1:8000');
  for (const bad of ['', '   ', 'hello', 'javascript:alert(1)']) assert.equal(cleanServerUrl(bad), null);
  const items = upsertByName([{ name: 'College', value: 'a' }, { name: 'Age', value: '1' }], { name: ' college ', value: 'b' });
  assert.deepEqual(items.map((i) => i.value), ['b', '1']);
  assert.equal(demoDataIn(DEFAULT_SECRETS).length, 6);
  assert.deepEqual(demoDataIn({ profile: { fullName: 'A', email: 'b@example.org' }, background: 'x', custom: [] }), []);
  assert.ok(isLocalSite('http://127.0.0.1:5500/hard/') && isLocalSite('http://localhost/'));
  assert.ok(!isLocalSite('https://localhost.example.com/') && !isLocalSite('https://jobs.example.com/'));
});

test('job titles are always the user\'s choice', async () => {
  const { isJobTitleField, mustAskJobTitle } = await import('../lib/agent.js');
  for (const label of ['Position', 'Current job title', 'Which role are you applying for? *', 'Designation']) {
    assert.ok(isJobTitleField({ tag: 'select', type: 'select-one', label }), label);
  }
  for (const label of ['Years of experience in this role', 'How did you hear about this position?', 'Why this role?', 'Full name']) {
    assert.ok(!isJobTitleField({ tag: 'input', type: 'text', label }), label);
  }
  assert.ok(!isJobTitleField({ tag: 'textarea', label: 'Tell us about your current role' }));
  const el = { tag: 'select', type: 'select-one', label: 'Position' };
  const type = { action: 'type', text: 'Junior ML Engineer' };
  assert.ok(isJobTitleField({ tag: 'button', type: 'combobox', label: 'Position' }));
  assert.ok(mustAskJobTitle({ action: 'click' }, { tag: 'button', type: 'combobox', label: 'Position' }, 'x'));
  assert.ok(mustAskJobTitle(type, el, 'Apply for this job.'));
  assert.ok(mustAskJobTitle({ action: 'type', text: '{INFO_1}' }, el, 'Apply for this job.')); // a saved one too
  assert.ok(!mustAskJobTitle(type, el, 'Apply for the junior ML engineer job'));
});
