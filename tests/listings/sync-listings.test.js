'use strict';
// sync-listings.mjs planSync — pure diff + fail-closed guards between two
// independent reads of the public LoopNet pages and data/listings.json.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const url = require('node:url');

const ROOT = path.resolve(__dirname, '..', '..');
const load = () => import(url.pathToFileURL(path.join(ROOT, 'scripts', 'sync-listings.mjs')).href);
// Frozen fixture, NOT data/listings.json: the live data changes with every sync
// PR and must never be able to break these tests.
const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixture-listings.json'), 'utf8'));
const clone = (x) => JSON.parse(JSON.stringify(x));

// A scrape that mirrors the current data exactly.
function mirror() {
  return DATA.map((p) => ({
    address: p.subtitle || p.name, city: p.city, state: p.state,
    units: p.units.map((u) => {
      const o = { suite: u.suite, sf: u.sf, rate: parseFloat(u.rate.slice(1)), rateType: u.rateType };
      if (u.sfMax) o.sfMax = u.sfMax;
      return o;
    }),
  }));
}

test('identical read -> noop, data untouched', async () => {
  const { planSync } = await load();
  const r = planSync(DATA, { reads: [mirror(), mirror()] });
  assert.strictEqual(r.action, 'noop');
  assert.deepStrictEqual(r.next, DATA);
});

test('rate change, leased unit, new unit -> apply with summary', async () => {
  const { planSync } = await load();
  const s = mirror();
  s[0].units[0].rate = 12.5;                       // Zettler 2016 repriced
  s[2].units.pop();                                // Zettler 2002 leased
  s[5].units.push({ suite: '112', sf: 1000, rate: 11, rateType: '+UTIL' });
  const r = planSync(DATA, { reads: [s, clone(s)] });
  assert.strictEqual(r.action, 'apply');
  assert.strictEqual(r.next[0].units[0].rate, '$12.50');
  assert.strictEqual(r.next[2].units.length, 1);
  assert.deepStrictEqual(r.next[5].units[2], { suite: '112', sf: 1000, sfLabel: '1,000 SF', rate: '$11.00', rateType: '+UTIL', use: 'Retail' });
  assert.strictEqual(r.changes.length, 3);
  assert.strictEqual(DATA[0].units[0].rate, '$11.67', 'input must not be mutated');
});

test('property gone from LoopNet -> removed', async () => {
  const { planSync } = await load();
  const s = mirror().slice(1);
  const r = planSync(DATA, { reads: [s, s] });
  assert.strictEqual(r.action, 'apply');
  assert.strictEqual(r.next.length, DATA.length - 1);
  assert.ok(r.changes.some((c) => /removed.*2012-2026 Zettler Rd/.test(c)));
});

test('new property is flagged, never auto-added (needs photo + lat/lng)', async () => {
  const { planSync } = await load();
  const s = mirror();
  s.push({ address: '55 New Plant Ct', city: 'Owings Mills', state: 'MD', units: [{ suite: 'A', sf: 3000, rate: 12, rateType: 'NNN' }] });
  const r = planSync(DATA, { reads: [s, s] });
  assert.strictEqual(r.action, 'noop');
  assert.strictEqual(r.next.length, DATA.length);
  assert.strictEqual(r.needsInput.length, 1);
  assert.match(r.needsInput[0], /55 New Plant Ct/);
});

test('fail closed: empty read, or fewer than two reads', async () => {
  const { planSync } = await load();
  for (const scraped of [{ reads: [[], []] }, { reads: [mirror()] }, { reads: mirror() }, {}]) {
    const r = planSync(DATA, scraped);
    assert.strictEqual(r.action, 'alert');
    assert.deepStrictEqual(r.next, DATA);
  }
});

test('fail closed: more than half the units vanish in one run', async () => {
  const { planSync } = await load();
  const s = mirror().slice(0, 1); // 1 of 8 units left on LoopNet (+2 pinned) = 3 of 8
  const r = planSync(DATA, { reads: [s, s] });
  assert.strictEqual(r.action, 'alert');
  assert.match(r.reasons.join(' '), /50%/);
  assert.deepStrictEqual(r.next, DATA);
});

