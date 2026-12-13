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
  takeMetaAccountChoice,
} = require('./meta-discover-persist');

const NOW = new Date('2026-12-13T12:00:00.000Z');
const AUDIT = (source) => ({ metaAdAccountSource: source, metaAdAccountSelectedAt: NOW.toISOString(), metaAccountChoicePending: '' });

const ACCOUNTS = [
  { id: 'act_13116403', name: 'Revive', status: 'ACTIVE' },
  { id: 'act_222', name: 'Motion Co', status: 'DISABLED', secret: 'EAAtoken' },
];

test('needsAccountChoice is never persisted and returns sanitized accounts', () => {
  const plan = planMetaDiscoverPersist({ adAccountId: '', needsAccountChoice: true, accounts: ACCOUNTS });
  assert.strictEqual(plan.persist, false);
  assert.strictEqual(plan.reason, 'no-match', 'a missing or unknown engine reason reads as no-match');
  assert.deepStrictEqual(plan.pendingUpdates, { metaAccountChoicePending: 'no-match' }, 'marker only, never an id');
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
    adAccountId: 'act_9', adAccountName: 'Motion', adAccountMatched: true, adAccountSource: 'name-exact',
    pageId: 'pg_1', pageName: 'Motion Page', pixelId: 'px_1', pixelName: 'Motion Pixel',
  }, { now: NOW });
  assert.strictEqual(plan.persist, true);
  assert.deepStrictEqual(plan.updates, {
    metaAdAccountId: 'act_9', adAccountName: 'Motion', ...AUDIT('name-exact'),
    metaPageId: 'pg_1', pageName: 'Motion Page',
    metaPixelId: 'px_1', pixelName: 'Motion Pixel',
  });
});

test('the only visible account persists, and a missing name is written as empty', () => {
  const plan = planMetaDiscoverPersist({ adAccountId: 'act_9', adAccountOnlyVisible: true, adAccountSource: 'single-account', pixelId: 'px_1' }, { now: NOW });
  assert.strictEqual(plan.persist, true);
  assert.deepStrictEqual(plan.updates, { metaAdAccountId: 'act_9', adAccountName: '', ...AUDIT('single-account'), metaPixelId: 'px_1', pixelName: '' });
});

// F: who pinned the account is auditable. Only the app picker is "user-choice".
test('a pinned id is audited by who pinned it', () => {
  const d = { adAccountId: 'act_9', adAccountMatched: true, adAccountPinned: true, adAccountSource: 'pinned' };
  assert.strictEqual(planMetaDiscoverPersist(d, { via: 'app-picker', now: NOW }).updates.metaAdAccountSource, 'user-choice');
  assert.strictEqual(planMetaDiscoverPersist(d, { via: 'mcp', now: NOW }).updates.metaAdAccountSource, 'assistant-explicit-id');
  assert.strictEqual(planMetaDiscoverPersist(d, { now: NOW }).updates.metaAdAccountSource, 'assistant-explicit-id', 'unknown callers never count as the user');
  const stored = planMetaDiscoverPersist({ adAccountId: 'act_9', adAccountMatched: true, adAccountSource: 'stored' }, { now: NOW });
  assert.strictEqual(stored.updates.metaAdAccountSource, 'stored');
  assert.strictEqual(stored.updates.metaAccountChoicePending, '', 'a real selection clears the pending marker');
});

test('each engine reason survives to the caller and the marker', () => {
  for (const reason of ['no-match', 'multiple-matches', 'stored-not-visible', 'stored-shared', 'single-account-unconfirmed']) {
    const plan = planMetaDiscoverPersist({ adAccountId: '', needsAccountChoice: true, accountChoiceReason: reason, accounts: ACCOUNTS });
    assert.strictEqual(plan.reason, reason);
    assert.deepStrictEqual(plan.pendingUpdates, { metaAccountChoicePending: reason });
  }
});

