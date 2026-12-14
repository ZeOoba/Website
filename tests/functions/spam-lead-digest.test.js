'use strict';
/**
 * spam-lead-digest.mjs (scheduled, V2): one daily mail to Gabriel listing what Netlify's spam filter held on the
 * lead forms other than the lease application, which spam-application-alert.mjs covers.
 *
 * The rules under test: every held lead since the last summary is listed once, nothing is dropped when a run
 * fails (the next one catches up), and a day with nothing held sends nothing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let modPromise;
const load = () => (modPromise ||= import(pathToFileURL(path.join(__dirname, '..', '..', 'netlify', 'functions', 'spam-lead-digest.mjs')).href));

const NOW = Date.parse('2026-12-15T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NAMES = ['contact', 'leasing-inquiry', 'listing-inquiry', 'owner-submission-intake', 'chat-lead', 'checklist-download', 'broker-submission-intake'];
const ALL = [...NAMES, 'commercial-lease-application', 'pipeline-failures'].map((name) => ({ id: `id-${name}`, name }));

const lead = (id, ageMs = HOUR, data = {}) => ({
  id, created_at: new Date(NOW - ageMs).toISOString(),
  data: { name: 'Pat Example', email: 'pat@example.com', phone: '(555) 555-0100', message: 'Need 4,000 SF of flex space', ...data },
});

function fakeStore({ readFails = false, writeFails = false, claimUnproven = false, badReads = [], badWrites = [] } = {}) {
  const data = new Map();
  return {
    data,
    storeFactory: () => ({
      async get(key) { if (readFails === 'hangs') return new Promise(() => {}); if (readFails || badReads.includes(key)) throw new Error('blobs down'); return data.has(key) ? data.get(key) : null; },
      async set(key, body, opts = {}) {
        if (badWrites.includes(key)) throw new Error('blobs down');
        if (writeFails) return { modified: true, etag: '' };
        if (opts.onlyIfNew && data.has(key)) return { modified: false };
        if (opts.onlyIfNew && claimUnproven) return { modified: true, etag: '' };
        data.set(key, body);
        return { modified: true, etag: '"e1"' };
      },
      async delete(key) { data.delete(key); },
    }),
  };
}

/** `held` maps a form name to its spam list. */
function harness({ held = {}, forms = ALL, status = 200, failing = [], rejected = [], elapsedMs = 0, store = fakeStore(), mailFails = false, token = 'tok', at = NOW } = {}) {
  const mails = [];
  const calls = [];
  return {
    mails, calls, store,
    async run() {
      const { runSpamDigest } = await load();
      const prev = process.env.FORMS_SPAM_READ_TOKEN;
      if (token === null) delete process.env.FORMS_SPAM_READ_TOKEN; else process.env.FORMS_SPAM_READ_TOKEN = token;
      try {
        return await runSpamDigest({
          now: () => at + (calls.length ? elapsedMs : 0), storeTimeoutMs: 20, claimTimeoutMs: 200, storeFactory: store.storeFactory,
          sendMailImpl: async (mail, options) => { assert.ok(options.signal instanceof AbortSignal); if (mailFails) throw new Error('graph down'); mails.push(mail); },
          fetchImpl: async (u, init) => {
            new Headers(init.headers);
            assert.ok(init.signal instanceof AbortSignal);
            calls.push(String(u));
            const { pathname, searchParams } = new URL(u);
            if (/\/sites\/[^/]+\/forms$/.test(pathname)) return new Response(JSON.stringify(forms), { status });
            const name = pathname.match(/\/forms\/id-([^/]+)\/submissions$/)[1];
            if (rejected.includes(name)) return new Response('{}', { status: 403 });
            if (failing.includes(name)) return new Response('{}', { status: 503 });
            const size = Number(searchParams.get('per_page'));
            const start = (Number(searchParams.get('page')) - 1) * size;
            return new Response(JSON.stringify((held[name] || []).slice(start, start + size)), { status });
          },
        });
      } finally { if (prev === undefined) delete process.env.FORMS_SPAM_READ_TOKEN; else process.env.FORMS_SPAM_READ_TOKEN = prev; }
    },
  };
}

