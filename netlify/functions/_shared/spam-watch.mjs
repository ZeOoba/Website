// Reading Netlify's spam lists, shared by spam-application-alert.mjs and spam-lead-digest.mjs. Needs
// FORMS_SPAM_READ_TOKEN (see spam-application-alert.mjs for what kills it).

const API = 'https://api.netlify.com/api/v1';
const SITE_ID = '95ac0a0f-a84d-4400-b919-b8d7a8526646'; // oxfordra.net, same constant as scripts/check-form-hooks.mjs
export const SITE_NAME = 'snazzy-frangipane-de3841';
const PAGE_SIZE = 100;
const MAX_PAGES = 3;
export const MAX_READ = PAGE_SIZE * MAX_PAGES; // per form
const API_TIMEOUT_MS = 12_000; // one deadline for every read in a run

export const spamListUrl = (formId) => `https://app.netlify.com/projects/${SITE_NAME}/forms/${formId}?filter=spam`;
export const receivedAt = (s) => `${new Date(s.created_at).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' })} ET`;

// `permanent`: will not fix itself, so waiting it out is pointless.
export class CheckError extends Error {
  constructor(message, { permanent = false } = {}) { super(message); this.permanent = permanent; }
}

// Only messages written here are safe to mail, store or log: a malformed token makes fetch throw an error that
// quotes the whole Authorization header.
export const describe = (err) => (err instanceof CheckError ? err.message : `Netlify could not be reached (${(err && err.name) || 'error'}).`);

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Every store call is bounded, and a store that will not open fails the call instead of the run.
export function boundedStore(storeFactory, name, ms, claimMs) {
  const call = (method, limit = ms) => (...args) => withTimeout((async () => storeFactory(name)[method](...args))(), limit);
  const claim = call('set', claimMs);
  return { get: call('get'), set: call('set'), delete: call('delete'), claim: (key, body) => claim(key, body, { onlyIfNew: true }) };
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

export async function listForms({ fetchImpl }) {
  const token = process.env.FORMS_SPAM_READ_TOKEN;
  if (!token) throw new CheckError('FORMS_SPAM_READ_TOKEN is not set in Netlify.', { permanent: true });
  const api = { token, fetchImpl, signal: AbortSignal.timeout(API_TIMEOUT_MS) };
  return { forms: await apiGet(`/sites/${SITE_ID}/forms`, api), api };
}

// What a form's spam list holds from after `since` (ms).
// `truncated`: every page was full, and what was not read may be recent: either the last page still held recent ones,
// or the list runs oldest first (the API's sort order is not documented).
export async function readHeld(formId, { api, since }) {
  const spam = [];
  let first;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const rows = await apiGet(`/forms/${formId}/submissions?state=spam&per_page=${PAGE_SIZE}&page=${page}`, api);
    const recent = rows.filter((s) => Date.parse(s.created_at) >= since);
    spam.push(...recent);
    first ??= rows[0];
    // No early stop on age: that would rely on the sort order.
    if (rows.length < PAGE_SIZE) break;
    if (page === MAX_PAGES) {
      const oldestFirst = Date.parse(rows.at(-1).created_at) > Date.parse(first.created_at);
      return { spam, truncated: recent.length > 0 || oldestFirst };
    }
  }
  return { spam, truncated: false };
}
