'use strict';
/**
 * spam-application-alert.mjs (scheduled, V2): emails Gabriel and Eric when Netlify's spam filter holds a lease
 * application. Netlify runs no notification for spam, so on 2026-12-14 a real applicant sat unseen.
 *
 * The rules under test: a held application is mailed once, is never marked as mailed unless the mail went out,
 * and the check can't die quietly (a dead token or a missing form mails Gabriel, at most once a day).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let modPromise;
const load = () => (modPromise ||= import(pathToFileURL(path.join(__dirname, '..', '..', 'netlify', 'functions', 'spam-application-alert.mjs')).href));

const NOW = Date.parse('2026-12-14T17:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const FORM = { id: 'form1', name: 'commercial-lease-application' };

const held = (id, ageMs = 5 * MIN, data = {}) => ({
  id,
  created_at: new Date(NOW - ageMs).toISOString(),
  data: {
    'full-legal-name': 'Pat Example', 'business-name': 'Example Flooring', 'applicant-email': 'pat@example.com',
    'cell-phone': '(555) 555-0100', 'building-unit': '1 Example Road', 'required-sf': 'Under 2,000 SF',
    'intended-use': 'Storage', 'home-address': '9 Private Lane',
    'upload-credit-report': { url: 'https://files.example/credit.pdf' }, ...data,
  },
});

/** Create-only writes, plus switches for the failures that matter. */
function fakeStore({ readFails = false, writeFails = false } = {}) {
  const data = new Map();
  return {
    data,
    storeFactory: () => ({
      async get(key) { if (readFails) throw new Error('blobs down'); return data.has(key) ? data.get(key) : null; },
      async set(key, body, opts = {}) {
        if (writeFails) throw new Error('blobs down');
        if (opts.onlyIfNew && data.has(key)) return { modified: false };
        data.set(key, body);
        return { modified: true, etag: '"e1"' };
      },
      async delete(key) { data.delete(key); },
    }),
  };
}

function harness({ spam = [], forms = [FORM], formsStatus = 200, spamStatus = 200, store = fakeStore(), mailFails = false, token = 'tok', at = NOW } = {}) {
  const mails = [];
  const calls = [];
  return {
    mails, calls, store,
    async run() {
      const { runSpamAlert } = await load();
      const prev = process.env.FORMS_SPAM_READ_TOKEN;
      if (token === undefined || token === null) delete process.env.FORMS_SPAM_READ_TOKEN; else process.env.FORMS_SPAM_READ_TOKEN = token;
      try {
        return await runSpamAlert({
          now: () => at,
          storeFactory: store.storeFactory,
          sendMailImpl: async (mail) => { if (mailFails) throw new Error('graph down'); mails.push(mail); },
          fetchImpl: async (u, init) => {
            calls.push({ url: String(u), auth: init.headers.authorization });
            const isForms = /\/sites\/[^/]+\/forms$/.test(new URL(u).pathname);
            return new Response(JSON.stringify(isForms ? forms : spam), { status: isForms ? formsStatus : spamStatus });
          },
        });
      } finally { if (prev === undefined) delete process.env.FORMS_SPAM_READ_TOKEN; else process.env.FORMS_SPAM_READ_TOKEN = prev; }
    },
  };
}

test('a held application is mailed to Gabriel and Eric with contact details and the review link', async () => {
  const h = harness({ spam: [held('a')] });
  assert.deepEqual(await h.run(), { ok: true, alerted: 1 });
  assert.equal(h.mails.length, 1);
  const { to, subject, html } = h.mails[0];
  assert.deepEqual(to, ['ggoldberg@oxfordra.net', 'egoldberg@oxfordra.net']);
  assert.match(subject, /spam/i);
  assert.match(subject, /Pat Example/);
  for (const s of ['Example Flooring', 'pat@example.com', '(555) 555-0100', '1 Example Road', 'Dec 14, 2026', 'forms/form1?filter=spam', 'Mark as verified']) assert.ok(html.includes(s), `missing ${s}`);
});

test('the mail leaves out the home address and the uploaded documents', async () => {
  const h = harness({ spam: [held('a')] });
  await h.run();
  assert.doesNotMatch(h.mails[0].html, /Private Lane|files\.example/);
});

test('asks Netlify for the spam list of the lease form only, with the token', async () => {
  const h = harness({ forms: [{ id: 'other', name: 'contact' }, FORM] });
  await h.run();
  const last = new URL(h.calls.at(-1).url);
  assert.equal(last.origin, 'https://api.netlify.com');
  assert.equal(last.pathname, '/api/v1/forms/form1/submissions');
  assert.equal(last.searchParams.get('state'), 'spam');
  assert.ok(h.calls.every((c) => c.auth === 'Bearer tok'));
});

test('nothing held: no mail', async () => {
  const h = harness();
  assert.deepEqual(await h.run(), { ok: true, alerted: 0 });
  assert.equal(h.mails.length, 0);
});

