'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { signIntakeToken } = require('../../netlify/functions/_shared/validate.js');

// broker-score-status migrated to the Netlify V2 signature (ESM, Request in /
// Response out) on 2026-08-16, because a `handler` export marks a function as
// legacy V1 and Blobs auto-provisioning does not cover V1.
//
// The adapter below keeps the V1-shaped `event` literals and the
// {statusCode, body} assertions byte-identical: the transport changed, the
// behavioural contract these tests pin did not.
let statusModulePromise;
function loadStatus() {
  statusModulePromise ||= import(
    pathToFileURL(path.join(__dirname, '..', '..', 'netlify', 'functions', 'broker-score-status.mjs')).href
  );
  return statusModulePromise;
}

async function handler(event, deps) {
  const { handleScoreStatus } = await loadStatus();
  const url = new URL('https://oxfordra.net/api/broker-score-status');
  for (const [k, v] of Object.entries(event.queryStringParameters || {})) {
    url.searchParams.set(k, v);
  }
  const res = await handleScoreStatus(new Request(url, { method: event.httpMethod || 'GET' }), deps);
  return { statusCode: res.status, body: await res.text() };
}

// statusToken auth (2026-08-21 fix): this endpoint used to accept any caller-supplied
// submissionId unauthenticated -- the read-side half of the SharePoint oracle
// broker-score-background.mjs's authToken only closed the write side of. statusToken is minted
// by broker-finalize.mjs and cryptographically binds a submissionId to the browser that just
// submitted it.
const SECRET = 'status-test-secret';
function withEnv(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) { prev[k] = process.env[k]; process.env[k] = vars[k]; }
  return Promise.resolve(fn()).finally(() => { for (const k of Object.keys(vars)) process.env[k] = prev[k]; });
}
function validStatusToken(submissionId) {
  return signIntakeToken({ type: 'status', submissionId, exp: Date.now() + 60_000 }, SECRET);
}

test('returns 405 for a non-GET request', async () => {
  const res = await handler({ httpMethod: 'POST' }, {});
  assert.equal(res.statusCode, 405);
});

test('returns 400 when submissionId is missing', async () => {
  const res = await handler({ httpMethod: 'GET', queryStringParameters: {} }, {});
  assert.equal(res.statusCode, 400);
});

test('returns 401 when statusToken is missing', () => withEnv({ INTAKE_TOKEN_SECRET: SECRET }, async () => {
  const res = await handler({ httpMethod: 'GET', queryStringParameters: { submissionId: 'sub-1' } }, {});
  assert.equal(res.statusCode, 401);
}));

test('returns 401 when statusToken is bound to a DIFFERENT submissionId', () => withEnv({ INTAKE_TOKEN_SECRET: SECRET }, async () => {
  const statusToken = validStatusToken('sub-1');
  const res = await handler({ httpMethod: 'GET', queryStringParameters: { submissionId: 'sub-2', statusToken } }, {});
  assert.equal(res.statusCode, 401);
}));

test('returns 401 when statusToken is signed with the wrong secret', () => withEnv({ INTAKE_TOKEN_SECRET: SECRET }, async () => {
  const statusToken = signIntakeToken({ type: 'status', submissionId: 'sub-1', exp: Date.now() + 60_000 }, 'wrong-secret');
  const res = await handler({ httpMethod: 'GET', queryStringParameters: { submissionId: 'sub-1', statusToken } }, {});
  assert.equal(res.statusCode, 401);
}));

test('returns pending when no result exists yet', () => withEnv({ INTAKE_TOKEN_SECRET: SECRET }, async () => {
  const statusToken = validStatusToken('sub-1');
  const res = await handler({ httpMethod: 'GET', queryStringParameters: { submissionId: 'sub-1', statusToken } }, { readScoreResultImpl: async () => null });
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).status, 'pending');
}));

test('returns unavailable when the stored result says scoring failed', () => withEnv({ INTAKE_TOKEN_SECRET: SECRET }, async () => {
  const statusToken = validStatusToken('sub-1');
  const res = await handler({ httpMethod: 'GET', queryStringParameters: { submissionId: 'sub-1', statusToken } }, { readScoreResultImpl: async () => ({ status: 'unavailable', reason: 'unparseable_file' }) });
  assert.equal(JSON.parse(res.body).status, 'unavailable');
}));

