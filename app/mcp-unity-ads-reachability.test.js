// REGRESSION GUARD (2026-12-17, unity-ads, Hard-Won Rules 6, 19, 23): Unity
// Ads connector, app side. Asserts:
//   (1) engine <-> MCP reachability: every unity-ads-* engine case is a
//       unity_ads tool action and every tool action routes to a real case;
//   (2) every declared param is a real Command json tag, and args (money
//       normalized to dollar strings) land in the --cmd JSON end to end;
//   (3) approval coverage: all 11 writes card on the MCP path (4 on SPEND
//       tokens with exact dollar amounts, 7 on CARDED_DESTRUCTIVE tokens),
//       none can auto-approve by omission from every set, reads never card,
//       and the Bash path cards every gated unity-ads-* engine action;
//   (4) BRAND_KEYS / VAULT_SENSITIVE_KEYS / disconnect keyMap mirror the Go
//       brandScopedKeys and platformVaultKeys;
//   (5) the hook and canUseTool block services.api.unity.com (and staging);
//   (6) the tile is visible for every vertical (a non-gaming brand included)
//       and connects through verify-then-save, with success and failure.
// Harness mirrors mcp-snapchat-reachability.test.js (stdlib + recording z).

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const childProcess = require('child_process');
const execFileCalls = [];
childProcess.execFile = function fakeExecFile(file, args, options, callback) {
  execFileCalls.push({ file, args, options });
  const child = { stdin: { on() {}, write() {}, end() {} }, kill() {} };
  setImmediate(() => callback(null, 'ok', ''));
  return child;
};

const { buildTools } = require('./mcp-tools');
const approvalPolicy = require('./mcp-approval-policy');
const bashRoute = require('./bash-approval-route');
const unityConnect = require('./unity-ads-connect');
const { VAULT_SENSITIVE_KEYS, CONFIG_FIELD_ALLOWLIST } = require('./oauth-persist');

function makeRecordingZ() {
  const node = (extra = {}) => ({
    ...extra,
    optional: () => node(extra),
    describe: (d) => node({ ...extra, __desc: d }),
    default: () => node(extra),
    regex: () => node(extra),
    int: () => node(extra),
  });
  return {
    string: () => node(), number: () => node(), boolean: () => node({ __kind: 'boolean' }),
    any: () => node(), enum: (vals) => node({ __enum: vals }),
    coerce: { number: () => node() },
    array: (item) => node({ __item: item }),
    object: (shape) => node({ __shape: shape }),
    record: () => node(),
  };
}

function makeCtx() {
  return {
    getConnections: () => [],
    readConfig: () => ({ unityAdsKeyId: 'x' }),
    readBrandConfig: () => ({ unityAdsKeyId: 'x' }),
    buildStrictBrandConfig: () => ({ unityAdsKeyId: 'x' }),
    writeConfig: () => {},
    writeBrandTokens: () => {},
    getBinaryPath: () => __filename,
    appRoot: path.join(__dirname, '..'),
    isBinaryTooOld: () => false,
    awaitStartupChecks: async () => {},
    activeChildProcesses: new Set(),
  };
}

const TOOLS = (() => {
  const entries = [];
  const tool = (name, description, schema, handler, options) => {
    entries.push({ name, description, schema, handler, options });
    return { name };
  };
  buildTools(tool, makeRecordingZ(), makeCtx());
  return entries;
})();
const byName = (n) => {
  const t = TOOLS.find((e) => e.name === n);
  assert.ok(t, `tool ${n} must be registered`);
  return t;
};

function lastCmd() {
  const call = execFileCalls[execFileCalls.length - 1];
  assert.ok(call, 'execFile must have been invoked');
  const i = call.args.indexOf('--cmd');
  assert.ok(i >= 0, '--cmd must be passed to the binary');
  return JSON.parse(call.args[i + 1]);
}