test('one mail to Gabriel lists what was held on every lead form, grouped, with each review link', async () => {
  const held = Object.fromEntries(NAMES.map((n, i) => [n, [lead(`s${i}`, HOUR, { name: `Person ${i}` })]]));
  const h = harness({ held });
  assert.deepEqual(await h.run(), { ok: true, listed: 7 });
  assert.equal(h.mails.length, 1);
  const { to, subject, html } = h.mails[0];
  assert.deepEqual(to, ['ggoldberg@oxfordra.net']);
  assert.match(subject, /^7 website leads held as spam/);
  NAMES.forEach((n, i) => { assert.ok(html.includes(`Person ${i}`)); assert.ok(html.includes(`forms/id-${n}?filter=spam`)); });
  for (const s of ['pat@example.com', '(555) 555-0100', 'Need 4,000 SF', 'Dec 15, 2026', 'Mark as verified']) assert.ok(html.includes(s), `missing ${s}`);
});

test('leaves the lease application and the internal forms alone', async () => {
  const h = harness({ held: { contact: [lead('a')] } });
  await h.run();
  assert.ok(h.calls.every((c) => !/commercial-lease-application|pipeline-failures/.test(c)));
});

test('nothing held: no mail, and the day is done', async () => {
  const store = fakeStore();
  assert.deepEqual(await harness({ store }).run(), { ok: true, listed: 0 });
  const later = harness({ store, held: { contact: [lead('a', -30 * MIN)] }, at: NOW + HOUR });
  assert.deepEqual(await later.run(), { ok: true, skipped: true });
  assert.equal(later.mails.length, 0);
});

test('each lead is listed once across days', async () => {
  const store = fakeStore();
  const held = { contact: [lead('a')] };
  await harness({ held, store }).run();
  const next = harness({ store, at: NOW + DAY, held: { contact: [lead('b', -HOUR, { name: 'Sam New' }), lead('a')] } });
  assert.deepEqual(await next.run(), { ok: true, listed: 1 });
  assert.match(next.mails[0].html, /Sam New/);
  assert.doesNotMatch(next.mails[0].html, /Pat Example/);
});

test('a lead held while the summary is being built is in the next one, not lost', async () => {
  const store = fakeStore();
  const held = { contact: [lead('edge', 0, { name: 'Sam Edge' })] };
  const today = harness({ held, store });
  await today.run();
  const tomorrow = harness({ held, store, at: NOW + DAY });
  await tomorrow.run();
  assert.equal([...today.mails, ...tomorrow.mails].filter((m) => m.html.includes('Sam Edge')).length, 1);
});

for (const [name, over] of [['the mail fails', { mailFails: true }], ['the API fails', { status: 503 }], ['the store is down', { store: 'down' }]]) {
  test(`${name}: the next run lists everything`, async () => {
    const store = fakeStore();
    await harness({ store, at: NOW - DAY }).run();
    const bad = harness({ held: { contact: [lead('a')] }, ...over, store: over.store ? fakeStore({ readFails: true }) : store });
    assert.equal((await bad.run()).ok, false);
    assert.equal(bad.mails.length, 0);
    const retry = harness({ held: { contact: [lead('a')] }, store, at: NOW + HOUR });
    assert.deepEqual(await retry.run(), { ok: true, listed: 1 });
  });
}

for (const opts of [{ writeFails: true }, { readFails: 'hangs' }]) {
  test(`a store that cannot remember (${JSON.stringify(opts)}) sends nothing rather than repeating`, async () => {
    const h = harness({ held: { contact: [lead('a')] }, store: fakeStore(opts) });
    assert.equal((await h.run()).ok, false);
    assert.equal(h.mails.length, 0);
  });
}

