#!/usr/bin/env node
// Mutation tests for the site checks: `npm run test:mutation [-- options]`.
//
// A test suite that passes proves nothing until you have seen it fail on the
// breakage it exists to catch. This runner copies the repo to a temp dir,
// builds it, confirms every check is green on the unmodified copy, then applies
// each case in cases.mjs one at a time and requires the named check to fail
// (or, for legitimate variants, to keep passing). The checkout itself is never
// written.
//
// A case that names the test it expects to fail runs only the tests whose name
// contains that text, not the whole file. Each such selection first runs on the
// unmodified copy, where a named test must pass: a name that matches no test, or
// a test that cannot pass on its own, fails the run instead of proving nothing.
//
// Options:
//   --only <regex>        run only cases whose id or description matches
//   --shard <i>/<n>       run every n-th case starting at the i-th (CI splits the
//                         catalog this way; together the n shards run every case once)
//   --require-rendered    treat skipped browser cases as a failure (CI)
//   --keep                leave the temp copy behind for inspection
//
// Browser cases (`nav`) need the `playwright` package. Without it they are
// SKIPPED and counted, never passed silently. To drive an installed browser
// with a separately installed playwright-core, set
// MUTATION_PLAYWRIGHT_CORE=<path to its package dir> and PW_CHANNEL=msedge
// (or chrome).
import { cpSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, unlinkSync, readdirSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CASES, VALIDATOR_CASES } from './cases.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const onlyAt = args.indexOf('--only');
const ONLY = onlyAt >= 0 ? new RegExp(args[onlyAt + 1], 'i') : null;
const shardAt = args.indexOf('--shard');
const [SHARD, SHARDS] = shardAt >= 0 ? (args[shardAt + 1] ?? '').split('/').map(Number) : [1, 1];
if (!(Number.isInteger(SHARD) && Number.isInteger(SHARDS) && SHARD >= 1 && SHARD <= SHARDS)) {
  console.log('usage: --shard <i>/<n>, with 1 <= i <= n');
  process.exit(1);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TMP = mkdtempSync(path.join(os.tmpdir(), 'ora-mutation-'));
const COPY = path.join(TMP, 'site');

// --- copy -----------------------------------------------------------------------
const SKIP = /^[\\/]?(node_modules|\.git|\.claude|dist)([\\/]|$)/;
// Node 20 on Windows hands the filter extended-length paths (\\?\C:\...); Node 24
// does not. Slicing at ROOT.length then cut in the wrong place, so node_modules was
// copied and the link below failed with EEXIST. Strip the prefix, then take the
// path relative to ROOT.
const rel = (s) => path.relative(ROOT, s.replace(/^\\\\\?\\/, ''));
cpSync(ROOT, COPY, { recursive: true, filter: (s) => !SKIP.test(rel(s)) });

// node_modules: link it rather than copy it. With MUTATION_PLAYWRIGHT_CORE the
// copy gets a real node_modules of per-package links plus a `playwright` shim,
// so the shim is never written into the checkout's own node_modules.
const srcModules = path.join(ROOT, 'node_modules');
const coreDir = process.env.MUTATION_PLAYWRIGHT_CORE;
const link = (target, at) => symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
if (coreDir) {
  const modules = path.join(COPY, 'node_modules');
  mkdirSync(modules);
  if (existsSync(srcModules)) {
    for (const name of readdirSync(srcModules)) if (name !== 'playwright' && !name.startsWith('.')) link(path.join(srcModules, name), path.join(modules, name));
  }
  const shim = path.join(modules, 'playwright');
  mkdirSync(shim);
  writeFileSync(path.join(shim, 'package.json'), JSON.stringify({ name: 'playwright', type: 'module', main: 'index.mjs' }));
  const entry = pathToFileURL(path.join(path.resolve(coreDir), 'index.mjs')).href;
  writeFileSync(path.join(shim, 'index.mjs'), `export { chromium } from ${JSON.stringify(entry)};\n`);
} else if (existsSync(srcModules)) {
  link(srcModules, path.join(COPY, 'node_modules'));
}
const HAVE_BROWSER = existsSync(path.join(COPY, 'node_modules', 'playwright'));

// --- commands ---------------------------------------------------------------------
// --test-reporter=spec: Node 20 defaults to TAP when stdout is not a TTY, and the
// failing-test names are read from spec's "✖ name (" lines.
const test = (...files) => ['--test', '--test-reporter=spec', ...files.map((f) => `tests/site/${f}`)];
const CMDS = {
  forms: test('netlify-forms.test.mjs'),
  integ: test('site-integrity.test.mjs'),
  seo: test('seo.test.mjs', 'seo-entity.test.mjs'),
  nav: test('mobile-nav.test.mjs'),
  budget: test('upload-budget.test.mjs'),
  listings: test('listings-ui.test.mjs'),
  leadSource: test('lead-source.test.mjs'),
  recaptcha: test('recaptcha-guard.test.mjs'),
  leaseDraft: test('lease-draft.test.mjs'),
  ownerNav: test('owner-nav.test.mjs'),
  formsGuard: ['--test', '--test-reporter=spec', 'tests/functions/forms-guard.test.js'],
  chatLead: ['--test', '--test-reporter=spec', 'tests/functions/chat-lead.test.js'],
  formHooks: ['--test', '--test-reporter=spec', 'tests/scripts/form-hooks.test.js'],
  csp: test('csp-hashes.test.mjs'),
  cspPages: test('csp-all-pages.test.mjs'),
  leak: test('leak-gate.test.mjs'),
  // leakFast skips the slow real-tree scan: for cases the unit-level leak-gate tests catch (keeps this job inside its time limit).
  leakFast: ['--test', '--test-reporter=spec', 'tests/site/leak-gate.test.mjs'], // run with LEAK_GATE_FAST=1 (see run() below)
  verify: ['scripts/verify-jsonld.mjs'],
  build: ['scripts/build-dist.mjs'],
  // probe: the build must fail AND leave no dist/ behind
  buildFailsClean: ['-e', "const r=require('child_process').spawnSync(process.execPath,['scripts/build-dist.mjs'],{encoding:'utf8'});if(r.status===0){console.error('build passed');process.exit(1)}if(require('fs').existsSync('dist')){console.error('dist left behind');process.exit(2)}"],
  // probe: the build must pass AND not ship the dot-file
  buildNoDotfile: ['-e', "require('child_process').execFileSync(process.execPath,['scripts/build-dist.mjs'],{stdio:'ignore'});if(require('fs').existsSync('dist/resources/.draft-notes')){console.error('dot-file shipped');process.exit(1)}"],
};
// The test names a case's `expect` selects, or null to run the whole command.
const named = (c) => (c.expect !== 'PASS' && c.expect !== 'FAIL' && CMDS[c.run][0] === '--test' ? c.expect : null);
const run = (cmd, name = null) => {
  const only = name === null ? [] : [`--test-name-pattern=${name.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')}`];
  const r = spawnSync(process.execPath, [...only, ...CMDS[cmd]], { cwd: COPY, encoding: 'utf8', timeout: 600_000, env: cmd === 'leakFast' ? { ...process.env, LEAK_GATE_FAST: '1' } : process.env });
  const out = (r.stdout || '') + (r.stderr || '') + (r.error ? `\n${r.error.message}` : '');
  const names = (mark) => [...new Set([...out.matchAll(new RegExp(`^\\s*${mark} (.+?) \\(\\d.*$`, 'gm'))].filter((m) => !/# SKIP/.test(m[0])).map((m) => m[1]))];
  return { status: r.status, failed: names('✖'), passed: names('✔'), out };
};

const tally = { killed: 0, survived: 0, passed: 0, wronglyFailed: 0, stale: 0, skipped: 0 };
const problem = (key, line, out) => { tally[key]++; console.log(line); if (out) console.log(out.slice(-2500)); };

// --- build + baseline ---------------------------------------------------------------
console.log(`copy: ${COPY}${HAVE_BROWSER ? '' : '  (no playwright: browser cases will be SKIPPED)'}`);
for (const step of [['scripts/build-listings.mjs', '--check'], ['scripts/build-kb.mjs'], ['scripts/build-dist.mjs']]) {
  const r = spawnSync(process.execPath, step, { cwd: COPY, encoding: 'utf8' });
  if (r.status !== 0) { console.log(`build step failed: ${step.join(' ')}\n${(r.stdout || '') + (r.stderr || '')}`); process.exit(1); }
}
const BROWSER_CMDS = ['nav', 'budget', 'listings', 'cspPages', 'recaptcha', 'leaseDraft', 'ownerNav', 'leadSource'];
const skips = (c) => BROWSER_CMDS.includes(c.run) && !HAVE_BROWSER;
const label = (c) => `${c.id} ${c.what}`;
const selected = CASES.filter((c) => !ONLY || ONLY.test(label(c))).filter((_, i) => i % SHARDS === SHARD - 1);
console.log(`${selected.length} of ${CASES.length} cases${SHARDS > 1 ? ` (shard ${SHARD} of ${SHARDS})` : ''}`);
let baselineBad = 0;
console.log('== baseline (unmodified copy)');
const seen = new Set();
for (const c of selected) {
  // build and the two build probes report on a broken copy, so they have no green baseline.
  if (skips(c) || c.run.startsWith('build')) continue;
  const name = named(c);
  const key = JSON.stringify([c.run, name]);
  if (seen.has(key)) continue;
  seen.add(key);
  const r = run(c.run, name);
  const ran = name === null || r.passed.some((t) => t.includes(name));
  console.log(`  ${c.run}${name === null ? '' : ` "${name}"`}: exit ${r.status}${ran ? '' : ', NO TEST OF THAT NAME PASSED'}`);
  if (r.status !== 0 || !ran) { baselineBad++; console.log(`  (first needed by ${c.id})`); console.log(r.out.slice(-2500)); }
}
if (baselineBad) {
  console.log('\nFAIL: the baseline is red, so no mutation result would mean anything.');
  process.exit(1);
}

// --- cases ------------------------------------------------------------------------------
console.log('== mutations');
for (const c of selected) {
  if (skips(c)) { problem('skipped', `SKIPPED  ${label(c)} (no playwright)`); continue; }
  const saved = [];
  let r;
  try {
    for (const [file, fn] of c.edits) {
      const p = path.join(COPY, file);
      const orig = existsSync(p) ? readFileSync(p, 'utf8') : null;
      const next = fn(orig);
      if (next === orig) throw new Error(`edit did not change ${file}`);
      saved.push([p, orig]);
      writeFileSync(p, next);
    }
    r = run(c.run, named(c));
  } catch (e) {
    problem('stale', `STALE    ${label(c)}: ${e.message}`);
    continue;
  } finally {
    for (const [p, orig] of saved.reverse()) orig === null ? unlinkSync(p) : writeFileSync(p, orig);
    if (c.run.startsWith('build') || c.edits.some(([f]) => f.startsWith('scripts/'))) run('build');
  }
  const tag = `[${c.run} exit ${r.status}] failed=${JSON.stringify(r.failed)}`;
  if (c.expect === 'PASS') {
    r.status === 0 ? (tally.passed++, console.log(`PASSED   ${label(c)} ${tag}`)) : problem('wronglyFailed', `WRONGLY FAILED ${label(c)} ${tag}`, r.out);
  } else {
    const hit = c.expect === 'FAIL' || r.failed.some((t) => t.includes(c.expect));
    r.status !== 0 && hit ? (tally.killed++, console.log(`KILLED   ${label(c)} ${tag}`)) : problem('survived', `SURVIVED ${label(c)} (wanted a failure in "${c.expect}") ${tag}`, r.out);
  }
}

// --- validate-jsonld.js, directly ---------------------------------------------------------
console.log('== validate-jsonld.js on synthetic pages');
for (const [id, what, html, wantPass] of VALIDATOR_CASES) {
  const label = `${id} ${what}`;
  if (ONLY && !ONLY.test(label)) continue;
  const f = path.join(TMP, `${id}.html`);
  writeFileSync(f, html);
  const r = spawnSync(process.execPath, [path.join(COPY, 'scripts/validate-jsonld.js'), f], { encoding: 'utf8' });
  const ok = (r.status === 0) === wantPass;
  const tag = `[exit ${r.status}, want ${wantPass ? '0' : 'non-zero'}]`;
  if (ok) { tally[wantPass ? 'passed' : 'killed']++; console.log(`OK       ${label} ${tag}`); }
  else problem(wantPass ? 'wronglyFailed' : 'survived', `WRONG    ${label} ${tag}`, (r.stdout || '') + (r.stderr || ''));
}

// --- image-size.mjs edge cases ---------------------------------------------------------------
if (!ONLY || ONLY.test('U1 U2 image-size')) {
  console.log('== image-size.mjs');
  const { imageSize } = await import(pathToFileURL(path.join(COPY, 'tests/site/lib/image-size.mjs')).href);
  const jpgSrc = path.join(COPY, 'images/02-1100-rarig-exterior-1.jpg');
  const avifSrc = path.join(COPY, 'images/02-1100-rarig-exterior-1.avif');
  const jpg = readFileSync(jpgSrc);
  const avif = Buffer.from(readFileSync(avifSrc));
  avif.write('mif1', 8, 'ascii'); // major brand mif1; avif stays in the compatible brands
  const cases = [
    ['U1 JPEG with 0xFF fill bytes before the first marker', Buffer.concat([jpg.subarray(0, 2), Buffer.from([0xff, 0xff, 0xff]), jpg.subarray(2)]), imageSize(jpgSrc)],
    ['U2 AVIF with major brand mif1', avif, imageSize(avifSrc)],
  ];
  for (const [label, buf, want] of cases) {
    const f = path.join(TMP, 'img.bin');
    writeFileSync(f, buf);
    let got;
    try { got = imageSize(f); } catch (e) { got = { error: e.message }; }
    got.width === want.width && got.height === want.height
      ? (tally.passed++, console.log(`OK       ${label}`))
      : problem('wronglyFailed', `WRONG    ${label}: got ${JSON.stringify(got)}, want ${want.width}x${want.height}`);
  }
}

// --- summary ----------------------------------------------------------------------------------
if (!flag('--keep')) rmSync(TMP, { recursive: true, force: true });
const t = tally;
console.log(`\nkilled ${t.killed} · survived ${t.survived} · legit passed ${t.passed} · wrongly failed ${t.wronglyFailed} · stale ${t.stale} · skipped ${t.skipped}`);
const bad = t.survived + t.wronglyFailed + t.stale + (flag('--require-rendered') ? t.skipped : 0);
if (bad) {
  console.log(`FAIL: ${bad} problem(s).${t.stale ? ' STALE means a case no longer matches the site; update its anchor in tests/mutation/cases.mjs.' : ''}`);
  process.exit(1);
}
console.log(t.skipped ? 'OK, with skipped browser cases (install playwright, or see MUTATION_PLAYWRIGHT_CORE).' : 'OK: every mutation killed, every legitimate variant passes.');