function coreFile(name) {
  const candidates = [
    path.join(__dirname, '..', '..', 'autocmo-core', name),
    path.join(__dirname, '..', '..', '..', 'autocmo-core', name),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  return found ? fs.readFileSync(found, 'utf8') : null;
}
const MAIN_GO = coreFile('main.go');
const VAULT_GO = coreFile('vault.go');
const OAUTH_GO = coreFile('oauth.go');
const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const MAIN_JS = read('main.js');
const RENDERER = read('renderer.js');
const INDEX_HTML = read('index.html');
const PRELOAD = read('preload.js');
const HOOK = path.join(__dirname, '..', '.claude', 'hooks', 'block-api-bypass.js');

const TOOL_ACTIONS = byName('unity_ads').schema.action.__enum;
const READS = ['verify', 'apps', 'campaigns', 'campaign', 'creatives', 'packs', 'insights'];
const SPEND_WRITES = ['create-campaign', 'budget', 'bids', 'activate'];
const OTHER_WRITES = ['update-campaign', 'targeting', 'pause', 'upload-creative', 'create-pack', 'assign-packs', 'unassign-packs'];
// Writes that card on the MCP path, classified like their closest Meta /
// Snapchat equivalent on main. pause auto-approves (emergency brake).
const CARDED_WRITES = ['update-campaign', 'targeting', 'upload-creative', 'create-pack', 'assign-packs', 'unassign-packs'];
const resolve = (input) => approvalPolicy.resolveMerlinAction('mcp__merlin__unity_ads', input).effectiveAction;

// ── (1) reachability ─────────────────────────────────────────────────

test('unity_ads exposes exactly the 18 engine actions plus connect', () => {
  assert.deepEqual([...TOOL_ACTIONS].sort(), ['connect', ...READS, ...SPEND_WRITES, ...OTHER_WRITES].sort());
  assert.equal(TOOL_ACTIONS.length, 19);
  assert.ok(!TOOL_ACTIONS.includes('push'), 'no push: nothing may ride the in-cap auto-approve');
  assert.ok(byName('platform_login').schema.platform.__enum.includes('unity_ads'), 'platform_login must offer unity_ads');
});

test('engine -> MCP and MCP -> engine: every unity-ads-* case is reachable and real', () => {
  if (!MAIN_GO) return;
  const engine = [...new Set((MAIN_GO.match(/case\s+"unity-ads-[a-z-]+"/g) || []).map((s) => s.match(/"([^"]+)"/)[1]))].sort();
  assert.equal(engine.length, 18, `expected 18 unity-ads-* cases, got ${engine.join(', ')}`);
  for (const a of engine) assert.ok(TOOL_ACTIONS.includes(a.replace(/^unity-ads-/, '')), `${a} has no MCP route`);
  for (const a of TOOL_ACTIONS) {
    if (a === 'connect') continue;
    assert.ok(engine.includes('unity-ads-' + a), `unity_ads action '${a}' routes to a missing engine case`);
  }
});

test('every declared unity_ads param is a real Command json tag; no credential fields are exposed', () => {
  const schema = byName('unity_ads').schema;
  for (const secret of ['unityAdsKeyId', 'unityAdsSecretKey', 'unityAdsOrgId']) {
    assert.ok(!(secret in schema), `${secret} must never be an MCP param (credentials go through the tile, not chat)`);
  }
  if (!MAIN_GO) return;
  const transport = new Set(['action', 'brand', 'idempotencyKey']);
  for (const key of Object.keys(schema)) {
    if (transport.has(key)) continue;
    assert.ok(new RegExp(`json:"${key}(,omitempty)?"`).test(MAIN_GO), `unity_ads.${key} is declared but no Command field reads it`);
  }
});

test('create-campaign args reach the engine with money as dollar strings and no auto-approval', async () => {
  execFileCalls.length = 0;
  await byName('unity_ads').handler({
    action: 'create-campaign', brand: 'gameco', campaignName: 'US iOS CPI', unityOptimizationType: 'cpi',
    dailyBudget: 150, unityTotalBudget: 3000,
    unityCountryGroups: [{ name: 'Tier1', countries: ['US'], dailyLimit: 120.5 }],
    unityBids: [{ country: 'US', bid: 2.5 }, { country: 'CA', roasTargetPercent: 150, maxBid: 40 }],
  });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'unity-ads-create-campaign');
  assert.equal(cmd.campaignName, 'US iOS CPI');
  assert.equal(cmd.dailyBudget, 150);
  assert.equal(cmd.unityTotalBudget, '3000');
  assert.equal(cmd.unityCountryGroups[0].dailyLimit, '120.5');
  assert.equal(cmd.unityBids[0].bid, '2.5');
  assert.equal(cmd.unityBids[1].maxBid, '40');
  assert.equal(cmd.unityBids[1].roasTargetPercent, 150);
  assert.equal(cmd.approved, undefined, 'the handler must never set approved itself');
});

test('every action maps to its unity-ads-* engine action; connect never runs the engine', async () => {
  for (const a of TOOL_ACTIONS) {
    execFileCalls.length = 0;
    const out = await byName('unity_ads').handler({ action: a, brand: 'gameco', campaignId: 'c1', approved: true });
    if (a === 'connect') {
      assert.equal(execFileCalls.length, 0, 'connect is instructions only');
      assert.match(JSON.stringify(out), /Unity Ads tile/);
      continue;
    }
    const cmd = lastCmd();
    assert.equal(cmd.action, 'unity-ads-' + a);
    assert.equal(cmd.campaignId, 'c1');
  }
});

// ── (3) approval coverage ────────────────────────────────────────────

test('Unity writes card like their Meta / Snapchat equivalents; money writes card as spend; reads never card', () => {
  for (const a of SPEND_WRITES) {
    const r = resolve({ action: a, approved: true, dailyBudget: 1 });
    assert.ok(approvalPolicy.SPEND_ACTIONS.has(r), `unity ${a} must be a SPEND card (got '${r}')`);
    assert.notEqual(r, 'push', `unity ${a} must never be in-cap auto-approvable`);
    assert.ok(!approvalPolicy.READ_ONLY_ACTIONS.has(r));
  }
  for (const a of CARDED_WRITES) {
    const r = resolve({ action: a, approved: true, campaignName: a === 'update-campaign' ? undefined : 'x' });
    assert.ok(approvalPolicy.CARDED_DESTRUCTIVE_ACTIONS.has(r) || approvalPolicy.SPEND_ACTIONS.has(r),
      `unity ${a} resolves to '${r}', which is in no carded set: main.js's catch-all would auto-approve it`);
    assert.ok(!approvalPolicy.READ_ONLY_ACTIONS.has(r));
  }
  for (const a of [...READS, 'connect']) {
    assert.ok(approvalPolicy.READ_ONLY_ACTIONS.has(resolve({ action: a })), `unity ${a} is a read and must not card`);
  }
  for (const weird of ['', 'delete-campaign', 'PUSH', undefined]) {
    const r = resolve({ action: weird });
    assert.ok(approvalPolicy.CARDED_DESTRUCTIVE_ACTIONS.has(r), `unknown unity action ${JSON.stringify(weird)} must over-card (got '${r}')`);
  }
});

test('pause is the emergency brake: it auto-approves exactly like meta_pause_asset and meta_batch_pause', () => {
  const metaPause = approvalPolicy.resolveMerlinAction('mcp__merlin__meta_pause_asset', {}).effectiveAction;
  const metaBatch = approvalPolicy.resolveMerlinAction('mcp__merlin__meta_batch_pause', {}).effectiveAction;
  for (const input of [{ action: 'pause', campaignId: 'c1' }, { action: 'pause', campaignIds: ['a', 'b'], approved: true }]) {
    const r = resolve(input);
    assert.equal(r, metaPause);
    assert.equal(r, metaBatch);
    assert.ok(approvalPolicy.READ_ONLY_ACTIONS.has(r), 'pause must never card');
  }
});

test('update-campaign: a rename alone auto-approves like meta_rename_ads; schedule, links or force card', () => {
  const metaRename = approvalPolicy.resolveMerlinAction('mcp__merlin__meta_rename_ads', {}).effectiveAction;
  assert.equal(resolve({ action: 'update-campaign', campaignId: 'c1', campaignName: 'New name', approved: true }), metaRename);
  for (const extra of [{ unityStart: '2026-12-20T00:00:00Z' }, { unityEnd: '' }, { unityEnd: '2027-01-01T00:00:00Z' },
    { unityAttribution: { clickUrl: 'a', startUrl: 'b' } }, { force: true }, { force: false }]) {
    const r = resolve({ action: 'update-campaign', campaignId: 'c1', campaignName: 'New name', ...extra });
    assert.equal(r, 'unity-campaign-edit', `rename plus ${JSON.stringify(extra)} must card`);
  }
  for (const name of [undefined, '', '   ', 42]) {
    assert.equal(resolve({ action: 'update-campaign', campaignId: 'c1', campaignName: name }), 'unity-campaign-edit');
  }
});

test('classification matches Meta and Snapchat on the other writes', () => {
  const tier = (tool, input) => {
    const a = approvalPolicy.resolveMerlinAction(tool, input).effectiveAction;
    if (approvalPolicy.READ_ONLY_ACTIONS.has(a)) return 'auto';
    if (approvalPolicy.SPEND_ACTIONS.has(a) || approvalPolicy.CARDED_DESTRUCTIVE_ACTIONS.has(a)) return 'card';
    return 'auto';
  };
  const unity = (action) => tier('mcp__merlin__unity_ads', { action, campaignId: 'c1' });
  // Creative upload and unattached creative objects: snapchat upload-media / create-creative.
  assert.equal(unity('upload-creative'), tier('mcp__merlin__snapchat', { action: 'upload-media' }));
  assert.equal(unity('create-pack'), tier('mcp__merlin__snapchat', { action: 'create-creative' }));
  // Changing what a live campaign shows: meta_swap_ad_creative.
  assert.equal(unity('assign-packs'), tier('mcp__merlin__meta_swap_ad_creative', { confirm: true }));
  assert.equal(unity('unassign-packs'), tier('mcp__merlin__meta_swap_ad_creative', { confirm: true }));
  // Delivery settings on a live campaign: meta_set_optimization_goal.
  assert.equal(unity('targeting'), tier('mcp__merlin__meta_set_optimization_goal', {}));
  // Budget (either direction), activate and paused-on-create builders.
  assert.equal(unity('budget'), tier('mcp__merlin__snapchat', { action: 'budget' }));
  assert.equal(unity('activate'), tier('mcp__merlin__snapchat', { action: 'activate' }));
  assert.equal(unity('create-campaign'), tier('mcp__merlin__snapchat', { action: 'create-campaign' }));
  assert.equal(unity('create-campaign'), tier('mcp__merlin__meta_create_campaign', {}));
  assert.equal(unity('pause'), tier('mcp__merlin__meta_pause_asset', {}));
});

test('the route table covers every enum value, and every routed token sits in exactly one tier', () => {
  const route = approvalPolicy.UNITY_ADS_ACTION_ROUTE;
  assert.deepEqual(Object.keys(route).sort(), [...TOOL_ACTIONS].sort());
  for (const [a, token] of Object.entries(route)) {
    const tiers = [approvalPolicy.READ_ONLY_ACTIONS, approvalPolicy.SPEND_ACTIONS, approvalPolicy.CARDED_DESTRUCTIVE_ACTIONS]
      .filter((set) => set.has(token)).length;
    assert.equal(tiers, 1, `${a} -> '${token}' must be in exactly one approval tier`);
  }
});

test('main.js spend branch prints the Unity card for all four spend tokens', () => {
  for (const token of ['unity-create-campaign', 'unity-budget', 'unity-bids', 'unity-activate']) {
    assert.ok(MAIN_JS.includes(`'${token}': approvalPolicy.unityAdsCard(`), `main.js spend translations miss ${token}`);
  }
  assert.match(MAIN_JS, /toolName === 'mcp__merlin__unity_ads'[\s\S]{0,300}unityAdsCard\(input\.action, input\)/,
    'translateTool must label the Unity CARDED_DESTRUCTIVE writes');
});

test('spend cards show the exact dollar amounts in plain English', () => {
  const create = approvalPolicy.unityAdsCard('create-campaign', {
    campaignName: 'US iOS CPI', unityOptimizationType: 'cpi', dailyBudget: 150, unityTotalBudget: '3000',
    unityBids: [{ country: 'US', bid: '2.5' }, { country: 'CA', bid: 1.75 }],
  });
  assert.match(create.label, /paused/i);
  assert.match(create.label, /US iOS CPI/);
  assert.match(create.cost, /\$150\/day/);
  assert.match(create.cost, /Total budget \$3,000/);
  assert.match(create.cost, /US \$2\.50 per install/);
  assert.match(create.cost, /CA \$1\.75 per install/);

  const budget = approvalPolicy.unityAdsCard('budget', { campaignId: '5f0c1a2b3c4d5e6f7a8b9c0d', unityCountryGroups: [{ name: 'Tier1', dailyLimit: '200' }] });
  assert.match(budget.label, /campaign \(5f0c1a2b3c4d5e6f7a8b9c0d\)/);
  assert.match(budget.cost, /Tier1 \$200\/day/);

  const bids = approvalPolicy.unityAdsCard('bids', { campaignId: 'c1', unityBidMode: 'replace', unityBids: [{ country: 'US', roasTargetPercent: 150, maxBid: '40' }] });
  assert.match(bids.cost, /US ROAS target 150% \(max bid \$40\)/);
  assert.match(bids.cost, /Replaces every bid/);

  const act = approvalPolicy.unityAdsCard('activate', { campaignId: 'c1' });
  assert.match(act.label, /Turn on Unity Ads campaign \(c1\)/);
  assert.match(act.cost, /Starts ad spend/);

  const bad = approvalPolicy.unityAdsCard('budget', { campaignId: 'c1', dailyBudget: 'abc' });
  assert.match(bad.cost, /could not read/);
  for (const card of [create, budget, bids, act, bad]) {
    assert.ok(!/\u2014/.test(card.label + card.cost), 'no em dashes in card text');
  }
});

test('card text strips control and bidi characters from model strings', () => {
  const c = approvalPolicy.unityAdsCard('create-campaign', { campaignName: 'Safe‮evil\u0007', dailyBudget: 10, unityBids: [] });
  assert.ok(!/[‮\u0007]/.test(c.label));
});

test('Bash path: every approval-gated unity-ads-* engine action is carded or exempt like its Snapchat equivalent', () => {
  const manifest = JSON.parse(read('engine-approval-actions.json')).actions.filter((a) => a.startsWith('unity-ads-'));
  assert.equal(manifest.length, 11, `expected the 11 gated Unity writes in the manifest, got ${manifest.join(', ')}`);
  // Same exemptions as snapchat-kill, snapchat-upload-media, snapchat-create-creative.
  const EXEMPT = { 'unity-ads-pause': 'snapchat-kill', 'unity-ads-upload-creative': 'snapchat-upload-media', 'unity-ads-create-pack': 'snapchat-create-creative' };
  for (const a of manifest) {
    const carded = bashRoute.BASH_SPEND.has(a) || bashRoute.BASH_CARDED_DESTRUCTIVE.has(a);
    assert.ok(!bashRoute.BASH_PUSH_ONLY.has(a), `${a} must never be in-cap auto-approvable`);
    if (EXEMPT[a]) {
      assert.ok(!carded, `${a} must not card on the Bash path`);
      assert.ok(a in bashRoute.ENGINE_GATED_EXEMPT, `${a} must be exempt with a reason`);
      assert.ok(EXEMPT[a] in bashRoute.ENGINE_GATED_EXEMPT, `${EXEMPT[a]} is the parity anchor and must still be exempt`);
    } else {
      assert.ok(carded, `${a} must card on the Bash path`);
      assert.ok(!(a in bashRoute.ENGINE_GATED_EXEMPT), `${a} must not be exempt`);
    }
  }
  assert.equal(bashRoute.ENGINE_GATED_EXEMPT['unity-ads-pause'], bashRoute.ENGINE_GATED_EXEMPT['snapchat-kill'], 'pause follows the kill policy');
  for (const a of ['unity-ads-create-campaign', 'unity-ads-budget', 'unity-ads-bids', 'unity-ads-activate']) {
    assert.ok(bashRoute.BASH_SPEND.has(a), `${a} must be a Bash spend card`);
  }
});

test('Bash spend card reads amounts from the engine JSON, and says so when it cannot', () => {
  const ok = bashRoute.unityBashCard('unity-ads-budget', '{"action":"unity-ads-budget","campaignId":"c1","dailyBudget":75,"approved":true}');
  assert.match(ok.label, /campaign \(c1\)/);
  assert.match(ok.cost, /\$75\/day/);
  const spend = bashRoute.bashSpendCard('unity-ads-activate', '{"action":"unity-ads-activate","campaignId":"c9"}');
  assert.match(spend.label, /Turn on Unity Ads campaign \(c9\)/);
  const unreadable = bashRoute.unityBashCard('unity-ads-bids', 'not json');
  assert.match(unreadable.cost, /could not read the amounts/);
  const mismatch = bashRoute.unityBashCard('unity-ads-bids', '{"action":"unity-ads-verify"}');
  assert.match(mismatch.cost, /could not read the amounts/);
  assert.equal(bashRoute.unityBashCard('unity-ads-insights', '{}').cost, 'Free');
});

test('the model is told the engine spend rules and what force overrides on Unity', () => {
  const t = byName('unity_ads');
  const desc = t.description;
  assert.match(desc, /never both/, 'mixed dailyBudget + unityCountryGroups refusal');
  assert.match(desc, /no daily cap/, 'uncapped live campaign refusal');
  assert.match(desc, /cannot be read/, 'live list unreadable refusal');
  assert.match(desc, /emergency brake/, 'pause runs with no card');
  const force = t.schema.force.__desc || '';
  for (const re of [/force:true/, /no daily cap/, /\$25 per install/, /already exists/, /last creative pack/, /does not skip the approval card/]) {
    assert.match(force, re);
  }
  for (const s of [desc, force]) assert.ok(!/\u2014/.test(s), 'no em dashes');
});

// ── (4) brand scope and vault mirrors ────────────────────────────────

const UNITY_BRAND_KEYS = ['unityAdsKeyId', 'unityAdsSecretKey', 'unityAdsOrgId', 'unityAdsApplicationId'];

test('BRAND_KEYS carries the Unity keys and they mirror Go brandScopedKeys exactly', () => {
  const m = MAIN_JS.match(/const BRAND_KEYS = \[([\s\S]*?)\];/);
  assert.ok(m, 'BRAND_KEYS not found');
  const appUnity = [...m[1].replace(/\/\/[^\n]*/g, '').matchAll(/'(unity[A-Za-z]+)'/g)].map((x) => x[1]).sort();
  assert.deepEqual(appUnity, [...UNITY_BRAND_KEYS].sort());
  const universal = MAIN_JS.match(/const UNIVERSAL_KEYS = [\s\S]*?\]/);
  if (universal) assert.ok(!/unity/i.test(universal[0]), 'Unity keys must never be universal');
  if (!VAULT_GO) return;
  const goStart = VAULT_GO.indexOf('brandScopedKeys');
  assert.ok(goStart >= 0, 'brandScopedKeys missing from vault.go');
  const goUnity = [...VAULT_GO.slice(goStart).matchAll(/"(unity[A-Za-z]+)":\s*true/g)].map((x) => x[1]).sort();
  assert.deepEqual(goUnity, appUnity, 'Electron BRAND_KEYS and Go brandScopedKeys disagree on Unity keys');
});

test('Unity credentials are vaulted, not blind-savable, and disconnect mirrors Go platformVaultKeys', () => {
  for (const k of UNITY_BRAND_KEYS) {
    assert.ok(VAULT_SENSITIVE_KEYS.includes(k), `${k} must be vaulted`);
    assert.ok(!CONFIG_FIELD_ALLOWLIST.has(k), `${k} must not be savable through save-config-field (the tile verifies first)`);
  }
  const dm = MAIN_JS.match(/unity_ads: \[([^\]]*)\]/);
  assert.ok(dm, 'disconnect keyMap has no unity_ads entry');
  const appKeys = [...dm[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  for (const k of UNITY_BRAND_KEYS) assert.ok(appKeys.includes(k), `disconnect must clear ${k}`);
  assert.ok(appKeys.includes('unityAdsApiGeneration'), 'disconnect must clear the detected API generation');
  if (!OAUTH_GO) return;
  const gm = OAUTH_GO.match(/"unity_ads":\s*\{([^}]*)\}/);
  assert.ok(gm, 'oauth.go platformVaultKeys has no unity_ads');
  for (const k of [...gm[1].matchAll(/"([^"]+)"/g)].map((x) => x[1])) assert.ok(appKeys.includes(k), `disconnect misses Go key ${k}`);
});

test('connection status needs all three Unity credentials', () => {
  assert.match(MAIN_JS, /\['unityAdsKeyId', 'unityAdsSecretKey', 'unityAdsOrgId'\]\.every\(unityResolves\)/);
  assert.match(MAIN_JS, /platform: 'unity_ads', status: 'connected'/);
});

// ── (5) host blocklist ───────────────────────────────────────────────

function runHook(command) {
  const env = { ...process.env };
  delete env.TOOL_INPUT;
  delete env.TOOL_NAME;
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), env, encoding: 'utf8',
  }).status;
}