test('fail closed: the two reads disagree', async () => {
  const { planSync } = await load();
  const d = mirror(); const p = mirror();
  d[0].units[0].rate = 12.5;
  const r = planSync(DATA, { reads: [d, p] });
  assert.strictEqual(r.action, 'alert');
  assert.match(r.reasons.join(' '), /disagree/);
});

test('fail closed: malformed unit (no sf, unknown rate type, ambiguous match)', async () => {
  const { planSync } = await load();
  const a = mirror(); delete a[0].units[0].sf;
  assert.strictEqual(planSync(DATA, { reads: [a, a] }).action, 'alert');
  const b = mirror(); b[0].units[0].rateType = 'FSG';
  assert.strictEqual(planSync(DATA, { reads: [b, b] }).action, 'alert');
  const c = mirror(); c.push(clone(c[0]));
  assert.strictEqual(planSync(DATA, { reads: [c, c] }).action, 'alert');
});

test('FAQ copy drift is warned, not rewritten', async () => {
  const { planSync } = await load();
  const s = mirror();
  s[5].units.push({ suite: '200', sf: 9000, rate: 9, rateType: '+UTIL' });
  const r = planSync(DATA, { reads: [s, s] });
  assert.strictEqual(r.action, 'apply');
  assert.ok(r.warnings.some((w) => /FAQ/.test(w)));
});

test('standing exclusions: Scott Manhoff listings and anything in Potomac never reach the site', async () => {
  const { planSync } = await load();
  const s = mirror();
  s.push({ address: '100 Broker Way', city: 'Rockville', state: 'MD', brokers: ['Gabriel Goldberg', ' scott  MANHOFF '], units: [{ suite: '1', sf: 2000, rate: 20, rateType: 'NNN' }] });
  s.push({ address: '200 River Rd', city: 'Potomac', state: 'MD', units: [{ suite: '1', sf: 2000, rate: 30, rateType: 'NNN' }] });
  const r = planSync(DATA, { reads: [s, mirror()] }); // excluded rows do not count as a disagreement either
  assert.strictEqual(r.action, 'noop');
  assert.deepStrictEqual(r.needsInput, []);
  assert.deepStrictEqual(r.next, DATA);
});

test('loopnetId wins over address: a LoopNet address that differs from the site still matches', async () => {
  const { planSync } = await load();
  const cur = clone(DATA);
  cur[3].loopnetId = '33776831';
  const s = mirror();
  Object.assign(s[3], { loopnetId: '33776831', address: '2205 Northwood Dr', city: 'Salisbury' });
  s[3].units[0].sfMax = 3600;
  const r = planSync(cur, { reads: [s, clone(s)] });
  assert.strictEqual(r.action, 'apply');
  assert.deepStrictEqual(r.needsInput, []);
  assert.strictEqual(r.next[3].units[0].sfMax, 3600);
  assert.strictEqual(r.next[3].city, 'Easton', 'site-owned fields are never overwritten by the read');
});

test('pinned listing survives even though LoopNet does not list it', async () => {
  const { planSync } = await load();
  const cur = clone(DATA);
  cur[2].pinned = true;                 // 2000-2002 Zettler Rd
  const s = mirror().filter((_, i) => i !== 2);
  const r = planSync(cur, { reads: [s, clone(s)] });
  assert.strictEqual(r.action, 'noop');
  assert.deepStrictEqual(r.next, cur);
});

test('for-sale listings are excluded', async () => {
  const { planSync } = await load();
  const s = mirror();
  s.push({ address: '3 Condos in Cascades Professional Center', city: 'Sterling', state: 'VA', forSale: true, units: [] });
  const r = planSync(DATA, { reads: [s, clone(s)] });
  assert.strictEqual(r.action, 'noop');
  assert.deepStrictEqual(r.needsInput, []);
});

