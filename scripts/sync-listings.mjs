/**
 * sync-listings.mjs — reconcile a LoopNet read against data/listings.json.
 *
 * LoopNet has no API and 403s non-browser fetches, so the READ is done by the
 * weekly scheduled task in a real browser: the public company page
 * (LOOPNET_COMPANY_URL) plus each listing's detail page, read TWICE. That task
 * hands this script one JSON file:
 *
 *   { "reads": [[Property...], [Property...]] }
 *   Property = { loopnetId?, address, city, state, brokers?: [string], forSale?: boolean,
 *                units: [{ suite, sf, sfMax?, rate (number, $/SF/yr), rateType?, use? }] }
 *
 * Both reads are required and must agree — a disagreement means one was
 * partial, and a partial read must never delist space. `rateType` may be
 * omitted when LoopNet does not state it (it normally does not): an existing
 * unit keeps the site's value; a new unit inherits the property's rate type
 * when every current unit there shares one, else it is flagged for input.
 *
 * Site-side flags in listings.json: `loopnetId` (match key), `pinned: true`
 * (listing is kept and left untouched even when LoopNet does not carry it).
 *
 * The site can be ahead of LoopNet, so an out-of-date LoopNet page must not undo
 * it. Any of these holds the whole run back as an alert:
 *   - a suite in RETIRED is back on LoopNet
 *   - a LoopNet space covers part of another suite (the SF would count twice)
 *   - a suite with a 3D tour would be dropped or changed. /3d-tours/ keeps its
 *     own copy of size, rent and availability, so both are updated by hand.
 * Suites match by the space they name: "F-I-J" is "F, I and J".
 *
 * planSync() is pure. Outcomes:
 *   noop   nothing to change
 *   apply  `next` is the new listings.json (caller regenerates + opens a PR)
 *   alert  a guard tripped; `next` is the untouched input. Fail closed.
 *
 * Run: node scripts/sync-listings.mjs <scraped.json>          (report only)
 *      node scripts/sync-listings.mjs <scraped.json> --write  (apply + regenerate)
 * Exit: 0 noop · 10 applied/would apply · 20 alert · 1 error
 */

import { promises as fs } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import url from 'node:url';
import { RATE_TYPES, validate } from './build-listings.mjs';

const ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');
const DATA_FILE = path.join(ROOT, 'data', 'listings.json');

export const LOOPNET_COMPANY_URL = 'https://www.loopnet.com/company/oxford-realty-advisors/dkrft8kl/';

// Standing exclusions (Gabriel, 2026-09-18): listings on the company page that
// must never appear on oxfordra.net — plus every for-sale listing, since
// /available-space is a leasing page. Applied to both reads before any guard or
// diff, so an excluded listing is never added, flagged, or counted.
export const EXCLUDE = { brokers: ['scott manhoff'], cities: ['potomac'] };

// Suites taken off the site that LoopNet may still show. Taking a suite off the
// site? Add it here, or the next sync can propose it again. Putting one back in
// data/listings.json by hand is enough to list it again.
export const RETIRED = [
  { loopnetId: '41318384', address: '384-398 Morrison Rd', state: 'OH', suites: ['386'] },
  { address: '2000-2002 Zettler Rd', state: 'OH', suites: ['2002'] },
  { loopnetId: '33776831', address: '2203 Northwood Dr', state: 'MD', suites: ['C5-6'] },
  { loopnetId: '39958427', address: '2800-2826 Banwick Rd', state: 'OH', suites: ['2802'] },
  { loopnetId: '33608684', address: '9620 E State Route 350', state: 'MO', suites: ['107-108'] },
  { loopnetId: '5166229', address: '29000 Information Ln', state: 'MD', suites: ['402'] },
];

// Copy in available-space.html that quotes the data; drift is warned, not rewritten.
const FAQ_SF_RANGE = [1200, 5000];
const FAQ_MARKETS = ['Columbus', 'Kansas City', 'Maryland'];

const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const clone = (x) => JSON.parse(JSON.stringify(x));
const fmtInt = (n) => n.toLocaleString('en-US');
const sfLabel = (u) => (u.sfMax ? `${fmtInt(u.sf)}–${fmtInt(u.sfMax)} SF` : `${fmtInt(u.sf)} SF`);
const money = (n) => '$' + n.toFixed(2);

