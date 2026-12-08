// REGRESSION GUARD (2026-07-26): Meta ENGINE ACTION reachability.
//
// This is app/mcp-meta-param-reachability.test.js one level up. That file locks
// the PARAMS of an action the MCP layer already routes to; this one locks the
// set of ACTIONS the MCP layer can route to at all.
//
// Incident: `autocmo-core/main.go` has shipped `case "meta-list-adsets":` for
// months — the read that answers "which ad sets exist and what status are they
// in", i.e. the check that a campaign really was staged PAUSED before anyone
// activates it. No MCP tool named it. `grep -rn "list-adsets" autoCMO/app/*.js`
// returned zero non-test hits, so there was no arg spelling, no action value,
// no tool that could reach it. The same audit found ten more:
//   meta-list-ads, meta-list-videos, meta-inspect-adset, meta-catalog-sets,
//   meta-geo-resolve, meta-create-audience, meta-rename-ads, meta-edit-link,
//   meta-delete, aware-audience.
// Plus the mirror-image defect: `meta-adlib`, an action the MCP layer routed to
// that the engine has NEVER had (flagged 2026-05-10, exempted, left broken).
//
// Why the existing tests did not catch it:
//   • mcp-action-go-parity.test.js walks MCP → engine, and ONLY for tools with
//     an `action: z.enum([...])`. Intent tools (mcp-meta-intent.js) have no
//     action enum, which is exactly how meta-adlib survived a parity test that
//     was already running.
//   • Nothing at all walked engine → MCP. An action nobody wired up produced no
//     failure anywhere: not a type error, not a 404, not a lint warning. It
//     simply did not exist as far as the product was concerned.
//
// What this file locks:
//   1. ENGINE → MCP. Every Meta-surface `case "<x>":` in main.go is reachable
//      from some MCP tool, or appears in UNEXPOSED_ENGINE_ACTIONS with a
//      written reason. Adding an engine action and wiring nothing fails here.
//   2. MCP → ENGINE, including intent tools. Every action literal the Meta MCP
//      surface hands to runBinary exists as a real case in main.go. This is the
//      meta-adlib class, and it covers the enum-less intent tools that
//      mcp-action-go-parity.test.js structurally cannot see.
//   3. The meta_audit enum and META_AUDIT_ACTION_MAP agree with each other and
//      with mcp-action-go-parity.test.js's copy of the same routing table.
//   4. The specific actions from this incident stay reachable, by name.
//
// Like mcp-action-go-parity.test.js, the engine-side assertions SKIP when the
// private autocmo-core sibling repo is absent (public-repo CI checks out only
// autoCMO). Dev workspaces always have it, so the contract is enforced at
// dev-time and before every release. The pure-JS assertions always run.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// ── Sources ──────────────────────────────────────────────────────────

const APP_DIR = __dirname;
const MCP_TOOLS_SRC = fs.readFileSync(path.join(APP_DIR, 'mcp-tools.js'), 'utf8');
const MCP_INTENT_SRC = fs.readFileSync(path.join(APP_DIR, 'mcp-meta-intent.js'), 'utf8');
const PARITY_TEST_SRC = fs.readFileSync(path.join(APP_DIR, 'mcp-action-go-parity.test.js'), 'utf8');

const MAIN_GO_PATH = path.join(APP_DIR, '..', '..', 'autocmo-core', 'main.go');
const MAIN_GO_SRC = fs.existsSync(MAIN_GO_PATH) ? fs.readFileSync(MAIN_GO_PATH, 'utf8') : null;
const ENGINE_AVAILABLE = MAIN_GO_SRC !== null;
const SKIP_NO_ENGINE = !ENGINE_AVAILABLE && 'autocmo-core sibling repo not present (public-repo CI)';

// ── execFile capture ─────────────────────────────────────────────────
//
// Patched BEFORE requiring mcp-tools, which destructures execFile at load
// time. Section 6 drives real tool handlers through this to prove the args
// reach the engine's --cmd JSON — declaring an action is only half the
// contract, and the 2026-07-25 param incident was the other half failing.
// node:test gives each file its own process, so this never leaks.
const childProcess = require('node:child_process');
const execFileCalls = [];
childProcess.execFile = function fakeExecFile(file, args, options, callback) {
  execFileCalls.push({ file, args, options });
  const child = { stdin: { on() {}, write() {}, end() {} }, kill() {} };
  setImmediate(() => callback(null, 'ok', ''));
  return child;
};

const { buildTools, META_AUDIT_ACTION_MAP, metaAuditEngineAction } = require('./mcp-tools');

// ── Engine-side extraction ───────────────────────────────────────────

// Every `case "<x>":` literal in main.go's dispatcher.
function extractGoCases(src) {
  const out = new Set();
  const re = /case\s+"([a-z][a-zA-Z0-9_-]*)":/g;
  let m;
  while ((m = re.exec(src)) !== null) out.add(m[1]);
  return out;
}

const GO_CASES = ENGINE_AVAILABLE ? extractGoCases(MAIN_GO_SRC) : new Set();

// The Meta surface: every `meta-*` action, plus the Meta-backed actions whose
// case name carries no prefix. Keeping the non-prefixed ones in scope is the
// point — `aware-audience` reads Meta custom audiences and was unreachable for
// exactly the same reason as the meta-* ones, and a prefix-only sweep would
// have declared the audit clean while missing it.
const NON_PREFIXED_META_ACTIONS = ['aware-audience', 'competitor-scan'];

function metaEngineActions() {
  const out = new Set();
  for (const c of GO_CASES) {
    if (c.startsWith('meta-') || NON_PREFIXED_META_ACTIONS.includes(c)) out.add(c);
  }
  return out;
}

// ── MCP-side extraction ──────────────────────────────────────────────
//
// Three routes into the engine exist on the Meta surface:
//   a) meta_ads          — 'meta-' + enum value (legacy multiplexer)
//   b) meta_audit        — META_AUDIT_ACTION_MAP (imported, not scraped)
//   c) intent tools      — runBinary(ctx, '<literal>', …) in mcp-meta-intent.js
// (c) is the one no prior test could see. Scrape it as a literal so a new
// intent tool is covered the moment it is written, with no table to update.