test('the same application is mailed once across runs, and a new one still gets through', async () => {
  const store = fakeStore();
  await harness({ spam: [held('a')], store }).run();
  const again = harness({ spam: [held('a')], store });
  assert.equal((await again.run()).alerted, 0);
  assert.equal(again.mails.length, 0);
  const next = harness({ spam: [held('b', MIN, { 'full-legal-name': 'Sam New' }), held('a')], store });
  assert.equal((await next.run()).alerted, 1);
  assert.match(next.mails[0].html, /Sam New/);
  assert.doesNotMatch(next.mails[0].html, /Pat Example/);
});

test('several held at once go in one mail', async () => {
  const h = harness({ spam: [held('a'), held('b', 6 * MIN, { 'full-legal-name': 'Sam New' })] });
  assert.equal((await h.run()).alerted, 2);
  assert.equal(h.mails.length, 1);
  assert.match(h.mails[0].subject, /^2 lease applications/);
  assert.match(h.mails[0].html, /Pat Example[\s\S]*Sam New/);
});

test('a flood is sent 20 at a time and the rest wait for the next run', async () => {
  const spam = Array.from({ length: 25 }, (_, i) => held(`s${i}`));
  const store = fakeStore();
  assert.equal((await harness({ spam, store }).run()).alerted, 20);
  assert.equal((await harness({ spam, store }).run()).alerted, 5);
  assert.equal((await harness({ spam, store }).run()).alerted, 0);
});

test('a failed mail is not marked as sent, so the next run retries it', async () => {
  const store = fakeStore();
  assert.equal((await harness({ spam: [held('a')], store, mailFails: true }).run()).ok, false);
  const retry = harness({ spam: [held('a')], store });
  assert.equal((await retry.run()).alerted, 1);
});

test('two weeks back is covered (a token that was dead for days loses nothing); older is not', async () => {
  const h = harness({ spam: [held('a', 13 * DAY), held('old', 15 * DAY)] });
  assert.equal((await h.run()).alerted, 1);
});

test('store down: still mails what arrived since about the last run, without repeating older ones', async () => {
  const h = harness({ spam: [held('fresh', 5 * MIN), held('older', 2 * HOUR, { 'full-legal-name': 'Sam Older' })], store: fakeStore({ readFails: true, writeFails: true }) });
  assert.equal((await h.run()).alerted, 1);
  assert.match(h.mails[0].html, /Pat Example/);
  assert.doesNotMatch(h.mails[0].html, /Sam Older/);
});

test('applicant text is escaped and cannot add header lines', async () => {
  const h = harness({ spam: [held('a', MIN, { 'full-legal-name': 'Eve\r\nBcc: x@example.com', 'intended-use': '<img src=x onerror=alert(1)>' })] });
  await h.run();
  assert.doesNotMatch(h.mails[0].subject, /[\r\n]/);
  assert.doesNotMatch(h.mails[0].html, /<img/);
});

test('a submission with no readable fields still alerts', async () => {
  const h = harness({ spam: [{ id: 'bare', created_at: new Date(NOW - MIN).toISOString() }] });
  assert.equal((await h.run()).alerted, 1);
  assert.match(h.mails[0].subject, /Unknown applicant/);
});

for (const [name, over] of [
  ['no token', { token: null }],
  ['a rejected token', { formsStatus: 401 }],
  ['a token without access to the spam list', { spamStatus: 403 }],
  ['the lease form missing', { forms: [{ id: 'x', name: 'contact' }] }],
]) {
  test(`${name}: Gabriel alone is told, once a day`, async () => {
    const store = fakeStore();
    const h = harness({ ...over, store });
    assert.equal((await h.run()).ok, false);
    assert.equal(h.mails.length, 1);
    assert.deepEqual(h.mails[0].to, ['ggoldberg@oxfordra.net']);
    assert.match(h.mails[0].subject, /not running/);
    assert.doesNotMatch(h.mails[0].html, /Bearer|>tok</);
    const later = harness({ ...over, store, at: NOW + HOUR });
    await later.run();
    assert.equal(later.mails.length, 0);
    const tomorrow = harness({ ...over, store, at: NOW + DAY });
    await tomorrow.run();
    assert.equal(tomorrow.mails.length, 1);
  });
}

test('a brief Netlify outage is quiet; one past two hours is reported', async () => {
  const store = fakeStore();
  await harness({ store }).run();
  const blip = harness({ store, formsStatus: 503, at: NOW + 15 * MIN });
  assert.equal((await blip.run()).ok, false);
  assert.equal(blip.mails.length, 0);
  const long = harness({ store, formsStatus: 503, at: NOW + 3 * HOUR });
  await long.run();
  assert.equal(long.mails.length, 1);
});

test('a failure notice that could not be mailed is retried on the next run', async () => {
  const store = fakeStore();
  await harness({ token: null, store, mailFails: true }).run();
  const retry = harness({ token: null, store, at: NOW + 15 * MIN });
  await retry.run();
  assert.equal(retry.mails.length, 1);
});

test('runs every 15 minutes as a V2 scheduled function', async () => {
  const mod = await load();
  assert.equal(mod.config.schedule, '*/15 * * * *');
  assert.equal(typeof mod.default, 'function');
  assert.equal(mod.handler, undefined);
});
