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
import { CheckError, MAX_READ, SITE_NAME, boundedStore, describe, listForms, readHeld, receivedAt, spamListUrl } from './_shared/spam-watch.mjs';

const FORM_NAME = 'commercial-lease-application';
const STORE = 'spam-application-alert';
const ALERT_TO = ['ggoldberg@oxfordra.net', 'egoldberg@oxfordra.net'];
const FAILURE_TO = ['ggoldberg@oxfordra.net'];

const MINUTE = 60_000;
const LOOKBACK_MS = 14 * 24 * 60 * MINUTE; // long enough to catch up after a dead token is replaced
const STORELESS_LOOKBACK_MS = 20 * MINUTE; // one run plus slack: a repeat or two at most when Blobs cannot remember
const OUTAGE_MS = 2 * 60 * MINUTE;
const MAX_PER_MAIL = 20;
// The platform kills a run at 30 s. The Blobs client retries a failing call for about 25 s on its own, so every store
// call is bounded. Worst cases: alert 12 + 1.5 + 1.5 + 8 + 1.5; failure notice 12 + 1.5 + 6 + 8 + 1.5 (both under 30).
// A run that sent the alert starts the too-many notice only before NOTICE_START_LIMIT_MS, which keeps it under too.
const MAIL_TIMEOUT_MS = 8000;
const STORE_TIMEOUT_MS = 1500;
const CLAIM_TIMEOUT_MS = 6000; // above the client's 5 s first retry: a claim abandoned early can still land and use up the day
const NOTICE_START_LIMIT_MS = 14_000;

async function readSpam({ fetchImpl, at }) {
  const { forms, api } = await listForms({ fetchImpl });
  const form = forms.find((f) => f.name === FORM_NAME);
  if (!form) throw new CheckError(`Netlify no longer lists a form named ${FORM_NAME}.`, { permanent: true });
  return { formId: form.id, ...await readHeld(form.id, { api, since: at - LOOKBACK_MS }) };
}

async function pickNew(spam, { store, at, canRemember }) {
  const isNewest = (s) => at - Date.parse(s.created_at) <= STORELESS_LOOKBACK_MS;
  if (!canRemember) return spam.filter(isNewest);
  // Each read stands alone: an unreadable one falls back to the age rule without affecting the rest.
  const seen = await Promise.allSettled(spam.map((s) => store.get(`mailed-${s.id}`)));
  const unread = seen.filter((r) => r.status === 'rejected');
  if (unread.length) console.error(`[spam-application-alert] ${unread.length} of ${seen.length} store reads failed`, String(unread[0].reason));
  return spam.filter((s, i) => (seen[i].status === 'fulfilled' ? seen[i].value == null : isNewest(s)));
}

const toApplication = (s) => ({
  receivedAt: receivedAt(s),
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
    const claim = await store.claim(key, describe(err));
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

export async function runSpamAlert({ fetchImpl = fetch, storeFactory = getStore, sendMailImpl = sendMail, now = Date.now, storeTimeoutMs = STORE_TIMEOUT_MS, claimTimeoutMs = CLAIM_TIMEOUT_MS } = {}) {
  const at = now();
  const store = boundedStore(storeFactory, STORE, storeTimeoutMs, claimTimeoutMs);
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
  // Last, so a slow notice can never cost an applicant's alert. Skipped when late: the next run sends it.
  if (found.truncated && now() - at >= NOTICE_START_LIMIT_MS) {
    console.error('[spam-application-alert] too many held to read them all; notice left to the next run');
  } else if (found.truncated) {
    await reportFailure(new CheckError(`More than ${MAX_READ} are held, which is more than it reads. Delete the junk ones so real applications are seen.`, { permanent: true }), { store, at, mail });
  }
  return result;
}

async function mailNew({ formId, spam }, { store, at, mail, canRemember }) {
  const batch = (await pickNew(spam, { store, at, canRemember })).slice(0, MAX_PER_MAIL);
  if (batch.length === 0) return { ok: true, alerted: 0 };

  const { subject, html } = renderSpamHoldEmail({
    applications: batch.map(toApplication),
    reviewUrl: spamListUrl(formId),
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