test('rate type: carried forward per unit, else the property-uniform type; mixed-type property flags the new unit', async () => {
  const { planSync } = await load();
  const s = mirror();
  delete s[0].units[0].rateType;
  s[0].units[0].rate = 12;
  s[0].units.push({ suite: '2020', sf: 1800, rate: 12, use: 'Industrial' });
  const r = planSync(DATA, { reads: [s, clone(s)] });
  assert.strictEqual(r.action, 'apply');
  assert.deepStrictEqual(r.next[0].units.map((u) => [u.suite, u.rate, u.rateType, u.use]),
    [['2016', '$12.00', 'MG', 'Flex'], ['2020', '$12.00', 'MG', 'Industrial']]);

  const cur = clone(DATA);
  cur[5].units[1].rateType = 'NNN';            // mixed types at Raytown
  const m = mirror();
  m[5].units[1].rateType = 'NNN';
  m[5].units.push({ suite: '112', sf: 1000, rate: 11 });
  const r2 = planSync(cur, { reads: [m, clone(m)] });
  assert.strictEqual(r2.next[5].units.length, 2);
  assert.ok(r2.needsInput.some((x) => /112/.test(x) && /rate type/.test(x)));
});

test('availability date survives the sync', async () => {
  const { planSync } = await load();
  const cur = clone(DATA);
  cur[0].units[0].avail = 'Available January 2027';
  assert.strictEqual(planSync(cur, { reads: [mirror(), mirror()] }).action, 'noop');
  const s = mirror();
  s[0].units[0].rate = 12.5;
  const u = planSync(cur, { reads: [s, clone(s)] }).next[0].units[0];
  assert.strictEqual(u.rate, '$12.50');
  assert.strictEqual(u.avail, 'Available January 2027');
});

// --- The site is ahead of LoopNet (2027-01-01) ------------------------------
// Frozen copy of the ten suites with 3D tours, which LoopNet does not match yet.
const unit = (suite, sf, rate, rateType, use, tour) => ({
  suite, sf, sfLabel: `${sf.toLocaleString('en-US')} SF`, rate, rateType, use,
  avail: 'Available now', tour, agent: 'Example Brokerage', agentRole: 'Leasing agent',
});
let nextId = 1;
const property = (name, city, state, loopnetId, units, extra) => ({
  id: nextId, name, city, state, market: state === 'MD' ? 'Maryland' : state === 'MO' ? 'Kansas City' : 'Columbus',
  category: 'Flex', lat: state === 'MD' ? 38.77012 : state === 'MO' ? 39.00512 : 39.93064, lng: state === 'MD' ? -76.07012 : state === 'MO' ? -94.46512 : -82.91113,
  img: '/images/10-zettler-2012-2026-exterior-.jpg', imgW: 800, slug: `x-${nextId++}`, desc: 'x', ...(loopnetId ? { loopnetId } : {}), ...extra, units,
});
const SITE = [
  property('2000-2002 Zettler Rd', 'Columbus', 'OH', null, [unit('2000', 5000, '$10.50', 'MG', 'Industrial', 'zettler-2000')], { pinned: true }),
  property('Northwood Business Center', 'Salisbury', 'MD', '33776831', [
    unit('B15', 1200, '$10.99', '+UTIL', 'Flex', 'northwood-b15'), unit('C14-15', 2400, '$10.99', '+UTIL', 'Industrial', 'northwood-c14-c15')], { subtitle: '2203 Northwood Dr' }),
  property('2800-2826 Banwick Rd', 'Columbus', 'OH', '39958427', [
    unit('2800', 1500, '$13.20', 'MG', 'Flex', 'banwick-2800'), unit('2808', 1500, '$13.20', 'MG', 'Flex', 'banwick-2808')]),
  property('9620 E State Route 350', 'Raytown', 'MO', '33608684', [unit('105', 2943, '$8.50', 'NNN', 'Flex', 'route-350-105')]),
  property('1100 Rarig Ave', 'Columbus', 'OH', '33272230', [
    unit('G-H', 3000, '$13.00', 'MG', 'Flex', 'rarig-g-h'), unit('F, I and J', 4800, '$12.50', 'MG', 'Industrial', 'rarig-f-i-j')]),
  property('9050 Red Branch Rd', 'Columbia', 'MD', '30496667', [unit('H', 5000, '$13.95', 'NNN', 'Flex', 'red-branch-h')]),
  property('Easton Technology Center', 'Easton', 'MD', '5166229', [unit('202', 1500, '$15.60', 'MG', 'Flex', 'information-lane-202')], { subtitle: '29000 Information Ln' }),
];
// LoopNet exactly as the site has it; `edit` then makes it differ. Rate types are left out, as on LoopNet.
function siteRead(edit = () => {}) {
  const read = SITE.map((p) => ({
    ...(p.loopnetId ? { loopnetId: p.loopnetId } : {}), address: p.subtitle || p.name, city: p.city, state: p.state,
    units: p.units.map((u) => ({ suite: u.suite, sf: u.sf, rate: parseFloat(u.rate.slice(1)), use: u.use })),
  }));
  const at = (address) => read.find((p) => p.address.includes(address));
  edit(at, read);
  return read;
}
async function plan(edit, cur = SITE) {
  const { planSync } = await load();
  const s = siteRead(edit);
  const before = clone(cur);
  const r = planSync(cur, { reads: [s, clone(s)] });
  assert.deepStrictEqual(cur, before, 'input must not be mutated');
  return r;
}
function assertAlert(r, re, cur = SITE) {
  assert.strictEqual(r.action, 'alert', JSON.stringify(r.changes));
  assert.match(r.reasons.join('\n'), re);
  assert.deepStrictEqual(r.next, cur);
  assert.deepStrictEqual(r.changes, []);
}
const extra = (suite, sf = 1800, rate = 13) => ({ suite, sf, rate, use: 'Flex' });
// The same listings with no 3D tours, to prove a guard does not lean on the tour guard.
const noTours = () => SITE.map((p) => ({ ...p, units: p.units.map(({ tour, ...u }) => u) }));

