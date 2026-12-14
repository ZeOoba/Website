// Scheduled V2 function. Must NOT export `handler` (that makes it V1, and Blobs does not cover V1).
//
// Netlify's spam filter (Akismet) runs on every form and cannot be turned off. A submission it flags triggers no
// webhook and no email, while the applicant still sees the confirmation page: on 2026-12-14 a real applicant sat
// unseen that way. This reads the lease form's spam list every 15 minutes and emails Gabriel and Eric anything
// new. Releasing it in Netlify ("Mark as verified") fires the normal webhook, so nothing is re-sent from here.
//
// Needs FORMS_SPAM_READ_TOKEN, a Netlify personal access token: there is no narrower credential for this API. It
// dies when it expires or when the owner resets their Netlify password, so a check that cannot run is itself
// mailed to Gabriel, at most once per UTC day. Two cases reach only the function log: Graph cannot send, or Blobs
// is down at the same time (the once-a-day limit cannot be proven, so the notice waits until Blobs is back).
//
// Netlify runs schedules on the published deploy only; in a preview, use "Run now" on its Functions page.
import { getStore } from '@netlify/blobs';
import { sanitizeField } from './_shared/validate.js';
import { sendMail } from './_shared/graph-mail.js';
import { renderSpamHoldEmail } from './_shared/email-template.js';

const API = 'https://api.netlify.com/api/v1';
const SITE_ID = '95ac0a0f-a84d-4400-b919-b8d7a8526646'; // oxfordra.net, same constant as scripts/check-form-hooks.mjs
const SITE_NAME = 'snazzy-frangipane-de3841';
const FORM_NAME = 'commercial-lease-application';
const STORE = 'spam-application-alert';
const ALERT_TO = ['ggoldberg@oxfordra.net', 'egoldberg@oxfordra.net'];
const FAILURE_TO = ['ggoldberg@oxfordra.net'];

const MINUTE = 60_000;
const LOOKBACK_MS = 14 * 24 * 60 * MINUTE; // long enough to catch up after a dead token is replaced
const STORELESS_LOOKBACK_MS = 20 * MINUTE; // one run plus slack: at most one repeat when Blobs cannot remember
const OUTAGE_MS = 2 * 60 * MINUTE;
const MAX_PER_MAIL = 20;
const PAGE_SIZE = 100;
const MAX_PAGES = 3;
// The platform kills a run at 30 s. Worst case: 12 s for all API reads, 8 s per mail, and 1.5 s per round of store
// calls. The Blobs client retries a failing call for about 25 s on its own, so an unbounded one would eat the run.
const API_TIMEOUT_MS = 12_000;
const MAIL_TIMEOUT_MS = 8000;
const STORE_TIMEOUT_MS = 1500;

// `permanent`: will not fix itself, so report it now instead of waiting out OUTAGE_MS.
class CheckError extends Error {
  constructor(message, { permanent = false } = {}) { super(message); this.permanent = permanent; }
}

// Only messages written here are safe to mail, store or log: a malformed token makes fetch throw an error that
// quotes the whole Authorization header.
const describe = (err) => (err instanceof CheckError ? err.message : `Netlify could not be reached (${(err && err.name) || 'error'}).`);

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Every store call is bounded, and a store that will not open fails the call instead of the run.
function boundedStore(storeFactory, ms) {
  const call = (method) => (...args) => withTimeout((async () => storeFactory(STORE)[method](...args))(), ms);
  return { get: call('get'), set: call('set'), delete: call('delete') };
}

async function apiGet(path, { token, fetchImpl, signal }) {
  const res = await fetchImpl(`${API}${path}`, { headers: { authorization: `Bearer ${token}` }, signal });
  if (res.status === 401 || res.status === 403) {
    throw new CheckError(`Netlify rejected FORMS_SPAM_READ_TOKEN (${res.status}). It has probably expired, or your Netlify password was reset.`, { permanent: true });
  }
  if (!res.ok) throw new CheckError(`Netlify's API answered ${res.status}.`);
  const body = await res.json();
  if (!Array.isArray(body)) throw new CheckError("Netlify's API sent an unexpected reply.");
  return body;
}

// `truncated`: every page read was full, so there may be more that were not read.
async function readSpam({ fetchImpl, at }) {
  const token = process.env.FORMS_SPAM_READ_TOKEN;
  if (!token) throw new CheckError('FORMS_SPAM_READ_TOKEN is not set in Netlify.', { permanent: true });
  const api = { token, fetchImpl, signal: AbortSignal.timeout(API_TIMEOUT_MS) };
  const form = (await apiGet(`/sites/${SITE_ID}/forms`, api)).find((f) => f.name === FORM_NAME);
  if (!form) throw new CheckError(`Netlify no longer lists a form named ${FORM_NAME}.`, { permanent: true });
  const spam = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const rows = await apiGet(`/forms/${form.id}/submissions?state=spam&per_page=${PAGE_SIZE}&page=${page}`, api);
    spam.push(...rows.filter((s) => at - Date.parse(s.created_at) <= LOOKBACK_MS));
    // No early stop on age: that would rely on the API's sort order, which is not documented.
    if (rows.length < PAGE_SIZE) return { formId: form.id, spam, truncated: false };
  }
  return { formId: form.id, spam, truncated: true };
}