test('returns ready with the score payload when the result is complete', () => withEnv({ INTAKE_TOKEN_SECRET: SECRET }, async () => {
  const statusToken = validStatusToken('sub-1');
  const stored = { status: 'ready', finalScore: 82, gates: { propertyType: 'PASS', market: 'PASS' }, gateFailed: false, categories: [{ key: 'dealSize', label: 'Deal Size', earned: 25, possible: 25, excluded: false, note: 'x' }] };
  const res = await handler({ httpMethod: 'GET', queryStringParameters: { submissionId: 'sub-1', statusToken } }, { readScoreResultImpl: async () => stored });
  const body = JSON.parse(res.body);
  assert.equal(body.status, 'ready');
  // The broker total is recomputed over the non-basis categories (audit 2026-12-10 #4): 25/25 -> 100,
  // not the stored finalScore.
  assert.equal(body.score, 100);
  assert.equal(body.categories.length, 1);
}));

test('returns unavailable (not a 502) when the store throws, e.g. MissingBlobsEnvironmentError', () => withEnv({ INTAKE_TOKEN_SECRET: SECRET }, async () => {
  const statusToken = validStatusToken('sub-1');
  const res = await handler(
    { httpMethod: 'GET', queryStringParameters: { submissionId: 'sub-1', statusToken } },
    { readScoreResultImpl: async () => { throw new Error('MissingBlobsEnvironmentError'); } },
  );
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).status, 'unavailable');
}));

// 2026-09-30 audit (oxfordra.net items 3 and 4).
test('never returns internalNote to the broker, even if the stored result carries it', () => withEnv({ INTAKE_TOKEN_SECRET: SECRET }, async () => {
  const statusToken = validStatusToken('sub-1');
  const stored = { status: 'ready', finalScore: 82, gates: { propertyType: 'PASS', market: 'PASS' }, gateFailed: false, coveragePct: 100, insufficientData: false, categories: [{ key: 'dealSize', label: 'Deal Size', earned: 25, possible: 25, excluded: false, note: 'd' }, { key: 'basis', label: 'Basis', earned: 0, possible: 25, excluded: false, note: 'Above the floor.', internalNote: 'SECRET floor of $230.12/SF' }] };
  const res = await handler({ httpMethod: 'GET', queryStringParameters: { submissionId: 'sub-1', statusToken } }, { readScoreResultImpl: async () => stored });
  assert.doesNotMatch(res.body, /SECRET|230\.12|internalNote/);
  // Basis now carries only the band and its fixed note (audit 2026-12-10 #4).
  assert.equal(JSON.parse(res.body).categories[1].band, 'does_not_clear');
}));

test('reports unavailable, not a score, when the stored result has insufficient data', () => withEnv({ INTAKE_TOKEN_SECRET: SECRET }, async () => {
  const statusToken = validStatusToken('sub-1');
  const stored = { status: 'ready', finalScore: null, gates: { propertyType: 'NOT_VERIFIED', market: 'NOT_VERIFIED' }, gateFailed: false, coveragePct: 35, insufficientData: true, categories: [] };
  const res = await handler({ httpMethod: 'GET', queryStringParameters: { submissionId: 'sub-1', statusToken } }, { readScoreResultImpl: async () => stored });
  assert.equal(JSON.parse(res.body).status, 'unavailable');
}));

// Audit 2026-12-10 high #4 (broker-score-rct-floor-oracle). The broker-visible payload must not let a
// counterparty recover the replacement-cost floor (basis earned points and the total built from them) or
// enumerate the RCT market list (the market gate and the market-fail cap). Owner decision 2026-12-11: show
// a coarse basis band, exclude basis from the broker total, report the market gate as NOT_VERIFIED.
function readyResult(overrides = {}) {
  return {
    status: 'ready', finalScore: 74, coveragePct: 100, insufficientData: false,
    gates: { propertyType: 'PASS', market: 'PASS' }, gateFailed: false,
    categories: [
      { key: 'dealSize', label: 'Deal Size', possible: 25, excluded: false, earned: 25, note: 'd' },
      { key: 'basis', label: 'Acquisition Basis vs. Replacement Cost', possible: 25, excluded: false, earned: 13, note: 'b', internalNote: 'floor $123.45/SF' },
      { key: 'buildingSize', label: 'Building Size', possible: 20, excluded: false, earned: 20, note: 's' },
      { key: 'clearHeight', label: 'Clear Height', possible: 15, excluded: false, earned: 0, note: 'h' },
      { key: 'complexity', label: 'Complexity / Value-Add Fit', possible: 15, excluded: true, earned: null, note: 'c' },
    ],
    ...overrides,
  };
}
async function brokerBody(stored) {
  const statusToken = validStatusToken('sub-1');
  return withEnv({ INTAKE_TOKEN_SECRET: SECRET }, async () => {
    const res = await handler({ httpMethod: 'GET', queryStringParameters: { submissionId: 'sub-1', statusToken } }, { readScoreResultImpl: async () => stored });
    return { raw: res.body, body: JSON.parse(res.body) };
  });
}

