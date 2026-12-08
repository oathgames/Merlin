// meta-instagram-creators.test.js
//
// The opt-in "Connect Instagram creators" login (platform meta_instagram,
// 2026-12-08, ig-creator-access) and the read-only meta_audit
// token-permissions route. Engine side: autocmo-core
// meta_instagram_creators.go + getMetaInstagramCreatorsOAuth in oauth.go.
//
// Pins:
//   - the fast-open provider requests EXACTLY the Meta Ads scopes plus
//     instagram_basic + instagram_branded_content_ads_brand, on the same app,
//     through the same Worker relay, and the Meta Ads provider is unchanged;
//   - a callback with the wrong state is refused (constant-time compare);
//   - platform_login accepts meta_instagram (real zod), runs the OAuth flow
//     for the brand, and never returns token material;
//   - the token is vaulted, brand scoped, and cleared on disconnect;
//   - meta_audit token-permissions reaches meta-token-permissions without an
//     approval card.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Patched BEFORE requiring mcp-tools (it destructures execFile at load time).
const childProcess = require('node:child_process');
const execFileCalls = [];
childProcess.execFile = function fakeExecFile(file, args, options, callback) {
  execFileCalls.push({ file, args, options });
  const child = { stdin: { on() {}, write() {}, end() {} }, kill() {} };
  setImmediate(() => callback(null, 'ok', ''));
  return child;
};

const { PROVIDERS, ACTIVE_PLATFORMS, buildAuthUrl } = require('./oauth-provider-config');
const { validateIncomingState } = require('./oauth-fast-open');
const { VAULT_SENSITIVE_KEYS, splitOAuthPersistFields } = require('./oauth-persist');
const { buildTools, META_AUDIT_ACTION_MAP } = require('./mcp-tools');

const MAIN_SRC = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const IG_SCOPES = ['instagram_basic', 'instagram_branded_content_ads_brand'];

function scopeList(s) {
  return s.split(/[\s,]+/).filter(Boolean);
}

test('meta_instagram requests the Meta Ads scopes plus the two Instagram scopes, Meta unchanged', () => {
  const ig = PROVIDERS.meta_instagram;
  const meta = PROVIDERS.meta;
  assert.ok(ig, 'PROVIDERS.meta_instagram missing');
  assert.deepEqual(scopeList(ig.scopes), [...scopeList(meta.scopes), ...IG_SCOPES],
    'creators scopes must be exactly the Meta Ads scopes with the Instagram scopes appended');
  for (const s of scopeList(meta.scopes)) {
    assert.ok(!s.startsWith('instagram'), `the Meta Ads provider must not request ${s}`);
  }
  assert.equal(ig.providerKey, 'meta_instagram');
  assert.equal(ig.clientId, meta.clientId, 'same Meta app');
  assert.equal(ig.authUrl, meta.authUrl);
  assert.equal(ig.redirectUri, meta.redirectUri, 'same Worker relay');
  assert.equal(ig.usesPKCE, meta.usesPKCE);
  assert.deepEqual(ig.extraParams, {}, 'no FBLB config_id: it would pin its own permission set and drop the Instagram scopes');
  assert.ok(ACTIVE_PLATFORMS.includes('meta_instagram'), 'meta_instagram must take the browser-first fast-open path');
});

test('meta_instagram authorize URL carries the scopes and a state the callback must match', () => {
  const built = buildAuthUrl('meta_instagram', { localPort: 49152 });
  const u = new URL(built.authUrl);
  assert.deepEqual(scopeList(u.searchParams.get('scope')), scopeList(PROVIDERS.meta_instagram.scopes));
  assert.equal(u.searchParams.get('client_id'), PROVIDERS.meta.clientId);
  assert.equal(u.searchParams.get('redirect_uri'), 'https://merlingotme.com/auth/callback');
  assert.equal(u.searchParams.get('state'), built.authState);
  assert.ok(!u.searchParams.has('config_id'));
  assert.equal(built.providerKey, 'meta_instagram', 'the exchange must be dispatched as meta_instagram, never meta');
  // State mismatch is refused; the real state (bare or |port form) passes.
  assert.equal(validateIncomingState('attacker-state', built.state, built.authState), false);
  assert.equal(validateIncomingState(built.state.slice(0, -1) + (built.state.endsWith('0') ? '1' : '0'), built.state, built.authState), false);
  assert.equal(validateIncomingState('', built.state, built.authState), false);
  assert.equal(validateIncomingState(built.authState, built.state, built.authState), true);
  assert.equal(validateIncomingState(built.state, built.state, built.authState), true);
});

