#!/usr/bin/env node
// Merlin — PreToolUse guard for Bash / WebFetch / Edit / Write / Read.
//
// Runs before every matching tool call. Exits 2 (blocking) if Claude attempts
// to reach ad platform APIs directly, use raw sockets, run inline network code,
// or read/tamper with Merlin credential files.
//
// This is the FIRST line of defense. canUseTool in main.js is the second.
// Both must agree for a bypass to succeed; both fail-closed on error.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ── Banned hosts — direct access is never allowed ─────────────────────────
// Match as substring of a URL (with http/https prefix).
const BANNED_HOSTS = [
  'graph.facebook.com',
  'business.facebook.com',
  'business-api.tiktok.com',
  'open-api.tiktok.com',
  'open.tiktokapis.com',
  'ads-api.tiktok.com',
  'googleads.googleapis.com',
  'www.googleadservices.com',
  'advertising-api.amazon.com',
  'advertising-api-eu.amazon.com',
  'advertising-api-fe.amazon.com',
  'sellingpartnerapi-na.amazon.com',
  'sellingpartnerapi-eu.amazon.com',
  'sellingpartnerapi-fe.amazon.com',
  // Google Tag Manager. A direct call from Claude would bypass gtmRequest,
  // and GTM's quota is PER GOOGLE CLOUD PROJECT (0.25 QPS / 10k per day)
  // shared across every Merlin install — so one bypassing call burns
  // budget for all users, not just this one. It would also bypass the
  // requireApproval gate on the write path, which is the only thing
  // standing between an agent and publishing tags to a live website.
  'tagmanager.googleapis.com',
  'a.klaviyo.com',
  'api.klaviyo.com',
  'adsapi.snapchat.com',
  // Snap Business API host (Public Profiles lookup in snapchat_dpa_read.go).
  'businessapi.snapchat.com',
  'ads-api.pinterest.com',
  // Pinterest API v5 host. Every Pinterest call must route through the
  // binary (pinterest.go) so rate-limit preflight and the approval gate on
  // pinterest-kill / pinterest-activate run.
  'api.pinterest.com',
  // X Ads API (current and legacy hosts). Every X call must route through
  // the binary (twitter_ads.go) so the Worker-side OAuth 1.0a signing,
  // rate-limit preflight and the approval gate on twitter-kill /
  // twitter-activate run.
  'ads-api.x.com',
  'ads-api.twitter.com',
  // Stripe — read-only reporting via the binary. Direct `curl api.stripe.com`
  // from Claude would bypass the binary's read-only enforcement (stripeGet)
  // and the rate-limit preflight. All Stripe access must go through the binary.
  'api.stripe.com',
  // Stripe OAuth authorize + token URLs. The binary opens authorize in the
  // user's browser and the BFF at merlingotme.com handles the token exchange —
  // Claude never needs to touch connect.stripe.com directly.
  'connect.stripe.com',
  // Triple Whale — brand-specific analytics (NC-ROAS, NCPA, MER, blended ROAS).
  // The Summary Page pull and the OAuth authorize/token endpoints all live under
  // api.triplewhale.com. Every call MUST go through triplewhale.go (which wraps
  // PreflightCheck + RecordSuccess and resolves the OAuth token / personal API
  // key from the vault). A direct curl/WebFetch would bypass the rate-limit
  // preflight and could leak the Bearer token via shell history.
  'api.triplewhale.com',
  // OpenAI / ChatGPT Ads — paid-ads platform. Every campaign/ad-group/ad create
  // + insights call MUST go through openai_ads.go (PreflightCheck + budget
  // validation + recordActiveSpend); a direct curl/WebFetch would bypass the
  // spend safety rails + rate-limit preflight and could leak the Bearer key.
  'api.ads.openai.com',
  // Unity Ads (Unity Grow): app-install campaigns. Management (unified
  // Advertiser API), reporting (Stats API v2) and the legacy migration probe
  // all live under services.api.unity.com; the substring also covers the
  // staging.services.api.unity.com sibling. Every call MUST go through
  // unity_ads.go (PreflightCheck, approval, budget and bid ceilings); a
  // direct curl/WebFetch would bypass them and leak the Basic-auth service
  // account key. Merlin uses no other Unity Services API, so blocking the
  // whole host is intended.
  'services.api.unity.com',
  // Rokt — post-transaction ad network reporting (read-only). The OAuth token
  // exchange + Query API reporting both live under api.rokt.com. Every call MUST
  // go through rokt.go (PreflightCheck + RecordSuccess; resolves the brand's
  // App ID/Secret from the vault). A direct curl/WebFetch would bypass the
  // rate-limit preflight and could leak the Basic-auth credentials.
  'api.rokt.com',
  // Rakuten Advertising (affiliate network, formerly LinkShare) reporting,
  // read-only. The Advertiser Reporting API lives on ran-reporting and carries
  // a private per-report token in the query string, so a direct curl/WebFetch
  // would leak it into shell history and bypass the rate-limit preflight.
  // api.linksynergy.com is the legacy network API host. Every call MUST go
  // through rakuten.go (PreflightCheck + RecordSuccess).
  'ran-reporting.rakutenmarketing.com',
  'api.linksynergy.com',
  // impact.com (affiliate / partnership platform, formerly Impact Radius)
  // reporting, read-only. The Brand API authenticates with the brand's Account
  // SID + Auth Token over Basic auth and honours a _method=PUT|DELETE override
  // even on GET, so a direct curl/WebFetch could both leak the token and write.
  // Every call MUST go through impact.go (PreflightCheck + RecordSuccess, GET
  // only, _method refused).
  'api.impact.com',
  // ShipStation: shipping reporting + raw export, read-only. V1 authenticates
  // with the brand's API Key + Secret over Basic auth and V2 with an API-Key
  // header; both APIs also expose label-buying and order-mutating writes, so a
  // direct curl/WebFetch could both leak the credentials and spend postage.
  // Every call MUST go through shipstation.go (PreflightCheck + the
  // X-Rate-Limit-Reset gate, GET only, path allowlist).
  'ssapi.shipstation.com',
  'api.shipstation.com',
  // Foreplay — competitor ad intelligence. Routed through the binary so every
  // credit-burning call passes PreflightCheck + shows up in the audit log.
  // Direct curl/WebFetch would bypass the user's credit budget telemetry and
  // could leak the Bearer API key via shell history.
  'public.api.foreplay.co',
  // TrendTrack — ecommerce intelligence (Shopify stores, ads, email
  // library, brand tracker). Same threat model as Foreplay: credit-metered
  // workspace API; direct curl bypasses the user's monthly credit budget
  // and would leak the Bearer key into shell history. Every TrendTrack
  // call MUST go through trendtrack.go's trendtrackRequest helper which
  // wraps PreflightCheck.
  'api.trendtrack.io',
  // AppLovin reporting (MAX publisher + AppDiscovery advertiser). The binary
  // enforces PreflightCheck against the shared rate-limit bucket; a direct
  // curl would bypass it and could trip AppLovin's server-side QPM guard.
  'r.applovin.com',
  'o.applovin.com',
  'ms.applovin.com',
  // Postscript SMS. CRITICAL — postscript.go runs preflightTCPA (quiet hours,
  // consent, 10DLC) before every send. A direct curl would bypass every one
  // of those guards and is a TCPA-compliance blocker, not a convenience issue.
  'api.postscript.io',
  // Reddit Ads API. ads-api.reddit.com is the paid-ads surface; oauth.reddit.com
  // is the authenticated organic surface (reddit_organic.go prospecting/posting).
  // Both are rate-limited and route through PreflightCheck in the binary — a
  // direct curl bypasses the preflight AND the organic dedup cache, landing the
  // user in Reddit's automation review queue. Authorize uses www.reddit.com
  // (browser flow), which stays allowed.
  'ads-api.reddit.com',
  'oauth.reddit.com',
  // LinkedIn Ads API. api.linkedin.com is the campaign/creative surface; it is
  // rate-limited and routes through PreflightCheck. Authorize uses
  // www.linkedin.com (browser flow), which stays allowed.
  'api.linkedin.com',
  // Etsy Open API v3. openapi.etsy.com is the listing/shop surface; rate-limited
  // and preflight-gated in the binary. Authorize uses www.etsy.com (browser
  // flow), which stays allowed.
  'openapi.etsy.com',
  // Threads Graph API. graph.threads.net is the publish/insights surface;
  // rate-limited and preflight-gated. Authorize uses threads.net (browser flow),
  // which stays allowed.
  'graph.threads.net',
];

// Shopify Admin API is blocked but OAuth authorize URL stays allowed (user-facing).
const SHOPIFY_ADMIN_API = /\.myshopify\.com\/admin\/api/i;

// ── Allowlisted URLs (bypass banned-host checks) ──────────────────────────
// Short, specific. Used for updates + telemetry only.
const ALLOWED_URL_PREFIXES = [
  'https://github.com/oathgames/',
  'https://api.github.com/repos/oathgames/',
  'https://raw.githubusercontent.com/oathgames/',
  'https://merlingotme.com/',
  'https://www.merlingotme.com/',
  'https://api.merlingotme.com/',
];

// ── Raw socket tools ──────────────────────────────────────────────────────
const RAW_SOCKET_PATTERNS = [
  /\bnc\s+-/,
  /\bncat\b/,
  /\bsocat\b/,
  /\bopenssl\s+s_client\b/,
  /\btelnet\b/,
];