test('a LoopNet that matches the site is a noop', async () => {
  const r = await plan();
  assert.strictEqual(r.action, 'noop');
  assert.deepStrictEqual(r.next, SITE);
});

// Two smaller sizes offered from one listed suite. LoopNet carries only the whole.
const withParts = (edit = (u) => u) => SITE.map((p) => (p.name !== '1100 Rarig Ave' ? p : { ...p, units: [...p.units,
  ...[unit('F and I', 3000, '$13.00', 'MG', 'Industrial', 'rarig-f-i'), unit('J', 1800, '$13.00', 'MG', 'Industrial', 'rarig-j')]
    .map((u) => edit({ ...u, partOf: 'F, I and J' }))] }));

test('smaller sizes inside a listed suite are kept and never compared with LoopNet', async () => {
  const cur = withParts();
  const same = await plan(undefined, cur);
  assert.strictEqual(same.action, 'noop');
  assert.deepStrictEqual(same.next, cur);
  const added = await plan((at) => at('Banwick').units.push({ ...extra('2812'), rateType: 'MG' }), cur);
  assert.strictEqual(added.action, 'apply', added.reasons.join());
  assert.deepStrictEqual(added.next.find((p) => /Rarig/.test(p.name)), cur.find((p) => /Rarig/.test(p.name)));
  // LoopNet listing one of them on its own would count the space twice; losing the whole takes the sizes with it.
  assertAlert(await plan((at) => at('Rarig').units.push(extra('J')), cur), /Suite J overlaps Suite F, I and J/, cur);
  assertAlert(await plan((at) => at('Rarig').units.pop(), cur), /Suite J has a 3D tour but Suite F, I and J, which it is part of, changed/, cur);
  const plain = noTours().map((p, i) => ({ ...p, units: withParts(({ tour, ...u }) => u)[i].units.map(({ tour, ...u }) => u) }));
  const gone = await plan((at) => at('Rarig').units.pop(), plain);
  assert.strictEqual(gone.action, 'apply', gone.reasons.join());
  assert.deepStrictEqual(gone.next.find((p) => /Rarig/.test(p.name)).units.map((u) => u.suite), ['G-H']);
});

test('gap 1: a suite that is part of one we list is never added beside it', async () => {
  for (const cur of [SITE, noTours()]) {
    assertAlert(await plan((at) => at('Rarig').units.push(extra('J')), cur), /Suite J overlaps/, cur);
    // Split, merged or only partly the same: LoopNet groups the space differently.
    assertAlert(await plan((at) => { at('Rarig').units[1] = extra('J'); }, cur), /Suite J overlaps/, cur);
    assertAlert(await plan((at) => { at('Rarig').units[1] = extra('F-J', 4800, 12.5); }, cur), /overlaps/, cur);
    assertAlert(await plan((at) => at('Northwood').units.push(extra('C15', 1200)), cur), /Suite C15 overlaps/, cur);
  }
});