test('one form failing does not hold back the others, and it is caught up later', async () => {
  const store = fakeStore();
  const held = { contact: [lead('a')], 'chat-lead': [lead('b', HOUR, { name: 'Sam Chat' })] };
  const first = harness({ held, store, failing: ['chat-lead'] });
  assert.equal((await first.run()).listed, 1);
  assert.match(first.mails[0].html, /Pat Example/);
  const retry = harness({ held, store, at: NOW + HOUR });
  assert.equal((await retry.run()).listed, 1);
  assert.match(retry.mails[0].html, /Sam Chat/);
  assert.doesNotMatch(retry.mails[0].html, /Pat Example/);
});

test('one form failing for days is reported by name once a day, while the rest still arrive', async () => {
  const store = fakeStore();
  await harness({ store }).run();
  for (const d of [1, 2]) await harness({ store, failing: ['chat-lead'], at: NOW + d * DAY - HOUR }).run();
  const h = harness({ store, failing: ['chat-lead'], at: NOW + 3 * DAY, held: { contact: [lead('a', -3 * DAY + HOUR)] } });
  await h.run();
  assert.equal(h.mails.length, 2);
  assert.match(h.mails[0].html, /Pat Example/);
  assert.match(h.mails[1].html, /Website chat/);
  assert.doesNotMatch(h.mails[1].html, /Contact/);
  const again = harness({ store, failing: ['chat-lead'], at: NOW + 3 * DAY + HOUR });
  await again.run();
  assert.equal(again.mails.length, 0);
});

test('a form gone from Netlify for a day loses nothing, and is mentioned once that day', async () => {
  const store = fakeStore();
  const held = { contact: [lead('a')] };
  const gone = { store, held, forms: ALL.filter((f) => f.name !== 'contact') };
  const first = harness(gone);
  await first.run();
  assert.match(first.mails[0].html, /not checked[\s\S]*contact/i);
  const retry = harness({ ...gone, at: NOW + HOUR });
  await retry.run();
  assert.equal(retry.mails.length, 0);
  const back = harness({ store, held, at: NOW + DAY });
  assert.equal((await back.run()).listed, 1);
  const stillGone = harness({ ...gone, held: {}, store: (() => { const s = fakeStore(); s.data.set('missing-noted', '2026-12-14'); return s; })() });
  await stillGone.run();
  assert.equal(stillGone.mails.length, 1, 'yesterday\'s mention does not silence today\'s');
});

test('the token rejected for one form only is reported at once, by name', async () => {
  const store = fakeStore();
  await harness({ store }).run(); // listed yesterday, so it is not overdue: only the refusal can trigger the notice
  const h = harness({ store, rejected: ['chat-lead'], at: NOW + DAY });
  await h.run();
  assert.equal(h.mails.length, 1);
  assert.match(h.mails[0].subject, /needs attention/);
  assert.match(h.mails[0].html, /Website chat[\s\S]*403/);
});

test('only the overdue forms are named in the notice', async () => {
  const store = fakeStore();
  await harness({ store }).run();
  store.data.set('through-contact', new Date(NOW - 3 * DAY).toISOString());
  const h = harness({ store, failing: ['contact', 'chat-lead'], at: NOW + DAY });
  await h.run();
  assert.match(h.mails[0].html, /Contact/);
  assert.doesNotMatch(h.mails[0].html, /Website chat/);
});

test('one unreadable progress record holds back only its own form', async () => {
  const held = { contact: [lead('a')], 'chat-lead': [lead('b', HOUR, { name: 'Sam Chat' })] };
  const h = harness({ held, store: fakeStore({ badReads: ['through-chat-lead'] }) });
  await h.run();
  assert.equal(h.mails.length, 1);
  assert.match(h.mails[0].html, /Pat Example/);
  assert.doesNotMatch(h.mails[0].html, /Sam Chat/);
});

test('one failed progress write does not stop the others', async () => {
  const h = harness({ held: { contact: [lead('a')] }, store: fakeStore({ badWrites: ['through-contact'] }) });
  await h.run();
  assert.ok(h.store.data.has('through-chat-lead'));
});

