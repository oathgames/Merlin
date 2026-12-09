// Google Ads campaign rename reachability, Hard-Won Rule 23.
//
// The engine action google-ads-rename-campaigns (autocmo-core/
// googleads_rename.go) reads Command.CampaignRenames by its Go json tag
// "campaignRenames", each item {campaignId, name}. runBinary copies MCP arg
// keys onto the Command verbatim and zod strips anything undeclared, so the
// key must be DECLARED on google_ads with the exact Go spelling and must land
// in the --cmd JSON.
//
// Also pins the approval routing (Rule 19) on both paths:
//   MCP:  rename-campaigns is a carded non-spend write (CARDED_DESTRUCTIVE).
//   Bash: google-ads-rename-campaigns cards even with approved:true.
//
// Stdlib only (CI runs app tests without npm install).

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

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

test('google_ads exposes and documents rename-campaigns', () => {
  const t = googleAds();
  assert.ok(t.schema.action.__enum.includes('rename-campaigns'), 'action enum is missing rename-campaigns');
  assert.ok(t.description.includes('rename-campaigns ('), 'description must document rename-campaigns');
});

test('campaignRenames is declared with the Go json spelling', () => {
  const s = googleAds().schema;
  assert.ok(s.campaignRenames && s.campaignRenames.__item, 'campaignRenames must be an array');
  const shape = s.campaignRenames.__item.__shape;
  assert.ok(shape, 'campaignRenames items must be objects');
  assert.deepEqual(Object.keys(shape).sort(), ['campaignId', 'name']);
});

test('rename-campaigns args land verbatim in --cmd, preview and approved', async () => {
  const campaignRenames = [{ campaignId: '23737955007', name: 'F21 | Search | Non Brand' }, { campaignId: '111', name: 'Brand PMax' }];
  let cmd = await engineCmd({ action: 'rename-campaigns', brand: 'apotheke', campaignRenames });
  assert.equal(cmd.action, 'google-ads-rename-campaigns');
  assert.deepEqual(cmd.campaignRenames, campaignRenames);
  assert.ok(!cmd.approved);
  cmd = await engineCmd({ action: 'rename-campaigns', brand: 'apotheke', campaignRenames, approved: true });
  assert.equal(cmd.approved, true);
});

test('MCP policy: rename-campaigns is a carded non-spend write', () => {
  assert.ok(policy.CARDED_DESTRUCTIVE_ACTIONS.has('rename-campaigns'));
  assert.ok(!policy.READ_ONLY_ACTIONS.has('rename-campaigns'));
  assert.ok(!policy.SPEND_ACTIONS.has('rename-campaigns'), 'a rename moves no money');
  assert.equal(policy.resolveMerlinAction('mcp__merlin__google_ads', { action: 'rename-campaigns' }).effectiveAction, 'rename-campaigns');
});

test('Bash path cards google-ads-rename-campaigns even with approved:true', () => {
  const BIN = '.claude/tools/Merlin.exe';
  for (const extra of ['', ',"approved":true']) {
    const r = route.routeBash(`${BIN} --cmd '{"action":"google-ads-rename-campaigns","brand":"acme"${extra}}'`);
    assert.equal(r.route, 'destructive', `rename${extra} must card, got ${r.route}`);
  }
});

test('engine approval manifest lists google-ads-rename-campaigns', () => {
  const m = JSON.parse(fs.readFileSync(path.join(__dirname, 'engine-approval-actions.json'), 'utf8'));
  assert.ok(m.actions.includes('google-ads-rename-campaigns'));
});
