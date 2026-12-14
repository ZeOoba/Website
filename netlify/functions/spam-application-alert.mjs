// Scheduled V2 function. Must NOT export `handler` (that makes it V1, and Blobs does not cover V1).
//
// Netlify's spam filter (Akismet) runs on every form and cannot be turned off. A submission it flags triggers no
// webhook and no email, while the applicant still sees the confirmation page: on 2026-12-14 a real applicant sat
// unseen that way. This reads the lease form's spam list every 15 minutes and emails Gabriel and Eric anything
// new. Releasing it in Netlify ("Mark as verified") fires the normal webhook, so nothing is re-sent from here.
//
// Needs FORMS_SPAM_READ_TOKEN, a Netlify personal access token: there is no narrower credential for this API. It
// dies when it expires or when the owner resets their Netlify password, so every failure that would stop the
// check is itself mailed to Gabriel, at most once per UTC day.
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
const STORELESS_LOOKBACK_MS = 20 * MINUTE; // one run plus slack: limits repeats when Blobs is down
const OUTAGE_MS = 2 * 60 * MINUTE;
const MAX_PER_MAIL = 20;
const TIMEOUT_MS = 8000; // two API reads and one mail fit the platform's 30 s limit

// `permanent`: will not fix itself, so report it now instead of waiting out OUTAGE_MS.
class CheckError extends Error {
  constructor(message, { permanent = false } = {}) { super(message); this.permanent = permanent; }
}

async function apiGet(path, { token, fetchImpl }) {
  const res = await fetchImpl(`${API}${path}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 401 || res.status === 403) {
    throw new CheckError(`Netlify rejected FORMS_SPAM_READ_TOKEN (${res.status}). It has probably expired, or your Netlify password was reset.`, { permanent: true });
  }
  if (!res.ok) throw new CheckError(`Netlify's API answered ${res.status}.`);
  const body = await res.json();
  if (!Array.isArray(body)) throw new CheckError("Netlify's API sent an unexpected reply.");
  return body;
}

async function readSpam({ fetchImpl }) {
  const token = process.env.FORMS_SPAM_READ_TOKEN;
  if (!token) throw new CheckError('FORMS_SPAM_READ_TOKEN is not set in Netlify.', { permanent: true });
  const form = (await apiGet(`/sites/${SITE_ID}/forms`, { token, fetchImpl })).find((f) => f.name === FORM_NAME);
  if (!form) throw new CheckError(`Netlify no longer lists a form named ${FORM_NAME}.`, { permanent: true });
  return { formId: form.id, spam: await apiGet(`/forms/${form.id}/submissions?state=spam&per_page=100`, { token, fetchImpl }) };
}

async function pickNew(spam, { store, at }) {
  const age = (s) => at - Date.parse(s.created_at);
  const recent = spam.filter((s) => age(s) <= LOOKBACK_MS);
  try {
    const seen = await Promise.all(recent.map((s) => store.get(`mailed-${s.id}`)));
    return recent.filter((_, i) => seen[i] == null);
  } catch (err) {
    console.error('[spam-application-alert] store unreadable; using only the newest submissions', String(err));
    return recent.filter((s) => age(s) <= STORELESS_LOOKBACK_MS);
  }
}

const toApplication = (s) => ({
  receivedAt: new Date(s.created_at).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }) + ' ET',
  fields: Object.fromEntries(Object.entries(s.data || {}).map(([k, v]) => [k, sanitizeField(v, 300)])),
});

// Bookkeeping writes never fail the run: the mail has already gone.
async function remember(store, key, at) {
  try { await store.set(key, new Date(at).toISOString()); } catch (err) { console.error(`[spam-application-alert] could not record ${key}`, String(err)); }
}

async function reportFailure(err, { store, at, mail }) {
  const key = `failure-${new Date(at).toISOString().slice(0, 10)}`;
  try {
    if (!err.permanent) {
      const lastOk = Date.parse(await store.get('last-ok'));
      if (at - lastOk < OUTAGE_MS) return;
    }
    // Create-only, and an empty etag is a failed write (see signature-alert.mjs). Unproven claim: send nothing.
    const claim = await store.set(key, String(err.message), { onlyIfNew: true });
    if (!claim || !claim.modified || !claim.etag) return;
  } catch (storeErr) {
    console.error('[spam-application-alert] store unavailable; failure not mailed', String(storeErr));
    return;
  }
  try {
    await mail({
      subject: '[oxfordra.net] Lease application spam check is not running',
      html:
        `<p>The check for lease applications held as spam failed: ${err instanceof CheckError ? err.message : 'Netlify could not be reached.'}</p>` +
        `<p>Until it works, look at the <a href="https://app.netlify.com/projects/${SITE_NAME}/forms">lease form's spam list</a> by hand. ` +
        'If the token is the problem, create a new one in Netlify (User settings, Applications, Personal access tokens), ' +
        'save it as FORMS_SPAM_READ_TOKEN in the site\'s environment variables and redeploy. Anything held in the last 14 days is then sent to you.</p>' +
        '<p>This notice is sent at most once a day.</p>',
      to: FAILURE_TO,
    });
  } catch (mailErr) {
    console.error('[spam-application-alert] failure notice not sent', String(mailErr));
    await store.delete(key).catch(() => {}); // try again next run
  }
}

export async function runSpamAlert({ fetchImpl = fetch, storeFactory = getStore, sendMailImpl = sendMail, now = Date.now } = {}) {
  const at = now();
  const store = storeFactory(STORE);
  const mail = (message) => sendMailImpl(message, { fetchImpl, signal: AbortSignal.timeout(TIMEOUT_MS) });

  let formId;
  let spam;
  try {
    ({ formId, spam } = await readSpam({ fetchImpl }));
  } catch (err) {
    console.error('[spam-application-alert] check failed', String(err));
    await reportFailure(err, { store, at, mail });
    return { ok: false, error: 'check_failed' };
  }
  await remember(store, 'last-ok', at);

  const batch = (await pickNew(spam, { store, at })).slice(0, MAX_PER_MAIL);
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