for (const [name, opts, label] of [
  ['storage down', { readFails: true }, /any form/],
  ['storage that cannot write', { writeFails: true }, /any form/],
  ['one unreadable record', { badReads: ['through-chat-lead'] }, /Website chat/],
]) {
  test(`${name} is mailed by the last run of the morning only`, async () => {
    const mails = [];
    for (const h of [0, 1, 2]) { const r = harness({ store: fakeStore(opts), at: NOW + h * HOUR }); await r.run(); mails.push(r.mails.length); }
    assert.deepEqual(mails, [0, 0, 1]);
    const last = harness({ store: fakeStore(opts), at: NOW + 2 * HOUR });
    await last.run();
    assert.match(last.mails[0].subject, /needs attention/);
    assert.match(last.mails[0].html, label);
    assert.deepEqual(last.mails[0].to, ['ggoldberg@oxfordra.net']);
  });
}

test('a form that uses up the whole API deadline can still be reported', async () => {
  const h = harness({ failing: ['chat-lead'], elapsedMs: 14_900 });
  await h.run();
  assert.equal(h.mails.length, 1);
});

test('the notice gives each failing form its own reason', async () => {
  const h = harness({ failing: ['contact'], rejected: ['chat-lead'] });
  await h.run();
  assert.match(h.mails[0].html, /Contact[^<]*503/);
  assert.match(h.mails[0].html, /Website chat[^<]*403/);
});

test('a failing form does not hide an unreadable progress record', async () => {
  const h = harness({ failing: ['contact'], store: fakeStore({ badReads: ['through-chat-lead'] }), at: NOW + 2 * HOUR });
  await h.run();
  assert.equal(h.mails.length, 2);
  assert.match(h.mails[0].html, /Contact/);
  assert.match(h.mails[1].html, /storage did not answer[\s\S]*Website chat/);
});

test('a last run that starts late still sends the storage notice', async () => {
  const h = harness({ store: fakeStore({ readFails: true }), at: NOW + 3 * HOUR + MIN });
  await h.run();
  assert.equal(h.mails.length, 1);
});

test('a run already near the platform limit does not start the storage notice', async () => {
  const opts = { badReads: ['through-chat-lead'] };
  const slow = harness({ store: fakeStore(opts), at: NOW + 2 * HOUR, elapsedMs: 23_000 });
  await slow.run();
  assert.equal(slow.mails.length, 0);
});

test('a slow run that mailed the list leaves the failure notice to the next one', async () => {
  const store = fakeStore();
  const slow = harness({ store, failing: ['chat-lead'], held: { contact: [lead('a')] }, elapsedMs: 16_000 });
  await slow.run();
  assert.equal(slow.mails.length, 1);
  const next = harness({ store, failing: ['chat-lead'], at: NOW + HOUR });
  await next.run();
  assert.match(next.mails[0].subject, /needs attention/);
});

test('a failure notice that could not be mailed is retried, and an unproven claim sends nothing', async () => {
  const store = fakeStore();
  await harness({ store, status: 503, mailFails: true }).run();
  const retry = harness({ store, status: 503, at: NOW + HOUR });
  await retry.run();
  assert.equal(retry.mails.length, 1);
  const unproven = harness({ store: fakeStore({ claimUnproven: true }), status: 503 });
  await unproven.run();
  assert.equal(unproven.mails.length, 0);
});

test('a submission the API lists a few minutes late is still caught', async () => {
  const store = fakeStore();
  await harness({ store }).run();
  const next = harness({ store, at: NOW + DAY, held: { contact: [lead('late', 3 * MIN)] } });
  assert.equal((await next.run()).listed, 1);
});

test('a list sent on the last retry does not skip the next morning', async () => {
  const store = fakeStore();
  await harness({ store, at: NOW + 2 * HOUR }).run();
  assert.equal((await harness({ store, at: NOW + DAY }).run()).skipped, undefined);
});

test('a seller lead shows the property', async () => {
  const h = harness({ held: { 'owner-submission-intake': [lead('a', HOUR, { 'property-address': '1 Example Road' })] } });
  await h.run();
  assert.match(h.mails[0].html, /1 Example Road/);
});