test('a suite number LoopNet writes with its letter missing or added is still the same space', async () => {
  const cur = noTours();
  assertAlert(await plan((at) => at('Northwood').units.push(extra('5-6'))), /taken off the site/);
  assertAlert(await plan((at) => at('Northwood').units.push(extra('15')), cur), /Suite 15 overlaps/, cur);
  for (const name of ['202A', '202-A']) assertAlert(await plan((at) => at('Information').units.push(extra(name)), cur), new RegExp(`Suite ${name} overlaps`), cur);
});

test('a whole building, a street number in the name, or a short or reversed range still counts as the same space', async () => {
  const cur = noTours();
  const taken = [['Northwood', 'C'], ['Northwood', 'B-C'], ['Route 350', '106-08'], ['Route 350', '106-8'], ['Route 350', '109-106'], ['Banwick', '2801-03'], ['Information', '401-03']];
  for (const [address, name] of taken) assertAlert(await plan((at) => at(address).units.push(extra(name)), cur), /taken off the site/, cur);
  const double = [['Rarig', '1100-J'], ['Rarig', '1100J'], ['Rarig', 'J1'], ['Rarig', 'K-E'], ['Red Branch', '9050-H'], ['Red Branch', 'H-1'], ['Banwick', '2806-10']];
  for (const [address, name] of double) assertAlert(await plan((at) => at(address).units.push(extra(name)), cur), new RegExp(`Suite ${name} overlaps`), cur);
  for (const name of ['106A-109', 'C4A-C7A', 'B14-C15']) assertAlert(await plan((at) => at('Route 350').units.push(extra(name)), cur), /cannot tell which suite/, cur);
  // Renamed rather than added: ours must not be swapped for it.
  for (const name of ['9050-H', 'H1']) assertAlert(await plan((at) => { at('Red Branch').units[0].suite = name; }, cur), /overlaps Suite H/, cur);
});

test('a shortened number that cannot be read cleanly alerts instead of being guessed', async () => {
  const cur = noTours();
  const names = [['Route 350', '9620-107'], ['Route 350', '9620-105'], ['Information', '29000-402'], ['Northwood', '2203-5'], ['Route 350', '106/7'], ['Route 350', '106 & 08'],
    ['Route 350', '106, 7, 8'], ['Route 350', '104/5'], ['Banwick', '2806/08'], ['Banwick', '2801/2'], ['Information', '401/2'], ['Route 350', '106-07-08'], ['Route 350', '106-109-10'], ['Route 350', '106-109-110'], ['Northwood', 'C4-C7-C9']];
  for (const [address, name] of names) assertAlert(await plan((at) => at(address).units.push(extra(name)), cur), /cannot tell which suite|taken off the site/, cur);
  assertAlert(await plan((at) => { at('Information').units[0].suite = '29000-202'; }, cur), /Suite 29000-202 overlaps Suite 202/, cur);
  assertAlert(await plan((at) => { at('Route 350').units[0].suite = '9620-105'; at('Route 350').units.push(extra('106')); }, cur), /cannot tell which suite/, cur);
  assertAlert(await plan((at) => { at('Route 350').units[0].suite = '9620-105'; }, cur), /cannot tell which suite/, cur);
});

test('a new suite beside a listed one whose name has no suite number alerts', async () => {
  const cur = noTours();
  cur[5].units[0].suite = 'Building C';
  assertAlert(await plan((at) => { at('Red Branch').units[0].suite = 'Building C'; at('Red Branch').units.push(extra('C7')); }, cur), /cannot tell which suite "Building C"/, cur);
});

test('new suites that share nothing with ours still sync', async () => {
  const cur = noTours();
  for (const [address, name] of [['Northwood', 'C7-8'], ['Northwood', 'B14'], ['Banwick', '2810'], ['Route 350', '106'], ['Information', '403'], ['Rarig', 'E']]) {
    const r = await plan((at) => at(address).units.push(extra(name)), cur);
    assert.strictEqual(r.action, 'apply', `${name}: ${r.reasons.join('; ')}`);
    assert.strictEqual(r.changes.length, 1, name);
  }
});