// ── Inline-script interpreters that can make network calls ───────────────
// REGRESSION GUARD (2026-04-16): `node -p` / `--print` executes arbitrary JS
// just like `-e` / `--eval` — it evaluates the expression and prints the
// result. Combined forms `-pe` / `-ep` are also accepted by Node. The
// previous list only caught `-e|--eval`, so `node -p "require('https').get(…)"`
// sailed through both INLINE_SCRIPT_PATTERNS and SCRIPT_FILE_PATTERNS
// (the latter explicitly excludes `-p`). Keep all four forms here.
const INLINE_SCRIPT_PATTERNS = [
  /\bnode\s+(-e|--eval|-p|--print|-pe|-ep)\b/,
  /\bpython3?\s+-c\b/,
  /\bruby\s+-e\b/,
  /\bperl\s+-e\b/,
  /\bdeno\s+eval\b/,
  /\bbun\s+(-e|--eval)\b/,
  // PowerShell — covers -c (command string), -Command, -EncodedCommand
  /\b(powershell|pwsh)\s+(-c|-Command|-[eE]nc)\b/,
];

// Script file execution — block `node file.js`, `python file.py` etc. when
// the script file contains banned hosts or network calls. Without this,
// Claude can Write a script then Run it to bypass inline-script checks.
const SCRIPT_FILE_PATTERNS = [
  /\bnode\s+(?!-e\b|--eval\b|--check\b|-p\b|--version\b)[^\s|&;]+\.(js|mjs|cjs)\b/,
  /\bpython3?\s+(?!-c\b|--version\b|-m\s+pip\b)[^\s|&;]+\.py\b/,
  /\bruby\s+(?!-e\b|--version\b)[^\s|&;]+\.rb\b/,
  /\bperl\s+(?!-e\b|--version\b)[^\s|&;]+\.pl\b/,
  /\bbun\s+(?!-e\b|--eval\b)[^\s|&;]+\.(js|ts)\b/,
  /\bdeno\s+run\b/,
];

// Tools that can make HTTP requests outside of curl/wget (Windows-specific).
// These are not in HTTP_FETCH_VERBS because they don't take URLs the same way.
const WINDOWS_HTTP_TOOLS = [
  /\bcertutil\s+-urlcache\b/i,
  /\bbitsadmin\s+\/transfer\b/i,
  /\bStart-BitsTransfer\b/i,
];

// ── Destructive shell commands ────────────────────────────────────────────
// REGRESSION GUARD (2026-07-04, SEC RSI — fold-in of the fail-open inline hook):
// This blocklist previously lived ONLY as an inline `node -e` hook in
// .claude/settings.json that parsed `process.env.TOOL_INPUT`. The Claude Agent
// SDK delivers PreToolUse payloads on STDIN, not env — so TOOL_INPUT was always
// unset, the inline guard saw an empty command, every pattern short-circuited on
// the empty string, and the ENTIRE destructive-command blocklist was a silent
// no-op under the real harness (fail-OPEN). A prompt-injection from scraped
// brand HTML / competitor ad copy could therefore drive the agent into any of
// these. Moving them here — into the stdin-first, fail-CLOSED reader — makes the
// guard actually run. In a Merlin end-user session the agent is an ad-creation
// assistant; it never legitimately needs any of these, so enforcement has zero
// UX cost. Do NOT move these back inline. See settings.json for the removed hook.
const DESTRUCTIVE_COMMAND_PATTERNS = [
  /\brm\s+-rf\s+[\\/~]/i,               // recursive force-delete of root / home / abs path
  /\bformat\s+[a-z]:/i,                 // Windows drive format
  /\bshutdown\b/i,
  /\breboot\b/i,
  /\bmkfs\b/i,                          // *nix filesystem create
  /\bdd\s+if=/i,                        // raw disk write
  /\bdel\s+\/[sSqQ]\b/i,                // Windows recursive / quiet delete
  /\breg\s+(add|delete)\b/i,            // Windows registry mutation
  /\bchmod\s+777\s+\//i,                // world-writable on an absolute path
  /\bgit\s+(push|reset\s+--hard|rebase|force)\b/i,
  /\bnpm\s+(install|i)\s+-g\b/i,        // global package install
  /\bpip\s+install\b/i,
  /\bbrew\s+install\b/i,
  /\bapt(-get)?\s+(install|remove|purge)\b/i,
  /\bsudo\b/i,
  /\b(powershell|pwsh)\b[^\n]*-[eE]nc/i, // encoded PowerShell command
  /\bcurl\b[^\n]*\|\s*(ba)?sh\b/i,       // curl | sh
];

// ── App-source / framework files — mutation is blocked, reads allowed ──────
// REGRESSION GUARD (2026-07-04, SEC RSI — fold-in): the second fail-open inline
// hook in settings.json guarded these shipped framework files against Edit/Write.
// It also fail-opened (same TOOL_INPUT-on-env bug), so mutation of style.css,
// index.html, CLAUDE.md, version.json, package.json, settings.json, and the
// commands/hooks/skills trees was unprotected under the real SDK. Folded here.
// CRITICAL DIFFERENCE from the credential patterns above: these are checked ONLY
// for WRITE tools (Edit/Write/NotebookEdit/MultiEdit). The app legitimately READS
// several of them at runtime (version.json for /update, CLAUDE.md as instructions,
// etc.), so a read+write block would break the product. The security intent is
// to stop the agent from REWRITING shipped framework files (which would re-route
// skills, disable hooks, or bump the update manifest) — that is a write concern.
const APP_SOURCE_WRITE_PATTERNS = [
  /[/\\]app[/\\](style\.css|index\.html)$/i,
  /[/\\]\.claude[/\\]settings\.json$/i,
  /[/\\]\.claude[/\\]commands[/\\]/i,
  /[/\\]\.claude[/\\]hooks[/\\]/i,
  /[/\\]\.claude[/\\]skills[/\\]/i,
  /(^|[/\\])CLAUDE\.md$/i,
  /(^|[/\\])version\.json$/i,
  /(^|[/\\])package(-lock)?\.json$/i,
  // Shell login / profile files — mutation is a persistence-attack vector.
  /[/\\]\.(bashrc|zshrc|bash_profile|profile)$/i,
  // OS config trees — the agent never needs to write these.
  /(^|[/\\])etc[/\\]/i,
  /[/\\]Windows[/\\]System/i,
];
// Write-shape tools (payload carries file_path AND the tool mutates it).
const WRITE_TOOL_NAMES = /^(Edit|Write|NotebookEdit|MultiEdit)$/i;

