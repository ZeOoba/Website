// Scheduled V2 function. Must NOT export `handler` (that makes it V1, and Blobs does not cover V1).
//
// One morning mail to Gabriel listing what Netlify's spam filter held on the lead forms since the last one. A held
// lead triggers no notification of any kind (why, and the token this needs: spam-application-alert.mjs, which covers
// the lease application within minutes). Most of what is held here is junk, hence one list a day, and none on a day
// with nothing held.
//
// `sent-through` in Blobs is the time up to which leads have been listed. It moves only after a mail went out or there
// was nothing to send, so a failed run loses nothing: the later runs that morning retry, then the next day catches up.
// The mail has contact details in it; Blobs has only that time.
import { getStore } from '@netlify/blobs';
import { sanitizeField } from './_shared/validate.js';
import { sendMail } from './_shared/graph-mail.js';
import { renderSpamDigestEmail } from './_shared/email-template.js';
import { boundedStore, describe, listForms, readHeld, receivedAt, spamListUrl } from './_shared/spam-watch.mjs';

const STORE = 'spam-lead-digest';
const TO = ['ggoldberg@oxfordra.net'];
// Forms a visitor's submission reaches the team through only if it is not held. Broker submissions are mailed by
// broker-finalize.mjs whatever the filter says. `note` is the field worth a glance.
const LEAD_FORMS = [
  { name: 'contact', label: 'Contact', note: 'message' },
  { name: 'leasing-inquiry', label: 'Leasing inquiry', note: 'details' },
  { name: 'listing-inquiry', label: 'Listing inquiry', note: 'message' },
  { name: 'owner-submission-intake', label: 'Sell Your Building', note: 'property-address' },
  { name: 'chat-lead', label: 'Website chat', note: 'message' },
  { name: 'checklist-download', label: 'Checklist download' },
];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LOOKBACK_MS = 14 * 24 * HOUR;
const SETTLE_MS = 5 * MINUTE; // leave the newest for next time, in case the API lists a submission late
const DONE_FOR_TODAY_MS = 20 * HOUR;
const OVERDUE_MS = 48 * HOUR;
const MAX_PER_FORM = 50;
// Worst case, under the platform's 30 s: 1.5 (read) + 1.5 (write test) + 12 (API) + 8 (mail) + 1.5 (write) = 24.5;
// a failure notice instead: 1.5 + 1.5 + 12 + 6 (claim) + 8 = 29.
const MAIL_TIMEOUT_MS = 8000;
const STORE_TIMEOUT_MS = 1500;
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

async function collect({ fetchImpl, since, until }) {
  const { forms, api } = await listForms({ fetchImpl });
  const wanted = LEAD_FORMS.map((f) => ({ ...f, id: forms.find((x) => x.name === f.name)?.id }));
  const groups = await Promise.all(wanted.filter((f) => f.id).map(async (f) => {
    const { spam, truncated } = await readHeld(f.id, { api, since });
    const held = spam.filter((s) => Date.parse(s.created_at) < until);
    return { label: f.label, reviewUrl: spamListUrl(f.id), total: held.length, truncated, leads: held.slice(0, MAX_PER_FORM).map((s) => toLead(s, f.note)) };
  }));
  return { groups: groups.filter((g) => g.total || g.truncated), missing: wanted.filter((f) => !f.id).map((f) => f.name) };
}

async function reportOverdue(err, { store, at, mail }) {
  const key = `failure-${new Date(at).toISOString().slice(0, 10)}`;
  try {
    const claim = await store.claim(key, describe(err));
    if (!claim || !claim.modified || !claim.etag) return;
    await mail({
      subject: '[oxfordra.net] Daily list of leads held as spam needs attention',
      html: `<p>No list could be made for two days or more: ${describe(err)}</p><p>Until it works, look through the spam lists in Netlify by hand. The next list that works covers up to 14 days back.</p>`,
      to: TO,
    });
  } catch (e) { log('failure notice not sent', String(e)); }
}

export async function runSpamDigest({ fetchImpl = fetch, storeFactory = getStore, sendMailImpl = sendMail, now = Date.now, storeTimeoutMs = STORE_TIMEOUT_MS, claimTimeoutMs = CLAIM_TIMEOUT_MS } = {}) {
  const at = now();
  const store = boundedStore(storeFactory, STORE, storeTimeoutMs, claimTimeoutMs);
  const mail = (message) => sendMailImpl(message, { fetchImpl, signal: AbortSignal.timeout(MAIL_TIMEOUT_MS) });

  let sentThrough;
  try {
    sentThrough = Date.parse(await store.get('sent-through')); // NaN before the first one
    if (at - sentThrough < DONE_FOR_TODAY_MS) return { ok: true, skipped: true };
    // Prove the store can remember before mailing: otherwise every run would mail the same list.
    await setProven(store, 'write-test', new Date(at).toISOString());
  } catch (err) {
    log('store unavailable; leaving it to the next run', String(err));
    return { ok: false, error: 'store_unavailable' };
  }

  const until = at - SETTLE_MS;
  const since = Math.max(sentThrough || 0, at - LOOKBACK_MS);
  let found;
  try {
    found = await collect({ fetchImpl, since, until });
  } catch (err) {
    log('check failed:', describe(err));
    // A dead token is reported by spam-application-alert.mjs the same day.
    if (!err.permanent && !(at - sentThrough < OVERDUE_MS)) await reportOverdue(err, { store, at, mail });
    return { ok: false, error: 'check_failed' };
  }

  if (found.groups.length || found.missing.length) {
    try {
      await mail({ ...renderSpamDigestEmail(found), to: TO });
    } catch (err) {
      log('mail failed', String(err));
      return { ok: false, error: 'mail_failed' };
    }
  }
  try {
    await setProven(store, 'sent-through', new Date(until).toISOString());
  } catch (err) { log('could not record the list as sent; it may be sent again', String(err)); }
  return { ok: true, listed: found.groups.reduce((n, g) => n + g.total, 0) };
}

export default async () => {
  const result = await runSpamDigest();
  console.log('[spam-lead-digest]', JSON.stringify(result));
  return new Response(null, { status: 204 });
};

// 7, 8 and 9 AM Eastern in winter (an hour later in summer). The 8 and 9 AM runs do nothing if the 7 AM one worked.
export const config = { schedule: '0 12,13,14 * * *' };