test('two suites the site lists side by side do not alert when LoopNet matches', async () => {
  const cur = noTours();
  cur[6] = { ...cur[6], units: [...cur[6].units, { suite: '202A', sf: 1500, sfLabel: '1,500 SF', rate: '$15.20', rateType: 'MG', use: 'Flex' }] };
  const r = await plan((at) => at('Information').units.push(extra('202A', 1500, 15.2)), cur);
  assert.strictEqual(r.action, 'noop', r.reasons.join('; '));
});

test('tours hold even when nothing LoopNet shows at the property can be used', async () => {
  const cur = clone(SITE);
  cur[1].units[1].rateType = 'MG'; // mixed types, so a new suite has no rate type to inherit
  assertAlert(await plan((at) => { at('Northwood').units = [extra('A1')]; }, cur), /Suite B15.*3D tour.*not on LoopNet/, cur);
});

test('gap 1: two entries on LoopNet for the same space alert, even when both are new', async () => {
  const cur = noTours();
  assertAlert(await plan((at) => at('Red Branch').units.push(extra('K-L'), extra('L')), cur), /Suite K-L and Suite L/, cur);
  assertAlert(await plan((at) => at('Red Branch').units.push(extra('Suite H')), cur), /same space/, cur);
});

test('gap 1: a space LoopNet names without a suite number cannot be told apart, so it alerts', async () => {
  const cur = noTours();
  for (const name of ['1st Floor', 'Entire Building', 'FIJ']) {
    assertAlert(await plan((at) => at('Rarig').units.push(extra(name)), cur), /cannot tell which suite/, cur);
  }
});

test('gap 2: another spelling of a suite we list is the same suite, and keeps our name and site fields', async () => {
  const spellings = [['Rarig', 1, ['F-I-J', 'F, I, J', 'F/I/J', 'F & I & J', 'Suites F, I & J', 'f i j', 'J, I and F']],
    ['Rarig', 0, ['G & H', 'G and H', 'Units G-H', 'H/G']],
    ['Northwood', 0, ['B-15', 'B 15', 'Ste B15', '#B15']],
    ['Northwood', 1, ['C14-C15', 'C14 & C15', 'C14, 15', 'C-14-15', 'C14/15', 'C14\u201315']],
    ['Information', 0, ['Suite 202', 'Ste. 202', '1st Floor, Ste 202']]];
  for (const [address, i, names] of spellings) for (const name of names) {
    const r = await plan((at) => { at(address).units[i].suite = name; });
    assert.strictEqual(r.action, 'noop', `${name}: ${r.reasons.join('; ')}`);
    assert.deepStrictEqual(r.next, SITE, name);
  }
});

test('gap 2: a respelled suite without a tour is updated in place, not replaced', async () => {
  const cur = noTours();
  const r = await plan((at) => { Object.assign(at('Rarig').units[1], { suite: 'F-I-J', rate: 12 }); }, cur);
  assert.strictEqual(r.action, 'apply');
  assert.strictEqual(r.changes.length, 1);
  assert.deepStrictEqual(r.next[4].units[1], { ...cur[4].units[1], rate: '$12.00' });
});

test('gap 3: a suite we took off the site is never brought back', async () => {
  const back = [['Zettler', '2002'], ['Northwood', 'C5-6'], ['Northwood', 'C5'], ['Banwick', '2802'], ['Route 350', '107-108'], ['Route 350', 'Suite 108'], ['Information', '402']];
  for (const cur of [SITE, noTours()]) for (const [address, suite] of back) {
    assertAlert(await plan((at) => at(address).units.push(extra(suite)), cur), /taken off the site/, cur);
  }
});

test('gap 3: a suite we took off is caught on a building the site no longer lists, by id or by address', async () => {
  for (const id of [{ loopnetId: '41318384' }, {}]) {
    assertAlert(await plan((at, read) => read.push({ ...id, address: '384-398 Morrison Rd', city: 'Columbus', state: 'OH', units: [extra('386', 1800, 9)] })), /Morrison.*386.*taken off the site/);
  }
});