test('RCT oracle: the basis row carries a band, never earned or possible points', async () => {
  const { body } = await brokerBody(readyResult());
  const basis = body.categories.find((c) => c.key === 'basis');
  assert.equal(basis.band, 'clears');
  assert.equal('earned' in basis, false);
  assert.equal('possible' in basis, false);
});

test('RCT oracle: basis band values (clears / does_not_clear / not_assessed)', async () => {
  const cat = (b) => readyResult({ categories: [readyResult().categories[0], { key: 'basis', label: 'B', possible: 25, ...b, note: 'n' }] });
  assert.equal((await brokerBody(cat({ excluded: false, earned: 25 }))).body.categories[1].band, 'clears');
  assert.equal((await brokerBody(cat({ excluded: false, earned: 1 }))).body.categories[1].band, 'clears');
  assert.equal((await brokerBody(cat({ excluded: false, earned: 0 }))).body.categories[1].band, 'does_not_clear');
  assert.equal((await brokerBody(cat({ excluded: true, earned: null }))).body.categories[1].band, 'not_assessed');
});

test('RCT oracle: the broker total excludes basis (recomputed over the other included categories)', async () => {
  // dealSize 25/25 + buildingSize 20/20 + clearHeight 0/15 = 45/60 -> 75; complexity excluded.
  const { body } = await brokerBody(readyResult());
  assert.equal(body.score, 75);
  // Moving the basis points must not move the broker total.
  const other = readyResult();
  other.categories[1] = { ...other.categories[1], earned: 25 };
  assert.equal((await brokerBody(other)).body.score, 75);
});

test('RCT oracle: the market gate is NOT_VERIFIED and a market FAIL neither caps nor flags', async () => {
  const { body } = await brokerBody(readyResult({ gates: { propertyType: 'PASS', market: 'FAIL' }, gateFailed: true, finalScore: 30 }));
  assert.equal(body.gates.market, 'NOT_VERIFIED');
  assert.equal(body.gateFailed, false);
  assert.equal(body.score, 75);
  const pass = (await brokerBody(readyResult())).body;
  assert.equal(pass.gates.market, 'NOT_VERIFIED');
});

test('RCT oracle: a property-type FAIL still caps the broker total and flags gateFailed', async () => {
  const { body } = await brokerBody(readyResult({ gates: { propertyType: 'FAIL', market: 'PASS' }, gateFailed: true }));
  assert.equal(body.gateFailed, true);
  assert.equal(body.gates.propertyType, 'FAIL');
  assert.equal(body.score, 30);
});

test('RCT oracle: no category other than basis is ever reshaped, and internalNote never leaves', async () => {
  const { raw, body } = await brokerBody(readyResult());
  assert.doesNotMatch(raw, /internalNote|123\.45/);
  const deal = body.categories.find((c) => c.key === 'dealSize');
  assert.deepEqual(deal, { key: 'dealSize', label: 'Deal Size', possible: 25, excluded: false, earned: 25, note: 'd' });
});

test('RCT oracle: with only basis scorable the broker sees unavailable, never a basis-derived score', async () => {
  const only = readyResult({ categories: [
    { key: 'basis', label: 'B', possible: 25, excluded: false, earned: 25, note: 'n' },
    { key: 'dealSize', label: 'Deal Size', possible: 25, excluded: true, earned: null, note: 'd' },
  ] });
  assert.equal((await brokerBody(only)).body.status, 'unavailable');
});

// REFUTE 2026-12-11 follow-ups (C1-C4).
test('RCT oracle: the basis row is exactly {key,label,band,excluded,note} with the fixed band note', async () => {
  const notes = {};
  for (const [earned, excluded] of [[25, false], [0, false], [null, true]]) {
    const r = readyResult();
    r.categories[1] = { ...r.categories[1], earned, excluded, note: 'ENGINE NOTE meaningful margin' };
    const { raw, body } = await brokerBody(r);
    const basis = body.categories.find((c) => c.key === 'basis');
    assert.deepEqual(Object.keys(basis).sort(), ['band', 'excluded', 'key', 'label', 'note']);
    assert.doesNotMatch(raw, /ENGINE NOTE/);
    notes[basis.band] = basis.note;
  }
  assert.deepEqual(Object.keys(notes).sort(), ['clears', 'does_not_clear', 'not_assessed']);
  assert.equal(new Set(Object.values(notes)).size, 3);
});

