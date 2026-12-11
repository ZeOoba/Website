// Netlify V2 function. Must NOT export `handler` -- that marks a function as
// legacy V1, and Blobs auto-provisioning does not cover V1 (it demands manual
// siteID/token), which is what took broker scoring down on 2026-08-04.
//
// The Blobs-touching chain (broker-score-store.mjs) is ESM so esbuild bundles
// @netlify/blobs into the function. As CommonJS reached from an ESM entry it
// left an unresolvable runtime require -- verified broken on deploy-preview-72.
// Every other _shared module stays CommonJS and untouched.
import { readScoreResult } from './_shared/broker-score-store.mjs';
import { verifyIntakeToken } from './_shared/validate.js';
import { VALUES as SC } from './_shared/broker-score-constants.js';

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
const ok = (body) => json(200, body);
const fail = (status, error) => json(status, { ok: false, error });

// Without statusToken, this endpoint used to accept any caller-supplied submissionId
// unauthenticated -- the read-side half of the unauthenticated SharePoint oracle
// broker-score-background.mjs's authToken only closes the write side of (2026-08-21 fix).
// statusToken is minted by broker-finalize.mjs alongside submissionId and cryptographically
// binds the two together.
export async function handleScoreStatus(req, { readScoreResultImpl = readScoreResult } = {}) {
  if (req.method !== 'GET') return fail(405, 'method_not_allowed');
  const params = new URL(req.url).searchParams;
  const submissionId = params.get('submissionId');
  const statusToken = params.get('statusToken');
  if (!submissionId) return fail(400, 'missing_submission_id');

  const claims = verifyIntakeToken(statusToken, process.env.INTAKE_TOKEN_SECRET, 'status');
  if (!claims || claims.submissionId !== submissionId) return fail(401, 'invalid_auth');

  let result;
  try {
    result = await readScoreResultImpl(submissionId);
  } catch (err) {
    // Best-effort, same as broker-finalize: a Blobs-layer outage must never
    // surface as a raw 502 to a broker's browser.
    console.error('[broker-score-status] readScoreResult failed', err);
    return ok({ status: 'unavailable' });
  }
  if (!result) return ok({ status: 'pending' });
  if (result.status === 'unavailable') return ok({ status: 'unavailable' });
  // Too little was extractable for a meaningful score (2026-09-30 audit): the broker sees the same
  // "our team will review it directly" message as any other unavailable result, never 0/100 or 100/100.
  // Held for review (bad extracted figures) -> unavailable, as before. The engine's OTHER reason for
  // insufficientData -- low coverage -- is NOT used here: its coverage counts basis (scored only for an
  // RCT market) and is skipped on a market FAIL, so ready-vs-unavailable would enumerate the market list
  // (REFUTE 2026-12-11, C1/C2). brokerView applies its own coverage floor over non-basis categories.
  // A stored result written before needsReview existed falls back to insufficientData.
  if (typeof result.needsReview === 'boolean' ? result.needsReview : result.insufficientData) {
    return ok({ status: 'unavailable' });
  }
  const view = brokerView(result);
  if (!view) return ok({ status: 'unavailable' });
  return ok({ status: 'ready', ...view });
}

// The broker-visible projection of a stored score (audit 2026-12-10 high #4, owner decision 2026-12-11).
// The stored result, the internal email and the ledger keep every figure; only this view changes.
//  - basis: a coarse band, never earned/possible points. Its points are a linear function of the
//    governor-level replacement-cost floor, so any exact value recovers the floor from one submission.
//  - score: recomputed over the OTHER included categories, so the total carries no basis signal.
//  - market gate: always NOT_VERIFIED, and a market FAIL neither caps nor flags; the gate and the cap
//    would otherwise enumerate the confidential RCT market list. A property-type FAIL still caps.
// ACCEPTED RESIDUAL (owner decision 2026-12-11, "Band anyway"): the band itself still leaks. A band other
// than not_assessed tells the broker the city is an RCT market, and clears / does_not_clear can be bisected
// over asking price to recover the floor in roughly 10-15 submissions; the per-IP rate limit and daily cap
// slow that, they do not stop it. Closing it fully means showing no basis row at all.
// Returns null when no non-basis category is scorable: the broker then sees "unavailable", never a score
// that only basis could have produced.
function basisBand(c) {
  if (c.excluded || typeof c.earned !== 'number' || !Number.isFinite(c.earned)) return 'not_assessed';
  return c.earned > 0 ? 'clears' : 'does_not_clear';
}
const BAND_NOTE = {
  clears: 'Implied basis clears the replacement-cost floor for this market and vintage.',
  // "with sufficient margin": the band flips where the engine first earns a point, just under the floor
  // (about 0.997 x floor), not at the floor itself (REFUTE 2026-12-11, C3).
  does_not_clear: 'Implied basis does not clear ORA\'s replacement-cost discipline with sufficient margin for this market and vintage.',
  not_assessed: 'Basis vs. replacement cost was not assessed for this submission.',
};
export function brokerView(result) {
  const categories = (result.categories || []).map((c) => {
    // Whitelist the fields. `internalNote` carries the floor in dollars and is internal only.
    if (c.key === 'basis') {
      const band = basisBand(c);
      return { key: c.key, label: c.label, band, excluded: band === 'not_assessed', note: BAND_NOTE[band] };
    }
    return { key: c.key, label: c.label, possible: c.possible, excluded: c.excluded, earned: c.earned, note: c.note };
  });
  const scored = categories.filter((c) => c.key !== 'basis' && !c.excluded
    && typeof c.earned === 'number' && Number.isFinite(c.earned)
    && typeof c.possible === 'number' && Number.isFinite(c.possible) && c.possible > 0);
  const possible = scored.reduce((s, c) => s + c.possible, 0);
  if (possible <= 0) return null;
  const raw = Math.round((scored.reduce((s, c) => s + c.earned, 0) / possible) * 100);
  if (!Number.isFinite(raw)) return null;
  const propertyType = result.gates && result.gates.propertyType;
  const gateFailed = propertyType === 'FAIL';
  // Coverage floor over the NON-basis categories only, so it is identical on and off the RCT market list.
  // As in the engine, a (property-type) gate FAIL is exempt: the cap of 30 makes a thin OM safe to show.
  const nonBasisTotal = (result.categories || []).filter((c) => c.key !== 'basis'
    && typeof c.possible === 'number' && Number.isFinite(c.possible) && c.possible > 0)
    .reduce((s, c) => s + c.possible, 0);
  if (!gateFailed && (nonBasisTotal <= 0 || (possible / nonBasisTotal) * 100 < SC.minCoveragePct)) return null;
  const score = gateFailed ? Math.min(raw, SC.gateFailScoreCap) : raw;
  return { score, gates: { propertyType, market: 'NOT_VERIFIED' }, gateFailed, categories };
}

export default (req) => handleScoreStatus(req);
