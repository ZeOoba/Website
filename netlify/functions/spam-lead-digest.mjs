// Scheduled V2 function. Must NOT export `handler` (that makes it V1, and Blobs does not cover V1).
//
// One morning mail to Gabriel listing what Netlify's spam filter held on the lead forms since the last one. A held
// lead triggers no notification of any kind (why, and the token this needs: spam-application-alert.mjs, which covers
// the lease application within minutes). Most of what is held here is junk, hence one list a day, and none on a day
// with nothing held.
//
// `through-<form>` in Blobs is the time up to which that form's leads have been listed. It moves only after a mail went
// out or there was nothing to send, so a failure loses nothing: the later runs that morning retry that form, then the
// next day catches up. Blobs holds only dates, times and failure messages, never anything from a lead.
import { getStore } from '@netlify/blobs';
import { sanitizeField } from './_shared/validate.js';
import { sendMail } from './_shared/graph-mail.js';
import { renderSpamDigestEmail } from './_shared/email-template.js';
import { SITE_NAME, boundedStore, describe, listForms, readHeld, receivedAt, spamListUrl } from './_shared/spam-watch.mjs';

const STORE = 'spam-lead-digest';
const TO = ['ggoldberg@oxfordra.net'];
// Forms whose leads reach the team only through a Netlify notification, which a held one never triggers. `note` is the
// field worth a glance. broker-finalize.mjs mails a completed broker submission itself, but when the upload fails the
// intake row is the only record of who it was.
const LEAD_FORMS = [
  { name: 'contact', label: 'Contact', note: 'message' },
  { name: 'leasing-inquiry', label: 'Leasing inquiry', note: 'details' },
  { name: 'listing-inquiry', label: 'Listing inquiry', note: 'message' },
  { name: 'owner-submission-intake', label: 'Sell Your Building', note: 'property-address' },
  { name: 'chat-lead', label: 'Website chat', note: 'message' },
  { name: 'checklist-download', label: 'Checklist download' },
  { name: 'broker-submission-intake', label: 'Broker submission started', note: 'message' },
];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LOOKBACK_MS = 14 * 24 * HOUR;
const SETTLE_MS = 5 * MINUTE; // leave the newest for next time, in case the API lists a submission late
const DONE_FOR_TODAY_MS = 20 * HOUR;
const OVERDUE_MS = 48 * HOUR;
const MAX_PER_FORM = 50;
// Worst cases, under the platform's 30 s: a list, 1.5 (reads) + 1.5 (write test) + 12 (API) + 8 (mail) + 1.5 (writes);
// a failure notice when no form could be read, 1.5 + 1.5 + 12 + 6 (claim) + 7 (its mail) + 1.5 (release) = 29.5. When
// some could, the notice starts only before NOTICE_START_LIMIT_MS: 15 + 6 + 7 + 1.5 = 29.5, which leaves room to report
// a form that uses up the whole 12 s. The storage notice needs only its mail: 22 + 7 = 29.
const MAIL_TIMEOUT_MS = 8000;
const STORE_TIMEOUT_MS = 1500;
const NOTICE_MAIL_TIMEOUT_MS = 7000;
const NOTICE_START_LIMIT_MS = 15_000;
const STORAGE_NOTICE_START_LIMIT_MS = 22_000;
const LAST_RUN_HOUR_UTC = 14; // the last hour in `config.schedule`
const CLAIM_TIMEOUT_MS = 6000; // above the Blobs client's 5 s first retry, as in spam-application-alert.mjs

const log = (...args) => console.error('[spam-lead-digest]', ...args);

async function setProven(store, key, value) {
  const written = await store.set(key, value);
  if (!written || !written.etag) throw new Error(`write of ${key} not confirmed`); // see signature-alert.mjs
}

const toLead = (s, noteField) => {
  const field = (k, max) => sanitizeField((s.data || {})[k], max);
  return { receivedAt: receivedAt(s), name: field('name', 100), email: field('email', 150), phone: field('phone', 40), note: noteField ? field(noteField, 200) : '' };
};

// Each form stands alone: one that cannot be read is in `failed` and does not hold back the others.
async function collect(due, { fetchImpl, at, until }) {
  const { forms, api } = await listForms({ fetchImpl });
  const found = { groups: [], missing: [], done: [], failed: [] };
  await Promise.all(due.map(async (f) => {
    const id = forms.find((x) => x.name === f.name)?.id;
    if (!id) { found.missing.push(f.name); return; } // not done: whatever it holds is still to be listed
    try {
      const { spam, truncated } = await readHeld(id, { api, since: Math.max(f.through || 0, at - LOOKBACK_MS) });
      const held = spam.filter((s) => Date.parse(s.created_at) < until);
      if (held.length || truncated) found.groups.push({ label: f.label, reviewUrl: spamListUrl(id), total: held.length, truncated, leads: held.slice(0, MAX_PER_FORM).map((s) => toLead(s, f.note)) });
      found.done.push(f);
    } catch (err) { found.failed.push({ ...f, err }); }
  }));
  return found;
}

const notice = (problem) => ({
  subject: '[oxfordra.net] Daily list of leads held as spam needs attention',
  html: `<p>${problem}</p><p>Until it works, look through the spam lists in <a href="https://app.netlify.com/projects/${SITE_NAME}/forms">Netlify</a> by hand. The next list that works covers up to 14 days back.</p>`,
  to: TO,
});