async function pickNew(spam, { store, at, canRemember }) {
  const newest = () => spam.filter((s) => at - Date.parse(s.created_at) <= STORELESS_LOOKBACK_MS);
  if (!canRemember) return newest();
  try {
    const seen = await Promise.all(spam.map((s) => store.get(`mailed-${s.id}`)));
    return spam.filter((_, i) => seen[i] == null);
  } catch (err) {
    console.error('[spam-application-alert] store unreadable; using only the newest submissions', String(err));
    return newest();
  }
}

const toApplication = (s) => ({
  receivedAt: new Date(s.created_at).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }) + ' ET',
  fields: Object.fromEntries(Object.entries(s.data || {}).map(([k, v]) => [k, sanitizeField(v, 300)])),
});

// True only for a proven write: an empty etag is a failed one (see signature-alert.mjs). Never fails the run.
async function remember(store, key, at) {
  try {
    const written = await store.set(key, new Date(at).toISOString());
    if (written && written.etag) return true;
    console.error(`[spam-application-alert] write of ${key} not confirmed`);
  } catch (err) { console.error(`[spam-application-alert] could not record ${key}`, String(err)); }
  return false;
}

async function reportFailure(err, { store, at, mail }) {
  const key = `failure-${new Date(at).toISOString().slice(0, 10)}`;
  try {
    if (!err.permanent) {
      const lastOk = Date.parse(await store.get('last-ok'));
      if (at - lastOk < OUTAGE_MS) return;
    }
    // Create-only, so one run wins the day. Unproven claim: send nothing.
    const claim = await store.set(key, describe(err), { onlyIfNew: true });
    if (!claim || !claim.modified || !claim.etag) return;
  } catch (storeErr) {
    console.error('[spam-application-alert] store unavailable; failure not mailed', String(storeErr));
    return;
  }
  try {
    await mail({
      subject: '[oxfordra.net] Lease application spam check needs attention',
      html:
        `<p>The check for lease applications held as spam has a problem: ${describe(err)}</p>` +
        `<p>Until it is fixed, look at the <a href="https://app.netlify.com/projects/${SITE_NAME}/forms">lease form's spam list</a> by hand. ` +
        'If the token is the problem, create a new one in Netlify (User settings, Applications, Personal access tokens), ' +
        'save it as FORMS_SPAM_READ_TOKEN in the site\'s environment variables and redeploy. Anything held in the last 14 days is then sent to you.</p>' +
        '<p>This notice is sent at most once a day.</p>',
      to: FAILURE_TO,
    });
  } catch (mailErr) {
    console.error('[spam-application-alert] failure notice not sent', String(mailErr));
    // Release the day so the next run tries again.
    await store.delete(key).catch((delErr) => console.error('[spam-application-alert] no retry until tomorrow', String(delErr)));
  }
}

export async function runSpamAlert({ fetchImpl = fetch, storeFactory = getStore, sendMailImpl = sendMail, now = Date.now, storeTimeoutMs = STORE_TIMEOUT_MS } = {}) {
  const at = now();
  const store = boundedStore(storeFactory, storeTimeoutMs);
  const mail = (message) => sendMailImpl(message, { fetchImpl, signal: AbortSignal.timeout(MAIL_TIMEOUT_MS) });

  let found;
  try {
    found = await readSpam({ fetchImpl, at });
  } catch (err) {
    console.error('[spam-application-alert] check failed:', describe(err));
    await reportFailure(err, { store, at, mail });
    return { ok: false, error: 'check_failed' };
  }
  // Doubles as the test of whether this run can remember what it mails.
  const canRemember = await remember(store, 'last-ok', at);
  const result = await mailNew(found, { store, at, mail, canRemember });
  // Last, so a slow notice can never cost an applicant's alert.
  if (found.truncated) {
    await reportFailure(new CheckError(`More than ${PAGE_SIZE * MAX_PAGES} are held, which is more than it reads. Delete the junk ones so real applications are seen.`, { permanent: true }), { store, at, mail });
  }
  return result;
}

async function mailNew({ formId, spam }, { store, at, mail, canRemember }) {
  const batch = (await pickNew(spam, { store, at, canRemember })).slice(0, MAX_PER_MAIL);
  if (batch.length === 0) return { ok: true, alerted: 0 };

  const { subject, html } = renderSpamHoldEmail({
    applications: batch.map(toApplication),
    reviewUrl: `https://app.netlify.com/projects/${SITE_NAME}/forms/${formId}?filter=spam`,
  });
  try {
    await mail({ subject, html, to: ALERT_TO });
  } catch (err) {
    // Not marked, so the next run retries.
    console.error('[spam-application-alert] alert mail failed', String(err));
    return { ok: false, error: 'mail_failed' };
  }
  await Promise.all(batch.map((s) => remember(store, `mailed-${s.id}`, at)));
  return { ok: true, alerted: batch.length };
}

export default async () => {
  const result = await runSpamAlert();
  console.log('[spam-application-alert]', JSON.stringify(result));
  return new Response(null, { status: 204 });
};

export const config = { schedule: '*/15 * * * *' };
