// Google Ads keyword management reachability, Hard-Won Rule 23.
//
// The engine actions google-ads-keywords-list, google-ads-adgroup-create,
// google-ads-keywords-add, google-ads-keyword-status and
// google-ads-pmax-search-themes (autocmo-core/googleads_keywords.go,
// googleads_pmax_themes.go) read Command fields by their Go `json:"..."` tags.
// runBinary copies MCP arg keys onto the Command verbatim and zod strips
// anything undeclared, so every key must be DECLARED on google_ads with the
// exact Go spelling and must land in the --cmd JSON.
//
// Also pins the approval routing (Rule 19) on both paths:
//   MCP:  keywords-list is a read; keywords-add, adgroup-create and
//         keyword-status (ENABLED or anything not exactly PAUSED) are SPEND;
//         keyword-status PAUSED and pmax-search-themes are carded writes.
//   Bash: every write cards even with approved:true in the --cmd JSON.
//
// Stdlib only (CI runs app tests without npm install).

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const childProcess = require('child_process');
const execFileCalls = [];
childProcess.execFile = function fakeExecFile(file, args, options, callback) {
  execFileCalls.push({ file, args, options });
  const child = { stdin: { on() {}, write() {}, end() {} }, kill() {} };
  setImmediate(() => callback(null, 'ok', ''));
  return child;
};

const { buildTools } = require('./mcp-tools');
const policy = require('./mcp-approval-policy');
const route = require('./bash-approval-route');

const WRITES = ['adgroup-create', 'keywords-add', 'keyword-status', 'pmax-search-themes'];
const ALL = ['keywords-list', ...WRITES];

function makeRecordingZ() {
  const node = (extra = {}) => ({
    ...extra,
    optional: () => node(extra),
    describe: () => node(extra),
    default: () => node(extra),
    regex: () => node(extra),
    int: () => node(extra),
  });
  return {
    string: () => node(), number: () => node(), boolean: () => node(),
    any: () => node({ __any: true }), enum: (vals) => node({ __enum: vals }),
    coerce: { number: () => node() },
    array: (item) => node({ __item: item }),
    object: (shape) => node({ __shape: shape }),
    record: () => node(),
  };
}

function makeCtx() {
  return {
    getConnections: () => [],
    readConfig: () => ({ googleAccessToken: 'x', maxDailyAdBudget: 500 }),
    readBrandConfig: () => ({ googleAccessToken: 'x', maxDailyAdBudget: 500 }),
    buildStrictBrandConfig: () => ({ googleAccessToken: 'x', maxDailyAdBudget: 500 }),
    writeConfig: () => {},
    writeBrandTokens: () => {},
    getBinaryPath: () => __filename,
    appRoot: path.join(__dirname, '..'),
    isBinaryTooOld: () => false,
    awaitStartupChecks: async () => {},
    activeChildProcesses: new Set(),
  };
}

function googleAds() {
  const entries = [];
  const tool = (name, description, schema, handler, options) => {
    entries.push({ name, description, schema, handler, options });
    return { name };
  };
  buildTools(tool, makeRecordingZ(), makeCtx());
  const t = entries.find((e) => e.name === 'google_ads');
  assert.ok(t, 'google_ads must be registered');
  return t;
}

async function engineCmd(args) {
  execFileCalls.length = 0;
  await googleAds().handler(args);
  const call = execFileCalls.find((c) => c.args.includes('--cmd'));
  assert.ok(call, 'engine must be invoked');
  return JSON.parse(call.args[call.args.indexOf('--cmd') + 1]);
}

test('google_ads exposes the five keyword-management actions', () => {
  const t = googleAds();
  const vals = t.schema.action.__enum;
  for (const a of ALL) {
    assert.ok(vals.includes(a), `google_ads action enum is missing ${a}`);
    assert.ok(t.description.includes(a + ' ('), `google_ads description must document ${a}`);
  }
});

test('google_ads declares every Command key the engine reads, with Go spelling', () => {
  const schema = googleAds().schema;
  for (const k of ['adGroupId', 'adGroupName', 'cpcBidMicros', 'copyAdsFromAdGroupId', 'finalUrl', 'criterionIds',
    'themes', 'assetGroupId', 'allAssetGroups', 'status', 'days', 'matchType', 'keywords', 'campaignId', 'approved']) {
    assert.ok(Object.prototype.hasOwnProperty.call(schema, k), `google_ads is missing "${k}"`);
  }
  for (const k of ['criterionIds', 'themes', 'keywords']) {
    assert.ok(schema[k].__item, `${k} must be declared as an array`);
  }
  assert.ok(schema.keywords.__item.__any, 'keywords items must accept strings or {text, matchType, finalUrl} objects');
  assert.deepEqual(schema.status.__enum, ['PAUSED', 'ENABLED']);
  assert.deepEqual(schema.matchType.__enum, ['EXACT', 'PHRASE', 'BROAD']);
});

test('approval policy: keywords-list read, three SPEND writes, two carded writes', () => {
  assert.ok(policy.READ_ONLY_ACTIONS.has('keywords-list'));
  assert.ok(!policy.SPEND_ACTIONS.has('keywords-list') && !policy.CARDED_DESTRUCTIVE_ACTIONS.has('keywords-list'));
  for (const a of ['keywords-add', 'adgroup-create', 'keyword-status']) {
    assert.ok(policy.SPEND_ACTIONS.has(a), `${a} can start spend, it must be SPEND`);
    assert.ok(!policy.READ_ONLY_ACTIONS.has(a), `${a} is a write`);
  }
  for (const a of ['keyword-pause', 'pmax-search-themes']) {
    assert.ok(policy.CARDED_DESTRUCTIVE_ACTIONS.has(a), `${a} must card`);
    assert.ok(!policy.READ_ONLY_ACTIONS.has(a), `${a} is a write`);
  }
});