test('gap 3: a suite put back on the site by hand syncs again', async () => {
  const cur = noTours();
  cur[6] = { ...cur[6], units: [...cur[6].units, { suite: '402', sf: 1500, sfLabel: '1,500 SF', rate: '$15.20', rateType: 'MG', use: 'Flex' }] };
  const r = await plan((at) => at('Information').units.push(extra('402', 1500, 15.2)), cur);
  assert.strictEqual(r.action, 'noop', r.reasons.join('; '));
});

test('gap 3: a suite with a 3D tour is never dropped, whether its unit or its whole property is missing', async () => {
  assertAlert(await plan((at) => at('Banwick').units.shift()), /Suite 2800.*3D tour.*not on LoopNet/);
  assertAlert(await plan((at, read) => read.splice(read.indexOf(at('Route 350')), 1)), /Suite 105.*3D tour.*not on LoopNet/);
});

test('gaps 3 and 4: a suite with a 3D tour is never repriced, resized or otherwise changed', async () => {
  const edits = [{ rate: 8 }, { sf: 4960 }, { sfMax: 6000 }, { rateType: 'NNN' }];
  for (const e of edits) assertAlert(await plan((at) => Object.assign(at('Zettler').units[0], e)), /Suite 2000.*3D tour/);
  const r = await plan((at) => Object.assign(at('Zettler').units[0], { rate: 8 }));
  assert.match(r.reasons.join('\n'), /\$10\.50.*\$8\.00/);
});

test('one guard holds the whole run back and says what else it held', async () => {
  const cur = SITE.map((p, i) => (i === 5 ? noTours()[5] : p));
  const r = await plan((at, read) => {
    at('Zettler').units[0].rate = 8;
    at('Red Branch').units[0].rate = 14;
    read.push({ address: '55 New Plant Ct', city: 'Owings Mills', state: 'MD', units: [extra('A')] });
  }, cur);
  assertAlert(r, /also held back.*Red Branch/, cur);
  assert.match(r.needsInput.join(), /55 New Plant Ct/);
  assert.match(r.reasons.join('\n'), /also needs your input.*55 New Plant Ct/, 'the alert email carries only the reasons');
});

test('the replay from the review: LoopNet as it stood in November 2026 changes nothing', async () => {
  const { planSync } = await load();
  const at = (loopnetId, address, city, state, ...units) => ({ loopnetId, address, city, state, units: units.map(([suite, sf, rate, sfMax]) => ({ suite, sf, rate, ...(sfMax ? { sfMax } : {}) })) });
  const read = [
    at('41318384', '384-398 Morrison Rd', 'Columbus', 'OH', ['386', 1800, 9]),
    at('33776831', '2205 Northwood Dr', 'Salisbury', 'MD', ['C5-6', 1200, 10.99, 2400], ['B15', 1200, 10.99]),
    at('39958427', '2800-2826 Banwick Rd', 'Columbus', 'OH', ['2808', 1500, 13.2], ['2802', 1500, 13.2]),
    at('33608684', '9620 E State Route 350', 'Raytown', 'MO', ['107-108', 2872, 9.99, 5745]),
    at('33272230', '1100 Rarig Ave', 'Columbus', 'OH', ['J', 1800, 13], ['G-H', 3000, 13]),
    at('30496667', '9050 Red Branch Rd', 'Columbia', 'MD', ['H', 5000, 13.95]),
    at('5166229', '29000 Information Ln', 'Easton', 'MD', ['402', 1500, 15.2, 3000], ['202', 1500, 15.2, 3000]),
  ];
  for (const cur of [SITE, noTours()]) {
    const r = planSync(cur, { reads: [read, clone(read)] });
    assertAlert(r, /taken off the site/, cur);
    for (const s of ['386', 'C5-6', '2802', '107-108', '402']) assert.ok(r.reasons.some((x) => x.includes(`Suite ${s} `)), s);
    // A suite named as a problem is not also offered as a change or as a property to add.
    assert.ok(!r.reasons.some((x) => /new unit|needs your input/.test(x)), r.reasons.join('\n'));
    assert.deepStrictEqual(r.needsInput, []);
  }
});