function extractRunBinaryLiterals(src) {
  const out = new Set();
  const re = /runBinary\(\s*ctx\s*,\s*'([a-z][a-zA-Z0-9_-]*)'/g;
  let m;
  while ((m = re.exec(src)) !== null) out.add(m[1]);
  return out;
}

// Pull one tool's `action: z.enum([...])` values out of mcp-tools.js. Same
// bracket-walk approach as mcp-action-go-parity.test.js, scoped to a named
// tool block so a neighbouring tool's enum can't bleed in.
function extractToolEnum(src, toolName) {
  const start = src.indexOf(`name: '${toolName}'`);
  assert.ok(start >= 0, `tool ${toolName} must exist in mcp-tools.js`);
  const nextName = src.indexOf('name: \'', start + 10);
  const block = src.slice(start, nextName > 0 ? nextName : src.length);
  const cleaned = block
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const anchor = cleaned.indexOf('action: z.enum([');
  assert.ok(anchor >= 0, `tool ${toolName} must declare an action enum`);
  const open = cleaned.indexOf('[', anchor);
  let depth = 0;
  let close = -1;
  for (let i = open; i < cleaned.length; i++) {
    if (cleaned[i] === '[') depth++;
    else if (cleaned[i] === ']') { depth--; if (depth === 0) { close = i; break; } }
  }
  assert.ok(close > 0, `could not find the end of ${toolName}'s action enum`);
  return (cleaned.slice(open, close + 1).match(/'([a-zA-Z][a-zA-Z0-9_-]*)'/g) || [])
    .map((s) => s.slice(1, -1));
}

const META_ADS_ENUM = extractToolEnum(MCP_TOOLS_SRC, 'meta_ads');
const META_AUDIT_ENUM = extractToolEnum(MCP_TOOLS_SRC, 'meta_audit');
const INTENT_ACTIONS = extractRunBinaryLiterals(MCP_INTENT_SRC);

// Everything the Meta MCP surface can reach, as engine action names.
function mcpReachableEngineActions() {
  const out = new Set();
  for (const a of META_ADS_ENUM) out.add('meta-' + a);
  for (const a of META_AUDIT_ENUM) out.add(metaAuditEngineAction(a));
  for (const a of INTENT_ACTIONS) out.add(a);
  return out;
}

// ── Deliberately unexposed engine actions ────────────────────────────
//
// An entry here is a DECISION, not a TODO. Each needs a reason that would
// survive a code review; "we haven't got to it" is not one — wire it instead.
const UNEXPOSED_ENGINE_ACTIONS = Object.freeze({
  'meta-delete': [
    'Permanently deletes any ad / ad set / campaign by id (Meta soft-deletes,',
    'recoverable ~90 days). It exists as the engine-internal cleanup path for a',
    'partially-failed push. The operational need an agent actually has —',
    '"stop this from spending" — is fully served by meta_pause_asset, which is',
    'reversible. A delete-anything-by-id verb on the agent surface is blast',
    'radius with no matching upside, so it stays engine-internal on purpose.',
  ].join(' '),
  'meta-login': [
    'OAuth entry point. Reached through platform_login / the connect tiles in',
    'main.js, not through a Meta domain tool. Listed in BRAND_OPTIONAL_ACTIONS.',
  ].join(' '),
  'meta-instagram-login': [
    'OAuth entry point for the opt-in Connect Instagram creators consent.',
    'Reached through platform_login with platform meta_instagram, which runs',
    'the fast-open flow (ACTIVE_PLATFORMS) and the oauth-exchange action with',
    'platform meta_instagram; the bare action is the binary-side equivalent',
    'and is deliberately not a Meta domain tool verb, the same as meta-login.',
    'It is brand-REQUIRED (the token is brand scoped), so it is not in',
    'BRAND_OPTIONAL_ACTIONS.',
  ].join(' '),
});

// ── 1. ENGINE → MCP ──────────────────────────────────────────────────

test('every Meta engine action is reachable from the MCP surface', { skip: SKIP_NO_ENGINE }, () => {
  const reachable = mcpReachableEngineActions();
  const orphans = [];
  for (const action of [...metaEngineActions()].sort()) {
    if (reachable.has(action)) continue;
    if (Object.prototype.hasOwnProperty.call(UNEXPOSED_ENGINE_ACTIONS, action)) continue;
    orphans.push(action);
  }
  assert.deepStrictEqual(orphans, [],
    'Engine actions with NO MCP route — shipped in autocmo-core/main.go, unreachable from the app:\n  ' +
    orphans.join('\n  ') + '\n' +
    'This is the meta-list-adsets bug class: the capability exists, nothing can call it, and nothing fails.\n' +
    'Fix by adding the action to meta_audit (read-only inspection — preferred) or as an intent tool in\n' +
    'mcp-meta-intent.js (writes — remember destructive/costImpact and, for spend, INTENT_TOOL_TO_ACTION\n' +
    'per CLAUDE.md Hard-Won Rule 19). If it is deliberately engine-internal, add it to\n' +
    'UNEXPOSED_ENGINE_ACTIONS above WITH a reason.');
});

test('UNEXPOSED_ENGINE_ACTIONS only lists actions that really exist', { skip: SKIP_NO_ENGINE }, () => {
  // A stale exemption is worse than none: it silently shrinks the audit.
  const stale = Object.keys(UNEXPOSED_ENGINE_ACTIONS).filter((a) => !GO_CASES.has(a));
  assert.deepStrictEqual(stale, [],
    `UNEXPOSED_ENGINE_ACTIONS names actions with no case in main.go: ${stale.join(', ')}. ` +
    'Remove the rows — they are masking nothing and imply coverage that does not exist.');
});

test('UNEXPOSED_ENGINE_ACTIONS entries are not also reachable', { skip: SKIP_NO_ENGINE }, () => {
  // If something on the "deliberately not exposed" list IS exposed, the comment
  // is a lie and the next reader will trust it.
  const reachable = mcpReachableEngineActions();
  const contradictions = Object.keys(UNEXPOSED_ENGINE_ACTIONS).filter((a) => reachable.has(a));
  assert.deepStrictEqual(contradictions, [],
    `These are documented as deliberately unexposed but the MCP surface routes to them: ${contradictions.join(', ')}. ` +
    'Either drop the exemption row or drop the route.');
});

test('every UNEXPOSED_ENGINE_ACTIONS entry carries a real reason', () => {
  for (const [action, reason] of Object.entries(UNEXPOSED_ENGINE_ACTIONS)) {
    assert.ok(typeof reason === 'string' && reason.length >= 60,
      `UNEXPOSED_ENGINE_ACTIONS['${action}'] needs a substantive reason (>=60 chars), got ${JSON.stringify(reason)}.`);
    assert.doesNotMatch(reason, /\b(TODO|later|for now|not yet|temporar)/i,
      `UNEXPOSED_ENGINE_ACTIONS['${action}'] reads as a deferral, not a decision: ${JSON.stringify(reason)}. ` +
      'If it should be exposed, expose it — an exemption is not a backlog.');
  }
});

// ── 2. MCP → ENGINE (covers the enum-less intent tools) ──────────────

test('every action the Meta MCP surface routes to exists in main.go', { skip: SKIP_NO_ENGINE }, () => {
  const offenders = [];
  for (const action of [...mcpReachableEngineActions()].sort()) {
    if (!GO_CASES.has(action)) offenders.push(action);
  }
  assert.deepStrictEqual(offenders, [],
    'MCP routes to engine actions that do not exist — every call returns "unknown action":\n  ' +
    offenders.join('\n  ') + '\n' +
    'This is the meta-adlib bug class (shipped 2026-05-10, broken until 2026-07-26).');
});

test('meta-adlib is gone from every Meta surface', () => {
  // Anchor the specific incident. The engine never had this action; both the
  // meta_ads enum and the meta_research_competitor_ads intent tool used to
  // name it. Re-introducing either spelling is a silent outage.
  assert.ok(!META_ADS_ENUM.includes('adlib'),
    'meta_ads action enum still contains "adlib" — main.go has no case "meta-adlib" and never has.');
  assert.ok(!INTENT_ACTIONS.has('meta-adlib'),
    'an intent tool still calls runBinary(ctx, "meta-adlib") — that action does not exist in the engine.');
  assert.match(MCP_INTENT_SRC, /runBinary\(ctx, 'competitor-scan'/,
    'meta_research_competitor_ads must route to the real "competitor-scan" action.');
});

test('competitor-scan callers declare the params the engine actually reads', { skip: SKIP_NO_ENGINE }, () => {
  // runCompetitorScan fatals without cmd.BlogBody, and defineTool's strict
  // unknown-key check refuses fields that are not declared — so a surface
  // offering this action without blogBody declared cannot ever succeed.
  // meta_research_competitor_ads translates friendly params to blogBody in its
  // handler; the dashboard tool declares blogBody directly.
  assert.match(MCP_INTENT_SRC, /blogBody: names\.join\(','\)/,
    'meta_research_competitor_ads must translate competitor names into the engine\'s blogBody wire field.');
  assert.match(MCP_TOOLS_SRC, /blogBody: z\.string\(\)\.optional\(\)\.describe\('For competitor-scan/,
    'the dashboard tool exposes action:"competitor-scan" and must declare blogBody, or every call is refused as an unknown field.');
});

// ── 3. meta_audit routing table integrity ────────────────────────────

test('every meta_audit enum value has a META_AUDIT_ACTION_MAP row', () => {
  const missing = META_AUDIT_ENUM.filter((a) => !Object.prototype.hasOwnProperty.call(META_AUDIT_ACTION_MAP, a));
  assert.deepStrictEqual(missing, [],
    `meta_audit enum values with no META_AUDIT_ACTION_MAP row: ${missing.join(', ')}. ` +
    'Unmapped values fall through to "meta-<value>", which is right by accident at best and wrong for ' +
    'any action whose engine case is spelled differently (list-catalog-sets, resolve-geo, aware-audience).');
});

test('META_AUDIT_ACTION_MAP has no rows for actions the enum dropped', () => {
  const orphans = Object.keys(META_AUDIT_ACTION_MAP).filter((a) => !META_AUDIT_ENUM.includes(a));
  assert.deepStrictEqual(orphans, [],
    `META_AUDIT_ACTION_MAP maps actions that are no longer in the meta_audit enum: ${orphans.join(', ')}.`);
});

test('mcp-action-go-parity.test.js meta_audit actionMap agrees with META_AUDIT_ACTION_MAP', () => {
  // Two tables describing one routing decision. They only stay honest if a
  // mismatch fails. Only the non-prefix rows need to appear in the parity
  // table (it derives the rest from `prefix`), so check that direction.
  const parityBlock = PARITY_TEST_SRC.slice(
    PARITY_TEST_SRC.indexOf("{ name: 'meta_audit'"),
    PARITY_TEST_SRC.indexOf("{ name: 'google_analytics'"),
  );
  assert.ok(parityBlock.length > 0, 'could not locate the meta_audit row in mcp-action-go-parity.test.js');
  for (const [action, engine] of Object.entries(META_AUDIT_ACTION_MAP)) {
    if (engine === 'meta-' + action) continue; // derivable from the prefix
    assert.ok(
      parityBlock.includes(`'${action}'`) && parityBlock.includes(`'${engine}'`),
      `mcp-action-go-parity.test.js's meta_audit actionMap is missing '${action}' → '${engine}'. ` +
      'Without the row the parity test computes "meta-' + action + '", which is not a real case, and fails ' +
      'with a confusing message pointing at main.go instead of at this table.',
    );
  }
});

// ── 4. Named anchors for the actions from this incident ──────────────

test('the account-inventory reads are reachable through meta_audit', () => {
  // Spelled out one by one so a regression names the exact capability lost,
  // rather than a set-difference the next reader has to interpret.
  const expected = {
    'list-adsets':       'meta-list-adsets',
    'list-ads':          'meta-list-ads',
    'inspect-adset':     'meta-inspect-adset',
    'list-videos':       'meta-list-videos',
    'list-catalog-sets': 'meta-catalog-sets',
    'resolve-geo':       'meta-geo-resolve',
    'aware-audience':    'aware-audience',
    'export-creatives':  'meta-export-creatives',
    'inspect-ads':       'meta-inspect-ads',
    'ad-rejections':     'meta-ad-rejections',
    'video-frames':      'meta-video-frames',
    // Read-only Instagram post check before an existing-post ad (2026-09-24).
    'resolve-instagram-post': 'meta-resolve-instagram-post',
    // Advertisable apps for an app install push (2026-12-06, meta_list_apps.go).
    'list-apps':         'meta-list-apps',
    // Approved creator partners + advertisable creator media (2026-12-08).
    'partnership-eligible': 'meta-partnership-eligible',
  };
  for (const [action, engine] of Object.entries(expected)) {
    assert.ok(META_AUDIT_ENUM.includes(action),
      `meta_audit lost the "${action}" action — the engine action ${engine} becomes unreachable again.`);
    assert.equal(metaAuditEngineAction(action), engine,
      `meta_audit "${action}" must route to engine action "${engine}".`);
  }
});

test('meta_audit exposes the params its new reads require', () => {
  // Same failure mode as the 2026-07-25 param incident: an action that is
  // reachable but whose required arg is undeclared is still unusable.
  // list-ads needs targetAdSetId, resolve-geo needs geoRegions, and
  // list-adsets needs status to accept "paused" (locating a staged draft).
  const auditBlock = MCP_TOOLS_SRC.slice(
    MCP_TOOLS_SRC.indexOf("name: 'meta_audit'"),
    MCP_TOOLS_SRC.indexOf("name: 'google_analytics'"),
  );
  assert.ok(auditBlock.length > 0, 'could not locate the meta_audit tool block');
  assert.match(auditBlock, /targetAdSetId: z\.string\(\)/,
    'meta_audit must declare targetAdSetId or list-ads has no way to name its ad set.');
  assert.match(auditBlock, /geoRegions: z\.array\(z\.string\(\)\)/,
    'meta_audit must declare geoRegions or resolve-geo has nothing to resolve.');
  assert.match(auditBlock, /status: z\.enum\(\['active', 'paused', 'all'\]\)/,
    'meta_audit status must accept "paused" — finding a STAGED ad set is the point of list-adsets.');
});

test('the write actions from this incident are reachable as intent tools', () => {
  for (const action of ['meta-rename-ads', 'meta-edit-link', 'meta-create-audience']) {
    assert.ok(INTENT_ACTIONS.has(action),
      `no intent tool routes to ${action} — it went back to being unreachable.`);
  }
});

// ── 5. End-to-end: the newly-wired tools actually reach the engine ────
//
// Everything above is static analysis. These drive the REAL registered
// handlers and read the --cmd JSON the engine would receive, which is the only
// way to prove the whole chain (schema declaration → strict unknown-key check
// → arg copy → binary invocation) holds. A tool can be perfectly declared and
// still unreachable if any link drops the field.

function makeZ() {
  const node = (extra = {}) => {
    const self = {
      ...extra,
      optional: () => node(extra),
      describe: () => node(extra),
      default: () => node(extra),
      regex: () => node(extra),
      int: () => node(extra),
      // safeParse is what defineTool's coerceArgsToSchema calls; passing the
      // value through unchanged keeps this stub out of the assertions' way.
      safeParse: (v) => ({ success: true, data: v }),
    };
    return self;
  };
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
    readConfig: () => ({ metaAccessToken: 'x' }),
    readBrandConfig: () => ({ metaAccessToken: 'x' }),
    buildStrictBrandConfig: () => ({ metaAccessToken: 'x' }),
    writeConfig: () => {},
    writeBrandTokens: () => {},
    getBinaryPath: () => __filename, // any real path; execFile is stubbed
    appRoot: path.join(APP_DIR, '..'),
    isBinaryTooOld: () => false,
    awaitStartupChecks: async () => {},
    activeChildProcesses: new Set(),
  };
}

const TOOLS = (() => {
  const entries = [];
  buildTools((name, description, schema, handler, options) => {
    entries.push({ name, description, schema, handler, options });
    return { name };
  }, makeZ(), makeCtx());
  return entries;
})();

function tool(name) {
  const t = TOOLS.find((e) => e.name === name);
  assert.ok(t, `tool ${name} must be registered`);
  return t;
}

function lastCmd() {
  const call = execFileCalls[execFileCalls.length - 1];
  assert.ok(call, 'execFile must have been invoked — the handler never reached the binary');
  const i = call.args.indexOf('--cmd');
  assert.ok(i >= 0, '--cmd must be passed to the binary');
  return JSON.parse(call.args[i + 1]);
}

test('meta_audit list-adsets reaches the engine with its status filter', async () => {
  execFileCalls.length = 0;
  await tool('meta_audit').handler({ action: 'list-adsets', brand: 'acme', status: 'paused' });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-list-adsets');
  assert.equal(cmd.status, 'paused',
    'status must survive to the engine — without it runMetaListAdSets returns ACTIVE only and a staged draft stays invisible.');
});

test('meta_audit list-ads sends targetAdSetId', async () => {
  execFileCalls.length = 0;
  await tool('meta_audit').handler({ action: 'list-ads', brand: 'acme', targetAdSetId: '120210000000000000' });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-list-ads');
  assert.equal(cmd.targetAdSetId, '120210000000000000');
});

test('meta_audit ad-rejections reaches the engine as meta-ad-rejections', async () => {
  // 2026-09-30: RIPIT disapprovals came back with ad_review_feedback empty and
  // the reason only on failed_delivery_checks. The engine read that surfaces it
  // is meta-ad-rejections; assert the literal --cmd the binary receives.
  execFileCalls.length = 0;
  await tool('meta_audit').handler({ action: 'ad-rejections', brand: 'acme' });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-ad-rejections');
  assert.equal(cmd.brand, 'acme');
});

test('meta_audit declares the rejection-reason fields ad-rejections returns', () => {
  const auditBlock = MCP_TOOLS_SRC.slice(
    MCP_TOOLS_SRC.indexOf("name: 'meta_audit'"),
    MCP_TOOLS_SRC.indexOf("name: 'google_analytics'"),
  );
  assert.ok(auditBlock.length > 0, 'could not locate the meta_audit tool block');
  for (const field of ['failedDeliveryChecks', 'reviewFeedback', 'noReasonReturned', 'reasons[]']) {
    assert.ok(auditBlock.includes(field),
      `meta_audit never mentions "${field}"; meta-ad-rejections emits it and the agent will not know to read it.`);
  }
});

// ── 5b. RETURN-path reachability (2026-08-07) ────────────────────────
//
// Rule 23 has a return path, and it fails the same silent way. meta-list-ads
// now emits links[] / linkCount (every destination an ad points at, including
// the placement-customized creatives whose URL lives in asset_feed_spec) and
// urlTags (the ad's UTM string). A field the engine emits but this surface
// never names is unreachable in practice: nothing errors, the agent simply
// never asks for it and keeps answering destination questions from
// inspect-adset's ONE-creative sample.
//
// Incident: a 404 sweep of NORTHWIND's live account read 16 of 62 active ads and
// reported a clean bill of health, because the other 46 came back with an empty
// link and an empty link reads as "nothing to check". The same pass found 10 of
// 11 active ad sets with url_tags absent, which breaks Triple Whale attribution
// and had no per-ad surface at all.
//
// Go half: autocmo-core/meta_ad_destination_test.go
// (TestListAdsResponseFieldsAreDeclaredOnTheMCPSurface) asserts the mirror
// image. Rename a field and both files change in the same PR.

const LIST_ADS_RESPONSE_FIELDS = ['links', 'linkCount', 'urlTags'];

test('meta_audit declares the destination + UTM fields list-ads returns', () => {
  const auditBlock = MCP_TOOLS_SRC.slice(
    MCP_TOOLS_SRC.indexOf("name: 'meta_audit'"),
    MCP_TOOLS_SRC.indexOf("name: 'google_analytics'"),
  );
  assert.ok(auditBlock.length > 0, 'could not locate the meta_audit tool block');
  for (const field of LIST_ADS_RESPONSE_FIELDS) {
    assert.ok(auditBlock.includes(field),
      `meta_audit never mentions "${field}" — meta-list-ads emits it and the agent will never know to read it. This is the return-path half of the meta-list-adsets bug class.`);
  }
  assert.match(auditBlock, /inspect-adset only ever samples ONE creative/,
    'the description must steer destination/UTM audits to list-ads — routing them to inspect-adset is what produced 26% coverage that looked like 100%.');
});

test('the engine actually emits the fields meta_audit promises', { skip: SKIP_NO_ENGINE }, () => {
  const metaGoPath = path.join(APP_DIR, '..', '..', 'autocmo-core', 'meta.go');
  if (!fs.existsSync(metaGoPath)) return;
  const src = fs.readFileSync(metaGoPath, 'utf8');
  for (const tag of ['json:"links,omitempty"', 'json:"linkCount"', 'json:"urlTags"']) {
    assert.ok(src.includes(tag),
      `autocmo-core metaAdRow no longer carries ${tag} — meta_audit advertises a field the binary does not send.`);
  }
  // linkCount 0 and urlTags "" are the FINDINGS. omitempty on either one drops
  // the key exactly when it matters, and a missing key reads as "not checked".
  for (const tag of ['json:"linkCount,omitempty"', 'json:"urlTags,omitempty"']) {
    assert.ok(!src.includes(tag),
      `${tag} would hide the zero value — a linkCount of 0 ("no readable destination") and an empty urlTags ("clicks land untagged") are the two findings this surface exists to report.`);
  }
});

test('meta_audit resolve-geo sends the geoRegions array', async () => {
  execFileCalls.length = 0;
  await tool('meta_audit').handler({ action: 'resolve-geo', brand: 'acme', geoRegions: ['Florida', 'New Jersey'] });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-geo-resolve');
  assert.deepStrictEqual(cmd.geoRegions, ['Florida', 'New Jersey']);
});

test('meta_audit aware-audience does NOT get a meta- prefix', async () => {
  // The prefix-everything fallthrough this map replaced would have produced
  // 'meta-aware-audience', which is not a case in main.go.
  execFileCalls.length = 0;
  await tool('meta_audit').handler({ action: 'aware-audience', brand: 'acme' });
  assert.equal(lastCmd().action, 'aware-audience');
});

test('meta_audit list-catalog-sets maps to the engine spelling', async () => {
  execFileCalls.length = 0;
  await tool('meta_audit').handler({ action: 'list-catalog-sets', brand: 'acme', catalogId: '1234567890' });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-catalog-sets', 'the engine case is meta-catalog-sets, not meta-list-catalog-sets');
  assert.equal(cmd.catalogId, '1234567890');
});

test('meta_rename_ads sends the renameAds pairs verbatim', async () => {
  execFileCalls.length = 0;
  await tool('meta_rename_ads').handler({
    brand: 'acme',
    renameAds: [{ adId: '111', name: 'Vinny_Video04' }, { adId: '222', name: 'Static_03' }],
  });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-rename-ads');
  assert.deepStrictEqual(cmd.renameAds, [
    { adId: '111', name: 'Vinny_Video04' },
    { adId: '222', name: 'Static_03' },
  ]);
});

test('meta_rename_ads refuses a batch over Meta\'s 50 cap instead of truncating', async () => {
  execFileCalls.length = 0;
  const many = Array.from({ length: 51 }, (_, i) => ({ adId: String(i), name: `ad${i}` }));
  const res = await tool('meta_rename_ads').handler({ brand: 'acme', renameAds: many });
  assert.match(JSON.stringify(res).replace(/\\+"/g, '"'), /at most 50 renames/);
  assert.equal(execFileCalls.length, 0, 'an over-cap batch must not reach the binary');
});

test('meta_edit_ad_link sends adId + adLink and refuses a relative URL', async () => {
  execFileCalls.length = 0;
  await tool('meta_edit_ad_link').handler({ brand: 'acme', adId: '333', adLink: 'https://example.com/new-lp' });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-edit-link');
  assert.equal(cmd.adId, '333');
  assert.equal(cmd.adLink, 'https://example.com/new-lp');

  execFileCalls.length = 0;
  const res = await tool('meta_edit_ad_link').handler({ brand: 'acme', adId: '333', adLink: '/new-lp' });
  assert.match(JSON.stringify(res).replace(/\\+"/g, '"'), /absolute http\(s\) URL/);
  assert.equal(execFileCalls.length, 0, 'a relative URL must not reach the binary');
});

test('meta_create_custom_audience defaults retention to 30 and enforces 720 for Purchase, 180 otherwise', async () => {
  execFileCalls.length = 0;
  await tool('meta_create_custom_audience').handler({ brand: 'acme', audienceName: 'Purchasers 30d' });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-create-audience');
  assert.equal(cmd.audienceName, 'Purchasers 30d');
  assert.equal(cmd.audienceRetentionDays, 30,
    'an omitted window must default to 30 — the engine treats 0 as out-of-range and fatals.');

  // Purchase (explicit, lowercase, or defaulted) allows up to 720 days.
  for (const audienceEvent of ['Purchase', ' purchase ', undefined]) {
    execFileCalls.length = 0;
    await tool('meta_create_custom_audience').handler({
      brand: 'acme', audienceName: 'Purchasers 720', audienceEvent, audienceRetentionDays: 720,
    });
    assert.equal(execFileCalls.length, 1, `Purchase 720 must reach the binary (event ${JSON.stringify(audienceEvent)})`);
    assert.equal(lastCmd().audienceRetentionDays, 720);
  }

  execFileCalls.length = 0;
  let res = await tool('meta_create_custom_audience').handler({
    brand: 'acme', audienceName: 'Purchasers 721', audienceEvent: 'Purchase', audienceRetentionDays: 721,
  });
  assert.match(JSON.stringify(res).replace(/\\+"/g, '"'), /must be 1-720 for Purchase/);
  assert.equal(execFileCalls.length, 0, 'Purchase 721 must not reach the binary');

  // Every other event keeps the 180-day cap.
  execFileCalls.length = 0;
  await tool('meta_create_custom_audience').handler({
    brand: 'acme', audienceName: 'Cart 180', audienceEvent: 'AddToCart', audienceRetentionDays: 180,
  });
  assert.equal(execFileCalls.length, 1, 'AddToCart 180 must reach the binary');
  assert.equal(lastCmd().audienceRetentionDays, 180);

  execFileCalls.length = 0;
  res = await tool('meta_create_custom_audience').handler({
    brand: 'acme', audienceName: 'Cart 181', audienceEvent: 'AddToCart', audienceRetentionDays: 181,
  });
  const msg = JSON.stringify(res).replace(/\\+"/g, '"');
  assert.match(msg, /must be 1-180 for AddToCart/);
  assert.match(msg, /only for the Purchase event/);
  assert.equal(execFileCalls.length, 0, 'an over-cap non-Purchase window must not reach the binary');
});

// Rule 23, half (a): a param can be declared in the schema and still never
// reach the wire. audienceSource is the whole point of this tool — an
// engagement audience with no source is scoped to nothing — so assert it lands
// in the --cmd JSON rather than trusting the declaration.
// Rule 23 half (a): inputPath is the whole job here. A customer-list upload with
// no file path silently uploads nothing, so assert it lands in the --cmd JSON.
test('meta_upload_customer_list routes inputPath + name through to --cmd', async () => {
  execFileCalls.length = 0;
  await tool('meta_upload_customer_list').handler({
    brand: 'acme', inputPath: 'C:/tmp/customers.csv', audienceName: 'Customers over $100',
  });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-upload-customer-list');
  assert.equal(cmd.inputPath, 'C:/tmp/customers.csv',
    'inputPath must reach the binary — without it nothing is uploaded');
  assert.equal(cmd.audienceName, 'Customers over $100');
});

test('meta_upload_customer_list refuses an empty inputPath before hitting the binary', async () => {
  execFileCalls.length = 0;
  const res = await tool('meta_upload_customer_list').handler({ brand: 'acme', audienceName: 'x' });
  assert.match(JSON.stringify(res).replace(/\+"/g, '"'), /inputPath required/);
  assert.equal(execFileCalls.length, 0, 'a missing path must not reach the binary');
});

// Rule 23 both halves for Advertising Settings -> existing customers.
// The list IS the payload: an empty array is a meaningful CLEAR, and an absent
// key means report-only in the engine, so the two must stay distinguishable all
// the way into the --cmd JSON.
test('meta_set_existing_customers routes the audience list through to --cmd', async () => {
  execFileCalls.length = 0;
  await tool('meta_set_existing_customers').handler({
    brand: 'acme', existingCustomerAudienceIds: ['120248777097950637', '120248501483500637'],
  });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-existing-customers');
  assert.deepEqual(cmd.existingCustomerAudienceIds,
    ['120248777097950637', '120248501483500637'],
    'the audience ids must reach the binary in order and unmodified');
});

test('meta_set_existing_customers transmits an empty list as a real clear', async () => {
  execFileCalls.length = 0;
  await tool('meta_set_existing_customers').handler({ brand: 'acme', existingCustomerAudienceIds: [] });
  const cmd = lastCmd();
  assert.ok(Array.isArray(cmd.existingCustomerAudienceIds),
    'an empty array must survive the runBinary key copy — dropping it turns a CLEAR into a report-only read that would report success for a write that never happened');
  assert.equal(cmd.existingCustomerAudienceIds.length, 0);
});

test('meta_set_existing_customers refuses a non-array before hitting the binary', async () => {
  execFileCalls.length = 0;
  const res = await tool('meta_set_existing_customers').handler({ brand: 'acme' });
  assert.match(JSON.stringify(res), /existingCustomerAudienceIds must be an array/);
  assert.equal(execFileCalls.length, 0, 'a malformed write must not reach the binary');
});

test('meta_audit exposes the existing-customers READ and maps it to the engine action', async () => {
  execFileCalls.length = 0;
  await tool('meta_audit').handler({ brand: 'acme', action: 'existing-customers' });
  assert.equal(lastCmd().action, 'meta-existing-customers',
    'the read must route to the same engine action, without the meta- prefix fallthrough');
});

// Rule 23 for the partnership identity override. The whole point of the
// feature is that the ad publishes from someone else, so if these params are
// stripped between the tool and the binary the push silently runs under the
// BRAND identity and nobody finds out until they read the live creative.
// Rule 23 for meta-attribution-compare. The engine action shipped with no MCP
// route and sat unreachable until 2026-08-11; the suite caught it, which is
// exactly what the both-directions check is for.
test('meta_audit exposes attribution-compare and maps it to the engine action', async () => {
  execFileCalls.length = 0;
  await tool('meta_audit').handler({ brand: 'acme', action: 'attribution-compare' });
  assert.equal(lastCmd().action, 'meta-attribution-compare',
    'must map explicitly, not lean on the meta- prefix fallthrough');
});

// batchCount is the ONLY param runMetaAttributionCompare reads. Declaring the
// action without it would make the day-window form silently return lifetime.
test('meta_audit routes batchCount through to --cmd for attribution-compare', async () => {
  execFileCalls.length = 0;
  await tool('meta_audit').handler({ brand: 'acme', action: 'attribution-compare', batchCount: 30 });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-attribution-compare');
  assert.equal(cmd.batchCount, 30,
    'batchCount must reach the binary — without it every call silently reports lifetime');
});

// Rule 23 for the publishing identity override (2026-09-28, Benebone Walmart /
// Welovedogs). Stripped between tool and binary, the push silently publishes
// from the configured brand page, and the page gate refuses nothing because
// no override ever arrived.
test('meta_launch_test_batch carries publishPageId through to --cmd with no IG key', async () => {
  execFileCalls.length = 0;
  await tool('meta_launch_test_batch').handler({
    brand: 'acme', campaignName: 'C', sharedAdSet: true, targetAdSetId: '120253990199360580',
    publishPageId: '1307019419167369',
    ads: [{ imagePath: 'C:/tmp/a.png', portraitImagePath: 'C:/tmp/a45.png', name: 'a', headline: 'h', body: 'b', link: 'https://x.com' }],
  });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-bulk-push');
  assert.equal(cmd.publishPageId, '1307019419167369',
    'publishPageId must reach the binary, or the ads publish from the brand page');
  assert.ok(!('publishInstagramId' in cmd), 'no publishInstagramId requested means no key at all');
  assert.ok(!('partnerPageId' in cmd), 'the publish override must never be translated into a partnership field');
  assert.equal(cmd.ads[0].portraitImagePath, 'C:/tmp/a45.png', 'the 4x5 feed asset must reach the binary');
});

test('meta_ads bulk-push carries publishPageId + publishInstagramId through to --cmd', async () => {
  execFileCalls.length = 0;
  await tool('meta_ads').handler({
    brand: 'acme', action: 'bulk-push', campaignName: 'C', adSetName: 'S',
    publishPageId: '1307019419167369', publishInstagramId: '17841400000000000',
    ads: [{ imagePath: 'C:/tmp/a.png', verticalImagePath: 'C:/tmp/a916.png', name: 'a', headline: 'h', body: 'b', link: 'https://x.com' }],
  });
  const cmd = lastCmd();
  assert.equal(cmd.publishPageId, '1307019419167369');
  assert.equal(cmd.publishInstagramId, '17841400000000000');
  assert.equal(cmd.ads[0].verticalImagePath, 'C:/tmp/a916.png');
});

test('meta_audit inspect-ads routes targetAdSetId to meta-inspect-ads', async () => {
  execFileCalls.length = 0;
  await tool('meta_audit').handler({ brand: 'acme', action: 'inspect-ads', targetAdSetId: '120253990199360580' });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-inspect-ads');
  assert.equal(cmd.targetAdSetId, '120253990199360580');
});

test('meta_audit inspect-campaign routes campaignId to meta-inspect-campaign', async () => {
  execFileCalls.length = 0;
  await tool('meta_audit').handler({ brand: 'acme', action: 'inspect-campaign', campaignId: '120253990199090580' });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-inspect-campaign');
  assert.equal(cmd.campaignId, '120253990199090580');
});

test('meta_audit list-apps routes to meta-list-apps with only the brand', async () => {
  execFileCalls.length = 0;
  await tool('meta_audit').handler({ brand: 'ripit', action: 'list-apps' });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-list-apps', 'list-apps must reach the engine as meta-list-apps');
  assert.equal(cmd.brand, 'ripit');
});

test('meta_audit list-apps is a read and a bulk-push app install still cards', () => {
  // list-apps adds no card; an app install push gets no bypass. It is an
  // ordinary bulk-push, so both bulk surfaces must still land in SPEND_ACTIONS.
  const policy = require('./mcp-approval-policy');
  const read = policy.resolveMerlinAction('mcp__merlin__meta_audit', { action: 'list-apps', brand: 'ripit' }).effectiveAction;
  assert.ok(!policy.SPEND_ACTIONS.has(read) && !policy.CARDED_DESTRUCTIVE_ACTIONS.has(read),
    `meta_audit list-apps resolved to "${read}", which cards; it is a GET-only read`);
  const app = { appId: '1234567890123', appStoreUrl: 'https://apps.apple.com/app/id6811113499', sharedAdSet: true, adSetName: 'S', ads: [{ instagramMediaId: '1', name: 'n' }] };
  const legacy = policy.resolveMerlinAction('mcp__merlin__meta_ads', { action: 'bulk-push', ...app }).effectiveAction;
  const intent = policy.resolveMerlinAction('mcp__merlin__meta_launch_test_batch', app).effectiveAction;
  for (const a of [legacy, intent]) {
    assert.ok(policy.SPEND_ACTIONS.has(a), `an app install push resolved to "${a}", which is not carded as spend`);
    assert.notEqual(a, 'push', 'an app install push must never be in-cap auto-approvable');
  }
});

test('meta_ads bulk-push carries the partner identity through to --cmd', async () => {
  execFileCalls.length = 0;
  await tool('meta_ads').handler({
    brand: 'acme', action: 'bulk-push', campaignName: 'C', adSetName: 'S',
    partnerPageId: '117203078065824', partnerInstagramUserId: '17841401740810477',
    ads: [{ imagePath: 'C:/tmp/a.png', name: 'a', headline: 'h', body: 'b', link: 'https://x.com' }],
  });
  const cmd = lastCmd();
  assert.equal(cmd.partnerPageId, '117203078065824',
    'partnerPageId must reach the binary — without it the ad publishes from the brand identity');
  assert.equal(cmd.partnerInstagramUserId, '17841401740810477');
});

test('meta_ads bulk-push omits partner identity when not requested', async () => {
  execFileCalls.length = 0;
  await tool('meta_ads').handler({
    brand: 'acme', action: 'bulk-push', campaignName: 'C', adSetName: 'S',
    ads: [{ imagePath: 'C:/tmp/a.png', name: 'a', headline: 'h', body: 'b', link: 'https://x.com' }],
  });
  const cmd = lastCmd();
  assert.ok(!('partnerPageId' in cmd), 'no partner identity must mean no key at all, not an empty string');
});

test('meta_create_engagement_audience routes source + event through to --cmd', async () => {
  execFileCalls.length = 0;
  await tool('meta_create_engagement_audience').handler({
    brand: 'acme', audienceName: 'IG Engagers 365d', audienceSource: 'ig',
  });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-create-engagement-audience');
  assert.equal(cmd.audienceName, 'IG Engagers 365d');
  assert.equal(cmd.audienceSource, 'ig',
    'audienceSource must reach the binary — without it the audience has no event source');
  assert.equal(cmd.audienceRetentionDays, 365,
    'an omitted window must default to the full year, the reason to prefer this over the pixel tool');
});

test('meta_create_engagement_audience enforces the 365-day engagement cap', async () => {
  execFileCalls.length = 0;
  const res = await tool('meta_create_engagement_audience').handler({
    brand: 'acme', audienceName: 'too long', audienceSource: 'page', audienceRetentionDays: 400,
  });
  assert.match(JSON.stringify(res).replace(/\\+"/g, '"'), /must be 1-365/);
  assert.equal(execFileCalls.length, 0, 'an over-cap retention window must not reach the binary');
});

test('meta_research_competitor_ads translates competitors[] into blogBody', async () => {
  execFileCalls.length = 0;
  await tool('meta_research_competitor_ads').handler({
    brand: 'acme', competitors: ['Madhappy', 'Pangaia'], limit: 5,
  });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'competitor-scan', 'must route to the real action, not the never-existing meta-adlib');
  assert.equal(cmd.blogBody, 'Madhappy,Pangaia',
    'runCompetitorScan reads the competitor list from cmd.BlogBody — an untranslated `competitors` field is dropped and the engine fatals.');
  assert.equal(cmd.imageCount, 5, 'ads-per-competitor rides on cmd.ImageCount');
  assert.ok(!('competitors' in cmd), 'the friendly param must not be forwarded — the engine has no such field');
});

test('meta_ads refuses the removed adlib action with a pointer to the replacement', async () => {
  execFileCalls.length = 0;
  const res = await tool('meta_ads').handler({ action: 'adlib', brand: 'acme' });
  const text = JSON.stringify(res).replace(/\\+"/g, '"');
  assert.match(text, /does not exist and never has/);
  assert.match(text, /meta_research_competitor_ads/, 'the refusal must name the working replacement');
  assert.equal(execFileCalls.length, 0, 'the dead action must not reach the binary');
});

// ── 5c. Ad-set DELIVERY writes (2026-09-03) ──────────────────────────
//
// Third instance of the Rule 23 class. main.go shipped `meta-clone-adset`,
// `meta-set-frequency-cap` and `meta-set-optimization-goal` with no MCP route
// at all, so the app could not change what an ad set optimizes for — the exact
// RIPIT case, where a retargeting ad set sat on LINK_CLICKS buying cheap clicks
// while the brand believed it was buying purchases. Nothing failed; the
// capability simply did not exist as far as the product was concerned.
//
// All three are approval-gated WRITEs in the engine (requireApproval), so all
// three are intent tools rather than meta_audit reads, and the two that touch
// money route through INTENT_TOOL_TO_ACTION per Hard-Won Rule 19.

test('the ad-set delivery writes are reachable as intent tools', () => {
  for (const action of ['meta-set-optimization-goal', 'meta-clone-adset', 'meta-set-frequency-cap']) {
    assert.ok(INTENT_ACTIONS.has(action),
      `no intent tool routes to ${action} — the ad-set delivery writes went back to being unreachable.`);
  }
});

test('meta_set_optimization_goal sends targetAdSetId, optimizationGoal and approved', async () => {
  execFileCalls.length = 0;
  await tool('meta_set_optimization_goal').handler({
    brand: 'acme',
    targetAdSetId: '120210000000000000',
    optimizationGoal: 'OFFSITE_CONVERSIONS',
    approved: true,
  });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-set-optimization-goal');
  assert.equal(cmd.targetAdSetId, '120210000000000000',
    'runMetaSetOptimizationGoal reads cmd.TargetAdSetID and fatals without it.');
  assert.equal(cmd.optimizationGoal, 'OFFSITE_CONVERSIONS',
    'the goal is the entire point of the action — dropping it leaves the ad set on whatever it had.');
  assert.equal(cmd.approved, true,
    'the engine requireApproval() gate refuses the edit unless approved reaches it as true.');
});

test('meta_set_optimization_goal does NOT invent the approval flag', async () => {
  execFileCalls.length = 0;
  await tool('meta_set_optimization_goal').handler({
    brand: 'acme', targetAdSetId: '120210000000000000', optimizationGoal: 'VALUE',
  });
  const cmd = lastCmd();
  assert.ok(!('approved' in cmd) || cmd.approved !== true,
    'the handler must never auto-set approved — that bypasses the rail requireApproval() exists to enforce.');
});

test('meta_set_optimization_goal refuses a blank ad set id before hitting the binary', async () => {
  execFileCalls.length = 0;
  const res = await tool('meta_set_optimization_goal').handler({
    brand: 'acme', targetAdSetId: '   ', optimizationGoal: 'REACH', approved: true,
  });
  assert.match(JSON.stringify(res), /targetAdSetId is required/);
  assert.equal(execFileCalls.length, 0, 'a blank ad set id must not reach the binary');
});

// meta_set_attribution (2026-10-20): single-field sibling of the goal edit.
test('meta_set_attribution routes targetAdSetId, attributionSpec and approved', async () => {
  assert.ok(INTENT_ACTIONS.has('meta-set-attribution'),
    'no intent tool routes to meta-set-attribution; the engine action would be unreachable.');
  execFileCalls.length = 0;
  await tool('meta_set_attribution').handler({
    brand: 'acme',
    targetAdSetId: '120210000000000000',
    attributionSpec: [{ event_type: 'CLICK_THROUGH', window_days: 7 }, { event_type: 'VIEW_THROUGH', window_days: 1 }],
    approved: true,
  });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-set-attribution');
  assert.equal(cmd.targetAdSetId, '120210000000000000',
    'runMetaSetAttribution reads cmd.TargetAdSetID and fatals without it.');
  assert.deepEqual(cmd.attributionSpec, [{ event_type: 'CLICK_THROUGH', window_days: 7 }, { event_type: 'VIEW_THROUGH', window_days: 1 }],
    'the engine reads cmd.AttributionSpec (json "attributionSpec"); a dropped spec silently applies the default.');
  assert.equal(cmd.approved, true);
});

test('meta_set_attribution omitting the spec sends none (engine applies the standard) and never invents approval', async () => {
  execFileCalls.length = 0;
  await tool('meta_set_attribution').handler({ brand: 'acme', targetAdSetId: '120210000000000000' });
  const cmd = lastCmd();
  assert.ok(!('attributionSpec' in cmd), 'an omitted spec must stay absent so the engine uses the configured default.');
  assert.ok(!('approved' in cmd) || cmd.approved !== true,
    'the handler must never auto-set approved.');
});

test('meta_set_attribution refuses a blank ad set id before hitting the binary', async () => {
  execFileCalls.length = 0;
  const res = await tool('meta_set_attribution').handler({ brand: 'acme', targetAdSetId: ' ', approved: true });
  assert.match(JSON.stringify(res), /targetAdSetId is required/);
  assert.equal(execFileCalls.length, 0);
});

test('meta_set_attribution refuses an empty attributionSpec before hitting the binary', async () => {
  execFileCalls.length = 0;
  const res = await tool('meta_set_attribution').handler({ brand: 'acme', targetAdSetId: '1', attributionSpec: [], approved: true });
  assert.match(JSON.stringify(res), /attributionSpec is empty/);
  assert.equal(execFileCalls.length, 0);
});

test('meta_clone_adset carries every optional override into --cmd', async () => {
  execFileCalls.length = 0;
  await tool('meta_clone_adset').handler({
    brand: 'acme',
    targetAdSetId: '120210000000000000',
    adSetName: 'Retarget 15d v2 REACH',
    optimizationGoal: 'REACH',
    dailyBudget: 75,
    frequencyCapEvents: 2,
    frequencyCapDays: 14,
    approved: true,
  });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-clone-adset');
  assert.equal(cmd.targetAdSetId, '120210000000000000');
  assert.equal(cmd.adSetName, 'Retarget 15d v2 REACH',
    'runMetaCloneAdSet reads cmd.AdSetName; dropping it silently names the clone "<src> v2".');
  assert.equal(cmd.optimizationGoal, 'REACH',
    'cloning TO a new goal is the documented escape hatch when Meta refuses the in-place edit.');
  assert.equal(cmd.dailyBudget, 75, 'dailyBudget is read in DOLLARS and validated by validateDailyBudget.');
  assert.equal(cmd.frequencyCapEvents, 2);
  assert.equal(cmd.frequencyCapDays, 14);
  assert.equal(cmd.approved, true);
});

test('meta_clone_adset omitting dailyBudget inherits rather than being refused', async () => {
  execFileCalls.length = 0;
  const res = await tool('meta_clone_adset').handler({
    brand: 'acme', targetAdSetId: '120210000000000000', approved: true,
  });
  assert.equal(execFileCalls.length, 1,
    'an omitted dailyBudget means "inherit the source budget" — the cents guard must not refuse it.');
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-clone-adset');
  assert.ok(!('dailyBudget' in cmd),
    'an absent budget must stay absent; sending 0 would not mean the same thing to the engine.');
  assert.doesNotMatch(JSON.stringify(res), /budget/i);
});

// ── meta_create_campaign + meta_setup_account pins (2026-11-27) ─────

test('meta_create_campaign sends name, mode, budget and objective to meta-create-campaign', async () => {
  execFileCalls.length = 0;
  await tool('meta_create_campaign').handler({
    brand: 'acme', campaignName: 'Broad_Scaling_CBO', budgetMode: 'CBO',
    dailyBudget: 5, objective: 'OUTCOME_SALES',
  });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-create-campaign');
  assert.equal(cmd.campaignName, 'Broad_Scaling_CBO', 'the engine refuses an empty name; dropping it would fail every call.');
  assert.equal(cmd.budgetMode, 'CBO');
  assert.equal(cmd.dailyBudget, 5, 'dailyBudget is read in DOLLARS and validated by validateDailyBudget.');
  assert.equal(cmd.objective, 'OUTCOME_SALES');
  // Like bulk-push, the engine action carries no approved flag: the app cards
  // it through INTENT_TOOL_TO_ACTION 'duplicate' before the handler runs.
  assert.ok(!('approved' in cmd));
});

test('meta_create_campaign ABO sends no budget', async () => {
  execFileCalls.length = 0;
  await tool('meta_create_campaign').handler({ brand: 'acme', campaignName: 'Broad_Testing_ABO' });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-create-campaign');
  assert.equal(cmd.campaignName, 'Broad_Testing_ABO');
  assert.ok(!('dailyBudget' in cmd), 'an ABO campaign carries no budget; the engine refuses one.');
});

test('meta_create_campaign refuses bad input before spawning the engine', async () => {
  for (const args of [
    { campaignName: '   ' },
    { campaignName: 'X_CBO', budgetMode: 'CBO' },
    { campaignName: 'X_ABO', dailyBudget: 25 },
    // The maxDailyAdBudget cap itself is enforced in the engine by
    // validateDailyBudget (Go: TestMetaCreateCampaignInputRejections).
  ]) {
    execFileCalls.length = 0;
    const res = await tool('meta_create_campaign').handler({ brand: 'acme', ...args });
    assert.match(JSON.stringify(res), /campaignName is required|requires dailyBudget|only allowed with budgetMode CBO/);
    assert.equal(execFileCalls.length, 0, `${JSON.stringify(args)} must be refused locally`);
  }
});

test('meta_setup_account forwards adAccountId and pageId pins to meta-discover', async () => {
  execFileCalls.length = 0;
  await tool('meta_setup_account').handler({ brand: 'acme', adAccountId: 'act_333', pageId: 'pg_2' });
  const cmds = execFileCalls
    .map((c) => { const i = c.args.indexOf('--cmd'); return i >= 0 ? JSON.parse(c.args[i + 1]) : null; })
    .filter((c) => c && c.action === 'meta-discover');
  assert.equal(cmds.length, 1, 'meta_setup_account must run meta-discover exactly once');
  const cmd = cmds[0];
  assert.equal(cmd.adAccountId, 'act_333',
    'without the pin discovery falls back to brand matching / first active account (lalaandleo incident).');
  assert.equal(cmd.pageId, 'pg_2');
});

test('meta_set_frequency_cap sends the cap window to the engine', async () => {
  execFileCalls.length = 0;
  await tool('meta_set_frequency_cap').handler({
    brand: 'acme', targetAdSetId: '120210000000000000',
    frequencyCapEvents: 2, frequencyCapDays: 30, approved: true,
  });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-set-frequency-cap');
  assert.equal(cmd.targetAdSetId, '120210000000000000');
  assert.equal(cmd.frequencyCapEvents, 2,
    'without this the engine silently defaults to 3 impressions and the requested cap is lost.');
  assert.equal(cmd.frequencyCapDays, 30,
    'without this the engine silently defaults to a 7-day window.');
  assert.equal(cmd.approved, true);
});

test('meta_set_frequency_cap refuses a window past Meta\'s 90-day cap locally', async () => {
  execFileCalls.length = 0;
  const res = await tool('meta_set_frequency_cap').handler({
    brand: 'acme', targetAdSetId: '120210000000000000', frequencyCapDays: 120, approved: true,
  });
  assert.match(JSON.stringify(res), /between 1 and 90/);
  assert.equal(execFileCalls.length, 0,
    'the engine fatals on >90; refusing here returns a usable message instead of a dead process.');
});

// Hard-Won Rule 19: a costImpact:'spend' intent tool that is missing from
// INTENT_TOOL_TO_ACTION falls through main.js's catch-all and fires without a
// card. mcp-approval-policy.test.js walks the whole registry; this pins the
// two from THIS incident by name, and pins WHICH action they route to, because
// 'push' would make them eligible for in-cap auto-approve and neither carries
// a trustworthy rate signal (clone inherits its budget server-side when
// dailyBudget is omitted; the goal change has no budget field at all).
test('the spend-shaped ad-set writes route to an always-cards action', () => {
  const policySrc = fs.readFileSync(path.join(APP_DIR, 'mcp-approval-policy.js'), 'utf8');
  for (const name of ['meta_set_optimization_goal', 'meta_clone_adset', 'meta_set_attribution', 'meta_create_campaign']) {
    assert.match(policySrc, new RegExp(`'mcp__merlin__${name}':\\s*'duplicate'`),
      `${name} is costImpact:'spend' and must route to 'duplicate' — 'push' would auto-approve it in-cap.`);
  }
  assert.match(policySrc, /'mcp__merlin__meta_set_frequency_cap':\s*'setup'/,
    'the frequency cap moves no money but still edits live delivery, so it cards as ad-account state.');
});

// ── 5d. url_tags rebuild (2026-10-05) ────────────────────────────────
//
// meta-set-url-tags is the only path that can CHANGE an ad's url_tags: every
// clone path copies the source tags verbatim by design. It is an approval-
// gated WRITE that swaps live ads' creatives, so it is an intent tool and it
// routes through INTENT_TOOL_TO_ACTION per Hard-Won Rule 19.

test('meta_set_url_tags is reachable and sends adIds, urlTags, confirm and approved', async () => {
  assert.ok(INTENT_ACTIONS.has('meta-set-url-tags'), 'no intent tool routes to meta-set-url-tags');
  execFileCalls.length = 0;
  await tool('meta_set_url_tags').handler({
    brand: 'acme',
    adIds: ['120210000000000001', '120210000000000002'],
    urlTags: 'utm_source=facebook&utm_medium=paidsocial&utm_content={{ad.id}}',
    force: true,
    confirm: true,
    approved: true,
  });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-set-url-tags');
  assert.deepEqual(cmd.adIds, ['120210000000000001', '120210000000000002'],
    'the engine reads the shared "adIds" key (Command.SnapchatAdIDs); dropping the array leaves it with no ads.');
  assert.equal(cmd.urlTags, 'utm_source=facebook&utm_medium=paidsocial&utm_content={{ad.id}}',
    'the tags are the whole point of the action and must arrive byte-identical.');
  assert.equal(cmd.force, true);
  assert.equal(cmd.confirm, true, 'without confirm the engine only previews.');
  assert.equal(cmd.approved, true,
    'the engine requireApproval() gate refuses the rebuild unless approved reaches it as true.');
});

test('meta_set_url_tags accepts a single adId and does NOT invent approval', async () => {
  execFileCalls.length = 0;
  await tool('meta_set_url_tags').handler({
    brand: 'acme', adId: '120210000000000001', urlTags: 'utm_source=fb',
  });
  const cmd = lastCmd();
  assert.equal(cmd.adId, '120210000000000001');
  assert.ok(!('approved' in cmd) || cmd.approved !== true,
    'the handler must never auto-set approved.');
});

test('meta_set_url_tags refuses malformed input before hitting the binary', async () => {
  for (const args of [
    { brand: 'acme', urlTags: 'utm_source=fb' },
    { brand: 'acme', adId: '1', urlTags: '?utm_source=fb' },
    { brand: 'acme', adId: '1', urlTags: 'utm source=fb' },
    { brand: 'acme', adId: '1', urlTags: 'nokeyvalue' },
    { brand: 'acme', adId: '1', urlTags: '' },
    { brand: 'acme', targetAdSetId: 'act_1' },
    { brand: 'acme', adIds: Array.from({ length: 51 }, (_, i) => String(i + 1)), urlTags: 'a=b' },
    { brand: 'acme', adIds: Array.from({ length: 16 }, (_, i) => String(i + 1)), confirm: true },
  ]) {
    execFileCalls.length = 0;
    await tool('meta_set_url_tags').handler({ ...args, approved: true });
    assert.equal(execFileCalls.length, 0, `must refuse locally: ${JSON.stringify(args).slice(0, 80)}`);
  }
});

test('meta_set_url_tags routes to an always-cards action', () => {
  const policySrc = fs.readFileSync(path.join(APP_DIR, 'mcp-approval-policy.js'), 'utf8');
  assert.match(policySrc, /'mcp__merlin__meta_set_url_tags':\s*'duplicate'/,
    "swaps the creative live spend serves; 'push' would make it eligible for in-cap auto-approve.");
});

test('meta_set_url_tags previews by default and never carries approval or confirm into a preview', async () => {
  for (const extra of [{}, { approved: true }, { dryRun: true, confirm: true, approved: true }]) {
    execFileCalls.length = 0;
    await tool('meta_set_url_tags').handler({
      brand: 'acme', adId: '120210000000000001', acknowledgePartnership: true, ...extra,
    });
    const cmd = lastCmd();
    assert.equal(cmd.action, 'meta-set-url-tags');
    assert.equal(cmd.acknowledgePartnership, true, 'Command.AcknowledgePartnership is json "acknowledgePartnership".');
    assert.ok(!('approved' in cmd), `a preview must never carry the write approval (${JSON.stringify(extra)})`);
    assert.ok(!('confirm' in cmd), `a preview must never carry confirm (${JSON.stringify(extra)})`);
    if (extra.dryRun) assert.equal(cmd.dryRun, true, 'dryRun is the shared Command "dryRun" key; it forces the engine preview.');
  }
});

test('meta_set_url_tags selects by ad set with onlyMissing and default tags', async () => {
  execFileCalls.length = 0;
  await tool('meta_set_url_tags').handler({
    brand: 'acme', targetAdSetId: '120210000000000009', onlyMissing: true,
  });
  const cmd = lastCmd();
  assert.equal(cmd.targetAdSetId, '120210000000000009', 'Command.TargetAdSetID is json "targetAdSetId".');
  assert.equal(cmd.onlyMissing, true, 'Command.URLTagsOnlyMissing is json "onlyMissing".');
  assert.ok(!('urlTags' in cmd), 'omitted urlTags lets the engine use the brand default.');
});

test('meta_set_url_tags acknowledgePartnership reaches a confirmed write', async () => {
  execFileCalls.length = 0;
  await tool('meta_set_url_tags').handler({
    brand: 'acme', adId: '120210000000000001', urlTags: 'utm_source=fb',
    acknowledgePartnership: true, confirm: true, approved: true,
  });
  const cmd = lastCmd();
  assert.equal(cmd.acknowledgePartnership, true);
  assert.equal(cmd.confirm, true);
  assert.equal(cmd.approved, true);
  assert.ok(!cmd.dryRun);
});

test('meta_set_url_tags cards whenever the handler would see confirm true', () => {
  const policy = require('./mcp-approval-policy');
  const name = 'mcp__merlin__meta_set_url_tags';
  assert.ok(policy.READ_ONLY_ACTIONS.has('dry-run'), 'the engine preview is a pure read');
  for (const input of [{}, { dryRun: true }, { approved: true }, { confirm: 1 }, { confirm: 'yes' },
    { confirm: true, dryRun: true }, { confirm: 'true', dryRun: true }]) {
    const out = policy.resolveMerlinAction(name, input);
    assert.equal(out.effectiveAction, 'dry-run', `must be the read-only preview for ${JSON.stringify(input)}`);
  }
  // confirm "true" is coerced to true before the handler runs, so it is a
  // write and must card (flag-coercion-parity guard).
  for (const input of [{ confirm: true }, { confirm: true, approved: true }, { confirm: true, dryRun: false },
    { confirm: 'true' }, { confirm: 'true', approved: true }, { confirm: true, dryRun: 'false' }]) {
    const out = policy.resolveMerlinAction(name, input);
    assert.equal(out.effectiveAction, 'duplicate', `must card for ${JSON.stringify(input)}`);
    assert.ok(!policy.READ_ONLY_ACTIONS.has(out.effectiveAction));
  }
});

// ── 5e. in-place creative swap (2026-11-28) ──────────────────────────
//
// meta-swap-creative replaces the image and/or copy of ONE live single-image
// ad by swapping it onto a new creative. Approval-gated WRITE, same preview
// contract as meta-set-url-tags.

test('meta_swap_ad_creative is reachable and sends every field byte-identical', async () => {
  assert.ok(INTENT_ACTIONS.has('meta-swap-creative'), 'no intent tool routes to meta-swap-creative');
  execFileCalls.length = 0;
  await tool('meta_swap_ad_creative').handler({
    brand: 'acme', adId: '120210000000000001', imagePath: 'D:/brands/acme/new.png',
    headline: 'New headline', body: 'New body', description: 'New description',
    confirm: true, approved: true,
  });
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-swap-creative');
  assert.equal(cmd.adId, '120210000000000001');
  assert.equal(cmd.imagePath, 'D:/brands/acme/new.png','Command.SwapImagePath is json "imagePath".');
  assert.equal(cmd.headline, 'New headline', 'Command.SwapHeadline is json "headline".');
  assert.equal(cmd.body, 'New body', 'Command.SwapBody is json "body".');
  assert.equal(cmd.description, 'New description', 'Command.SwapDescription is json "description".');
  assert.equal(cmd.confirm, true);
  assert.equal(cmd.approved, true, 'the engine requireApproval() gate refuses the swap unless approved reaches it.');
});

test('meta_swap_ad_creative sends only the keys the engine accepts', async () => {
  // The engine refuses unknown keys (validateMetaSwapCreativeKeys), so the
  // handler must never add one.
  execFileCalls.length = 0;
  await tool('meta_swap_ad_creative').handler({ brand: 'acme', adId: '1', body: 'b', confirm: true, approved: true });
  const allowed = new Set(['action', 'brand', 'adId', 'imagePath', 'headline', 'body', 'description', 'confirm', 'dryRun', 'approved']);
  for (const k of Object.keys(lastCmd())) assert.ok(allowed.has(k), `engine would refuse key ${k}`);
});

test('meta_swap_ad_creative does NOT invent approval', async () => {
  execFileCalls.length = 0;
  await tool('meta_swap_ad_creative').handler({ brand: 'acme', adId: '1', headline: 'h', confirm: true });
  const cmd = lastCmd();
  assert.ok(!('approved' in cmd) || cmd.approved !== true, 'the handler must never auto-set approved.');
});

test('meta_swap_ad_creative refuses malformed input before hitting the binary', async () => {
  for (const args of [
    { brand: 'acme', headline: 'h' },
    { brand: 'acme', adId: 'act_1', headline: 'h' },
    { brand: 'acme', adId: '1' },
    { brand: 'acme', adId: '1', headline: '   ' },
    { brand: 'acme', adId: '1', imagePath: '' },
  ]) {
    execFileCalls.length = 0;
    await tool('meta_swap_ad_creative').handler({ ...args, confirm: true, approved: true });
    assert.equal(execFileCalls.length, 0, `must refuse locally: ${JSON.stringify(args)}`);
  }
});

test('meta_swap_ad_creative routes to an always-cards action', () => {
  const policySrc = fs.readFileSync(path.join(APP_DIR, 'mcp-approval-policy.js'), 'utf8');
  assert.match(policySrc, /'mcp__merlin__meta_swap_ad_creative':\s*'duplicate'/,
    "swaps the creative live spend serves; 'push' would make it eligible for in-cap auto-approve.");
  const bashSrc = fs.readFileSync(path.join(APP_DIR, 'bash-approval-route.js'), 'utf8');
  assert.match(bashSrc, /'meta-swap-creative'/, 'a Bash-routed engine call must card too.');
  const engineList = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'engine-approval-actions.json'), 'utf8'));
  assert.ok(JSON.stringify(engineList).includes('"meta-swap-creative"'), 'engine-approval-actions.json must mirror the engine list.');
});

test('meta_swap_ad_creative previews by default and never carries approval or confirm into a preview', async () => {
  for (const extra of [{}, { approved: true }, { dryRun: true, confirm: true, approved: true }, { confirm: 'true', approved: true }]) {
    execFileCalls.length = 0;
    await tool('meta_swap_ad_creative').handler({ brand: 'acme', adId: '1', body: 'b', ...extra });
    const cmd = lastCmd();
    assert.equal(cmd.action, 'meta-swap-creative');
    assert.ok(!('approved' in cmd), `a preview must never carry the write approval (${JSON.stringify(extra)})`);
    assert.ok(!('confirm' in cmd), `a preview must never carry confirm (${JSON.stringify(extra)})`);
    if (extra.dryRun) assert.equal(cmd.dryRun, true);
  }
});

test('meta_swap_ad_creative cards whenever the handler would see confirm true', () => {
  const policy = require('./mcp-approval-policy');
  const name = 'mcp__merlin__meta_swap_ad_creative';
  for (const input of [{}, { dryRun: true }, { approved: true }, { confirm: 1 }, { confirm: 'yes' },
    { confirm: true, dryRun: true }, { confirm: 'true', dryRun: true }]) {
    assert.equal(policy.resolveMerlinAction(name, input).effectiveAction, 'dry-run',
      `must be the read-only preview for ${JSON.stringify(input)}`);
  }
  // confirm "true" is coerced to true before the handler runs, so it is a
  // write and must card (flag-coercion-parity guard).
  for (const input of [{ confirm: true }, { confirm: true, approved: true }, { confirm: true, dryRun: false },
    { confirm: 'true' }, { confirm: 'true', approved: true }, { confirm: true, dryRun: 'false' }]) {
    const out = policy.resolveMerlinAction(name, input);
    assert.equal(out.effectiveAction, 'duplicate', `must card for ${JSON.stringify(input)}`);
    assert.ok(!policy.READ_ONLY_ACTIONS.has(out.effectiveAction));
  }
});

// ── 5f. flag-coercion parity with REAL zod (2026-11-28) ──────────────
//
// The makeZ stub above passes every value through safeParse unchanged, which
// hid this: the policy classifies the RAW input, while the handler runs on the
// input after coerceArgsToSchema with the real zod schema, where the string
// "true" becomes the boolean true. confirm:"true" classified as the
// auto-approved 'dry-run' while the handler ran the live write. These tests
// build the registry with the real zod and drive the real wrapped handler, so
// classification and execution are judged on the values each actually sees.

const REAL_TOOLS = (() => {
  const { z } = require('zod');
  const entries = [];
  buildTools((name, description, schema, handler, options) => {
    entries.push({ name, description, schema, handler, options });
    return { name };
  }, z, makeCtx());
  return entries;
})();

function realTool(name) {
  const t = REAL_TOOLS.find((e) => e.name === name);
  assert.ok(t, `tool ${name} must be registered with real zod`);
  return t;
}

const FLAG_VALUES = [undefined, true, false, 'true', 'false', ' true ', 'TRUE', 1, 0, null, 'yes', '"true"'];

for (const [toolName, baseArgs] of [
  ['meta_swap_ad_creative', { brand: 'acme', adId: '1', body: 'b', approved: true }],
  ['meta_set_url_tags', { brand: 'acme', adIds: ['1'], approved: true }],
]) {
  test(`${toolName}: a call the handler executes as a write is never classified read-only (real zod)`, async () => {
    const policy = require('./mcp-approval-policy');
    for (const confirm of FLAG_VALUES) {
      for (const dryRun of FLAG_VALUES) {
        const input = { ...baseArgs };
        if (confirm !== undefined) input.confirm = confirm;
        if (dryRun !== undefined) input.dryRun = dryRun;
        const action = policy.resolveMerlinAction(`mcp__merlin__${toolName}`, input).effectiveAction;
        execFileCalls.length = 0;
        await realTool(toolName).handler({ ...input });
        if (execFileCalls.length === 0) continue; // refused locally, nothing ran
        const cmd = lastCmd();
        const wrote = cmd.confirm === true && cmd.dryRun !== true;
        const label = JSON.stringify({ confirm, dryRun });
        if (wrote) {
          assert.ok(!policy.READ_ONLY_ACTIONS.has(action),
            `${label}: handler ran the live write but the policy auto-approved it as '${action}'`);
          assert.equal(action, 'duplicate', `${label}: a write must take the always-cards slot`);
        } else {
          assert.ok(!('approved' in cmd), `${label}: a preview must never carry the model-supplied approved`);
          assert.ok(!('confirm' in cmd), `${label}: a preview must never carry confirm`);
        }
      }
    }
  });
}

test('dryRun-gated builds card whenever the coerced dryRun the handler sees is false (real zod)', () => {
  const policy = require('./mcp-approval-policy');
  const { coerceArgsToSchema } = require('./mcp-define-tool');
  for (const [toolName, action] of [
    ['snapchat', 'build-architecture'], ['snapchat', 'dpa-setup'], ['klaviyo', 'subscribe-bulk'],
  ]) {
    const shape = realTool(toolName).schema;
    for (const dryRun of FLAG_VALUES) {
      const input = { action };
      if (dryRun !== undefined) input.dryRun = dryRun;
      const seen = coerceArgsToSchema(input, shape);
      const eff = policy.resolveMerlinAction(`mcp__merlin__${toolName}`, input).effectiveAction;
      if (seen.dryRun === false) {
        assert.notEqual(eff, 'dry-run',
          `${toolName} ${action} dryRun=${JSON.stringify(dryRun)}: the handler builds for real but the policy auto-approved it`);
      }
    }
  }
});

test('coercedBooleanFlag mirrors coerceArgsToSchema on a real z.boolean() field', () => {
  const policy = require('./mcp-approval-policy');
  const { coerceArgsToSchema } = require('./mcp-define-tool');
  const { z } = require('zod');
  const shape = { flag: z.boolean().optional() };
  for (const v of [...FLAG_VALUES, '', 'null', '[true]', '{}', 'false ', '\ttrue\n']) {
    const coerced = coerceArgsToSchema(v === undefined ? {} : { flag: v }, shape).flag;
    assert.deepEqual(policy.coercedBooleanFlag(v), coerced, `mirror drifted for ${JSON.stringify(v)}`);
  }
});

// ── 5g. per-ad partner fields survive REAL zod parsing (2026-12-08) ──
//
// REGRESSION GUARD (2026-12-08, partner-existing-post review): ads[] items were
// a plain z.object without partnerPageId / partnerInstagramUserId /
// partnerAdFormat, so real zod stripped them and a per-ad partnership request
// on an existing Instagram post silently ran as a plain brand ad. Parse with
// the real schema, then drive the handler, and assert the engine payload.
for (const [toolName, extra] of [
  ['meta_ads', { action: 'bulk-push' }],
  ['meta_launch_test_batch', {}],
]) {
  test(`${toolName}: per-ad partner fields survive real zod parsing into --cmd`, async () => {
    const { z } = require('zod');
    const t = realTool(toolName);
    const input = {
      brand: 'acme', ...extra, sharedAdSet: true, targetAdSetId: '120248547212380637', partnerAdFormat: 3,
      ads: [
        { instagramMediaId: '17900000000000777', name: 'Logan_IGPost', partnerPageId: '191192204066715', partnerInstagramUserId: '17841400636817711', partnerAdFormat: 1 },
        { instagramMediaId: '17900000000000778', name: 'Plain_IGPost' },
      ],
    };
    const parsed = z.object(t.schema).parse(input);
    assert.equal(parsed.ads[0].partnerPageId, '191192204066715', 'zod stripped per-ad partnerPageId');
    execFileCalls.length = 0;
    await t.handler(parsed);
    const cmd = lastCmd();
    assert.equal(cmd.action, 'meta-bulk-push');
    assert.equal(cmd.ads[0].partnerPageId, '191192204066715', 'per-ad partnerPageId must reach BulkAd.PartnerPageID');
    assert.equal(cmd.ads[0].partnerInstagramUserId, '17841400636817711', 'per-ad partnerInstagramUserId must reach BulkAd');
    assert.equal(cmd.ads[0].partnerAdFormat, 1, 'per-ad partnerAdFormat must reach BulkAd.PartnerAdFormat');
    assert.equal(cmd.partnerAdFormat, 3, 'push-level partnerAdFormat must reach Command.PartnerAdFormat');
    assert.ok(!('partnerPageId' in cmd.ads[1]), 'an ad without a partner must carry no partner key');
    assert.throws(() => z.object(t.schema).parse({ ...input, ads: [{ instagramMediaId: '1', name: 'n', partnerPageId: 'logan' }] }),
      'a non-numeric per-ad partner id must be refused at the boundary');
  });
}

// ── 5h. creator-owned post partnership (2026-12-08) ──
//
// creatorOwnedPost / partnershipAdCode (Command and BulkAd, autocmo-core
// meta_partner_creator_post.go) must survive REAL zod parsing on both bulk
// surfaces and the single push, the push must stay spend-carded, and the
// partnership-eligible read must reach meta-partnership-eligible without a card.
for (const [toolName, extra] of [
  ['meta_ads', { action: 'bulk-push' }],
  ['meta_launch_test_batch', {}],
]) {
  test(`${toolName}: creator-owned post fields survive real zod parsing into --cmd`, async () => {
    const { z } = require('zod');
    const t = realTool(toolName);
    const input = {
      brand: 'forever21', ...extra, campaignId: '120242062565040269', sharedAdSet: true, adSetName: '12082026_Batch_Partnership', dailyBudget: 50,
      creatorOwnedPost: true,
      ads: [
        { instagramMediaId: '17900000000000777', instagramMediaType: 'video', name: 'Creator1_Reel', creatorOwnedPost: true, partnerInstagramUserId: '17841403377736209' },
        { partnershipAdCode: 'AQB-code_x', instagramMediaType: 'video', name: 'Creator2_Reel', partnerInstagramUserId: '17841400000000002' },
        { instagramMediaId: '17900000000000778', name: 'Brand_IGPost' },
      ],
    };
    const parsed = z.object(t.schema).parse(input);
    assert.equal(parsed.ads[0].creatorOwnedPost, true, 'zod stripped per-ad creatorOwnedPost');
    assert.equal(parsed.ads[1].partnershipAdCode, 'AQB-code_x', 'zod stripped per-ad partnershipAdCode');
    execFileCalls.length = 0;
    await t.handler(parsed);
    const cmd = lastCmd();
    assert.equal(cmd.action, 'meta-bulk-push');
    assert.equal(cmd.creatorOwnedPost, true, 'push-level creatorOwnedPost must reach Command.CreatorOwnedPost');
    assert.equal(cmd.ads[0].creatorOwnedPost, true, 'per-ad creatorOwnedPost must reach BulkAd.CreatorOwnedPost');
    assert.equal(cmd.ads[1].partnershipAdCode, 'AQB-code_x', 'per-ad partnershipAdCode must reach BulkAd.PartnershipAdCode');
    assert.ok(!('creatorOwnedPost' in cmd.ads[2]) && !('partnershipAdCode' in cmd.ads[2]),
      'an ad without the opt-in must carry neither key, so the brand path is unchanged');
  });
}

test('meta_launch_test_ad: creator-owned post fields survive real zod parsing into --cmd', async () => {
  const { z } = require('zod');
  const t = realTool('meta_launch_test_ad');
  const parsed = z.object(t.schema).parse({
    brand: 'forever21', partnershipAdCode: 'AQB-code_y', partnerInstagramUserId: '17841403377736209',
    adName: 'Creator_Reel', adSetName: '12082026_Batch_Partnership', dailyBudget: 5, adLink: 'https://www.forever21.com',
  });
  execFileCalls.length = 0;
  await t.handler(parsed);
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-push', 'an ad-code push must not be refused as a missing creative');
  assert.equal(cmd.partnershipAdCode, 'AQB-code_y', 'partnershipAdCode must reach Command.PartnershipAdCode');
});

test('meta_audit partnership-eligible routes to meta-partnership-eligible with its params', async () => {
  const { z } = require('zod');
  const t = realTool('meta_audit');
  const parsed = z.object(t.schema).parse({
    brand: 'forever21', action: 'partnership-eligible', partnerInstagramUserId: '17841403377736209',
    instagramPostUrl: 'https://www.instagram.com/reel/DdrRKFakQ4N/', limit: 25,
  });
  execFileCalls.length = 0;
  await t.handler(parsed);
  const cmd = lastCmd();
  assert.equal(cmd.action, 'meta-partnership-eligible');
  assert.equal(cmd.partnerInstagramUserId, '17841403377736209', 'zod stripped partnerInstagramUserId on meta_audit');
  assert.equal(cmd.instagramPostUrl, 'https://www.instagram.com/reel/DdrRKFakQ4N/');
  assert.equal(cmd.limit, 25);
  const coded = z.object(t.schema).parse({ brand: 'forever21', action: 'partnership-eligible', partnershipAdCode: 'AQB-code_z' });
  assert.equal(coded.partnershipAdCode, 'AQB-code_z', 'zod stripped partnershipAdCode on meta_audit');
  assert.throws(() => z.object(t.schema).parse({ brand: 'forever21', action: 'partnership-eligible', partnerInstagramUserId: 'gianna' }),
    'a non-numeric creator id must be refused at the boundary');
});

test('partnership-eligible is a read and a creator-owned post push still cards as spend', () => {
  const policy = require('./mcp-approval-policy');
  const read = policy.resolveMerlinAction('mcp__merlin__meta_audit', { action: 'partnership-eligible', brand: 'forever21' }).effectiveAction;
  assert.ok(!policy.SPEND_ACTIONS.has(read) && !policy.CARDED_DESTRUCTIVE_ACTIONS.has(read),
    `meta_audit partnership-eligible resolved to "${read}", which cards; it is a GET-only read`);
  const push = { sharedAdSet: true, adSetName: 'S', creatorOwnedPost: true, ads: [{ partnershipAdCode: 'c', partnerInstagramUserId: '1', name: 'n' }] };
  const legacy = policy.resolveMerlinAction('mcp__merlin__meta_ads', { action: 'bulk-push', ...push }).effectiveAction;
  const intent = policy.resolveMerlinAction('mcp__merlin__meta_launch_test_batch', push).effectiveAction;
  for (const a of [legacy, intent]) {
    assert.ok(policy.SPEND_ACTIONS.has(a), `a creator-owned post push resolved to "${a}", which is not carded as spend`);
  }
});

// ── 6. Extraction sanity ─────────────────────────────────────────────

test('extraction found enough to be trustworthy', { skip: SKIP_NO_ENGINE }, () => {
  // If a regex breaks, every set goes empty and every assertion above passes
  // vacuously. Pin floors: main.go had 40 meta-* cases and the Meta MCP
  // surface reached 30+ engine actions on 2026-07-26.
  assert.ok(GO_CASES.size > 200, `parsed only ${GO_CASES.size} cases from main.go — extractGoCases is broken.`);
  assert.ok(metaEngineActions().size >= 35, `found only ${metaEngineActions().size} Meta engine actions — expected 35+.`);
  assert.ok(INTENT_ACTIONS.size >= 15, `found only ${INTENT_ACTIONS.size} intent-tool runBinary literals — expected 15+.`);
  assert.ok(mcpReachableEngineActions().size >= 30,
    `MCP surface reaches only ${mcpReachableEngineActions().size} engine actions — expected 30+.`);
});