// A: OAuth login result -> app. The transient choice fields never reach the
// brand config; an ambiguous login carries no account, page or pixel.
test('takeMetaAccountChoice strips choice fields and any ids from an ambiguous login', () => {
  const parsed = {
    metaAccessToken: '[stored securely]', needsAccountChoice: true, accountChoiceReason: 'stored-not-visible',
    accounts: ACCOUNTS, metaAdAccountId: 'act_13116403', metaPageId: 'pg_1', metaPixelId: 'px_1',
  };
  const out = takeMetaAccountChoice(parsed);
  assert.deepStrictEqual(out, {
    needsAccountChoice: true, accountChoiceReason: 'stored-not-visible',
    accounts: [{ id: 'act_13116403', name: 'Revive', status: 'ACTIVE' }, { id: 'act_222', name: 'Motion Co', status: 'DISABLED' }],
  });
  assert.deepStrictEqual(parsed, { metaAccessToken: '[stored securely]', metaAccountChoicePending: 'stored-not-visible' });
});

test('takeMetaAccountChoice audits a selected login account and clears the marker', () => {
  const parsed = { metaAccessToken: 'x', metaAdAccountId: 'act_9', adAccountName: 'Motion', adAccountSource: 'stored' };
  assert.deepStrictEqual(takeMetaAccountChoice(parsed, { now: NOW }), { needsAccountChoice: false });
  assert.deepStrictEqual(parsed, { metaAccessToken: 'x', metaAdAccountId: 'act_9', adAccountName: 'Motion', ...AUDIT('stored') });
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
  assert.match(msg, /The USER must choose/);
  assert.match(msg, /Do not pick, guess or suggest an account on the user's behalf/);
  assert.ok(!/EAAtoken|\n\s+at /.test(msg), 'no secrets, no stack frames');
  assert.ok(!/\u2014|\u2013/.test(msg), 'no em or en dashes in user-facing copy');
});

// ── Every save path persists ONLY through the planner ───────────────────────

function read(file) { return fs.readFileSync(path.join(__dirname, file), 'utf8').replace(/\r\n/g, '\n'); }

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
  assert.match(block, /planMetaDiscoverPersist\(d, \{ via: pinnedAccount \? 'app-picker' : 'auto' \}\)/, 'only the picker pin is user-choice');
  assert.match(block, /writeBrandTokens\(brandName, plan\.pendingUpdates\)/, 'a refusal leaves the needs-account marker');
  assert.match(block, /cmdObj\.adAccountId = pinnedAccount/, 'the user\'s pick must reach the engine as a pin');
});

test('renderer drives an account choice instead of treating it as success', () => {
  const src = read('renderer.js');
  assert.match(src, /if \(d\.needsAccountChoice\)[\s\S]{0,200}showMetaAccountChoiceModal\(activeBrand, d\.accounts, d\.reason\)/);
  const fn = src.slice(src.indexOf('function showMetaAccountChoiceModal'));
  assert.match(fn, /merlin\.discoverMetaIds\(activeBrand, id\)/);
  assert.match(fn, /friendlyError\(d\.error, 'Meta'\)/, 'errors go through friendlyError (Rule 6)');
  assert.ok(!/innerHTML/.test(fn.slice(0, fn.indexOf('\n}\n') > 0 ? fn.indexOf('\n}\n') : 2000)),
    'account names are engine data: render with textContent, never innerHTML');
});

// E: clickable rows, distinct copy per reason, cancel refreshes state.
test('account picker is a clickable list with per-reason copy and refresh on cancel', () => {
  const src = read('renderer.js');
  const fn = sliceBetween(src, 'function showMetaAccountChoiceModal', '\n}\n');
  assert.match(fn, /row\.type = 'button'/);
  assert.match(fn, /setAttribute\('role', 'radio'\)/);
  assert.match(fn, /name\.textContent = a\.name/);
  assert.match(fn, /onCancel: \(\) => \{ loadConnections\(\); \}/, 'dismiss must refresh the card');
  assert.ok(!/\.style\./.test(fn) && !/innerHTML/.test(fn), 'no inline styles, no innerHTML');
  for (const reason of ['no-match', 'multiple-matches', 'stored-not-visible', 'stored-shared', 'single-account-unconfirmed']) {
    assert.ok(src.includes(`'${reason}':`), `copy for ${reason}`);
  }
  const copy = sliceBetween(src, 'const META_ACCOUNT_CHOICE_COPY', '};');
  assert.ok(!/\u2014|\u2013/.test(copy), 'no em or en dashes in user-facing copy');
});