test('metaInstagramCreatorsToken is vaulted, brand scoped, and cleared on disconnect', () => {
  assert.ok(VAULT_SENSITIVE_KEYS.includes('metaInstagramCreatorsToken'));
  const puts = [];
  const { publicFields, placeholders } = splitOAuthPersistFields('brand-a', {
    metaInstagramCreatorsToken: 'creators-token-BBB',
    metaInstagramCreatorsTokenExpiresAt: 1800000000,
  }, (b, k, v) => puts.push([b, k, v]));
  assert.deepEqual(puts, [['brand-a', 'metaInstagramCreatorsToken', 'creators-token-BBB']]);
  assert.equal(placeholders.metaInstagramCreatorsToken, '@@VAULT:metaInstagramCreatorsToken@@');
  assert.ok(!JSON.stringify(publicFields).includes('creators-token-BBB'), 'the token must never be written as plaintext config');
  assert.ok(!('metaAccessToken' in publicFields) && !('metaAccessToken' in placeholders), 'the creators result must not touch metaAccessToken');

  const brandKeys = MAIN_SRC.match(/const BRAND_KEYS = \[([\s\S]*?)\];/);
  assert.ok(brandKeys && /'metaInstagramCreatorsToken'/.test(brandKeys[1]), 'BRAND_KEYS must list metaInstagramCreatorsToken (mirror of Go brandScopedKeys)');
  const metaKeys = MAIN_SRC.match(/\n\s+meta: \[([^\]]*)\],/);
  assert.ok(metaKeys && metaKeys[1].includes("'metaInstagramCreatorsToken'"), 'disconnecting Meta must also drop the creators grant');
  const igKeys = MAIN_SRC.match(/\n\s+meta_instagram: \[([^\]]*)\],/);
  assert.ok(igKeys && igKeys[1].includes("'metaInstagramCreatorsToken'") && !igKeys[1].includes("'metaAccessToken'"),
    'disconnecting Instagram creators drops only its own token');
});

function realTools(ctxOverrides) {
  const { z } = require('zod');
  const entries = [];
  buildTools((name, description, schema, handler, options) => {
    entries.push({ name, description, schema, handler, options });
    return { name };
  }, z, {
    getConnections: () => [],
    readConfig: () => ({ metaAccessToken: 'x' }),
    readBrandConfig: () => ({ metaAccessToken: 'x' }),
    buildStrictBrandConfig: () => ({ metaAccessToken: 'x' }),
    writeConfig: () => {},
    writeBrandTokens: () => {},
    getBinaryPath: () => __filename,
    appRoot: path.join(__dirname, '..'),
    isBinaryTooOld: () => false,
    awaitStartupChecks: async () => {},
    activeChildProcesses: new Set(),
    ...ctxOverrides,
  });
  return entries;
}

test('platform_login meta_instagram runs the OAuth flow for the brand and returns no token', async () => {
  const { z } = require('zod');
  const calls = [];
  const tools = realTools({
    runOAuthFlow: async (platform, brand, extra) => {
      calls.push({ platform, brand, extra });
      return { success: true, platform, metaInstagramCreatorsToken: 'creators-token-BBB' };
    },
  });
  const t = tools.find((e) => e.name === 'platform_login');
  assert.ok(t, 'platform_login must be registered');
  const parsed = z.object(t.schema).parse({ platform: 'meta_instagram', brand: 'forever21' });
  const out = await t.handler(parsed);
  assert.deepEqual(calls, [{ platform: 'meta_instagram', brand: 'forever21', extra: undefined }]);
  assert.ok(!JSON.stringify(out).includes('creators-token-BBB'), 'platform_login must never return token material');
  assert.match(t.description, /meta_instagram/, 'the tool description must tell the agent what meta_instagram is');
});

test('meta_audit token-permissions reaches meta-token-permissions as an uncarded read', async () => {
  const { z } = require('zod');
  assert.equal(META_AUDIT_ACTION_MAP['token-permissions'], 'meta-token-permissions');
  const t = realTools({}).find((e) => e.name === 'meta_audit');
  const parsed = z.object(t.schema).parse({ brand: 'forever21', action: 'token-permissions' });
  execFileCalls.length = 0;
  await t.handler(parsed);
  const call = execFileCalls[execFileCalls.length - 1];
  assert.ok(call, 'the handler must reach the binary');
  const cmd = JSON.parse(call.args[call.args.indexOf('--cmd') + 1]);
  assert.equal(cmd.action, 'meta-token-permissions');
  assert.equal(cmd.brand, 'forever21');

  const policy = require('./mcp-approval-policy');
  const eff = policy.resolveMerlinAction('mcp__merlin__meta_audit', { action: 'token-permissions', brand: 'forever21' }).effectiveAction;
  assert.ok(!policy.SPEND_ACTIONS.has(eff) && !policy.CARDED_DESTRUCTIVE_ACTIONS.has(eff),
    `token-permissions resolved to "${eff}", which cards; it is a GET-only read`);
});