test('keyword-status: only an exact PAUSED routes to keyword-pause, everything else is SPEND', () => {
  const r = (input) => policy.resolveMerlinAction('mcp__merlin__google_ads', { action: 'keyword-status', ...input }).effectiveAction;
  assert.equal(r({ status: 'PAUSED' }), 'keyword-pause');
  for (const s of ['ENABLED', 'paused', ' PAUSED', undefined, '', true]) {
    assert.equal(r({ status: s }), 'keyword-status', `status ${JSON.stringify(s)} must stay SPEND`);
  }
  assert.equal(policy.resolveMerlinAction('mcp__merlin__google_ads', { action: 'keywords-add' }).effectiveAction, 'keywords-add');
});

test('keywords-list routes to google-ads-keywords-list and cannot carry a write', async () => {
  const cmd = await engineCmd({ action: 'keywords-list', brand: 'apotheke', campaignId: '237', adGroupId: '190', days: 14, approved: true, force: true });
  assert.equal(cmd.action, 'google-ads-keywords-list');
  assert.equal(cmd.adGroupId, '190');
  assert.equal(cmd.days, 14);
  assert.ok(!cmd.approved, 'read action must strip approved');
  assert.ok(!cmd.force, 'read action must strip force');
});

test('adgroup-create args land verbatim in --cmd', async () => {
  const cmd = await engineCmd({
    action: 'adgroup-create', brand: 'apotheke', campaignId: '237', adGroupName: 'Candles | Exact',
    cpcBidMicros: 1500000, copyAdsFromAdGroupId: '190', finalUrl: 'https://example.com/c', approved: true,
  });
  assert.equal(cmd.action, 'google-ads-adgroup-create');
  assert.equal(cmd.adGroupName, 'Candles | Exact');
  assert.equal(cmd.cpcBidMicros, 1500000);
  assert.equal(cmd.copyAdsFromAdGroupId, '190');
  assert.equal(cmd.finalUrl, 'https://example.com/c');
  assert.equal(cmd.approved, true);
});

test('keywords-add accepts strings and {text, matchType, finalUrl} objects verbatim', async () => {
  const keywords = ['soy candles', { text: 'luxury candles', matchType: 'EXACT', finalUrl: 'https://example.com/l' }];
  const cmd = await engineCmd({ action: 'keywords-add', brand: 'apotheke', adGroupId: '190', matchType: 'PHRASE', keywords, finalUrl: 'https://example.com' });
  assert.equal(cmd.action, 'google-ads-keywords-add');
  assert.deepEqual(cmd.keywords, keywords);
  assert.equal(cmd.matchType, 'PHRASE');
  assert.equal(cmd.adGroupId, '190');
});

test('search-create still sends plain-string keywords unchanged', async () => {
  const cmd = await engineCmd({
    action: 'search-create', brand: 'apotheke', campaignName: 'Search_NonBrand', dailyBudget: 50,
    adLink: 'https://example.com', keywords: ['luxury candles'], headlines: ['a', 'b', 'c'], descriptions: ['d', 'e'],
  });
  assert.equal(cmd.action, 'google-ads-search-create');
  assert.deepEqual(cmd.keywords, ['luxury candles']);
});

test('keyword-status and pmax-search-themes args land verbatim in --cmd', async () => {
  let cmd = await engineCmd({ action: 'keyword-status', brand: 'apotheke', adGroupId: '190', criterionIds: ['11', '12'], status: 'PAUSED', approved: true });
  assert.equal(cmd.action, 'google-ads-keyword-status');
  assert.deepEqual(cmd.criterionIds, ['11', '12']);
  assert.equal(cmd.status, 'PAUSED');
  cmd = await engineCmd({ action: 'pmax-search-themes', brand: 'apotheke', campaignId: '220', assetGroupId: '65', themes: ['soy candles'] });
  assert.equal(cmd.action, 'google-ads-pmax-search-themes');
  assert.equal(cmd.assetGroupId, '65');
  assert.deepEqual(cmd.themes, ['soy candles']);
  cmd = await engineCmd({ action: 'pmax-search-themes', brand: 'apotheke', campaignId: '220', allAssetGroups: true, themes: ['a'] });
  assert.equal(cmd.allAssetGroups, true);
});

test('Bash path cards every keyword write even with approved:true', () => {
  const BIN = '.claude/tools/Merlin.exe';
  const want = {
    'google-ads-keywords-add': 'spend',
    'google-ads-adgroup-create': 'spend',
    'google-ads-keyword-status': 'spend',
    'google-ads-pmax-search-themes': 'destructive',
  };
  for (const [action, expected] of Object.entries(want)) {
    for (const extra of ['', ',"approved":true', ',"approved":true,"status":"PAUSED"', ',"approved":true,"status":"ENABLED"']) {
      const r = route.routeBash(`${BIN} --cmd '{"action":"${action}","brand":"acme"${extra}}'`);
      assert.equal(r.route, expected, `${action}${extra} must card as ${expected}, got ${r.route}`);
    }
  }
  // keyword-status must never take the in-cap auto-approve path.
  assert.ok(!route.BASH_PUSH_ONLY || !route.BASH_PUSH_ONLY.has('google-ads-keyword-status'));
});