// A: OAuth completion opens the same picker, after the exchange.
test('OAuth completion opens the account picker for an ambiguous Meta login', () => {
  const src = read('renderer.js');
  assert.match(src, /merlin\.runOAuth\(platform, activeBrand\)\.then\(result => \{[\s\S]{0,900}if \(platform === 'meta' && result\.needsAccountChoice\) \{\s*showMetaAccountChoiceModal\(activeBrand, result\.accounts, result\.accountChoiceReason\);/);
  const main = read('main.js');
  const take = sliceBetween(main, 'function takeAccountSelection(parsed)', '\n}\n');
  assert.match(take, /if \('metaAccessToken' in parsed\) \{\s*const choice = takeMetaAccountChoice\(parsed\);/);
  assert.match(take, /out\.needsAccountChoice = true;/);
});

// A: dismissing leaves a clear needs-account state and the tile re-offers the picker.
test('a pending choice shows as needs-account and the Meta tile re-opens the picker', () => {
  const main = read('main.js');
  const conns = sliceBetween(main, 'function getConnections(brandName)', "checkBrand('tiktokAccessToken'");
  assert.match(conns, /brandCfg\.metaAccountChoicePending/);
  assert.match(conns, /metaEntry\.status = 'needs-account'/);
  const src = read('renderer.js');
  assert.match(src, /status === 'needs-account'\) \{\s*tile\.classList\.add\('needs-account'\);/);
  assert.match(src, /platform === 'meta' && tile\.dataset\.connStatus === 'needs-account'\) \{\s*openMetaAccountPicker\(activeBrand\);/);
  assert.match(read('style.css'), /\.magic-tile\.needs-account\{/);
});

// Behavioural: the real takeAccountSelection from main.js on a Meta login
// result, evaluated with the real takeMetaAccountChoice.
test('takeAccountSelection (main.js) returns the choice and strips it before persist', () => {
  const vm = require('node:vm');
  const main = read('main.js');
  const fnSrc = sliceBetween(main, 'function takeAccountSelection(parsed)', '\n}\n') + '\n}';
  const ctx = vm.createContext({ takeMetaAccountChoice });
  vm.runInContext(fnSrc, ctx);
  const parsed = { metaAccessToken: '[stored securely]', needsAccountChoice: true, accountChoiceReason: 'no-match', accounts: ACCOUNTS };
  const out = ctx.takeAccountSelection(parsed);
  assert.strictEqual(out.needsAccountChoice, true);
  assert.strictEqual(out.accountChoiceReason, 'no-match');
  assert.strictEqual(out.accounts.length, 2);
  assert.ok(!('needsAccountChoice' in parsed) && !('accounts' in parsed) && !('metaAdAccountId' in parsed));
  assert.strictEqual(parsed.metaAccountChoicePending, 'no-match');
  const snap = { snapchatAccessToken: 'x', accountSelectionNote: 'note' };
  const o2 = ctx.takeAccountSelection(snap);
  assert.strictEqual(o2.accountNote, 'note');
  assert.ok(!('needsAccountChoice' in o2), 'non-Meta logins are untouched');
});

test('preload forwards the optional adAccountId', () => {
  assert.match(read('preload.js'), /discoverMetaIds: \(brand, adAccountId\) => ipcRenderer\.invoke\('discover-meta-ids', assertBrand\(brand\),/);
});
