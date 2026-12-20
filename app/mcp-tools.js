// Merlin MCP — Tool Definitions
//
// Every tool is registered via `defineTool({...})` from mcp-define-tool.js.
// That wrapper enforces annotations (destructive / idempotent / costImpact /
// brandRequired) at construction time and routes every call through the
// reliability pipeline:
//
//   brand-check → idempotency-lookup → preview-gate → concurrency-slot
//   → handler → envelope → idempotency-store
//
// Claude NEVER sees credentials. The handler spawns the Go binary with a
// temp config in the OS temp dir (so the workspace hook guard doesn't block
// it), redacts the output, and returns a structured envelope that the agent
// can branch on without regex-parsing English.

'use strict';

const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { redactOutput } = require('./mcp-redact');
const { parseMetaDiscoverOutput, planMetaDiscoverPersist, mcpAccountChoiceMessage, withoutMetaAccountAudit } = require('./meta-discover-persist');
const { extractArtifacts } = require('./artifact-parser');
const envelope = require('./mcp-envelope');
const errors = require('./mcp-errors');
const { defineTool } = require('./mcp-define-tool');
const { DEFAULT_POLICIES } = require('./mcp-preview');
const { buildMetaIntentTools, META_NUMERIC_ID, BULK_AD_VIDEO_ID_DESC, BULK_AD_REUSE_AD_ID_DESC, SPEND_GUARD_FORCE_DESC, IG_MEDIA_ID_MSG, INSTAGRAM_MEDIA_TYPES, INSTAGRAM_MEDIA_TYPE_DESC, BULK_PUSH_APP_ID_DESC, BULK_PUSH_APP_STORE_URL_DESC, APP_STORE_URL_RE, APP_STORE_URL_MSG, PARTNER_PAGE_ID_DESC, PARTNER_IG_USER_ID_DESC, PARTNER_AD_FORMAT_DESC, BULK_AD_PARTNER_DESC, PARTNER_ID_MSG, CREATOR_OWNED_POST_DESC, PARTNERSHIP_AD_CODE_DESC } = require('./mcp-meta-intent');

// Regex shared between the MCP zod tightening here and the main-process
// assertBrandSafe() guard in main.js. Mirror of app/preload.js:BRAND_RE.
//
// Why tighten at the MCP layer too: the preload gate validates renderer IPC
// args, but MCP calls bypass the renderer and arrive via stdio. Without a
// regex here, a tool call like { brand: "../../.." } would reach zod as a
// plain string and flow into path.join() (see writeBrandTokens /
// readBrandConfig in main.js) before the defense-in-depth guard rejected
// it. Validating at the schema layer fails faster, with a clearer error
// back to the caller, and documents the contract.
const BRAND_NAME_PATTERN = /^[a-z0-9_-]{1,100}$/i;

// REGRESSION GUARD (2026-09-04, generation-pipelines-are-the-one-boundary-exemption):
// runBinary's default engine timeout is 110s so that WE time out before the
// 120s MCP call boundary does (see the long comment at the `timeout` line in
// runBinary). Two handlers cannot live inside that bound and have nowhere else
// to go yet:
//
//   content (action image / batch): a 25-image pipeline fans out per image
//     but still assembles, QAs and re-renders serially; runs of 4-6 minutes
//     are routine.
//   video (generate):               a single fal / veo / heygen render plus
//     captions, cuts and music regularly passes 3 minutes.
//
// Both carried NO explicit timeout before 2026-09-04, so they silently
// inherited the old 300000ms default. Dropping the default to 110000 without
// pinning them here would have started killing every real generation run mid
// flight, deleting work the user already paid the provider for.
//
// This is an EXEMPTION, not a new default. It is honest about the trade: these
// calls can still be cut off by the host's 120s boundary, and when they are the
// caller gets an opaque transport timeout. The real fix is a job producer , a
// generation handler that returns a jobId immediately and reports through
// jobs_poll (app/mcp-jobs.js), the same overflow path the boundary comment
// points at. No generation handler produces a job today, so an over-boundary
// timeout is strictly better than a guaranteed kill at 110s. DELETE this
// constant the moment content/video hand their work to the JobStore; do not
// widen it to any other handler in the meantime, and do not add a new bare
// numeric `timeout:` over 110000 anywhere (mcp-long-running-boundary.test.js
// scans for exactly that).
const GENERATION_TIMEOUT_MS = 300000;

// ── Progress event emission (Task 3.1) ───────────────────────
//
// MCP tools cannot stream partial results from a single tool call — the
// call settles exactly once. For long-running tools like `brand_scrape`
// (up to 90s), we fire progress EVENTS via ctx.emitProgress so the
// renderer (Cluster-M §3.6) can animate a live pill without blocking
// the agent. The model still narrates from its own side (SKILL.md
// "Narration exception for long tools" section added by Cluster-E);
// this channel is UI-only.
//
// Event shape (every payload carries these fields):
//   {
//     channel: 'mcp-progress',          // fixed string; preload.js routes on this
//     tool:    'brand_scrape',          // originating tool name
//     scrapeId: '<32 hex>',             // unique per invocation, correlates multi-stage UI
//     stage:   'start' | 'scanning' | 'done' | 'error' | 'timeout',
//     label:   'Reading homepage',      // short human label — matches SKILL narration examples
//     pct:     0.0 .. 1.0,              // optional coarse progress
//     url:     'https://...',           // original request URL
//     ts:      <unix-ms>,               // event timestamp
//     detail?: { products?: number, logoCandidates?: number, logoColors?: number,
//                secondaryPages?: number, error?: string },
//   }
//
// emitScrapeProgress is a no-op when ctx.emitProgress is missing (unit
// tests, older Electron hosts that haven't wired the IPC channel yet).
// Errors inside the emitter NEVER propagate — this is best-effort telemetry.
function emitScrapeProgress(ctx, payload) {
  if (!ctx || typeof ctx.emitProgress !== 'function') return;
  try {
    ctx.emitProgress(Object.assign({
      channel: 'mcp-progress',
      ts: Date.now(),
    }, payload));
  } catch (_) { /* never let a telemetry emit crash a tool call */ }
}

// ── Scrape-timeout tracker (Task 3.2) ────────────────────────
//
// Per-URL "did this URL already time out in this session?" tracker, so
// a SECOND scrape timeout on the same URL bumps the agent into the
// manual-entry fallback path instead of looping on retry_or_split
// forever. Scoped to the module (not global), 10-minute TTL per entry,
// bounded in size so a pathological agent that generates thousands of
// distinct URLs cannot leak memory. LRU-ish: when we exceed the cap, we
// drop the oldest half of entries (cheap, predictable, no heap growth).
const SCRAPE_TIMEOUT_TTL_MS = 10 * 60 * 1000;      // 10 minutes
const SCRAPE_TIMEOUT_MAX_ENTRIES = 512;            // bound memory footprint
const _scrapeTimeoutTracker = new Map();           // url → timeoutAtMs (expiry)

// Normalize a URL for tracking. Different case / trailing-slash variants
// of the same site should count as the SAME url, otherwise the fallback
// never triggers (the agent retries with `https://Example.com/` after
// `https://example.com` timed out and we miss the match). Best-effort —
// if parsing fails we fall back to the raw trimmed string.
function _normalizeTrackedUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  try {
    const u = new URL(trimmed);
    const host = (u.hostname || '').toLowerCase();
    const pathname = (u.pathname || '/').replace(/\/+$/, '') || '/';
    return `${u.protocol}//${host}${pathname}${u.search || ''}`;
  } catch (_) {
    return trimmed.toLowerCase();
  }
}

function _pruneScrapeTimeoutTracker(now) {
  // Drop expired entries.
  for (const [k, exp] of _scrapeTimeoutTracker) {
    if (exp <= now) _scrapeTimeoutTracker.delete(k);
  }
  // Cap size — drop the oldest ~half if we're still over the limit.
  if (_scrapeTimeoutTracker.size > SCRAPE_TIMEOUT_MAX_ENTRIES) {
    const drop = Math.ceil(_scrapeTimeoutTracker.size / 2);
    const it = _scrapeTimeoutTracker.keys();
    for (let i = 0; i < drop; i++) {
      const k = it.next().value;
      if (k === undefined) break;
      _scrapeTimeoutTracker.delete(k);
    }
  }
}

function _hasRecentScrapeTimeout(url) {
  const key = _normalizeTrackedUrl(url);
  if (!key) return false;
  const now = Date.now();
  _pruneScrapeTimeoutTracker(now);
  const exp = _scrapeTimeoutTracker.get(key);
  return typeof exp === 'number' && exp > now;
}

function _recordScrapeTimeout(url) {
  const key = _normalizeTrackedUrl(url);
  if (!key) return;
  const now = Date.now();
  _scrapeTimeoutTracker.set(key, now + SCRAPE_TIMEOUT_TTL_MS);
  _pruneScrapeTimeoutTracker(now);
}

// Test-only — resets the tracker between tests so order doesn't leak.
function _resetScrapeTimeoutTrackerForTests() {
  _scrapeTimeoutTracker.clear();
}

// ── Budget validation ────────────────────────────────────────
//
// Claude occasionally pre-converts dollar budgets to cents (e.g. passes 1000
// meaning $10/day) because it knows Meta/TikTok/Google APIs take cents under
// the hood. The MCP schema says "dollars", but Claude has misread this in the
// past — and once the value reaches the binary it gets multiplied by 100 AGAIN,
// turning a $10/day request into a $1000/day spend commitment. The user sees
// $1000/day on the approval card and rightly panics.
//
// This guard is defense-in-depth: detect values that are clearly nonsense for
// daily ad budgets and REJECT the tool call with an explanatory error so Claude
// can correct and retry. The binary also has a hard cap (see main.go validate).
//
// We use THREE signals, all implemented once in `app/budget-ceiling.js` and
// shared with the two approval paths in main.js (they used to be three
// hand-copied constants that drifted — see that file's REGRESSION GUARD):
//   1. Absolute ceiling — reject anything ≥ BUDGET_ABSOLUTE_CEILING. No
//      config key lifts it.
//   2. The operator's declared maxDailyAdBudget, which AUTHORIZES everything
//      up to itself. This is how a deliberate high-budget launch (a BFCM or
//      flash-sale day at $5,000/day) is expressed at all.
//   3. Otherwise the $5,000/day default backstop and the >10x-cap relative
//      detector, both of which read as cents-for-dollars.
//
// Normal ad budgets for solo DTC founders: $5-$500/day, which is why the
// backstop sits where it does when nobody has said otherwise.
// BUDGET_HARD_CEILING stays re-exported below for existing consumers; it is
// now defined once in budget-ceiling.js rather than here.
const { denyReasonForBudget, BUDGET_HARD_CEILING } = require('./budget-ceiling');

function validateBudget(ctx, args, platform) {
	const budget = args.dailyBudget;
	const hasTop = !(budget === undefined || budget === null);
	const hasNested = Array.isArray(args.ads) && args.ads.some((a) => a && typeof a === 'object'
		&& a.dailyBudget !== undefined && a.dailyBudget !== null && a.dailyBudget !== 0);
	// REGRESSION GUARD (2026-10-08, bulkpush-shared-adset-budget): this used to
	// return early whenever the TOP-LEVEL budget was absent, which skipped the
	// nested ads[] check below entirely. meta_launch_test_batch declared no
	// top-level budget at all, so its per-ad budgets were never cents-checked
	// at the MCP layer. Only skip when there is nothing to check.
	if (!hasTop && !hasNested) return null;

	// Read the user's declared cap. It both authorizes (up to itself) and
	// triggers the relative cents detector (beyond 10x).
	let maxCap = 0;
	try {
		const brand = args.brand || '';
		const cfg = brand ? ctx.readBrandConfig(brand) : ctx.readConfig();
		maxCap = Number(cfg.maxDailyAdBudget || cfg.dailyAdBudget || 0);
	} catch {}

	const reason = denyReasonForBudget(budget, maxCap);
	// Name the platform on the top-level budget so the agent's retry targets
	// the right tool call when several are in flight.
	if (reason) return `${platform} ads: ${reason}`;

	// Also validate nested ads[] entries (bulk-push / carousel paths)
	if (Array.isArray(args.ads)) {
		for (let i = 0; i < args.ads.length; i++) {
			const nested = args.ads[i];
			if (!nested || typeof nested !== 'object') continue;
			const nb = nested.dailyBudget;
			if (nb === undefined || nb === null || nb === 0) continue;
			const nestedReason = denyReasonForBudget(nb, maxCap, { field: `ads[${i}].dailyBudget` });
			if (nestedReason) return nestedReason;
		}
	}

	return null;
}

// ── Brand enforcement ────────────────────────────────────────
//
// Multi-brand users store tokens in brand-scoped configs (.merlin-config-{brand}.json).
// If Claude calls a brand-scoped action (e.g. dashboard, meta-insights) without
// specifying a brand, the binary silently falls back to the global config —
// which may have no tokens at all — and produces empty output. That's the
// "connected Meta Ads yields $0 revenue" failure mode.
//
// Defense: any binary action that operates on brand-scoped data MUST receive
// an explicit brand argument. The allowlist below enumerates actions that are
// genuinely brand-agnostic (utilities, voice management shared across brands,
// OAuth login flows that may write to global OR brand config, etc.). Every
// other action defaults to BRAND-REQUIRED, so new actions added in the future
// inherit the safe default without needing a code change here.
//
// When enforcement triggers, we return a loud, explanatory error rather than
// silently falling back to any "active brand" state — that would introduce a
// race condition under concurrent scheduled tasks for different brands.
// ── meta_audit action → engine action ────────────────────────────────
//
// REGRESSION GUARD (2026-07-26, unreachable-engine-actions incident):
// this used to be an inline ternary chain inside the meta_audit handler,
// which meant (a) nothing outside the handler could see which engine actions
// the tool can reach, and (b) the fallthrough silently prefixed 'meta-' onto
// any unmapped value. Both properties are why an engine action with no MCP
// route stayed invisible for months. As an exported map it is testable:
// app/mcp-meta-action-reachability.test.js walks it in both directions —
// every value must be a real `case "<x>":` in autocmo-core/main.go, and every
// meta engine action must be reachable from here (or explicitly exempted).
//
// Values are the ENGINE action verbatim, not a suffix. 'aware-audience' is
// the one that proves why: its Go case carries no `meta-` prefix, so the old
// prefix-everything fallthrough could never have reached it.
const META_AUDIT_ACTION_MAP = Object.freeze({
  'list-audiences':             'meta-audit-audiences',
  'list-conversions':           'meta-audit-conversions',
  'audit-audience-rule':        'meta-audit-audience-rule',
  'audit-retargeting-cascade':  'meta-audit-retargeting-cascade',
  'audit-pixel':                'meta-audit-pixel',
  'audit-events':               'meta-audit-events',
  'audit-frequency-caps':       'meta-audit-frequency-caps',
  'audit-catalog':              'meta-audit-catalog',
  'audit-change-history':       'meta-audit-change-history',
  'audit-account-state':        'meta-audit-account-state',
  'audit-delivery-breakdown':   'meta-audit-delivery-breakdown',
  // Account inventory reads (2026-07-26).
  'list-adsets':                'meta-list-adsets',
  'list-ads':                   'meta-list-ads',
  'inspect-adset':              'meta-inspect-adset',
  'inspect-ads':                'meta-inspect-ads',
  // A campaign's current budget (daily / lifetime, CBO vs ABO), status,
  // objective and bid strategy: the verification read for a campaign-level
  // budget change (2026-11-20). meta_inspect_campaign.go reads campaignId.
  'inspect-campaign':           'meta-inspect-campaign',
  // Why each DISAPPROVED / WITH_ISSUES ad was rejected (2026-09-30). Reads
  // failed_delivery_checks, which Meta populates when ad_review_feedback is
  // empty (the RIPIT case), plus issues_info and ad_review_feedback.
  'ad-rejections':              'meta-ad-rejections',
  'list-videos':                'meta-list-videos',
  'list-catalog-sets':          'meta-catalog-sets',
  // Which ORGANIC posts have ad spend behind them. Distinct from list-ads:
  // a boosted post is identified by source_instagram_media_id / object_story_id,
  // never by a permalink, which every IG ad has including dark posts.
  'list-boosted-posts':         'meta-boosted-posts',
  // Advertising Settings -> existing customers. READ side only; the write is
  // meta_set_existing_customers, which cards because it is account-level.
  'existing-customers':         'meta-existing-customers',
  // Same spend scored under 1d-click / 7d-click vs the account default,
  // which includes view-through. Shipped in the engine with no MCP route
  // until 2026-08-11 — the meta-list-adsets bug class again.
  'attribution-compare':        'meta-attribution-compare',
  'resolve-geo':                'meta-geo-resolve',
  // Resolve an Instagram post URL / shortcode / media id to its Graph media id
  // plus ownership + boost eligibility, BEFORE launching it as an ad
  // (meta_instagram_post.go). GETs only.
  'resolve-instagram-post':     'meta-resolve-instagram-post',
  'aware-audience':             'aware-audience',
  // What each CREATIVE ANGLE actually earned for this brand, from its own ad
  // history. Like aware-audience, the engine action carries no meta- prefix,
  // so it needs an explicit row here rather than the prefix fallthrough.
  // Creative export (2026-09-01): downloads every ACTIVE ad's image to a local
  // directory plus a manifest of copy/headline/CTA. Read-only against Meta.
  'export-creatives':           'meta-export-creatives',
  // Video frames (2026-10-26): N evenly spaced frames per ad video, so burned-in
  // captions and on-screen text past the cover frame can be reviewed. Read-only.
  'video-frames':               'meta-video-frames',
  'angle-performance':          'angle-performance',
  // Apps this ad account can advertise (app id, store links, install tracking),
  // the lookup for a meta-bulk-push appId/appStoreUrl app install push
  // (2026-12-06, meta_list_apps.go). GETs only.
  'list-apps':                  'meta-list-apps',
  'partnership-eligible':       'meta-partnership-eligible',
  // Granted / declined permission NAMES on the brand's Meta connections
  // (GET /me/permissions), and whether the Instagram reads are open
  // (2026-12-08, meta_instagram_creators.go). Never returns token material.
  'token-permissions':          'meta-token-permissions',
});

/**
 * Resolve a meta_audit action enum value to its engine action.
 * Unknown values fall back to the legacy `meta-` prefix so a new enum entry
 * that forgets a map row still behaves as it did before — the reachability
 * test is what turns that omission into a CI failure rather than a 404.
 */
function metaAuditEngineAction(action) {
  return META_AUDIT_ACTION_MAP[action] || ('meta-' + action);
}

const BRAND_OPTIONAL_ACTIONS = new Set([
  // Installer / utility
  'setup', 'version', 'update', 'subscribe', 'archive', 'dry-run',
  // Video editing operates on file paths, not brand-scoped platform data.
  'video-ingest', 'video-render',
  'api-key-setup', 'verify-key',
  // Voice + avatar management — these resources are shared across brands
  'list-voices', 'list-avatars', 'clone-voice', 'delete-voice',
  // Collective wisdom — keyed on vertical, not brand
  'wisdom',
  // Global notification channels
  'discord-login', 'discord-setup', 'discord-post',
  'slack-login', 'slack-exchange', 'slack-post',
  // OAuth login flows — user may connect globally or per-brand; the binary
  // writes to the correct scope based on whether brand was passed.
  // REGRESSION GUARD (2026-05-10, A004): pinterest-login, snapchat-login,
  // and twitter-login were dropped (all three returned in 2026-10 with
  // real handlers; see below) because their case statements were
  // also removed from main.go's action router during the v1.22.0 RSI
  // cleanup. Leaving them in this allowlist would silently let an LLM
  // call an unreachable action with no brand and get a generic "unknown
  // action" error from the binary instead of the specific BRAND_MISSING
  // envelope — confusing the agent's recovery path.
  'meta-login', 'tiktok-login', 'google-login', 'amazon-login',
  'shopify-login', 'klaviyo-login', 'etsy-login', 'reddit-login',
  'linkedin-login',
  // pinterest-login graduated 2026-10 (pinterest.go): brand-optional like
  // linkedin-login, routed in main.go again.
  'pinterest-login',
  'stripe-login',
  // QuickBooks Online — OAuth login (Intuit). Brand-OPTIONAL, not
  // brand-agnostic: the binary vaults under cmd.Brand's scope, so callers
  // SHOULD pass brand (platform_login does; the tile's legacy spawn now
  // does too — 2026-09-11 audit fix). Listed here so a brandless call
  // still reaches the binary instead of dying on BRAND_MISSING.
  'quickbooks-login',
  // Snapchat Marketing API OAuth (2026-10-09). Same brand-OPTIONAL shape
  // as quickbooks-login: runSnapchatLogin vaults under cmd.Brand when one
  // is passed and the global scope otherwise.
  'snapchat-login',
  // X Ads OAuth 1.0a (2026-10-09, twitter_ads.go). Same brand-OPTIONAL
  // shape: runTwitterLogin vaults under cmd.Brand when one is passed.
  'twitter-login',
  // AppLovin + Postscript are API-key connectors (no OAuth). The *-login
  // actions in the binary just verify the key and persist it — no brand
  // context needed for the global-scoped case.
  'applovin-max-login', 'applovin-ad-login', 'postscript-login',
  // Landing page audit takes a raw URL, no brand context needed
  'landing-audit',
  // Funnel teardown (Stefan Georgi RMBC) also URL-driven, brand-agnostic.
  'funnel-teardown',
  // Foreplay competitor ad spying — keyed on the competitor's domain/brand/ad,
  // never on the user's own brand. Output goes to <outputDir>/competitor-ads/
  // which is brand-agnostic by design (one research library across brands).
  'foreplay-brands-by-domain', 'foreplay-ads-by-brand', 'foreplay-ads-by-page',
  'foreplay-ad-duplicates', 'foreplay-download-ad', 'foreplay-usage',
  // TrendTrack competitor ad library — one workspace-wide API key, keyed on
  // the competitor's domain/brand, never on the user's own brand. Media lands
  // in <outputDir>/competitor-ads/ alongside Foreplay's, one research library.
  'trendtrack-status', 'trendtrack-verify-key',
  'trendtrack-discover-ads', 'trendtrack-download-ad',
  // Brand-guide validate is a pure JSON dry-run; write/read are brand-scoped.
  'validate-brand-guide',
]);

// Normalize `brand` input — empty string, undefined, and null all mean
// "not provided". Non-string values are rejected upstream by Zod but we
// defend anyway.
function isBrandMissing(brand) {
  if (brand === undefined || brand === null) return true;
  if (typeof brand !== 'string') return true;
  if (brand.trim() === '') return true;
  return false;
}

// ── Revoked-grant signal (2026-07-11 audit fix) ─────────────────────
//
// getConnections in main.js marks 'expired' by token age alone, so a grant
// revoked server-side keeps a green tile while every action 401s. runBinary
// is the single funnel for every platform action, so this is where the real
// auth outcome is observable: a result that classifies as TOKEN_EXPIRED
// flags the platform (per brand) via ctx.notePlatformAuthResult, and any
// success clears the flag. main.js persists the flag (auth-failures.js) and
// getConnections downgrades flagged platforms to 'expired' so the existing
// reconnect UX takes over.
//
// Only actions with an unambiguous platform prefix participate: aggregate
// actions (dashboard, wisdom, generate) cannot attribute a token failure to
// one platform and are intentionally unmapped. Longest prefix first.
const AUTH_SIGNAL_PLATFORM_PREFIXES = [
  ['google-analytics-', 'google'],
  ['google-ads-', 'google'],
  // Google Merchant Center rides the same Google OAuth grant.
  ['merchant-', 'google'],
  ['meta-', 'meta'],
  ['tiktok-', 'tiktok'],
  ['amazon-', 'amazon'],
  ['shopify-', 'shopify'],
  ['etsy-', 'etsy'],
  ['reddit-', 'reddit'],
  ['linkedin-', 'linkedin'],
  ['stripe-', 'stripe'],
  ['klaviyo-', 'klaviyo'],
  // Threads rides the Meta grant (no separate OAuth): a Threads token
  // failure means the Meta connection needs reconnecting.
  ['threads-', 'meta'],
];

function platformForAuthSignal(action) {
  if (typeof action !== 'string') return null;
  for (const [prefix, platform] of AUTH_SIGNAL_PLATFORM_PREFIXES) {
    if (action.startsWith(prefix)) return platform;
  }
  return null;
}

// Feed one binary result into the auth-failure store via the optional ctx
// hook. Never throws: this is telemetry for the connections panel, a bug
// here must not break the tool result path.
function noteAuthSignalFromResult(ctx, action, args, errored, text) {
  try {
    if (!ctx || typeof ctx.notePlatformAuthResult !== 'function') return;
    const platform = platformForAuthSignal(action);
    if (!platform) return;
    const brand = (args && typeof args.brand === 'string') ? args.brand : '';
    if (!errored) {
      ctx.notePlatformAuthResult(platform, brand, 'success');
      return;
    }
    const classified = errors.classifyBinaryError(text || '');
    if (classified && classified.code === 'TOKEN_EXPIRED') {
      ctx.notePlatformAuthResult(platform, brand, 'token_expired');
    }
    // Other error classes (rate limit, timeout, 5xx) say nothing about the
    // grant: leave the flag as-is.
  } catch {}
}

// ── Shared binary runner ─────────────────────────────────────

/**
 * Spawn the Merlin binary with a sanitized temp config and return
 * redacted output. This is the ONLY path from MCP tools to the binary.
 *
 * @param {object} ctx - Context from main.js (getBinaryPath, readBrandConfig, appRoot, etc.)
 * @param {string} action - Binary action name (e.g., "meta-insights")
 * @param {object} args - MCP tool input args (mapped to Command struct fields)
 * @param {object} opts - { timeout?: number }
 * @returns {Promise<{text: string, error?: boolean}>}
 */
async function runBinary(ctx, action, args, opts = {}) {
  // Hard-refuse brand-scoped actions that didn't receive a brand argument.
  // This turns what used to be a silent "empty dashboard" data corruption
  // into a loud, actionable error that pushes Claude to re-call with brand.
  // Runs BEFORE the binary-exists check so enforcement is consistent even on
  // broken installs. Intentionally NO fallback to session state — that would
  // introduce a race condition under concurrent per-brand scheduled tasks.
  if (isBrandMissing(args.brand) && !BRAND_OPTIONAL_ACTIONS.has(action)) {
    return {
      text: `Refusing ${action}: no brand specified. This action operates on brand-scoped data and cannot run without a brand. Retry the tool call with an explicit brand argument, e.g. { action: "${args.action || action}", brand: "<brand-name>" }. If multiple brands are set up, pick the one the user is asking about.`,
      error: true,
    };
  }

  // Wait for the startup ensure+version check. Scheduled tasks / chat-driven
  // tool calls that fire during app launch would otherwise race past the
  // version check and run on a stale binary — writing output to the wrong
  // directory, exactly like the bug Part A fixes. Awaiting is a no-op once
  // the check has completed; ctx.awaitStartupChecks is optional to keep
  // unit-test contexts simple.
  if (typeof ctx.awaitStartupChecks === 'function') {
    try { await ctx.awaitStartupChecks(); } catch {}
  }

  // Guard: binary version is below the minimum required by this Electron
  // release. Refuse LOUDLY so the user sees why the action failed instead
  // of watching a silent empty result pile up in the logs.
  if (typeof ctx.isBinaryTooOld === 'function' && ctx.isBinaryTooOld()) {
    return {
      text: `Engine needs to update to v${ctx.minBinaryVersion || '1.0.7'}. Check your network connection and restart Merlin.`,
      error: true,
    };
  }

  const binaryPath = ctx.getBinaryPath();
  if (!binaryPath || !fs.existsSync(binaryPath)) {
    return { text: 'Merlin engine not found. Try reinstalling or running /update.', error: true };
  }

  // Build STRICT brand-scoped config with vault-resolved tokens.
  // REGRESSION GUARD (2026-06-30, cross-brand leak sweep): this is the ONE
  // config resolver for the entire MCP tool surface (meta_ads, dashboard,
  // truesight, every ad platform, shopify, klaviyo, stripe, …). It MUST use
  // buildStrictBrandConfig, NOT readBrandConfig. readBrandConfig is a global ⊕
  // brand overlay — plain legacy creds and non-sensitive BRAND_KEYS
  // (metaAdAccountId, shopifyStore, …) left in the global config merge into
  // EVERY brand, so an agent calling mcp__merlin__dashboard({action:'truesight',
  // brand}) or meta_ads for Brand B would receive Brand A's ad account. This is
  // the exact class as the Truesight IPC leak (main.js truesight handler, fixed
  // the same day). buildStrictBrandConfig strips ALL BRAND_KEYS from the global
  // base and overlays only the brand's own creds — no global fallback. The
  // readBrandConfig fallback below exists ONLY for unit-test contexts whose ctx
  // predates the strict resolver; production main.js always supplies it (see
  // cross-brand-config-scope.test.js which fails CI if the production ctx omits it).
  const brandName = args.brand || '';
  const resolveBrandCfg = (typeof ctx.buildStrictBrandConfig === 'function')
    ? ctx.buildStrictBrandConfig
    : ctx.readBrandConfig;
  const cfg = brandName ? resolveBrandCfg(brandName) : ctx.readConfig();

  // OAuth client secrets are handled server-side (BFF pattern).
  // The Go binary calls merlingotme.com/api/oauth/exchange directly.
  // No secrets are injected into the config from the Electron app.

  // Warm the binary's license token BEFORE entering the Promise executor.
  // The executor callback is synchronous, so `await` inside it was a
  // SyntaxError that prevented this whole module from loading via require().
  // runBinary is already async, so awaiting here is valid.
  if (ctx.ensureBinaryLicenseToken) {
    try { await ctx.ensureBinaryLicenseToken(`mcp-${action}`); } catch {}
  }

  return new Promise((resolve) => {
    if (!cfg || Object.keys(cfg).length === 0) {
      return resolve({ text: 'No configuration found. Connect a platform first.', error: true });
    }

    // Build the Command JSON from MCP args
    const cmdObj = { action };
    // Map MCP field names to binary Command struct fields
    for (const [k, v] of Object.entries(args)) {
      if (k === 'action') continue; // already set
      // Strip pipeline fields that are MCP-only — the binary doesn't know about them.
      if (k === 'idempotencyKey' || k === 'preview' || k === 'confirm_token') continue;
      if (v !== undefined && v !== null && v !== '') {
        cmdObj[k] = v;
      }
    }

    // Pipe config over stdin instead of writing it to os.tmpdir() as a
    // plaintext JSON file. The old flow wrote resolved vault secrets to
    // disk with mode 0o600 (ineffective on Windows) and relied on a
    // best-effort unlink in the exit callback — a crash/kill between write
    // and exit left secrets on disk indefinitely. With stdin the bytes
    // never leave RAM.
    //
    // The binary still needs a --config *path hint* because downstream
    // code (logActivity, activity.jsonl, output dir derivation) walks up
    // from it to find the project root. We pass the real workspace path
    // even though the binary won't read the file.
    const configPathHint = path.join(ctx.appRoot, '.claude', 'tools', 'merlin-config.json');

    // REGRESSION GUARD (2026-09-04, engine-timeout-past-the-mcp-boundary):
    // this default was 300000 (5 min), which is LONGER than the MCP tool-call
    // boundary the agent host enforces (120s). Anything the engine took
    // between 2 and 5 minutes on was therefore killed by the boundary, not by
    // us: the agent saw an opaque transport-level timeout with no envelope, no
    // error code, and no next_action, while the engine kept running against
    // the platform in a process nobody was reading. Sitting just inside the
    // boundary means WE time out first, so the caller gets a real envelope it
    // can act on.
    //
    // 110s, not 120s: the remaining 10s is the margin for redactOutput over a
    // 32MB buffer plus the envelope round-trip, so our resolve still lands
    // before the boundary fires.
    //
    // Work that genuinely cannot finish in 110s does NOT belong behind a
    // longer timeout — it belongs on the job/overflow path (app/mcp-jobs.js +
    // the jobs_poll / jobs_list / jobs_cancel tools), which returns a jobId
    // immediately and runs the work in the background. Meta bulk pushes chunk
    // themselves below this bound (see META-ADS.md on chunking around the
    // 2-minute tool timeout) and image pipelines fan out per-image. If you are
    // reaching for `opts.timeout` above ~110000, add a job instead: a call
    // site that overrides past the boundary is re-opening this exact hole.
    const MCP_CALL_BOUNDARY_MS = 120000;
    const timeout = opts.timeout || (MCP_CALL_BOUNDARY_MS - 10000);
    const child = execFile(
      binaryPath,
      ['--config-stdin', '--config', configPathHint, '--cmd', JSON.stringify(cmdObj)],
      {
        timeout,
        cwd: ctx.appRoot,
        // Node's execFile default maxBuffer is 1MB, which SIGTERM-kills the
        // engine mid-response on large outputs (catalog pulls, insights
        // sweeps). main.js grants the same binary 32MB for its own execFile
        // sites; keep this call site in lockstep.
        maxBuffer: 32 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        // Track for cleanup on app exit
        if (ctx.activeChildProcesses) ctx.activeChildProcesses.delete(child);

        if (err && !stdout) {
          // Binary failed with no output — redact the error message too
          const errMsg = redactOutput('', stderr || err.message);
          noteAuthSignalFromResult(ctx, action, args, true, errMsg);
          return resolve({ text: errMsg || 'Action failed. Try again.', error: true });
        }

        // Redact BOTH stdout and stderr
        const sanitized = redactOutput(stdout || '', stderr || '');
        // Revoked-grant tile signal: see noteAuthSignalFromResult above.
        noteAuthSignalFromResult(ctx, action, args, !!err, sanitized);

        // Persist the GA4 property id from a successful discover so later GA
        // calls (traffic, funnel, conversions) no longer need it passed on
        // every call (live incident 2026-07-11). runGoogleAnalyticsDiscover
        // emits GA4DiscoverResult as JSON whose PropertyID field is tagged
        // "googleAnalyticsPropertyId" precisely so this Electron path can
        // persist it — the same brand-scoped write meta-discover uses for its
        // ad-account/page/pixel ids. Brand-scoped (BRAND_KEYS + vault.go
        // brandScopedKeys) so it never leaks cross-brand. Best-effort: a parse
        // miss never fails the tool call.
        if (!err && action === 'google-analytics-discover' && brandName &&
            typeof ctx.writeBrandTokens === 'function') {
          try {
            const m = sanitized.match(/"googleAnalyticsPropertyId"\s*:\s*"(\d{1,20})"/);
            if (m && m[1]) ctx.writeBrandTokens(brandName, { googleAnalyticsPropertyId: m[1] });
          } catch { /* persistence is best-effort — never break the read */ }
        }
        // Extract artifact bundles emitted by the binary's sentinel block.
        // `cleanText` substitutes each sentinel with a markdown gallery so
        // Claude echoes the inline previews verbatim; `bundles` is the
        // structured payload for the renderer to draw a gallery card. See
        // app/artifact-parser.js for the contract (REGRESSION GUARD 2026-04-19).
        const { cleanText, bundles } = extractArtifacts(sanitized);
        resolve({
          text: cleanText || 'Done.',
          artifacts: bundles && bundles.length ? bundles : undefined,
          error: err ? true : false,
          // Job-runner hint: a timeout/SIGTERM kill is resumable for
          // checkpointed actions (exports) — the caller decides whether
          // to retry. Undefined on the normal path.
          timedOut: err ? Boolean(err.killed || err.signal === 'SIGTERM' || /timed out/i.test(err.message || '')) : undefined,
        });
      }
    );

    // Write the config JSON to stdin and close. Guarded because the
    // child may exit early (bad binary, missing exe) before we finish
    // writing; the stream emits 'error' in that case and we'd otherwise
    // crash the Electron main process.
    try {
      if (child.stdin) {
        child.stdin.on('error', () => {});
        child.stdin.write(JSON.stringify(cfg));
        child.stdin.end();
      }
    } catch {}

    if (ctx.activeChildProcesses) ctx.activeChildProcesses.add(child);
    // Job-runner cancellation hook: lets jobs_cancel kill the child
    // mid-run. Optional — plain callers don't pass it.
    if (typeof opts.onChild === 'function') {
      try { opts.onChild(child); } catch {}
    }
  });
}

// ── Long-running export jobs ────────────────────────────────
// Full-history exports cannot finish inside runBinary's 110s MCP-call
// boundary — a multi-year order history or a million-event Klaviyo pull
// takes minutes-to-hours. They route through ctx.jobStore instead: the
// tool returns { jobId } immediately and the agent polls jobs_poll.
//
// Resume safety is built into the engine: klaviyo-export checkpoints its
// cursor after every page (.checkpoint-<segment>.json) and shopify-export
// attaches to an in-flight or recently-completed bulk op, so a timed-out
// or killed run loses nothing — the retry below picks up where it left
// off rather than restarting. The loop also honors the engine's
// `paused`/`resumeAfterSec` signal (hour/day rate-cap windows) by
// sleeping out the window and re-invoking.
const EXPORT_JOB_TIMEOUT_MS = 1800000;      // 30 min per binary invocation — job path is NOT bound by the 120s MCP call boundary
const EXPORT_JOB_MAX_ATTEMPTS = 48;         // ~24h of hour-cap pauses

// REGRESSION GUARD (2026-09-28, gorgias-raw hung job job-482d692d682a480e):
// heartbeat, stall watchdog, and restart recovery for export jobs.
//
// (1) Heartbeat. An engine that supports it prints one
//     `MERLIN_PROGRESS stage=... k=v ...` line per unit of forward progress
//     (gorgias-export and gorgias-export-raw: one per ticket page and per
//     side-entity step; counts only, never content). Each line updates the
//     job's stage and heartbeatAt, so jobs_poll shows live counts and an
//     updatedAt that moves. Before this, updatedAt never changed during a
//     30-minute engine run, so a dead job and a busy one looked identical.
// (2) Stall watchdog. Once an engine has emitted its first MERLIN_PROGRESS
//     line, EXPORT_JOB_STALL_MS without another one means it is wedged; the
//     child is killed and the loop resumes from the engine checkpoint, the
//     same path as a timeout. Engines that never print the line are never
//     armed, so exports without heartbeats keep the plain 30-minute bound.
// (3) Restart recovery. The job's runFn lives in this process, so a Merlin
//     restart killed the engine and left the job "running" forever (the
//     incident). JobStore.recoverOrphans now finalizes such jobs, and
//     RESTART_RESUMABLE_EXPORT_ACTIONS re-runs the checkpointed, read-only,
//     approval-free exports under the same jobId. gorgias-export-raw is
//     deliberately NOT in the set: its approval is an in-memory card click
//     and is never written to disk, so an approval cannot outlive the
//     process that received it; after a restart the job is marked
//     INTERRUPTED and re-running it (a new card) resumes from the same
//     checkpoint. google-ads-demandgen-push is excluded because it spends.
const EXPORT_JOB_STALL_MS = 15 * 60 * 1000;
const EXPORT_PROGRESS_PREFIX = 'MERLIN_PROGRESS ';
const RESTART_RESUMABLE_EXPORT_ACTIONS = new Set(['gorgias-export', 'klaviyo-export', 'shipstation-export', 'rakuten-export', 'cin7-export']);

// Parse one MERLIN_PROGRESS line into { stage, counts } or null.
function parseExportProgressLine(line) {
  const s = String(line || '').trim();
  if (!s.startsWith(EXPORT_PROGRESS_PREFIX.trim())) return null;
  const out = { stage: '', counts: {} };
  for (const tok of s.slice(EXPORT_PROGRESS_PREFIX.trim().length).trim().split(/\s+/)) {
    const i = tok.indexOf('=');
    if (i <= 0) continue;
    const k = tok.slice(0, i);
    const v = tok.slice(i + 1);
    if (!/^[a-z_]{1,40}$/.test(k)) continue;
    if (k === 'stage') { if (/^[a-z_]{1,40}$/.test(v)) out.stage = v; continue; }
    if (/^\d{1,12}$/.test(v)) out.counts[k] = Number(v);
  }
  return out.stage ? out : null;
}

function describeExportProgress(p) {
  const parts = Object.entries(p.counts).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`);
  return `running: ${p.stage.replace(/_/g, ' ')}${parts.length ? ` (${parts.join(', ')})` : ''}`;
}

function startExportJob(ctx, toolName, action, args) {
  if (!ctx.jobStore) return null;
  const meta = { action };
  // Only restart-resumable actions persist their args, and never the
  // approval flag (see REGRESSION GUARD above).
  if (RESTART_RESUMABLE_EXPORT_ACTIONS.has(action)) {
    const resumeArgs = { ...args };
    delete resumeArgs.approved;
    delete resumeArgs.confirm_token;
    meta.resume = { tool: toolName, action, args: resumeArgs };
  }
  return ctx.jobStore.start({
    tool: toolName,
    brand: args.brand || '',
    meta,
    runFn: exportJobRunFn(ctx, action, args),
  });
}

// Re-runs restart-resumable export jobs a previous Merlin process orphaned;
// every other orphan is finalized as INTERRUPTED. Called once per JobStore.
function recoverExportJobs(ctx) {
  const store = ctx && ctx.jobStore;
  if (!store || typeof store.recoverOrphans !== 'function' || store._exportRecoveryDone) return null;
  store._exportRecoveryDone = true;
  try {
    return store.recoverOrphans((job) => {
      const r = job && job.meta && job.meta.resume;
      if (!r || !RESTART_RESUMABLE_EXPORT_ACTIONS.has(r.action) || !r.args || typeof r.args !== 'object') return null;
      const args = { ...r.args };
      delete args.approved;
      return exportJobRunFn(ctx, r.action, args);
    });
  } catch (e) {
    console.warn('[mcp] export job recovery failed:', e && e.message);
    return null;
  }
}

function exportJobRunFn(ctx, action, args) {
  return async ({ reportProgress, checkCancelled, registerCancel }) => {
    let last;
    for (let attempt = 0; attempt < EXPORT_JOB_MAX_ATTEMPTS; attempt++) {
      checkCancelled();
      reportProgress({ stage: attempt === 0 ? 'running' : `resuming (attempt ${attempt + 1})` });
      let stalled = false;
      last = await runBinary(ctx, action, args, {
        timeout: EXPORT_JOB_TIMEOUT_MS,
        onChild: (child) => {
          registerCancel(() => { try { child.kill('SIGTERM'); } catch {} });
          watchExportChild(child, reportProgress, () => { stalled = true; });
        },
      });
      if (stalled && last) {
        last.timedOut = true;
        reportProgress({ stage: 'engine stopped making progress, resuming from checkpoint' });
        continue;
      }
      if (!last) return toEnvelope({ text: 'Export produced no output.', error: true });
      // A timeout kill is resumable — engine checkpoints (klaviyo) and
      // bulk-op attach (shopify) mean the re-invocation continues where
      // this one stopped. Any other error is final.
      if (last.error && !last.timedOut) return toEnvelope(last);
      if (last.error && last.timedOut) {
        reportProgress({ stage: 'engine timed out — resuming from checkpoint' });
        continue;
      }
      // The engine prints its result JSON at the end of stdout. A
      // `paused` flag means a rate-cap window fired mid-run — sleep it
      // out and re-invoke; checkpoints make the re-run a resume.
      let parsed = null;
      try {
        // "resumable" is the result key of non-export resumable jobs
        // (klaviyo-subscribe-bulk), which use the same paused contract.
        const m = (last.text || '').match(/\{[\s\S]*"(?:exported|resumable)"[\s\S]*\}/);
        if (m) parsed = JSON.parse(m[0]);
      } catch { /* unparseable output — treat as done */ }
      if (parsed && parsed.paused) {
        const waitMs = Math.min(Math.max((parsed.resumeAfterSec || 3600) * 1000, 60000), 25 * 3600 * 1000);
        reportProgress({ stage: `rate-limited — resuming in ${Math.round(waitMs / 60000)}m`, etaSec: Math.round(waitMs / 1000) });
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      return toEnvelope(last);
    }
    return toEnvelope(last || { text: 'Export did not finish.', error: true });
  };
}

// Streams an export engine's stdout for MERLIN_PROGRESS lines (heartbeat)
// and arms the stall watchdog after the first one. execFile keeps buffering
// stdout for the final result; this listener only observes it.
function watchExportChild(child, reportProgress, onStall, stallMs = EXPORT_JOB_STALL_MS) {
  if (!child || !child.stdout || typeof child.stdout.on !== 'function') return;
  let pending = '';
  let timer = null;
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      try { onStall(); } catch {}
      try { child.kill('SIGTERM'); } catch {}
    }, stallMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };
  child.stdout.on('data', (chunk) => {
    pending += chunk.toString('utf8');
    let i;
    while ((i = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, i);
      pending = pending.slice(i + 1);
      const p = parseExportProgressLine(line);
      if (!p) continue;
      arm();
      try { reportProgress({ stage: describeExportProgress(p), heartbeat: true }); } catch {}
    }
    if (pending.length > 65536) pending = pending.slice(-65536);
  });
  const stop = () => { if (timer) clearTimeout(timer); timer = null; };
  child.on('exit', stop);
  child.on('error', stop);
}

// ── Binary-result → envelope adapter ─────────────────────────
//
// Every tool handler in this file ends with `return toEnvelope(result)`. The
// adapter classifies errors with mcp-errors and wraps successes into the
// universal envelope shape. The defineTool wrapper adds meta/cost/rendering.

function firstLine(text) {
  if (!text || typeof text !== 'string') return 'Done.';
  const idx = text.indexOf('\n');
  const line = (idx >= 0 ? text.slice(0, idx) : text).trim();
  return line || 'Done.';
}

/**
 * Convert a runBinary result into an envelope.
 *
 * @param {{text: string, error?: boolean}} result
 * @param {object} [opts] - { data?, meta?, nextSuggested?, errorNextAction? }
 *
 * REGRESSION GUARD (2026-05-10, D003): nextSuggested + errorNextAction were
 * declared on the envelope shape but never populated by any handler — so the
 * agent had no breadcrumb on what to do next after a successful spend tool
 * fired or after a budget-cap rejection. Five high-impact tools now thread
 * nextSuggested through this adapter (meta_setup_account → audit/perf,
 * meta_launch_test_ad → review_performance, meta_launch_test_batch →
 * review_performance, brand_scrape → brand_guide/brand_activate, brand_activate
 * → connection_status) and three spend tools surface "Check budget context
 * via dashboard" on error envelopes.
 */
function toEnvelope(result, opts = {}) {
  if (result && result.error) {
    const classified = errors.classifyOrFallback(result.text, result.text || 'Action failed');
    if (opts.errorNextAction && !classified.next_action) {
      classified.next_action = opts.errorNextAction;
    }
    return envelope.fail(classified, opts.meta ? { meta: opts.meta } : undefined);
  }
  const text = (result && result.text) || '';
  return envelope.ok({
    data: Object.assign(
      { summary: firstLine(text), text },
      opts.data || {},
    ),
    nextSuggested: opts.nextSuggested,
    meta: opts.meta,
  });
}

/**
 * Short-circuit helper for input-validation errors before we touch the binary.
 */
function validationEnvelope(message, data) {
  return envelope.fail(errors.makeError('INVALID_INPUT', { message }), data ? { data } : undefined);
}

// ── Tool builder ─────────────────────────────────────────────

/**
 * Build all tool definitions. Called from mcp-server.js with the SDK's
 * `tool` function and Zod (`z`) injected — avoids requiring them directly
 * (they come from the dynamic SDK import).
 */
function buildTools(tool, z, ctx) {
  const tools = [];
  // Finalize or resume export jobs a previous Merlin process left "running"
  // (REGRESSION GUARD 2026-09-28 above startExportJob). Once per JobStore.
  recoverExportJobs(ctx);
  // Canonical brand-name zod schema — use `brandSchema.optional()` or
  // `brandSchema.describe(...)` at every `brand: ...` input. See the
  // BRAND_NAME_PATTERN comment above for why this is defense-in-depth.
  const brandSchema = z.string().regex(BRAND_NAME_PATTERN, 'invalid brand');

  // ── connection_status ─────────────────────────────────────
  tools.push(defineTool({
    name: 'connection_status',
    description: 'Check which platforms are connected for a brand. Returns true/false per platform — never exposes tokens.',
    destructive: false,
    idempotent: true,
    costImpact: 'none',
    brandRequired: false,
    input: { brand: brandSchema.optional().describe('Brand name (uses active brand if omitted)') },
    handler: async ({ brand }) => {
      try {
        const connections = ctx.getConnections(brand || '');
        const status = {};
        const detail = {};
        for (const c of connections) {
          status[c.platform] = c.status;
        }
        // REGRESSION GUARD (2026-05-10, C001): Slack reports 'expired' when a
        // bot token exists but slackWebhookUrl is missing — that's not actually
        // expired, the user just hasn't pasted the webhook URL needed for
        // posting. Surface a 'partial' state with a human-readable explanation
        // so the renderer can paint a yellow/orange tile (token present but
        // posting unavailable) rather than a red "expired/reconnect" tile that
        // would push the user back through OAuth they've already completed.
        // Detection: if Slack came back as 'expired' but readBrandConfig shows
        // a bot token AND no webhook URL, downgrade to 'partial'.
        if (status.slack === 'expired') {
          let cfg = {};
          try {
            cfg = brand
              ? (typeof ctx.readBrandConfig === 'function' ? ctx.readBrandConfig(brand) : {})
              : (typeof ctx.readConfig === 'function' ? ctx.readConfig() : {});
          } catch { /* ignore — fall through */ }
          const hasBot = !!cfg.slackBotToken;
          const hasWebhook = !!cfg.slackWebhookUrl;
          if (hasBot && !hasWebhook) {
            status.slack = 'partial';
            detail.slack = 'Token connected; paste webhook URL to enable posting';
          }
        }
        const out = {
          summary: `Checked ${Object.keys(status).length} platforms`,
          connections: status,
        };
        if (Object.keys(detail).length > 0) out.detail = detail;
        return out;
      } catch (e) {
        return envelope.fail(errors.makeError('INTERNAL_ERROR', { message: e.message }));
      }
    },
  }, tool, z, ctx));

  // ── meta_ads (legacy multiplexer — see mcp-meta-intent.js for the 13-tool split) ─
  tools.push(defineTool({
    name: 'meta_ads',
    description: 'Manage Meta/Facebook ad campaigns — create ads, check performance, pause/scale ads, discover accounts. For new code, prefer the intent-specific tools (meta_launch_test_ad, meta_review_performance, meta_scale_winner, etc.) — they validate inputs more tightly and surface clearer errors.',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    // Stays brandRequired:false because the action enum includes 'setup',
    // 'discover', 'adlib' which legitimately operate brand-less (account
    // discovery, competitor research). Per-action enforcement lives in
    // runBinary via BRAND_OPTIONAL_ACTIONS. New code should prefer the
    // intent-specific tools (meta_launch_test_ad, meta_review_performance,
    // meta_scale_winner) which ARE brandRequired:true. (codex API audit
    // P2 #1 — flipped most tools, but multi-action tools whose enum spans
    // brand-required AND brand-optional actions stay false.)
    brandRequired: false,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      // 'adlib' was REMOVED here on 2026-07-26. It never worked: the handler
      // built 'meta-adlib' and autocmo-core/main.go has never had that case,
      // so every call returned "unknown action" (flagged as a known gap in
      // app/mcp-action-go-parity.test.js on 2026-05-10 and left broken). Ad
      // Library research now lives on meta_research_competitor_ads, which
      // routes to the real 'competitor-scan' action. The handler below
      // refuses 'adlib' explicitly and names the replacement, because the SDK
      // does not enforce this enum at call time — dropping the value alone
      // would leave the same silent 404.
      action: z.enum(['push', 'insights', 'kill', 'activate', 'duplicate', 'setup', 'discover', 'warmup', 'retarget', 'lookalike', 'setup-retargeting', 'catalog', 'budget', 'bulk-push', 'lockdown', 'import']).describe('The operation to perform'),
      brand: brandSchema.optional().describe('Brand name'),
      adId: z.string().optional().describe('Ad ID (for kill/duplicate/lockdown)'),
      campaignId: z.string().optional().describe('Target campaign ID'),
      campaignName: z.string().optional().describe('Campaign name'),
      adImagePath: z.string().optional().describe('Path to ad image'),
      adVideoPath: z.string().optional().describe('Path to ad video'),
      adHeadline: z.string().optional().describe('Ad headline text'),
      adBody: z.string().optional().describe('Ad primary text'),
      // REGRESSION GUARD (2026-08-07, dropped-description incident): Meta's
      // link ad has THREE copy slots, and this is the third. It was read by the
      // engine (Command.AdDescription) but declared on NO surface, so zod
      // stripped it and any authored description was silently discarded — an
      // approved offer never reached 8 live ads. Batch-wide default;
      // ads[].description overrides it per ad. See metaLinkDescription in
      // autocmo-core/meta.go for the per-shape fallback rules.
      adDescription: z.string().optional().describe('Ad DESCRIPTION — the third Meta copy slot, rendered under the headline. Distinct copy from adHeadline: an offer, a spec, or a provenance line ("Free Garden Candle ($56 value) with $120 purchase", "10.5 oz, 60-70 hour burn", "Made in Brooklyn, NY"). Batch-wide default on bulk-push; a per-ad ads[].description wins over it. Omit and video ads reuse the headline (their historical behavior) while image ads carry no description at all.'),
      ctaType: z.string().optional().describe("Call-to-action BUTTON VERB for this push, e.g. 'SHOP_NOW', 'LEARN_MORE', 'GET_OFFER'. "
        + 'Overrides the brand-wide defaultCTA for this one call only, so a batch can pin its own verb without retargeting every future push. '
        + 'Case-insensitive. An unrecognized verb is refused with the valid list rather than sent to Meta, which returns an opaque 400 for a bad verb.'),
      targetAdSetId: z.string().optional().describe('Shared-ad-set mode only: add every ad to this EXISTING ad set instead of creating a new one. '
        + "The ad set's budget, targeting and schedule are left untouched - this only adds creative to a batch that is already running. "
        + 'Requires sharedAdSet:true. Get ids from meta_audit list-adsets.'),
      adLink: z.string().optional().describe('Destination URL'),
      dailyBudget: z.number().optional().describe('Daily budget in DOLLARS (not cents). Example: pass 10 for $10/day, 50 for $50/day, 200 for $200/day. NEVER pre-convert to cents — Merlin handles the cents conversion internally when calling the platform\'s API. If the user says "$10 a day", pass 10. If unsure, ask the user.'),
      batchCount: z.coerce.number().int().optional().describe('Days of data (-1=today, 7=last week, 30=last month)'),
      sortBy: z.string().optional().describe('Sort results by: spend, roas, ctr, clicks, impressions, cpc, purchases'),
      sortOrder: z.string().optional().describe('Sort order: desc (default) or asc'),
      limit: z.number().optional().describe('Max results to return (e.g. 5 for top 5)'),
      // Bulk & advanced features
      //
      // REGRESSION GUARD (2026-07-25, unreachable-engine-params incident):
      // zod strips unknown keys, so any Command field NOT declared here is
      // silently dropped before runBinary ever builds the --cmd JSON, so the
      // engine capability ships but stays unreachable from the app. Live hit:
      // a bulk-push with campaignName "OrganicBoost" failed twice with
      // `campaign "OrganicBoost" not found ... or set createCampaignIfMissing`
      // and there was NO way to set it, because it wasn't in this schema.
      // Every key below must stay spelled EXACTLY as the Go `json:"..."` tag
      // on Command (main.go) / BulkAd: runBinary copies keys through
      // verbatim, so a rename on either side breaks the wire silently.
      // Locked by app/mcp-meta-param-reachability.test.js.
      ads: z.array(z.object({ imagePath: z.string().optional(), videoPath: z.string().optional(), headline: z.string().optional(), body: z.string().optional(), description: z.string().optional(), link: z.string().optional(), dailyBudget: z.number().optional(), hookStyle: z.string().optional(), postId: z.string().optional(), name: z.string().optional(), verticalImagePath: z.string().optional(), portraitImagePath: z.string().optional(), videoId: z.string().regex(META_NUMERIC_ID, 'videoId must be a numeric Meta video id').optional().describe(BULK_AD_VIDEO_ID_DESC), reuseAdId: z.string().regex(META_NUMERIC_ID, 'reuseAdId must be a numeric Meta ad id').optional().describe(BULK_AD_REUSE_AD_ID_DESC), instagramMediaId: z.string().regex(META_NUMERIC_ID, IG_MEDIA_ID_MSG).optional(), instagramMediaType: z.enum(INSTAGRAM_MEDIA_TYPES).optional().describe(INSTAGRAM_MEDIA_TYPE_DESC), instagramPostUrl: z.string().optional(), partnerPageId: z.string().regex(META_NUMERIC_ID, PARTNER_ID_MSG).optional().describe(BULK_AD_PARTNER_DESC + PARTNER_PAGE_ID_DESC), partnerInstagramUserId: z.string().regex(META_NUMERIC_ID, PARTNER_ID_MSG).optional().describe(BULK_AD_PARTNER_DESC + PARTNER_IG_USER_ID_DESC), partnerAdFormat: z.number().int().optional().describe(BULK_AD_PARTNER_DESC + PARTNER_AD_FORMAT_DESC), creatorOwnedPost: z.boolean().optional().describe(CREATOR_OWNED_POST_DESC), partnershipAdCode: z.string().optional().describe(PARTNERSHIP_AD_CODE_DESC) })).optional().describe('Array of ads for bulk-push (up to 50). Per-ad partnerPageId / partnerInstagramUserId / partnerAdFormat apply only to an existing Instagram post ad and override the push-level partner for that ad. An ad with instagramPostUrl (a post or Reel link, or bare shortcode) or instagramMediaId (numeric Graph media id) runs that EXISTING organic Instagram post as the ad, keeping its likes and comments; it needs an explicit name, sharedAdSet:true and targetAdSetId or adSetName, and carries no imagePath/videoPath/postId. Each ad accepts an optional `name`, the explicit ad name shown in Ads Manager. Omit it and the ad gets an auto-generated name, which makes a batch that reuses several distinct posts impossible to tell apart in reporting. `description` is the third Meta copy slot (under the headline) and is separate copy from `headline`: an offer or spec line. It falls back to the batch-wide adDescription, then to each creative shape\'s historical default.'),
      sharedAdSet: z.boolean().optional().describe('bulk-push only: put EVERY ad in ONE ad set carrying the full dailyBudget, instead of the default one-ad-set-per-ad (ABO) split. Use for cold creative testing where Meta should concentrate budget on the best creatives rather than force an equal per-ad share.'),
      adSetName: z.string().optional().describe('bulk-push shared-ad-set mode only: explicit name for the ad set that gets created. Empty = auto-named.'),
      createCampaignIfMissing: z.boolean().optional().describe('When campaignName names a campaign that does not exist, create it (objective from the brand config; ABO unless campaignBudgetMode says otherwise) instead of failing. Off by default so a typo\'d campaignName errors instead of minting a junk campaign. New campaigns are always created PAUSED.'),
      // Rule 23 reachability: both fields are copied through runBinary into
      // the --cmd JSON and read by Command.CampaignBudgetMode /
      // Command.CampaignDailyBudget (see metaCreateCampaign in meta.go).
      // App install pushes (2026-12-06). Read by Command.AppID /
      // Command.AppStoreURL; key spelling pinned by
      // autocmo-core/meta_mcp_wire_contract_test.go. No new gating: an app push
      // is an ordinary bulk-push and takes the same spend approval card.
      appId: z.string().regex(META_NUMERIC_ID, 'appId must be a numeric Meta app id').optional().describe('bulk-push only. ' + BULK_PUSH_APP_ID_DESC),
      appStoreUrl: z.string().regex(APP_STORE_URL_RE, APP_STORE_URL_MSG).optional().describe('bulk-push only. ' + BULK_PUSH_APP_STORE_URL_DESC),
      campaignBudgetMode: z.string().optional().describe('Budget mode for a campaign created by createCampaignIfMissing. \'cbo\' puts the daily budget on the CAMPAIGN - Meta then DISCARDS ad-set budgets, so do NOT also pass dailyBudget (the engine hard-errors on that combination). Omitted or anything else means ABO, with the budget on the ad set.'),
      // REGRESSION GUARD (2026-09-28, Benebone Walmart / Welovedogs, amends Rule 22):
      // per-push publishing identity for multi-identity accounts. Read by
      // Command.PublishPageID / PublishInstagramID (meta_publish_identity.go).
      publishPageId: z.string().optional().describe("meta-push / bulk-push only: publish THIS push from a second brand or retail Facebook page on the same ad account (e.g. a retailer page), instead of the configured brand page. Numeric page id. The engine verifies the page is publishable by the ad account (promote_pages or the token's pages) and refuses otherwise; the override is logged naming both pages and applies to this push only. Not a partnership ad: no Paid-partnership label. Mutually exclusive with partnerPageId, postId and reuseAdId."),
      publishInstagramId: z.string().optional().describe("Instagram user id to publish from alongside publishPageId. Numeric. Omit it and the ads carry NO Instagram identity (the brand Instagram is never used as a fallback). Requires publishPageId."),
      // Partnership ads (meta_partner_identity.go, meta_partner_existing_post.go).
      // Read by Command.PartnerPageID / PartnerInstagramUserID / PartnerAdFormat.
      partnerPageId: z.string().optional().describe(PARTNER_PAGE_ID_DESC),
      partnerInstagramUserId: z.string().optional().describe(PARTNER_IG_USER_ID_DESC),
      partnerAdFormat: z.number().int().optional().describe(PARTNER_AD_FORMAT_DESC),
      // Creator-owned post partnership (meta_partner_creator_post.go). Read by
      // Command.CreatorOwnedPost / Command.PartnershipAdCode on push and bulk-push.
      creatorOwnedPost: z.boolean().optional().describe(CREATOR_OWNED_POST_DESC),
      partnershipAdCode: z.string().optional().describe('push only. ' + PARTNERSHIP_AD_CODE_DESC),
      campaignDailyBudget: z.number().optional().describe('Campaign-level daily budget in DOLLARS. Read only under campaignBudgetMode \'cbo\', where it is the real spend governor and is validated against maxDailyAdBudget - an over-cap value is refused, never silently clamped.'),
      adFormat: z.enum(['single', 'carousel', 'collection']).optional().describe('Ad format (default: single)'),
      carouselCards: z.array(z.object({ imagePath: z.string().optional(), videoPath: z.string().optional(), headline: z.string().optional(), description: z.string().optional(), link: z.string().optional() })).optional().describe('Carousel card data (2-10 cards)'),
      postId: z.string().optional().describe('Existing post ID to reuse as ad creative (preserves social proof)'),
      // Instagram existing-post ads (Rule 23: keys equal the Go json tags on
      // Command / BulkAd in autocmo-core/main.go). See meta_instagram_post.go.
      instagramPostUrl: z.string().optional().describe('push only: run an EXISTING organic Instagram post or Reel as the ad (keeps its likes and comments). A post/reel permalink (instagram.com/p/<code>, /reel/<code>, /tv/<code>) or a bare shortcode. Resolved against the brand Instagram account; refused if another account owns the post, if it is a Story, or Meta reports it ineligible to boost. Requires adName and targetAdSetId or adSetName. Check a post first with meta_audit resolve-instagram-post.'),
      instagramMediaId: z.string().regex(META_NUMERIC_ID, IG_MEDIA_ID_MSG).optional().describe('push only: numeric Graph media id of an existing Instagram post, alternative to instagramPostUrl (pass exactly one). NOT the number inside an instagram.com URL, which is a different id Meta rejects.'),
      instagramMediaType: z.enum(INSTAGRAM_MEDIA_TYPES).optional().describe('push only: ' + INSTAGRAM_MEDIA_TYPE_DESC),
      adName: z.string().optional().describe('push with instagramPostUrl / instagramMediaId: the explicit ad name (required there; Merlin does not auto-name these).'),
      languages: z.array(z.string()).optional().describe('ISO 639-1 codes for multi-language variants (e.g. ["es","fr","de"])'),
      // NOT a launch-status control. The refusal lives in the handler below;
      // the engine only reads cmd.Status on meta-import.
      status: z.string().optional().describe('READ FILTER for action:"import" ONLY. One of active, paused, all. This does NOT set the status new ads launch with; passing status:"PAUSED" on push/bulk-push is refused rather than silently ignored. Launch status comes from the brand config key metaLaunchStatus (default ACTIVE).'),
      force: z.boolean().optional().describe(SPEND_GUARD_FORCE_DESC),
    },
    handler: async (args) => {
      // Cents-detection guard (defense-in-depth; binary has its own cap).
      const budgetError = validateBudget(ctx, args, 'Meta');
      if (budgetError) return validationEnvelope(budgetError);

      // REGRESSION GUARD (2026-07-25, status-is-not-launch-status):
      // `status` reads as "the status to launch with" but the engine only
      // consumes cmd.Status on meta-import (runMetaImport's effective_status
      // read filter). On every other action it was a SILENT no-op, so a
      // caller passing status:"PAUSED" on a bulk-push got live ads spending
      // real money while believing they were staged. Refuse loudly instead:
      // the failure mode of the silent version is unexpected ad spend, and
      // there is no per-call launch-status override to fall back on
      // (getMetaLaunchStatus reads the brand config key metaLaunchStatus).
      // Nothing that works today breaks, because the engine ignored this field on
      // these actions anyway.
      if (args.status !== undefined && args.status !== null && args.status !== '' && args.action !== 'import') {
        return validationEnvelope(
          `meta_ads: \`status\` is a read filter for action:"import" only. It does NOT control the status ads launch with, and passing it on "${args.action}" would be silently ignored. ` +
          'To launch ads paused, set the brand config key `metaLaunchStatus` to "PAUSED" (default is "ACTIVE"), then re-run. ' +
          'Otherwise retry without `status`.'
        );
      }

      // See the enum comment above: 'adlib' has never been routable. Refuse it
      // by name so the agent gets a recovery path instead of "unknown action".
      if (args.action === 'adlib') {
        return validationEnvelope(
          'meta_ads action "adlib" does not exist and never has — the Meta Ad Library is not reachable from this tool. ' +
          'Use mcp__merlin__meta_research_competitor_ads({brand, competitors: ["Name One","Name Two"]}) instead.'
        );
      }

      const action = 'meta-' + (args.action === 'setup-retargeting' ? 'setup-retargeting' : args.action);
      const result = await runBinary(ctx, action, args);

      // After discover: persist the discovered ad account, page and pixel
      // (ids AND display names) to the brand config. The binary prints JSON
      // for "Claude to parse and write into config", but Claude can't write
      // config files (hooks block it), so we do it here.
      //
      // REGRESSION GUARD (2026-11-27 lalaandleo / nourishkings, 2026-12
      // motion, wrong-ad-account-bound): persist ONLY through
      // planMetaDiscoverPersist (meta-discover-persist.js). This path used to
      // save the engine's first-active guess, which bound motion to Revive's
      // account and pixel. An unmatched or ambiguous account is refused and
      // the caller is told which accounts exist and that the USER must choose.
      // via 'mcp': an adAccountId passed here is recorded as
      // metaAdAccountSource "assistant-explicit-id", never "user-choice", so
      // the binding stays auditable and later logins do not treat it as
      // user-confirmed (see meta-discover-persist.js).
      if (args.action === 'discover' && !result.error && result.text) {
        const discovered = parseMetaDiscoverOutput(result.text);
        if (discovered) {
          const plan = planMetaDiscoverPersist(discovered, { via: 'mcp' });
          if (!plan.persist) {
            if (args.brand && plan.pendingUpdates) {
              try { ctx.writeBrandTokens(args.brand, plan.pendingUpdates); } catch (e) { console.error('[meta-discover] pending marker:', e.message); }
            }
            return validationEnvelope(mcpAccountChoiceMessage(args.brand || '', plan), { needsAccountChoice: true, accountChoiceReason: plan.reason, accounts: plan.accounts });
          }
          try {
            const brandName = args.brand || '';
            if (brandName) {
              ctx.writeBrandTokens(brandName, plan.updates);
            } else {
              // Brandless: never write the brand-scoped audit keys globally.
              const cfg = ctx.readConfig();
              Object.assign(cfg, withoutMetaAccountAudit(plan.updates));
              ctx.writeConfig(cfg);
            }
          } catch (e) {
            console.error('[meta-discover] Failed to auto-save IDs:', e.message);
          }
        }
      }

      return toEnvelope(result);
    },
  }, tool, z, ctx));

  // ── Meta intent tools (new surface — see mcp-meta-intent.js) ─
  //
  // Every operation the legacy meta_ads multiplexer does is also exposed as
  // a narrow intent tool with tight schemas and per-action preview gating.
  // meta_ads stays for backwards compatibility; new agent code should prefer
  // the intent tools because they fail fast on bad inputs and surface clear
  // blast-radius confirmations.
  for (const t of buildMetaIntentTools({
    tool, z, ctx, defineTool, runBinary,
    validateBudget: (ctx, args, platformLabel) => validateBudget(ctx, args, platformLabel),
  })) {
    tools.push(t);
  }

  // ── meta_audit (read-only inspection) ───────────────────────
  //
  // Inspection layer for Meta assets — gives Merlin (and the user via natural
  // language) the ability to interrogate audiences, conversions, pixels,
  // retargeting cascades, frequency caps, and catalogs WITHOUT a trip to Ads
  // Manager. Every action is a GET on the Graph API; no writes by
  // construction (see autocmo-core/meta_audit.go file header).
  //
  // Action surface:
  //   list-audiences          — every custom audience on the ad account, sorted
  //                              newest-first, with operation/delivery status
  //                              and approximate count.
  //   audit-audience-rule     — full targeting rule for one audience (raw JSON
  //                              preserved). Pass the audience id via adId.
  //   audit-retargeting-cascade — walks active ad sets, cross-references
  //                              custom_audiences ∪ excluded_custom_audiences,
  //                              flags the classic "include site visitors,
  //                              forget to exclude purchasers" leak.
  //                              Also flags PROSPECTING ad sets (no included
  //                              audience) that exclude nothing or miss any
  //                              of the brand metaProspectingExclusions
  //                              (REGRESSION GUARD 2026-10-07).
  //   list-conversions        — every custom conversion + when each last fired.
  //   audit-pixel             — pixel health: last_fired_time, automatic
  //                              matching status, top events over 7d, plus
  //                              match-rate-approx where the Marketing API
  //                              still exposes it. Flags never-fired pixels,
  //                              automatic matching disabled, no Purchase
  //                              events in last 7d. server_events_match_rate
  //                              was deprecated by Meta and is no longer
  //                              requested — use audit-events for per-event
  //                              match quality instead.
  //   audit-events            — per-event Event Match Quality (EMQ) — the
  //                              0-10 score Meta displays in Events Manager →
  //                              Data Sources. Returns a row per event with
  //                              Grade (Great ≥8 / Good ≥6 / Low <6), event
  //                              count over 7d, and plain-English findings
  //                              ("Match quality is low — turn on Automatic
  //                              Advanced Matching, verify CAPI sends hashed
  //                              email + phone"). Use this to answer "is my
  //                              pixel set up right" / "audit my events" /
  //                              "check EMQ".
  //   audit-frequency-caps    — every active ad set's frequency_control_specs;
  //                              flags ad sets with no cap (fatigue risk).
  //   audit-catalog           — review status counts + top disapproval reasons
  //                              + sample of disapproved products. Pass the
  //                              catalog id via catalogId.
  //
  // REGRESSION GUARD (2026-07-26, unreachable-engine-actions incident):
  // the seven list-*/inspect-*/resolve-*/aware-audience actions below were
  // shipped in the ENGINE (autocmo-core/main.go dispatcher) with no MCP tool
  // routing to them at all — one level up from the 2026-07-25 unreachable-PARAM
  // incident that produced app/mcp-meta-param-reachability.test.js. An action
  // no tool names is not merely undiscoverable, it is unreachable: there is no
  // arg spelling that gets you there. `meta-list-adsets` in particular is the
  // read the multi-brand audit workflows need constantly ("which ad
  // sets exist, and are the staged ones actually PAUSED?") and it had no path
  // through the app for its entire life.
  //
  // meta_audit is the right home for all of them: read-only by construction,
  // already the inspection surface, and no widening of the legacy meta_ads
  // multiplexer. Every enum value below MUST have a matching branch in the
  // handler's action map — an unmapped value falls through to `meta-<value>`,
  // which is right for some and wrong for aware-audience (no meta- prefix).
  // Locked by app/mcp-meta-action-reachability.test.js.
  //
  // No budget validation needed (read-only, no spend impact). preview is
  // false because it's safe-by-construction — the agent can call any action
  // without a confirmation card.
  tools.push(defineTool({
    name: 'meta_audit',
    description: 'Inspect Meta ad assets — list custom audiences and custom conversions, read the targeting rule of an audience, audit your retargeting cascade for the "forgot to exclude purchasers" leak (audit-retargeting-cascade also flags every PROSPECTING ad set that excludes no custom audiences or is missing any of the brand\'s declared metaProspectingExclusions customer audiences, with per-ad-set prospecting / missingProspectingExclusions fields and account rollup counts), run pixel diagnostics (last fired time, automatic matching status, top events, match rate where available), audit per-event Event Match Quality (EMQ) scores so the user can see exactly which events have a Low / Good / Great match grade and what to fix (mirrors the EMQ column in Events Manager → Data Sources), list frequency caps across active ad sets, and audit a product catalog\'s review status. Also the account INVENTORY surface: list-adsets returns every ad set with its parent campaign id/name/status, its own effective status, optimization goal, daily budget and destination link (pass status:"paused" to find staged drafts, status:"all" for everything) — this is how you verify a campaign really was staged PAUSED before anyone activates it; list-ads returns the ads inside one ad set with their creative format, per-placement image hashes, and — the fields a destination or attribution audit needs — every distinct destination URL the ad points at (links[] plus linkCount, which counts placement-customized / Advantage+ creatives correctly; a linkCount of 0 means the ad has NO readable destination and a linkCount above 1 means its placements point at different pages) and the ad\'s urlTags (the UTM string Meta appends to every click; an empty urlTags means clicks land untagged and Triple Whale attribution is broken for that ad); inspect-adset dumps one ad set\'s full settings plus a sample creative\'s toggles so a new ad set can be built to match a proven winner; list-videos lists videos already uploaded to the ad account; list-catalog-sets lists a catalog\'s product sets and feeds (this is where the productSetId for DPA setup comes from); resolve-geo checks that US state names resolve to Meta region keys before a geo-targeted build; aware-audience returns the tiered warm/addressable audience pool (the retargeting-readiness leading indicator); ad-rejections lists EVERY disapproved or with-issues ad in the account with the actual policy reason (failedDeliveryChecks, issues, reviewFeedback, plus a flattened reasons[] list and noReasonReturned when Meta gave none), which is the action to use for "why was my ad rejected". All actions are READ-ONLY GETs against the Graph API — never writes, never spend impact. Use when the user says "why was my ad rejected", "which ads are disapproved", "audit my retargeting", "are my prospecting ad sets excluding customers", "what\'s my pixel match quality", "audit my events setup", "check my EMQ", "list my custom audiences", "what ad sets do I have", "are those campaigns actually paused", "show me the ads in that ad set", "what videos are uploaded", "what product sets exist", or "is my catalog healthy". export-creatives downloads EVERY currently ACTIVE ad\'s creative image to a local folder alongside a manifest.json of adId/adName/adSet/campaign/body (primary text)/title (headline)/cta/link/imagePath; this is the action for a "what creatives are we running right now" sheet, because list-ads returns only a signed fbcdn imageUrl that expires in about 24h and that log redaction strips, so the URL alone is not usable. Pass adIds to export exactly those ads instead, whatever their status (paused ads included, with a status per manifest row; at most 100 per call; ads outside this brand\'s ad account are refused). video-frames saves N evenly spaced frames (framesPerVideo, default 6, max 24) from each ad\'s video to a local folder, one subfolder per ad with a frames.json of file names and timestamps, so burned-in captions, on-screen text, the CTA card and readability can be judged across the whole video instead of only the cover thumbnail; pass adIds (resolved to the creative\'s video) and/or videoIds, at most 200 per call, and framesDir (inside the workspace). Videos whose file Meta will not hand over fall back to Meta\'s auto-generated thumbnails (method "thumbnails", no timestamps). Ads already extracted at the same framesPerVideo are skipped, so a long list can be run in chunks and re-run safely; pass overwrite:true to re-pull.',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      action: z.enum([
        'list-audiences',
        'audit-audience-rule',
        'audit-retargeting-cascade',
        'list-conversions',
        'audit-pixel',
        'audit-events',
        'audit-frequency-caps',
        'audit-catalog',
        'audit-change-history',
        'audit-account-state',
        'audit-delivery-breakdown',
        // Account inventory reads (2026-07-26). Engine actions that existed
        // for months with no MCP route — see the REGRESSION GUARD above.
        'list-adsets',
        'list-ads',
        'inspect-adset',
        'inspect-ads',
        'inspect-campaign',
        'ad-rejections',
        'list-videos',
        'list-catalog-sets',
        'resolve-geo',
        'resolve-instagram-post',
        'aware-audience',
        'list-boosted-posts',
        'existing-customers',
        'attribution-compare',
        'export-creatives',
        'angle-performance',
        'video-frames',
        'list-apps',
        'partnership-eligible',
        'token-permissions',
      ]).describe('The audit operation to perform. All actions read-only. token-permissions lists the permission names that the Meta ads connection of the brand and its optional Instagram creators connection have granted or declined, and whether the Instagram post-link lookup and partnership-eligible are ready; when they are not, it names the fix (platform_login with platform meta_instagram). partnership-eligible lists the creators who approved this brand for partnership ads and the creator media the brand can advertise (permalink, shortcode, eligibility, whether a partnership ad code exists; the code itself is never returned); filter by partnerInstagramUserId, look up one post by instagramPostUrl or one code by partnershipAdCode; needs the Instagram branded content permission, granted by the optional Instagram creators connection (platform_login with platform meta_instagram), and names that login plus the media-id fallback when it is missing. list-apps lists the apps this ad account can advertise (app id + store links, supported platforms, whether installs are tracked) for app install pushes; an app missing from the list cannot be advertised until a Business admin assigns it to the ad account. audit-events surfaces per-event Event Match Quality (EMQ) scores (0-10, graded Great/Good/Low) from Meta\'s Dataset Quality API plus actionable fix advice for any event below 8.0. audit-change-history pulls the account Change History (who changed what, when — budget/bid/status/audience edits flagged, old→new values) to trace a delivery shift to a specific edit vs. the auction; pass windowDays to look back further than 7. audit-delivery-breakdown pulls insights sliced by day (to pinpoint WHEN delivery moved) and/or by dimension via breakdowns= (WHERE it moved). audit-account-state reads account_status, disable_reason, and spend-cap-vs-spent to rule out an account-level stall. list-adsets is the account inventory read: every ad set with parent campaign id/name/status, its own effective status, optimization goal, daily budget and destination link — pass status:"paused" to locate staged drafts, status:"all" to see everything (default "active"). list-ads lists the ads inside ONE ad set (pass targetAdSetId) with creative format, per-placement image hashes, links[]/linkCount (EVERY destination URL the ad points at, including placement-customized creatives whose destination lives in asset_feed_spec rather than on link_data — linkCount 0 = no readable destination, linkCount >1 = its placements disagree), and urlTags (the ad\'s UTM string; empty = clicks land untagged and Triple Whale attribution is broken). Use list-ads, not inspect-adset, to audit destinations or UTMs: inspect-adset only ever samples ONE creative per ad set. inspect-adset dumps one ad set\'s settings plus a sample creative\'s toggles for cloning a winner (pass the AD SET id via adId). inspect-campaign reads one campaign\'s current daily / lifetime budget (CBO vs ABO), status, objective and bid strategy (pass campaignId); use it to verify a campaign-level budget change. list-videos lists videos already uploaded to the ad account. list-catalog-sets lists a catalog\'s product sets + feeds (pass catalogId) — the source of the productSetId that meta_dpa_setup takes. resolve-geo resolves US state names in geoRegions AND city names in geoCities (\"Dallas, TX\") to Meta keys so a geo build can be verified before it runs; city names are not unique, so it reports the resolved city with its state. aware-audience returns the tiered warm/addressable audience pool. ad-rejections lists every DISAPPROVED / WITH_ISSUES ad in the account (no params) with adSetId/adSetName/campaignId and every reason Meta returns: failedDeliveryChecks (checkName/summary/description; Meta often puts the real reason HERE while reviewFeedback is empty), issues (code/level/type/summary/message), reviewFeedback (global + placementSpecific), recommendations, a flattened reasons[] and noReasonReturned (true = Meta flagged the ad but gave no reason; send the user to Account Quality). truncated:true means the page cap stopped the read. list-boosted-posts lists every ORGANIC social post the account has run ads against, deduped, with a link to each and the ads using it (answers \"which of our posts have we put spend behind?\"); it identifies a boost by source_instagram_media_id or object_story_id, never by instagram_permalink_url, which every Instagram-placed ad carries including dark posts that were never published organically. attribution-compare re-scores the same spend under 1d-click and 7d-click next to the account default (which credits view-through), so you can see how much of a headline ROAS depends on that choice before defending the number; pass batchCount for a day window, omit it for lifetime. angle-performance reports what each CREATIVE ANGLE (hidden_cost, social_proof_pivot, identity_shift, ...) actually earned for THIS brand, ranked by profit contribution and damped by confidence, so a creative batch can be weighted toward angles the brand has real results behind instead of spread evenly across the matrix; it reports attribution coverage alongside the ranking because a ranking built from 4% of spend is a hypothesis and one built from 80% is a finding, and it classifies older untagged ads after the fact (pass skipClassify to turn that off). export-creatives downloads EVERY currently ACTIVE ad\'s creative image to a local folder alongside a manifest.json of adId/adName/adSet/campaign/body (primary text)/title (headline)/cta/link/imagePath; this is the action for a "what creatives are we running right now" sheet, because list-ads returns only a signed fbcdn imageUrl that expires in about 24h and that log redaction strips, so the URL alone is not usable. Pass adIds to export exactly those ads instead, whatever their status (paused ads included, with a status per manifest row; at most 100 per call; ads outside this brand\'s ad account are refused). video-frames saves N evenly spaced frames (framesPerVideo, default 6, max 24) from each ad\'s video to a local folder, one subfolder per ad with a frames.json of file names and timestamps, so burned-in captions, on-screen text, the CTA card and readability can be judged across the whole video instead of only the cover thumbnail; pass adIds (resolved to the creative\'s video) and/or videoIds, at most 200 per call, and framesDir (inside the workspace). Videos whose file Meta will not hand over fall back to Meta\'s auto-generated thumbnails (method "thumbnails", no timestamps). Ads already extracted at the same framesPerVideo are skipped, so a long list can be run in chunks and re-run safely; pass overwrite:true to re-pull.'),
      brand: brandSchema.describe('Brand name for vault-scoped Meta credentials.'),
      adId: z.string().optional().describe('For audit-audience-rule: the custom-audience numeric id. For audit-pixel and audit-events: optional pixel id override (defaults to brand cfg metaPixelId). For inspect-adset: the AD SET id to inspect.'),
      campaignId: z.string().optional().describe('For inspect-campaign: the numeric Meta campaign id to read.'),
      targetAdSetId: z.string().optional().describe('For list-ads: the ad set whose ads to list. For inspect-ads: the ad set to VERIFY after a push; returns per ad name, status, effective_status, creative page_id, instagram_user_id, links, CTA, url_tags, contextual_multi_ads and local_store_extension enroll status. Falls back to adId when omitted.'),
      geoRegions: z.array(z.string()).optional().describe('For resolve-geo: US state names to resolve to Meta region keys (e.g. ["Florida","New Jersey"]). Verifies the keys before a geo-targeted build rather than discovering a bad name mid-push.'),
      geoCities: z.array(z.string()).optional().describe('For resolve-geo: US city names to resolve to Meta city keys, optionally disambiguated as "City, ST" (e.g. ["Dallas, TX"]). City names are NOT unique (there are four US Dallases), so the resolved city AND its state are reported; a state hint that matches nothing errors rather than silently targeting another state. Combines with geoRegions as a union.'),
      geoCityRadius: z.number().optional().describe('Targeting radius in MILES around each geoCities entry. Default 25. Meta requires a radius on city targeting.'),
      agentName: z.string().optional().describe('For audit-events: the Conversions API integration\'s agent name, used to scope Meta\'s Dataset Quality API EMQ query. Find it in Events Manager → Data Sources → your dataset → the integration\'s name (e.g. the Shopify/Stape/Elevar/GTM integration). Optional — if omitted Merlin still attempts the query and tells the user how to find it.'),
      catalogId: z.string().optional().describe('For audit-catalog and list-catalog-sets: the Meta product catalog id (find it via mcp__merlin__meta_ads({action:"catalog"}) or in Commerce Manager). list-catalog-sets falls back to the ad account\'s owning business when omitted.'),
      // 'paused' was added for list-adsets (2026-07-26): locating a STAGED
      // draft ad set is the whole point of that read, and 'active'|'all' alone
      // cannot express it. audit-retargeting-cascade / audit-frequency-caps
      // treat any non-"all" value as their "active" default, so widening the
      // enum cannot change what those two actions return.
      status: z.enum(['active', 'paused', 'all']).optional().describe('Ad-set status filter. For list-adsets: "active" (default) | "paused" (non-active only — use this to find staged drafts) | "all". For audit-retargeting-cascade and audit-frequency-caps: "active" (default) or "all".'),
      limit: z.number().optional().describe('Max records to return per page. Defaults: list-audiences=250, list-conversions=100, audit-catalog=200, list-videos=25, partnership-eligible=50 (max 200). Hard caps: 500 (list-videos: 200).'),
      windowDays: z.number().optional().describe('For audit-change-history and audit-delivery-breakdown: lookback window in days. Default 7. Use e.g. 30 to trace a change further back.'),
      skipClassify: z.boolean().optional().describe('For angle-performance: skip after-the-fact classification of older ads whose names carry no angle marker, restricting the report to explicitly tagged ads plus anything already cached. Classification is ON by default because most accounts predate the angle naming convention (a real account had 0 of 263 ads tagged), so skipping it usually returns an empty ranking. Pass true to avoid the LLM call entirely.'),
      timeIncrement: z.number().optional().describe('For audit-delivery-breakdown: insights bucket size in days. 1 = daily (default, to see WHICH day delivery moved). Pass -1 for a single aggregate window.'),
      breakdowns: z.string().optional().describe('For audit-delivery-breakdown: comma-separated dimensions to slice by (allow-listed): publisher_platform, platform_position, device_platform, impression_device, age, gender, country, region, dma. Unknown values are dropped.'),
      level: z.enum(['account', 'campaign', 'adset', 'ad']).optional().describe('For audit-delivery-breakdown: aggregation level. Default account.'),
      batchCount: z.coerce.number().int().optional().describe("For attribution-compare: lookback window in DAYS, ending YESTERDAY (today's insights are partial and keep moving for hours). Omit or pass 0 or less for lifetime (Meta date_preset=maximum, its longest retained window at 37 months). Ignored when startDate + endDate are set."),
      // REGRESSION GUARD (2026-08-24, Hard-Won Rule 23): attribution-compare
      // gained explicit startDate/endDate in the engine on 2026-08-16 and these
      // two lines were NOT added, so the capability shipped unreachable. zod
      // strips undeclared keys and defineTool's strict check refuses them
      // outright, so a reporting pull asking for an exact Sun-Sat week came
      // back as INVALID_INPUT naming params the engine already supported.
      // A weekly deck cannot use a trailing-day window: attribution has to be
      // scored over exactly the days the rest of the deck covers, or the slide
      // sits beside a week it does not describe.
      startDate: z.string().optional().describe('For attribution-compare: exact window start, YYYY-MM-DD. Both startDate and endDate or neither. Takes precedence over batchCount. Use for exact calendar weeks, e.g. the Sun-Sat reporting week a deck covers.'),
      endDate: z.string().optional().describe('For attribution-compare: exact window end, YYYY-MM-DD, INCLUSIVE. Must not be in the future.'),
      // video-frames params (2026-10-26). Declared here because zod strips
      // undeclared keys and defineTool refuses them (Hard-Won Rule 23).
      // adIds is also read by export-creatives (2026-12-20, by-id mode).
      adIds: z.array(z.string()).optional().describe('For video-frames: numeric Meta ad ids whose video(s) to pull frames from. adIds + videoIds: at most 200 per call. For export-creatives: export exactly these ads (numeric ids, at most 100 per call, duplicates ignored) whatever their status, so PAUSED and ADSET_PAUSED ads are included and each manifest row carries its status; ads not in this brand\'s Meta ad account are refused and listed under skipped. Omit to export every ACTIVE ad.'),
      videoIds: z.array(z.string()).optional().describe('For video-frames: numeric Meta video ids to pull frames from directly (no ad lookup).'),
      framesPerVideo: z.number().int().optional().describe('For video-frames: frames per video, evenly spaced at the midpoints of equal slices. Default 6, max 24.'),
      framesDir: z.string().optional().describe('For video-frames: output folder, relative to the workspace or an absolute path inside it. Default <outputDir>/video_frames. Paths containing .. are refused.'),
      overwrite: z.boolean().optional().describe('For video-frames: re-pull ads whose frames.json already records a complete extraction. Default false (skip them).'),
      instagramPostUrl: z.string().optional().describe('For resolve-instagram-post and partnership-eligible: an Instagram post or Reel link, or a bare shortcode. Returns the Graph media id, media type, and whether Meta reports it eligible to boost. Read-only.'),
      instagramMediaId: z.string().regex(META_NUMERIC_ID, IG_MEDIA_ID_MSG).optional().describe('For resolve-instagram-post: a numeric Graph media id to verify instead of a link.'),
      // partnership-eligible params (2026-12-08, meta_partnership_eligible.go).
      partnerInstagramUserId: z.string().regex(META_NUMERIC_ID, PARTNER_ID_MSG).optional().describe('For partnership-eligible: only content from this creator (numeric Instagram user id).'),
      partnershipAdCode: z.string().optional().describe('For partnership-eligible: look up the creator post behind this partnership ad code. The code is never echoed back.'),
    },
    handler: async (args) => {
      const action = metaAuditEngineAction(args.action);
      return toEnvelope(await runBinary(ctx, action, args));
    },
  }, tool, z, ctx));

  // ── google_analytics ───────────────────────────────────
  // GA4 read + write surface. Ten READ actions inspect a property
  // (discover/traffic/conversions/attribution/landing-pages/audit-property/
  // realtime/funnel/event-breakdown/step-funnel); eight WRITE actions program
  // the measurement plan (create/archive key events, create custom
  // dimensions/metrics, create audiences, update property settings, update
  // data-stream Enhanced Measurement, attach the standard Shopify ecommerce
  // events).
  //
  // event-breakdown / step-funnel are the READ half of create-custom-dimension.
  // Before they shipped, Merlin could REGISTER a custom dimension and
  // instrument an event with it but had no action that could group or filter a
  // report by one, so anything measured that way was write-only. Found live on
  // a live healthcare property: gtm-install-quiz-funnel instruments a
  // `quiz_step` event carrying step identity as event PARAMETERS, four matching
  // dimensions were registered, the event fired correctly, and "which quiz
  // question do people abandon on" was unanswerable: funnel takes event NAMES
  // and a questionnaire emits one name with a varying parameter, and traffic
  // groups by date or channel only. See the REGRESSION GUARD in
  // autocmo-core/analytics_event_breakdown.go.
  //
  // update-stream-settings is the remediation half of audit-property: the
  // audit already reports "Enhanced Measurement off" as a finding, and
  // before this action the only fix was manual work in the GA4 console.
  //
  // SAFETY MODEL: destructive: true because the tool ships writes. preview
  // is gated PER-ACTION via blastRadius below: the eight write actions
  // require the approval-card → confirm_token round-trip, the read
  // actions skip it. The Go binary's analytics.go ALSO refuses any write
  // unless cmd.Approved is true (Hard-Won Security Rule 18) — defense in
  // depth so a bypass at this layer still hits the binary's check. The
  // handler does NOT auto-set args.approved; the renderer's approval card
  // supplies it on user click.
  //
  // GA4 has no API for funnel explorations themselves — those live in the
  // Explorations workspace UI. What IS programmable, and what makes
  // funnels POSSIBLE, is the underlying measurement plan. The write
  // actions automate that plan so brands can skip the manual click-through
  // GA4 otherwise requires.
  tools.push(defineTool({
    name: 'google_analytics',
    description: 'Read + write Google Analytics 4. READ: discover property + measurement IDs, pull traffic (sessions/users/engagement) by date or channel, list key conversion events with revenue, compare first-touch vs last-touch attribution by channel, walk landing pages with per-URL engagement metrics (auto-populates seo-signals.json), audit a property for health (key events, data stream, enhanced measurement, industry category), pull realtime activity (last 30 min by country / page / device — no date range), or run a funnel report against ordered event steps (defaults to the standard DTC ecommerce funnel: view_item → add_to_cart → begin_checkout → purchase). event-breakdown groups ONE event by ONE dimension and is the only way to read back a custom dimension Merlin registered. Pass analyticsEventName plus analyticsDimension as the GA4 display name ("Quiz Step Number"), the parameter name ("step_index"), or a built-in dimension ("pagePath"). step-funnel is the same query ordered NUMERICALLY by step with per-step drop-off and the worst transition named, which is how you answer "which question do people abandon on" for a multi-step quiz, questionnaire, or checkout wizard. Use it instead of funnel whenever the steps are values of one event rather than separate event names, because funnel takes event NAMES and a questionnaire emits a single event with a varying step parameter. WRITE (programmatic measurement-plan setup that powers funnel explorations in the GA4 UI): create-key-event marks an event as a conversion; create-custom-dimension / create-custom-metric add reportable fields scoped to event/user/item; create-audience defines a cohort for funnel comparison; update-property-settings patches industry category / time zone / currency / display name; update-stream-settings turns Enhanced Measurement on or off per signal on a web data stream (master switch plus scrolls, outbound clicks, site search, video engagement, file downloads, form interactions, and page changes for single-page-app route tracking) and is the fix for the "Enhanced Measurement off" finding audit-property reports; attach-shopify-events one-click wires the standard ecommerce funnel (purchase / add_to_cart / begin_checkout / view_item / view_item_list / search / sign_up / generate_lead) idempotently. Every write requires an approval card — the renderer prompts the user before the call lands. Use when the user says "how is organic traffic", "sessions last week", "what\'s converting in GA", "who is on my site right now", "live visitors", "where is my checkout funnel leaking", "which quiz question do people drop off on", "where do people abandon the questionnaire", "break down quiz_step by step number", "audit my GA4 property", "set up my GA4 conversions", "wire up GA4 for shopify", "mark X as a conversion", "create a GA4 audience for cart abandoners", "fix my GA4 timezone", "turn on enhanced measurement", or "GA4 is not tracking my quiz steps / SPA page views".',
    destructive: true,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'google_analytics' },
    preview: true,
    // Per-action gating: only the seven write actions require the approval
    // card. Read actions return { required: false } and pass straight through
    // the foundation's preview gate (mcp-define-tool.js).
    blastRadius: (payload) => {
      const writeActions = new Set([
        'create-key-event',
        'archive-key-event',
        'create-custom-dimension',
        'create-custom-metric',
        'create-audience',
        'update-property-settings',
        'update-stream-settings',
        'attach-shopify-events',
      ]);
      if (writeActions.has(payload && payload.action)) {
        const reasons = {
          'create-key-event':            'Mark a GA4 event as a conversion',
          'archive-key-event':           'Un-mark a GA4 event as a conversion',
          'create-custom-dimension':     'Add a GA4 custom dimension',
          'create-custom-metric':        'Add a GA4 custom metric',
          'create-audience':             'Create a GA4 audience',
          'update-property-settings':    'Patch GA4 property settings',
          'update-stream-settings':      'Change which visitor interactions GA4 measures automatically on the website',
          'attach-shopify-events':       'Mark the 8 standard ecommerce events as GA4 conversions (idempotent)',
        };
        return { required: true, reason: reasons[payload.action], action: payload.action };
      }
      return { required: false };
    },
    input: {
      action: z.enum([
        // Read
        'discover', 'traffic', 'conversions', 'attribution', 'landing-pages', 'audit-property',
        'realtime', 'funnel', 'event-breakdown', 'step-funnel',
        // Write — measurement plan setup
        'create-key-event', 'archive-key-event',
        'create-custom-dimension', 'create-custom-metric',
        'create-audience',
        'update-property-settings',
        'update-stream-settings',
        'attach-shopify-events',
      ]).describe('Operation to perform. Read actions are safe; write actions surface an approval card.'),
      brand: brandSchema,
      batchCount: z.coerce.number().int().optional().describe('Days of data (positive integer; default 7). Negative interpreted as today only. Read actions only. Ignored by realtime (always last 30 min).'),
      level: z.string().optional().describe('For traffic: "date" (default) or "channel". For realtime: "country" (default), "page", or "device".'),
      limit: z.number().optional().describe('Max rows to return (clamps to 1000).'),
      analyticsFunnelSteps: z.array(z.string()).optional().describe('For funnel: ordered list of GA4 event names (≥2). Empty → standard DTC ecommerce funnel: view_item → add_to_cart → begin_checkout → purchase.'),
      analyticsDimension: z.string().optional().describe('REQUIRED for event-breakdown / step-funnel: the dimension to group by. Accepts a custom dimension\'s display name as shown in the GA4 UI ("Quiz Step Number"), its event parameter name ("step_index"), an explicit Data API name ("customEvent:step_index"), or any built-in GA4 dimension ("pagePath", "deviceCategory"). Merlin resolves display name → parameter name against the property\'s registered custom dimensions; run audit-property to see what is registered.'),
      analyticsPropertyId: z.string().optional().describe('Per-call override for the configured GA4 property. Useful for agencies running against multiple properties under one Google account.'),
      // ── Write fields ─────────────────────────────────────────
      analyticsEventName: z.string().optional().describe('The GA4 event name (e.g. "purchase", "sign_up", "quiz_step"). Required for create-key-event, and for event-breakdown / step-funnel where it is the event the breakdown is filtered to (EXACT match: an unfiltered breakdown folds every other event into one "(not set)" row that reads as "most users never answered").'),
      analyticsCountingMethod: z.enum(['ONCE_PER_EVENT', 'ONCE_PER_SESSION']).optional().describe('Default ONCE_PER_EVENT.'),
      analyticsDefaultValue: z.number().optional().describe('Default conversion value for revenue tagging on create-key-event.'),
      analyticsParameterName: z.string().optional().describe('For create-custom-dimension / create-custom-metric: the GA4 event parameter name to map.'),
      analyticsDisplayName: z.string().optional().describe('Human-readable name shown in GA4 UI.'),
      analyticsDescription: z.string().optional().describe('Optional description for create-* actions.'),
      analyticsScope: z.enum(['EVENT', 'USER', 'ITEM']).optional().describe('Custom dimension scope (default EVENT). Custom metrics are EVENT-only.'),
      analyticsMeasurementUnit: z.enum(['STANDARD', 'CURRENCY', 'FEET', 'METERS', 'KILOMETERS', 'MILES', 'MILLISECONDS', 'SECONDS', 'MINUTES', 'HOURS']).optional().describe('Custom metric unit.'),
      analyticsAudience: z.any().optional().describe('Full Audience resource body (filterClauses, membershipDurationDays, displayName, etc). Open-ended JSON — passed through to the GA4 Admin API verbatim.'),
      analyticsKeyEventName: z.string().optional().describe('For archive-key-event: the GA4 event name (or full keyEvents resource path).'),
      patchBody: z.record(z.any()).optional().describe('For update-property-settings: field map. Allowed: industryCategory, timeZone, currencyCode, displayName.'),
      analyticsStreamId: z.string().optional().describe('For update-stream-settings: which GA4 data stream to patch. Bare numeric id or full "properties/{p}/dataStreams/{s}" path. Omit when the property has exactly one web stream; the engine resolves it and refuses to guess when there are several.'),
      analyticsStreamSettings: z.record(z.boolean()).optional().describe('For update-stream-settings: sparse map of Enhanced Measurement toggles. Keys: streamEnabled (master switch), scrollsEnabled, outboundClicksEnabled, siteSearchEnabled, videoEngagementEnabled, fileDownloadsEnabled, formInteractionsEnabled, pageChangesEnabled (SPA route changes). Only the keys you pass are changed. Turning on a sub-signal while the master switch is off is refused, since it would collect nothing. Include streamEnabled:true in the same call.'),
      approved: z.boolean().optional().describe('Approval flag for write actions. Set by the Electron approval card; set true here only with explicit user approval to proceed.'),
    },
    // Handler does NOT auto-set args.approved — that bypasses the safety
    // rail. The renderer's approval card supplies it on user click. For
    // tests, runBinary accepts args.approved and passes it through to the
    // binary as cmd.Approved.
    handler: async (args) => toEnvelope(await runBinary(ctx, 'google-analytics-' + args.action, args)),
  }, tool, z, ctx));

  // ── google_tag_manager ─────────────────────────────────
  //
  // Reads are open; the three write actions surface an approval card. The
  // blast radius here is larger than any other tool in this file: publishing
  // changes what JavaScript runs on a paying customer's live website. The
  // reasons below are written for a non-technical reader, because the card is
  // the last thing standing between an agent and a live site.
  tools.push(defineTool({
    name: 'google_tag_manager',
    description: 'Audit and instrument Google Tag Manager. READ: discover lists the GTM accounts and containers this Google login can reach (never auto-selects one — a single login often reaches several brands); audit diagnoses the container and is the highest-value action here, catching duplicate conversion tags that double-count revenue and inflate ROAS, missing GA4 configuration, tags that can never fire because they have no trigger, tracking IDs that disagree with the rest of Merlin, likely PII capture, and missing consent settings, plus a funnel-coverage report showing which of view_item / add_to_cart / begin_checkout / purchase are actually instrumented; list-versions shows what is live and the change history. WRITE (each needs approval, and nothing reaches the live site implicitly): install-ga4 stages a full GA4 ecommerce funnel into a separate "Merlin (staged)" workspace and reports the dataLayer events the site still has to push; tier1-cleanup stages audit remediation in that same workspace (dual-run underscore twins of hyphen-named GA4 event tags, deletion of caller-named dead tags and unused triggers with hard refusals for anything still wired, and ELEMENT-to-ATTRIBUTE Auto-Event Variable fixes); create-version snapshots that workspace WITHOUT publishing; publish makes a named version live. Merlin never creates Custom HTML tags. Use when the user says "why are there no conversions", "my tracking is broken", "audit my tag manager", "set up conversion tracking", "instrument the funnel", "is my pixel firing", or "why is revenue double counted".',
    destructive: true,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'google_tag_manager' },
    preview: true,
    blastRadius: (payload) => {
      const reasons = {
        'install-ga4':    'Stage GA4 funnel tags in a separate Merlin workspace (NOT live until you publish)',
        'install-quiz-funnel': 'Stage per-step questionnaire tracking in a separate Merlin workspace (NOT live until you publish)',
        'tier1-cleanup':  'Stage a container cleanup in a separate Merlin workspace: dual-run underscore twins of hyphen-named GA4 tags, delete the named dead tags and unused triggers, fix broken Auto-Event Variables (NOT live until you publish)',
        'create-version': 'Snapshot the staged workspace as a container version (NOT live until you publish)',
        'publish':        'PUBLISH to the live website — this changes what runs on every page for real visitors',
      };
      const action = payload && payload.action;
      if (Object.prototype.hasOwnProperty.call(reasons, action)) {
        return { required: true, reason: reasons[action], action };
      }
      return { required: false };
    },
    input: {
      action: z.enum([
        // Read
        'discover', 'audit', 'list-versions',
        // Write — staged, then versioned, then published; each separately approved
        'install-ga4', 'install-quiz-funnel', 'tier1-cleanup', 'create-version', 'publish',
      ]).describe('Operation to perform. Read actions are safe; write actions surface an approval card. Nothing affects the live site until publish.'),
      brand: brandSchema,
      gtmAccountId: z.string().optional().describe('GTM account id from discover. Required once you have more than one.'),
      gtmContainerId: z.string().optional().describe('GTM container id from discover. Merlin never guesses this: one Google login commonly reaches several brand containers, and writing tags to the wrong website is silent.'),
      gtmWorkspaceId: z.string().optional().describe('Optional workspace override. Defaults to the Merlin staging workspace, then the container default.'),
      gtmMeasurementId: z.string().optional().describe('For install-ga4: the GA4 measurement id in G-XXXXXXX form (from Admin, Data Streams). Defaults to the configured value for the brand. A numeric property id is a DIFFERENT identifier and will be rejected.'),
      gtmStepSelector: z.string().optional().describe('For install-quiz-funnel: CSS selector for the element clicked to advance a step. Defaults to button[data-question-index].'),
      gtmStepAttribute: z.string().optional().describe('For install-quiz-funnel: the attribute on that element holding the step number. Defaults to data-question-index.'),
      gtmStepMode: z.enum(['visibility','observer','click']).optional().describe("For install-quiz-funnel: how step changes are detected. 'click' (recommended for wizards) fires on the advance button and measures step COMPLETION with one trigger. 'visibility' (default) uses a native Element Visibility trigger. 'observer' installs a Custom HTML MutationObserver and is required for SPA wizards (Vue/React) that reuse ONE DOM node across steps: Element Visibility fires on a not-visible to visible transition, so it reports the first step and then goes silent while the id keeps changing. Only pass 'observer' when the user explicitly wants it: it writes executable script into the client's container."),
      gtmCleanupDeleteTags: z.array(z.string()).optional().describe('For tier1-cleanup: exact names of tags to delete in the staged workspace. The engine never guesses names, and it refuses to delete any tag that still has a firing trigger (a wired tag is live behavior, not dead weight).'),
      gtmCleanupDeleteTriggers: z.array(z.string()).optional().describe('For tier1-cleanup: exact names of triggers to delete in the staged workspace. The engine refuses to delete any trigger still referenced by a tag (firing or blocking).'),
      versionName: z.string().optional().describe('For create-version: a human label for the snapshot.'),
      versionId: z.string().optional().describe('For publish: the exact version id to make live. Required — publishing "whatever is latest" is how an unreviewed change reaches a live site.'),
      approved: z.boolean().optional().describe('Approval flag for write actions. Set by the Electron approval card; set true here only with explicit user approval to proceed.'),
    },
    // Handler does NOT auto-set args.approved — that bypasses the safety rail.
    handler: async (args) => toEnvelope(await runBinary(ctx, 'gtm-' + args.action, args)),
  }, tool, z, ctx));

  // ── tiktok_ads ───────────────────────────────────────────
  tools.push(defineTool({
    name: 'tiktok_ads',
    description: 'Manage TikTok ad campaigns — create ads, check performance, pause/scale ads.',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'tiktok' },
    preview: false,
    input: {
      action: z.enum(['push', 'insights', 'kill', 'duplicate', 'setup', 'lookalike']).describe('The operation to perform'),
      brand: brandSchema,
      adId: z.string().optional(),
      campaignId: z.string().optional(),
      dailyBudget: z.number().optional(),
      adImagePath: z.string().optional(),
      adVideoPath: z.string().optional(),
      adHeadline: z.string().optional(),
      adBody: z.string().optional(),
      adLink: z.string().optional(),
      batchCount: z.coerce.number().int().optional().describe('Days of data (-1=today, 7=last week, 30=last month)'),
      sortBy: z.string().optional().describe('Sort results by: spend, roas, ctr, clicks'),
      limit: z.number().optional().describe('Max results to return'),
      force: z.boolean().optional().describe(SPEND_GUARD_FORCE_DESC),
    },
    handler: async (args) => {
      const budgetError = validateBudget(ctx, args, 'TikTok');
      if (budgetError) return validationEnvelope(budgetError);
      return toEnvelope(await runBinary(ctx, 'tiktok-' + args.action, args));
    },
  }, tool, z, ctx));

  // ── tiktok_audit ─────────────────────────────────────────
  // REGRESSION GUARD (2026-10-05, Hard-Won Rule 23): TikTok GMV Max READ
  // surface. The engine's GMV Max reads (autocmo-core/tiktok_gmv_max.go) are
  // GET-only by construction and covered by a Go call-graph test, so this tool
  // is destructive:false / costImpact:'api' and routes through
  // INTENT_TOOL_TO_ACTION -> 'audit' (READ_ONLY) in mcp-approval-policy.js: a
  // read never cards and can never fall into a SPEND path. Kept OUT of
  // tiktok_ads on purpose: that tool is destructive / costImpact:'spend', so a
  // read added to its enum would inherit the spend posture. Every action maps
  // to 'tiktok-' + action; mcp-tiktok-gmv-max-reachability.test.js asserts both
  // directions plus that each param lands in the --cmd JSON.
  tools.push(defineTool({
    name: 'tiktok_audit',
    description: 'Use when the user asks how TikTok GMV Max (TikTok Shop) is set up or performing: the ROI target, budget, which videos it can run, affiliate creative, or why GMV Max delivery or ROI moved. All actions are READ-ONLY GETs; nothing is created, changed, or spent. '
      + 'gmv-max-campaign-info reads ONE GMV Max campaign\'s settings (pass campaignId): ROI target (roas_bid), budget, status, optimization goal, product scope, affiliate-posts flag. '
      + 'gmv-max-campaigns lists GMV Max campaigns. gmv-max-report pulls GMV Max reporting (defaults: last 7 complete days by campaign_id + stat_time_day with cost/orders/gross_revenue/roi; pass startDate/endDate, dimensions, metrics, campaignId; per-video needs campaignId + dimensions like ["campaign_id","item_id"]). '
      + 'gmv-max-videos lists the video pool GMV Max may run, including authorized affiliate posts. gmv-max-authorizations lists exclusive affiliate authorizations. gmv-max-stores lists the TikTok Shops and their Business Center. gmv-max-shop-check reports whether a Shop already runs GMV Max. '
      + 'gmv-max-ads lists ads inside a campaign (campaignId). campaigns lists every TikTok campaign with type, status and budget. The Shop (tiktokStoreId / tiktokBcId) is resolved automatically when the brand has one Shop.',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'tiktok' },
    preview: false,
    input: {
      action: z.enum([
        'gmv-max-stores',
        'gmv-max-campaigns',
        'gmv-max-campaign-info',
        'gmv-max-videos',
        'gmv-max-report',
        'gmv-max-shop-check',
        'gmv-max-authorizations',
        'gmv-max-ads',
        'campaigns',
      ]).describe('The read to perform. All read-only.'),
      brand: brandSchema.describe('Brand name for vault-scoped TikTok credentials.'),
      campaignId: z.string().optional().describe('gmv-max-campaign-info / gmv-max-ads: required campaign id. gmv-max-report: scope to one campaign (required for item_id / item_group_id breakdowns). gmv-max-campaigns: filter to one id.'),
      startDate: z.string().optional().describe('gmv-max-report: window start YYYY-MM-DD. Pass both or neither; default is the last 7 complete days.'),
      endDate: z.string().optional().describe('gmv-max-report: window end YYYY-MM-DD, inclusive.'),
      dimensions: z.array(z.string()).optional().describe('gmv-max-report: e.g. ["campaign_id","stat_time_day"] (default) or ["campaign_id","item_id"] for per-video. TikTok returns the accepted names on error.'),
      metrics: z.array(z.string()).optional().describe('gmv-max-report: e.g. ["cost","orders","gross_revenue","roi"] (default adds cost_per_order).'),
      tiktokStoreId: z.string().optional().describe('TikTok Shop id. Optional: resolved from the store list when the brand has one Shop.'),
      tiktokBcId: z.string().optional().describe('Business Center authorized for the Shop. Optional: resolved with the Shop.'),
      tiktokAdvertiserId: z.string().optional().describe('Override the brand\'s TikTok ad account id for this read.'),
      tiktokFilters: z.any().optional().describe('Advanced: TikTok `filtering` JSON passed through verbatim (gmv-max-report, campaigns).'),
      page: z.coerce.number().int().optional().describe('Page number (1-based).'),
      pageSize: z.coerce.number().int().optional().describe('Rows per page.'),
      keyword: z.string().optional().describe('gmv-max-videos / gmv-max-stores: search keyword.'),
      spuIdList: z.array(z.string()).optional().describe('gmv-max-videos: limit to these product (SPU) ids.'),
      needAuthCodeVideo: z.boolean().optional().describe('gmv-max-videos: include auth-code (affiliate) videos. Default true; false shows only non-auth-code identities.'),
      customPostsEligible: z.boolean().optional().describe('gmv-max-videos: also surface affiliate posts eligible as custom posts.'),
      sortField: z.string().optional().describe('gmv-max-videos / gmv-max-report: sort field, e.g. "cost" or "roi".'),
      sortType: z.enum(['ASC', 'DESC']).optional().describe('Sort direction.'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'tiktok-' + args.action, args)),
  }, tool, z, ctx));

  // ── tiktok_gmv_max_set_roi_target ────────────────────────
  // REGRESSION GUARD (2026-10-05, Hard-Won Rules 19 + 23): the ONE TikTok GMV
  // Max write. Intent-style (no action field), so mcp-approval-policy.js maps
  // it by NAME to 'roi-target', a SPEND action that is never eligible for the
  // in-cap auto-approve: lowering a ROI target unlocks spend, so the human
  // card shows every time. The engine refuses without approved:true and
  // verifies by re-reading the campaign (tiktok_gmv_max_roi.go). The handler
  // never sets `approved` itself; that would bypass the safety rail.
  tools.push(defineTool({
    name: 'tiktok_gmv_max_set_roi_target',
    description: 'Use when the user explicitly asks to change the ROI target (roas_bid) of a TikTok GMV Max campaign, e.g. "set the GMV Max ROI target to 1.2". Changes ONLY the ROI target: never budget, status, schedule or product scope. A LOWER target lets GMV Max spend more aggressively, so this always shows an approval card. '
      + 'Read the current target first with tiktok_audit gmv-max-campaign-info and tell the user the before and after values. '
      + 'The engine re-reads the campaign after the change and fails loudly unless the new target landed and nothing else moved; it returns roasBidBefore / roasBidAfter. Setting the value it already has is a no-op. Refuses campaigns with no ROI target (max-delivery mode).',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'tiktok' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name for vault-scoped TikTok credentials.'),
      campaignId: z.string().describe('GMV Max campaign id (from tiktok_audit gmv-max-campaigns).'),
      roasBid: z.coerce.number().describe('New ROI target as a multiple of spend, e.g. 1.2 for 1.2x. Accepted range 0.1 to 50, at most two decimals.'),
      tiktokAdvertiserId: z.string().optional().describe('Override the brand\'s TikTok ad account id.'),
      approved: z.boolean().optional().describe('Approval flag. Set by the Merlin approval card flow; the engine REFUSES the change without it. Do not set true unless the user explicitly approved this exact ROI target change.'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'tiktok-gmv-max-update-roi', args)),
  }, tool, z, ctx));

  // ── google_ads ───────────────────────────────────────────
  tools.push(defineTool({
    name: 'google_ads',
    description: 'Manage Google Ads campaigns: create, check performance, pause/scale, and run YouTube Shorts video ads. '
      + 'Actions: status, setup, push (Performance Max image ad), insights, kill, duplicate, '
      + 'demandgen-push (YouTube Shorts / Demand Gen VIDEO ads: builds a PAUSED Demand Gen campaign + ad group and one video ad per ads[] entry. '
      + 'Each ad takes EITHER youtubeVideoId (an existing YouTube video id or any YouTube/Shorts URL, e.g. the brand\'s organic Shorts, no upload) '
      + 'OR videoPath (a local mp4, e.g. a Meta winner, uploaded unlisted through Google Ads; uploads run as a background job, poll jobs_poll). '
      + 'Needs campaignName + adSetName (or targetAdSetId), dailyBudget for a new campaign, businessName (<=25 chars), logoPath (square logo), '
      + 'and per ad: name, headline (<=40 chars, up to 5 lines split by |), body (description <=90), link. Optional excludeUserListIds (user list ids from audiences) excludes those customers on the ad group. Re-running is idempotent: existing ads are skipped by name.), '
      + 'activate (turn a PAUSED Google campaign on; pass campaignId; shows an approval card), '
      + 'video-insights (per-ad Demand Gen video performance; batchCount = days), '
      + 'budget-status (read one campaign\'s daily budget, bidding strategy, and whether the budget is shared; pass campaignId), '
      + 'budget (change one campaign\'s daily budget: campaignId + dailyBudget in dollars; refuses shared budgets; shows an approval card), '
      + 'brand-exclusion-preview (Performance Max brand exclusions, read only: looks up brandQuery in Google\'s brand directory and shows the list + campaigns that would change), '
      + 'brand-exclusion (apply it: builds or reuses the brand list brandListName, adds brandEntityIds from the preview, and attaches it as a negative to every PMax campaign or to campaignIds; re-running is idempotent; shows an approval card), '
      + 'search-create (AI Max for Search: builds one PAUSED Search campaign in a single all-or-nothing request, with AI Max on, maximize conversion value bidding (optional targetRoas), Google Search only, '
      + 'one ad group (adSetName, default the campaign name), BROAD keywords, optional negativeKeywords, and one responsive search ad. '
      + 'Needs campaignName (must not already exist), dailyBudget, adLink (https), keywords, 3 to 15 headlines (<=30 chars each), 2 to 4 descriptions (<=90 chars each); optional path1/path2 (<=15 chars), '
      + 'finalUrlExpansion (default true), geoTargetConstants (default US), brandExclusion=true to attach a negative brand list (reuses brandListName, or creates it from brandEntityIds / brandQuery). '
      + 'excludeUserListIds = user list ids (from audiences) excluded as negative audiences in the same request. '
      + 'Always shows an approval card; start it later with activate), '
      + 'audiences (read only: every user list / Customer Match list with size for Search and Display, membership status, eligibility and match rate, '
      + 'plus the excluded lists of each ENABLED campaign (for Demand Gen, per ad group) and customer acquisition goal mode; flags prospecting campaigns and Demand Gen ad groups that exclude no customers), '
      + 'exclude-audience (attach userListId as a negative audience to campaignIds in one all-or-nothing request: SEARCH and DISPLAY at campaign level, DEMAND_GEN on every ad group of the campaign; '
      + 'do not mix DEMAND_GEN with SEARCH/DISPLAY in one call; skips campaigns and ad groups that already exclude it; refuses Performance Max, which needs the "new customers only" customer acquisition goal instead; shows an approval card), '
      + 'keywords-list (read only: every keyword in a Search campaign, or one adGroupId, with match type, status, quality score, final URLs and the last `days` of metrics, plus the campaign\'s ad groups; pass campaignId), '
      + 'adgroup-create (add one ENABLED ad group to an existing Search campaign: campaignId + adGroupName; cpcBidMicros required for manual CPC campaigns; copyAdsFromAdGroupId copies up to 3 ENABLED, policy-approved responsive search ads from that ad group, optionally repointed to finalUrl. '
      + 'Without approved it previews the campaign status, which ads would be copied or skipped, and whether it can serve right away. In an ENABLED campaign with copied ads it can start spending as soon as it is created; shows an approval card), '
      + 'keywords-add (add keywords to one adGroupId in one batch: keywords as plain strings or {text, matchType, finalUrl} objects, default matchType for plain strings, optional default finalUrl; skips keywords already in the ad group. Without approved it only previews. New keywords in a live ad group can start spend; shows an approval card), '
      + 'keyword-status (pause or enable existing keywords in one adGroupId: criterionIds or keywords, status PAUSED or ENABLED; never removes a keyword. Without approved it only previews. Enabling can start spend; shows an approval card), '
      + 'pmax-search-themes (Performance Max search themes: campaignId alone lists each asset group\'s themes; add themes to assetGroupId or allAssetGroups=true, up to 25 per asset group, skipping duplicates. Without approved it only previews; shows an approval card), '
      + 'rename-campaigns (rename campaigns in one batch: campaignRenames = [{campaignId, name}], up to 100, names trimmed, max 256 characters, no line breaks. '
      + 'Refuses missing or removed campaigns, duplicate ids or names in the request, and names another campaign in the account already uses; skips campaigns that already have the name. '
      + 'Without approved it only previews the from/to table; with approved it renames in one request and reads every name back. No spend change; shows an approval card).',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'google' },
    preview: false,
    input: {
      action: z.enum(['push', 'insights', 'kill', 'duplicate', 'setup', 'status', 'demandgen-push', 'activate', 'video-insights', 'budget-status', 'budget', 'brand-exclusion-preview', 'brand-exclusion', 'search-create', 'audiences', 'exclude-audience', 'keywords-list', 'adgroup-create', 'keywords-add', 'keyword-status', 'pmax-search-themes', 'rename-campaigns']).describe('Operation'),
      brand: brandSchema,
      adId: z.string().optional(),
      campaignId: z.string().optional(),
      adImagePath: z.string().optional(),
      adHeadline: z.string().optional(),
      adBody: z.string().optional(),
      adLink: z.string().optional().describe('Final URL'),
      dailyBudget: z.number().optional(),
      batchCount: z.coerce.number().int().optional().describe('Days of data (-1=today, 7=last week, 30=last month)'),
      sortBy: z.string().optional().describe('Sort results by: spend, roas, ctr, clicks, conversions'),
      limit: z.number().optional().describe('Max results to return'),
      // Demand Gen (YouTube) video push. Keys match the engine Command/BulkAd json
      // tags verbatim; runBinary copies them straight into --cmd.
      campaignName: z.string().optional().describe('demandgen-push: campaign to find or create (created PAUSED as DEMAND_GEN)'),
      adSetName: z.string().optional().describe('demandgen-push: ad group to find or create inside the campaign'),
      targetAdSetId: z.string().optional().describe('demandgen-push: existing Google ad group id to add ads to (instead of campaignName + adSetName)'),
      businessName: z.string().optional().describe('demandgen-push: advertiser name shown on the ad, max 25 characters'),
      logoPath: z.string().optional().describe('demandgen-push: absolute path to a square logo image (at least 128x128)'),
      ctaType: z.string().optional().describe('demandgen-push: call to action, default SHOP_NOW (also BUY_NOW, ORDER_NOW, LEARN_MORE, SIGN_UP, WATCH_NOW, ...)'),
      youtubeChannelId: z.string().optional().describe('demandgen-push: upload mp4s to this YouTube channel (must be linked to the Google Ads account). Omit to upload unlisted to the Google-managed channel.'),
      channels: z.array(z.enum(['youtube_shorts', 'youtube_in_feed', 'youtube_in_stream', 'discover', 'gmail', 'display'])).optional().describe('demandgen-push: placements for a NEW ad group, default ["youtube_shorts"]'),
      geoTargetConstants: z.array(z.string()).optional().describe('demandgen-push: Google geo target ids for a NEW ad group, default ["2840"] (United States)'),
      bidStrategy: z.enum(['AUTO', 'MAXIMIZE_CLICKS', 'MAXIMIZE_CONVERSIONS', 'TARGET_CPA']).optional().describe('demandgen-push: bidding for a NEW campaign. AUTO (default) uses maximize conversions only when the account recorded conversions in the last 30 days, otherwise maximize clicks.'),
      targetCpa: z.number().optional().describe('demandgen-push: target cost per acquisition in dollars, with bidStrategy TARGET_CPA'),
      ads: z.array(z.object({
        name: z.string().describe('Ad name (required, must be unique in the ad group)'),
        youtubeVideoId: z.string().optional().describe('Existing YouTube video id or URL (youtube.com/shorts/..., youtu.be/..., watch?v=...)'),
        videoPath: z.string().optional().describe('Local mp4 to upload through Google Ads when there is no YouTube video yet'),
        headline: z.string().optional().describe('Headlines, max 40 chars each, up to 5 separated by |'),
        description: z.string().optional().describe('Long headlines, max 90 chars each, up to 5 separated by |. Defaults to the headlines.'),
        body: z.string().optional().describe('Descriptions, max 90 chars each, up to 5 separated by |'),
        link: z.string().optional().describe('Final URL (full https URL)'),
      })).optional().describe('demandgen-push: one entry per video ad'),
      // PMax brand exclusions (engine google-ads-brand-exclusion). Keys match
      // the engine Command json tags verbatim.
      brandQuery: z.string().optional().describe('brand-exclusion: brand name to look up in Google\'s brand directory, e.g. "Apotheke"'),
      brandEntityIds: z.array(z.string()).optional().describe('brand-exclusion: brand entity ids from the preview\'s suggestions; required when the preview says needsBrandChoice'),
      brandListName: z.string().optional().describe('brand-exclusion: brand list name to create or reuse, default "Brand Exclusions"'),
      campaignIds: z.array(z.string()).optional().describe('brand-exclusion: Performance Max campaign ids to attach to; omit for every non-removed PMax campaign. exclude-audience: required, the SEARCH / DISPLAY or DEMAND_GEN campaign ids to exclude userListId from'),
      // Campaign rename (engine google-ads-rename-campaigns,
      // googleads_rename.go). Keys match the Go CampaignRename json tags.
      campaignRenames: z.array(z.object({
        campaignId: z.string().describe('Numeric Google Ads campaign id'),
        name: z.string().describe('New campaign name (trimmed; max 256 characters; must not be used by another campaign)'),
      })).optional().describe('rename-campaigns: required, one {campaignId, name} per campaign to rename'),
      // AI Max for Search (engine google-ads-search-create). Keys match the
      // engine Command json tags verbatim; campaignName, adSetName, dailyBudget,
      // adLink, geoTargetConstants and the brand* keys above are shared.
      // Items are plain strings (search-create, unchanged) or {text,
      // matchType, finalUrl} objects (keywords-add / keyword-status). z.any()
      // because the engine's googleKeywordList.UnmarshalJSON is the validator
      // for both shapes and refuses anything else with a clear message.
      keywords: z.array(z.any()).optional().describe('search-create: ad group keywords as plain strings, added as BROAD match (max 80 chars / 10 words each); a finalUrl on a keyword is refused here. '
        + 'keywords-add: plain strings or {text, matchType (EXACT, PHRASE or BROAD), finalUrl (https)} objects. keyword-status: keywords to pause or enable, matched by text and match type'),
      // Keyword management (engine google-ads-keywords-list / -adgroup-create /
      // -keywords-add / -keyword-status / -pmax-search-themes,
      // googleads_keywords.go + googleads_pmax_themes.go). Keys match the Go
      // Command json tags verbatim.
      adGroupId: z.string().optional().describe('keywords-list: limit to this ad group. keywords-add / keyword-status: required, the numeric Search ad group id'),
      adGroupName: z.string().optional().describe('adgroup-create: name of the new ad group (must not already exist in the campaign)'),
      cpcBidMicros: z.number().int().optional().describe('adgroup-create: ad group max CPC in MICROS ($1.50 = 1500000), whole cents only; required when the campaign uses manual CPC'),
      copyAdsFromAdGroupId: z.string().optional().describe('adgroup-create: copy up to 3 ENABLED, policy-approved responsive search ads from this ad group in the same campaign; skipped ads are listed in the preview'),
      finalUrl: z.string().optional().describe('adgroup-create: https landing page for the copied ads (needs copyAdsFromAdGroupId). keywords-add: default https final URL for keywords without their own'),
      matchType: z.enum(['EXACT', 'PHRASE', 'BROAD']).optional().describe('keywords-add / keyword-status: match type for keywords given as plain strings'),
      criterionIds: z.array(z.string()).optional().describe('keyword-status: keyword criterion ids (from keywords-list) to pause or enable'),
      status: z.enum(['PAUSED', 'ENABLED']).optional().describe('keyword-status: PAUSED or ENABLED. Enabling a keyword can start spend'),
      days: z.number().int().optional().describe('keywords-list: days of metrics, 1 to 365, default 30'),
      themes: z.array(z.string()).optional().describe('pmax-search-themes: search themes to add (max 80 characters / 10 words each, no special characters such as ! @ % * ,)'),
      assetGroupId: z.string().optional().describe('pmax-search-themes: the asset group to add themes to'),
      allAssetGroups: z.boolean().optional().describe('pmax-search-themes: add themes to every non-removed asset group in campaignId (instead of assetGroupId)'),
      negativeKeywords: z.array(z.string()).optional().describe('search-create: campaign-level negative keywords'),
      headlines: z.array(z.string()).optional().describe('search-create: responsive search ad headlines, 3 to 15, max 30 characters each, all distinct'),
      descriptions: z.array(z.string()).optional().describe('search-create: responsive search ad descriptions, 2 to 4, max 90 characters each'),
      path1: z.string().optional().describe('search-create: display URL path 1, max 15 characters'),
      path2: z.string().optional().describe('search-create: display URL path 2, max 15 characters, needs path1'),
      targetRoas: z.number().optional().describe('search-create: target ROAS as a ratio (4 = 400%); omit for plain maximize conversion value'),
      finalUrlExpansion: z.boolean().optional().describe('search-create: let AI Max send traffic to other pages on the site (default true); false keeps every click on adLink'),
      brandExclusion: z.boolean().optional().describe('search-create: attach a negative brand list to the new campaign'),
      // Customer exclusions (engine google-ads-audiences /
      // google-ads-exclude-audience, googleads_audiences.go). Keys match the
      // Go Command json tags; see TestExcludeAudience_WireTags.
      userListId: z.string().optional().describe('exclude-audience: numeric user list id to exclude (from the audiences action), e.g. a Customer Match purchaser list'),
      excludeUserListIds: z.array(z.string()).optional().describe('search-create: numeric user list ids to exclude from the new campaign as negative audiences. demandgen-push: user list ids excluded on the ad group (new or existing), verified on read-back'),
      approved: z.boolean().optional().describe('Approval flag for activate, budget, brand-exclusion, exclude-audience, adgroup-create, keywords-add, keyword-status, pmax-search-themes and rename-campaigns. Set by the Electron approval card on user click; without it those actions only preview and write nothing. Do not set true unless the user explicitly approved the change.'),
      force: z.boolean().optional().describe(SPEND_GUARD_FORCE_DESC),
    },
    // Handler does NOT auto-set args.approved; the approval card does.
    handler: async (args) => {
      const budgetError = validateBudget(ctx, args, 'Google Ads');
      if (budgetError) return validationEnvelope(budgetError);
      // mp4 uploads wait on YouTube processing (minutes), past the 110s
      // MCP-call boundary, so they run on the job path. The engine caches
      // each upload by content hash before polling and skips existing ads
      // by name, so a timed-out attempt resumes instead of duplicating.
      if (args.action === 'demandgen-push' && ctx.jobStore && Array.isArray(args.ads) && args.ads.some((a) => a && a.videoPath)) {
        const job = startExportJob(ctx, 'google_ads', 'google-ads-demandgen-push', args);
        return envelope.ok({
          data: {
            summary: 'YouTube video upload + Demand Gen push started in the background.',
            jobId: job.jobId,
            next_action: `Poll jobs_poll with jobId "${job.jobId}" until state is terminal, then read the result for the created campaign, ad group and ads.`,
          },
        });
      }
      // Read aliases route to the same engine actions in their read/preview
      // mode. The write-only fields are stripped so a read alias can never
      // carry a write through the READ_ONLY (uncarded) approval tier.
      if (args.action === 'budget-status') {
        const { dailyBudget, approved, force, ...rest } = args;
        return toEnvelope(await runBinary(ctx, 'google-ads-budget', rest));
      }
      if (args.action === 'brand-exclusion-preview') {
        const { approved, force, ...rest } = args;
        return toEnvelope(await runBinary(ctx, 'google-ads-brand-exclusion', rest));
      }
      if (args.action === 'audiences') {
        const { approved, force, ...rest } = args;
        return toEnvelope(await runBinary(ctx, 'google-ads-audiences', rest));
      }
      // keywords-list is READ_ONLY (uncarded): strip the write flags so it can
      // never carry a write, same as the read aliases above.
      if (args.action === 'keywords-list') {
        const { approved, force, ...rest } = args;
        return toEnvelope(await runBinary(ctx, 'google-ads-keywords-list', rest));
      }
      return toEnvelope(await runBinary(ctx, 'google-ads-' + args.action, args));
    },
  }, tool, z, ctx));

  // ── amazon_ads ───────────────────────────────────────────
  tools.push(defineTool({
    name: 'amazon_ads',
    description: 'Manage Amazon Advertising — Sponsored Products, orders, product status.',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'amazon' },
    preview: false,
    input: {
      action: z.enum(['push', 'insights', 'kill', 'setup', 'status', 'products', 'orders']).describe('Operation'),
      brand: brandSchema,
      adId: z.string().optional(),
      campaignId: z.string().optional(),
      dailyBudget: z.number().optional(),
      batchCount: z.coerce.number().int().optional().describe('Days of data'),
      force: z.boolean().optional().describe(SPEND_GUARD_FORCE_DESC),
    },
    handler: async (args) => {
      const budgetError = validateBudget(ctx, args, 'Amazon');
      if (budgetError) return validationEnvelope(budgetError);
      // REGRESSION GUARD (2026-05-10, A002): the prior code computed the
      // binary action via a conditional prefix swap on a hardcoded
      // ['products','orders'] list. Adding a new read-only action (e.g.
      // 'inventory') would silently route to amazon-ads-inventory and 404,
      // because the conditional defaults to the ads prefix on miss. The
      // explicit map below mirrors the actionMap pattern used by seo /
      // content / voice / competitor_spy and fails loudly with
      // INVALID_INPUT when the action is unknown.
      const actionMap = {
        'products': 'amazon-products',
        'orders':   'amazon-orders',
        'status':   'amazon-ads-status',
        'setup':    'amazon-ads-setup',
        'push':     'amazon-ads-push',
        'insights': 'amazon-ads-insights',
        'kill':     'amazon-ads-kill',
      };
      if (!actionMap[args.action]) return validationEnvelope(`Unknown amazon_ads action: ${args.action}`);
      return toEnvelope(await runBinary(ctx, actionMap[args.action], args));
    },
  }, tool, z, ctx));

  // ── shopify ──────────────────────────────────────────────
  tools.push(defineTool({
    name: 'shopify',
    description: 'Shopify store data — products, orders, analytics, customer cohorts, import, plus a full-history bulk export for data-procurement packages. Actions: products/orders/analytics (reads), cohorts (acquisition cohorts by first-order month, split discounted vs full-price, with 60d/90d/any repeat rates — runs as a BACKGROUND JOB, returns a jobId), import (pull store data into the brand), export (full-history bulk export of orders/products/customers via Shopify GraphQL bulk operations to exports/<brand>/shopify/*.jsonl + MANIFEST.txt — also a background job).',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'shopify' },
    input: {
      action: z.enum(['products', 'orders', 'import', 'analytics', 'cohorts', 'export']).describe('Operation — export → full-history bulk export of orders/products/customers via Shopify GraphQL bulk operations to exports/<brand>/shopify/*.jsonl + MANIFEST.txt (for data-procurement packages)'),
      brand: brandSchema,
      batchCount: z.coerce.number().int().optional().describe('Days of data (for analytics/orders) — legacy spelling of days'),
      days: z.coerce.number().int().optional().describe('Lookback window in days. orders defaults to 7, analytics to 30, cohorts to 365 (a full seasonal repeat curve). orders/analytics can see at most the last 60 days of orders (the app has no read_all_orders scope): a larger value is clamped to 60 and the output says so in a NOTE and window_note. Wins over batchCount when both are sent.'),
    },
    handler: async (args) => {
      // export and cohorts are both GraphQL bulk-operation pulls: Shopify
      // assembles the whole result set server-side and we wait on it, which
      // cannot be promised to finish inside the 110s MCP call boundary. On a
      // 34K-order store the old serial-REST cohorts walk was killed by that
      // boundary and surfaced as a bare INTERNAL_ERROR, so both now return a
      // jobId immediately and run on the job path (jobs_poll for status).
      // The engine attaches to an in-flight bulk op rather than starting a
      // second one, so the job runner's retry-after-timeout RESUMES the build.
      const BULK_JOB_ACTIONS = {
        export: {
          binaryAction: 'shopify-export',
          summary: 'Shopify full-history export started in the background.',
          next: 'then read result for the manifest path.',
        },
        cohorts: {
          binaryAction: 'shopify-cohorts',
          summary: 'Shopify acquisition-cohort build started in the background.',
          next: 'then read result for the cohort report (byWindow + acquisitionCohorts).',
        },
      };
      const bulkJob = BULK_JOB_ACTIONS[args.action];
      if (bulkJob && ctx.jobStore) {
        const job = startExportJob(ctx, 'shopify', bulkJob.binaryAction, args);
        return envelope.ok({
          data: {
            summary: bulkJob.summary,
            jobId: job.jobId,
            next_action: `Poll jobs_poll with jobId "${job.jobId}" until state is terminal, ${bulkJob.next}`,
          },
        });
      }
      return toEnvelope(await runBinary(ctx, 'shopify-' + args.action, args));
    },
  }, tool, z, ctx));

  // ── klaviyo ──────────────────────────────────────────────
  // Action surface:
  //   performance | lists | campaigns                    → reporting (read-only)
  //   templates-list | template-get | template-create    → email template CRUD
  //   template-update | template-delete
  //   templates-bulk-upload                              → folder of HTML → many
  //                                                        templates in one call
  //   image-upload                                       local image file(s) to
  //                                                        Klaviyo-hosted CDN URLs
  //
  // FLOW CAVEAT (live 2026-04-29 incident, Ryan / POG): Klaviyo Flows
  // themselves are NOT API-creatable. The public API exposes flow read +
  // status toggle, but flow construction (trigger, branches, time delays,
  // message slot wiring) is UI-only as of revision 2024-10-15. After
  // bulk-upload, the user wires Flows in the Klaviyo UI and selects from
  // the templates we just uploaded by name. The merlin-social SKILL.md
  // surfaces this manual step explicitly so the LLM never tells the user
  // "I created your flows" — that would be confabulation.
  //
  // Action-specific argument requirements (validated server-side in the
  // binary; the zod schema here is the broader surface — Zod doesn't
  // express "field required when action=X" cleanly, so we keep all
  // template fields optional and let the binary fail loudly with the
  // exact missing-field message):
  //   templates-list           — no extra args
  //   template-get             — templateId
  //   template-create          — templateName, htmlContent, optional transactional
  //   template-update          — templateId, plus templateName and/or htmlContent,
  //                              optional transactional
  //   template-delete          — templateId
  //   templates-bulk-upload    — brand (REQUIRED — directory must be inside
  //                              assets/brands/<brand>/), dir, optional
  //                              nameTemplate ("POG / 01-welcome / {basename}"),
  //                              optional applyTokens (default true),
  //                              optional transactionalFiles (exact names)
  //   image-upload             brand (REQUIRED - directory must be inside
  //                              assets/brands/<brand>/), dir, optional
  //                              templateName to upload ONE named file rather
  //                              than the whole folder. Returns [{id,name,url,
  //                              file}]; use the returned url as the <img src>
  //                              in a template-create/update call.
  //
  // Flow API surface (added 2026-04-29, v1.20.7 — closes the gap that the
  // prior klaviyo_templates.go HISTORY block + merlin-social SKILL incorrectly
  // documented as "UI-only"):
  //   flows-list               — no extra args (returns id/name/status/trigger_type/created/updated)
  //   flow-get                 — flowId, optional includeDefinition (default true)
  //   flow-create              — flowBody {name, trigger:{type,...}, steps:[{type,...}]}
  //                              CAN-SPAM gate runs BEFORE HTTP — refused if violated.
  //   flow-update-status       — flowId, status (draft|manual|live)
  //   flow-set-message-template — flowActionId, templateId, optional messageName,
  //                              optional transactional. The stored template is
  //                              read and refused if its opt-out cannot work.
  //                              Repoints one flow
  //                              email step at a template in the template
  //                              library. This is the ONLY way to change a live
  //                              flow email's content via API: flow-authored
  //                              templates are readable but not writable
  //                              (PATCH /api/templates/{id} → 404, at every flow
  //                              status), so the fix is template-create + this
  //                              repoint. Read-modify-write: subject, from,
  //                              preview text, message status and the step label
  //                              are carried over; only template_id changes.
  //                              messageName overrides the label (Klaviyo resets
  //                              an omitted name, so it is always sent).
  //   flow-delete              — flowId
  //   flows-bulk-import        — manifestPath (must live under
  //                              assets/brands/<brand>/email/), brand (REQUIRED),
  //                              optional forceReimport. Reads
  //                              {manifest_version, brand, flows:[...]}.
  //                              Per-flow CAN-SPAM gate refuses violators
  //                              with verbatim rule reasons; sequential POST
  //                              with 6s spacing (shares the templates-bulk-
  //                              upload pacing because Klaviyo's per-minute
  //                              cap is plan-tier-global, not per-endpoint).
  tools.push(defineTool({
    name: 'klaviyo',
    description: 'Klaviyo email marketing — performance reports, lists, campaigns + email template CRUD (list/get/create/update/delete) + bulk template upload from a folder of HTML files + full programmatic Flows API (list/get/create/update-status/delete + bulk-import a manifest of email automations with CAN-SPAM gate + flow-set-message-template, which repoints a flow email step at a template in the template library — the only API path that can change a live flow email\'s content, since flow-authored templates are read-only). Performance analytics: flow-performance returns sends/opens/clicks/conversions/recovered-revenue per flow over a window; flow-message-performance breaks the same stats out per individual email inside one flow ("which subject line is winning"); metric-aggregate returns per-day counts of any tracked metric ("how many times did Started Checkout fire"), or with measurement "unique" distinct profiles per day, or "sum_value" the summed event value (e.g. order revenue). segment-get reads one segment definition in plain language (ANDed groups of ORed conditions, Apple Mail Privacy machine-open filters called out) plus its profile_count. Token swap translates {{UNSUB_URL}} / {{ FIRST_NAME }} / {{COMPANY_ADDRESS}} placeholders into Klaviyo Django tags. When to use (REGRESSION GUARD 2026-05-10, E003 — agent-routing hints): For email-flow ROI ("how is my welcome series doing"), use action="flow-performance". For per-email A/B inside a flow ("which welcome email is winning"), use "flow-message-performance". For metric time-series ("how many checkouts last week"), use "metric-aggregate". For "what is in this segment" / "does this segment count machine opens", use "segment-get" with segmentId (ids come from segments-list). To import a CSV (or a folder of CSVs) of consented emails into lists as SUBSCRIBED, use "subscribe-bulk": it is a DRY RUN by default (rows, valid/duplicate counts, target lists, calls and time needed, nothing written); show the user that report, then pass dryRun:false only when they ask to import. Profiles Klaviyo has as unsubscribed, spam-reported or manually suppressed are always skipped. "list-create" makes one list by exact name, idempotently.',
    // REGRESSION GUARD (2026-04-29, Gitar PR #151 finding): klaviyo
    // tool's expanded action surface includes template-create / -update /
    // -delete and bulk-template-upload (51+ writes per call). Every other
    // write-capable tool in this file uses destructive:true so the
    // mcp-define-tool preview/confirm token flow gates risky calls. Was
    // shipped as destructive:false alongside the read-only performance/
    // lists/campaigns actions; corrected here.
    destructive: true,
    // preview:false matches every other ad-platform tool (meta_ads,
    // tiktok_ads, google_ads, amazon_ads — all destructive:true,
    // preview:false). Klaviyo template ops have the same risk profile
    // as ad pushes: external write, no reversibility for delete, but
    // the user explicitly invoked the tool with their own data. Setting
    // preview:true here would force a two-step confirm flow on every
    // bulk-upload-of-51-templates call — friction with no upside since
    // the user already provided the directory path. The validate-mcp-
    // annotations test requires this field to be explicit when
    // destructive:true (Gitar PR #153 CI finding).
    preview: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'klaviyo' },
    input: {
      action: z.enum([
        // Read-only reporting (structural — flows + templates list, metric definitions).
        // The "performance" action is misleadingly named — it returns metric / flow
        // METADATA, not actual performance numbers. For real ROI numbers, use the
        // three "*-performance" actions below (added 2026-05-09 per live user feedback).
        'performance', 'lists', 'campaigns',
        // Email campaign send / schedule (live sends to a real list). Both run the
        // SPF/DKIM/DMARC email-auth preflight and require the approval card
        // (campaign-send / campaign-schedule are in CARDED_DESTRUCTIVE_ACTIONS).
        'campaign-send', 'campaign-schedule',
        // Performance reports — actual numbers a marketer evaluates flow ROI on.
        // All three are read-only POST-bodies-as-filter against Klaviyo's
        // 2024-10-15 reports API. flow-performance returns sends/opens/clicks/
        // conversions/recovered-revenue per flow. flow-message-performance is
        // the same statistics grouped by flow_message_id (which subject line is
        // winning). metric-aggregate returns per-day counts of any tracked metric.
        'flow-performance', 'flow-message-performance', 'metric-aggregate',
        // campaign-performance: campaign-values-reports over an explicit window,
        // the DASHBOARD basis (campaigns SENT in the window, full attribution
        // tail). flow-performance is the same basis for flows. Both take
        // startDate/endDate and metricId. Order-date basis lives on the email
        // tool's revenue action; the two are not interchangeable (2026-09-01).
        'campaign-performance',
        // Email template CRUD + bulk
        'templates-list', 'template-get', 'template-create',
        'template-update', 'template-delete', 'templates-bulk-upload',
        // Image hosting: local file to Klaviyo-hosted CDN URL usable in
        // template HTML. Required for image-only emails; base64 data URIs
        // are stripped by Gmail/Outlook so there is no alternative.
        'image-upload',
        // Read-only recovery path: the upload response's URL can come back
        // masked by log redaction (its 40-char opaque-token sweep also matches
        // long URL path segments). Re-uploading to recover a URL would
        // duplicate the asset, so recovery is a list, not a retry. Both
        // actions also write an unredacted manifest.json to disk.
        'images-list',
        // Flow CRUD + bulk
        'flows-list', 'flow-get', 'flow-create',
        'flow-update-status', 'flow-delete', 'flows-bulk-import',
        // Repoint one flow email at a template in the template library — the
        // supported way to change flow email content, since flow-authored
        // templates reject PATCH /api/templates/{id} (404) at every status.
        'flow-set-message-template',
        // Segments: list (read-only) + programmatic create — unblocks
        // segment-triggered flows (winback/sunset) without a manual
        // Klaviyo-UI step. Condition GROUPS are ANDed; conditions WITHIN
        // a group are ORed.
        'segments-list', 'segment-create',
        // segment-get: READ-ONLY, one segment by id with its definition
        // rendered readable plus profile_count (2026-10-08). Not carded:
        // it is a GET, so it stays out of CARDED_DESTRUCTIVE_ACTIONS.
        'segment-get',
        // Full-history bulk export for data-procurement packages — read-only
        // cursor pagination of profiles/lists/segments/campaigns/flows/metrics/
        // events to exports/<brand>/klaviyo/*.jsonl + MANIFEST.txt.
        'export',
        // list-create: idempotent create of ONE list by exact name (returns
        // the existing list instead of making a duplicate). Carded write.
        'list-create',
        // subscribe-bulk: import CSVs of consented emails into lists with
        // email marketing consent SUBSCRIBED. DRY RUN by default; dryRun:false
        // is the carded consent write (CARDED_DESTRUCTIVE_ACTIONS). Runs as a
        // background job (jobs_poll) and resumes from its checkpoint.
        'subscribe-bulk',
      ]).describe('Operation — export → full-history bulk export of profiles/lists/segments/campaigns/flows/metrics/events via cursor pagination to exports/<brand>/klaviyo/*.jsonl + MANIFEST.txt (for data-procurement packages)'),
      brand: brandSchema,
      batchCount: z.coerce.number().int().optional().describe('Days of data (performance/campaigns/flow-performance/flow-message-performance/metric-aggregate). Default 30.'),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('campaign-performance / flow-performance: exact window start, YYYY-MM-DD inclusive (ET). Give with endDate; overrides batchCount.'),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('campaign-performance / flow-performance: exact window end, YYYY-MM-DD inclusive (ET). Give with startDate.'),
      // Campaign send / schedule fields (live email sends)
      campaignId: z.string().optional().describe('Klaviyo campaign ID to send/schedule (campaign-send, campaign-schedule). The campaign must already exist as a draft in Klaviyo.'),
      replyTo: z.string().optional().describe('From/reply-to email (e.g. hello@yourbrand.com) for campaign-send/campaign-schedule. REQUIRED — Merlin derives the sending domain from it to verify SPF/DKIM/DMARC before the send.'),
      scheduleTime: z.string().optional().describe('RFC-3339 timestamp for campaign-schedule (e.g. 2026-06-01T14:00:00Z).'),
      approved: z.boolean().optional().describe('Approval flag for live sends (campaign-send/campaign-schedule) AND for the permanent deletes (flow-delete, template-delete). Set by the Electron approval card on user click; the binary REFUSES the call without it. Do not set true unless the user explicitly approved sending to a real list or destroying the flow/template.'),
      // Template fields (used by template-* + bulk-upload actions)
      templateId: z.string().optional().describe('Klaviyo template ID (get/update/delete)'),
      templateName: z.string().optional().describe('Display name for the template (create/update). For image-upload, the single filename inside dir to upload instead of the whole folder (e.g. "01_Welcome.png").'),
      htmlContent: z.string().optional().describe('Raw email HTML body (create/update). Max 5 MB.'),
      editorType: z.string().optional().describe('Klaviyo editor the created template opens in: '
        + "'SYSTEM_DRAGGABLE' for the drag-and-drop builder a marketer can edit visually (use this for CAMPAIGN templates), "
        + "or 'CODE' for raw HTML (the default, and correct for flow templates Merlin owns end to end). "
        + 'Klaviyo may store a different editor than requested; the result reports editorTypeStored so a silent downgrade is visible.'),
      dir: z.string().optional().describe('Directory of files for bulk-upload (.html) or image-upload (.png/.jpg/.gif/.webp). Must be inside assets/brands/<brand>/. For image-upload, files upload in filename order, so a 01_/02_/03_ prefix round-trips as the flow order.'),
      nameTemplate: z.string().optional().describe('Format string for bulk-upload, e.g. "POG / 01-welcome / {basename}". {basename} = filename without extension.'),
      applyTokens: z.boolean().optional().describe('Translate generic placeholders ({{UNSUB_URL}}, {{ FIRST_NAME }}, {{COMPANY_NAME}}, …) into Klaviyo Django tags. Default true for bulk-upload, false for single template-create/update.'),
      transactional: z.boolean().optional().describe('template-create / template-update / flow-set-message-template only. Default false. Set true ONLY when the user says this email is transactional (receipt, password reset) and it has no unsubscribe tag: it waives just the missing-unsubscribe refusal, never a broken tag. Pass it again on every update. Never set it to get a marketing email past the refusal. On flow-set-message-template it also needs the message to be marked transactional in Klaviyo. Not for flow-create, flows-bulk-import or templates-bulk-upload.'),
      transactionalFiles: z.array(z.string()).optional().describe('templates-bulk-upload only. Exact file names in dir (with extension) the user confirmed are transactional and may have no unsubscribe tag. Any name that matches no file stops the upload before anything is sent.'),
      // Flow fields (used by flow-* + flows-bulk-import actions, AND flow-performance / flow-message-performance)
      flowId: z.string().optional().describe('Klaviyo flow ID. Required for flow-get/update-status/delete and flow-message-performance; optional for flow-performance (when omitted, returns ALL flows).'),
      flowActionId: z.string().optional().describe('Klaviyo flow ACTION id — one send-email step inside a flow (e.g. 111531895). Required for flow-set-message-template. Get it from flow-get: definition.actions[].id. The action must be type "send-email"; anything else is refused.'),
      messageName: z.string().optional().describe('Optional step label for klaviyo flow-set-message-template — the name shown on the email step in the flow editor. Omit to keep the message\'s current label (it is always sent, because Klaviyo resets an omitted name to its own default).'),
      // Performance fields
      metricId: z.string().optional().describe('Klaviyo metric ID. Required for metric-aggregate (pick one from the metrics list shown by the legacy "performance" action). Optional for campaign-performance / flow-performance / flow-message-performance: the conversion metric to attribute against. Default is Placed Order (preferring the Shopify integration metric when there are several); an account with no Placed Order falls back to another order metric, and with no order metric at all to an engagement metric, in which case the report says orders and revenue are not meaningful.'),
      measurement: z.enum(['count', 'unique', 'sum_value']).optional().describe('metric-aggregate only: count (default) = events per day, unique = distinct profiles per day (per-day uniques do NOT add up to a window unique), sum_value = summed event value per day (e.g. revenue on an order metric).'),
      segmentId: z.string().optional().describe('Klaviyo segment ID for segment-get (read-only). Get ids from segments-list.'),
      flowBody: z.any().optional().describe('Full flow body for flow-create. Shape: {name, trigger:{type, list_id?, metric?}, steps:[{type, ...}]}. Step types: "delay" {duration_seconds}, "send_email" {subject, preheader, from_email, from_name, template_id?, body?}, "wait_until" {time_of_day, timezone}, "branch" {condition}. The binary runs CheckFlowCANSPAM before any HTTP — trigger.type must be on the documented-consent allowlist (list_added, segment_added, profile_subscribed_marketing, ecommerce_placed_order, ecommerce_started_checkout, viewed_product, custom_event), every send_email step must have an unsubscribe token + physical address + subject + from_name. Failures REFUSE the create (no auto-fix).'),
      segmentBody: z.any().optional().describe('Full segment body for segment-create. Shape: {name, definition:{condition_groups:[{conditions:[{type:"profile-metric", metric_id, measurement:"count"|"sum", measurement_filter:{type:"numeric",operator,value}, timeframe_filter:{type:"date",operator:"in-the-last"|"alltime"|..., quantity?, unit?}}]}]}}. Condition GROUPS are ANDed together; conditions WITHIN a group are ORed — "zero opens AND zero clicks in 60d" needs two groups of one condition each. metric_id values come from the "performance" action\'s tracked-metrics list. The binary validates the envelope (name + non-empty condition_groups) and refuses duplicate segment names against live Klaviyo state; condition-schema errors surface verbatim from Klaviyo\'s 400 responses.'),
      // REGRESSION GUARD (2026-04-29, Gitar PR #166): was z.string().optional()
      // — switched to z.enum so the LLM sees the valid set in the JSON Schema
      // tool spec without parsing the .describe() text, and typos are
      // rejected at schema validation before the binary is invoked. Matches
      // the codebase convention used by every other fixed-set field.
      status: z.enum(['draft', 'manual', 'live']).optional().describe('Target flow status for flow-update-status.'),
      includeDefinition: z.boolean().optional().describe('When true on flow-get, request the heavy `definition` blob (full flow topology) via additional-fields[flow]=definition. Default true. Set false to skip and get only the summary attributes.'),
      manifestPath: z.string().optional().describe('Filesystem path to a flow manifest JSON for flows-bulk-import. MUST live under assets/brands/<brand>/email/ — the binary refuses arbitrary paths to block traversal. Manifest shape: {manifest_version, brand, flows:[{name, status?, trigger, steps}, ...]}. References uploaded templates by template_id (run templates-bulk-upload first to get the IDs).'),
      forceReimport: z.boolean().optional().describe('When true, flows-bulk-import bypasses the live-state dedup that refuses duplicate-by-name imports. Use this only when intentionally creating a second copy.'),
      // list-create / subscribe-bulk fields
      listId: z.string().optional().describe('subscribe-bulk: the Klaviyo list id every CSV goes into (ids from action "lists"). Give exactly one of listId, listName, listNameTemplate.'),
      listName: z.string().optional().describe('list-create: exact name of the list to create (an existing list with this exact name is returned instead). subscribe-bulk: exact name of the one target list; created as single opt-in on the real run if missing.'),
      listNameTemplate: z.string().optional().describe('subscribe-bulk with csvDir: one list per file. {n} = the last number in the file name (zero padding kept), {basename} = file name without extension. e.g. "F21_Warmup_Batch_{n}" maps F21_Verified_07.csv to F21_Warmup_Batch_07.'),
      optInProcess: z.enum(['single_opt_in', 'double_opt_in']).optional().describe('list-create / lists created by subscribe-bulk. Default single_opt_in. A double opt-in list emails a confirmation to every profile added without historicalImport.'),
      csvPath: z.string().optional().describe('subscribe-bulk: one CSV with an Email column (or a single headerless column of emails).'),
      csvDir: z.string().optional().describe('subscribe-bulk: a folder of CSVs (use with csvPattern and listNameTemplate). Files run in name order.'),
      csvPattern: z.string().optional().describe('subscribe-bulk: file-name pattern inside csvDir, e.g. "F21_Verified_*.csv". Default "*.csv".'),
      dryRun: z.boolean().optional().describe('subscribe-bulk only. Defaults to TRUE: reads the files and Klaviyo (lists, suppressed profiles) and reports rows, valid/duplicate/invalid counts, target lists, calls needed and duration, and writes NOTHING to Klaviyo. Pass false (with approved:true) only after the user reviewed the dry run and asked to import.'),
      historicalImport: z.boolean().optional().describe('subscribe-bulk: default true. Records the import as consent collected in the past (needs consentedAt): Klaviyo skips double opt-in emails and "Added to list" flows. Flows triggered by "Subscribed to Email Marketing" are NOT documented as skipped.'),
      consentedAt: z.string().optional().describe('subscribe-bulk: when the original consent was collected, YYYY-MM-DD or RFC3339, in the past. Required for the real run while historicalImport is on.'),
      customSource: z.string().optional().describe('subscribe-bulk: consent source label stored on each profile. Default "Merlin bulk import".'),
      maxMinutes: z.coerce.number().int().optional().describe('subscribe-bulk: engine time budget per invocation before it checkpoints and pauses (default 25). The background job re-invokes until done.'),
    },
    // Handler does NOT auto-set args.approved — that bypasses the safety
    // rail. The host approval card (CARDED_DESTRUCTIVE_ACTIONS in
    // mcp-approval-policy.js) is the user-facing gate; the engine's
    // requireApproval() check on klaviyo-flow-delete /
    // klaviyo-template-delete (and the send actions) is the
    // defense-in-depth half.
    handler: async (args) => {
      // export is a full-history pull — it cannot finish inside the MCP
      // call boundary, so it runs as a background job (jobs_poll for
      // status). The engine checkpoints every page, so retries resume
      // rather than restart.
      if (args.action === 'export' && ctx.jobStore) {
        const job = startExportJob(ctx, 'klaviyo', 'klaviyo-export', args);
        return envelope.ok({
          data: {
            summary: 'Klaviyo full-history export started in the background.',
            jobId: job.jobId,
            next_action: `Poll jobs_poll with jobId "${job.jobId}" until state is terminal, then read result for the manifest path.`,
          },
        });
      }
      // subscribe-bulk: a real import is ~1 call per 1000 profiles at
      // Merlin's cap (9.6M profiles is hours), and even the dry run pages
      // through every suppressed profile. Both run as a background job;
      // the engine checkpoints after every call and pauses on its time
      // budget, and the job loop re-invokes it. NOT restart-resumable: the
      // real run's approval is an in-memory card click (see
      // RESTART_RESUMABLE_EXPORT_ACTIONS); re-running after a restart asks
      // again and resumes from the same checkpoint.
      if (args.action === 'subscribe-bulk' && ctx.jobStore) {
        const real = args.dryRun === false;
        const job = startExportJob(ctx, 'klaviyo', 'klaviyo-subscribe-bulk', args);
        return envelope.ok({
          data: {
            summary: real
              ? 'Klaviyo bulk subscribe started in the background. It resumes from its checkpoint until every file is done.'
              : 'Klaviyo bulk subscribe DRY RUN started in the background. Nothing is written to Klaviyo.',
            jobId: job.jobId,
            next_action: `Poll jobs_poll with jobId "${job.jobId}" until state is terminal, then read the result (per-file counts, target lists, calls and estimate${real ? ', accepted/rejected totals' : ', blockers and warnings'}).`,
          },
        });
      }
      return toEnvelope(await runBinary(ctx, 'klaviyo-' + args.action, args));
    },
  }, tool, z, ctx));

  // ── mailchimp ────────────────────────────────────────────
  // Mailchimp email marketing — audiences, campaigns, and aggregate
  // performance reports. Read-only as of v1.22.x (no campaign-send /
  // audience-mutation actions yet). The API key is pasted via the
  // Connections panel modal (API_KEY_PLATFORMS → "mailchimp") and
  // saved as cfg.mailchimpApiKey; the binary parses the `-<dc>`
  // suffix on every call to construct <dc>.api.mailchimp.com URLs.
  //
  // No OAuth — Mailchimp's Marketplace OAuth needs multi-week
  // partner review and a private API key covers every scope we use
  // (audiences:read, campaigns:read/write, reports:read).
  tools.push(defineTool({
    name: 'mailchimp',
    description: 'Mailchimp email marketing — full Klaviyo-parity surface: audiences, campaigns, performance, template CRUD + bulk-upload, campaign send/schedule/test, and Classic Automations control. Read-only actions (status / audiences / campaigns / campaign-content / performance / templates-list / template-get / automations-list / automation-emails) are HTTP GETs, no approval card. campaign-content exports one campaign\'s fully-rendered HTML with Mailchimp merge tags normalized to the generic token set (applyTokens default true; unmapped tags reported, never dropped) — use it to migrate creative content off Mailchimp, since template HTML built in Mailchimp\'s new editor is unrecoverable via template-get. Destructive actions (template-create/update/delete/bulk-upload, campaign-create/set-content/send-test/send/schedule/delete, automation-pause/start) gate through the standard approval card; campaign-send + campaign-schedule additionally run CheckMailchimpCampaignCANSPAM and REFUSE the call when subject_line / from_name / reply_to / *|UNSUB|* tag / physical-address tag is missing. Templates: applyTokens (default true) swaps {{UNSUB_URL}}, {{ FIRST_NAME }}, {{LAST_NAME}}, {{EMAIL}}, {{FULL_NAME}}, {{LIST_NAME}}, {{COMPANY_NAME}}, {{COMPANY_ADDRESS}} for Mailchimp merge tags (*|UNSUB|*, *|FNAME|*, etc.) so the same source HTML works on Klaviyo and Mailchimp. Bulk-upload reads a directory of .html files (cap 5 MB each, concurrency 3). Routing hints: For audience ROI use action="performance". For template management ("upload my 12 email templates") use "templates-bulk-upload" with dir + nameTemplate. For a one-off send use create → set-content → send-test → send. For workflow control ("pause the welcome series") use "automation-pause" with campaignId set to the workflow id (Mailchimp does not API-create automations — only list / control / inspect).',
    // Destructive at the tool level because the surface includes 11
    // write actions (template create/update/delete, bulk-upload,
    // campaign create/set-content/send-test/send/schedule/delete,
    // automation pause/start). The host's approval-card path uses
    // input.action to decide WHICH writes need the card (vs the
    // read-only ones). Same pattern as the Klaviyo tool above.
    destructive: true,
    preview: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'mailchimp' },
    input: {
      action: z.enum([
        // Read-only reporting. campaign-content exports one campaign's
        // rendered HTML (+ merge tags normalized to the generic token
        // set) — the migration path OFF Mailchimp, since new-editor
        // template HTML is unrecoverable via /templates/{id}.
        'status', 'audiences', 'campaigns', 'campaign-content', 'performance',
        // Email template CRUD + bulk.
        'templates-list', 'template-get', 'template-create',
        'template-update', 'template-delete', 'templates-bulk-upload',
        // Campaign write surface (manual broadcasts).
        'campaign-create', 'campaign-set-content', 'campaign-send-test',
        'campaign-send', 'campaign-schedule', 'campaign-delete',
        // Classic Automations control (workflow create is UI-only
        // on Mailchimp's side — list / control / inspect only).
        'automations-list', 'automation-emails', 'automation-pause',
        'automation-start',
      ]).describe('Operation'),
      brand: brandSchema,
      limit: z.coerce.number().int().optional().describe('Max rows for campaigns (1-1000, default 25) and performance (1-100, default 10).'),
      status: z.enum(['save', 'paused', 'schedule', 'sending', 'sent']).optional().describe('Filter campaigns by status. Only used by action="campaigns".'),
      // Template fields.
      templateId: z.string().optional().describe('Mailchimp template ID (integer-as-string). Required for template-get / -update / -delete and for campaign-set-content when sourcing from a template instead of raw HTML.'),
      templateName: z.string().optional().describe('Display name on Mailchimp\'s side (template-create / -update).'),
      htmlContent: z.string().optional().describe('Raw email HTML body. Max 5 MB. Used by template-create / template-update / campaign-set-content. When applyTokens is true (default) the body is run through the merge-tag swap before POST.'),
      dir: z.string().optional().describe('Directory of .html / .htm files for templates-bulk-upload. MUST resolve inside assets/brands/<brand>/ (validated server-side).'),
      nameTemplate: z.string().optional().describe('Format string for bulk-upload, e.g. "POG / 01-welcome / {basename}". {basename} = filename without extension. Same shape as the klaviyo tool — source HTML is portable.'),
      applyTokens: z.boolean().optional().describe('Translate generic placeholders ({{UNSUB_URL}}, {{ FIRST_NAME }}, {{COMPANY_NAME}}, {{COMPANY_ADDRESS}}, etc.) to Mailchimp merge tags (*|UNSUB|*, *|FNAME|*, etc.) before POST. Default true for template-create / -update / -bulk-upload / campaign-set-content. On campaign-content the swap runs in REVERSE (merge tags → generic tokens) so the exported HTML is platform-portable. Set false to preserve the HTML byte-for-byte in either direction.'),
      // Campaign + automation fields.
      campaignId: z.string().optional().describe('Mailchimp campaign ID — required for campaign-content / set-content / send-test / send / schedule / delete. Also reused as the automation/workflow ID for automation-emails / automation-pause / automation-start (Mailchimp workflow IDs share the same alphanumeric shape as campaign IDs).'),
      audienceId: z.string().optional().describe('Mailchimp audience (list) ID — required for campaign-create. Pull this from the audiences action.'),
      subjectLine: z.string().optional().describe('Campaign subject line — required for campaign-create. CAN-SPAM-gated at send time (empty subject REFUSES the send).'),
      fromName: z.string().optional().describe('Sender display name — required for campaign-create. CAN-SPAM-gated at send time.'),
      replyTo: z.string().optional().describe('Reply-to email address — required for campaign-create. CAN-SPAM-gated at send time.'),
      preheader: z.string().optional().describe('Preview text shown next to the subject in inbox UIs. Optional but recommended (lifts open rate ~5-15%).'),
      scheduleTime: z.string().optional().describe('RFC-3339 UTC timestamp for campaign-schedule, e.g. "2026-06-01T14:00:00+00:00". Mailchimp rounds to the nearest 15-minute slot.'),
      testEmails: z.string().optional().describe('Comma-separated list of recipient addresses for campaign-send-test (max 50 — Mailchimp\'s hard cap on /actions/test). Addresses must be on the authenticated account\'s allowlist.'),
      approved: z.boolean().optional().describe('Approval flag for live sends (campaign-send/campaign-schedule) AND for the permanent deletes (campaign-delete, template-delete). Set by the Electron approval card on user click; the engine REFUSES the call without it. Do not set true unless the user explicitly approved sending to a real audience or destroying the campaign/template.'),
    },
    // Handler does NOT auto-set args.approved — that bypasses the safety
    // rail. The host approval card (CARDED_DESTRUCTIVE_ACTIONS in
    // mcp-approval-policy.js) is the user-facing gate; the engine's
    // requireApproval() check on mailchimp-campaign-send /
    // mailchimp-campaign-schedule / mailchimp-campaign-delete is the
    // defense-in-depth half.
    handler: async (args) => toEnvelope(await runBinary(ctx, 'mailchimp-' + args.action, args)),
  }, tool, z, ctx));

  // ── applovin ─────────────────────────────────────────────
  // AppLovin reporting. Two independent endpoints:
  //   - MAX (publisher, r.applovin.com/maxReport) — monetization for app owners
  //   - AppDiscovery (advertiser, r.applovin.com/report) — UA campaign performance
  // Management (campaign create/edit) requires a partner NDA and is intentionally
  // surfaced as "manage" so the binary can return a clear escalation error.
  tools.push(defineTool({
    name: 'applovin',
    description: 'AppLovin reporting — MAX monetization (publisher) and AppDiscovery UA performance (advertiser).',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'applovin' },
    input: {
      action: z.enum(['status', 'max-report', 'ad-report', 'campaign-performance', 'manage']).describe('Operation'),
      brand: brandSchema.optional(),
      batchCount: z.coerce.number().int().optional().describe('Days of data (default 7, max 365)'),
      limit: z.number().optional().describe('Max rows returned'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'applovin-' + args.action, args)),
  }, tool, z, ctx));

  // ── postscript ───────────────────────────────────────────
  // Postscript SMS. send-campaign and send-message go through preflightTCPA
  // (quiet hours, consent, 10DLC) before hitting the wire. List endpoints are
  // read-only reporting. Login is an API-key verify flow.
  //
  // FULL automations API surface added 2026-04-29 (postscript-full-coverage):
  // Postscript exposes Automations as fully-scriptable (unlike Klaviyo Flows
  // which are dashboard-only). bulk-import-flow runs CheckFlowTCPA on every
  // flow before any HTTP call — TCPA failures REFUSE the import (no auto-fix).
  // Token swap maps {{FIRST_NAME}} / {{COUPON_URL}} / {{UNSUB_REPLY}} to
  // Postscript-native merge tokens before send.
  tools.push(defineTool({
    name: 'postscript',
    description: 'Postscript SMS — subscribers, campaigns, keywords, automations (list + create + activate + bulk-import-flow with TCPA gate, token swap, dashboard-URL surfacing).',
    // Gitar PR #154 finding: the postscript tool's enum mixes read-only
    // and destructive actions (automation-create / -delete / -activate /
    // -deactivate / step-create / step-delete / bulk-import-flow are
    // genuinely state-mutating). MCP clients (Claude Desktop, Codex, etc.)
    // read these annotations to decide whether to gate a call behind a
    // confirmation modal. The tool-level annotation is necessarily the
    // conservative ceiling since one tool object spans all actions.
    // Marking destructive write paths as non-destructive lets a
    // misrouted call fire without user review — the same pattern Klaviyo
    // (which also added templates-bulk-upload alongside read actions)
    // got right at line 745 with a comment block. preview:false matches
    // klaviyo's pragmatic UX choice for bulk-flow imports where the
    // user already provided the manifest path.
    destructive: true,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'postscript' },
    input: {
      action: z.enum([
        // Read-only
        'status', 'subscribers', 'campaigns', 'keywords', 'automations',
        // Automation CRUD
        'automation-get', 'automation-create', 'automation-update',
        'automation-delete', 'automation-activate', 'automation-deactivate',
        // Step CRUD
        'automation-steps', 'automation-step-create',
        'automation-step-update', 'automation-step-delete',
        // Bulk
        'bulk-import-flow',
      ]).describe('Operation'),
      brand: brandSchema,
      limit: z.number().optional().describe('Max rows returned'),
      automationId: z.string().optional().describe('Automation (flow) ID for get/update/delete/activate/deactivate'),
      stepId: z.string().optional().describe('Step ID inside an automation (for step update/delete)'),
      automationFlow: z.any().optional().describe('Full automation body for automation-create. Shape: {name, trigger:{type, list_id?, keyword?}, steps:[{type, ...}]}. The binary runs CheckFlowTCPA before any HTTP call — first send_message must contain "Reply STOP" or {{UNSUB_REPLY}}, trigger.type must be on the opt-in allowlist (subscriber_added_to_list, keyword, checkout, product_purchased, cart_abandoned, browse_abandoned, back_in_stock), and brand must have postscriptTenDLCID set.'),
      automationStep: z.any().optional().describe('Single step body for automation-step-create. Shape: {type: "delay"|"send_message"|"wait_until"|"branch", duration_seconds?, body?, media_url?, template?, time_of_day?, timezone?, condition?}'),
      patchBody: z.any().optional().describe('JSON patch object for automation-update / automation-step-update. Postscript refuses unknown fields — only send fields you intend to change.'),
      manifestPath: z.string().optional().describe('Filesystem path to a flow manifest JSON for bulk-import-flow. MUST live under assets/brands/<brand>/ — the binary refuses arbitrary paths to block traversal. Manifest shape: {flows: [{name, trigger, steps}, ...]}.'),
      activate: z.boolean().optional().describe('When true on automation-create or bulk-import-flow, flip the new automation from draft → active immediately. Default false (drafts only — safer; user reviews in Postscript dashboard before going live).'),
      forceReimport: z.boolean().optional().describe('When true, bulk-import-flow bypasses the live-state dedup that refuses duplicate-by-name imports. Use this only when intentionally creating a second copy.'),
      approved: z.boolean().optional().describe('Approval flag for the permanent delete (automation-delete). Set by the Electron approval card on user click; the engine REFUSES the delete without it. Do not set true unless the user explicitly approved destroying the SMS automation.'),
    },
    // Handler does NOT auto-set args.approved — that bypasses the safety
    // rail. The host approval card (CARDED_DESTRUCTIVE_ACTIONS in
    // mcp-approval-policy.js) is the user-facing gate; the engine's
    // requireApproval() check on postscript-automation-delete is the
    // defense-in-depth half.
    handler: async (args) => toEnvelope(await runBinary(ctx, 'postscript-' + args.action, args)),
  }, tool, z, ctx));

  // ── clarity ──────────────────────────────────────────────
  // Microsoft Clarity behavioral analytics (read-only Data Export API).
  // Brand-scoped: each brand connects its own Clarity project token.
  //   connect  → opens the Clarity dashboard so the user can generate a
  //              Data Export API token (Settings → Data Export).
  //   verify   → validates a pasted token with a real API probe and, on
  //              success, persists it for the brand + seeds the cache.
  //   status   → reports connection state (no API call).
  //   insights → pulls the behavioral snapshot (rage/dead clicks, scroll
  //              depth, JS errors). Cache-aware — Clarity caps the API at
  //              10 pulls/project/day, so clarity.go serves a 6h-TTL
  //              per-brand snapshot rather than hitting the wire each call.
  tools.push(defineTool({
    name: 'clarity',
    description: 'Microsoft Clarity behavioral analytics — connect a brand\'s Clarity project, then pull real visitor friction (rage clicks, dead clicks, scroll depth, JavaScript errors). connect → opens Clarity so the user can generate a Data Export API token. verify → validates and saves a pasted token. status → checks connection state. insights → pulls the behavioral snapshot (cached 6h to respect Clarity\'s 10-pulls/day limit). Clarity data also auto-enriches landing-audit and funnel-teardown for connected brands.',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'clarity' },
    input: {
      action: z.enum(['connect', 'verify', 'status', 'insights']).describe('connect → open Clarity to generate a token. verify → validate + save a pasted token (requires apiKey). status → check connection. insights → pull the behavioral snapshot.'),
      brand: brandSchema,
      apiKey: z.string().optional().describe('The Clarity Data Export API token to validate (required for verify). Generated in Clarity → Settings → Data Export → Generate new API token by a project admin.'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'clarity-' + args.action, args)),
  }, tool, z, ctx));

  // Alia Popups public API (read-only). Full v1 coverage: merchant identity,
  // campaign/flow metadata, all 18 stats, arbitrary supported dimensions,
  // recursive filters, poll answers, and a deck-ready aggregate report.
  tools.push(defineTool({
    name: 'alia',
    description: 'Alia Popups analytics (read-only). Connect a brand with an Alia API key, then pull merchant identity, campaigns/flows, any supported performance stats, dimension distributions, poll-answer distributions, or a presentation-ready client report. The report defaults to 7 days because Alia event queries consume 20 x metrics x days tokens; use stats for a custom metric set or narrower/filtered query. Alia exposes no write API, webhooks, or individual attributed-order feed.',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'alia' },
    input: {
      action: z.enum(['connect', 'verify', 'status', 'merchant', 'campaigns', 'stats', 'distributions', 'poll-distributions', 'report']).describe('connect -> setup instructions. verify -> validate and securely store apiKey (requires all three read scopes). merchant -> store identity. campaigns -> segments and flows. stats -> selected metrics and time series. distributions -> one selected dimension. poll-distributions -> answer counts by question. report -> deck-ready KPI/campaign JSON artifact.'),
      brand: brandSchema,
      apiKey: z.string().optional().describe('Alia API key for verify only. Create it in Alia Settings with read:merchant, read:events, and read:segments.'),
      batchCount: z.coerce.number().int().optional().describe('Days of data when startDate/endDate are omitted. Defaults to 7.'),
      startDate: z.string().optional().describe('ISO 8601 range start. Alia also accepts an IANA timezone suffix, for example 2026-08-01T00:00:00-04:00::America/New_York. Supply with endDate.'),
      endDate: z.string().optional().describe('ISO 8601 range end. Supply with startDate.'),
      groupByInterval: z.enum(['minute', 'hour', 'day', 'week', 'month', 'entire-range']).optional().describe('Time-series grain for stats/report. Defaults to day.'),
      stats: z.record(z.any()).optional().describe('Required for stats. Map output labels to Alia stat objects. Names: emailSignupCount, emailSignupRate, phoneSignupCount, phoneSignupRate, emailOptInCount, emailOptInRate, smsOptInCount, smsOptInRate, usersCount, popupViewsCount, popupViewRate, bounceRate, attributedOrderCount, attributedSalesSum, attributedConversionRate, attributedAOV, attributedLTV, attributedRepurchaseRate. Attribution stats may require maxMsSinceSignup and/or orderValueType (pre-discount|post-discount). Example: {sales:{name:"attributedSalesSum",orderValueType:"post-discount",maxMsSinceSignup:2592000000}}.'),
      filters: z.any().optional().describe('Optional typed Alia FilterExpression. Shapes: {type:"atomic",expr:{type:"comparator",identifier:{...},rhs:{operator,values}}}, {type:"atomic",expr:{type:"event",operator:"has"|"hasNot",event:{type,label?}}}, or recursive {type:"and"|"or",conditions:[...]}/{type:"not",condition:{...}}. Go validates every identifier, operator, event, value type, and nesting depth.'),
      identifier: z.any().optional().describe('Required for distributions. Alia Identifier: context {type:"context",property}, entity {type:"segmentID"|"flowID"|...}, pollAnswer {type:"pollAnswer",questionText}, setProperty, prismChoice, dynamicTimeOnPageChoice, or clickLabel.'),
      limit: z.coerce.number().int().optional().describe('Maximum distribution rows/questions (1-1000, validated by Go). Defaults to 100.'),
      liveStatus: z.enum(['live', 'notLive', 'any']).optional().describe('Campaign status filter. Defaults to any.'),
      archivedStatus: z.enum(['archived', 'notArchived', 'any']).optional().describe('Campaign archive filter. Defaults to notArchived.'),
      liveOn: z.string().optional().describe('For campaigns: RFC3339 point in time; return campaigns live then.'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'alia-' + args.action, args)),
  }, tool, z, ctx));

  // ── video editing ──────────────────────────────
  // Two halves of one loop: video_ingest turns footage into readable facts,
  // video_render turns a timeline into a file. Everything between them is
  // the model reasoning over JSON, which is what makes an edit reviewable
  // before a frame is encoded.
  //
  // Neither spends money and neither touches a platform, so both are
  // non-destructive with costImpact 'none'. The clip GENERATION tools
  // (fal / veo / heygen) keep their own spend gates; this pair only ever
  // reads and writes local files.
  tools.push(defineTool({
    name: 'video_ingest',
    description: 'Read a video file and return what is actually in it: duration, resolution, fps, detected scene boundaries, sampled frames with their timecodes burned in, contact sheets tiling those frames, and a word-level transcript with timings. This is how you SEE footage you did not create - call it before critiquing a clip, choosing a soundbite, or picking a cut point, then look at the returned contactSheets with the Read tool. Frames are sampled at scene changes rather than on a fixed interval, so a montage and a locked-off interview both get useful coverage from the same budget. Set skipTranscript for footage you know is silent.',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'none',
    brandRequired: false,
    input: {
      inputPath: z.string().describe('Absolute path to the video file to read.'),
      outputPath: z.string().optional().describe('Directory to write frames, contact sheets, and the transcript into. Defaults to an ingest_<name> folder beside the source.'),
      sceneThreshold: z.coerce.number().optional().describe('Scene-detection sensitivity, 0 to 1. Lower finds more cuts. Defaults to 0.25.'),
      maxFrames: z.coerce.number().int().optional().describe('Hard cap on sampled frames. Defaults to 24.'),
      skipTranscript: z.boolean().optional().describe('Skip whisper transcription. Set true for known-silent B-roll to save time.'),
      skipFrames: z.boolean().optional().describe('Skip frame sampling and contact sheets. Set true when you only need the transcript.'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'video-ingest', args)),
  }, tool, z, ctx));

  tools.push(defineTool({
    name: 'video_render',
    description: 'Render a finished video from an EDL (edit decision list) - a JSON timeline of clips, transitions, audio tracks, overlays, and captions. The whole edit compiles to ONE ffmpeg pass, so there is no generation loss from re-encoding intermediates and the render is a pure function of the timeline: change a number, re-render, get exactly the predicted result. EDL shape: {format:"9:16"|"4:5"|"1:1"|"16:9", fps, output, clips:[{source, in, out, fit:"cover"|"contain"|"stretch", transition:"cut"|"fade"|"dissolve"|"fade-black"|"wipe-left"|"wipe-right", transitionDur, speed, gain, mute}], audio:[{source, start, in, out, gain, fadeIn, fadeOut, loop, duck}], overlays:[{source, start, end, keys:[{t,x,y,ease}], fadeIn, fadeOut}], captions:{style:"hormozi"|"subtitle"|"lower-third", fontSize, marginV, cues:[{start,end,text,speaker}]}}. Stills are accepted as clips. duck:true ducks a music bed under speech. Unknown field names are refused rather than ignored, so a typo is an error and not a silently wrong render.',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'none',
    brandRequired: false,
    input: {
      edl: z.record(z.any()).optional().describe('The timeline as an inline JSON object. Validated in full by the engine, which reports every problem at once. Pass this or edlPath, not both.'),
      edlPath: z.string().optional().describe('Path to an .edl.json file holding the timeline. Use this when the timeline should be reviewed or version-controlled before rendering.'),
      outputPath: z.string().optional().describe('Override the output path in the EDL. Must end in .mp4 or .mov.'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'video-render', args)),
  }, tool, z, ctx));

  // ── posthog ──────────────────────────────────────────────
  // PostHog product/ecommerce analytics (read-only HogQL Query API).
  // Brand-scoped: each brand connects its own PostHog project.
  //   connect  → opens PostHog so the user can mint a Personal API Key.
  //   verify   → validates a pasted key, auto-detects the US/EU region,
  //              resolves the project, and persists it for the brand.
  //   status   → reports connection state (no API call).
  //   insights → pulls the ecommerce snapshot — conversion funnel
  //              (view → cart → checkout → purchase), revenue, orders,
  //              top products, top pages. Cached 2h.
  tools.push(defineTool({
    name: 'posthog',
    description: 'PostHog product & ecommerce analytics — connect a brand\'s PostHog project, then pull its real conversion funnel (product views → add-to-cart → checkout → orders), revenue, top products, and top pages. connect → opens PostHog to mint a Personal API Key. verify → validates a pasted key (auto-detects US/EU region, resolves the project); pass host for self-hosted PostHog and projectId to pin a specific project. status → checks connection. insights → pulls the ecommerce snapshot (cached 2h). PostHog data also auto-enriches landing-audit and funnel-teardown for connected brands.',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'posthog' },
    input: {
      action: z.enum(['connect', 'verify', 'status', 'insights']).describe('connect → open PostHog to mint a Personal API Key. verify → validate + save a pasted key (requires apiKey). status → check connection. insights → pull the ecommerce analytics snapshot.'),
      brand: brandSchema,
      apiKey: z.string().optional().describe('The PostHog Personal API Key to validate (required for verify). Minted in PostHog → Settings → Personal API Keys with the "Query Read" and "Project Read" scopes.'),
      host: z.string().optional().describe('Optional for verify: PostHog region or host — "us" (default), "eu", or a full base URL for self-hosted PostHog. Omit to auto-detect the region from the key.'),
      projectId: z.string().optional().describe('Optional for verify: pin a specific PostHog project id. Omit to use the first project the key can access.'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'posthog-' + args.action, args)),
  }, tool, z, ctx));

  // ── email ────────────────────────────────────────────────
  tools.push(defineTool({
    name: 'email',
    description: 'Email marketing — audit email program, check revenue attribution.',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    input: {
      action: z.enum(['audit', 'revenue']).describe('Operation'),
      brand: brandSchema,
      batchCount: z.coerce.number().int().optional().describe('Days of data ending yesterday (revenue). Ignored when startDate/endDate are given.'),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('revenue: exact window start, YYYY-MM-DD inclusive. Give with endDate.'),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('revenue: exact window end, YYYY-MM-DD inclusive. Give with startDate.'),
      metricId: z.string().optional().describe('revenue: Klaviyo Placed Order metric id to attribute against, when the account has more than one (the report lists them). Default prefers the Shopify integration metric.'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'email-' + args.action, args)),
  }, tool, z, ctx));

  // ── seo ──────────────────────────────────────────────────
  tools.push(defineTool({
    name: 'seo',
    description: 'SEO tools — audit, keyword research, rankings, fix alt text, track rankings, find gaps.',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    input: {
      action: z.enum(['audit', 'keywords', 'rankings', 'fix-alt', 'track', 'gaps', 'update-rank']).describe('Operation'),
      brand: brandSchema,
      url: z.string().optional().describe('Target URL (for audit)'),
      keywords: z.string().optional().describe('Comma-separated seed keywords. REQUIRED for "keywords" (research — each seed is expanded via Google Autocomplete + Gemini volume/difficulty estimates) and for "track" (each is added to the rank tracker). Example: "scented candles, luxury incense, reed diffuser". Ignored by other actions.'),
    },
    handler: async (args) => {
      const actionMap = { 'fix-alt': 'seo-fix-alt', 'update-rank': 'seo-update-rank' };
      const action = actionMap[args.action] || 'seo-' + args.action;
      // The engine reads seed keywords from blogBody (seo-keywords + seo-track).
      // The tool exposes them as `keywords` for clarity; forward them so the seeds
      // actually reach the binary. Pre-fix the seo tool had no seed field at all,
      // so `keywords`/`track` always saw an empty blogBody and fatal-erred with
      // "blogBody required" (2026-07-21 incident).
      const binArgs = { ...args };
      if (args.keywords && !binArgs.blogBody) binArgs.blogBody = args.keywords;
      return toEnvelope(await runBinary(ctx, action, binArgs));
    },
  }, tool, z, ctx));

  // ── content ──────────────────────────────────────────────
  tools.push(defineTool({
    name: 'content',
    description: 'Create ad images, blog posts, social posts, and batch variations.',
    destructive: true,
    idempotent: true,
    costImpact: 'generation',
    brandRequired: true,
    concurrency: { platform: 'fal' },
    preview: false,
    input: {
      action: z.enum(['image', 'batch', 'blog-post', 'blog-list', 'social-post', 'quiz-funnel-gen']).describe('Operation. quiz-funnel-gen generates a Stefan Georgi-canonical 7-frame quiz funnel from the brand manifest persona + pain_state; output is a standalone HTML + manifest.json in results/quiz_<brand>_<ts>/. Approval-gated.'),
      brand: brandSchema,
      product: z.string().optional(),
      imagePrompt: z.string().optional().describe('Freeform image prompt'),
      imageCount: z.number().optional().describe('Number of images (1-4)'),
      imageFormat: z.string().optional().describe('Aspect-ratio output set. Tokens (case-insensitive): "portrait" or "4:5" (1080×1350, Feed-native); "square" or "1:1" (1080×1080, universal); "story", "9:16", "vertical", "reel", "reels" (1080×1920, Stories/Reels/TikTok/Shorts); "landscape" or "16:9" (1920×1080, YouTube/web hero); "both" = portrait+square (default — Feed coverage); "all" = portrait+square+story (full ad-platform spread, one generation). Unknown tokens log a warning and fall back to "both" rather than silently coercing — pre-fix imageFormat:"9:16" silently produced 4:5+1:1, defeating Stories placements.'),
      imageModel: z.string().optional().describe('Full fal.ai model slug (preferred) or legacy alias. ALWAYS pass the full slug when possible — the binary accepts any "fal-ai/..." path directly, so new models work without app updates. Examples: "fal-ai/nano-banana-pro", "fal-ai/nano-banana-pro/edit", "fal-ai/bytedance/seedream/v4.5/text-to-image", "fal-ai/flux-pro/v1.1", "fal-ai/ideogram/v3", "fal-ai/imagen4/preview/ultra". Use the "/edit" variant when reference images exist. If the user asks for a model you don\'t know the exact slug for, fetch https://fal.ai/models to find it. Legacy aliases ("flux", "ideogram", "recraft", "seedream", "imagen", "imagen-ultra", "banana", "banana-edit", "banana-pro", "banana-pro-edit") still work but may resolve to outdated slugs.'),
      adBrief: z.any().optional().describe('Structured ad brief object. In addition to the 7-lock fields, populate the 4 camouflage-ad fields when the goal is paid social distribution: openingScenario (relatable moment the avatar lives — kitchen 7am, Uber back seat), conflictBeat {timestamp ≤ 5.0, description as felt experience not product spec, kind: "conflict"}, interruptBeats[] (3–6 spikes spaced ≥1.5s apart with kind: "twist"/"reveal"/"interrupt"/"resolve"), platformNative ("reel"/"tiktok"/"feed"/"stories"). Missing fields cost rubric points; the binary writes rubric.json to the run folder.'),
      varyDimension: z.string().optional().describe('Batch variety axis when imageCount>1. "" or "auto" = pick from populated brief fields (default when imageCount>1). "scenario" | "lighting" | "subject" | "mood" = explicit axis. "none" = disable rotation (rare; for A/B testing a single variable).'),
      compositeMode: z.boolean().optional().describe('When true, the pipeline composites the real product photo from productRefPath onto the AI-generated scene rather than letting the model hallucinate the product. REQUIRED to be true when the brand has a brand-manifest.json (the binary refuses the call otherwise — error prefix mcp__merlin__content: brand_manifest_violation:). Always pass true unless you specifically want a brand-agnostic stock-style image with no real product.'),
      productRefPath: z.string().optional().describe('Absolute or repo-relative path to the canonical product reference photo to composite. When the brand has a brand-manifest.json, this MUST resolve to one of products[].assets.* or generic_assets.* in the manifest — the binary refuses any other path with mcp__merlin__content: brand_manifest_violation:. Read the manifest first and pick the asset that matches the requested product (e.g. products[].assets.hero_photo for the lifestyle shot, generic_assets.tub_master for the bare product render).'),
      promptShell: z.enum(['', 'social-feed', 'studio', 'editorial', 'flat-color', 'cinematic', 'none']).optional().describe('Framing preamble preset for the assembled image prompt. The preamble is weighted heavier than later prompt anchors by fal models — pick the preset that MATCHES the editorial direction of the ad concept, not the default, or it overrides your prompt body (live incident: 2026-05-02 POG, default "social-feed creative realism" turned a "flat solid color background, no scene" prompt into a kitchen lifestyle scene). Presets: "" / "social-feed" → "branded social-feed creative realism" (default; lifestyle reels, UGC, paid-social DTC). "studio" → "high-end studio product photography realism" (clean catalog shots, hero stills). "editorial" → "editorial product photography, magazine composition, generous whitespace realism" (premium-playful: POG, Liquid Death, Olipop, Poppi). "flat-color" → "flat solid color background, minimalist studio composition, single hero subject realism" (color-block ads, brand palette focus). "cinematic" → "cinematic still, atmospheric volumetric light, premium minimalist composition" (luxury minimalism: Cymbiotika, AG1). "none" → no shell emitted (escape hatch when the user prompt carries explicit framing). When a brand-manifest.json declares image_gen_defaults.prompt_shell, that value is used unless this field overrides it.'),
      referenceImages: z.array(z.string()).optional(),
      referencesDir: z.string().optional(),
      templatePath: z.string().optional(),
      batchCount: z.coerce.number().int().optional().describe('Number of variations (for batch)'),
      blogTitle: z.string().optional(),
      blogBody: z.string().optional(),
      blogTags: z.string().optional(),
      blogImage: z.string().optional(),
      blogSummary: z.string().optional(),
      socialPlatform: z.string().optional(),
      socialCaption: z.string().optional(),
      socialImageUrl: z.string().optional(),
      socialImagePath: z.string().optional(),
      // REGRESSION GUARD (2026-09-04, quiz-funnel-gen-approval-unreachable):
      // quiz_funnel.go:runQuizFunnelGen calls requireApproval("quiz-funnel-gen"),
      // so the engine REFUSES the action without approved:true. This schema
      // declared no `approved` key at all, and zod strips (defineTool's strict
      // check now refuses) undeclared keys, so the flag could never reach the
      // binary: every quiz-funnel-gen call fatal-erred no matter what the
      // caller did. Rule 23's "reachable by name but missing a required param
      // is still unusable" case, exactly. The companion halves are the
      // 'quiz-funnel-gen' entry in CARDED_DESTRUCTIVE_ACTIONS (the card that
      // legitimately produces the flag) and the BASH_CARDED_DESTRUCTIVE entry
      // in main.js (so the card is not one binary invocation away from being
      // skipped), matching the mailchimp / klaviyo delete precedent.
      approved: z.boolean().optional().describe('Approval flag for quiz-funnel-gen. Set by the Electron approval card on user click; the engine REFUSES the generation without it. Do not set true unless the user explicitly approved generating the quiz funnel.'),
    },
    handler: async (args) => {
      const actionMap = { 'blog-post': 'blog-post', 'blog-list': 'blog-list', 'social-post': 'social-post' };
      const action = actionMap[args.action] || args.action;
      // Image/batch generation pipelines are the documented exemption from the
      // 110s MCP-boundary default , see GENERATION_TIMEOUT_MS at the top of
      // this file. Everything else on this tool (blog / social / quiz) is a
      // single model call and stays inside the default bound.
      const opts = (args.action === 'image' || args.action === 'batch')
        ? { timeout: GENERATION_TIMEOUT_MS }
        : {};
      return toEnvelope(await runBinary(ctx, action, args, opts));
    },
  }, tool, z, ctx));

  // ── video ────────────────────────────────────────────────
  // Longer runs — mark longRunning so a future caller layer can choose to
  // route this through mcp-jobs for async status polling.
  tools.push(defineTool({
    name: 'video',
    description: 'Generate video ads — talking head, product showcase, etc.',
    destructive: true,
    idempotent: true,
    costImpact: 'generation',
    brandRequired: true,
    longRunning: true,
    // REGRESSION GUARD (2026-05-06, codex API audit P2 #2):
    // Resolve concurrency by provider so LLM auto-mode can't saturate
    // the wrong provider's queue. Pre-fix every video gen routed
    // through the 'fal' slot regardless of whether it actually used
    // veo/arcads/heygen — a 25-video heygen burst would queue against
    // fal's slot budget instead of heygen's. The function takes args at
    // call time and returns the platform name; mcp-concurrency.js owns
    // the slot map. Falls back to 'fal' for unknown / unset providers.
    concurrency: {
      platform: (args) => {
        const p = String(args && args.provider || '').toLowerCase();
        if (p === 'veo') return 'google_ai';
        if (p === 'heygen') return 'heygen';
        if (p === 'arcads') return 'arcads';
        return 'fal';
      },
    },
    preview: false,
    input: {
      brand: brandSchema,
      product: z.string().optional(),
      script: z.string().optional().describe('Custom script text'),
      format: z.string().optional().describe('"9:16", "16:9", or "1:1"'),
      duration: z.number().optional().describe('Duration in seconds'),
      provider: z.string().optional().describe('"fal", "veo", "arcads", "heygen"'),
      falModel: z.string().optional().describe('Full fal.ai model slug (preferred) or legacy alias. ALWAYS pass the full slug — the binary accepts any "fal-ai/..." path directly, so new models work without app updates. Examples: "fal-ai/bytedance/seedance/v2/pro/text-to-video", "fal-ai/veo3", "fal-ai/kling-video/v2.1/master/text-to-video", "fal-ai/minimax/video-01-live". If the user asks for a model you don\'t know the exact slug for, fetch https://fal.ai/models to find it before calling this tool. NEVER SUBSTITUTE — if the user asks for Seedance and you can\'t find the slug, stop and ask them. Do NOT pick a different model "as a fallback". The binary will fail loudly on any silent substitution. Legacy aliases ("kling", "veo", "seedance", "seedance-2", "minimax", "wan", "hunyuan") still work but resolve to possibly-outdated slugs.'),
      mode: z.string().optional().describe('"talking-head", "product-showcase", "auto"'),
      avatarId: z.string().optional(),
      voiceId: z.string().optional(),
      productHook: z.string().optional().describe('For image-to-video: the motion prompt (passed to the i2v model verbatim)'),
      referenceImages: z.array(z.string()).optional().describe('Explicit image file paths. With an i2v-capable falModel, the FIRST image becomes the source frame for image-to-video (the animated-statics path); the output inherits its aspect ratio. Takes precedence over the product references folder.'),
      referencesDir: z.string().optional().describe('Directory to scan for reference images (i2v source) when referenceImages is not passed.'),
      skipCaptions: z.boolean().optional().describe('true = never burn captions. Required for animated statics/cinemagraphs: the pipeline otherwise synthesizes a default script and burns it over the scene.'),
      skipCuts: z.boolean().optional().describe('true = no platform cuts; the master keeps its source aspect (a 1:1 source stays 1:1).'),
      skipMusic: z.boolean().optional().describe('true = no background music bed.'),
    },
    // Video render is the second documented exemption from the 110s
    // MCP-boundary default , see GENERATION_TIMEOUT_MS at the top of this file.
    handler: async (args) => toEnvelope(await runBinary(ctx, 'generate', args, { timeout: GENERATION_TIMEOUT_MS })),
  }, tool, z, ctx));

  // ── voice ────────────────────────────────────────────────
  tools.push(defineTool({
    name: 'voice',
    description: 'Voice management — clone voices, list available voices/avatars, delete voices.',
    destructive: true,
    idempotent: true,
    costImpact: 'generation',
    brandRequired: false,
    // REGRESSION GUARD (2026-05-06, codex API audit P2 #2):
    // list-avatars hits HeyGen's API; the other voice actions hit
    // ElevenLabs. Pre-fix all four routed through the 'elevenlabs' slot,
    // so a list-avatars burst contended against in-flight voice clones.
    // Now: clone/list/delete → 'elevenlabs', list-avatars → 'heygen'.
    concurrency: {
      platform: (args) => (args && args.action === 'list-avatars') ? 'heygen' : 'elevenlabs',
    },
    preview: false,
    input: {
      action: z.enum(['clone', 'list', 'delete', 'list-avatars']).describe('Operation'),
      brand: brandSchema.optional(),
      voiceName: z.string().optional(),
      voiceId: z.string().optional(),
      voiceSampleDir: z.string().optional(),
      deleteVoice: z.string().optional().describe('Voice ID to delete'),
    },
    handler: async (args) => {
      const actionMap = { clone: 'clone-voice', list: 'list-voices', delete: 'delete-voice', 'list-avatars': 'list-avatars' };
      return toEnvelope(await runBinary(ctx, actionMap[args.action], args));
    },
  }, tool, z, ctx));

  // ── captions ─────────────────────────────────────────────
  //
  // Hormozi-style word-level caption burn-in onto an EXISTING video.
  // Routes through ./captions.js, which reuses the bundled
  // ffmpeg + whisper-cli + ggml-small.en-q5_1 toolchain that ships
  // inside the Electron installer (.claude/tools/, see release.yml's
  // "Bundle voice tools" step). Strictly local — no upload, no
  // third-party service, no Python.
  //
  // Background: pre-this-tool, the in-app agent had no captions
  // surface. When asked to "add captions to this video," it
  // confabulated "ffmpeg isn't installed" and offered to write
  // Python — embarrassing, given the toolchain ships in the same
  // installer. This tool is the explicit affordance.
  //
  // Cost impact: 'generation' — each call burns a new video file.
  // Marked NOT destructive (no platform mutation, just file IO),
  // longRunning (transcription on a 60s video can take 30-60s on a
  // slow Windows AMD; up to 10min ceiling enforced inside captions.js).
  tools.push(defineTool({
    name: 'captions',
    description: 'Burn Hormozi-style word-level captions onto an existing video file using the bundled ffmpeg + whisper-cli + small.en speech model. Transcribes audio locally (never uploaded), generates a libass subtitle file with bold yellow active-word highlighting, and re-encodes the video at CRF 18 with audio passthrough. Use this when a user wants captions added to a video they already have on disk — never suggest installing third-party tools or writing Python; the toolchain is already shipped with Merlin.',
    destructive: false,
    idempotent: true,
    costImpact: 'generation',
    // captions operates on a raw video file path and dispatches directly
    // to the captions module — never to runBinary. No brand-scoped state
    // is touched, so brandRequired stays false (codex API audit P2 #1).
    brandRequired: false,
    longRunning: true,
    input: {
      action: z.enum(['burn']).describe('Operation. Currently only "burn" is supported.'),
      videoPath: z.string().describe('Absolute path to the source video file (.mp4, .mov, or .webm). Must be < 500MB.'),
      style: z.enum(['hormozi']).optional().describe('Caption style. Defaults to "hormozi" (bold yellow active-word, white context).'),
      outputDir: z.string().optional().describe('Optional absolute path for the output directory. Defaults to <appRoot>/results/captioned_<timestamp>/.'),
    },
    handler: async (args) => {
      if (args.action !== 'burn') {
        return validationEnvelope(`Unknown action "${args.action}". Supported: burn.`);
      }
      let captionsMod;
      try {
        captionsMod = require('./captions');
      } catch (e) {
        return envelope.fail(errors.makeError('INTERNAL_ERROR', {
          message: `captions module failed to load: ${e.message}`,
        }));
      }
      const result = await captionsMod.burnCaptions({
        videoPath: args.videoPath,
        style: args.style,
        outputDir: args.outputDir,
        appRoot: ctx.appRoot,
        appInstall: ctx.appInstall,
      });
      if (result && result.error) {
        // Map captions:<code> to the canonical mcp-error code so the
        // agent's next_action branches are predictable.
        const code = String(result.error);
        const detail = result.errorDetail || '';
        let mcpCode = 'INTERNAL_ERROR';
        let nextAction;
        if (code === 'captions:invalid-input' || code === 'captions:not-found') {
          mcpCode = 'INVALID_INPUT';
          nextAction = 'fix_inputs_and_retry';
        } else if (code === 'captions:too-large') {
          mcpCode = 'INVALID_INPUT';
          nextAction = 'split_video_and_retry';
        } else if (code === 'captions:missing-tools') {
          mcpCode = 'BINARY_UNAVAILABLE';
          nextAction = 'restart_app';
        } else if (code === 'captions:no-speech') {
          mcpCode = 'PRECONDITION_FAILED';
          nextAction = 'verify_video_has_speech';
        } else if (code.endsWith('-timeout')) {
          mcpCode = 'TIMEOUT';
          nextAction = 'retry_or_split';
        }
        const errObj = errors.makeError(mcpCode, {
          message: detail,
        });
        if (nextAction) errObj.next_action = nextAction;
        return envelope.fail(errObj, {
          data: { code, errorDetail: detail },
        });
      }
      return {
        summary: `Captions burned: ${result.wordCount} words in ${(result.durationMs / 1000).toFixed(1)}s`,
        outputPath: result.outputPath,
        wordCount: result.wordCount,
        durationMs: result.durationMs,
      };
    },
  }, tool, z, ctx));

  // ── dashboard ────────────────────────────────────────────
  tools.push(defineTool({
    name: 'dashboard',
    description: 'Analytics and intelligence — cross-platform dashboard, the Truesight full funnel (awareness → visits → add-to-cart → bought, aggregated from every connected source), calendar analysis, collective wisdom, landing page audit, competitor scan.',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    // Stays brandRequired:false because the action enum includes 'wisdom'
    // (vertical-keyed, not brand-keyed) and 'landing-audit' (URL-driven,
    // brand-agnostic) — both legitimately brand-less. Per-action
    // enforcement lives in runBinary via BRAND_OPTIONAL_ACTIONS for
    // 'dashboard' / 'calendar' / 'report' / 'competitor-scan'. Same
    // multi-action exemption rationale as meta_ads above (codex API
    // audit P2 #1).
    brandRequired: false,
    input: {
      action: z.enum(['dashboard', 'truesight', 'calendar', 'wisdom', 'wisdom-categorize', 'competitor-breakdown', 'report', 'competitor-scan', 'landing-audit', 'funnel-teardown']).describe('Operation. Use "truesight" for the full marketing funnel (awareness → site visits → add-to-cart → conversions) aggregated across every connected source for the brand. "wisdom" returns collective insights AND this brand\'s own winning patterns (angle/hook/format/asset-type/persona that win for it, with video hook/hold rates). "wisdom-categorize" reads the creative of this brand\'s still-uncategorized live ads and tags each across 8 dimensions (angle/hook/asset-type/visual-format/offer/seasonality/cta/persona) via Gemini (confidence-gated) so both your patterns and the collective learn from ads Merlin did not create — requires a brand. "competitor-breakdown" reads the top-performing ads in the brand\'s niche (via TrendTrack) and returns what competitors are doing — the most common hooks, angles, offers, CTAs, and formats — needs TrendTrack + a Google AI key.'),
      brand: brandSchema.optional(),
      batchCount: z.coerce.number().int().optional().describe('Days of data (truesight: 7/30/90 typical; defaults to 7)'),
      url: z.string().optional().describe('URL (for landing-audit and funnel-teardown — funnel-teardown grades the page against Stefan Georgi RMBC rubric)'),
      // REGRESSION GUARD (2026-07-26, unreachable-engine-actions incident):
      // 'competitor-scan' has been in this enum, and documented in
      // merlin-social/SKILL.md as {"action":"competitor-scan","blogBody":
      // "A,B,C","imageCount":5}, while NEITHER param was declared here.
      // defineTool's strict unknown-key check refuses undeclared fields, so
      // the documented call was rejected outright — and dropping them instead
      // would make the engine fatal with "provide competitor brand names".
      // The odd spellings are the engine's wire tags (Command.BlogBody /
      // Command.ImageCount, reused historically for this action), not a typo:
      // runBinary copies keys verbatim, so they must match main.go exactly.
      // The friendlier surface is meta_research_competitor_ads.
      blogBody: z.string().optional().describe('For competitor-scan: comma-separated competitor brand names (e.g. "Madhappy,Pangaia,Teddy Fresh"). Required for that action.'),
      imageCount: z.number().optional().describe('For competitor-scan: max ads to return per competitor (default 5).'),
    },
    handler: async (args) => {
      const actionMap = { 'competitor-scan': 'competitor-scan', 'landing-audit': 'landing-audit', 'funnel-teardown': 'funnel-teardown' };
      const action = actionMap[args.action] || args.action;
      // truesight fans out to every connected source; wisdom-categorize +
      // competitor-breakdown each run an LLM pass over many ads — all need a
      // longer window than the default 60s.
      const longLLM = args.action === 'wisdom-categorize' || args.action === 'competitor-breakdown';
      const timeout = args.action === 'truesight' ? 120000 : longLLM ? 180000 : 60000;
      return toEnvelope(await runBinary(ctx, action, args, { timeout }));
    },
  }, tool, z, ctx));

  // ── discord ──────────────────────────────────────────────
  tools.push(defineTool({
    name: 'discord',
    description: 'Discord notifications — set up channel, send messages.',
    destructive: true,
    idempotent: true,
    costImpact: 'api',
    brandRequired: false,
    preview: false,
    input: {
      action: z.enum(['setup', 'post']).describe('Operation'),
      slackMessage: z.string().optional().describe('Message text (for post)'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'discord-' + args.action, args)),
  }, tool, z, ctx));

  // ── slack ────────────────────────────────────────────────
  // Wave F-3 (Sim 1, Sarah) — the Monday digest skill needs an
  // explicit `slack-post` surface; previously Slack only had
  // login/exchange so Claude had to tell the user "paste this into
  // Slack manually." Now: chain dashboard → slack({action:'post', ...}).
  tools.push(defineTool({
    name: 'slack',
    description: 'Slack notifications — post a free-form message (e.g., a Monday digest) to the configured webhook. Pair with `dashboard` for end-of-week summaries.',
    destructive: true,
    idempotent: true,
    costImpact: 'api',
    brandRequired: false,
    preview: false,
    input: {
      action: z.enum(['post']).describe('Operation'),
      slackMessage: z.string().describe('The message body. Plain text or Slack mrkdwn (use *bold*, _italic_, single backticks for code).'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'slack-' + args.action, args)),
  }, tool, z, ctx));

  // ── threads ─────────────────────────────────────────────
  tools.push(defineTool({
    name: 'threads',
    description: 'Threads (Meta) — view profile, read posts, check engagement insights.',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    input: {
      action: z.enum(['profile', 'posts', 'insights']).describe('Operation'),
      brand: brandSchema,
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'threads-' + args.action, args)),
  }, tool, z, ctx));

  // ── stripe ────────────────────────────────────────────────
  // Stripe read-only revenue + subscription analytics. The OAuth scope
  // is pinned to read_only in BOTH the binary (oauth.go getStripeOAuth)
  // and the Worker BFF (Hard-Won Security Rule 9), and stripe.go is
  // read-only by construction (Hard-Won Security Rule 8 — no POST/PUT/
  // DELETE verbs). This MCP tool is just the LLM-facing surface for
  // those binary actions; it cannot widen the scope or fire writes.
  //
  // REGRESSION GUARD (2026-05-06, codex API audit P1 #3): all binary
  // CLI actions (stripe-revenue / -subscriptions / -cohorts / -analytics
  // / -setup / -preference) shipped without an MCP tool, so the LLM
  // saw zero Stripe surface. Adding this tool unblocks dashboard's
  // RevenueSource preference flow for users who connect Stripe but
  // not Shopify (Hard-Won Security Rule 10).
  tools.push(defineTool({
    name: 'stripe',
    description: 'Stripe revenue & subscription analytics (read-only API surface). Actions: setup (run once after stripe-login to verify access + persist account ID), revenue (gross + net + refund totals over a date window), subscriptions (active count, MRR, ARR, churn %), cohorts (monthly retention curves), analytics (margin + LTV:CAC where available), preference (set the dashboard\'s revenue-source preference when both Shopify AND Stripe are connected — values: "shopify" / "stripe" / "both"; default prefers Shopify for order semantics). The Stripe OAuth scope is pinned to read_only in BOTH the binary and the BFF (Hard-Won Security Rules 8 + 9), so even the "preference" action — which writes the preference to the local merlin-config — never touches Stripe write surface.',
    // REGRESSION GUARD (2026-05-06, Gitar review on PR #224): the
    // 'preference' action mutates a local config field
    // (cfg.RevenueSourcePreference) — it doesn't touch Stripe's write
    // surface (which is locked behind read_only OAuth, see Hard-Won
    // Security Rules 8 + 9). But it IS a state mutation, and the
    // dashboard's RevenueSource picker (Hard-Won Security Rule 10)
    // reads from it on every dashboard pull, so silent flipping
    // changes downstream reporting. Marking destructive:true with
    // preview:false matches the pattern used by every other
    // write-capable tool (klaviyo, postscript, google_merchant) and
    // makes the state mutation visible to MCP-host approval gates.
    // idempotent:true is correct — re-setting the same preference is
    // a no-op (last write wins; same input = same outcome).
    destructive: true,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'stripe' },
    input: {
      action: z.enum(['setup', 'revenue', 'subscriptions', 'cohorts', 'analytics', 'preference']).describe('Operation'),
      brand: brandSchema.optional(),
      batchCount: z.coerce.number().int().optional().describe('Days of data (revenue/subscriptions/cohorts/analytics)'),
      preference: z.enum(['shopify', 'stripe', 'both', '']).optional().describe('Revenue source preference (preference action only). Empty string clears any explicit preference.'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'stripe-' + args.action, args)),
  }, tool, z, ctx));

  // ── google_merchant ───────────────────────────────────────
  // Google Merchant Center — product feed sync + diagnostic insights.
  // Catalog-side mirror of google_ads (which manages campaigns); the
  // Merchant API provides the product database that Google Shopping
  // ads serve from. setup creates the per-brand Merchant account
  // bindings; sync-shopify pushes the Shopify catalog to GMC; insights
  // surfaces disapprovals + warnings that block ads.
  //
  // REGRESSION GUARD (2026-05-06, codex API audit P1 #3): binary CLI
  // actions (merchant-status / -setup / -sync-shopify / -insights)
  // shipped without an MCP tool. Without this, when a Shopify-connected
  // user said "fix my Shopping ads disapprovals" the LLM had no path
  // from chat to merchant-insights.
  tools.push(defineTool({
    name: 'google_merchant',
    description: 'Google Merchant Center — product feed sync + Shopping ad diagnostics. Actions: status (account binding check), setup (one-time per brand), sync-shopify (push Shopify catalog → GMC — a live write to the account Shopping ads serve from; it shows an approval card and the engine refuses it without the approved flag), insights (product disapprovals, policy warnings, item-level issues blocking Google Shopping ads).',
    destructive: true,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'google_merchant' },
    input: {
      action: z.enum(['status', 'setup', 'sync-shopify', 'insights']).describe('Operation'),
      brand: brandSchema,
      batchCount: z.coerce.number().int().optional().describe('Days of data (insights)'),
      approved: z.boolean().optional().describe('Approval flag for the catalog write (sync-shopify). Set by the Electron approval card on user click; the engine REFUSES the sync without it. Do not set true unless the user explicitly approved pushing the Shopify catalog into the live Merchant Center account.'),
    },
    // Handler does NOT auto-set args.approved — that bypasses the safety
    // rail. sync-shopify is carded host-side via CARDED_DESTRUCTIVE_ACTIONS;
    // the engine's requireApproval() check on merchant-sync-shopify is the
    // defense-in-depth half.
    handler: async (args) => toEnvelope(await runBinary(ctx, 'merchant-' + args.action, args)),
  }, tool, z, ctx));

  // ── triplewhale ───────────────────────────────────────────
  // Triple Whale brand-specific analytics (read-only). Two pull paths:
  //   - weekly: dashboard-true metrics via the Data-Out SQL API (the same
  //     warehouse the dashboard tiles read), tile-true Total Sales plus
  //     per-channel ROAS under every attribution model. Preferred for
  //     reporting; supports exact startDate/endDate calendar windows.
  //   - summary: the legacy Summary Page pull (NOT tile-true; drifts up to
  //     ~3% from the tiles). Surfaces the attribution metrics a CMO steers
  //     on that platform ROAS alone can't show: NC-ROAS, NCPA, MER, blended
  //     ROAS, new-customer revenue/orders, plus TW's peer benchmarks.
  //
  // TWO brand-specific credential paths, both Authorization: Bearer:
  //   - OAuth sign-in (the primary path) via mcp__merlin__platform_login
  //     platform "triplewhale" — available once the TW OAuth app is
  //     registered + the TRIPLEWHALE_CLIENT_ID Worker secret is set.
  //   - A personal API key (works today, no app registration): connect →
  //     mint a key at app.triplewhale.com/api-keys; verify → validate +
  //     save it. The Go connector prefers the OAuth token, falls back to
  //     the key. Read-only by construction — triplewhale.go ships no writes.
  tools.push(defineTool({
    name: 'triplewhale',
    description: 'Triple Whale analytics (read-only). Pulls the full topline a CMO steers on: Blended Sales, Ad Spend, Net Profit, Net Margin, ROAS (attributed + blended), MER, NC-ROAS (new-customer ROAS), NCPA (new-customer CPA), new-customer revenue/orders, AOV, plus Triple Whale\'s peer benchmarks (NC-ROAS / NCPA / blended-ROAS). Actions: weekly (PREFERRED for reporting: dashboard-true metrics via the Data-Out SQL warehouse the dashboard tiles read, tile-true Total Sales plus per-channel spend/revenue/ROAS under every attribution model; pass startDate + endDate for an exact calendar week, e.g. Sun-Sat); summary (legacy metric pull, NOT tile-true — batchCount = days, default 30, or startDate + endDate for an exact window); status (connection check, no API call); connect (instructions to mint a personal API key); verify (validate + save a pasted personal API key, requires apiKey). OAuth sign-in is the primary connect path via platform_login platform "triplewhale"; the personal API key is the no-registration fallback. Read-only — no write surface.',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'triplewhale' },
    input: {
      action: z.enum(['weekly', 'summary', 'status', 'connect', 'verify']).describe('weekly → dashboard-true (tile-true) pull via the Data-Out SQL warehouse: Total Sales, blended spend, orders, NCPA, NC-ROAS, MER, plus per-channel ROAS under every attribution model. Use this for weekly reporting. summary → legacy Summary Page pull (not tile-true). status → check connection. connect → how to mint a personal API key. verify → validate + save a pasted key (requires apiKey; also pass shopDomain when the brand has no Shopify connected, so the shop scope is saved).'),
      brand: brandSchema.optional(),
      batchCount: z.coerce.number().int().optional().describe('Trailing days of data for summary (default 30) or weekly (default 7). Ignored when startDate + endDate are set. batchCount 1 is valid: a same-day window (used for Sunday same-day subtraction).'),
      startDate: z.string().optional().describe('Exact window start, YYYY-MM-DD (shop timezone, applied by Triple Whale server-side). Both startDate and endDate or neither: one-sided input is rejected. Takes precedence over batchCount. Use for exact calendar weeks, e.g. the Sun-Sat reporting week.'),
      endDate: z.string().optional().describe('Exact window end, YYYY-MM-DD, inclusive. Must not be in the future, and endDate must not be before startDate. Max window 365 days.'),
      apiKey: z.string().optional().describe('Personal API key to validate (required for verify). Minted at app.triplewhale.com/api-keys with the "Summary Page: Read" + "Pixel Attribution: Read" scopes.'),
      shopDomain: z.string().optional().describe('The store\'s .myshopify.com domain (e.g. "your-store.myshopify.com"). Pass this when the brand has NO Shopify connected so Triple Whale knows which shop to report on. On "verify" it is saved so every future pull (including scheduled ones) stays scoped automatically; on "summary" it scopes that one pull. If Shopify IS connected, omit it (the connected store is used automatically).'),
    },
    handler: async (args) => {
      if (args.action === 'connect') {
        return {
          summary: 'Connect Triple Whale',
          instructions: 'Mint a personal API key at app.triplewhale.com/api-keys (Create Key → select the "Summary Page: Read" and "Pixel Attribution: Read" scopes → save it somewhere safe). Then call mcp__merlin__triplewhale with action "verify" and apiKey set to that key. OAuth sign-in is the primary path and becomes available once the Triple Whale OAuth app is registered — use mcp__merlin__platform_login with platform "triplewhale" then.',
        };
      }
      const actionMap = { weekly: 'triplewhale-weekly', summary: 'triplewhale-summary', status: 'triplewhale-status', verify: 'triplewhale-verify-key' };
      return toEnvelope(await runBinary(ctx, actionMap[args.action], args));
    },
  }, tool, z, ctx));

  // ── rokt ──────────────────────────────────────────────────
  // Rokt network reporting (READ-ONLY). Rokt has NO campaign-management write
  // API (dashboard-only), so this tool can only READ campaign performance — it
  // cannot launch, pause, or change Rokt ads (hence destructive:false,
  // costImpact:'api', no approval card). BYOK: the brand provisions an App ID +
  // App Secret + Account ID in its OWN Rokt One Platform account (my.rokt.com);
  // rokt.go exchanges them for a 1h Bearer token (OAuth2 client_credentials) and
  // reads the Query API. Read-only by construction — rokt.go ships no write verbs
  // (TestRoktSourceHasNoWriteVerbs).
  tools.push(defineTool({
    name: 'rokt',
    description: 'Rokt network reporting (read-only). Pulls campaign performance (impressions, referrals, spend) from the Rokt ad network into the dashboard. Rokt has no campaign-management API, so this CANNOT launch or manage Rokt ads — reporting only. Actions: report (pull performance for a window — batchCount = days, default 30); status (connection check, no API call); connect (how to get Rokt API credentials); verify (validate the saved App ID / App Secret / Account ID). Connect by entering your Rokt App ID, App Secret, and Account ID from my.rokt.com into the Rokt tile.',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'rokt' },
    input: {
      action: z.enum(['report', 'status', 'connect', 'verify']).describe('report → pull impressions/referrals/spend for the window. status → check connection (no API call). connect → how to get Rokt API credentials. verify → validate the saved credentials.'),
      brand: brandSchema.optional(),
      batchCount: z.coerce.number().int().optional().describe('Days of data for report (default 30).'),
    },
    handler: async (args) => {
      if (args.action === 'connect') {
        return {
          summary: 'Connect Rokt',
          instructions: 'In your Rokt One Platform account (my.rokt.com): create an integration App to get an App ID + App Secret, and note your Account ID. Then open the Rokt tile in the Connections panel and enter all three. Rokt access requires an active Rokt advertiser account (it is enterprise-onboarded). Note: Rokt has no campaign-management API, so Merlin can report on your Rokt performance but cannot launch or change Rokt campaigns.',
        };
      }
      const actionMap = { report: 'rokt-report', status: 'rokt-status', verify: 'rokt-verify' };
      return toEnvelope(await runBinary(ctx, actionMap[args.action], args));
    },
  }, tool, z, ctx));

  // ── rakuten ───────────────────────────────────────────────
  // Rakuten Advertising (affiliate network, formerly LinkShare) reporting,
  // READ-ONLY. rakuten.go reads the advertiser Reporting API
  // (ran-reporting.rakutenmarketing.com) with the brand's own report token, so
  // this tool can only READ program performance; it cannot change commissions,
  // publishers or offers (destructive:false, costImpact:'api', no approval
  // card). Read-only by construction: rakuten.go has one GET-only request
  // constructor (TestRakutenSourceIsReadOnly). Connect happens in the Rakuten
  // tile, which splits the report's "Get API" link into vaulted brand keys.
  tools.push(defineTool({
    name: 'rakuten',
    description: 'Rakuten Advertising affiliate program reporting (read-only; the affiliate network formerly called LinkShare, not the Rakuten marketplace). Actions: status (connection check, no API call); connect (how to get the report link); setup / verify (validate the saved report link and list the report columns found); report (program sales, orders, clicks and commission cost with totals, top publishers ranked by sales, and a daily series; the full publisher-by-day grain is saved to results); publishers (publishers active in the window ranked by sales, with first and last active day); transactions (order-level rows from the connected order report, newest first); export (full historical raw pull to JSONL in the brand results folder: every column of the performance report and of the order report, plus a publisher roster and daily totals, with a manifest of counts and date coverage; runs as a background job, resumable, default 365 days, up to 3660 days). report also splits orders into new vs returning customers when the order report carries a new-customer column. Window: days (default 30, transactions default 7, max 365; export max 3660) or startDate / endDate (YYYY-MM-DD). rakutenDateType picks transaction date (default) or process date. limit caps rows returned. Cannot change commissions, publishers or offers.',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'rakuten' },
    input: {
      action: z.enum(['status', 'connect', 'setup', 'verify', 'report', 'publishers', 'transactions', 'export']).describe('status → connection check (no API call). connect → how to get the Rakuten report link. setup/verify → validate the saved report link. report → program performance by publisher and day, plus new vs returning when available. publishers → publishers ranked by sales. transactions → order-level rows. export → full raw JSONL pull with a manifest (background job, resumable).'),
      brand: brandSchema.optional(),
      days: z.coerce.number().int().optional().describe('Window length in days ending today (default 30; transactions default 7; max 365; export default 365, max 3660). Ignored when startDate is set.'),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Window start, YYYY-MM-DD (inclusive).'),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Window end, YYYY-MM-DD (inclusive). Defaults to today.'),
      limit: z.coerce.number().int().optional().describe('Max rows returned: top publishers for report (default 25), publishers (default 50), transactions (default 200). The results file always keeps every row.'),
      rakutenDateType: z.enum(['transaction', 'process']).optional().describe('Which date the window applies to: transaction (when the order happened, default) or process (when Rakuten processed it).'),
    },
    handler: async (args) => {
      if (args.action === 'connect') {
        return {
          summary: 'Connect Rakuten Advertising',
          instructions: 'In Rakuten Advertising open Reports, open (or build) a report with Transaction Date, Publisher ID, Publisher Name, # of Clicks, # of Orders, Sales and Total Commission, then click the arrow next to View Report and choose "Get API". Copy that link. Optionally do the same for an order-level report (for example Signature Orders) to enable transactions. Open the Rakuten tile in the Connections panel, paste the link(s), then run action "verify". Merlin reads reports only; it cannot change commissions, publishers or offers.',
        };
      }
      const actionMap = {
        status: 'rakuten-status',
        setup: 'rakuten-setup',
        verify: 'rakuten-verify',
        report: 'rakuten-report',
        publishers: 'rakuten-publishers',
        transactions: 'rakuten-transactions',
        export: 'rakuten-export',
      };
      // export can span years of 28-day chunks fetched one at a time, which
      // does not fit the MCP call boundary, so it runs as a background job
      // (jobs_poll for status). The engine checkpoints every chunk in its
      // manifest, so a retry or an app restart resumes rather than restarts.
      if (args.action === 'export' && ctx.jobStore) {
        const job = startExportJob(ctx, 'rakuten', 'rakuten-export', args);
        return envelope.ok({
          data: {
            summary: 'Rakuten Advertising export started in the background.',
            jobId: job.jobId,
            next_action: `Poll jobs_poll with jobId "${job.jobId}" until state is terminal, then read result for the export folder and manifest.`,
          },
        });
      }
      return toEnvelope(await runBinary(ctx, actionMap[args.action], args));
    },
  }, tool, z, ctx));

  // ── impact ────────────────────────────────────────────────
  // impact.com (affiliate / partnership platform, formerly Impact Radius)
  // reporting, READ-ONLY. impact.go reads the Brand API (api.impact.com) with
  // the brand's own Account SID + read-only Auth Token, so this tool can only
  // READ program performance; it cannot change payouts, partners, contracts or
  // actions (destructive:false, costImpact:'api', no approval card).
  // Read-only by construction: impact.go has one GET-only request constructor
  // that also refuses impact.com's _method verb override
  // (TestImpactSourceIsReadOnly). Connect happens in the impact.com tile.
  tools.push(defineTool({
    name: 'impact',
    description: 'impact.com affiliate and partnership program reporting (read-only; formerly Impact Radius). Actions: status (connection check, no API call); connect (how to get the Account SID and Auth Token); setup / verify (validate the saved credentials, list programs); discover (company currency and timezone, programs, and the saved reports that can be exported over the API); insights (weekly scorecard for a window: revenue, actions, payout, total cost, ROAS, CPA, AOV, new vs returning customers, reversals, top partners, by program and by day; pass impactReportId of a partner performance report to add clicks); actions (conversion rows, newest first, filter with impactState); partners (partner roster, filter with status); clicks (clicks by partner and day for one program, at most 7 days, impact.com allows 10 day-exports per day); report (no impactReportId lists exportable reports; with one, exports it for the window; with impactJobId, collects a still-running export). Window: days (default 7) or startDate / endDate (YYYY-MM-DD, matched on the account-timezone event date, so a Sun-Sat week is exact). impactProgramId picks one program (default: the brand default, else every program). limit caps rows returned. Cannot change payouts, partners or actions.',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'impact' },
    input: {
      action: z.enum(['status', 'connect', 'setup', 'verify', 'discover', 'insights', 'actions', 'partners', 'clicks', 'report']).describe('status → connection check (no API call). connect → how to get API credentials. setup/verify → validate credentials. discover → programs and exportable reports. insights → weekly affiliate scorecard. actions → conversion rows. partners → partner roster. clicks → clicks by partner and day. report → list, export or collect a saved report.'),
      brand: brandSchema.optional(),
      days: z.coerce.number().int().optional().describe('Window length in days ending today (default 7; clicks default 1, max 7; others max 366). Ignored when startDate is set.'),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Window start, YYYY-MM-DD (inclusive, account timezone).'),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Window end, YYYY-MM-DD (inclusive). Defaults to today.'),
      limit: z.coerce.number().int().optional().describe('Max rows returned: top partners for insights (default 10), actions / partners / report rows (default 200). The results file always keeps every row.'),
      impactProgramId: z.string().regex(/^\d{1,12}$/).optional().describe('impact.com program (campaign) id from discover. Defaults to the brand default, else every program.'),
      impactReportId: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/).optional().describe('Saved report id or handle from discover. report exports it; insights uses it as the clicks source (a report with partner and Clicks columns).'),
      impactJobId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/).optional().describe('Collect a still-running export by the jobId an earlier call returned (report action).'),
      impactState: z.enum(['pending', 'approved', 'reversed', 'all']).optional().describe('actions filter by action state (default all).'),
      status: z.enum(['active', 'pending', 'expired', 'declined', 'suspended', 'deactivated', 'closing', 'closed', 'all']).optional().describe('partners filter by partner state (default all).'),
    },
    handler: async (args) => {
      if (args.action === 'connect') {
        return {
          summary: 'Connect impact.com',
          instructions: 'In app.impact.com open Settings, then API (under Technical). Copy the Account SID, then create a read-only Auth Token (or reveal an existing read-only one) and copy it. Open the impact.com tile in the Connections panel, paste both, and optionally a default program id, then run action "verify". Merlin reads reports only; it cannot change payouts, partners, contracts or actions.',
        };
      }
      const actionMap = {
        status: 'impact-status',
        setup: 'impact-setup',
        verify: 'impact-verify',
        discover: 'impact-discover',
        insights: 'impact-insights',
        actions: 'impact-actions',
        partners: 'impact-partners',
        clicks: 'impact-clicks',
        report: 'impact-report',
      };
      return toEnvelope(await runBinary(ctx, actionMap[args.action], args));
    },
  }, tool, z, ctx));

  // ── yotpo ─────────────────────────────────────────────────
  // Yotpo reviews + loyalty reporting (READ-ONLY — yotpo.go ships no write
  // verbs). BYOK: the brand's own App Key + Secret Key from Yotpo admin →
  // Settings → General → App Settings, entered on the Yotpo tile.
  tools.push(defineTool({
    name: 'yotpo',
    description: 'Yotpo reviews + loyalty reporting (read-only). Pulls review counts, average rating, and loyalty-program stats into the dashboard. Actions: report (pull metrics for a window — batchCount = days, default 30); status (connection check, no API call); connect (how to get Yotpo API credentials); verify (validate the saved App Key + Secret Key). Connect by entering your App Key + Secret Key from Yotpo admin → Settings → General → App Settings into the Yotpo tile.',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'yotpo' },
    input: {
      action: z.enum(['report', 'status', 'connect', 'verify']).describe('report → pull reviews/loyalty metrics for the window. status → check connection (no API call). connect → how to get Yotpo API credentials. verify → validate the saved credentials.'),
      brand: brandSchema.optional(),
      batchCount: z.coerce.number().int().optional().describe('Days of data for report (default 30).'),
    },
    handler: async (args) => {
      if (args.action === 'connect') {
        return {
          summary: 'Connect Yotpo',
          instructions: 'Open the Yotpo tile in the Connections panel and enter your App Key + Secret Key (Yotpo admin → Settings → General → App Settings).',
        };
      }
      const actionMap = { report: 'yotpo-report', status: 'yotpo-status', verify: 'yotpo-verify' };
      return toEnvelope(await runBinary(ctx, actionMap[args.action], args));
    },
  }, tool, z, ctx));

  // ── sesami ────────────────────────────────────────────────
  // Sesami booking-platform reporting (READ-ONLY — sesami.go ships no write
  // verbs). BYOK: Personal Access Token + Client ID + Shop ID from the
  // Sesami admin portal → Tokens, entered on the Sesami tile.
  tools.push(defineTool({
    name: 'sesami',
    description: 'Sesami booking-platform reporting (read-only). Pulls bookings, services, and shop stats into the dashboard. Actions: report (pull metrics for a window — batchCount = days, default 30); status (connection check, no API call); connect (how to get Sesami API credentials); verify (validate the saved PAT + Client ID + Shop ID). Connect by entering your Personal Access Token, Client ID, and Shop ID from the Sesami admin portal → Tokens into the Sesami tile.',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'sesami' },
    input: {
      action: z.enum(['report', 'status', 'connect', 'verify']).describe('report → pull bookings/services metrics for the window. status → check connection (no API call). connect → how to get Sesami API credentials. verify → validate the saved credentials.'),
      brand: brandSchema.optional(),
      batchCount: z.coerce.number().int().optional().describe('Days of data for report (default 30).'),
    },
    handler: async (args) => {
      if (args.action === 'connect') {
        return {
          summary: 'Connect Sesami',
          instructions: 'Open the Sesami tile in the Connections panel and enter your Personal Access Token + Client ID + Shop ID (Sesami admin portal → Tokens).',
        };
      }
      const actionMap = { report: 'sesami-report', status: 'sesami-status', verify: 'sesami-verify' };
      return toEnvelope(await runBinary(ctx, actionMap[args.action], args));
    },
  }, tool, z, ctx));

  // ── faire ─────────────────────────────────────────────────
  // Faire wholesale-marketplace reporting (READ-ONLY — faire.go ships no
  // write verbs). BYOK: X-FAIRE-ACCESS-TOKEN from the Faire portal, entered
  // on the Faire tile.
  tools.push(defineTool({
    name: 'faire',
    description: 'Faire wholesale-marketplace reporting (read-only). Pulls orders and wholesale revenue into the dashboard. Actions: report (pull orders/metrics for a window — batchCount = days, default 30); status (connection check, no API call); connect (how to get a Faire API token); verify (validate the saved token). Connect by entering your X-FAIRE-ACCESS-TOKEN from the Faire portal into the Faire tile.',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'faire' },
    input: {
      action: z.enum(['report', 'status', 'connect', 'verify']).describe('report → pull orders/metrics for the window. status → check connection (no API call). connect → how to get a Faire API token. verify → validate the saved token.'),
      brand: brandSchema.optional(),
      batchCount: z.coerce.number().int().optional().describe('Days of data for report (default 30).'),
    },
    handler: async (args) => {
      if (args.action === 'connect') {
        return {
          summary: 'Connect Faire',
          instructions: 'Open the Faire tile in the Connections panel and enter your X-FAIRE-ACCESS-TOKEN from the Faire portal.',
        };
      }
      const actionMap = { report: 'faire-report', status: 'faire-status', verify: 'faire-verify' };
      return toEnvelope(await runBinary(ctx, actionMap[args.action], args));
    },
  }, tool, z, ctx));

  // ── shipstation ───────────────────────────────────────────
  // ShipStation shipping reporting and raw export (READ-ONLY: shipstation.go
  // and shipstation_export.go have one GET-only request constructor and a
  // source-scan test that fails on write verbs). BYOK: V1 API Key + Secret
  // from ShipStation Settings > Account > API Settings, entered on the
  // ShipStation tile. V1 needs the Gold plan or higher (US/CA) or Scale or
  // higher (UK/AU/NZ/EU). export is a resumable background job, like
  // gorgias-export: it writes the brand's own data to local disk only.
  tools.push(defineTool({
    name: 'shipstation',
    description: 'ShipStation shipping data (read-only, ShipStation API V1). Actions: report (weekly-reporting summary for a Pacific-day window: orders placed by status, revenue, units, AOV, labels shipped, label cost and cost per label, voids and return labels, carrier / service / store mix, fulfillments marked shipped outside ShipStation, and order-to-ship time with same-day / within-2-days / on-time %; window = startDate+endDate, or days, default 30, max 366); export (full raw pull of orders, shipments, fulfillments plus stores, carriers, warehouses and products to JSONL with a manifest of counts and date coverage, runs as a background job you poll with jobs_poll, resumable, window = startDate+endDate or days, default 30, back to 2011); status (connection check, no API call); connect (how to get ShipStation API credentials); verify (validate the saved API Key + Secret). Needs V1 API keys from ShipStation Settings > Account > API Settings, which ShipStation only issues on the Gold plan or higher (US/Canada) or Scale or higher (UK, AU, NZ, EU).',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'shipstation' },
    input: {
      action: z.enum(['report', 'export', 'status', 'connect', 'verify']).describe('report: weekly-reporting summary for the window. export: full raw JSONL export as a background job (poll jobs_poll). status: check connection (no API call). connect: how to get ShipStation API credentials. verify: validate the saved credentials.'),
      brand: brandSchema.optional(),
      days: z.coerce.number().int().optional().describe('report / export: days ending today (Pacific). report default 30, max 366; export default 30. Values above the max are clamped; 0 or less uses the default. Ignored when startDate is given.'),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('report / export: exact window start, YYYY-MM-DD inclusive, Pacific time (ShipStation reports every date in Pacific). For a full-history export pass the account start, e.g. 2018-01-01.'),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('report / export: exact window end, YYYY-MM-DD inclusive, Pacific time. Default today.'),
      batchCount: z.coerce.number().int().optional().describe('Legacy alias for days on report.'),
    },
    handler: async (args) => {
      if (args.action === 'connect') {
        return {
          summary: 'Connect ShipStation',
          instructions: 'In ShipStation open Settings > Account > API Settings, choose API Version V1 and generate API keys (the secret is shown once). V1 API access needs the Gold plan or higher in the US and Canada, or Scale or higher in the UK, AU, NZ and EU. Then open the ShipStation tile in the Connections panel, enter the API Key and API Secret, and run action "verify".',
        };
      }
      // export is a multi-year pull that cannot finish inside the MCP call
      // boundary, so it runs as a background job (jobs_poll for status). The
      // engine checkpoints every month slice, so a retry resumes rather than
      // restarts.
      if (args.action === 'export') {
        if (ctx.jobStore) {
          const job = startExportJob(ctx, 'shipstation', 'shipstation-export', args);
          return envelope.ok({
            data: {
              summary: 'ShipStation raw export started in the background.',
              jobId: job.jobId,
              next_action: `Poll jobs_poll with jobId "${job.jobId}" until state is terminal, then read result for the manifest path. The files contain customer names and addresses: keep them where customer data is allowed.`,
            },
          });
        }
        return toEnvelope(await runBinary(ctx, 'shipstation-export', args));
      }
      const actionMap = { report: 'shipstation-report', status: 'shipstation-status', verify: 'shipstation-verify' };
      return toEnvelope(await runBinary(ctx, actionMap[args.action], args));
    },
  }, tool, z, ctx));

  // ── loop_returns ──────────────────────────────────────────
  // Loop Returns reporting (READ-ONLY — loop_returns.go ships no write
  // verbs). BYOK: API key from Loop admin → Developers, entered on the Loop
  // tile. NOTE: the binary action prefix is `loop-` (loop-report etc.), not
  // `loop_returns-` — the actionMap below handles the rename.
  tools.push(defineTool({
    name: 'loop_returns',
    description: 'Loop Returns reporting (read-only). Pulls returns, exchanges, and refund stats into the dashboard. Actions: report (pull returns/metrics for a window — batchCount = days, default 30); status (connection check, no API call); connect (how to get a Loop API key); verify (validate the saved key). Connect by entering your API key from Loop admin → Developers into the Loop tile.',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'loop_returns' },
    input: {
      action: z.enum(['report', 'status', 'connect', 'verify']).describe('report → pull returns/metrics for the window. status → check connection (no API call). connect → how to get a Loop API key. verify → validate the saved key.'),
      brand: brandSchema.optional(),
      batchCount: z.coerce.number().int().optional().describe('Days of data for report (default 30).'),
    },
    handler: async (args) => {
      if (args.action === 'connect') {
        return {
          summary: 'Connect Loop Returns',
          instructions: 'Open the Loop tile in the Connections panel and enter your API key (Loop admin → Developers).',
        };
      }
      const actionMap = { report: 'loop-report', status: 'loop-status', verify: 'loop-verify' };
      return toEnvelope(await runBinary(ctx, actionMap[args.action], args));
    },
  }, tool, z, ctx));

  // ── cin7 ──────────────────────────────────────────────────
  // Cin7 inventory reporting and raw export (READ-ONLY: cin7.go, cin7_omni.go
  // and cin7_export.go ship no write verbs, enforced by source-scan tests).
  // Two products share the tile, picked on it (cin7Product) or auto-detected
  // from the id shape: Cin7 Core (Account ID + Application Key from Settings >
  // API) and Cin7 Omni (API username + API key from Settings > Integrations &
  // API > API v1). export is Omni-only and runs as a resumable background
  // job, like shipstation-export: it writes the brand's own data to local
  // disk only and never spends, so it never cards.
  tools.push(defineTool({
    name: 'cin7',
    description: 'Cin7 inventory data (read-only), Cin7 Core or Cin7 Omni. Actions: report (pull inventory/metrics for a window, batchCount = days, default 30); export (Cin7 Omni only: full raw pull of every Omni entity, sales orders, quotes, purchase orders, credit notes, payments, fees, payouts, stock, stock adjustments and transfers, production jobs, products, product options, categories, BOMs, serial numbers, contacts, branches, users, vouchers, to JSONL plus a manifest of counts, bytes and date coverage; runs as a background job you poll with jobs_poll, waits out Omni rate limits and resumes from a checkpoint; no dates = full history, or startDate+endDate or days; cin7DateField picks modified (default) or created dates for the window; outputDir picks the folder); status (connection check, no API call); connect (how to get Cin7 API credentials); verify (validate the saved credentials). Cin7 Core: Account ID + Application Key from Cin7 Core Settings > API. Cin7 Omni: API username + API key from Cin7 Omni Settings > Integrations & API > API v1. Enter them on the Cin7 tile.',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'cin7' },
    input: {
      action: z.enum(['report', 'export', 'status', 'connect', 'verify']).describe('report: pull inventory/metrics for the window. export: full raw JSONL export of Cin7 Omni as a background job (poll jobs_poll). status: check connection (no API call). connect: how to get Cin7 API credentials. verify: validate the saved credentials.'),
      brand: brandSchema.optional(),
      batchCount: z.coerce.number().int().optional().describe('Days of data for report (default 30).'),
      days: z.coerce.number().int().optional().describe('export: only records in the last N days (UTC). Ignored when startDate is given. Omit every date param for full history.'),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('export: window start, YYYY-MM-DD inclusive, UTC. Omit for full history.'),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('export: window end, YYYY-MM-DD inclusive, UTC. Default open-ended.'),
      cin7DateField: z.enum(['modified', 'created']).optional().describe('export: which date the window filters on, modified (default, catches edits) or created. Entities with only one date use that one.'),
      outputDir: z.string().optional().describe('export: absolute folder for the JSONL files and manifest.json. Must be empty or a previous run of the same export. Default: a cin7-export folder under the brand results.'),
    },
    handler: async (args) => {
      if (args.action === 'connect') {
        return {
          summary: 'Connect Cin7',
          instructions: 'Open the Cin7 tile in the Connections panel and pick your product. Cin7 Core: enter the Account ID and Application Key from Cin7 Core Settings > API. Cin7 Omni: in Cin7 Omni open Settings > Integrations & API > API v1, add an API connection with Read permission on the areas you need, then enter its API username and API key. Then run action "verify".',
        };
      }
      // export is a full-history pull that cannot finish inside the MCP call
      // boundary (Omni allows 60 calls a minute, 5000 a day), so it runs as a
      // background job (jobs_poll for status). The engine checkpoints every
      // page, so a retry resumes rather than restarts.
      if (args.action === 'export') {
        if (ctx.jobStore) {
          const job = startExportJob(ctx, 'cin7', 'cin7-export', args);
          return envelope.ok({
            data: {
              summary: 'Cin7 Omni raw export started in the background.',
              jobId: job.jobId,
              next_action: `Poll jobs_poll with jobId "${job.jobId}" until state is terminal, then read result for the manifest path. The files contain customer names and addresses: keep them where customer data is allowed.`,
            },
          });
        }
        return toEnvelope(await runBinary(ctx, 'cin7-export', args));
      }
      const actionMap = { report: 'cin7-report', status: 'cin7-status', verify: 'cin7-verify' };
      return toEnvelope(await runBinary(ctx, actionMap[args.action], args));
    },
  }, tool, z, ctx));

  // ── gorgias ───────────────────────────────────────────────
  // Gorgias helpdesk (READ-ONLY by construction: gorgias.go has exactly one
  // request helper, gorgiasGet, and gorgias_readonly_test.go fails the build
  // on any write verb). BYOK: Gorgias Settings → REST API gives a Base API
  // URL, a Username (the account email) and a Password (the API key), entered
  // on the Gorgias tile and vaulted brand-scoped. Every action returns
  // de-identified text: customer emails, phones, cards, addresses, order and
  // tracking numbers and names are replaced with typed placeholders in the
  // engine, and people are HMAC pseudonyms. `export` builds a full JSONL
  // corpus as a background job (checkpointed, resumable) and fails closed if
  // its leak scan finds a residual email, phone, or card number.
  //
  // REGRESSION GUARD (2026-09-28, gorgias-raw): `export` with raw:true runs
  // the SEPARATE engine action gorgias-export-raw, which writes customer
  // records verbatim (NOT de-identified) for a brand that has authorised it.
  // Three layers keep that from happening silently: mcp-approval-policy.js
  // resolves export+raw to 'export-raw', which is in CARDED_DESTRUCTIVE_ACTIONS
  // (a human clicks the card); the engine refuses without approved:true
  // (requireApproval); and the engine always drops health-related tickets.
  // A raw call must never reach the de-identified engine action or the other
  // way round, so the routing below keys on raw === true explicitly.
  tools.push(defineTool({
    name: 'gorgias',
    description: 'Gorgias helpdesk support data (read-only, de-identified). Actions: status (connection check, no API call); connect (how to get Gorgias API credentials); setup / verify (validate the saved credentials); tickets (list tickets in a window, filter by status / gorgiasChannel / gorgiasTags); ticket (one ticket transcript by gorgiasTicketId); customers (support volume by pseudonymous customer); tags (tag frequency); satisfaction (CSAT survey scores); macros (saved reply macros); stats (volume, channel mix, response and resolution times); export (full de-identified JSONL corpus plus manifest.json, runs as a background job, poll jobs_poll). export with raw:true writes the corpus WITHOUT de-identification (tickets, messages, customers, surveys, tags, macros, custom fields verbatim) for a brand that has authorised it; it always shows an approval card, always drops health-related tickets, and accepts gorgiasOptOutCsv (path to a CSV of customer emails to exclude). Window: days (default 30) or startDate / endDate (YYYY-MM-DD). Customer PII is replaced with typed placeholders like [EMAIL] and [ORDER_NUMBER]; de-identification is best-effort, so human review is required before sharing an export outside the company.',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'gorgias' },
    input: {
      action: z.enum(['status', 'connect', 'setup', 'verify', 'tickets', 'ticket', 'customers', 'tags', 'satisfaction', 'macros', 'stats', 'export']).describe('status → connection check (no API call). connect → how to get Gorgias API credentials. setup/verify → validate saved credentials. tickets → list tickets. ticket → one de-identified transcript. customers → per-customer volume (pseudonymous). tags → tag frequency. satisfaction → CSAT. macros → saved replies. stats → support KPIs. export → full de-identified corpus (background job).'),
      brand: brandSchema.optional(),
      days: z.coerce.number().int().optional().describe('Window length in days, ending now (default 30). Ignored when startDate is set.'),
      startDate: z.string().optional().describe('Window start, YYYY-MM-DD or RFC3339.'),
      endDate: z.string().optional().describe('Window end, YYYY-MM-DD (inclusive) or RFC3339. Defaults to now.'),
      status: z.enum(['open', 'closed', 'all']).optional().describe('Ticket status filter for tickets / stats / export (default all).'),
      limit: z.coerce.number().int().optional().describe('Max rows returned by tickets / customers / tags / macros.'),
      gorgiasTicketId: z.string().regex(/^\d+$/).optional().describe('Numeric Gorgias ticket id for action "ticket".'),
      gorgiasChannel: z.string().optional().describe('Channel filter, e.g. email, chat, sms, phone, facebook, instagram-direct-message.'),
      gorgiasTags: z.array(z.string()).optional().describe('Tag filter: a ticket matches if it carries ANY of these tags (case-insensitive).'),
      gorgiasMaxTickets: z.coerce.number().int().optional().describe('export only: cap on exported tickets (default: the whole window).'),
      raw: z.boolean().optional().describe('export only: true writes the corpus WITHOUT removing personal info (the brand must have authorised it). Always shows an approval card; health-related tickets are always excluded. Omit for the normal de-identified export.'),
      gorgiasOptOutCsv: z.string().optional().describe('raw export only: path to a CSV of customer emails (opt-outs, deletion requests) whose tickets and customer records are excluded.'),
      approved: z.boolean().optional().describe('Approval flag for the raw export. Set by the Electron approval card on user click; the engine REFUSES a raw export without it. Do not set true unless the user explicitly approved exporting un-de-identified customer data.'),
    },
    handler: async (args) => {
      if (args.action === 'connect') {
        return {
          summary: 'Connect Gorgias',
          instructions: 'In Gorgias open Settings → REST API and create an API key. The panel shows a Base API URL, a Username (your email) and a Password (the API key). Open the Gorgias tile in the Connections panel and enter those three values, then run action "verify".',
        };
      }
      // export is a full-history pull that cannot finish inside the MCP call
      // boundary, so it runs as a background job (jobs_poll for status). The
      // engine checkpoints every page, so a retry resumes rather than restarts.
      if (args.action === 'export' && args.raw === true) {
        const rawArgs = { ...args };
        delete rawArgs.raw;
        if (ctx.jobStore) {
          const job = startExportJob(ctx, 'gorgias', 'gorgias-export-raw', rawArgs);
          return envelope.ok({
            data: {
              summary: 'Gorgias RAW export (not de-identified, health-related tickets excluded) started in the background.',
              jobId: job.jobId,
              next_action: `Poll jobs_poll with jobId "${job.jobId}" until state is terminal, then read result for the manifest path. This corpus contains customer personal information: store it only where customer data is allowed.`,
            },
          });
        }
        return toEnvelope(await runBinary(ctx, 'gorgias-export-raw', rawArgs));
      }
      // The raw-only keys never ride along on a de-identified call.
      const plainArgs = { ...args };
      delete plainArgs.raw;
      delete plainArgs.gorgiasOptOutCsv;
      delete plainArgs.approved;
      if (args.action === 'export' && ctx.jobStore) {
        const job = startExportJob(ctx, 'gorgias', 'gorgias-export', plainArgs);
        return envelope.ok({
          data: {
            summary: 'Gorgias de-identified export started in the background.',
            jobId: job.jobId,
            next_action: `Poll jobs_poll with jobId "${job.jobId}" until state is terminal, then read result for the manifest path. The manifest's deidentification caveat applies: review before sharing.`,
          },
        });
      }
      return toEnvelope(await runBinary(ctx, 'gorgias-' + args.action, plainArgs));
    },
  }, tool, z, ctx));

  // ── quickbooks ────────────────────────────────────────────
  // QuickBooks Online accounting reporting (READ-ONLY — quickbooks.go ships
  // no write verbs). OAuth, NOT BYOK: connect runs the Intuit OAuth flow
  // (quickbooks-login) via the QuickBooks tile / platform_login, so there is
  // no 'verify' action — 'status' is the connection check.
  tools.push(defineTool({
    name: 'quickbooks',
    description: 'QuickBooks Online accounting reporting (read-only). Pulls revenue, expenses, and P&L-style stats into the dashboard. Actions: report (pull accounting metrics for a window — batchCount = days, default 30); status (connection check, no API call); connect (how to connect via OAuth). Connect by clicking the QuickBooks tile in the Connections panel — it runs the Intuit OAuth flow.',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'quickbooks' },
    input: {
      action: z.enum(['report', 'status', 'connect']).describe('report → pull accounting metrics for the window. status → check connection (no API call). connect → how to connect via OAuth.'),
      brand: brandSchema.optional(),
      batchCount: z.coerce.number().int().optional().describe('Days of data for report (default 30).'),
    },
    handler: async (args) => {
      if (args.action === 'connect') {
        return {
          summary: 'Connect QuickBooks',
          instructions: 'Click the QuickBooks tile in the Connections panel — it opens the Intuit OAuth sign-in (read-only scopes). Alternatively call mcp__merlin__platform_login with platform "quickbooks". Then use connection_status to verify.',
        };
      }
      const actionMap = { report: 'quickbooks-report', status: 'quickbooks-status' };
      return toEnvelope(await runBinary(ctx, actionMap[args.action], args));
    },
  }, tool, z, ctx));

  // ── shopify_payments ──────────────────────────────────────
  // Shopify Payments payout reporting (READ-ONLY — rides the existing
  // Shopify connection; there is no separate credential). No 'verify'
  // action: 'status' is the connection check and it passes iff Shopify is
  // connected.
  tools.push(defineTool({
    name: 'shopify_payments',
    description: 'Shopify Payments payout reporting (read-only). Pulls payouts, fees, and payment-method breakdowns via the existing Shopify connection. Actions: report (pull payouts/metrics for a window — batchCount = days, default 30); status (connection check — passes when Shopify is connected); connect (how to connect — rides the Shopify tile).',
    destructive: false,
    idempotent: true,
    preview: false,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'shopify_payments' },
    input: {
      action: z.enum(['report', 'status', 'connect']).describe('report → pull payouts/metrics for the window. status → check connection (passes when Shopify is connected). connect → how to connect (rides the Shopify tile).'),
      brand: brandSchema.optional(),
      batchCount: z.coerce.number().int().optional().describe('Days of data for report (default 30).'),
    },
    handler: async (args) => {
      if (args.action === 'connect') {
        return {
          summary: 'Connect Shopify Payments',
          instructions: 'Shopify Payments uses your existing Shopify connection — connect the Shopify tile if not already connected.',
        };
      }
      const actionMap = { report: 'shopify-payments-report', status: 'shopify-payments-status' };
      return toEnvelope(await runBinary(ctx, actionMap[args.action], args));
    },
  }, tool, z, ctx));

  // ── openai_ads ────────────────────────────────────────────
  // OpenAI / ChatGPT Ads — run + manage paid ads on OpenAI's ChatGPT ads
  // platform (api.ads.openai.com). SPENDS REAL MONEY, so destructive:true +
  // costImpact:'spend': the 'push' action routes through the host approval card
  // (SPEND_ACTIONS) with the cents-detector + budget context, and the binary
  // independently gates push with requireApproval + validateDailyBudget +
  // enforceMonthlyCap + recordActiveSpend (openai_ads.go). 'activate' is
  // SPEND-class too (it is in SPEND_ACTIONS, so it always cards: not 'push',
  // never in-cap eligible) and the engine gates it identically. Read actions
  // (account/campaigns/insights) auto-approve; pause only reduces spend.
  // Push creates everything PAUSED unless openaiAdsLaunchStatus is ACTIVE.
  // REGRESSION GUARD (2026-11-14, Hard-Won Rule 23): `approved`, `adSetId`,
  // `campaignName`, `adSetName`, `adName`, `targetAdSetId` and `ads[]` are read
  // by the engine (Command fields). Undeclared, strict mode rejects them, and
  // before this change `approved` was undeclared, so the engine's
  // requireApproval could never pass from an in-app call. Asserted end to end
  // in mcp-openai-ads-reachability.test.js.
  // Connect is BYOK: paste the key from ads.openai.com into the masked OpenAI
  // Ads tile (never in chat — it authorizes spend); 'verify' tests it.
  tools.push(defineTool({
    name: 'openai_ads',
    description: 'OpenAI / ChatGPT Ads: run and manage paid ads on the ChatGPT ads platform. Actions: account (ad-account info), campaigns (list), insights (daily impressions/clicks/spend plus totals and CTR/CPC/CPM; startDate + endDate for an exact window such as the Sun-Sat reporting week, otherwise batchCount days ending yesterday in the ad account timezone; campaignId/adId to scope), push (builds campaign + ad group + ads, created PAUSED unless the brand sets openaiAdsLaunchStatus ACTIVE; always pass campaignName, adSetName and an ad name; one ad via adHeadline + adImagePath, or up to 50 ads into ONE ad group via ads[]; campaignId adds a new ad group to an existing campaign, targetAdSetId adds ads to an existing ad group; titles 3-50 chars, body up to 100, images PNG/JPEG at least 640x640, checked before anything is created; spend action, approval card), activate (turn ON a campaignId, adSetId or adId; pass the parent campaignId with an ad group or ad so the budget gates use its real budget; spend action, approval card), budget (change an existing campaignId\'s DAILY budget to dailyBudget dollars, minimum $1; an increase runs the budget caps, a lifetime-budget campaign is refused, the stored budget is verified by read-back; spend action, approval card), pause (pause a campaignId, adSetId or adId), connect (how to paste your Ads API key), verify (test a saved key). Connect by pasting the key from ads.openai.com into the OpenAI Ads tile (masked, it authorizes ad spend). US beta.',
    destructive: true,
    idempotent: false,
    preview: false,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'openai_ads' },
    input: {
      action: z.enum(['account', 'campaigns', 'insights', 'push', 'activate', 'budget', 'pause', 'connect', 'verify']).describe('account/campaigns/insights → read. push → create campaign/ad group/ads (PAUSED by default; spend action, approval card). activate → turn a campaign/ad group/ad on (spend action, approval card). budget → set a campaignId\'s daily budget to dailyBudget (spend action, approval card). pause → pause a campaignId/adSetId/adId. connect → how to paste the API key. verify → test a saved key.'),
      brand: brandSchema,
      apiKey: z.string().optional().describe('OpenAI Ads API key to validate (verify only); from ads.openai.com.'),
      campaignName: z.string().optional().describe('push: name for a NEW campaign (3-1000 chars). Always pass one; "Merlin <headline>" is only a last-resort fallback. Ignored with campaignId/targetAdSetId.'),
      adSetName: z.string().optional().describe('push: name for the NEW ad group (3-1000 chars). Defaults to campaignName. Ignored with targetAdSetId.'),
      adName: z.string().optional().describe('push (single ad): the ad name (3-1000 chars). For bulk, set name on each ads[] item.'),
      adHeadline: z.string().optional().describe('push (single ad): ad title, 3-50 chars. Longer is refused before anything is created, never truncated.'),
      adBody: z.string().optional().describe('push (single ad): ad body, up to 100 chars (defaults to the title).'),
      adImagePath: z.string().optional().describe('push (single ad): creative image path or http(s) URL. Local files must be PNG or JPEG, at least 640x640.'),
      adLink: z.string().optional().describe('push: destination URL for every ad without its own link (falls back to the brand productUrl).'),
      ads: z.array(z.object({
        name: z.string().optional().describe('Ad name (3-1000 chars).'),
        imagePath: z.string().describe('Creative image path or http(s) URL (PNG/JPEG, at least 640x640).'),
        headline: z.string().describe('Ad title, 3-50 chars.'),
        body: z.string().optional().describe('Ad body, up to 100 chars (defaults to the title).'),
        link: z.string().optional().describe('Destination URL (defaults to adLink, then the brand productUrl).'),
      })).optional().describe('push (bulk): up to 50 ads created in ONE ad group in one call. Every ad is validated first; one bad ad fails the whole call before anything is created. Do not combine with adHeadline/adImagePath.'),
      dailyBudget: z.coerce.number().optional().describe('Daily budget in dollars (push/activate/budget). A new campaign gets a lifetime budget of dailyBudget × 30. With an existing campaign, its own budget is what is validated against your caps. budget: required, the new daily budget for campaignId, at least 1.'),
      campaignId: z.string().optional().describe('push: existing campaign to add a new ad group to (no new campaign, no new budget; its status is never changed). activate/pause: the campaign to act on, or the parent of adSetId/adId. budget: required, the campaign whose daily budget changes. insights: scope.'),
      targetAdSetId: z.string().optional().describe('push: existing ad group to add the new ads to (creates only ads). Pass its campaignId too so membership and the real budget are checked.'),
      adSetId: z.string().optional().describe('activate/pause: the ad group to act on.'),
      adId: z.string().optional().describe('Ad id (activate/pause/insights).'),
      approved: z.boolean().optional().describe('Approval flag for push, activate and budget. The Merlin approval card asks the user to confirm before it runs; the engine REFUSES each without it. Pass true only when the user asked for this exact launch or activation.'),
      batchCount: z.coerce.number().int().optional().describe('Insights: trailing days of data ending YESTERDAY in the ad account timezone (default 30). Ignored when startDate + endDate are set.'),
      // REGRESSION GUARD (2026-09-27, Hard-Won Rule 23): the engine reads
      // Command.StartDate/EndDate for openai-ads-insights (exact window, both or
      // neither). Undeclared, they are stripped here and a weekly deck can only
      // ask for a trailing window. Asserted end to end in
      // mcp-openai-ads-reachability.test.js.
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Insights: exact window start, YYYY-MM-DD inclusive (ad account timezone). Give with endDate; overrides batchCount. Use for exact calendar weeks, e.g. the Sun-Sat reporting week.'),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Insights: exact window end, YYYY-MM-DD inclusive. Give with startDate; must not be before startDate.'),
      force: z.boolean().optional().describe(SPEND_GUARD_FORCE_DESC),
    },
    handler: async (args) => {
      if (args.action === 'connect') {
        return {
          summary: 'Connect OpenAI Ads',
          instructions: 'Mint an Ads API key at ads.openai.com (Settings → API), then click the OpenAI Ads tile in the Connections panel and paste it into the masked field (never paste it in chat — it authorizes real ad spend). Then call mcp__merlin__openai_ads with action "verify" to confirm, or connection_status to check. US beta, no minimum spend.',
        };
      }
      const actionMap = {
        account: 'openai-ads-account',
        campaigns: 'openai-ads-campaigns',
        insights: 'openai-ads-insights',
        push: 'openai-ads-push',
        activate: 'openai-ads-activate',
        budget: 'openai-ads-budget',
        pause: 'openai-ads-pause',
        verify: 'openai-ads-verify',
      };
      return toEnvelope(await runBinary(ctx, actionMap[args.action], args));
    },
  }, tool, z, ctx));

  // ── unity_ads ─────────────────────────────────────────────
  // Unity Ads (Unity Grow) app-install campaigns: unified Advertiser API for
  // management, Advertising Statistics API v2 for reporting (unity_ads*.go).
  // Service-account auth (Key ID + Secret Key + Organization core ID), pasted
  // into the brand-scoped Unity Ads tile and verified before it is saved; it
  // never travels through chat, so the MCP surface declares no credential
  // fields and 'verify' only re-tests the saved account.
  // SPENDS REAL MONEY. Every one of the 11 writes is approval-gated twice: the
  // engine refuses each without approved:true (requireApproval, listed in
  // engine-approval-actions.json), and resolveMerlinAction maps each to a
  // carded host action. create-campaign, budget, bids and activate land on
  // SPEND_ACTIONS tokens whose card prints the exact dollar amounts; the rest
  // land on CARDED_DESTRUCTIVE_ACTIONS tokens. None maps to 'push', so none is
  // eligible for the in-cap auto-approve. Campaigns are created PAUSED.
  // REGRESSION GUARD (2026-12-17, unity-ads, Hard-Won Rule 23): every input
  // below is a real Command json tag (main.go), asserted together with the
  // per-action approval routing in mcp-unity-ads-reachability.test.js. Money
  // fields are dollars; the engine stores them as strings, so the handler
  // normalizes numbers to decimal strings before the --cmd JSON is built.
  const UNITY_ADS_ENGINE = {
    verify: 'unity-ads-verify', apps: 'unity-ads-apps', campaigns: 'unity-ads-campaigns',
    campaign: 'unity-ads-campaign', 'create-campaign': 'unity-ads-create-campaign',
    'update-campaign': 'unity-ads-update-campaign', budget: 'unity-ads-budget',
    bids: 'unity-ads-bids', targeting: 'unity-ads-targeting', activate: 'unity-ads-activate',
    pause: 'unity-ads-pause', creatives: 'unity-ads-creatives',
    'upload-creative': 'unity-ads-upload-creative', packs: 'unity-ads-packs',
    'create-pack': 'unity-ads-create-pack', 'assign-packs': 'unity-ads-assign-packs',
    'unassign-packs': 'unity-ads-unassign-packs', insights: 'unity-ads-insights',
  };
  const unityDollarString = (v) => {
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : undefined;
    return String(v).trim();
  };
  const unityNormalizeMoney = (args) => {
    const out = { ...args };
    if (out.unityTotalBudget !== undefined) out.unityTotalBudget = unityDollarString(out.unityTotalBudget);
    if (Array.isArray(out.unityCountryGroups)) {
      out.unityCountryGroups = out.unityCountryGroups.map((g) => ({ ...g, dailyLimit: unityDollarString(g && g.dailyLimit) }));
    }
    if (Array.isArray(out.unityBids)) {
      out.unityBids = out.unityBids.map((b) => {
        const row = { ...b };
        if (row.bid !== undefined) row.bid = unityDollarString(row.bid);
        if (row.maxBid !== undefined) row.maxBid = unityDollarString(row.maxBid);
        return row;
      });
    }
    return out;
  };
  // Unity's engine refusals say "pass force:true". Each override below was
  // refused first, and every forced spend call cards with the override
  // flagged (main.js FORCE_CARD_NOTE).
  const UNITY_FORCE_DESC = 'Override a Unity Ads engine refusal that explicitly says to pass force:true. Only set it AFTER that refusal was shown to the user and the user confirmed. Unity uses it for: a bid above the $25 per install or $50 ROAS max bid ceiling (or the brand\'s own), activate or budget when another live Unity campaign has no daily cap (counts that campaign as $0 toward the monthly caps, which can let real spend pass them), creating a campaign, creative or pack whose name already exists, a bids replace that clears every bid, and removing the last creative pack from a live campaign. Never set it on a first attempt. It does not skip the approval card, the spend pause or the daily budget cap.';
  const UNITY_CONNECT_TEXT = 'Unity Ads connects with a service account, never through chat. In the Unity dashboard open Settings > API management > Service accounts, create one, give it the Advertise API organization roles (Apps, Campaigns, Bids, Budgets, Targeting, Creative Packs) and the Advertise Stats API Viewer role, then create a key. Click the Unity Ads tile in the Connections panel and paste the Key ID, the Secret Key and your Organization core ID (Settings > Organization). Merlin checks them with Unity before saving. Then call mcp__merlin__unity_ads with action "verify" to re-test, or connection_status to check.';
  tools.push(defineTool({
    name: 'unity_ads',
    description: 'Unity Ads: run app-install campaigns on the Unity Ads network (mobile games and apps; for an app that is live in the App Store or Google Play, not for websites or online stores). Reads: verify (re-test the saved service account, report API access and apps), apps (the organization\'s apps), campaigns (list; unityLiveOnly for running ones), campaign (one campaignId with budget, bids and targeting), creatives, packs (creative packs), insights (spend, installs, CPI, D7 revenue and ROAS from Unity reporting, UTC dates, unityBreakdowns campaign/creativePack/country/app/platform). Writes, each refused by the engine without approved:true: create-campaign (always created PAUSED; needs campaignName, unityOptimizationType cpi/roas/appEventConversion, dailyBudget dollars and unityBids per country; spend card), budget (daily budget, total budget or country caps; spend card), bids (per-country bids in dollars, merge or replace; spend card), activate (turn a campaign ON, starts spending; spend card), update-campaign (name, schedule, attribution links), targeting (device, OS, region and source allow or block lists), pause (stops spend, up to 20 campaignIds; the emergency brake, so it runs with no approval card), upload-creative (video, end card or playable files), create-pack, assign-packs and unassign-packs (creative packs on a campaign). update-campaign, targeting, upload-creative, create-pack, assign-packs and unassign-packs show an approval card; an update-campaign that only renames does not. Spend rules the engine enforces: a campaign caps spend with ONE dailyBudget or with unityCountryGroups, never both, so budget refuses a call that sends both; activate and budget add up every live Unity campaign against the monthly caps and refuse when that list cannot be read, or when another live campaign has no daily cap (fix that campaign\'s cap, or force:true counts it as $0 only after the user confirms); an ambiguous create or a Unity server error is re-read and reported as what Unity really holds. Bids above $25 per install or $50 ROAS max bid are refused unless force:true. Organizations still on Unity\'s old dashboard can only be read. connect explains the tile setup.',
    destructive: true,
    idempotent: false,
    preview: false,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'unity_ads' },
    input: {
      action: z.enum(['connect', 'verify', 'apps', 'campaigns', 'campaign', 'create-campaign', 'update-campaign', 'budget', 'bids', 'targeting', 'activate', 'pause', 'creatives', 'upload-creative', 'packs', 'create-pack', 'assign-packs', 'unassign-packs', 'insights']).describe('connect = how to connect in the Unity Ads tile. verify/apps/campaigns/campaign/creatives/packs/insights = reads. create-campaign (PAUSED), budget, bids, activate = spend actions, approval card with the dollar amounts. update-campaign, targeting, upload-creative, create-pack, assign-packs, unassign-packs = writes, approval card (a rename-only update-campaign has none). pause = stops spend, no card.'),
      brand: brandSchema,
      unityApplicationId: z.string().optional().describe('Unity app UUID to act on. Defaults to the brand\'s saved app, or the organization\'s only app; with several apps and none saved, the engine lists them so you can pick.'),
      campaignId: z.string().optional().describe('Unity campaign id (24 hex characters). Required for campaign, update-campaign, budget, bids, targeting, activate, pause (one campaign), assign-packs, unassign-packs; optional insights filter.'),
      campaignIds: z.array(z.string()).optional().describe('pause: up to 20 campaign ids at once (instead of campaignId).'),
      campaignName: z.string().optional().describe('create-campaign: the campaign name (required, explicit). update-campaign: new name.'),
      unityOptimizationType: z.enum(['cpi', 'roas', 'appEventConversion']).optional().describe('create-campaign: cpi = pay per install, roas = target return on ad spend, appEventConversion = optimize for an in-app event.'),
      unityCpiType: z.enum(['manual', 'automaticMaxBid']).optional().describe('create-campaign cpi: manual bids per country, or automaticMaxBid.'),
      unityRoasType: z.enum(['iap', 'adRevenue', 'hybrid']).optional().describe('create-campaign roas: revenue that counts (in-app purchases, ad revenue, or both).'),
      unityAppEventType: z.enum(['levelComplete', 'purchase', 'retention']).optional().describe('create-campaign appEventConversion: the event to optimize for.'),
      unitySdkEventNames: z.array(z.string()).optional().describe('create-campaign appEventConversion: SDK event names that count.'),
      unityPostInstallWindow: z.enum(['D0', 'D1', 'D3', 'D7', 'D14', 'D28']).optional().describe('create-campaign: post-install window for roas or appEventConversion.'),
      unityCreativeTesting: z.boolean().optional().describe('create-campaign cpi manual: turn on Unity creative testing.'),
      unityStart: z.string().optional().describe('create-campaign / update-campaign: start time, RFC 3339 UTC (e.g. 2026-12-20T00:00:00Z).'),
      unityEnd: z.string().optional().describe('create-campaign / update-campaign: end time, RFC 3339 UTC. update-campaign: an empty string removes the end date.'),
      dailyBudget: z.coerce.number().optional().describe('Daily budget in DOLLARS. create-campaign: required (Unity campaigns are never uncapped). budget: new daily budget. Checked against maxDailyAdBudget and the monthly caps.'),
      unityTotalBudget: z.coerce.number().optional().describe('create-campaign / budget: total (lifetime) budget in dollars.'),
      unityCountryGroups: z.array(z.object({
        name: z.string().describe('Group name'),
        countries: z.array(z.string()).describe('ISO country codes, e.g. ["US","CA"]'),
        dailyLimit: z.coerce.number().describe('Daily cap for this group in dollars'),
      })).optional().describe('create-campaign / budget: per-country-group daily caps in dollars (instead of one daily budget). budget never switches a campaign between the two cap styles.'),
      unityBids: z.array(z.object({
        country: z.string().describe('ISO country code, e.g. US'),
        bid: z.coerce.number().optional().describe('cpi / appEventConversion: bid in dollars per install or event'),
        sourceAppId: z.string().optional().describe('cpi: bid for one source app only'),
        roasTargetPercent: z.coerce.number().optional().describe('roas: target as a percent (150 = 1.5x return)'),
        maxBid: z.coerce.number().optional().describe('roas: optional maximum bid in dollars'),
      })).optional().describe('create-campaign (required) / bids: per-country bids. Bids above $25 per install (or $50 ROAS max bid, or the brand\'s own ceiling) are refused unless force:true.'),
      unityBidMode: z.enum(['merge', 'replace']).optional().describe('bids: merge (default) changes only the listed countries; replace makes this list the full bid set.'),
      unityTargeting: z.record(z.any()).optional().describe('targeting: Unity targeting object, e.g. {"appleDevice":{"osMinVersion":"15.0"},"blocklistSources":["<source id>"]}. A list you send REPLACES Unity\'s list (an empty list clears it); fields you leave out are unchanged.'),
      unityAttribution: z.object({
        clickUrl: z.string().describe('Attribution click URL'),
        startUrl: z.string().describe('Attribution start (impression) URL'),
        viewUrl: z.string().optional().describe('Optional view URL'),
      }).optional().describe('create-campaign / update-campaign: attribution (MMP) tracking links.'),
      unityPackIds: z.array(z.string()).optional().describe('create-campaign: packs to attach. assign-packs / unassign-packs: the creative pack ids.'),
      unityCreativeId: z.string().optional().describe('creatives: show one creative.'),
      unityCreativeName: z.string().optional().describe('upload-creative: the creative name (required).'),
      unityCreativeKind: z.enum(['video', 'squareEndCard', 'endCardPair', 'playable']).optional().describe('upload-creative: what the files are.'),
      unityFiles: z.array(z.string()).optional().describe('upload-creative: local file paths. endCardPair = [portrait, landscape].'),
      unityLanguage: z.string().optional().describe('upload-creative: creative language code (e.g. en).'),
      unityOrientation: z.enum(['landscape', 'portrait', 'both']).optional().describe('upload-creative playable: orientation.'),
      unityPackName: z.string().optional().describe('create-pack: the pack name (required).'),
      unityPackType: z.enum(['video', 'playable', 'video+playable']).optional().describe('create-pack: pack type.'),
      unityCreativeIds: z.array(z.string()).optional().describe('create-pack: the creative ids in the pack.'),
      unityAppleProductPageId: z.string().optional().describe('create-pack: optional App Store custom product page id.'),
      unityAndroidStoreListing: z.string().optional().describe('create-pack: optional Google Play custom store listing.'),
      unityPackNameFilter: z.string().optional().describe('packs: only packs whose name contains this text.'),
      unityLiveOnly: z.boolean().optional().describe('campaigns: only running campaigns.'),
      unityIncludeAttribution: z.boolean().optional().describe('apps: include each app\'s attribution settings.'),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('insights: first day, YYYY-MM-DD (UTC), inclusive.'),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('insights: last day, YYYY-MM-DD (UTC), inclusive.'),
      unityBreakdowns: z.array(z.enum(['campaign', 'creativePack', 'country', 'app', 'platform'])).optional().describe('insights: split the numbers by these.'),
      unityRevenueWindow: z.coerce.number().int().optional().describe('insights: revenue window in days, one of 0, 1, 3, 7, 14, 21, 28 (default 7).'),
      unityTotals: z.boolean().optional().describe('insights: add a totals row.'),
      approved: z.boolean().optional().describe('Approval flag for every write (create-campaign, update-campaign, budget, bids, targeting, activate, pause, upload-creative, create-pack, assign-packs, unassign-packs). The engine refuses each without it. Every write except pause and a rename-only update-campaign also shows the user a Merlin approval card. Pass true only when the user asked for that exact change.'),
      force: z.boolean().optional().describe(UNITY_FORCE_DESC),
    },
    // Handler does NOT auto-set args.approved: the binary refuses every write
    // without it, and the host approval card gates the call first (pause and
    // a rename-only update-campaign auto-approve, see mcp-approval-policy.js).
    handler: async (args) => {
      if (args.action === 'connect') {
        return { summary: 'Connect Unity Ads', instructions: UNITY_CONNECT_TEXT };
      }
      const engineAction = UNITY_ADS_ENGINE[args.action];
      if (!engineAction) return toEnvelope({ text: `Unknown Unity Ads action "${args.action}".`, error: true });
      return toEnvelope(await runBinary(ctx, engineAction, unityNormalizeMoney(args)));
    },
  }, tool, z, ctx));

  // ── reddit_organic + reddit_organic_post ──────────────────
  // Reddit organic prospecting. Split into TWO tools per Gitar review on
  // PR #224: the read+staging surface (scan, draft) is idempotent — same
  // thread + same draft inputs produce the same draft, retries are safe.
  // The publish surface (post) is INHERENTLY non-idempotent — every call
  // makes a new comment on Reddit. A blanket `idempotent: true` on the
  // combined tool would let an LLM-supplied idempotencyKey cache a
  // failed post and refuse to retry on transient errors (the
  // wrapHandler idempotency cache stores ALL successful results,
  // including is_error envelopes that aren't network failures).
  //
  // Splitting also makes the cost model visible: scan/draft are pure
  // API reads; post mutates the Reddit account's public footprint and
  // is what the 7-layer compliance preflight gates.
  //
  // Wholly distinct from reddit_ads (which buys spend). Organic is
  // gated by the binary's 7-layer compliance preflight (TCPA-style
  // checks: subreddit rules, account-age, karma floor, recent-post
  // dedup, mod-removal cool-down, rate limits, opt-in language). A
  // failed gate REFUSES the post (no auto-fix) so a paying user's
  // Reddit account never gets shadow-banned by Merlin.
  //
  // REGRESSION GUARD (2026-05-06, codex API audit P1 #3): binary CLI
  // actions (reddit-prospect-scan / -draft / -post) shipped without an
  // MCP tool. The legacy reddit_ads tool only exposed paid actions;
  // organic was binary-only.
  // REGRESSION GUARD (2026-05-06, Gitar review on PR #224): split into
  // reddit_organic (read+staging, idempotent) + reddit_organic_post
  // (publish, NOT idempotent). Combining a destructive non-idempotent
  // action with idempotent reads under a single tool created an
  // idempotency-cache poisoning risk on retried posts.
  tools.push(defineTool({
    name: 'reddit_organic',
    description: 'Reddit organic prospecting (reads + staging — see reddit_organic_post for the publish action). Actions: scan (search target subreddits for high-intent questions matching the brand\'s keywords), draft (write a compliant reply for a flagged thread; passes through the 7-layer compliance preflight). Both actions are idempotent — same inputs produce the same output, retries are safe.',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'reddit_organic' },
    input: {
      action: z.enum(['scan', 'draft']).describe('Operation'),
      brand: brandSchema,
      subreddit: z.string().optional().describe('Target subreddit (without r/ prefix). Required for scan when limiting scope; optional for draft (inferred from the threadId).'),
      keywords: z.array(z.string()).optional().describe('Keywords to filter scan results. Each keyword is matched against title + selftext. Required for scan.'),
      threadId: z.string().optional().describe('Reddit submission ID (e.g. "t3_abc123") for draft. The 7-layer compliance preflight uses this to look up the parent thread state.'),
      replyBody: z.string().optional().describe('Override the drafted body. The 7-layer compliance preflight still runs; user-edited bodies are not bypass paths.'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'reddit-prospect-' + args.action, args)),
  }, tool, z, ctx));

  // ── reddit_organic_post ───────────────────────────────────
  // Publish a drafted Reddit comment. This is the only action that
  // mutates Reddit's public state, so it lives in its own tool with
  // destructive:true + idempotent:false (matching the actual semantic
  // — every call produces a new public comment) + preview:false (the
  // user already reviewed the draft via the draft action; chaining
  // another preview gate would be UX friction with no upside).
  tools.push(defineTool({
    name: 'reddit_organic_post',
    description: 'Publish a drafted Reddit comment (the publish step of the reddit_organic flow). Each call produces a NEW public comment on Reddit — NOT idempotent, retries create duplicate posts. Runs through the binary\'s subreddit-rules / karma-floor / mod-cooldown gate and REFUSES on failure — there is no auto-fix path. Per-account daily-post caps live in the binary.',
    destructive: true,
    idempotent: false,
    preview: false,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'reddit_organic' },
    input: {
      brand: brandSchema,
      draftId: z.string().describe('Draft ID returned by reddit_organic action="draft" — passed here to publish it.'),
      replyBody: z.string().optional().describe('Override the drafted body. The 7-layer compliance preflight still runs; user-edited bodies are not bypass paths.'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'reddit-prospect-post', args)),
  }, tool, z, ctx));

  // ── trendtrack ────────────────────────────────────────────
  // TrendTrack ecommerce intelligence — Shopify store discovery,
  // ad library, email library, trend signals.
  //
  // REGRESSION GUARD (2026-08-22, Rule 23 reachability): the ad library
  // (trendtrackDiscoverAds, trendtrack.go) shipped and was called only by
  // palantir-ideas and competitor-breakdown — and palantir-ideas has no MCP
  // route of its own, so no agent could ever ask for a competitor's ads and
  // get creative back. Nothing failed: no type error, no 404, just a product
  // that silently could not do the thing. discover-ads / download-ad are that
  // door. Store discovery, email library, and trend signals are still
  // engine-side only; if you wire one, add it to this enum in the SAME PR.
  //
  // REGRESSION GUARD (2026-05-06, codex API audit P1 #3): binary CLI
  // actions (trendtrack-status, trendtrack-verify-key) shipped without
  // an MCP tool, so the LLM had no path to surface "your TrendTrack
  // key is invalid" in chat.
  tools.push(defineTool({
    name: 'trendtrack',
    description: 'TrendTrack competitor ad intelligence. discover-ads searches the 250M-ad library by competitor domain, brand name, or ad copy and returns creative metadata plus media URLs; download-ad saves the image or video of one discovered ad to <outputDir>/competitor-ads/ so it can be viewed and analysed. status / verify-key are connection checks. discover-ads costs 1 TrendTrack credit per returned ad, so keep limit small (default 10, max 30); download-ad is free because it reads the local index discover-ads wrote. Store discovery, email library, and trend signals are not yet exposed.',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'trendtrack' },
    input: {
      action: z.enum(['status', 'verify-key', 'discover-ads', 'download-ad']).describe('Operation'),
      brand: brandSchema.optional(),
      apiKey: z.string().optional().describe('TrendTrack API key — verify-key only. Never required for the other actions, which read the stored key.'),
      trendtrackSearch: z.array(z.string()).optional().describe('discover-ads: search terms. Domains (courtyard.io), brand names (Arena Club), or ad-copy keywords, depending on trendtrackSearchType.'),
      trendtrackSearchType: z.enum(['domain', 'brand', 'website', 'adCopy', 'urlContains']).optional().describe('discover-ads: how to interpret trendtrackSearch. Default domain.'),
      trendtrackKeywordMode: z.enum(['any', 'all']).optional().describe('discover-ads: combine multiple search terms with any (OR) or all (AND).'),
      trendtrackSortBy: z.enum(['reach', 'reachDelta7d', 'longestRunning', 'newest', 'relevance']).optional().describe('discover-ads: ranking. Default reach. longestRunning surfaces proven evergreen winners.'),
      trendtrackOrder: z.enum(['asc', 'desc']).optional().describe('discover-ads: sort direction.'),
      trendtrackMediaType: z.enum(['image', 'video']).optional().describe('discover-ads: restrict to image or video creatives. Omit for both.'),
      trendtrackStatus: z.enum(['active', 'inactive']).optional().describe('discover-ads: restrict to currently-running or retired ads. Omit for both.'),
      trendtrackMinReach: z.coerce.number().int().optional().describe('discover-ads: minimum estimated reach.'),
      trendtrackMinSpend: z.coerce.number().optional().describe('discover-ads: minimum estimated spend in dollars.'),
      trendtrackPage: z.coerce.number().int().optional().describe('discover-ads: 1-based page for pagination. Each page costs credits again.'),
      limit: z.coerce.number().int().optional().describe('discover-ads: max ads to return, 1 credit each. Default 10, capped at 30.'),
      adId: z.string().optional().describe('download-ad: the adId from a prior discover-ads result.'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'trendtrack-' + args.action, args)),
  }, tool, z, ctx));

  // ── reddit_ads ───────────────────────────────────────────
  tools.push(defineTool({
    name: 'reddit_ads',
    description: 'Reddit Ads — manage campaigns, ad groups, ads, and check performance.',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'reddit_ads' },
    preview: false,
    input: {
      action: z.enum(['accounts', 'campaigns', 'adgroups', 'ads', 'insights', 'create-campaign', 'create-ad', 'kill']).describe('Operation'),
      brand: brandSchema,
      campaignId: z.string().optional().describe('Campaign ID'),
      adId: z.string().optional().describe('Ad or ad group ID'),
      campaignName: z.string().optional().describe('Campaign name'),
      dailyBudget: z.number().optional().describe('Daily budget in DOLLARS (not cents). Example: pass 10 for $10/day, 50 for $50/day, 200 for $200/day. NEVER pre-convert to cents — Merlin handles the cents conversion internally when calling the platform\'s API. If the user says "$10 a day", pass 10. If unsure, ask the user.'),
      adHeadline: z.string().optional().describe('Ad headline'),
      adLink: z.string().optional().describe('Destination URL'),
      // REGRESSION GUARD (2026-09-04, Rule 23): the engine's Command.Bid
      // (main.go json:"bid") is now the ONLY source of the Reddit CPM bid on
      // create-ad. It used to be derived from dailyBudget, which conflated a
      // per-thousand-impression price with a per-day budget. Zod strips
      // undeclared keys, so without this line the bid never reaches the engine
      // and every ad silently takes the platform default — the shipped-but-
      // unreachable failure mode, with no error anywhere.
      bid: z.number().optional().describe('CPM bid in USD (dollars, not cents, not micros) for create-ad — the price per thousand impressions, NOT a budget. Never derive it from dailyBudget; the two are unrelated. Omit for the platform default.'),
      batchCount: z.coerce.number().int().optional().describe('Days of data (for insights)'),
      force: z.boolean().optional().describe(SPEND_GUARD_FORCE_DESC),
    },
    handler: async (args) => {
      const budgetError = validateBudget(ctx, args, 'Reddit');
      if (budgetError) return validationEnvelope(budgetError);
      return toEnvelope(await runBinary(ctx, 'reddit-' + args.action, args));
    },
  }, tool, z, ctx));

  // ── linkedin_ads ─────────────────────────────────────────
  tools.push(defineTool({
    name: 'linkedin_ads',
    description: 'LinkedIn Ads — manage campaigns, creatives, budgets, and check performance.',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'linkedin' },
    preview: false,
    input: {
      action: z.enum(['accounts', 'campaigns', 'setup', 'push', 'insights', 'kill', 'duplicate', 'budget']).describe('Operation'),
      brand: brandSchema,
      campaignId: z.string().optional().describe('Campaign ID or URN'),
      adId: z.string().optional().describe('Creative ID or URN'),
      campaignName: z.string().optional().describe('Campaign name'),
      dailyBudget: z.number().optional().describe('Daily budget in DOLLARS (not cents). Example: pass 10 for $10/day, 50 for $50/day, 200 for $200/day. NEVER pre-convert to cents — Merlin handles the cents conversion internally when calling the platform\'s API. If the user says "$10 a day", pass 10. If unsure, ask the user.'),
      adHeadline: z.string().optional().describe('Ad headline'),
      adBody: z.string().optional().describe('Ad body text'),
      adLink: z.string().optional().describe('Destination URL'),
      adImagePath: z.string().optional().describe('Path to an image for a single-image sponsored creative (push). When set, Merlin uploads the image to the sponsoring organization, creates a Direct Sponsored Content post, and builds the creative from it. Requires an organization-backed ad account. Omit for a text/link creative.'),
      batchCount: z.coerce.number().int().optional().describe('Days of data (for insights)'),
      force: z.boolean().optional().describe(SPEND_GUARD_FORCE_DESC),
    },
    handler: async (args) => {
      const budgetError = validateBudget(ctx, args, 'LinkedIn');
      if (budgetError) return validationEnvelope(budgetError);
      return toEnvelope(await runBinary(ctx, 'linkedin-' + args.action, args));
    },
  }, tool, z, ctx));

  // ── snapchat ─────────────────────────────────────────────
  // Snapchat Marketing API (snapchat.go + snapchat_build.go). Read surface
  // (status, ad-accounts, campaigns, insights, pixels, audiences, ad-squads,
  // ads), the status flips (kill = pause, activate = resume one campaign;
  // batch-status = ACTIVE or PAUSED on many campaigns, ad squads and ads by
  // explicit typed ids, cap-checked on ACTIVE, every write read back), the
  // budget change (budget = new daily budget on one ad squad or campaign,
  // monthly + aggregate + account daily caps, one-field write, read back;
  // dryRun:true previews, see snapchat_budget.go), and the build surface (create-audience, create-campaign, create-ad-squad,
  // build-architecture). Every write is gated on cmd.Approved by
  // requireApproval in the binary AND on the host approval card
  // (mcp-approval-policy.js resolveMerlinAction, Hard-Won Rule 19).
  // build-architecture defaults to a dry run (zero writes); only an explicit
  // dryRun:false routes to the carded SPEND path. Everything is created
  // PAUSED. Ad creation (snapchat_ads.go): upload-media, create-creative,
  // create-ad and bulk-push; ads are always created PAUSED. Dynamic Product
  // Ads (snapchat_dpa.go, snapchat_dpa_read.go): catalogs and pixel-stats
  // and profiles are reads; create-product-set and create-dynamic-template
  // are approval-gated writes; dpa-setup is a
  // dry run unless dryRun:false, which builds a PAUSED catalog campaign with
  // budgeted ad squads and routes to the carded SPEND path like a real build.
  tools.push(defineTool({
    name: 'snapchat',
    description: 'Snapchat Ads: check the connection, list or switch ad accounts, list campaigns, pull spend/impressions/swipes/purchases/ROAS for campaigns, ad squads or ads over a date range, pause (kill) or resume (activate) a campaign, turn many campaigns, ad squads and ads on or off at once (batch-status; ad squads and ads are created PAUSED, so after a build or bulk-push use batch-status ACTIVE on the ad squads and ads, then the campaign), change the daily budget of one ad squad or campaign (budget; verified after the change, and it warns when an ad squad budget is above its campaign daily budget), list pixels (with 7-day event counts), audiences (size and targetable status), ad squads and ads, and build a full prospecting + retargeting structure. build-architecture plans pixel audiences (30D site visitors, 30D add-to-cart, 30D and 180D purchasers), an optional customer-list lookalike, a Broad_Prospecting_ABO campaign (purchasers and customers excluded) and a Retargeting_ABO campaign (visitors and cart abandoners, purchasers excluded). It is a DRY RUN by default and writes nothing; pass dryRun:false with approval to create it, all PAUSED. create-audience, create-campaign and create-ad-squad build single objects, PAUSED. Ads: bulk-push uploads vertical 9:16 images or videos (1080x1920; images JPG/PNG under 5MB, videos MP4 H.264 3 to 180 seconds), creates one Web View creative per ad (headline up to 34 characters, link tagged with UTMs) and one PAUSED ad per creative in an existing ad squad, skipping ad names that already exist there. upload-media, create-creative and create-ad do the same steps one at a time. Every creative needs the brand Snapchat Public Profile id (snapchatProfileId, remembered for the brand after first use). Dynamic Product Ads (catalog ads): catalogs reports each catalog with its feeds, latest feed upload, product sets with product counts, dynamic templates and whether a pixel is linked, plus the problems that block DPA; pixel-stats breaks pixel events down by event type for one domain; create-product-set creates one product set from a filter; dpa-setup plans (dry run, default) or, with dryRun:false and approval, builds a PAUSED catalog campaign with one dynamic product ad per ad squad (prospecting, add-to-cart without purchase, or viewed without add-to-cart), every ad squad and ad PAUSED. dpa-setup creates the dynamic template when the ad account has none and finds the Public Profile itself when the organization has exactly one, so Snap Ads Manager is not needed; create-dynamic-template makes a template on its own, and profiles lists the Public Profiles.',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'snapchat' },
    preview: false,
    input: {
      action: z.enum(['status', 'ad-accounts', 'campaigns', 'insights', 'kill', 'activate', 'batch-status', 'budget', 'pixels', 'audiences', 'ad-squads', 'ads', 'create-audience', 'create-campaign', 'create-ad-squad', 'build-architecture', 'upload-media', 'create-creative', 'create-ad', 'bulk-push', 'catalogs', 'pixel-stats', 'create-product-set', 'dpa-setup', 'create-dynamic-template', 'profiles']).describe('status = connection + selected ad account. ad-accounts = list accounts the login can see (pass snapchatAdAccountId to switch). campaigns = list campaigns. insights = performance over a date range. kill = pause a campaign. activate = resume a paused campaign. batch-status = set batchStatus (ACTIVE or PAUSED) on up to 50 objects listed by id in campaignIds, adSquadIds and adIds; activation is checked against maxDailyAdBudget (ad squads add their budget, ads add none) and is refused as a whole if over it, pausing never is; each object is verified after the change. budget = set the daily budget (dailyBudget, dollars) of ONE ad squad (targetAdSetId) or ONE campaign (campaignId), never both; only that budget changes, it is checked against maxDailyAdBudget (also as the account total), maxMonthlyAdSpend and the cross-platform monthly cap, and it is re-read to confirm; dryRun:true shows the current and new budget and writes nothing. pixels = list pixels with 7-day event counts. audiences = list audiences (segments) with size and targetable status. ad-squads = list ad squads (optionally one campaign). ads = list ads (optionally one ad squad via targetAdSetId). create-audience = create one audience (audienceType pixel, customer-list or lookalike). create-campaign = create one PAUSED campaign. create-ad-squad = create one PAUSED ad squad. build-architecture = plan (dry run, default) or build the full prospecting + retargeting structure. upload-media = upload one 9:16 image or video and wait until Snapchat has processed it. create-creative = create one Web View creative from uploaded media. create-ad = create one PAUSED ad from a creative in an ad squad. bulk-push = upload, create creatives and create PAUSED ads for up to 50 ads in one ad squad. catalogs = list product catalogs with feeds, product sets, templates, linked pixels and DPA readiness problems (optionally one catalogId). pixel-stats = pixel events by event type for a domain over the last days (default 7, max 28). create-product-set = create one product set (productSetName + productSetFilter) in a catalog; a set with the same name is reused. dpa-setup = plan (dry run, default) or build a PAUSED Dynamic Product Ads campaign from dpaSquads; with no dynamic template on the ad account it plans one and, on a real run, creates and re-reads it before anything else; with no snapchatProfileId it looks up the Public Profile and uses it when there is exactly one. create-dynamic-template = create one dynamic template (default name "<brand> Catalog Default", layout FILL_WIDTH, text fields title and price); a template with the same name is reused. profiles = list the Public Profiles (id, display name, username) of the organization that owns the ad account.'),
      brand: brandSchema,
      campaignId: z.string().optional().describe('Snapchat campaign id (UUID) for kill, activate, budget (the campaign whose daily budget changes), campaign-level insights, ad-squads (scope to one campaign), or create-ad-squad (the parent campaign)'),
      batchStatus: z.enum(['ACTIVE', 'PAUSED']).optional().describe('batch-status: the status to set on every listed object (required)'),
      campaignIds: z.array(z.string()).optional().describe('batch-status: Snapchat campaign ids (UUIDs) to change'),
      adSquadIds: z.array(z.string()).optional().describe('batch-status: Snapchat ad squad ids (UUIDs) to change'),
      adIds: z.array(z.string()).optional().describe('batch-status: Snapchat ad ids (UUIDs) to change. campaignIds + adSquadIds + adIds: 1 to 50 ids in total.'),
      dryRun: z.boolean().optional().describe('build-architecture and dpa-setup. Defaults to true: returns the full plan and payloads and writes nothing. Pass false (with approved:true) only when the user has reviewed the plan and asked to build it. budget is the opposite: it writes unless dryRun is true, which previews the current and new budget and writes nothing.'),
      snapchatPixelId: z.string().optional().describe('Pixel id to use for pixel audiences and PIXEL_* optimization (also scopes pixel-stats to one pixel and picks the dpa-setup pixel). Required only when the account has several pixels and none clearly fires the most.'),
      audienceType: z.enum(['pixel', 'customer-list', 'lookalike']).optional().describe('create-audience: pixel = website visitors by event; customer-list = upload a CSV of emails and phones (hashed locally before upload); lookalike = expand a customer-list seed'),
      audienceName: z.string().optional().describe('create-audience: explicit audience name (required)'),
      audienceEvent: z.enum(['PAGE_VIEW', 'VIEW_CONTENT', 'ADD_CART', 'START_CHECKOUT', 'PURCHASE', 'SIGN_UP', 'ADD_BILLING', 'SEARCH', 'SUBSCRIBE', 'START_TRIAL', 'ADD_TO_WISHLIST', 'LIST_VIEW']).optional().describe('create-audience pixel: the event that qualifies a visitor (default PAGE_VIEW)'),
      audienceDescription: z.string().optional().describe('create-audience customer-list: optional audience description'),
      audienceRetentionDays: z.coerce.number().int().optional().describe('create-audience pixel: lookback window in days (1 to 395, default 30)'),
      inputPath: z.string().optional().describe('create-audience customer-list: path to the CSV (email in column 1, phone in column 2; a raw Shopify customer export works)'),
      sourceAudienceId: z.string().optional().describe('create-audience lookalike: the customer-list seed audience id. build-architecture: optional customer-list seed; when set, the plan adds a lookalike prospecting ad squad and excludes the seed from prospecting.'),
      lookalikeCountry: z.string().optional().describe('Lookalike country code (default us)'),
      lookalikeType: z.enum(['BALANCE', 'SIMILARITY', 'REACH']).optional().describe('Lookalike type (default BALANCE)'),
      campaignName: z.string().optional().describe('create-campaign / dpa-setup: explicit campaign name (required)'),
      adSetName: z.string().optional().describe('create-ad-squad: explicit ad squad name (required). bulk-push: pick the target ad squad by name instead of targetAdSetId (add campaignId if the name is not unique).'),
      dailyBudget: z.coerce.number().optional().describe('Daily budget in dollars per ad squad (create-ad-squad, build-architecture; minimum 5, default 5 for the build). budget: the new daily budget in dollars for the ad squad or campaign (minimum 5). Validated against maxDailyAdBudget.'),
      optimizationGoal: z.enum(['PIXEL_PURCHASE', 'PIXEL_ADD_TO_CART', 'PIXEL_PAGE_VIEW', 'PIXEL_SIGNUP', 'SWIPES', 'IMPRESSIONS']).optional().describe('create-ad-squad: what the ad squad optimizes for (default PIXEL_PURCHASE)'),
      bidStrategy: z.enum(['AUTO_BID']).optional().describe('create-ad-squad: bid strategy (AUTO_BID only)'),
      minAge: z.coerce.number().int().optional().describe('create-ad-squad / build-architecture: minimum age (13 to 49, default 18)'),
      includeAudienceIds: z.array(z.string()).optional().describe('create-ad-squad: audience ids to target. Omit for a broad prospecting ad squad.'),
      excludeAudienceIds: z.array(z.string()).optional().describe('create-ad-squad / build-architecture: audience ids to exclude. Prospecting ad squads always also exclude the brand snapchatProspectingExclusions.'),
      targetAdSetId: z.string().optional().describe('ads: scope to one ad squad id. create-ad / bulk-push: the ad squad that receives the ads. budget: the ad squad whose daily budget changes.'),
      adImagePath: z.string().optional().describe('upload-media: path to a 1080x1920 JPG or PNG under 5MB'),
      adVideoPath: z.string().optional().describe('upload-media: path to a 9:16 MP4 (H.264, 3 to 180 seconds, under 1GB)'),
      mediaName: z.string().optional().describe('upload-media: media name (defaults to the file name)'),
      snapchatMediaId: z.string().optional().describe('create-creative: the READY media id from upload-media'),
      snapchatCreativeId: z.string().optional().describe('create-ad: the creative id from create-creative'),
      adName: z.string().optional().describe('create-creative / create-ad: explicit name (required)'),
      adHeadline: z.string().optional().describe('create-creative / dpa-setup: headline, 34 characters max'),
      adLink: z.string().optional().describe('create-creative: https landing page; UTMs are added from the brand snapchatUrlTags (default utm_source=snapchat)'),
      ctaType: z.string().optional().describe('create-creative / dpa-setup: call to action, one of SHOP_NOW (default), ORDER_NOW, BOOK_NOW, SIGN_UP, GET_NOW, APPLY_NOW, VIEW, WATCH, MORE, READ, LISTEN, TRY, DOWNLOAD, BUY_TICKETS, SHOWTIMES, DONATE, VOTE, PLAY, SHOW, RESPOND, VIEW_MENU, PRE_REGISTER, PLAY_GAME'),
      snapchatProfileId: z.string().optional().describe('create-creative / bulk-push / dpa-setup: the brand Snapchat Public Profile id (UUID, from Business Manager > Public Profiles). Saved for the brand after first use, so later calls can omit it.'),
      snapchatBrandName: z.string().optional().describe('create-creative / bulk-push: brand name shown on the ad, 32 characters max (optional)'),
      ads: z.array(z.object({
        name: z.string().describe('Ad name (required, unique in the ad squad; also names the media and creative)'),
        imagePath: z.string().optional().describe('1080x1920 JPG or PNG under 5MB'),
        videoPath: z.string().optional().describe('9:16 MP4, H.264, 3 to 180 seconds'),
        headline: z.string().optional().describe('Headline, 34 characters max'),
        link: z.string().optional().describe('https landing page (UTMs added)'),
        cta: z.string().optional().describe('Call to action for this ad (default SHOP_NOW); same values as ctaType'),
      })).optional().describe('bulk-push: up to 50 ads. Every ad is validated before anything uploads; names that already exist in the ad squad are skipped.'),
      catalogId: z.string().optional().describe('catalogs: report on one catalog only. create-product-set / dpa-setup: the catalog to use (may be omitted when the organization has exactly one).'),
      productSetId: z.string().optional().describe('dpa-setup: the product set the ads show, or "default" for the whole catalog. Alternatively pass productSetName + productSetFilter to create or reuse a set.'),
      productSetName: z.string().optional().describe('create-product-set / dpa-setup: product set name (required for create-product-set)'),
      productSetFilter: z.record(z.any()).optional().describe('create-product-set / dpa-setup: Snapchat product set filter, a JSON object of upper-case attribute rules, for example {"CUSTOM_LABEL_0":{"EQ":"sale"}}. Combine rules with AND / OR lists.'),
      snapchatDynamicTemplateId: z.string().optional().describe('dpa-setup: an existing dynamic template id (catalogs lists them); omit to use the only template, or to have one created when the ad account has none'),
      dynamicTemplateName: z.string().optional().describe('create-dynamic-template / dpa-setup: name for a new dynamic template, 375 characters max (default "<brand or campaign> Catalog Default")'),
      dynamicTemplateLayout: z.enum(['AUTOMATIC', 'FILL_WIDTH', 'FILL_HEIGHT', 'FIT', 'HEADER', 'TILT']).optional().describe('create-dynamic-template / dpa-setup: layout for a new dynamic template (default FILL_WIDTH)'),
      dynamicTemplateTextFields: z.array(z.string()).optional().describe('create-dynamic-template / dpa-setup: 1 or 2 product fields shown on a new dynamic template, for example ["title","price"] (the default)'),
      dpaSquads: z.array(z.object({
        name: z.string().describe('Ad squad name (required, explicit)'),
        dailyBudget: z.coerce.number().describe('Daily budget in dollars (minimum 5). The total is validated against maxDailyAdBudget.'),
        audience: z.enum(['prospecting', 'atc_no_purchase', 'vc_no_atc']).describe('prospecting = broad (brand purchaser exclusions always applied); atc_no_purchase = added to cart, did not buy; vc_no_atc = viewed a product, did not add to cart'),
        retentionDays: z.coerce.number().int().optional().describe('Retargeting lookback in days (1 to 30, default 14)'),
        adName: z.string().describe('Name of the one dynamic product ad in this ad squad (required)'),
        optimizationGoal: z.string().optional().describe('PIXEL_* optimization goal (default PIXEL_PURCHASE)'),
        productSetId: z.string().optional().describe('Product set for this ad squad only, or "default"; empty uses the setup product set'),
      })).optional().describe('dpa-setup: 1 to 10 ad squads, each created PAUSED with one dynamic product ad.'),
      domain: z.string().optional().describe('pixel-stats: website domain to break events down for, for example forever21.com (default: every domain on each pixel)'),
      days: z.coerce.number().int().optional().describe('pixel-stats: trailing days (default 7, max 28)'),
      snapchatAdAccountId: z.string().optional().describe('Ad account id (UUID) to switch to (ad-accounts only)'),
      level: z.enum(['campaign', 'adsquad', 'ad']).optional().describe('Insights breakdown level (default campaign)'),
      batchCount: z.coerce.number().int().optional().describe('Trailing days of data for insights (default 7, max 31). Ignored when startDate/endDate are set.'),
      startDate: z.string().optional().describe('Insights window start, YYYY-MM-DD (account timezone)'),
      endDate: z.string().optional().describe('Insights window end, YYYY-MM-DD inclusive (account timezone)'),
      status: z.enum(['active', 'paused', 'all']).optional().describe('Status filter for campaigns, ad-squads and ads (default all)'),
      approved: z.boolean().optional().describe('Approval flag for kill, activate, batch-status, budget (unless dryRun:true), the create actions (including create-product-set and create-dynamic-template), and a real (dryRun:false) build or dpa-setup. Pass true only when the user asked for that write; the Merlin approval card still asks them to confirm before it runs.'),
      force: z.boolean().optional().describe(SPEND_GUARD_FORCE_DESC),
    },
    // Handler does NOT auto-set args.approved; the binary refuses every write
    // without it (requireApproval in snapchat.go / snapchat_build.go), and the
    // host approval card gates the call (resolveMerlinAction maps the snapchat
    // writes to SPEND actions; a dry-run build or dpa-setup maps to 'dry-run').
    handler: async (args) => toEnvelope(await runBinary(ctx, 'snapchat-' + args.action, args)),
  }, tool, z, ctx));

  // ── x_ads ────────────────────────────────────────────────
  // X (Twitter) Ads API (twitter_ads.go, engine actions twitter-*). The tool
  // is named x_ads for the product's current name; the engine keeps the
  // twitter- prefix because Config/vault keys and the OAuth provider key
  // (getTwitterOAuth, bootstrapProviderKeys) already use it. Reads plus the
  // two status flips, which the binary gates on cmd.Approved
  // (requireApproval) and the host gates on the approval card
  // (SPEND_ACTIONS has kill + activate, Hard-Won Rule 19). There is
  // deliberately NO creation push.
  tools.push(defineTool({
    name: 'x_ads',
    description: 'X (Twitter) Ads: check the connection, list or switch ad accounts, list campaigns, pull spend/impressions/engagements/clicks/purchases/ROAS for campaigns, line items or promoted posts over a date range, and pause (kill) or resume (activate) a campaign. Creating new X campaigns is not supported yet.',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'twitter' },
    preview: false,
    input: {
      action: z.enum(['status', 'ad-accounts', 'campaigns', 'insights', 'kill', 'activate']).describe('status = connection + selected ad account. ad-accounts = list accounts the login can see (pass twitterAdAccountId to switch). campaigns = list campaigns. insights = performance over a date range. kill = pause a campaign. activate = resume a paused campaign.'),
      brand: brandSchema,
      campaignId: z.string().optional().describe('X campaign id for kill, activate, or campaign-level insights scoped to one campaign'),
      twitterAdAccountId: z.string().optional().describe('X ad account id to switch to (ad-accounts only)'),
      level: z.enum(['campaign', 'line_item', 'promoted_tweet']).optional().describe('Insights breakdown level (default campaign). line_item = ad group, promoted_tweet = individual promoted post.'),
      batchCount: z.coerce.number().int().optional().describe('Trailing days of data for insights (default 7, max 31). Ignored when startDate/endDate are set.'),
      startDate: z.string().optional().describe('Insights window start, YYYY-MM-DD (ad account timezone)'),
      endDate: z.string().optional().describe('Insights window end, YYYY-MM-DD inclusive (ad account timezone)'),
      status: z.enum(['active', 'paused', 'all']).optional().describe('Campaign status filter for campaigns (default all)'),
      approved: z.boolean().optional().describe('Approval flag for kill and activate. Pass true only when the user asked for the pause or resume; the Merlin approval card still asks them to confirm before it runs.'),
    },
    // Handler does NOT auto-set args.approved; the binary refuses kill and
    // activate without it (requireApproval in twitter_ads.go), and the host
    // approval card gates the call (SPEND_ACTIONS has kill + activate).
    handler: async (args) => toEnvelope(await runBinary(ctx, 'twitter-' + args.action, args)),
  }, tool, z, ctx));

  // ── pinterest_ads ────────────────────────────────────────
  // Pinterest Ads (API v5, engine pinterest.go). Reads plus pause/activate
  // ONLY: there is deliberately no campaign creation or budget write yet.
  // kill and activate are in mcp-approval-policy.js SPEND_ACTIONS, so both
  // always card; the engine also refuses either without approved:true
  // (requireApproval), and activate honours the brand's master spend pause.
  // adGroupId maps to the engine's targetAdSetId explicitly (Rule 23: an
  // undeclared or unmapped param is a silently unreachable capability).
  tools.push(defineTool({
    name: 'pinterest_ads',
    description: 'Pinterest Ads: check the connection, list or switch ad accounts, list campaigns, pull performance (campaign, ad group, or ad level over a date range), and pause or resume campaigns, ad groups, or ads. Cannot create campaigns or change budgets.',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'pinterest' },
    preview: false,
    input: {
      action: z.enum(['status', 'verify', 'ad-accounts', 'campaigns', 'insights', 'kill', 'activate']).describe('status/verify → connection check (verify makes a live call). ad-accounts → list ad accounts this login can manage (pass pinterestAdAccountId to switch). campaigns → list campaigns. insights → performance report. kill → pause campaigns/ad groups/ads (approval card). activate → resume them (approval card, respects the spend pause).'),
      brand: brandSchema,
      campaignId: z.string().optional().describe('Pinterest campaign id, or several comma-separated (kill/activate).'),
      adGroupId: z.string().optional().describe('Pinterest ad group id, or several comma-separated (kill/activate).'),
      adId: z.string().optional().describe('Pinterest ad id, or several comma-separated (kill/activate).'),
      pinterestAdAccountId: z.string().optional().describe('Pinterest ad account id (digits) to switch this brand to (ad-accounts only).'),
      level: z.enum(['campaign', 'adgroup', 'ad', 'account']).optional().describe('insights: reporting level (default campaign).'),
      days: z.coerce.number().int().optional().describe('insights: last N complete days (default 7, max 90).'),
      startDate: z.string().optional().describe('insights: YYYY-MM-DD, within the last 90 days. Pass with endDate instead of days.'),
      endDate: z.string().optional().describe('insights: YYYY-MM-DD, at most 90 days after startDate.'),
      status: z.enum(['active', 'paused', 'archived', 'all']).optional().describe('campaigns/insights: filter by delivery status (campaigns default active+paused, insights default all).'),
      approved: z.boolean().optional().describe('Approval flag for kill/activate. Set by the Merlin approval card on user click; the engine REFUSES the change without it. Do not set true unless the user explicitly approved pausing or resuming these exact ids.'),
    },
    handler: async (args) => {
      const { adGroupId, ...rest } = args;
      const mapped = { ...rest };
      if (adGroupId) mapped.targetAdSetId = adGroupId;
      return toEnvelope(await runBinary(ctx, 'pinterest-' + args.action, mapped));
    },
  }, tool, z, ctx));

  // ── etsy ─────────────────────────────────────────────────
  tools.push(defineTool({
    name: 'etsy',
    description: 'Etsy shop management — view shop details, browse listings, check orders.',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'etsy' },
    input: {
      action: z.enum(['shop', 'products', 'orders']).describe('Operation'),
      brand: brandSchema,
      batchCount: z.coerce.number().int().optional().describe('Number of results to return (max 100)'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'etsy-' + args.action, args)),
  }, tool, z, ctx));

  // ── config ───────────────────────────────────────────────
  tools.push(defineTool({
    name: 'config',
    description: 'Configuration — set up API keys, verify connections, check version.',
    destructive: false,
    idempotent: true,
    costImpact: 'none',
    brandRequired: false,
    input: {
      action: z.enum(['api-key-setup', 'verify-key', 'dry-run', 'version']).describe('Operation'),
      provider: z.string().optional().describe('API provider name (for api-key-setup)'),
      apiKey: z.string().optional().describe('API key to verify'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, args.action, args, { timeout: 30000 })),
  }, tool, z, ctx));

  // ── competitor_spy ───────────────────────────────────────
  // Foreplay competitor ad intelligence. Routes EXCLUSIVELY through global
  // discovery endpoints (getBrandsByDomain, getAdsByBrandId, getAdsByPageId,
  // ad/duplicates, ad/{id}, usage). The Spyder family of endpoints is never
  // called — they require the user to manually subscribe to each brand in
  // the Foreplay UI, which defeats the whole "agentic ad research" promise.
  // See foreplay.go header for the rationale + foreplay_test.go for the
  // static-source guard locking in this contract.
  tools.push(defineTool({
    name: 'competitor_spy',
    description: 'Research competitor ads via Foreplay global discovery — NEVER requires pre-subscribing to a brand. Flow: brands-by-domain (competitor.com → brand IDs) → ads-by-brand (all their ads) → download-ad (save media). ads-by-page works on raw Facebook page IDs. ad-duplicates reverse-looks up every brand reusing one creative. usage shows remaining API credits. Does NOT use Foreplay Spyder endpoints — those require manual brand subscription and are intentionally unsupported.',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: false,
    concurrency: { platform: 'foreplay' },
    input: {
      action: z.enum([
        'brands-by-domain',
        'ads-by-brand',
        'ads-by-page',
        'ad-duplicates',
        'download-ad',
        'usage',
      ]).describe('brands-by-domain → resolve competitor domain to brand IDs. ads-by-brand → pull ads for one or more brand IDs. ads-by-page → pull ads for a raw Facebook page ID. ad-duplicates → find every brand reusing this creative. download-ad → save the ad\'s video/image to results/competitor-ads/. usage → check remaining API credits.'),
      url: z.string().optional().describe('Competitor root domain for brands-by-domain (e.g. "acme.com", not "www.acme.com/products"). Alternatively pass foreplayDomain.'),
      foreplayDomain: z.string().optional().describe('Same as url — alternative field name for brands-by-domain.'),
      foreplayBrandIds: z.string().optional().describe('CSV of Foreplay brand IDs for ads-by-brand (e.g. "brand_abc,brand_def"). Get IDs from brands-by-domain first.'),
      foreplayPageId: z.string().optional().describe('Numeric Facebook page ID for ads-by-page (e.g. "123456789"). Use when you already know the page ID — skips the domain lookup.'),
      adId: z.string().optional().describe('Foreplay ad_id for ad-duplicates or download-ad. Get it from ads-by-brand or ads-by-page output.'),
      foreplayFormat: z.enum(['video', 'image', 'carousel', 'dco', 'dpa', 'multi_images', 'multi_videos']).optional().describe('Filter ads by creative format.'),
      foreplayOrder: z.enum(['newest', 'oldest', 'longest_running', 'most_relevant']).optional().describe('Sort order for ad results (default: newest).'),
      foreplayLive: z.enum(['true', 'false']).optional().describe('Filter by live status: "true" = only running ads, "false" = only retired. Omit for both.'),
      foreplayCursor: z.string().optional().describe('Opaque pagination cursor from the previous response\'s metadata.cursor. Omit for page 1.'),
      limit: z.number().optional().describe('Max results per page (1-250 for ads, 1-10 for brands). Default: 25 ads, 5 brands.'),
    },
    handler: async (args) => {
      const actionMap = {
        'brands-by-domain': 'foreplay-brands-by-domain',
        'ads-by-brand':     'foreplay-ads-by-brand',
        'ads-by-page':      'foreplay-ads-by-page',
        'ad-duplicates':    'foreplay-ad-duplicates',
        'download-ad':      'foreplay-download-ad',
        'usage':            'foreplay-usage',
      };
      const binaryAction = actionMap[args.action];
      if (!binaryAction) return validationEnvelope(`Unknown competitor_spy action: ${args.action}`);
      return toEnvelope(await runBinary(ctx, binaryAction, args));
    },
  }, tool, z, ctx));

  // ── platform_login ───────────────────────────────────────
  tools.push(defineTool({
    name: 'platform_login',
    description: 'Connect a platform via OAuth — opens browser for authorization. Returns success/failure only, never tokens. platform "meta_instagram" is the optional "Connect Instagram creators" sign-in for a brand already on Meta: it adds the Instagram permissions that resolving an Instagram post link and meta_audit partnership-eligible need, and leaves the Meta ads connection unchanged. Pass brand.',
    destructive: false,
    idempotent: true,
    costImpact: 'none',
    brandRequired: false,
    input: {
      // REGRESSION GUARD (2026-05-02, RSI Session 3 D5.3 fix): pinterest,
      // snapchat, twitter were in the enum AND in `comingSoon` below — i.e.
      // the agent could "successfully" call platform_login for them, get a
      // "coming soon" envelope back, and have no actionable next step. Per
      // CLAUDE.md ("DORMANT CAPABILITY" pattern) the right answer is to drop
      // them from the agent surface entirely until ACTIVE_PLATFORMS includes
      // them; the binary's runPinterestLogin / runSnapchatLogin / runTwitterLogin
      // remain (TODO providers) but are unreachable from the agent. When any
      // graduates to ACTIVE, add it back here AND update the comingSoon list.
      // snapchat graduated 2026-10-09 (snapchat.go): it falls through to
      // ctx.runOAuthFlow like quickbooks, and the binary refuses with a
      // plain-English "isn't available yet" until the BFF has delivered its
      // client_id (Rule 17). twitter (X Ads) graduated the same day
      // (twitter_ads.go) on the same terms.
      // klaviyo stays in the enum because its API-key tile is the active
      // path — the comingSoon branch redirects the user to the tile.
      platform: z.enum(['meta', 'meta_instagram', 'tiktok', 'google', 'shopify', 'amazon', 'klaviyo', 'slack', 'discord', 'etsy', 'reddit', 'applovin', 'postscript', 'clarity', 'posthog', 'stripe', 'linkedin', 'pinterest', 'triplewhale', 'openai_ads', 'unity_ads', 'threads', 'quickbooks', 'snapchat', 'twitter', 'yotpo', 'sesami', 'faire', 'shipstation', 'loop_returns', 'cin7', 'gorgias', 'shopify_payments']).describe('Platform to connect'),
      brand: brandSchema.optional(),
      store: z.string().optional().describe('Shopify store URL or name (for shopify)'),
    },
    handler: async (args) => {
      // Meta App Review PASSED (Live mode, see CLAUDE.md "Meta Ads API").
      // The old branch here returned "App Review pending, paste a manual
      // token from developers.facebook.com/tools/explorer", a dead end
      // that contradicted the tile's real OAuth flow. Meta is in
      // ACTIVE_PLATFORMS (oauth-provider-config.js) and now falls through
      // to the same ctx.runOAuthFlow path as tiktok/google below.
      //
      // Threads has NO standalone OAuth: it inherits the Meta grant
      // (threadsAccessToken rides the Meta token, see the disconnect
      // keyMap comment in main.js). Route the agent to connect Meta.
      // meta_instagram is the OPT-IN "Connect Instagram creators" login: a
      // second Facebook consent on the same Meta app that adds
      // instagram_basic + instagram_branded_content_ads_brand. It stores a
      // separate brand-scoped metaInstagramCreatorsToken used only by the
      // Instagram post-link lookup and partnership-ads reads; the Meta ads
      // connection is untouched. It falls through to ctx.runOAuthFlow below
      // (fast-open, ACTIVE_PLATFORMS) like meta. 2026-12-08, ig-creator-access.
      if (args.platform === 'threads') {
        return {
          summary: 'Threads rides the Meta connection, no separate login',
          instructions: 'Threads uses the same authorization as Meta: there is no separate Threads OAuth. If Meta is not connected yet, call platform_login with platform "meta" (or ask the user to click the Meta tile in the Connections panel). Once Meta is connected, Threads works automatically. Use connection_status to verify.',
        };
      }
      // REGRESSION GUARD (2026-05-10, v1.22.0 RSI bug A003):
      // Klaviyo is INTENTIONALLY routed differently from pinterest/snapchat/
      // twitter. Klaviyo IS available — but via API-key tile, not OAuth. The
      // pre-fix message ("klaviyo integration is coming soon") confused users
      // because the integration exists, just on a different connection path.
      // Now we route to a dedicated branch that points at the tile.
      if (args.platform === 'klaviyo') {
        return {
          summary: 'Klaviyo connects via API key, not OAuth',
          instructions: 'Open the Connections panel, click the Klaviyo tile, and paste your Private API Key from klaviyo.com → Settings → API Keys. Klaviyo OAuth is not yet supported (TODO provider per CLAUDE.md). After connecting, mcp__merlin__klaviyo will work for the connected brand.',
        };
      }
      // Coming-soon defense-in-depth — pinterest/snapchat/twitter were
      // dropped from the zod enum (D5.3 fix) so the agent can't reach this
      // branch for them anymore. Defense-in-depth: keep the dormant entries
      // here so a future enum addition that forgets to wire the provider
      // lands a friendly message instead of a binary fatal.
      //
      // klaviyo stays in this list as belt-and-braces protection. The
      // early `args.platform === 'klaviyo'` branch above ALWAYS catches
      // klaviyo with the API-key tile copy, so this entry is unreachable
      // today — but if a future refactor accidentally removes that branch,
      // klaviyo falls through to a generic "coming soon" message instead
      // of a binary fatal, preserving the friendly-error contract.
      const comingSoon = ['klaviyo'];
      if (comingSoon.includes(args.platform)) {
        return {
          summary: `${args.platform} integration is coming soon`,
          instructions: `${args.platform} is not yet available.`,
        };
      }
      // API-key connectors (no OAuth): direct user to the tile input in the
      // Connections panel. AppLovin MAX and AppDiscovery are two separate keys
      // (publisher vs advertiser); the tile surfaces both inputs.
      if (args.platform === 'applovin') {
        return {
          summary: 'AppLovin connects via API keys (MAX + AppDiscovery)',
          instructions: 'Click the AppLovin tile in the Connections panel and paste your MAX Report Key (publisher) and/or AppDiscovery Report Key (advertiser). Find them in dash.applovin.com → Account → Keys. Then use connection_status to verify.',
        };
      }
      if (args.platform === 'postscript') {
        return {
          summary: 'Postscript connects via API key',
          instructions: 'Click the Postscript tile in the Connections panel and paste your API key from app.postscript.io → Settings → API. Then use connection_status to verify.',
        };
      }
      if (args.platform === 'unity_ads') {
        return { summary: 'Unity Ads connects with a service account key', instructions: UNITY_CONNECT_TEXT };
      }
      if (args.platform === 'openai_ads') {
        return {
          summary: 'OpenAI Ads connects via API key',
          instructions: 'Click the OpenAI Ads tile in the Connections panel and paste your Ads API key from ads.openai.com (Settings → API). It authorizes real ad spend, so it is entered in a masked field, never in chat. Then call mcp__merlin__openai_ads with action "verify" to confirm it works, or connection_status to check.',
        };
      }
      // Microsoft Clarity connects via the dedicated `clarity` tool: it
      // owns the connect/verify flow (browser open + brand-scoped token
      // persistence in the Go binary), so platform_login just routes there.
      if (args.platform === 'clarity') {
        return {
          summary: 'Microsoft Clarity connects via the clarity tool',
          instructions: 'Call mcp__merlin__clarity with action "connect" — it opens Clarity so the user can generate a Data Export API token (Settings → Data Export, project admin only). When they paste the token back, call clarity with action "verify" and the apiKey to save it for this brand. Then connection_status will show Clarity as connected.',
        };
      }
      // PostHog connects via the dedicated `posthog` tool — it owns the
      // connect/verify flow (browser open + brand-scoped persistence in
      // the Go binary), so platform_login just routes there.
      if (args.platform === 'posthog') {
        return {
          summary: 'PostHog connects via the posthog tool',
          instructions: 'Call mcp__merlin__posthog with action "connect" — it opens PostHog so the user can mint a Personal API Key (Settings → Personal API Keys, scopes "Query Read" + "Project Read"). When they paste the key back, call posthog with action "verify" and the apiKey to save it for this brand (it auto-detects the US/EU region). Then connection_status will show PostHog as connected.',
        };
      }
      // Triple Whale — OAuth is the primary connect path, but its OAuth app
      // registration is pending (TRIPLEWHALE_CLIENT_ID Worker secret not yet
      // set), so the binary's triplewhale-login refuses with a guide-to-key
      // message. Until then route to the dedicated triplewhale tool's personal
      // API-key flow, which works today. WHEN THE TW OAUTH APP IS REGISTERED:
      // delete this branch (the generic runOAuthFlow path below already handles
      // 'triplewhale' via the legacy binary-login → triplewhale-login route,
      // which picks up the BFF-injected clientId) AND add 'triplewhale' to
      // ACTIVE_PLATFORMS in oauth-provider-config.js to graduate it to
      // fast-open. Mirrors the clarity/posthog dedicated-tool pattern above.
      if (args.platform === 'triplewhale') {
        return {
          summary: 'Triple Whale connects via the triplewhale tool',
          instructions: 'Call mcp__merlin__triplewhale with action "connect" for the steps — mint a personal API key at app.triplewhale.com/api-keys (select the "Summary Page: Read" + "Pixel Attribution: Read" scopes), then call triplewhale with action "verify" and the apiKey to save it. Once connected, mcp__merlin__triplewhale action "summary" pulls NC-ROAS, NCPA, MER, and blended ROAS. (OAuth sign-in is the primary path and turns on once the Triple Whale OAuth app is registered.)',
        };
      }
      // Shopify Payments has NO standalone credential: it rides the Shopify
      // connection (same token + store). Route the agent to connect Shopify.
      if (args.platform === 'shopify_payments') {
        return {
          summary: 'Shopify Payments rides the Shopify connection, no separate login',
          instructions: 'Shopify Payments uses your existing Shopify connection — there is no separate Shopify Payments OAuth. If Shopify is not connected yet, call platform_login with platform "shopify" (or ask the user to click the Shopify tile in the Connections panel). Once Shopify is connected, Shopify Payments reporting works automatically. Use connection_status to verify.',
        };
      }
      // BYOK API-key connectors (no OAuth): direct the user to the tile input
      // in the Connections panel, mirroring the postscript/applovin branches
      // above. quickbooks is NOT in this list — it is OAuth and falls through
      // to ctx.runOAuthFlow like stripe.
      if (args.platform === 'yotpo') {
        return {
          summary: 'Yotpo connects via API credentials',
          instructions: 'Click the Yotpo tile in the Connections panel and enter your App Key + Secret Key (Yotpo admin → Settings → General → App Settings). Alternatively call mcp__merlin__yotpo with action "connect" for the same steps, then action "verify" to validate. Then use connection_status to verify.',
        };
      }
      if (args.platform === 'sesami') {
        return {
          summary: 'Sesami connects via API credentials',
          instructions: 'Click the Sesami tile in the Connections panel and enter your Personal Access Token + Client ID + Shop ID (Sesami admin portal → Tokens). Alternatively call mcp__merlin__sesami with action "connect" for the same steps, then action "verify" to validate. Then use connection_status to verify.',
        };
      }
      if (args.platform === 'faire') {
        return {
          summary: 'Faire connects via API token',
          instructions: 'Click the Faire tile in the Connections panel and enter your X-FAIRE-ACCESS-TOKEN from the Faire portal. Alternatively call mcp__merlin__faire with action "connect" for the same steps, then action "verify" to validate. Then use connection_status to verify.',
        };
      }
      if (args.platform === 'shipstation') {
        return {
          summary: 'ShipStation connects via API credentials',
          instructions: 'Click the ShipStation tile in the Connections panel and enter your V1 API Key + Secret (ShipStation Settings > Account > API Settings; V1 needs the Gold plan or higher in the US/Canada, Scale or higher elsewhere). Alternatively call mcp__merlin__shipstation with action "connect" for the same steps, then action "verify" to validate. Then use connection_status to verify.',
        };
      }
      if (args.platform === 'loop_returns') {
        return {
          summary: 'Loop Returns connects via API key',
          instructions: 'Click the Loop tile in the Connections panel and enter your API key (Loop admin → Developers). Alternatively call mcp__merlin__loop_returns with action "connect" for the same steps, then action "verify" to validate. Then use connection_status to verify.',
        };
      }
      if (args.platform === 'gorgias') {
        return {
          summary: 'Gorgias connects via API credentials',
          instructions: 'In Gorgias open Settings → REST API and create an API key. Click the Gorgias tile in the Connections panel and enter the Base API URL (or just the subdomain), the Username (your email) and the Password (the API key). Alternatively call mcp__merlin__gorgias with action "connect" for the same steps, then action "verify" to validate. Then use connection_status to verify.',
        };
      }
      if (args.platform === 'cin7') {
        return {
          summary: 'Cin7 connects via API credentials',
          instructions: 'Click the Cin7 tile in the Connections panel, pick Cin7 Core or Cin7 Omni, and enter the credentials (Core: Account ID + Application Key from Settings > API. Omni: API username + API key from Settings > Integrations & API > API v1). Alternatively call mcp__merlin__cin7 with action "connect" for the same steps, then action "verify" to validate. Then use connection_status to verify.',
        };
      }
      try {
        const extra = args.store ? { store: args.store } : undefined;
        const result = await ctx.runOAuthFlow(args.platform, args.brand || '', extra);
        if (result.error) {
          return envelope.fail(errors.makeError('INTERNAL_ERROR', {
            message: `Connection failed: ${redactOutput(result.error, '')}`,
          }));
        }
        // NEVER return tokens. Only success status, plus the engine's
        // plain-English ad-account selection note when the login could see
        // more than one plausible account (Snapchat / X / Pinterest). The
        // note is the only signal the user gets that Merlin may have picked
        // another business's account, so the agent must relay it.
        const out = { summary: `Connected ${args.platform}`, success: true, platform: args.platform };
        if (typeof result.accountVerified === 'boolean') out.accountVerified = result.accountVerified;
        if (typeof result.accountNote === 'string' && result.accountNote) {
          out.accountNote = redactOutput(result.accountNote, '');
          out.summary += `. Ad account check: ${out.accountNote}`;
          out.instructions = 'Tell the user which ad account was selected and why, list the other accounts from accountNote, and offer to switch if it is the wrong business.';
        }
        // Meta login that could not tell which ad account is this brand's
        // (2026-12, motion, phase 2): nothing was selected and the app is
        // showing its picker. Relay the list; never pick for the user.
        if (result.needsAccountChoice === true) {
          out.needsAccountChoice = true;
          out.accountChoiceReason = result.accountChoiceReason || 'no-match';
          out.accounts = Array.isArray(result.accounts) ? result.accounts : [];
          out.summary += '. No ad account was selected for this brand: the user must choose one.';
          out.instructions = 'Tell the user Meta is signed in but no ad account was chosen for this brand. Merlin is showing an account picker in the app (Magic panel, Meta tile). Do not pick, guess or suggest an account on the user\'s behalf; if the user names one in this conversation, call meta_setup_account with exactly that adAccountId.';
        }
        return out;
      } catch (e) {
        return envelope.fail(errors.makeError('INTERNAL_ERROR', {
          message: `Connection error: ${redactOutput(e.message, '')}`,
        }));
      }
    },
  }, tool, z, ctx));

  // ── brand_scrape ─────────────────────────────────────────
  //
  // Capture a BrandSignal from a live URL using the in-process Electron
  // BrowserWindow. Returns palette, typography, logo candidates, screenshots,
  // JSON-LD schema, copy samples, and CSS tokens — the raw material Claude
  // synthesizes into a brand-guide.json via the merlin-brand-guide skill.
  //
  // Default output OMITS screenshots (1-3MB base64 each) and raw HTML to keep
  // Claude's context budget intact. Callers that need screenshots (e.g. for
  // vision-based disambiguation) must pass includeScreenshots: true.
  tools.push(defineTool({
    name: 'brand_scrape',
    description: 'Scrape a brand website to capture palette, typography, logo candidates, and copy samples. Used once during onboarding; the output feeds brand-guide synthesis. Screenshots are stripped by default.',
    destructive: false,
    idempotent: true,
    costImpact: 'none',
    brandRequired: false,
    input: {
      url: z.string().describe('Brand homepage URL (e.g. https://yourbrand.com)'),
      includeScreenshots: z.boolean().optional().describe('Include base64 desktop+mobile PNGs (large — only set true when vision analysis is needed)'),
      includeHtml: z.boolean().optional().describe('Include raw HTML of homepage + about page (very large — usually unnecessary)'),
    },
    handler: async ({ url, includeScreenshots, includeHtml }) => {
      if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
        return validationEnvelope('url must be an http(s) URL');
      }
      let scrapeBrand;
      try {
        ({ scrapeBrand } = require('./brand-scraper'));
      } catch (e) {
        return envelope.fail(errors.makeError('INTERNAL_ERROR', {
          message: `brand-scraper module failed to load: ${e.message}`,
        }));
      }

      // Per-invocation correlation ID — lets the renderer (Cluster-M §3.6)
      // stitch multi-stage progress events for a single scrape into one pill
      // even if another scrape starts before this one finishes.
      const scrapeId = crypto.randomBytes(16).toString('hex');
      const startedAt = Date.now();
      emitScrapeProgress(ctx, {
        tool: 'brand_scrape',
        scrapeId,
        stage: 'start',
        label: 'Reading homepage',
        pct: 0.05,
        url,
      });

      try {
        // REGRESSION GUARD (2026-05-02, RSI Session 4 D7.6 fix): forward
        // intra-scrape stage progress to the renderer pill so a 60s scrape
        // doesn't sit stuck at 5% the entire wait. The pre-fix UX was
        // "Reading homepage" pinned for the full duration even as the
        // scraper internally advanced through primary-load → primary-signal
        // → primary-screenshot → secondary-pages → logo-quantize. Each
        // stage now translates to a renderer-friendly label aligned with
        // SKILL.md's narration vocabulary so the pill text stays in sync
        // with what the agent is naturally reporting in chat.
        const stageLabels = {
          'primary-load': 'Reading homepage',
          'primary-signal': 'Capturing brand signals',
          'primary-screenshot': 'Taking screenshots',
          'secondary-pages': 'Crawling secondary pages',
          'logo-quantize': 'Extracting brand colors',
          'complete': 'Almost done',
        };
        const signal = await scrapeBrand(url, {
          onProgress: (stage, pct) => {
            emitScrapeProgress(ctx, {
              tool: 'brand_scrape',
              scrapeId,
              stage,
              label: stageLabels[stage] || stage,
              pct,
              url,
            });
          },
        });
        if (!includeScreenshots && signal.screenshots) {
          signal.screenshots = {
            desktop: '[elided — pass includeScreenshots:true to include ~1-3MB base64 PNG]',
            mobile: '[elided — pass includeScreenshots:true to include ~1-3MB base64 PNG]',
          };
        }
        if (!includeHtml) {
          if (signal.homepage_html) signal.homepage_html = '[elided — pass includeHtml:true]';
          if (signal.about_html) signal.about_html = '[elided — pass includeHtml:true]';
        }

        // Derive counts the UI + SKILL narration can mirror. Defensive —
        // the signal shape is authored by brand-scraper.js; if any field
        // moves or goes missing we still emit a clean `done` event rather
        // than crashing the handler.
        const primary = (signal && signal.primary) || {};
        const productTitles = Array.isArray(primary.copy && primary.copy.productTitles)
          ? primary.copy.productTitles.length : 0;
        const logoCandidates = Array.isArray(primary.logoCandidates)
          ? primary.logoCandidates.length : 0;
        const logoColors = Array.isArray(signal && signal.logoColors)
          ? signal.logoColors.length : 0;
        const secondaryPages = Array.isArray(signal && signal.secondaryPages)
          ? signal.secondaryPages.length : 0;

        emitScrapeProgress(ctx, {
          tool: 'brand_scrape',
          scrapeId,
          stage: 'done',
          // Matches the "Found 14 products" / "Downloaded logo" vocabulary
          // called out in the narration-exception section of merlin-setup
          // SKILL.md (Cluster-E commit 32a78b2). If this wording ever drifts,
          // update the SKILL narration examples in lockstep.
          label: productTitles > 0
            ? `Found ${productTitles} product${productTitles === 1 ? '' : 's'}`
            : 'Scrape complete',
          pct: 1,
          url,
          detail: {
            products: productTitles,
            logoCandidates,
            logoColors,
            secondaryPages,
            elapsedMs: Date.now() - startedAt,
          },
        });

        // REGRESSION GUARD (2026-05-10, D003): explicit envelope.ok with
        // nextSuggested so the agent knows the canonical next steps after a
        // successful scrape are brand_guide synthesis and brand_activate.
        return envelope.ok({
          data: { summary: `Scraped ${url}`, signal },
          nextSuggested: ['brand_guide', 'brand_activate'],
        });
      } catch (e) {
        // REGRESSION GUARD (2026-04-20): every scrape failure must map to
        // a structured envelope so the onboarding skill can tell the user
        // "scrape took too long, retry or try a simpler URL" instead of
        // leaving the UI frozen. Timeout is the single hang mode that
        // paying users have hit — surface it with TIMEOUT so Claude's
        // next_action is retry_or_split rather than a dead-end error.
        const raw = (e && e.message) || String(e);
        const isTimeout = (e && e.code === 'TIMEOUT') || /timed? ?out|ScrapeTimeoutError/i.test(raw);
        if (isTimeout) {
          // Task 3.2 — second timeout within 10min on the SAME URL bumps
          // the agent into the manual-entry fallback path. First timeout
          // still returns retry_or_split (the existing Rule-13-compliant
          // behavior). `_hasRecentScrapeTimeout` is checked BEFORE we
          // record the new timeout so "first scrape ever for this URL"
          // does not false-fire the fallback. The structured `data`
          // payload the Electron UI uses to render a manual-entry card
          // is documented in merlin-setup SKILL.md — keep the field names
          // in sync with that guide.
          const repeated = _hasRecentScrapeTimeout(url);
          _recordScrapeTimeout(url);

          emitScrapeProgress(ctx, {
            tool: 'brand_scrape',
            scrapeId,
            stage: 'timeout',
            label: repeated
              ? 'Still timing out — switching to manual entry'
              : 'Scrape timed out — you can retry',
            pct: 1,
            url,
            detail: { repeated, elapsedMs: Date.now() - startedAt },
          });

          if (repeated) {
            return envelope.fail(
              errors.makeError('TIMEOUT', {
                message: `We couldn't reach ${url} twice in a row. Skip the scrape and enter your brand basics manually — it takes about 30 seconds.`,
                next_action: 'manual_entry_fallback',
              }),
              {
                data: {
                  // Schema the renderer uses to draw the manual-entry card.
                  // Cluster-M (§3.6 pill) should NOT consume this — this is
                  // for the model / a future renderer card. The pill
                  // listens to ctx.emitProgress(mcp-progress) events; this
                  // payload is for the agent-side prompt flow.
                  manualEntry: {
                    url,
                    reason: 'repeat_scrape_timeout',
                    // Field keys match the shapes merlin-setup SKILL.md
                    // asks for during brand onboarding — keep these in
                    // sync with the SKILL's brand.md scaffolding.
                    fields: [
                      {
                        key: 'brandName',
                        label: 'Brand name',
                        placeholder: 'e.g. Acme Goods',
                        required: true,
                      },
                      {
                        key: 'vertical',
                        label: 'What kind of business?',
                        type: 'choice',
                        options: [
                          'Ecommerce/DTC',
                          'SaaS/Software',
                          'Agency/Service',
                          'Other',
                        ],
                        required: true,
                      },
                      {
                        key: 'productList',
                        label: 'Products or offerings (one per line)',
                        type: 'multiline',
                        placeholder: 'Classic Hoodie\nEveryday Jogger\n...',
                        required: false,
                      },
                      {
                        key: 'logoPath',
                        label: 'Drag your logo here (optional)',
                        type: 'file',
                        accept: 'image/png,image/jpeg,image/svg+xml',
                        required: false,
                      },
                    ],
                  },
                },
              },
            );
          }

          return envelope.fail(errors.makeError('TIMEOUT', {
            message: `Brand scrape took too long for ${url}. The site may be slow or blocking automated requests. Retry, or try the apex domain (e.g. https://example.com) instead of a subpath.`,
          }));
        }

        emitScrapeProgress(ctx, {
          tool: 'brand_scrape',
          scrapeId,
          stage: 'error',
          label: 'Scrape failed',
          pct: 1,
          url,
          detail: { elapsedMs: Date.now() - startedAt, error: 'internal' },
        });
        return envelope.fail(errors.makeError('INTERNAL_ERROR', {
          message: `Scrape failed: ${redactOutput(raw, '')}`,
        }));
      }
    },
  }, tool, z, ctx));

  // ── bulk_upload ──────────────────────────────────────────
  //
  // File a batch of media files (already on disk — typically dropped or
  // pasted by the user as chat attachments) into the brand's product
  // references/ folders via the Go Jaro-Winkler matcher. Use ONLY when:
  //   1. The user has attached 5+ files in one message AND
  //   2. The intent is clearly "file these with products" (e.g. "for the
  //      POG launch — sort these", "associate these to products").
  //
  // For 1-4 attachments OR ambiguous intent, treat each file as direct
  // content (Read for images, decide downstream). The matcher is a hammer
  // — calling it implicitly on every drop strips the LLM's ability to
  // QA-review or repurpose attachments before filing.
  //
  // Returns the same shape the renderer drag-drop IPC returns:
  // { added, skippedDup, autoAssociated, needsReview, rejected, failedMoves }.
  tools.push(defineTool({
    name: 'bulk_upload',
    description: 'File 5+ media attachments into product references/ folders via the Jaro-Winkler matcher. Use ONLY when the user explicitly asks to "file/sort/associate these to products" with a multi-file batch. For 1-4 attachments OR ambiguous intent, treat files as direct content (Read images, etc.) instead.',
    destructive: true,
    idempotent: true,
    costImpact: 'none',
    brandRequired: true,
    preview: false,
    input: {
      brand: brandSchema.describe('Brand whose inbox / products receive the files'),
      // The renderer-side and IPC backend already enforce the 1-200 cap
      // (BULK_UPLOAD_MAX_FILES in main.js). zod's .min/.max chaining isn't
      // available on the SDK's z mock used in tests, so the runtime length
      // check below in the handler is the authoritative gate.
      files: z.array(z.string()).describe('Absolute file paths (1-200, already on disk). Allowed extensions: png, jpg, jpeg, gif, webp, heic, heif, mp4, mov, webm, m4v, avi.'),
    },
    handler: async ({ brand, files }) => {
      if (typeof ctx.bulkUploadAssets !== 'function') {
        return envelope.fail(errors.makeError('INTERNAL_ERROR', {
          message: 'bulk_upload pipeline not wired in this build',
        }));
      }
      if (!Array.isArray(files) || files.length === 0) {
        return validationEnvelope('files must be a non-empty array of absolute paths');
      }
      if (files.length > 200) {
        return validationEnvelope('Too many files in one call (max 200)');
      }
      // The IPC handler expects { name, path, size } per file. We have only
      // paths here; derive the rest via fs.statSync. Files that don't exist
      // or aren't regular files get reported back as `rejected` by the
      // pipeline's per-file validator (validateInputFile in bulk-upload.js).
      // REGRESSION GUARD (2026-04-29, Gitar PR #143 finding 2): use the
      // promise-based fs API so 200 stat calls don't block the Electron
      // main-process event loop (~100-200ms stall on slow disks would
      // freeze IPC + UI). The handler is already async — there's no
      // reason to use the sync variant.
      const fileObjs = [];
      const preRejected = [];
      for (const p of files) {
        if (typeof p !== 'string' || !p) {
          preRejected.push({ file: '(empty)', reason: 'bad-input' });
          continue;
        }
        let st;
        try { st = await fs.promises.stat(p); }
        catch { preRejected.push({ file: path.basename(p), reason: 'not-found' }); continue; }
        if (!st.isFile()) {
          preRejected.push({ file: path.basename(p), reason: 'not-a-file' });
          continue;
        }
        fileObjs.push({ name: path.basename(p), path: p, size: st.size });
      }
      if (fileObjs.length === 0) {
        return envelope.ok({
          data: {
            summary: `No usable files (${preRejected.length} rejected)`,
            added: [],
            skippedDup: [],
            autoAssociated: [],
            needsReview: [],
            rejected: preRejected,
          },
        });
      }
      const result = await ctx.bulkUploadAssets({ brand, files: fileObjs });
      if (result && result.error) {
        return envelope.fail(errors.makeError('INTERNAL_ERROR', { message: result.error }));
      }
      const added = (result.added || []).length;
      const auto = (result.autoAssociated || []).length;
      const review = (result.needsReview || []).length;
      const skipped = (result.skippedDup || []).length;
      const rejectedAll = (result.rejected || []).concat(preRejected);
      return envelope.ok({
        data: {
          summary: `Uploaded ${added} (${auto} auto-filed, ${review} need review, ${skipped} duplicates, ${rejectedAll.length} rejected)`,
          added: result.added || [],
          skippedDup: result.skippedDup || [],
          autoAssociated: result.autoAssociated || [],
          needsReview: result.needsReview || [],
          rejected: rejectedAll,
          failedMoves: result.failedMoves || [],
        },
      });
    },
  }, tool, z, ctx));

  // ── brand_guide ──────────────────────────────────────────
  //
  // Validate, write, or read the brand-guide.json for a brand.
  tools.push(defineTool({
    name: 'brand_guide',
    description: 'Validate, write, or read a brand-guide.json. Validate runs WCAG contrast math + forbidden-word scan + schema checks without persisting. Write atomically persists a pre-validated guide. Read returns the persisted guide for review / downstream creative generation.',
    destructive: true,
    idempotent: true,
    costImpact: 'none',
    brandRequired: false,
    preview: false,
    input: {
      action: z.enum(['validate', 'write', 'read']).describe('validate=dry-run checks only; write=persist to brand folder; read=return persisted guide'),
      brand: brandSchema.optional().describe('Brand name — required for write and read'),
      brandGuide: z.any().optional().describe('The brand guide JSON object (required for validate and write)'),
    },
    handler: async (args) => {
      const action = `${args.action}-brand-guide`;
      if (action === 'validate-brand-guide' && !args.brandGuide) {
        return validationEnvelope('brandGuide (the JSON object) is required for validate');
      }
      if (action === 'write-brand-guide' && (!args.brand || !args.brandGuide)) {
        return validationEnvelope('brand and brandGuide are both required for write');
      }
      if (action === 'read-brand-guide' && !args.brand) {
        return validationEnvelope('brand is required for read');
      }
      const payload = { action, brand: args.brand };
      if (args.brandGuide !== undefined) {
        if (typeof args.brandGuide === 'string') {
          try {
            payload.brandGuide = JSON.parse(args.brandGuide);
          } catch (e) {
            return validationEnvelope(`brandGuide is not valid JSON: ${e.message}`);
          }
        } else {
          payload.brandGuide = args.brandGuide;
        }
      }
      return toEnvelope(await runBinary(ctx, action, payload, { timeout: 30000 }));
    },
  }, tool, z, ctx));

  // ── brand_activate ───────────────────────────────────────
  //
  // Atomically promote a freshly-scaffolded brand to the active brand. Called
  // by the merlin-setup skill the instant `brand.md` exists, so the rest of
  // the onboarding conversation (scheduled-task creation, the WOW summary)
  // is associated with the new brand thread. The host updates `.merlin-state`
  // and fires a `brand-activated` IPC event that the renderer uses to refresh
  // its dropdown / connections / spells / perf bar — WITHOUT restarting the
  // SDK session (the current turn is the setup turn) and WITHOUT repainting
  // chat (the user is watching the setup conversation; tearing it down to
  // load an empty new-brand thread mid-onboarding would be terrible UX).
  tools.push(defineTool({
    name: 'brand_activate',
    description: 'Register + activate a brand so it appears in the dropdown. Call this FIRST during onboarding — right after the user gives their website URL and BEFORE scraping — passing {brand, displayName, url}. The host creates assets/brands/<brand>/ with a stub brand.md + memory.md and switches to it immediately, so if the scrape or any later step fails the brand is already saved + switchable and setup can resume (no redo). Updates the dropdown selector and refreshes connections / spells / perf bar. Idempotent — calling with the already-active brand is a no-op. On a later plain switch, call with just {brand}.',
    destructive: false,
    idempotent: true,
    costImpact: 'none',
    brandRequired: false,
    input: {
      brand: z.string().regex(BRAND_NAME_PATTERN).describe('Brand folder name under assets/brands/ (lowercase, alphanumeric + hyphen/underscore). Derive from the domain (gymshark.com → "gymshark") and keep it fixed for the life of the brand.'),
      displayName: z.string().optional().describe('Human-readable brand name shown in the dropdown + stub brand.md. Pass on first registration; omit on a plain switch.'),
      url: z.string().optional().describe('Brand website URL. Passing this (or displayName) tells the host to CREATE the brand if it does not exist yet — the dropdown-first registration. Omit on a plain switch to keep the switch-only guard.'),
    },
    handler: async ({ brand, displayName, url }) => {
      if (typeof ctx.activateBrand !== 'function') {
        return envelope.fail(errors.makeError('INTERNAL_ERROR', {
          message: 'host did not wire ctx.activateBrand — brand_activate is unavailable in this build',
        }));
      }
      const result = ctx.activateBrand(brand, { displayName, url });
      if (!result || result.ok !== true) {
        const rawCode = (result && result.code) || 'INTERNAL_ERROR';
        // The host returns VALIDATION for malformed slugs; the canonical code
        // table calls that INVALID_INPUT. BRAND_MISSING and INTERNAL_ERROR
        // pass through unchanged.
        const code = rawCode === 'VALIDATION' ? 'INVALID_INPUT' : rawCode;
        return envelope.fail(errors.makeError(code, {
          message: (result && result.message) || 'brand activation failed',
        }));
      }
      // REGRESSION GUARD (2026-05-10, D003): nextSuggested points the agent
      // at connection_status so the post-activation flow can show what
      // platforms are wired up for the now-active brand.
      return envelope.ok({
        data: {
          summary: result.previousBrand && result.previousBrand !== brand
            ? `Activated brand "${brand}" (was "${result.previousBrand}")`
            : `Activated brand "${brand}"`,
          brand,
          previousBrand: result.previousBrand || '',
        },
        nextSuggested: ['connection_status'],
      });
    },
  }, tool, z, ctx));

  // ── decisions ────────────────────────────────────────────
  tools.push(defineTool({
    name: 'decisions',
    description: 'Read the brand\'s DecisionFact chain (signed kill/scale events). action=queue returns unconsumed decisions that still need a follow-up (e.g. kills awaiting a replacement ad).',
    destructive: false,
    idempotent: true,
    costImpact: 'none',
    brandRequired: true,
    input: {
      action: z.enum(['queue']).describe('queue=list unconsumed DecisionFacts (kills needing replacements)'),
      brand: brandSchema.describe('Brand name'),
      sinceUnix: z.number().optional().describe('Only return decisions with Timestamp >= this Unix seconds value (default: all)'),
    },
    handler: async (args) => {
      const payload = { action: 'decision-queue', brand: args.brand };
      if (args.sinceUnix !== undefined) payload.sinceUnix = args.sinceUnix;
      return toEnvelope(await runBinary(ctx, 'decision-queue', payload));
    },
  }, tool, z, ctx));

  // ── spend_control ────────────────────────────────────────
  //
  // REGRESSION GUARD (2026-09-04, resume-all-spend-had-no-route): Rule 23,
  // both directions, and the worst shape of it. The engine ships a master
  // spend kill-switch pair (autocmo-core/spend_pause.go: pause-all-spend and
  // resume-all-spend, routed in main.go). NEITHER had an MCP route, so the
  // capability was unreachable from the app at all; and because
  // resume-all-spend is the ONLY thing that lifts the pause flag (every
  // spend-increasing action refuses while it is set, including force=true),
  // the asymmetric half of that gap is a one-way door: an operator who pauses
  // through any surface has no in-app way back.
  //
  // The two actions are deliberately gated differently, mirroring the engine:
  //   pause-all:  NOT approval-gated. Pausing is the emergency brake; making
  //                the brake ask permission defeats it. Routed READ_ONLY-ish
  //                for the same reason meta_batch_pause is: it moves no money
  //                in the spending direction. It is still a real state change,
  //                so the tool is marked destructive for the SDK preview layer.
  //   resume-all: approval-gated in the engine (requireApproval), so it MUST
  //                carry `approved` in this schema AND appear in
  //                CARDED_DESTRUCTIVE_ACTIONS + BASH_CARDED_DESTRUCTIVE, or it
  //                is the quiz-funnel-gen bug again: reachable by name, fatal
  //                on every call.
  //
  // The engine reads the operator's pause note off cmd.SlackMessage (it reuses
  // that field rather than adding a Command field for one edge case), so the
  // handler maps `reason` onto it explicitly. A caller passing `reason` and
  // getting it silently dropped is the Rule 23 param half of the same bug.
  tools.push(defineTool({
    name: 'spend_control',
    description: 'Master ad-spend kill switch for a brand. action=pause-all makes Merlin refuse every spend-increasing action across all platforms until it is lifted (existing campaigns at the platform keep running , pause those in Ads Manager for a true platform-side stop). action=resume-all lifts the pause and is the ONLY way to lift it; it shows an approval card and the engine refuses it without the approved flag.',
    destructive: true,
    idempotent: true,
    costImpact: 'none',
    brandRequired: true,
    // preview:false. The SDK preview round-trip exists to let the agent show a
    // computed blast radius before a large or ambiguous write; there is nothing
    // to compute here (two actions, one brand, no payload), and pause-all is an
    // emergency brake that must not gain a second round-trip. resume-all's gate
    // is the host approval card plus the engine's requireApproval, both of
    // which are already mandatory.
    preview: false,
    input: {
      action: z.enum(['pause-all', 'resume-all']).describe('pause-all=block all Merlin-initiated spend for this brand; resume-all=lift that block (approval required)'),
      brand: brandSchema.describe('Brand name'),
      reason: z.string().optional().describe('pause-all only: short operator note recorded with the pause and included in the Slack alert.'),
      approved: z.boolean().optional().describe('Approval flag for resume-all. Set by the Electron approval card on user click; the engine REFUSES the resume without it. Do not set true unless the user explicitly approved re-enabling Merlin ad spend for this brand.'),
    },
    handler: async (args) => {
      const action = args.action === 'resume-all' ? 'resume-all-spend' : 'pause-all-spend';
      const payload = { brand: args.brand };
      if (args.action === 'resume-all') {
        // Forwarded, never synthesized: the flag has to come from the
        // approval card, which is what makes it mean "a human agreed".
        if (args.approved) payload.approved = true;
      } else if (args.reason) {
        // The engine reads the pause note from cmd.SlackMessage.
        payload.slackMessage = args.reason;
      }
      return toEnvelope(await runBinary(ctx, action, payload));
    },
  }, tool, z, ctx));

  // ── jobs_poll / jobs_list / jobs_cancel ─────────────────────
  //
  // Long-running tools (bulk-push to 500 ads, 30k-product catalog sync,
  // full-site SEO audit) return { jobId } immediately and run the work in
  // the background. The agent polls jobs_poll until state is terminal
  // (done / failed / cancelled), then reads the final envelope from
  // `progress.result`. This is the piece that unlocks Forever-21-scale
  // work inside the 5-minute MCP timeout.
  //
  // ctx.jobStore is the shared JobStore instance wired in mcp-server.js.
  // If missing (e.g., stripped-down test harnesses), the three tools
  // return a clean BRAND_MISSING-style envelope instead of crashing.
  //
  // STATUS (2026-09-04, audited): the store is wired (mcp-server.js
  // constructs ctx.jobStore on every server build and main.js's before-quit
  // stops its prune timer) and all three tools are registered, reachable, and
  // covered end-to-end against a real started store in
  // app/mcp-jobs-tools.test.js. What does NOT yet exist is a PRODUCER: no
  // shipped tool calls jobStore.start(), so on a live install jobs_list
  // correctly returns an empty list rather than being broken. This is a
  // capability gap, not dead code, and it is deliberate — routing an existing
  // tool through the job path changes its contract from "returns a result" to
  // "returns a jobId the agent must poll", which the skills would have to
  // learn in the same release.
  //
  // To add the first producer: in the tool's handler, return
  // `envelope.ok({ data: ctx.jobStore.start({ tool, brand, runFn }) })` where
  // runFn does the work and calls reportProgress; keep the synchronous path
  // for small inputs and take the job path only past a size threshold, so a
  // one-ad push never makes the agent poll. The `longRunning: true`
  // annotation on `video` / `transcribe` / `meta_import` marks the candidates.
  // Do NOT delete this subsystem to "remove dead code": it is the only
  // overflow path for work that cannot finish inside runBinary's timeout,
  // which now sits deliberately just inside the MCP call boundary.
  const jobsMissingEnvelope = () =>
    envelope.fail(errors.makeError('INTERNAL_ERROR', {
      message: 'Job store is not initialized on this MCP server.',
      next_action: 'Check that createMerlinMcpServer() wired ctx.jobStore.',
    }));

  tools.push(defineTool({
    name: 'jobs_poll',
    description: 'Poll a background job by jobId. Returns the job state (queued|running|done|failed|cancelled), progress, and the final envelope once terminal. Call this repeatedly for long-running tools until state is terminal.',
    destructive: false,
    idempotent: true,
    costImpact: 'none',
    brandRequired: false,
    input: {
      jobId: z.string().describe('The jobId returned by a long-running tool'),
    },
    handler: async ({ jobId }) => {
      if (!ctx.jobStore) return jobsMissingEnvelope();
      const job = ctx.jobStore.get(jobId);
      if (!job) {
        return envelope.fail(errors.makeError('JOB_NOT_FOUND', {
          message: `Job ${jobId} not found or already pruned.`,
          next_action: 'Verify the jobId, or re-run the originating tool if the job was pruned after 7-day retention.',
        }));
      }
      return envelope.ok({
        data: {
          summary: `Job ${job.jobId} ${job.state}${typeof job.pct === 'number' ? ` (${Math.round(job.pct * 100)}%)` : ''}`,
          jobId: job.jobId,
          tool: job.tool,
          brand: job.brand,
          state: job.state,
          stage: job.stage,
          pct: job.pct,
          etaSec: job.etaSec,
          createdAt: job.createdAt,
          updatedAt: job.updatedAt,
          result: job.result,
          error: job.error,
          terminal: ['done', 'failed', 'cancelled'].includes(job.state),
        },
        progress: {
          jobId: job.jobId,
          stage: job.stage,
          pct: job.pct,
          eta_sec: job.etaSec,
        },
      });
    },
  }, tool, z, ctx));

  tools.push(defineTool({
    name: 'jobs_list',
    description: 'List background jobs, newest first. Filter by brand, tool, or state. Terminal jobs are retained for 7 days.',
    destructive: false,
    idempotent: true,
    costImpact: 'none',
    brandRequired: false,
    input: {
      brand: brandSchema.optional().describe('Filter by brand'),
      tool: z.string().optional().describe('Filter by tool name (e.g. "meta_bulk_push")'),
      state: z.enum(['queued', 'running', 'done', 'failed', 'cancelled']).optional().describe('Filter by state'),
      limit: z.number().optional().describe('Max results (default: 50)'),
    },
    handler: async (args) => {
      if (!ctx.jobStore) return jobsMissingEnvelope();
      const filters = { limit: typeof args.limit === 'number' ? args.limit : 50 };
      if (args.brand) filters.brand = args.brand;
      if (args.tool) filters.tool = args.tool;
      if (args.state) filters.state = args.state;
      const jobs = ctx.jobStore.list(filters).map((j) => ({
        jobId: j.jobId,
        tool: j.tool,
        brand: j.brand,
        state: j.state,
        stage: j.stage,
        pct: j.pct,
        createdAt: j.createdAt,
        updatedAt: j.updatedAt,
      }));
      return envelope.ok({
        data: {
          summary: `${jobs.length} job(s)`,
          jobs,
          filters,
        },
      });
    },
  }, tool, z, ctx));

  tools.push(defineTool({
    name: 'jobs_cancel',
    description: 'Request cancellation of a running background job. The job will transition to "cancelled" state on the next checkpoint. Already-terminal jobs return unchanged.',
    destructive: true,
    idempotent: true,
    costImpact: 'none',
    brandRequired: false,
    preview: false,
    input: {
      jobId: z.string().describe('The jobId to cancel'),
    },
    handler: async ({ jobId }) => {
      if (!ctx.jobStore) return jobsMissingEnvelope();
      const result = ctx.jobStore.cancel(jobId);
      if (!result.cancelled && result.reason === 'not_found') {
        return envelope.fail(errors.makeError('JOB_NOT_FOUND', {
          message: `Job ${jobId} not found.`,
          next_action: 'Use jobs_list to find the active jobId.',
        }));
      }
      return envelope.ok({
        data: {
          summary: result.cancelled
            ? `Cancellation requested for ${jobId}`
            : `Job ${jobId} already ${result.state || 'terminal'}; no cancellation needed`,
          jobId,
          cancelled: result.cancelled,
          reason: result.reason,
          state: result.state || null,
        },
      });
    },
  }, tool, z, ctx));

  return tools;
}

module.exports = {
  buildTools,
  runBinary,
  toEnvelope,
  validationEnvelope,
  validateBudget,
  isBrandMissing,
  BRAND_OPTIONAL_ACTIONS,
  META_AUDIT_ACTION_MAP,
  metaAuditEngineAction,
  BUDGET_HARD_CEILING,
  // Revoked-grant tile signal: exported for tests (auth-failures wiring).
  platformForAuthSignal,
  noteAuthSignalFromResult,
  // Progress + fallback internals — exported so tests can clear the tracker
  // between runs. `_resetScrapeTimeoutTrackerForTests` MUST NOT be called
  // from production code; it exists solely to keep test isolation clean.
  _resetScrapeTimeoutTrackerForTests,
  SCRAPE_TIMEOUT_TTL_MS,
  // Export-job heartbeat / stall watchdog / restart recovery (tests).
  startExportJob,
  recoverExportJobs,
  watchExportChild,
  parseExportProgressLine,
  RESTART_RESUMABLE_EXPORT_ACTIONS,
  EXPORT_JOB_STALL_MS,
};
