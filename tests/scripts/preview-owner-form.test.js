'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PAGE = fs.readFileSync(path.join(__dirname, '..', '..', 'sell-your-building.html'), 'utf8');
const names = (html) => [
  html.match(/<form name="([^"]+)" id="ownerForm"/)[1],
  html.match(/<input type="hidden" name="form-name" value="([^"]+)">/)[1],
];

test('preview builds register the owner form under its own name, so they cannot change the live form\'s settings', async () => {
  const { isolatePreviewOwnerForm } = await import('../../scripts/preview-owner-form.mjs');
  for (const context of ['deploy-preview', 'branch-deploy', 'staging', 'preview-server']) {
    assert.deepEqual(names(isolatePreviewOwnerForm(PAGE, context)), ['owner-submission-intake-preview', 'owner-submission-intake-preview'], context);
  }
});

test('production and local builds keep the live owner form name', async () => {
  const { isolatePreviewOwnerForm } = await import('../../scripts/preview-owner-form.mjs');
  for (const context of ['production', undefined, '', 'dev']) {
    assert.equal(isolatePreviewOwnerForm(PAGE, context), PAGE, String(context));
  }
});

test('a preview build fails if the owner form cannot be renamed, instead of shipping the live name', async () => {
  const { isolatePreviewOwnerForm } = await import('../../scripts/preview-owner-form.mjs');
  assert.throws(() => isolatePreviewOwnerForm('<form name="renamed"></form>', 'deploy-preview'), /owner-submission-intake/);
});