// Keywords inside inline scripts that indicate network intent.
const NETWORK_INTENT_KEYWORDS = [
  /require\(['"]https?['"]\)/,
  /require\(['"]net['"]\)/,
  /from\s+['"]https?['"]/,
  /\burllib\b/,
  /\brequests\b/,
  /\.fetch\(/,
  /\baxios\b/,
  /\bgot\(/,
  /\bhttp\.client\b/,
  /socket\.create_connection/,
  /\bnet\.connect\b/,
  /\bnet\.createConnection\b/,
  // PowerShell .NET HTTP classes — string concatenation can dodge hostname
  // matching but these class names reveal network intent unambiguously.
  /\bNet\.WebClient\b/i,
  /\bSystem\.Net\b/i,
  /\bWebRequest\b/i,
  /\bHttpClient\b/i,
  /\bInvoke-Expression\b/i,
  /\biex\s/i,
];

// ── Protected files — never readable/writable by Claude ──────────────────
// Two families: PATH patterns anchor to end-of-string (for file_path checks),
// COMMAND patterns match anywhere in a shell command (may be followed by
// pipes, redirects, args). Keeping them separate avoids the pipe bypass.
const PROTECTED_PATH_PATTERNS = [
  // REGRESSION GUARD (2026-09-04, Rule 7 sibling gap): these three anchored
  // on `$`, so the atomic-write siblings every writer of these files
  // produces — `merlin-config.json.bak`, `merlin-config.json.tmp`,
  // `.merlin-config-<brand>.json.bak`, `.merlin-tokens-<brand>.tmp` — sailed
  // straight past the blocklist while the file itself was blocked. Those
  // siblings carry the SAME plaintext platform tokens (the 2026-07-13 stale
  // brand-config incident is exactly what lives in them). Hard-Won Security
  // Rule 7 requires `(\.|$)` on every critical-file pattern for this reason.
  // DO NOT tighten these back to `$`.
  /merlin-config\.json(\.|$)/i,
  /\.merlin-config-[a-z0-9_-]+\.json(\.|$)/i,
  /\.merlin-tokens[a-z0-9_-]*(\.|$)/i,
  /\.merlin-vault(\.|$)/i,
  /\.merlin-ratelimit(\.|$)/i,
  /\.merlin-audit(\.|$)/i,
  // Signed entitlement preflight cache (AES-GCM encrypted envelope over an
  // Ed25519-signed payload). Tampering is detected at load time by sig
  // verification, but unrestricted delete access would let a rogue tool
  // force a fresh network round-trip every invocation and degrade user
  // experience. `(\.|$)` covers the `.tmp` atomic-write sibling per Rule 7.
  /\.merlin-entitlement-cache(\.|$)/i,
  // Per-brand conversation history (role + text per bubble). Exfiltration
  // would leak every marketing decision, customer complaint, revenue
  // figure, and strategy discussion across every brand. Atomic-write
  // siblings (.bak/.tmp) covered by (\.|$) per Rule 7.
  /\.merlin-threads(\.|$)/i,
  /\.merlin-reddit-cache(\.|$)/i,
  // Desktop relay credentials — encrypted via safeStorage but contains the
  // session + desktop token that authenticate to the Cloudflare relay.
  // Exfiltration would let an attacker impersonate the desktop and receive
  // every message the PWA sends. Apply the same (\.|$) atomic-write guard
  // as the other blobs.
  /\.merlin-relay-creds(\.|$)/i,
  // Fact-binding HMAC session key (hex-on-disk) + signed envelope log. The
  // key file seeds every fact envelope's HMAC; the JSONL log carries the
  // signed envelopes the renderer verifies on ingest. Either one in wrong
  // hands = fact forgery for that session. `(\.|$)` covers .bak/.tmp
  // atomic-write siblings per Rule 7.
  /\.merlin-facts-key(\.|$)/i,
  /\.merlin-facts\.[a-z0-9_-]+\.jsonl(\.|$)/i,
  // In-flight OAuth state (CSRF + PKCE verifier) persisted across restarts so
  // resume-OAuth chips can recover a flow whose browser tab closed before the
  // localhost /callback fired. The file is short-lived (10min expiry) but
  // contains active state tokens and PKCE verifiers that match the session's
  // in-memory map — a stolen copy in the window between start and callback
  // would let an attacker race the legitimate callback and claim the token.
  // `(\.|$)` covers .tmp/.bak atomic-write siblings per Rule 7.
  /\.merlin-oauth-pending(\.|$)/i,
  /\.rate-state(\.|$)/i,
  /\.rate-secret(\.|$)/i,
  // REGRESSION GUARD (2026-04-14, adversary loop 2):
  // These MUST use `(\.|$)` not `$` so they match .vault.bak, .vault.tmp,
  // .rate-state.tmp, etc. The `$` anchor was a bypass hole: vault.go:204
  // writes `%APPDATA%/Merlin/.vault.bak` during rekey, and that suffix was
  // NOT blocked — a rogue skill could `Read ~/Merlin/.vault.bak` and
  // exfiltrate an encrypted vault snapshot.
  //
  // DO NOT tighten these back to `$`. The trailing `.bak` / `.tmp` suffixes
  // are legitimate implementation details of atomic-write patterns and must
  // all be covered by the same blocklist rule.
  /[/\\]Merlin[/\\]\.vault(\.|$)/i,
  /[/\\]\.vault(\.|$)/i,
  // Per-install vault salt sits alongside .vault and seeds the v2 key
  // derivation (vault.go:vaultKey + app/main.js:_vaultDeriveKey, Codex
  // P1 #5). The salt alone doesn't decrypt the vault (it still needs
  // hostname + username), but leaking it narrows brute force from
  // (hostname × username × salt) to (hostname × username) — a meaningful
  // attacker advantage, so block it. `(\.|$)` covers `.vault-salt.tmp`
  // per Rule 7. NOTE: `\.vault(\.|$)` above does NOT match `-salt` since
  // `-` is neither dot nor end-of-string — this is a distinct entry.
  /[/\\]\.vault-salt(\.|$)/i,
  /[/\\]\.rate-state\b/i,
  /[/\\]\.rate-secret\b/i,
  // MCP source files — redaction patterns must stay secret
  /mcp-server\.js$/i,
  /mcp-tools\.js$/i,
  /mcp-redact\.js$/i,
  // REGRESSION GUARD (2026-04-16): parity with the inline Read-hook
  // blocklist in .claude/settings.json. Without these, cat/grep of
  // app/main.js, app/preload.js, app/ws-server.js, etc. from Bash sails
  // through this hook (the settings.json inline regex catches Read/Edit
  // but not Bash). Leaking these files reveals the IPC surface, auth
  // handshake, and redaction patterns.
  /[/\\]app[/\\](main|renderer|preload|ws-server|relay-client|mcp-server|mcp-tools|mcp-redact|tts-worker)\.js$/i,
  // Claude Code's own OAuth credentials file. Combined with the broad
  // `Bash(cp *)` allow-list, an unprotected path would let an adversary
  // cp it elsewhere and then Read it.
  /[/\\]\.claude[/\\]\.credentials\.json$/i,
  // Grep directory check — block searching the entire tools directory
  // Matches both absolute (C:\...\tools) and relative (.claude/tools) paths
  /\.claude[/\\]tools\/?$/i,
  // REGRESSION GUARD (2026-05-02, RSI Loop 5 G5-4): scheduled-task spell
  // bodies live at ~/.claude/scheduled-tasks/<id>/SKILL.md and were NOT
  // covered by the existing `.claude/skills/` Rule 10 protection. The
  // adversarial audit found this is exactly the surface a prompt-
  // injection from a scraped landing page or competitor ad copy can
  // hijack: rewrite Monday's spend logic during a session, the next 9am
  // fire executes the rewritten body. Same defense-in-depth pattern as
  // the shipped skills. The legitimate write path is the
  // `mcp__scheduled-tasks__create_scheduled_task` MCP tool which the user
  // explicitly invokes from the Spellbook UI — that path goes through a
  // different IPC channel and isn't subject to the file-write hook.
  // Hard-Won Rule 7: terminal `(\.|$)` (not bare `$`) so .bak / .tmp
  // atomic-write siblings are also protected. A direct write to
  // SKILL.md.bak or config.json.bak would otherwise sail past the hook.
  /[/\\]\.claude[/\\]scheduled-tasks[/\\][^/\\]+[/\\]SKILL\.md(\.|$)/i,
  /[/\\]\.claude[/\\]scheduled-tasks[/\\][^/\\]+[/\\]config\.json(\.|$)/i,
  // REGRESSION GUARD (2026-05-02, audit Wave B — B1): per-brand state
  // ledgers added in Loop 3. .merlin-active-spend.json carries every
  // platform's daily-budget commitment + timestamps; an attacker reading
  // it learns the user's full spend posture across every connected ad
  // platform — informs a multi-stage attack (which OAuth token to phish
  // next, what spend patterns to forge in a fake invoice). The dashboard
  // snapshot file (.merlin-dashboard-prev.json) carries MER, revenue,
  // and per-platform ROAS — same exfiltration risk. (\.|$) covers .bak
  // and .tmp atomic-write siblings per Hard-Won Rule 7.
  /\.merlin-active-spend(\.|$)/i,
  /\.merlin-dashboard-prev(\.|$)/i,
  // REGRESSION GUARD (2026-07-04, SEC RSI — fold-in): private-key / credential
  // stores outside the Merlin namespace. The removed settings.json inline hook
  // guarded these against Read/Edit/Write; folded here (read+write blocked —
  // exfiltration is the risk, same treatment as .claude/.credentials.json).
  // `.ssh` is also in permissions.deny for Bash; this closes the file-tool shape.
  /[/\\]\.(ssh|gnupg|aws)[/\\]/i,
  /[/\\]\.env(\.|$)/i,
  /(^|[/\\])id_(rsa|ed25519|ecdsa|dsa)(\.|$)/i,
];
const PROTECTED_COMMAND_PATTERNS = [
  /merlin-config\.json\b/i,
  /\.merlin-config-[a-z0-9_-]+\.json\b/i,
  /\.merlin-tokens[a-z0-9_-]*\b/i,
  /\.merlin-vault\b/i,
  /\.merlin-ratelimit\b/i,
  /\.merlin-audit\b/i,
  /\.merlin-facts-key\b/i,
  /\.merlin-facts\.[a-z0-9_-]+\.jsonl\b/i,
  /\.merlin-reddit-cache\b/i,
  /\.rate-state\b/i,
  /\.rate-secret\b/i,
  /\.merlin-[a-z]/i,                    // Catch-all: .merlin-api-key, .merlin-subscription, etc.
  // REGRESSION GUARD (2026-04-14, adversary loop 2): `\b` is a word boundary,
  // so `.vault\b` already catches `.vault`, `.vault.bak`, `.vault.tmp` via
  // the `.` char not being a word char. Kept explicit for readability.
  // Match the real vault file at %APPDATA%/Merlin/.vault (and .bak/.tmp siblings).
  /Merlin[/\\]\.vault\b/i,
  /AppData.*\.vault\b/i,
  /Application Support.*\.vault\b/i,
  /\.config[/\\]merlin[/\\]\.vault\b/i,
  // Vault salt — match anywhere in a shell command (grep/cp/mv/rm).
  // `-salt` follows `.vault` so `\b` after `\.vault` doesn't catch it —
  // need the explicit substring. See PROTECTED_PATH_PATTERNS for the
  // path-anchored counterpart + rationale.
  /\.vault-salt\b/i,
  // Protect framework files from mutation via cp/mv/rm
  /\.claude[/\\]hooks[/\\]/i,
  /\.claude[/\\]commands[/\\]/i,
  // REGRESSION GUARD (2026-04-18): .claude/skills/ ships routing SKILL.md
  // files that the Claude SDK loads at startup. A rogue write to a SKILL's
  // description field could re-route user intent (e.g. swap analytics for
  // ad-spend). Bash parity with the inline Read|Edit|Write hook — mutating
  // via `cp`/`mv`/`rm` must be blocked the same way as direct edits.
  /\.claude[/\\]skills[/\\]/i,
  // REGRESSION GUARD (2026-05-02, audit Wave B — B2): the Bash-shape
  // hole. RSI Loop 5 added ~/.claude/scheduled-tasks/<id>/SKILL.md to
  // PROTECTED_PATH_PATTERNS (covering Edit/Write/Read), but
  // PROTECTED_COMMAND_PATTERNS — the Bash-call form — was missed. So a
  // session prompt-injection that says `Bash(echo "evil" >>
  // ~/.claude/scheduled-tasks/merlin-daily/SKILL.md)` or `Bash(cp
  // /tmp/evil.md ~/.claude/scheduled-tasks/X/SKILL.md)` would sail
  // through the Edit-shape hook AND through the Bash blocklist,
  // rewriting Monday's spend logic. Sims 4 + 9 in the 10-persona
  // adversarial audit independently flagged this. Mirror Loop 5's
  // pattern in Bash form. The legitimate write path remains the
  // mcp__scheduled-tasks__create_scheduled_task IPC tool which the
  // user explicitly invokes from the Spellbook UI.
  /\.claude[/\\]scheduled-tasks[/\\]/i,
  /\.claude[/\\]settings\.json\b/i,
  // REGRESSION GUARD (2026-04-16): Bash parity with the settings.json
  // inline Read-hook blocklist. Blocks `cat app/ws-server.js`,
  // `grep <pat> app/preload.js`, `cp app/main.js /tmp/x`, etc.
  /[/\\]app[/\\](main|renderer|preload|ws-server|mcp-server|mcp-tools|mcp-redact|tts-worker)\.js\b/i,
  // Claude Code OAuth token file. Without this, `cp ~/.claude/.credentials.json /tmp/x`
  // (allowed by `Bash(cp *)`) followed by Read would exfiltrate the token.
  /[/\\]\.claude[/\\]\.credentials\.json\b/i,
];

// ── Audit log path ────────────────────────────────────────────────────────
function auditLogPath() {
  // The workspace root is the cwd where Claude was launched. Audit log lives
  // inside the workspace so it's visible to the user via the UI.
  return path.join(process.cwd(), '.claude', 'tools', '.merlin-audit.log');
}

const MAX_LOG_BYTES = 1024 * 1024; // 1 MB cap before rotation

function rotateIfNeeded(p) {
  try {
    const s = fs.statSync(p);
    if (s.size > MAX_LOG_BYTES) {
      fs.renameSync(p, p + '.1');
    }
  } catch {}
}

function redact(text) {
  if (!text) return '';
  const s = String(text);
  // Base64-ish tokens (>= 32 chars) → [TOKEN]
  let out = s.replace(/[A-Za-z0-9_\-+/]{32,}={0,2}/g, '[TOKEN]');
  // Bearer + access_token URL params
  out = out.replace(/(Bearer\s+)[^\s"']+/gi, '$1[REDACTED]');
  out = out.replace(/(access_token=)[^&\s"']+/gi, '$1[REDACTED]');
  return out.slice(0, 400);
}

function auditLog(reason, toolName, cmd) {
  try {
    const logPath = auditLogPath();
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    rotateIfNeeded(logPath);
    const entry = JSON.stringify({
      ts: new Date().toISOString(),
      src: 'hook',
      event: 'deny',
      reason,
      tool: toolName,
      hash: crypto.createHash('sha256').update(cmd || '').digest('hex').slice(0, 16),
      sample: redact(cmd).slice(0, 200),
    }) + '\n';
    fs.appendFileSync(logPath, entry);
  } catch { /* best-effort; never throw from the hook */ }
}

// ── Check helpers ─────────────────────────────────────────────────────────
function isAllowlisted(text) {
  if (!text) return false;
  const lower = text.toLowerCase();
  return ALLOWED_URL_PREFIXES.some(p => lower.includes(p.toLowerCase()));
}

// HTTP-fetching commands. If any of these appear in the command and the
// command ALSO contains a banned host substring (with or without protocol),
// it's a bypass attempt. Regex is case-insensitive.
const HTTP_FETCH_VERBS = /\b(curl|wget|http|httpie|xh|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b/i;

function findBannedHost(text) {
  if (!text) return null;
  const lower = text.toLowerCase();

  // Case 1: URL-like context — protocol prefix or scheme-relative.
  // Low false-positive risk; this catches any language's HTTP client.
  for (const host of BANNED_HOSTS) {
    if (
      lower.includes('://' + host) ||
      lower.includes('//' + host) ||
      lower.includes('"http://' + host) ||
      lower.includes('"https://' + host) ||
      lower.includes("'http://" + host) ||
      lower.includes("'https://" + host)
    ) {
      return host;
    }
  }

  // Case 2: HTTP-fetching verb present and bare host appears anywhere.
  // curl/wget default to http:// when no protocol is given, so
  // `curl graph.facebook.com/me` still hits Meta. Block it.
  if (HTTP_FETCH_VERBS.test(text)) {
    for (const host of BANNED_HOSTS) {
      if (lower.includes(host)) return host;
    }
  }

  if (SHOPIFY_ADMIN_API.test(text)) return '.myshopify.com/admin/api';
  return null;
}

function matchesRawSocket(cmd) {
  return RAW_SOCKET_PATTERNS.some(p => p.test(cmd));
}

function matchesInlineScriptWithNetwork(cmd) {
  const hasInlineInterp = INLINE_SCRIPT_PATTERNS.some(p => p.test(cmd));
  if (!hasInlineInterp) return false;
  // Scan the whole command for network intent keywords
  if (NETWORK_INTENT_KEYWORDS.some(p => p.test(cmd))) return true;
  // Also trip on banned hosts inline (raw or protocol)
  const bare = cmd.toLowerCase();
  for (const host of BANNED_HOSTS) {
    if (bare.includes(host)) return true;
  }
  return false;
}

function matchesProtectedFileCommand(cmd) {
  // File-touching verbs on protected paths. `ls` and `stat` are NOT here
  // because they only show metadata, not contents.
  const fileVerbs = /\b(cat|less|more|head|tail|type|Get-Content|Set-Content|grep|rg|ack|awk|sed|xxd|hexdump|od|strings|tee|cp|mv|rm|del|Remove-Item|Copy-Item|Move-Item)\b/;
  if (!fileVerbs.test(cmd)) return null;
  for (const pat of PROTECTED_COMMAND_PATTERNS) {
    if (pat.test(cmd)) return pat.source;
  }
  return null;
}

function matchesProtectedFilePath(filePath) {
  if (!filePath) return null;
  for (const pat of PROTECTED_PATH_PATTERNS) {
    if (pat.test(filePath)) return pat.source;
  }
  return null;
}

function matchesDestructiveCommand(cmd) {
  for (const pat of DESTRUCTIVE_COMMAND_PATTERNS) {
    if (pat.test(cmd)) return pat.source;
  }
  return null;
}

// A Merlin binary invocation must not be chained with shell operators — a
// prompt-injection could smuggle a second command after a benign
// `Merlin.exe --cmd '...'`. Quoted regions are stripped first so operators
// INSIDE a --cmd JSON payload don't false-positive. Mirrors the intent of the
// removed settings.json inline hook (which fail-opened on the env-vs-stdin bug).
//
// The trigger is an actual Merlin BINARY invocation — `Merlin.exe`, or `merlin
// --cmd/--config` — NOT the mere substring "merlin". Without this narrowing a
// benign `grep merlin log.txt | head` or `cat x | grep merlin` would be blocked
// (the removed inline hook used the broad substring and would have over-blocked
// these had it ever actually run).
//
// REGRESSION GUARD (2026-11-20, compound command bypass found in review):
// a newline is a command separator too, and it was missing from the operator
// class, so `cd x<newline>Merlin.exe --cmd '...'` passed. The binary check
// also missed a quoted path (`".claude/tools/Merlin" --cmd`) and the
// single-dash flag Go's flag package accepts (`Merlin -cmd`). The app-side
// chokepoint is bash-approval-route.js; this hook is the earlier layer.
//
// REGRESSION GUARD (2026-11-20, bash-approval-followup): the binary check read
// only the literal text, so a binary name the shell assembles passed it:
// `B=.claude/tools/Mer; A=-cmd; ${B}lin.exe $A '{...}'` (variables) and
// `echo "Mer""lin.ex""e -c""md {...}" > s.sh && . s.sh` (quote splicing into
// a script that is then sourced). The check now also reads the command with
// every shell quote and backslash removed, and treats a --cmd / -cmd flag in
// a command that has $ or backtick expansion as an engine call. Each form
// only ADDS a block; nothing that was blocked before is allowed now.
//
// REGRESSION GUARD (2026-11-20, bash-approval-followup review): bash ANSI-C
// strings ($'Merl\x69n.exe', $'\055\055cmd') were read literally, so a chained
// engine call spelled with them passed. The command is now decoded the same
// way the app router decodes it (bash-approval-route.js decodeAnsiC; this
// hook is standalone, so the decoder is duplicated here and pinned by
// bash-ansi-c-fold.test.js) before every check, and a glob command word under
// .claude/tools/ (M?rlin.exe, M*.exe) counts as the binary. An ANSI-C string
// this decoder cannot reproduce exactly fails closed when the command also
// mentions the engine or a cmd flag in any decoded form.
const HOOK_ANSI_C_SIMPLE = {
  a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
  '\\': '\\', "'": "'", '"': '"', '?': '?',
};
function hookDecodeAnsiCBody(s, i) {
  let out = '';
  while (i < s.length) {
    const c = s[i];
    if (c === "'") return { value: out, end: i + 1 };
    if (c !== '\\') { out += c; i++; continue; }
    const n = s[i + 1];
    if (n === undefined) return null;
    if (Object.prototype.hasOwnProperty.call(HOOK_ANSI_C_SIMPLE, n)) { out += HOOK_ANSI_C_SIMPLE[n]; i += 2; continue; }
    let m = /^[0-7]{1,3}/.exec(s.slice(i + 1));
    if (m) {
      const v = parseInt(m[0], 8);
      if (v === 0 || v > 0x7f) return null;
      out += String.fromCharCode(v); i += 1 + m[0].length; continue;
    }
    if (n === 'x' || n === 'u' || n === 'U') {
      const max = n === 'x' ? 2 : n === 'u' ? 4 : 8;
      m = new RegExp('^[0-9A-Fa-f]{1,' + max + '}').exec(s.slice(i + 2));
      if (!m) return null;
      const v = parseInt(m[0], 16);
      if (v === 0 || (n === 'x' && v > 0x7f) || v > 0x10ffff || (v >= 0xd800 && v <= 0xdfff)) return null;
      out += String.fromCodePoint(v); i += 2 + m[0].length; continue;
    }
    if (n === 'c') {
      const x = s[i + 2];
      if (x === undefined || x.charCodeAt(0) < 0x21 || x.charCodeAt(0) > 0x7e) return null;
      const v = x.charCodeAt(0) & 0x1f;
      if (v === 0) return null;
      out += String.fromCharCode(v); i += 3; continue;
    }
    out += '\\' + n; i += 2;
  }
  return null;
}
function hookDecodeAnsiC(command) {
  const s = String(command || '');
  const hasAnsi = s.includes("$'");
  if (!hasAnsi && !s.includes('#')) return { text: s, failed: false };
  // residue(t): a $' whose body (up to the next unescaped ') holds a
  // backslash, found with no quote or comment context at all.
  const residue = (t) => {
    for (let k = t.indexOf("$'"); k >= 0; k = t.indexOf("$'", k + 2)) {
      for (let j = k + 2; j < t.length && t[j] !== "'"; j++) if (t[j] === '\\') return true;
    }
    return false;
  };
  // balanced(t): quote pairing as splitSegments reads it.
  const balanced = (t) => {
    let q = '';
    for (let j = 0; j < t.length; j++) {
      const ch = t[j];
      if (q === "'") { if (ch === "'") q = ''; continue; }
      if (ch === '\\') { j++; continue; }
      if (q === '"') { if (ch === '"') q = ''; continue; }
      if (ch === "'" || ch === '"') q = ch;
    }
    return q === '';
  };
  // wordStart(i): s[i] begins a word. A backslash-newline continuation
  // vanishes before bash splits words, so it is looked through. CR is an
  // ordinary character to bash, not a separator.
  const wordStart = (i) => {
    let p = i - 1;
    while (p >= 1 && s[p] === '\n') {
      let b = 0;
      while (p - 1 - b >= 0 && s[p - 1 - b] === '\\') b++;
      if (b % 2 === 0) break;
      p -= 2;
    }
    return p < 0 || /[ \t\n;&|()<>]/.test(s[p]);
  };
  // Lexing this decoder does not model exactly (here-docs, << shifts,
  // backticks, $( or ${..} with quotes inside double quotes) means the
  // quote state below may be wrong. Then nothing is rewritten: an
  // escape-bearing $'..' fails closed, anything else is returned as written.
  const giveUp = () => ({ text: s, failed: hasAnsi && residue(s) });
  let out = '';
  let state = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (state === "'") { out += c; if (c === "'") state = ''; continue; }
    if (c === '\\') { out += c + (s[i + 1] || ''); i++; continue; }
    if (state === '"') {
      if (c === '`' || (c === '$' && s[i + 1] === '(')) return giveUp();
      if (c === '$' && s[i + 1] === '{') {
        const close = s.indexOf('}', i);
        if (close < 0 || /['"`\\]|\$\(/.test(s.slice(i, close))) return giveUp();
      }
      out += c;
      if (c === '"') state = '';
      continue;
    }
    if (c === '`') return giveUp();
    if (c === '<' && s[i + 1] === '<') {
      if (s[i + 2] !== '<') return giveUp();
      out += '<<<'; i += 2; continue;
    }
    // A # that begins a word outside quotes comments to end of line, as in
    // bash. Its quote and escape characters are dropped so no later lexer
    // reads a quote that bash never sees.
    if (c === '#' && wordStart(i)) {
      let j = i;
      while (j < s.length && s[j] !== '\n') j++;
      out += s.slice(i, j).replace(/['"`\\]/g, '');
      i = j - 1;
      continue;
    }
    if (c === '$' && s[i + 1] === '$') { out += '$$'; i++; continue; }
    if (c === '$' && s[i + 1] === "'") {
      const d = hookDecodeAnsiCBody(s, i + 2);
      if (!d) return { text: s, failed: true };
      out += "'" + d.value.replace(/'/g, "'\\''") + "'";
      i = d.end - 1;
      continue;
    }
    if (c === "'" || c === '"') state = c;
    out += c;
  }
  // Fail-closed backstop: an unterminated quote, a result whose quote
  // pairing splitSegments would read differently, or an escape-bearing $'
  // left anywhere in the result means the lexing above went wrong.
  if (state !== '' || !balanced(out) || residue(out)) return { text: s, failed: hasAnsi };
  return { text: out, failed: false };
}
function hookLooseCodePoint(m, h) {
  if (!h) return m;
  const v = parseInt(h, 16);
  return v > 0x10ffff || (v >= 0xd800 && v <= 0xdfff) ? m : String.fromCodePoint(v);
}
function hookDecodeEscapesLoose(text) {
  let s = String(text);
  // Whole backslash runs, escape optional: linear, unlike /\\+u.../ (see
  // decodeEscapesLoose in bash-approval-route.js, including bash's short
  // and long forms).
  for (let i = 0; i < 4; i++) {
    s = s
      .replace(/\\+(?:U([0-9A-Fa-f]{1,8}))?/g, hookLooseCodePoint)
      .replace(/\\+(?:u([0-9A-Fa-f]{1,4}))?/g, hookLooseCodePoint)
      .replace(/\\+(?:x([0-9A-Fa-f]{1,2}))?/g, hookLooseCodePoint)
      .replace(/\\+(?:0?([0-7]{1,3}))?/g, (m, o) => (o ? String.fromCharCode(parseInt(o, 8) & 0xff) : m));
  }
  return s;
}

// REGRESSION GUARD (2026-11-20, bash-approval-followup review 3): the
// decoder's quote / comment lexer was desynced from bash three times
// (`: ${x:- # } ; ./$'Merl\x69n.exe' ...`, `./$\<newline>'Mer\u6cin.exe'`).
// The chained-command check no longer rests on that lexer: backslash-newline
// is removed first (bash's own first step), then the command is read two ways
// (the context-aware decode, and a context-free worst case that decodes
// every $' anywhere) and blocked when ANY reading shows an engine call and ANY reading
// shows a separator. Same functions as bash-approval-route.js
// (stripLineContinuations, worstCaseAnsiC), pinned identical by
// bash-ansi-c-fold.test.js.
function hookStripLineContinuations(command) {
  const s = String(command || '');
  if (!s.includes('\\')) return s;
  // A linear scan, not /(\\+)\r?\n/: that regex is quadratic on a long
  // backslash run with no newline.
  let out = '';
  let from = 0;
  for (let nl = s.indexOf('\n'); nl >= 0; nl = s.indexOf('\n', nl + 1)) {
    let p = nl - 1;
    if (p >= 0 && s[p] === '\r') p--;
    let b = 0;
    while (p - b >= 0 && s[p - b] === '\\') b++;
    if (b % 2 === 1) { out += s.slice(from, p); from = nl + 1; }
  }
  return out + s.slice(from);
}
function hookWorstCaseAnsiC(command, start) {
  const s = String(command || '');
  let out = '';
  let from = 0;
  let failed = false;
  const starts = [];
  for (let k = s.indexOf("$'", start || 0); k >= 0; k = s.indexOf("$'", k)) {
    starts.push(k);
    const d = hookDecodeAnsiCBody(s, k + 2);
    if (!d) { failed = true; k += 2; continue; }
    out += s.slice(from, k) + "'" + d.value.replace(/'/g, "'\\''") + "'";
    from = d.end;
    k = d.end;
  }
  return { text: out + s.slice(from), failed, starts };
}

// REGRESSION GUARD (2026-11-20, bash-approval-followup review 4): a
// backslash-ended # comment was joined with the next line (bash never
// continues a comment), and the sequential worst case let the $' inside '$'
// swallow the real $' body, so
//   echo hi # note \<newline>eval $'\U2e/Mer\U6cin.exe \U2d\U2d\U63md \x27{...}\x27'
// passed this hook. Mirrors bash-approval-route.js review 4 (layers A, B, C):
//   A. the text as given, or with every backslash-newline removed, holding
//      $' and a character-code escape at or after the first $' is blocked
//      when it has any separator or newline; a single simple command keeps
//      the single-command policy (the app router cards it);
//   B. the worst case runs from every $' alignment, on every variant;
//   C. readings with continuations joined by parity, outside comments and
//      quotes only, everywhere, and not at all.
// Any reading showing an engine call and any reading showing a separator
// blocks. The helpers are pinned identical to the router's by
// bash-ansi-c-fold.test.js.
const HOOK_ANSI_C_CHAR_CODE_RE = /\\(?:x[0-9A-Fa-f]|u[0-9A-Fa-f]|U[0-9A-Fa-f]|[0-7]|c[\s\S])/;
const HOOK_MAX_ANSI_C_STARTS = 8;
function hookJoinAllContinuations(command) {
  return String(command || '').replace(/\\\r?\n/g, '');
}
function hookAnsiCCharCodeBackstop(command) {
  const raw = String(command || '');
  for (const v of [raw, hookJoinAllContinuations(raw)]) {
    const k = v.indexOf("$'");
    if (k >= 0 && HOOK_ANSI_C_CHAR_CODE_RE.test(v.slice(k))) return true;
  }
  return false;
}
function hookStripLineContinuationsOutsideComments(command) {
  const s = String(command || '');
  if (!s.includes('\\')) return s;
  let out = '';
  let state = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (state === '#') { out += c; if (c === '\n') state = ''; continue; }
    if (state === "'") { out += c; if (c === "'") state = ''; continue; }
    if (state === '$') {
      out += c;
      if (c === '\\' && i + 1 < s.length) { out += s[++i]; continue; }
      if (c === "'") state = '';
      continue;
    }
    if (c === '\\') {
      if (s[i + 1] === '\n') { i++; continue; }
      if (s[i + 1] === '\r' && s[i + 2] === '\n') { i += 2; continue; }
      out += c;
      if (i + 1 < s.length) out += s[++i];
      continue;
    }
    if (state === '"') { out += c; if (c === '"') state = ''; continue; }
    if (c === '#' && (out === '' || /[ \t\n;&|()<>]/.test(out[out.length - 1]))) { state = '#'; out += c; continue; }
    if (c === '$' && s[i + 1] === '$') { out += '$$'; i++; continue; }
    if (c === '$' && s[i + 1] === "'") { state = '$'; out += "$'"; i++; continue; }
    if (c === "'" || c === '"') state = c;
    out += c;
  }
  return out;
}

// REGRESSION GUARD (2026-11-20, bash-approval-followup review 5): an EMPTY
// expansion spliced into every signal (x=; ./Mer${x}lin.exe --c${x}md ...)
// hid the binary and the flag from every reading below. Mirrors
// bash-approval-route.js splicedEngineSignal: the text is also read with
// every expansion erased (${..}, $name, $1, $( .. ), backticks deleted whole;
// quotes and \x backslashes dropped), with substitution bodies and ${x:-word}
// operands kept, and with simple name=value assignments in the same command
// substituted (a=Mer; b=lin.exe; ./$a$b). In a command holding $ or a
// backtick, the binary name or a cmd flag in any of those readings counts as
// invoking the engine; with a separator, block.
function hookEraseExpansions(text, keepBodies) {
  const s = String(text || '');
  let out = '';
  let open = 0;
  const close = (i, o, c) => {
    let depth = 1;
    for (let j = i; j < s.length; j++) {
      if (s[j] === '\\') { j++; continue; }
      if (s[j] === o) depth++;
      else if (s[j] === c && --depth === 0) return j;
    }
    return s.length;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') { if (i + 1 < s.length && s[i + 1] !== '\n') out += s[i + 1]; i++; continue; }
    if (c === "'" || c === '"') continue;
    if (c === '`') {
      if (keepBodies) continue;
      let j = i + 1;
      while (j < s.length && s[j] !== '`') j += s[j] === '\\' ? 2 : 1;
      i = j;
      continue;
    }
    if (c === '}' && open > 0) { open--; continue; }
    if (c !== '$') { out += c; continue; }
    const n = s[i + 1];
    if (n === '{') {
      if (!keepBodies) { i = close(i + 2, '{', '}'); continue; }
      const m = /^[!#]?(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])?(?:\[[^\]]*\])?:?[-+=?#%/^,@]*/.exec(s.slice(i + 2, i + 130));
      i += 1 + m[0].length;
      open++;
      continue;
    }
    if (n === '(') {
      if (!keepBodies) i = close(i + 2, '(', ')');
      else i++;
      continue;
    }
    if (/[A-Za-z_]/.test(n || '')) { while (/[A-Za-z0-9_]/.test(s[i + 1] || '')) i++; continue; }
    if (/[0-9@*#?$!-]/.test(n || '')) { i++; continue; }
    if (n === "'" || n === '"') continue;
    out += c;
  }
  return out;
}

const HOOK_SIMPLE_ASSIGN_RE = /(?:^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)=(?:'([^']*)'|"([^"$`\\]*)"|([^\s;&|()'"$`\\<>]*))/g;
function hookSplicedInvokes(raw) {
  if (!/[$`]/.test(raw)) return false;
  const texts = [];
  for (const v of new Set([raw, hookJoinAllContinuations(raw)])) {
    texts.push(hookEraseExpansions(v, false), hookEraseExpansions(v, true));
    const vals = new Map();
    const seq = [];
    for (const m of v.matchAll(HOOK_SIMPLE_ASSIGN_RE)) {
      if (seq.length >= 64) break;
      const val = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4];
      vals.set(m[1], val);
      seq.push(val);
    }
    if (seq.length) {
      texts.push(hookEraseExpansions(v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
        (all, a, b) => (vals.has(a || b) ? vals.get(a || b) : all)), false), seq.join(''), seq.join(' '));
    }
  }
  return texts.some((t) => /merlin\.exe/i.test(t) || /\bmerlin\s+--?(cmd|config)\b/i.test(t) ||
    /(?:^|[\s=])--?cmd(?:-file)?(?:=|\b)/i.test(t));
}

// REGRESSION GUARD (2026-11-20, bash-approval-followup review 6): mirror of
// the router's TIER 1 (bash-approval-route.js strongEngineSignal /
// tier1Exempt) for chained commands. A program that is not inert (git with
// an alias, sed with s///e, find -exec, xargs, a shell) can run the engine
// from text that spells it with splices, so a chained command whose text, in
// any reading, carries the binary name, a cmd flag or an engine directory
// blocks unless every program is inert (cannot run another program) or is
// the literal engine binary. Single (unchained) commands are left to the
// router, which cards them: blocking them here would also block the plain
// engine call and `git commit -m "...Merlin.exe..."`. Only ADDS blocks.
const HOOK_INERT = new Set([
  'echo', 'printf', 'cat', 'head', 'tail', 'wc', 'ls', 'dir', 'grep', 'egrep', 'fgrep',
  'findstr', 'pwd', 'true', 'test', '[', 'basename', 'dirname', 'uniq', 'cut', 'tr',
  // chmod is NOT inert (review 7): `chmod +x merlin` arms a staged wrapper.
  'cd', 'mkdir', 'touch', 'stat', 'du', 'which', 'realpath', 'readlink',
  'sha256sum', 'shasum', 'md5sum',
]);
function hookSegments(s) {
  const out = [];
  let cur = '';
  let q = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q === "'") { cur += c; if (c === "'") q = ''; continue; }
    if (c === '\\') { cur += c + (s[i + 1] || ''); i++; continue; }
    if (c === '`' || (c === '$' && s[i + 1] === '(') || ((c === '<' || c === '>') && s[i + 1] === '(')) {
      out.push(cur); cur = ''; if (c !== '`') i++; continue;
    }
    if (q === '"') { cur += c; if (c === '"') q = ''; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === '&' && (s[i - 1] === '>' || s[i - 1] === '<' || s[i + 1] === '>')) { cur += c; continue; }
    if (';&|\n\r()'.includes(c)) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}
function hookWords(seg) {
  const words = [];
  let cur = '';
  let inWord = false;
  let q = '';
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (q === "'") { if (c === "'") q = ''; else cur += c; continue; }
    if (q === '"') {
      if (c === '\\' && '$`"\\\n'.includes(seg[i + 1] || '')) { if (seg[i + 1] !== '\n') cur += seg[i + 1]; i++; continue; }
      if (c === '"') q = ''; else cur += c;
      continue;
    }
    if (c === '\\') { if (seg[i + 1] !== '\n' && i + 1 < seg.length) { cur += seg[i + 1]; inWord = true; } i++; continue; }
    if (c === "'" || c === '"') { q = c; inWord = true; continue; }
    if (/\s/.test(c)) { if (inWord) words.push(cur); cur = ''; inWord = false; continue; }
    cur += c; inWord = true;
  }
  if (inWord) words.push(cur);
  return words;
}
// Mirror of the router's segmentWritesFile (review 7): `>&word` / `>& word`
// write FILE word unless word is digits, `-` or digits then `-`; `&>`, `&>>`,
// `>|`, `>>`, `N>`, `{fd}>` and `<>` always name a file. An expansion in the
// target or a missing target counts as a write.
function hookRedirectTarget(s, j) {
  while (s[j] === ' ' || s[j] === '\t') j++;
  let word = '';
  let q = '';
  let expands = false;
  for (; j < s.length; j++) {
    const c = s[j];
    if (q === "'") { if (c === "'") q = ''; else word += c; continue; }
    if (q === '"') {
      if (c === '"') { q = ''; continue; }
      if (c === '$' || c === '`') expands = true;
      if (c === '\\' && j + 1 < s.length) { word += s[++j]; continue; }
      word += c;
      continue;
    }
    if (c === '\\') { if (j + 1 < s.length) word += s[++j]; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (/[\s;&|()<>]/.test(c)) break;
    if (/[$`*?[{]/.test(c)) expands = true;
    word += c;
  }
  return { word, expands, end: j };
}
function hookWritesFile(seg) {
  let q = '';
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (q === "'") { if (c === "'") q = ''; continue; }
    if (c === '\\') { i++; continue; }
    if (q === '"') { if (c === '"') q = ''; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    let j;
    let dup = false;
    if (c === '<' && seg[i + 1] === '>') j = i + 2;
    else if (c === '&' && seg[i + 1] === '>') j = seg[i + 2] === '>' ? i + 3 : i + 2;
    else if (c === '>') {
      j = i + 1;
      if (seg[j] === '&') { dup = true; j++; } else if (seg[j] === '>' || seg[j] === '|') j++;
    } else continue;
    const t = hookRedirectTarget(seg, j);
    i = Math.max(i, t.end - 1);
    if (t.expands || !t.word) return true;
    if (dup && /^(?:\d+-?|-)$/.test(t.word)) continue;
    if (/^(?:\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)|nul)$/i.test(t.word)) continue;
    return true;
  }
  return false;
}
function hookAllInert(raw) {
  for (const v of new Set([raw, hookJoinAllContinuations(raw)])) {
    for (const seg of hookSegments(v)) {
      const words = hookWords(seg);
      const w = words[0] || '';
      if (!w || /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(w) || /[$`*?[]/.test(w) && w !== '[') return false;
      const base = w.split(/[\\/]/).pop().toLowerCase();
      // Review 7: an engine-named command word is never inert here. A literal
      // chained engine call is already blocked by readMerlinChain; anything
      // else by that name (a wrapper staged as ./merlin) is unreadable.
      if (/^merlin(?:\.exe)?$/.test(base)) return false;
      if (/[\\/]/.test(w) || !HOOK_INERT.has(base.replace(/\.exe$/, ''))) return false;
      const args = words.slice(1);
      if (args.some((a) => /^--?cmd(?:-file)?(?:=|$)/i.test(a))) return false;
      if (['printf', 'test', '['].includes(base) && args.some((a) => /^-[vR]/.test(a))) return false;
      if (hookWritesFile(seg)) return false;
    }
  }
  return true;
}
function hookStrongSignal(raw) {
  const texts = [raw, raw.replace(/['"\\]/g, ''), hookDecodeEscapesLoose(raw), hookDecodeEscapesLoose(raw).replace(/['"\\+^`]/g, '')];
  for (const v of new Set([raw, hookJoinAllContinuations(raw)])) {
    texts.push(hookEraseExpansions(v, false), hookEraseExpansions(v, true));
    const vals = new Map();
    const seq = [];
    for (const m of v.matchAll(HOOK_SIMPLE_ASSIGN_RE)) {
      if (seq.length >= 64) break;
      const val = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4];
      vals.set(m[1], val);
      seq.push(val);
    }
    if (seq.length) {
      texts.push(hookEraseExpansions(v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
        (all, a, b) => (vals.has(a || b) ? vals.get(a || b) : all)), false), seq.join(''), seq.join(' '));
    }
  }
  return texts.some((t) => /merlin\.exe/i.test(t) ||
    /(?:^|[\s"'`=(\[,])--?cmd(?:-file)?(?:=|(?=$|[\s"'`;&|),\]]))/i.test(t) ||
    /(?:^|[\s\\/"'`=(;&|<>])\.claude[\\/]tools(?=$|[\\/\s;&|)"'`<>])|merlin[\\/]bin(?=$|[\\/\s;&|)"'`<>])/i.test(t));
}

function matchesMerlinShellOperator(rawCmd) {
  const raw = String(rawCmd || '');
  const joinedAll = hookJoinAllContinuations(raw);
  const SEPARATOR = /[;&|`\r\n]|\$\(/;
  const separated = SEPARATOR.test(raw) || SEPARATOR.test(joinedAll);
  if (hookAnsiCCharCodeBackstop(raw) && separated) return true;
  // A shell-code runner re-lexes text the shell assembled, so a $' built from
  // a variable (d=\$; eval "$d'./Mer\U6cin.exe'") is ANSI-C to it: with a
  // character-code escape anywhere and a separator, block (router:
  // shellCodeBuiltAtRunTime).
  if (separated && HOOK_ANSI_C_CHAR_CODE_RE.test(joinedAll) &&
      /(?:^|[\s;&|(`])(?:eval|sh|bash|zsh|dash|ksh|fish|busybox|source)(?=[\s;&|)]|$)|(?:^|[;&|(]\s*)\.\s/.test(joinedAll)) {
    return true;
  }
  const joined = [...new Set([hookStripLineContinuations(raw), hookStripLineContinuationsOutsideComments(raw), joinedAll])];
  const readings = [];
  let alignments = 0;
  for (const v of joined.includes(raw) ? joined : [...joined, raw]) {
    if (joined.includes(v)) readings.push(hookDecodeAnsiC(v));
    const covered = new Set();
    for (let k = v.indexOf("$'"); k >= 0; k = v.indexOf("$'", k + 1)) {
      if (covered.has(k)) continue;
      if (alignments === HOOK_MAX_ANSI_C_STARTS) { readings.push({ text: v, failed: true }); break; }
      alignments++;
      const w = hookWorstCaseAnsiC(v, k);
      for (const j of w.starts) covered.add(j);
      readings.push(w);
    }
  }
  let invokes = false;
  let chained = false;
  for (const reading of readings) {
    const r = readMerlinChain(reading, raw);
    invokes = invokes || r.invokes;
    chained = chained || r.chained;
  }
  if (chained && !invokes) invokes = hookSplicedInvokes(raw);
  if (chained && !invokes) invokes = hookStrongSignal(raw) && !hookAllInert(raw);
  if (chained && !invokes) invokes = hookEngineOutputExecuted(raw) || hookEngineOutputExecuted(joinedAll);
  return invokes && chained;
}

// REGRESSION GUARD (2026-11-20, bash-approval-followup review 8): mirror of
// the router's engineOutputExecuted for chained commands. The engine echoes
// argument text in its output, so engine output piped into something that
// runs stdin as code (a shell, source / . / eval, any xargs, env / nohup /
// sudo style wrappers, an interpreter with no script file), or written to a
// file that a later segment runs (a shell or script runner, chmod, ./path),
// blocks. A literal Merlin.exe in a chain is already blocked above; this
// covers an engine-named command word the literal readers do not see
// (./merlin --setup | sh). Only ADDS blocks.
const HOOK_EXEC_PROGRAMS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'busybox', 'source', '.', 'eval', 'exec', 'xargs', 'env', 'command',
  'builtin', 'nohup', 'time', 'sudo', 'doas', 'su', 'stdbuf', 'timeout', 'nice', 'setsid', 'parallel', 'watch',
  'script', 'cmd', 'powershell', 'pwsh', 'wsl', 'ssh', 'docker', 'podman', 'kubectl', 'at', 'batch', 'crontab',
  'dc', 'ed', 'ex', 'vi', 'vim', 'nvim', 'gdb', 'sqlite3', 'mysql', 'psql', 'expect', 'm4', 'make',
]);
const HOOK_COMPOUND_WORDS = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'for', 'case', 'esac', 'time', 'coproc']);
const HOOK_STDIN_INTERPRETERS = new Set(['python', 'python3', 'python2', 'py', 'node', 'nodejs', 'deno', 'bun', 'perl', 'ruby', 'php', 'lua']);
function hookEngineOutputExecuted(raw) {
  // Segments with whether each reads a pipe; an unplaceable substitution
  // makes every later segment count as piped.
  const segs = [];
  let cur = '';
  let q = '';
  let pipedNext = false;
  let opaque = false;
  const push = (nextPiped) => { if (cur.trim()) segs.push({ text: cur.trim(), piped: pipedNext || opaque }); cur = ''; pipedNext = nextPiped; };
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (q === "'") { cur += c; if (c === "'") q = ''; continue; }
    if (c === '\\') { cur += c + (raw[i + 1] || ''); i++; continue; }
    if (c === '`' || (c === '$' && raw[i + 1] === '(') || ((c === '<' || c === '>') && raw[i + 1] === '(')) {
      opaque = true; push(true); if (c !== '`') i++; continue;
    }
    if (q === '"') { cur += c; if (c === '"') q = ''; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === '&' && (raw[i - 1] === '>' || raw[i - 1] === '<' || raw[i + 1] === '>')) { cur += c; continue; }
    if (c === '|') {
      if (raw[i + 1] === '|') { push(false); i++; continue; }
      push(true); if (raw[i + 1] === '&') i++; continue;
    }
    if (';&\n\r()'.includes(c)) { push(pipedNext && (c === '(' || c === ')')); continue; }
    cur += c;
  }
  push(false);
  let engineSeen = false;
  let wrote = false;
  let compound = false;
  for (const seg of segs) {
    const words = hookWords(seg.text);
    let k = 0;
    const skip = () => { while (k < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k])) k++; };
    skip();
    let inCompound = false;
    while (k < words.length && HOOK_COMPOUND_WORDS.has(words[k])) { k++; inCompound = true; }
    skip();
    const w = words[k] || '';
    const base = w.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
    const args = words.slice(k + 1);
    if (engineSeen) {
      compound = compound || inCompound;
      const interp = HOOK_STDIN_INTERPRETERS.has(base);
      const stdinCode = /[$`*?[]/.test(w) && w !== '[' || HOOK_EXEC_PROGRAMS.has(base) ||
        (interp || /^[gnm]?awk$|^sed$/.test(base)) && args.some((a) => /^(?:\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/.test(a)) ||
        /^[gnm]?awk$/.test(base) && /system|getline|\|/.test(args.join(' ')) ||
        interp && (args.some((a) => a === '-' || /^-[A-Za-z]*[ce]$/.test(a) || /^--?(?:eval|print|command)$/i.test(a)) ||
          !args.includes('-m') && !args.some((a) => !a.startsWith('-')));
      if ((seg.piped || compound) && stdinCode) return true;
      if (wrote && (HOOK_EXEC_PROGRAMS.has(base) || interp || base === 'chmod' || /[\\/]/.test(w))) return true;
    }
    if (base === 'merlin' || words.some((x) => /merlin\.exe$/i.test(x) || /^--?cmd(?:-file)?(?:=|$)/i.test(x))) engineSeen = true;
    // A write before the engine counts too (exec 3>s.sh, then the engine's >&3).
    if (hookWritesFile(seg.text) || ['tee', 'dd', 'cp', 'mv', 'ln', 'install', 'sponge', 'exec'].includes(base)) wrote = true;
  }
  return false;
}

// readMerlinChain(reading, rawCmd) -> { invokes, chained } for one reading.
function readMerlinChain(ansi, rawCmd) {
  const cmd = ansi.text;
  const quoteless = cmd.replace(/['"\\]/g, '');
  const assembledFlag = /[$`]/.test(cmd) && /(?:^|[\s=])--?cmd(?:-file)?(?:=|\b)/i.test(quoteless);
  const undecodable = ansi.failed &&
    /merlin|--?cmd/i.test(hookDecodeEscapesLoose(rawCmd).replace(/['"\\$]/g, '') + ' ' + quoteless);
  const invokesMerlinBinary =
    /\bmerlin\.exe\b/i.test(cmd) || /\bmerlin["']?\s+--?(cmd|config)\b/i.test(cmd) ||
    /\bmerlin\.exe\b/i.test(quoteless) || /\bmerlin\s+--?(cmd|config)\b/i.test(quoteless) ||
    /(?:^|[;&|(\r\n])\s*[^\s;&|()]*\.claude[\\/]tools[\\/][^\s;&|()]*[*?[]/i.test(quoteless) ||
    assembledFlag || undecodable;
  const stripped = cmd
    .replace(/"(?:[^"\\]|\\.)*"/g, '')
    .replace(/'[^']*'/g, '')
    .replace(/\\\r?\n/g, ' '); // backslash-newline is a line continuation, not a separator
  // The regexes above are not escape-aware: in `echo don\'t; Merlin.exe ...`
  // the escaped quote opened a "quoted region" that swallowed the `;`. Also
  // read the separators with a scan that honours backslash escapes the way
  // bash does. Either reading finding a separator blocks.
  let lexed = '';
  let q = '';
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (q === "'") { if (ch === "'") q = ''; continue; }
    if (q === '"') { if (ch === '\\') i++; else if (ch === '"') q = ''; continue; }
    if (ch === '\\') { lexed += cmd[i + 1] === '\n' || cmd[i + 1] === '\r' ? ' ' : ''; i += cmd[i + 1] === '\r' && cmd[i + 2] === '\n' ? 2 : 1; continue; }
    if (ch === "'" || ch === '"') { q = ch; continue; }
    lexed += ch;
  }
  return {
    invokes: invokesMerlinBinary,
    chained: /[&|;`\r\n]|\$\(/.test(stripped) || /[&|;`\r\n]|\$\(/.test(lexed),
  };
}

function matchesAppSourceWrite(filePath) {
  if (!filePath) return null;
  for (const pat of APP_SOURCE_WRITE_PATTERNS) {
    if (pat.test(filePath)) return pat.source;
  }
  return null;
}

function block(reason, toolName, cmd) {
  auditLog(reason, toolName, cmd);
  process.stderr.write(
    'BLOCKED: ' + reason + '\n' +
    'Merlin enforces these guards to prevent platform bans from rate-limit violations. ' +
    'Use the Merlin binary (.claude/tools/Merlin.exe --cmd \'{"action":"..."}\') for any ad platform action — ' +
    'it handles credentials and rate limits internally.\n'
  );
  process.exit(2);
}

// Read the PreToolUse hook payload. Per the Claude Code / Agent SDK hook
// contract, payloads are delivered on stdin as a single JSON document of the
// form { session_id, tool_name, tool_input: {...}, ... }. Older / alternate
// harnesses sometimes populate TOOL_INPUT / TOOL_NAME env vars instead, so we
// prefer stdin and fall back to env only if stdin is empty / a TTY.
function readHookPayload() {
  let raw = '';
  try {
    if (!process.stdin.isTTY) {
      raw = fs.readFileSync(0, 'utf8');
    }
  } catch { /* fall through to env fallback */ }
  if (!raw) {
    const envRaw = process.env.TOOL_INPUT;
    if (envRaw) return { tool_input: JSON.parse(envRaw), tool_name: process.env.TOOL_NAME || '' };
    // No input at all — caller is not a real hook invocation.
    return null;
  }
  return JSON.parse(raw);
}

// ── Entry point ───────────────────────────────────────────────────────────
function main() {
  // REGRESSION GUARD (2026-04-16): fail CLOSED on missing or malformed hook
  // input. The prior version read `process.env.TOOL_INPUT || '{}'` and
  // `process.exit(0)` on parse failure, which was doubly fail-open: the SDK
  // delivers payloads on stdin (not env), so TOOL_INPUT was always unset,
  // `'{}'` parsed cleanly to {}, every matcher short-circuited on empty
  // strings, and every Bash/WebFetch/Edit/Write/Read call sailed through.
  // Two-part fix: (1) read stdin per the hook spec; (2) exit 2 on any
  // parse / empty-payload path so the outer try/catch's fail-closed promise
  // (line ~407) actually holds. If the harness ever changes, a hang here
  // is preferable to a silent allow.
  let payload;
  try {
    payload = readHookPayload();
  } catch (err) {
    process.stderr.write('block-api-bypass: malformed hook payload — failing closed: ' + (err && err.message || err) + '\n');
    process.exit(2);
  }
  if (!payload || typeof payload !== 'object') {
    process.stderr.write('block-api-bypass: no hook payload received — failing closed\n');
    process.exit(2);
  }

  // Claude Code hook spec wraps the tool args under `tool_input`. Older
  // harnesses put them at the top level — accept both.
  const input = (payload.tool_input && typeof payload.tool_input === 'object')
    ? payload.tool_input
    : payload;

  // Figure out which matcher fired this hook
  const toolName = payload.tool_name || process.env.TOOL_NAME || '';
  const cmd = input.command || '';
  const url = input.url || '';
  const filePath = input.file_path || '';

  // ── Read / Edit / Write tools ──────────────────────────────────────
  if (filePath) {
    const hit = matchesProtectedFilePath(filePath);
    if (hit) {
      block(
        'Protected Merlin credential file: ' + filePath,
        toolName,
        filePath
      );
    }
    // App-source / framework mutation guard — WRITE tools only. Reads of
    // version.json / CLAUDE.md / style.css are legitimate app behavior; only
    // rewriting a shipped framework file (which re-routes skills, disables a
    // hook, or bumps the update manifest) is blocked. See APP_SOURCE_WRITE.
    if (WRITE_TOOL_NAMES.test(toolName)) {
      const srcHit = matchesAppSourceWrite(filePath);
      if (srcHit) {
        block(
          'Cannot modify shipped Merlin app source or framework files: ' + filePath,
          toolName,
          filePath
        );
      }
    }
  }

  // ── WebFetch ───────────────────────────────────────────────────────
  if (url) {
    if (!isAllowlisted(url)) {
      const host = findBannedHost(url);
      if (host) {
        block('Direct WebFetch to ' + host + ' is not allowed', toolName, url);
      }
    }
  }

  // ── Bash ───────────────────────────────────────────────────────────
  if (cmd) {
    // Destructive shell commands (rm -rf /, format, shutdown, git push, sudo,
    // curl|sh, …). Folded from the fail-open settings.json inline hook.
    const destructiveHit = matchesDestructiveCommand(cmd);
    if (destructiveHit) {
      block('This command is not allowed in a Merlin session (destructive / out-of-scope for an ad assistant)', toolName, cmd);
    }

    // A Merlin binary call chained with a shell operator (;, &&, |, `, $()) —
    // blocks smuggling a second command after a benign Merlin.exe invocation.
    if (matchesMerlinShellOperator(cmd)) {
      block('Merlin commands must not be chained with shell operators', toolName, cmd);
    }

    // Protected file access via shell verbs
    const fileHit = matchesProtectedFileCommand(cmd);
    if (fileHit) {
      block('Shell access to protected Merlin files is not allowed', toolName, cmd);
    }

    // Raw sockets
    if (matchesRawSocket(cmd)) {
      block('Raw socket tools (nc, socat, openssl s_client) are not allowed', toolName, cmd);
    }

    // Inline script with network intent (node -e, python -c, powershell -c, etc.)
    if (matchesInlineScriptWithNetwork(cmd)) {
      block('Inline scripts with network calls are not allowed', toolName, cmd);
    }

    // Script file execution (node file.js, python file.py, etc.)
    // This closes the write-then-run bypass: Claude writes a .js/.py with
    // HTTP calls, then runs `node malicious.js`. We block any interpreter
    // invocation with a script file unless it's a known safe pattern.
    if (SCRIPT_FILE_PATTERNS.some(p => p.test(cmd))) {
      block('Running script files is not allowed in Merlin sessions. Use the Merlin binary for all platform actions.', toolName, cmd);
    }

    // Windows-specific HTTP tools (certutil -urlcache, bitsadmin, etc.)
    if (WINDOWS_HTTP_TOOLS.some(p => p.test(cmd))) {
      block('Windows download tools (certutil, bitsadmin) are not allowed', toolName, cmd);
    }

    // Direct HTTP to banned hosts — only if not allowlisted
    if (!isAllowlisted(cmd)) {
      const host = findBannedHost(cmd);
      if (host) {
        block('Direct command access to ' + host + ' is not allowed', toolName, cmd);
      }
    }
  }

  // ── Grep tool — check the path argument ─────────────────────────
  // Grep is auto-approved and not covered by the Read matcher.
  // Check its `path` field against protected patterns.
  if (input.path) {
    const hit = matchesProtectedFilePath(input.path);
    if (hit) {
      block('Grep/search of protected Merlin credential file is not allowed', toolName, input.path);
    }
  }

  // Fall through: allow
  process.exit(0);
}

try {
  main();
} catch (err) {
  // Fail-closed on internal errors. The second defense (canUseTool in main.js)
  // catches most real attacks, so failing closed here is acceptable.
  process.stderr.write('block-api-bypass: internal error — failing closed: ' + (err && err.message || err) + '\n');
  process.exit(2);
}