test('the first summary goes back two weeks and no further', async () => {
  const h = harness({ held: { contact: [lead('a', 13 * DAY), lead('old', 15 * DAY)] } });
  assert.equal((await h.run()).listed, 1);
});

test('a flood is counted in full and the mail stays readable', async () => {
  const h = harness({ held: { contact: Array.from({ length: 80 }, (_, i) => lead(`s${i}`)) } });
  assert.equal((await h.run()).listed, 80);
  assert.equal(h.mails[0].html.match(/pat@example\.com/g).length, 50);
  assert.match(h.mails[0].html, /30 more[\s\S]*not be listed again/);
});

test('more held than it reads is said in the mail', async () => {
  const h = harness({ held: { contact: Array.from({ length: 400 }, (_, i) => lead(`s${i}`)) } });
  await h.run();
  assert.match(h.mails[0].html, /too many to read[\s\S]*by hand/i);
});

test('a lead form that vanished from Netlify is named, not skipped in silence', async () => {
  const h = harness({ forms: ALL.filter((f) => f.name !== 'contact') });
  await h.run();
  assert.match(h.mails[0].html, /not checked[\s\S]*contact/i);
});

test('junk cannot put markup or clickable links in the mail', async () => {
  const h = harness({ held: { contact: [lead('a', HOUR, { name: '<img src=y>\r\nBcc: x', message: 'Buy now https://bad.example/a?b and www.bad.example or bad.example/x <script>1</script>' })] } });
  await h.run();
  const { html, subject } = h.mails[0];
  assert.doesNotMatch(html, /<img|<script|bad\.example/);
  assert.doesNotMatch(subject, /[\r\n]/);
});

test('links are disarmed in every field, and ordinary wording survives', async () => {
  const h = harness({ held: { contact: [
    lead('a', HOUR, { name: 'evil.example', email: 'x.example?a=1<i>', phone: 'evil.example<b>', message: 'see evil.example?x=1 or mailto:x@evil.example' }),
    lead('b', HOUR, { message: 'Budget is $8.50/SF NNN, 12.5/1000 parking, approx. 4,000 SF' }),
  ] } });
  await h.run();
  const { html } = h.mails[0];
  assert.doesNotMatch(html, /evil\.example|x\.example|mailto:|<i>|<b>(?!P|Mark|Contact|evil)/);
  assert.ok(html.includes('Budget is $8.50/SF NNN, 12.5/1000 parking, approx. 4,000 SF'));
  assert.ok(html.includes('pat@example.com'));
});

test('a dead token is left to the lease alert, which reports it the same day', async () => {
  const h = harness({ token: null });
  assert.equal((await h.run()).ok, false);
  assert.equal(h.mails.length, 0);
});

test('two days without a summary is reported to Gabriel, once a day', async () => {
  const store = fakeStore();
  await harness({ store, at: NOW }).run();
  const oneDay = harness({ store, status: 503, at: NOW + DAY });
  await oneDay.run();
  assert.equal(oneDay.mails.length, 0);
  const mails = [];
  for (const h of [0, HOUR, 2 * HOUR]) { const r = harness({ store, status: 503, at: NOW + 2 * DAY + h }); await r.run(); mails.push(...r.mails); }
  assert.equal(mails.length, 1);
  assert.match(mails[0].subject, /needs attention/);
});

test('a malformed token never reaches the mail, the store or the log', async () => {
  const logged = [];
  const original = console.error;
  console.error = (...a) => logged.push(a.join(' '));
  const h = harness({ token: 'nfp_SECRET\nX' });
  try { await h.run(); } finally { console.error = original; }
  assert.ok(logged.length > 0);
  assert.doesNotMatch(JSON.stringify([h.mails, [...h.store.data], logged]), /nfp_SECRET/);
});

test('runs in the morning with two retries, as a V2 scheduled function', async () => {
  const mod = await load();
  assert.equal(mod.config.schedule, '0 12,13,14 * * *');
  assert.equal(typeof mod.default, 'function');
  assert.equal(mod.handler, undefined);
});