// For forms not read for OVERDUE_MS (or ever), or refused outright. At most once a day.
async function reportOverdue(failed, { store, at, mail }) {
  const overdue = failed.filter((f) => f.err.permanent || !(at - f.through < OVERDUE_MS));
  if (!overdue.length) return;
  const key = `failure-${new Date(at).toISOString().slice(0, 10)}`;
  const problems = overdue.map((f) => `${f.label}: ${describe(f.err)}`);
  try {
    const claim = await store.claim(key, problems.join(' '));
    if (!claim || !claim.modified || !claim.etag) return;
  } catch (err) { log('store unavailable; failure not mailed', String(err)); return; }
  try {
    await mail(notice(`The spam list could not be read for:<br>${problems.join('<br>')}`), NOTICE_MAIL_TIMEOUT_MS);
  } catch (err) {
    log('failure notice not sent', String(err));
    await store.delete(key).catch((e) => log('no retry until tomorrow', String(e)));
  }
}

// Without storage nothing can prove a notice was not already sent today, so only the morning's last run sends this one.
async function reportStorage(labels, { at, mail }) {
  if (new Date(at).getUTCHours() < LAST_RUN_HOUR_UTC) return;
  try {
    await mail(notice(`The website's storage did not answer, so this could not tell what still has to be listed for ${labels}. If today's list already arrived, ignore this unless it comes again tomorrow.`), NOTICE_MAIL_TIMEOUT_MS);
  } catch (err) { log('storage notice not sent', String(err)); }
}

export async function runSpamDigest({ fetchImpl = fetch, storeFactory = getStore, sendMailImpl = sendMail, now = Date.now, storeTimeoutMs = STORE_TIMEOUT_MS, claimTimeoutMs = CLAIM_TIMEOUT_MS } = {}) {
  const at = now();
  const until = at - SETTLE_MS;
  const store = boundedStore(storeFactory, STORE, storeTimeoutMs, claimTimeoutMs);
  const mail = (message, ms = MAIL_TIMEOUT_MS) => sendMailImpl(message, { fetchImpl, signal: AbortSignal.timeout(ms) });
  const today = new Date(at).toISOString().slice(0, 10);

  // NaN before a form's first list. A form whose record cannot be read waits for the next run, alone.
  const [noted, ...reads] = await Promise.allSettled([store.get('missing-noted'), ...LEAD_FORMS.map((f) => store.get(`through-${f.name}`))]);
  const unread = LEAD_FORMS.filter((_, i) => reads[i].status === 'rejected');
  const due = LEAD_FORMS.flatMap((f, i) => (reads[i].status === 'fulfilled' ? [{ ...f, through: Date.parse(reads[i].value) }] : []))
    .filter((f) => !(at - f.through < DONE_FOR_TODAY_MS));
  if (unread.length) log('progress unreadable for', unread.map((f) => f.name).join(', '), String(reads.find((x) => x.status === 'rejected').reason));
  const unreadLabels = unread.length === LEAD_FORMS.length ? 'any form' : unread.map((f) => f.label).join(', ');
  if (!due.length) {
    if (!unread.length) return { ok: true, skipped: true };
    await reportStorage(unreadLabels, { at, mail });
    return { ok: false, error: 'store_unavailable' };
  }
  try {
    // Prove the store can remember before mailing: otherwise every run would mail the same list.
    await setProven(store, 'write-test', new Date(at).toISOString());
  } catch (err) {
    log('store unavailable; leaving it to the next run', String(err));
    await reportStorage('any form', { at, mail });
    return { ok: false, error: 'store_unavailable' };
  }

  let found;
  try {
    found = await collect(due, { fetchImpl, at, until });
  } catch (err) {
    log('check failed:', describe(err));
    // A dead token is left to spam-application-alert.mjs, which reports it the same day.
    if (!err.permanent) await reportOverdue(due.map((f) => ({ ...f, err })), { store, at, mail });
    return { ok: false, error: 'check_failed' };
  }
  for (const f of found.failed) log(`${f.name} not read:`, describe(f.err));

  if (noted.status === 'fulfilled' && noted.value === today) found.missing = []; // already mentioned this morning
  if (found.groups.length || found.missing.length) {
    try {
      await mail({ ...renderSpamDigestEmail(found), to: TO });
    } catch (err) {
      log('mail failed', String(err));
      return { ok: false, error: 'mail_failed' };
    }
  }
  const records = found.done.map((f) => [`through-${f.name}`, new Date(until).toISOString()]);
  if (found.missing.length) records.push(['missing-noted', today]);
  await Promise.all(records.map(([key, value]) => setProven(store, key, value)
    .catch((err) => log(`could not record ${key}; its part of the list may be sent again`, String(err)))));

  if (found.failed.length) {
    if (now() - at < NOTICE_START_LIMIT_MS) await reportOverdue(found.failed, { store, at, mail });
    else log('no time left for a failure notice; leaving it to the next run');
  }
  if (unread.length) {
    if (now() - at < STORAGE_NOTICE_START_LIMIT_MS) await reportStorage(unreadLabels, { at, mail });
    else log('no time left for a storage notice');
  }
  return { ok: found.failed.length === 0 && unread.length === 0, listed: found.groups.reduce((n, g) => n + g.total, 0) };
}

export default async () => {
  const result = await runSpamDigest();
  console.log('[spam-lead-digest]', JSON.stringify(result));
  return new Response(null, { status: 204 });
};

// 7, 8 and 9 AM Eastern in winter (an hour later in summer). The 8 and 9 AM runs do nothing if the 7 AM one worked.
export const config = { schedule: '0 12,13,14 * * *' };