test('direct calls to Unity Ads hosts are blocked by the hook and by canUseTool', () => {
  assert.equal(runHook('curl -u k:s https://services.api.unity.com/ads/advertiser/public/v1/organizations/1/apps'), 2);
  assert.equal(runHook('curl https://staging.services.api.unity.com/advertise/stats/v2/organizations/1/reports/acquisitions'), 2);
  assert.equal(runHook('curl https://services.api.unity.com/advertise/v1/organizations/1/apps'), 2);
  const block = MAIN_JS.match(/const BANNED_API_HOSTS = \[([\s\S]*?)\];/);
  assert.ok(block && block[1].includes("'services.api.unity.com'"), 'main.js BANNED_API_HOSTS must include services.api.unity.com');
});

// ── (6) tile and connect flow ────────────────────────────────────────

test('Unity Ads tile is visible for every vertical, including a non-gaming ecommerce brand', () => {
  assert.match(INDEX_HTML, /data-platform="unity_ads" data-scope="brand"/);
  const profiles = [...RENDERER.matchAll(/integrations: \[([^\]]*)\]/g)].map((m) => m[1]);
  assert.ok(profiles.length >= 7, 'expected the vertical profiles');
  for (const p of profiles) assert.ok(p.includes("'unity_ads'"), 'a vertical is missing unity_ads');
  const ecom = RENDERER.match(/ecommerce:\s*\{[\s\S]*?integrations: \[([^\]]*)\]/);
  assert.ok(ecom && ecom[1].includes("'unity_ads'"), 'ecommerce brands must see the Unity Ads tile');
  assert.match(RENDERER, /unity_ads: 'Unity Ads'/);
});