// Properties match on leading street number + state ("2012-2026 Zettler Rd" and
// "2012 Zettler Rd" both -> "2012|oh"). Uses the subtitle when the display name
// is a park name. No street number -> no key -> the read is rejected.
//
// The LoopNet listing id (the number ending the listing URL; `loopnetId` in
// listings.json) wins when both sides carry it — LoopNet's address for a park
// can differ from the site's display address.
function streetKey(address, state) {
  const m = /\d+/.exec(String(address || ''));
  return m ? `${m[0]}|${norm(state)}` : null;
}
const keyOf = (p) => (p.loopnetId ? `ln:${p.loopnetId}` : streetKey(p.address, p.state));

// The single spaces a suite name covers: "F, I and J" and "F-I-J" -> f, i, j;
// "C14-15" -> c14, c15; "G-H" -> g, h. Two parts joined by a dash are a range,
// so "F-J" also covers g and h: reading too much raises an alert, reading too
// little counts space twice. Empty when the name does not identify a suite
// ("1st Floor", "Entire Building").
export function suiteSpaces(name) {
  const text = norm(name)
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/\b\d+(st|nd|rd|th) (floor|fl)\b/g, ' ')
    .replace(/\b(suites?|stes?|units?|and)\b\.?|[&/+,;#]/g, ' , ')
    .replace(/\s*-\s*/g, '-')
    .replace(/(^|[\s,-])([a-z]) (?=\d)/g, '$1$2');
  const spaces = new Set();
  let prefix = '';
  let longest = 0;
  for (const group of text.split(/[\s,]+/).filter(Boolean)) {
    const parts = group.replace(/(^|-)([a-z])-(?=\d)/g, '$1$2').replace(/(\d)-([a-z])$/, '$1$2').split('-').filter(Boolean).map((part) => {
      const m = /^([a-z]{0,2})(\d{0,6})([a-z]?)$/.exec(part);
      if (!m || (!m[2] && part.length > 1)) return null;
      if (m[2] && m[1]) prefix = m[1];
      return m[2] ? { pre: m[1] || prefix, n: Number(m[2]), digits: m[2], post: m[3] } : { letter: part };
    });
    if (parts.includes(null)) return [];
    // A number shorter than one before it ("106/7") may be shorthand for 107. Only a plain range is expanded.
    for (const [i, x] of parts.entries()) {
      if (x.letter) continue;
      if (x.digits.length < longest && !(parts.length === 2 && i === 1 && x.digits.length < parts[0].digits?.length)) return [];
      longest = Math.max(longest, x.digits.length);
    }
    const [a, b] = parts;
    if (parts.length === 2 && a.letter && b.letter) {
      const [lo, hi] = [a.letter.charCodeAt(0), b.letter.charCodeAt(0)].sort((x, y) => x - y);
      for (let c = lo; c <= hi; c++) spaces.add(String.fromCharCode(c));
    } else if (parts.length === 2) {
      // "106-08" is 106 to 108. A range that cannot be read cleanly identifies nothing, so it alerts.
      if (a.letter || b.letter || a.pre !== b.pre || a.post || b.post) return [];
      const end = b.digits.length < a.digits.length ? Number(a.digits.slice(0, -b.digits.length) + b.digits) : b.n;
      const [lo, hi] = [a.n, end].sort((x, y) => x - y);
      if (hi - lo > 1000) return [];
      if (end < a.n && b.digits.length < a.digits.length) return []; // "9620-107": a street number, not a range
      for (let n = lo; n <= hi; n++) spaces.add(a.pre + n);
      spaces.add(a.pre + b.n); // "29000-402" may also be suite 402 at number 29000
    } else if (parts.length > 2 && parts.some((x) => !x.letter)) {
      return []; // "106-109-110": a range, a list or both
    } else {
      for (const x of parts) spaces.add(x.letter || x.pre + x.n + x.post);
    }
  }
  return [...spaces].sort();
}
// Two names for the same space share a key. A name with no suite in it only matches itself.
const suiteKey = (name) => suiteSpaces(name).join('|') || `?${norm(name)}`;
// The same number is the same space when either side leaves its letter off: "5" and "C5", "202A" and "202".
// A letter alone may be a whole building, so "C" covers "C5", and "9050-H" is taken to touch "H".
function overlaps(a, b) {
  const split = (x) => /^([a-z]*)(\d*)([a-z]*)$/.exec(x).slice(1);
  const same = (x, y) => x === y || !x || !y;
  const inB = suiteSpaces(b).map(split);
  return suiteSpaces(a).map(split).some(([pre, n, post]) => inB.some(([p, m, q]) => {
    if (n && m) return n === m && same(pre, p) && same(post, q);
    if (!n && !m) return pre === p;
    return n ? (pre + post).includes(p) : (p + q).includes(pre);
  }));
}

// Reasons a LoopNet property must not be applied over what the site lists there. Adds the LoopNet units at fault to `flagged`.
function suiteConflicts(hit, listed, flagged) {
  const out = [];
  const who = hit.address;
  const keys = new Set(listed.map((u) => suiteKey(u.suite)));
  const gone = RETIRED.filter((r) => (r.loopnetId && r.loopnetId === String(hit.loopnetId || '')) ||
    streetKey(r.address, r.state) === streetKey(hit.address, hit.state)).flatMap((r) => r.suites);
  if (keys.size !== listed.length) out.push(`${who}: data/listings.json lists the same suite twice`);
  hit.units.forEach((u, i) => {
    for (const v of hit.units.slice(i + 1)) {
      const [ku, kv] = [suiteKey(u.suite), suiteKey(v.suite)];
      if (ku !== kv && keys.has(ku) && keys.has(kv)) continue; // the site lists both
      if (ku === kv || overlaps(u.suite, v.suite)) out.push(`${who}: Suite ${u.suite} and Suite ${v.suite} on LoopNet cover the same space`);
    }
    if (keys.has(suiteKey(u.suite))) return;
    const before = out.length;
    if (gone.some((g) => overlaps(u.suite, g))) {
      out.push(`${who}: Suite ${u.suite} was taken off the site but is on LoopNet - take it off LoopNet, or add it back to data/listings.json by hand if it is available again`);
    }
    const unclear = [u, ...listed].find((x) => suiteSpaces(x.suite).length === 0);
    if (unclear && listed.length + hit.units.length > 1) {
      out.push(`${who}: cannot tell which suite "${unclear.suite}" is, so Suite ${u.suite} on LoopNet may repeat one already listed`);
    }
    for (const c of listed) {
      if (overlaps(u.suite, c.suite)) out.push(`${who}: Suite ${u.suite} overlaps Suite ${c.suite} on the site - listing both would count the space twice`);
    }
    if (out.length > before) flagged.add(u);
  });
  return out;
}
const tourHold = (p, u, what) => `${p.name}: Suite ${u.suite} has a 3D tour but ${what} - correct LoopNet, or update data/listings.json and /3d-tours/ together by hand`;

function indexRead(read) {
  const byKey = new Map();
  for (const p of read) {
    if (p.loopnetId) byKey.set(`ln:${p.loopnetId}`, p);
    const sk = streetKey(p.address, p.state);
    if (sk && !byKey.has(sk)) byKey.set(sk, p);
  }
  return byKey;
}
// The scraped entry for a site listing: by id first, then by street key.
function findHit(p, byKey) {
  return (p.loopnetId && byKey.get(`ln:${p.loopnetId}`)) || byKey.get(streetKey(p.subtitle || p.name, p.state)) || null;
}

export function isExcluded(p) {
  if (p.forSale) return true;
  if (EXCLUDE.cities.includes(norm(p.city))) return true;
  return (p.brokers || []).some((b) => EXCLUDE.brokers.includes(norm(b)));
}

// Returns a list of problems with one read ([] = usable).
function problems(read, label) {
  const out = [];
  const seen = new Set();
  for (const p of read) {
    const who = `${label}: "${p.address}"`;
    const key = keyOf(p);
    if (!key || !p.city || !p.state) out.push(`${who} has no street number/city/state`);
    else if (seen.has(key)) out.push(`${who} matches the same property as another entry (ambiguous)`);
    seen.add(key);
    if (!Array.isArray(p.units) || p.units.length === 0) { out.push(`${who} has no units`); continue; }
    for (const u of p.units) {
      const ok = u && typeof u.suite === 'string' && u.suite !== '' &&
        Number.isFinite(u.sf) && u.sf > 0 && Number.isFinite(u.rate) && u.rate > 0 &&
        (u.sfMax === undefined || (Number.isFinite(u.sfMax) && u.sfMax > u.sf));
      if (!ok) out.push(`${who} suite "${u && u.suite}" is missing suite/sf/rate`);
      else if (u.rateType !== undefined && !(u.rateType in RATE_TYPES)) out.push(`${who} suite "${u.suite}" has unknown rate type "${u.rateType}"`);
    }
  }
  return out;
}

// Canonical fingerprint of a read, for the read-vs-read comparison.
function fingerprint(read) {
  return read.flatMap((p) => p.units.map((u) =>
    [keyOf(p), norm(u.suite), u.sf, u.sfMax || '', u.rate.toFixed(2), u.rateType || ''].join('|'))).sort();
}

export function planSync(site, scraped) {
  // Smaller sizes (`partOf`) are ours alone: LoopNet carries the whole space, so they are not compared with it.
  // They go back beside their whole, and a LoopNet entry for one still alerts because it overlaps the whole.
  const current = site.map((p) => ({ ...p, units: p.units.filter((u) => !u.partOf) }));
  const parts = new Map(current.map((p, i) => [p, site[i].units.filter((u) => u.partOf)]));
  const result = { action: 'noop', reasons: [], changes: [], needsInput: [], warnings: [], next: site };
  const alert = (...reasons) => ({ ...result, action: 'alert', reasons });

  const s = scraped || {};
  if (!Array.isArray(s.reads) || s.reads.length !== 2 || !s.reads.every(Array.isArray)) return alert('expected exactly two independent reads of the LoopNet pages');
  const [dashboard, pub] = s.reads.map((read) => read.filter((p) => !isExcluded(p)));
  if (dashboard.length === 0 || pub.length === 0) return alert('read returned zero listings (block page or layout change)');

  const bad = [...problems(dashboard, 'read 1'), ...problems(pub, 'read 2')];
  if (bad.length) return alert(...bad);

  const fd = fingerprint(dashboard);
  const fp = fingerprint(pub);
  if (fd.length !== fp.length || fd.some((x, i) => x !== fp[i])) {
    const onlyD = fd.filter((x) => !fp.includes(x));
    const onlyP = fp.filter((x) => !fd.includes(x));
    return alert(`the two reads disagree (read-1-only: ${onlyD.join(', ') || 'none'}; read-2-only: ${onlyP.join(', ') || 'none'})`);
  }

  const conflicts = []; // anything here turns the whole run into an alert
  const flagged = new Set(); // LoopNet units a conflict already names
  const currentUnits = current.reduce((n, p) => n + p.units.length, 0);
  const byKey = indexRead(dashboard);
  const matchedUnits = current.reduce((n, p) => {
    const hit = findHit(p, byKey);
    if (!hit && p.pinned) return n + p.units.length;
    return n + (hit ? hit.units.length : 0);
  }, 0);
  if (currentUnits > 0 && matchedUnits < currentUnits * 0.5) {
    conflicts.push(`more than 50% of listed units would disappear in one run (${currentUnits} -> ${matchedUnits}); treating as a bad read`);
  }

  const next = [];
  const claimed = new Set();
  for (const p of current) {
    const hit = findHit(p, byKey);
    if (!hit && p.pinned) { next.push(clone(site[current.indexOf(p)])); continue; }
    if (!hit) for (const u of [...p.units, ...parts.get(p)]) if (u.tour) conflicts.push(tourHold(p, u, 'is not on LoopNet'));
    if (!hit) { result.changes.push(`removed property: ${p.name} (no longer on LoopNet)`); continue; }
    claimed.add(hit);
    const np = clone(p);
    conflicts.push(...suiteConflicts(hit, p.units, flagged));
    const old = new Map(p.units.map((u) => [suiteKey(u.suite), u]));
    const types = [...new Set(p.units.map((u) => u.rateType))];
    const propertyRateType = types.length === 1 ? types[0] : undefined;
    np.units = hit.units.map((u) => {
      const prev = old.get(suiteKey(u.suite));
      const rateType = u.rateType || (prev && prev.rateType) || propertyRateType;
      if (!rateType) {
        if (flagged.has(u)) return null;
        result.needsInput.push(`new unit with no rate type on LoopNet: ${p.name} Suite ${u.suite} - ${sfLabel(u)} @ ${money(u.rate)} - add it to data/listings.json by hand`);
        return null;
      }
      const nu = { suite: prev ? prev.suite : u.suite, sf: u.sf };
      if (u.sfMax) nu.sfMax = u.sfMax;
      Object.assign(nu, { sfLabel: sfLabel(u), rate: money(u.rate), rateType, use: u.use || (prev ? prev.use : p.category) });
      // Site-only fields LoopNet does not carry: keep them through the weekly sync.
      for (const k of ['avail', 'tour', 'agent', 'agentRole']) if (prev && prev[k] !== undefined) nu[k] = prev[k];
      if (flagged.has(u)) return nu;
      if (!prev) result.changes.push(`new unit: ${p.name} Suite ${nu.suite} - ${nu.sfLabel} @ ${nu.rate} ${nu.rateType}`);
      else if (JSON.stringify(prev) !== JSON.stringify(nu)) {
        if (prev.tour) conflicts.push(tourHold(p, prev, `LoopNet differs (site ${prev.sfLabel} @ ${prev.rate} ${prev.rateType} ${prev.use}, LoopNet ${nu.sfLabel} @ ${nu.rate} ${nu.rateType} ${nu.use})`));
        else result.changes.push(`changed: ${p.name} Suite ${nu.suite} - ${prev.sfLabel} @ ${prev.rate} ${prev.rateType} -> ${nu.sfLabel} @ ${nu.rate} ${nu.rateType}`);
      }
      return prev && JSON.stringify(prev) === JSON.stringify(nu) ? clone(prev) : nu;
    }).filter(Boolean);
    const kept = new Set(hit.units.map((u) => suiteKey(u.suite)));
    for (const u of p.units) {
      if (kept.has(suiteKey(u.suite))) continue;
      if (u.tour) conflicts.push(tourHold(p, u, 'is not on LoopNet'));
      else result.changes.push(`removed unit: ${p.name} Suite ${u.suite} (no longer on LoopNet)`);
    }
    for (const u of parts.get(p)) {
      const whole = np.units.find((x) => x.suite === u.partOf);
      if (whole && whole.sf >= u.sf) np.units.splice(np.units.findLastIndex((x) => x === whole || x.partOf === u.partOf) + 1, 0, clone(u));
      else if (u.tour) conflicts.push(tourHold(p, u, `Suite ${u.partOf}, which it is part of, changed on LoopNet`));
      else result.changes.push(`removed unit: ${p.name} Suite ${u.suite} (part of Suite ${u.partOf}, which changed on LoopNet)`);
    }
    if (np.units.length === 0) { result.changes.push(`removed property: ${p.name} (no usable units on LoopNet)`); continue; }
    next.push(np);
  }

  for (const p of dashboard) {
    if (claimed.has(p)) continue;
    conflicts.push(...suiteConflicts(p, [], flagged));
    if (p.units.every((u) => flagged.has(u))) continue;
    result.needsInput.push(`new LoopNet property not on the site: ${p.address}, ${p.city}, ${p.state} (${p.units.length} unit(s)) - needs photo, lat/lng, market, category, description before it can be added to data/listings.json. Get lat/lng with: node scripts/geocode-listing.mjs "${p.address}, ${p.city}, ${p.state}" then confirm the pin sits on the building (county parcel layer / aerial) - never type coordinates from memory`);
  }

  if (conflicts.length) {
    const held = result.changes.splice(0);
    return alert(...conflicts, ...(held.length ? [`also held back until this is settled: ${held.join('; ')}`] : []),
      ...result.needsInput.map((x) => `also needs your input: ${x}`));
  }
  if (result.changes.length === 0) return result;

  const sfs = next.flatMap((p) => p.units.map((u) => [u.sf, u.sfMax || u.sf])).flat();
  if (sfs.length && (Math.min(...sfs) < FAQ_SF_RANGE[0] || Math.max(...sfs) > FAQ_SF_RANGE[1])) {
    result.warnings.push(`FAQ copy in available-space.html quotes a ${fmtInt(FAQ_SF_RANGE[0])}-${fmtInt(FAQ_SF_RANGE[1])}+ SF range; listings now span ${fmtInt(Math.min(...sfs))}-${fmtInt(Math.max(...sfs))} SF - review the FAQ + FAQPage JSON-LD`);
  }
  const markets = [...new Set(next.map((p) => p.market))].sort();
  if (markets.join('|') !== [...FAQ_MARKETS].sort().join('|')) {
    result.warnings.push(`FAQ copy names markets ${FAQ_MARKETS.join(', ')}; listings now cover ${markets.join(', ') || 'none'} - review the FAQ + FAQPage JSON-LD`);
  }

  validate(next);
  return { ...result, action: 'apply', next };
}

if (process.argv[1] && path.resolve(process.argv[1]) === url.fileURLToPath(import.meta.url)) {
  (async () => {
    const file = process.argv[2];
    if (!file) throw new Error('usage: node scripts/sync-listings.mjs <scraped.json> [--write]');
    const current = JSON.parse(await fs.readFile(DATA_FILE, 'utf8'));
    const r = planSync(current, JSON.parse(await fs.readFile(file, 'utf8')));
    const { next, ...report } = r;
    console.log(JSON.stringify(report, null, 2));
    if (r.action === 'apply' && process.argv.includes('--write')) {
      await fs.writeFile(DATA_FILE, JSON.stringify(next, null, 2) + '\n');
      const gen = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-listings.mjs')], { stdio: 'inherit' });
      if (gen.status !== 0) process.exit(1);
    }
    process.exit(r.action === 'alert' ? 20 : r.action === 'apply' ? 10 : 0);
  })().catch((err) => {
    console.error('[sync-listings] FAIL:', err.message);
    process.exit(1);
  });
}