test('RCT oracle: the broker total rounds half-up (25/45 -> 56), it does not floor or pass the stored score', async () => {
  const r = readyResult({ finalScore: 99 });
  r.categories[0] = { ...r.categories[0], earned: 25 };            // dealSize 25/25
  r.categories[2] = { ...r.categories[2], earned: 0 };             // buildingSize 0/20
  r.categories[3] = { ...r.categories[3], excluded: true, earned: null }; // clearHeight excluded
  // 25/45 = 55.6 -> 56 (Math.floor would give 55); non-basis coverage 45/75 = 60% (at the floor, shown).
  assert.equal((await brokerBody(r)).body.score, 56);
});

test('RCT oracle: a property-type FAIL is exempt from the coverage floor and stays capped', async () => {
  const r = readyResult({ gates: { propertyType: 'FAIL', market: 'PASS' }, gateFailed: true });
  r.categories = [
    { key: 'dealSize', label: 'Deal Size', possible: 25, excluded: false, earned: 25, note: 'd' },
    { key: 'basis', label: 'B', possible: 25, excluded: true, earned: null, note: 'b' },
    { key: 'buildingSize', label: 'Building Size', possible: 20, excluded: true, earned: null, note: 's' },
    { key: 'clearHeight', label: 'Clear Height', possible: 15, excluded: true, earned: null, note: 'h' },
    { key: 'complexity', label: 'Complexity', possible: 15, excluded: true, earned: null, note: 'c' },
  ];
  // Non-basis coverage 25/75 = 33% is below the floor, but the FAIL exemption shows the capped score.
  const { body } = await brokerBody(r);
  assert.equal(body.status, 'ready');
  assert.equal(body.gateFailed, true);
  assert.equal(body.score, 30);
});

test('RCT oracle (C1/C2): a thin OM is treated the same on and off the RCT market list (real engine)', async () => {
  const { scoreDeal } = require('../../netlify/functions/_shared/broker-score-engine.js');
  const bench = { marketToRctLowPerSF: { Testville: 100 }, proxyMarkets: [],
    vintageFloor: { earlyYear: 1970, lateYear: 2020, earlyPct: 0.5, latePct: 0.2 } };
  const thin = { askingPrice: 2_000_000, clearHeightFt: 20, city: 'Somewhere', state: 'OH', assetClass: 'industrial' };
  const priceOnly = { askingPrice: 2_000_000, city: 'Somewhere', state: 'OH', assetClass: 'industrial' };
  for (const ex of [thin, priceOnly]) {
    const on = { status: 'ready', ...scoreDeal({ ...ex, matchedRctMarket: 'Testville' }, bench) };
    const off = { status: 'ready', ...scoreDeal({ ...ex, matchedRctMarket: null }, bench) };
    const a = (await brokerBody(on)).body; const b = (await brokerBody(off)).body;
    assert.equal(a.status, b.status, 'ready-vs-unavailable must not depend on market membership');
    assert.equal(a.status, 'unavailable', 'a thin OM never shows a score');
  }
  // No SF, so basis is excluded either way. Engine coverage 55/100 marks the ON-list result insufficient
  // while the OFF-list market FAIL is exempt; non-basis coverage 55/75 = 73% shows a score for both.
  // This pins the handler NOT honouring the engine's coverage-based insufficientData.
  const noSf = { askingPrice: 2_000_000, clearHeightFt: 20, valueAddSignals: ['vacancy', 'deferred_maintenance'],
    city: 'Somewhere', state: 'OH', assetClass: 'industrial' };
  const onR = { status: 'ready', ...scoreDeal({ ...noSf, matchedRctMarket: 'Testville' }, bench) };
  const offR = { status: 'ready', ...scoreDeal({ ...noSf, matchedRctMarket: null }, bench) };
  assert.equal(onR.insufficientData, true, 'fixture: engine marks the on-list result insufficient');
  assert.equal(offR.insufficientData, false, 'fixture: engine exempts the off-list market FAIL');
  const a = (await brokerBody(onR)).body; const b = (await brokerBody(offR)).body;
  assert.equal(a.status, 'ready');
  assert.deepEqual(a, b, 'on-list and off-list broker views are identical');
});

test('RCT oracle: a stored result without needsReview falls back to insufficientData', async () => {
  const r = readyResult({ insufficientData: true });
  delete r.needsReview;
  assert.equal((await brokerBody(r)).body.status, 'unavailable');
  assert.equal((await brokerBody(readyResult({ insufficientData: true, needsReview: true }))).body.status, 'unavailable');
});