test('tile click opens the Unity verify-then-save modal, never a blind save', () => {
  assert.match(RENDERER, /unity_ads: showUnityAdsConnectModal,/);
  const fn = RENDERER.slice(RENDERER.indexOf('function showUnityAdsConnectModal'), RENDERER.indexOf('// Cin7 connect modal'));
  assert.match(fn, /merlin\.verifyUnityAdsKey\(keyId, secret, orgId, activeBrand\)/);
  assert.ok(!/saveConfigField/.test(fn), 'the Unity tile must not save before Unity accepts the key');
  assert.match(fn, /friendlyErrorPlain\(/, 'Rule 6: errors render through friendlyErrorPlain');
  assert.match(fn, /app-install/);
  assert.match(PRELOAD, /verifyUnityAdsKey: \(keyId, secretKey, orgId, brand\) => ipcRenderer\.invoke\('verify-unity-ads-key'/);
  assert.match(MAIN_JS, /ipcMain\.handle\('verify-unity-ads-key'[\s\S]{0,2000}unityAdsConnect\.verifyAndSaveUnityAds\(/);
});

const VERIFY_OK = [
  '  ✦ Unity Ads connected: organization 123 (unified API), 1 app(s), reporting available',
  '============================================================',
  '  Connected!',
  JSON.stringify({ unityAdsOrgId: '123', unityAdsApplicationId: '0f8fad5b-d9cb-469f-a165-70867728950e', unityAdsApiGeneration: 'unified', appsAccess: true, statsAccess: true, apps: [{ id: 'a' }], warnings: [] }, null, 2),
].join('\n');

test('connect success: verify passes, then all five fields are saved brand-scoped', async () => {
  const saved = [];
  let sentCmd = null;
  const res = await unityConnect.verifyAndSaveUnityAds(' kid ', ' sec ', '123', 'gameco', {
    runEngine: async (cmd) => { sentCmd = JSON.parse(cmd); return { err: null, stdout: VERIFY_OK, stderr: '' }; },
    persist: (k, v, b) => saved.push([k, v, b]),
  });
  assert.equal(res.success, true);
  assert.equal(res.generation, 'unified');
  assert.equal(res.appCount, 1);
  assert.equal(res.reporting, true);
  assert.deepEqual(sentCmd, { action: 'unity-ads-verify', brand: 'gameco', unityAdsKeyId: 'kid', unityAdsSecretKey: 'sec', unityAdsOrgId: '123' });
  assert.deepEqual(saved, [
    ['unityAdsKeyId', 'kid', 'gameco'], ['unityAdsSecretKey', 'sec', 'gameco'], ['unityAdsOrgId', '123', 'gameco'],
    ['unityAdsApplicationId', '0f8fad5b-d9cb-469f-a165-70867728950e', 'gameco'], ['unityAdsApiGeneration', 'unified', 'gameco'],
  ]);
  assert.ok(!JSON.stringify(res).includes('sec'), 'the secret is never returned');
});

test('connect failure: nothing is saved and only the friendly engine line is returned', async () => {
  const saved = [];
  const res = await unityConnect.verifyAndSaveUnityAds('kid', 'sec', '123', 'gameco', {
    runEngine: async () => ({
      err: new Error('exit 2'), stdout: '',
      stderr: '[unity_ads] HTTP 401 body=redacted\n2026/12/17 10:00:00 [ERROR] Could not verify Unity Ads: Unity didn\'t accept this key. Check the Key ID and Secret Key in the Unity Ads tile.\n',
    }),
    persist: (k) => saved.push(k),
  });
  assert.equal(res.success, false);
  assert.equal(saved.length, 0, 'a rejected key must never be stored');
  assert.equal(res.error, 'Could not verify Unity Ads: Unity didn\'t accept this key. Check the Key ID and Secret Key in the Unity Ads tile.');
  assert.ok(!/HTTP 401/.test(res.error));
});

test('connect refuses bad input before running the engine, and clears a stale default app', async () => {
  let ran = false;
  const deps = { runEngine: async () => { ran = true; return { err: null, stdout: VERIFY_OK }; }, persist: () => {} };
  assert.match((await unityConnect.verifyAndSaveUnityAds('kid', 'sec', 'org-abc', 'b', deps)).error, /Organization core ID is a number/);
  assert.match((await unityConnect.verifyAndSaveUnityAds('', 'sec', '1', 'b', deps)).error, /needs all three/);
  assert.equal(ran, false);
  const multi = VERIFY_OK.replace('"unityAdsApplicationId": "0f8fad5b-d9cb-469f-a165-70867728950e",', '');
  const saved = {};
  const res = await unityConnect.verifyAndSaveUnityAds('kid', 'sec', '1', 'b', {
    runEngine: async () => ({ err: null, stdout: multi }), persist: (k, v) => { saved[k] = v; },
  });
  assert.equal(res.success, true);
  assert.equal(saved.unityAdsApplicationId, '', 'no single default app: the old one is cleared');
  const unreadable = await unityConnect.verifyAndSaveUnityAds('kid', 'sec', '1', 'b', {
    runEngine: async () => ({ err: null, stdout: 'Connected! not json' }), persist: () => { throw new Error('must not save'); },
  });
  assert.equal(unreadable.success, false);
});
