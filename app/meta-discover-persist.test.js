'use strict';

// REGRESSION GUARD (2026-11-27 lalaandleo / nourishkings, 2026-12 motion,
// wrong-ad-account-bound): Meta discovery used to fall back to the FIRST
// ACTIVE ad account when nothing matched the brand, and all three save paths
// persisted that guess. Brand `motion` ended up holding act_13116403 "Revive"
// and the "Revive Pixel" in its own config, identical to brand `revive`.
//
// These tests lock (a) the planner's fail-closed rule and (b) that every save
// path persists ONLY through it, so an unmatched result is never written and
// names always travel with ids.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  parseMetaDiscoverOutput,
  planMetaDiscoverPersist,
  mcpAccountChoiceMessage,
} = require('./meta-discover-persist');

const ACCOUNTS = [
  { id: 'act_13116403', name: 'Revive', status: 'ACTIVE' },
  { id: 'act_222', name: 'Motion Co', status: 'DISABLED', secret: 'EAAtoken' },
];

test('needsAccountChoice is never persisted and returns sanitized accounts', () => {
  const plan = planMetaDiscoverPersist({ adAccountId: '', needsAccountChoice: true, accounts: ACCOUNTS });
  assert.strictEqual(plan.persist, false);
  assert.strictEqual(plan.reason, 'needs-account-choice');
  assert.deepStrictEqual(plan.accounts, [
    { id: 'act_13116403', name: 'Revive', status: 'ACTIVE' },
    { id: 'act_222', name: 'Motion Co', status: 'DISABLED' },
  ]);
  assert.ok(!('updates' in plan));
});

test('an unmatched first-active guess (older engine shape) is refused', () => {
  const plan = planMetaDiscoverPersist({
    adAccountId: 'act_13116403', adAccountName: 'Revive', adAccountMatched: false,
    pixelId: 'px_1', pixelName: 'Revive Pixel',
  });
  assert.strictEqual(plan.persist, false);
  assert.strictEqual(plan.reason, 'unmatched');
});

test('no ad account id is refused', () => {
  const plan = planMetaDiscoverPersist({ adAccountId: '' });
  assert.strictEqual(plan.persist, false);
  assert.strictEqual(plan.reason, 'no-account');
});

test('a matched account persists ids WITH names', () => {
  const plan = planMetaDiscoverPersist({
    adAccountId: 'act_9', adAccountName: 'Motion', adAccountMatched: true,
    pageId: 'pg_1', pageName: 'Motion Page', pixelId: 'px_1', pixelName: 'Motion Pixel',
  });
  assert.strictEqual(plan.persist, true);
  assert.deepStrictEqual(plan.updates, {
    metaAdAccountId: 'act_9', adAccountName: 'Motion',
    metaPageId: 'pg_1', pageName: 'Motion Page',
    metaPixelId: 'px_1', pixelName: 'Motion Pixel',
  });
});

test('the only visible account persists, and a missing name is written as empty', () => {
  const plan = planMetaDiscoverPersist({ adAccountId: 'act_9', adAccountOnlyVisible: true, pixelId: 'px_1' });
  assert.strictEqual(plan.persist, true);
  assert.deepStrictEqual(plan.updates, { metaAdAccountId: 'act_9', adAccountName: '', metaPixelId: 'px_1', pixelName: '' });
});

test('parseMetaDiscoverOutput reads the engine JSON tail and tolerates junk', () => {
  const out = 'Meta Ads Auto-Discovery\n  [ACTION NEEDED] ...\n\n{\n  "adAccountId": "",\n  "needsAccountChoice": true\n}\n';
  assert.deepStrictEqual(parseMetaDiscoverOutput(out), { adAccountId: '', needsAccountChoice: true });
  assert.strictEqual(parseMetaDiscoverOutput('no json here'), null);
  assert.strictEqual(parseMetaDiscoverOutput(undefined), null);
});

test('MCP refusal names every account and the exact adAccountId call, with no stack trace', () => {
  const plan = planMetaDiscoverPersist({ adAccountId: '', needsAccountChoice: true, accounts: ACCOUNTS });
  const msg = mcpAccountChoiceMessage('motion', plan);
  assert.match(msg, /nothing was saved/);
  assert.match(msg, /Revive \(act_13116403\)/);
  assert.match(msg, /Motion Co \(act_222\)/);
  assert.match(msg, /meta_setup_account\(\{ brand: "motion", adAccountId: "act_XXXXXXXXX" \}\)/);
  assert.ok(!/EAAtoken|\n\s+at /.test(msg), 'no secrets, no stack frames');
  assert.ok(!/\u2014|\u2013/.test(msg), 'no em or en dashes in user-facing copy');
});

// ── Every save path persists ONLY through the planner ───────────────────────

function read(file) { return fs.readFileSync(path.join(__dirname, file), 'utf8'); }

function sliceBetween(src, startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  assert.notStrictEqual(a, -1, `could not locate ${startMarker}; retarget this test, do not delete it`);
  const b = src.indexOf(endMarker, a);
  assert.ok(b > a, `could not locate ${endMarker} after ${startMarker}`);
  return src.slice(a, b);
}

const PATHS = [
  { name: 'main.js discover-meta-ids (connection card)', file: 'main.js',
    start: "ipcMain.handle('discover-meta-ids'", end: "ipcMain.handle('", skipFirstEnd: true },
  { name: 'mcp-tools.js meta_ads discover', file: 'mcp-tools.js',
    start: "if (args.action === 'discover' && !result.error && result.text)", end: 'return toEnvelope(result);' },
  { name: 'mcp-meta-intent.js meta_setup_account', file: 'mcp-meta-intent.js',
    start: "name: 'meta_setup_account'", end: 'return toEnvelope(result' },
];

for (const p of PATHS) {
  test(`${p.name}: persists only through planMetaDiscoverPersist and refuses before writing`, () => {
    const src = read(p.file);
    let block;
    if (p.skipFirstEnd) {
      const a = src.indexOf(p.start);
      assert.notStrictEqual(a, -1);
      const b = src.indexOf(p.end, a + p.start.length);
      block = src.slice(a, b);
    } else {
      block = sliceBetween(src, p.start, p.end);
    }
    const planAt = block.indexOf('planMetaDiscoverPersist(');
    const refuseAt = block.search(/if \(!plan\.persist\)/);
    const writeAt = block.search(/writeBrandTokens\(/);
    assert.ok(planAt !== -1, 'must call planMetaDiscoverPersist');
    assert.ok(refuseAt > planAt, 'must branch on plan.persist after planning');
    assert.ok(writeAt > refuseAt, 'the refusal must come BEFORE any write');
    assert.match(block, /writeBrandTokens\([^)]*plan\.updates\)|writeBrandTokens\(brandName, updates\)/,
      'the write must use the planner\'s updates');
    // The pre-fix shapes: hand-built id-only patches that ignore the match signal.
    assert.ok(!/updates\.metaAdAccountId\s*=\s*discovered\.adAccountId/.test(block),
      'hand-built id patch is back: it persists unmatched accounts and drops names');
    assert.ok(/REGRESSION GUARD \(2026-11-27 lalaandleo \/ nourishkings, 2026-12/.test(src),
      'the chokepoint must carry the incident REGRESSION GUARD');
  });
}

test('main.js hands the planner\'s updates to writeBrandTokens and surfaces needsAccountChoice', () => {
  const src = read('main.js');
  const block = src.slice(src.indexOf("ipcMain.handle('discover-meta-ids'"), src.indexOf('// Save a single config field'));
  assert.match(block, /const updates = plan\.updates;/);
  assert.match(block, /needsAccountChoice: true, reason: plan\.reason, accounts: plan\.accounts/);
  assert.match(block, /cmdObj\.adAccountId = pinnedAccount/, 'the user\'s pick must reach the engine as a pin');
});

test('renderer drives an account choice instead of treating it as success', () => {
  const src = read('renderer.js');
  assert.match(src, /if \(d\.needsAccountChoice\)[\s\S]{0,200}showMetaAccountChoiceModal\(activeBrand, d\.accounts\)/);
  const fn = src.slice(src.indexOf('function showMetaAccountChoiceModal'));
  assert.match(fn, /merlin\.discoverMetaIds\(activeBrand, id\)/);
  assert.match(fn, /friendlyError\(d\.error, 'Meta'\)/, 'errors go through friendlyError (Rule 6)');
  assert.ok(!/innerHTML/.test(fn.slice(0, fn.indexOf('\n}\n') > 0 ? fn.indexOf('\n}\n') : 2000)),
    'account names are engine data: render with textContent, never innerHTML');
});

test('preload forwards the optional adAccountId', () => {
  assert.match(read('preload.js'), /discoverMetaIds: \(brand, adAccountId\) => ipcRenderer\.invoke\('discover-meta-ids', assertBrand\(brand\),/);
});
