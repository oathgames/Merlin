// Merlin host-side approval routing for Merlin MCP tools.
//
// `handleToolApproval` in main.js routes every `mcp__merlin__*` call through
// READ_ONLY / SPEND / setup gates that are keyed by `input.action`. Legacy
// multiplexer tools (meta_ads, tiktok_ads, …) carry an `action` enum, so the
// gate works as designed. Intent-style tools (mcp-meta-intent.js — one tool
// per operation, no `action` multiplexer) do NOT carry that field; without
// the routing below, every intent tool fell through to the unconditional
// auto-approve at the bottom of the `mcp__merlin__` branch — letting
// `meta_launch_test_ad`, `meta_promote_to_retargeting`, and the other
// spend-firing intents fire real ad spend without the user-facing approval
// card.
//
// REGRESSION GUARD (2026-05-02, codex-spend-approval-bypass): every tool
// registered via `defineTool({ costImpact: 'spend', ... })` MUST appear in
// the SPEND-routed slot below (action === 'push' or 'duplicate'). The
// companion test (`mcp-approval-policy.test.js`) cross-references this map
// against the actual Meta intent tool registry — a future intent tool with
// `costImpact: 'spend'` that forgets to update this map fails CI before it
// can ship. The host-side approval card is the user-visible gate; the SDK
// preview-token round-trip only fires for high-blast operations where the
// agent supplies the right context (e.g. `previousBudget` on
// `meta_adjust_budget`). Both layers are required: this module is the
// always-on user gate, the preview gate is the agent-side sanity check.

'use strict';

// ── Action vocabulary (single source of truth) ──────────────────────
// Mirrors the action sets used by the legacy multiplexer tools. Keep in
// sync with the binary's action router (autocmo-core/main.go) — adding a
// new read-only action upstream means adding it here too, otherwise the
// host gate will card it unnecessarily.
const READ_ONLY_ACTIONS = Object.freeze(new Set([
  // google_ads read aliases. The handler strips dailyBudget / approved
  // before routing them to google-ads-budget / google-ads-brand-exclusion,
  // so they can only ever run the engine's read / preview mode.
  'budget-status', 'brand-exclusion-preview',
  // google_ads 'audiences' (engine google-ads-audiences) lists user lists and
  // campaign audience exclusions. The engine action has no write path, and
  // the handler strips approved / force anyway. Mailchimp's 'audiences' is
  // also a read, so the global name is safe.
  'audiences',
  // google_ads 'keywords-list' (engine google-ads-keywords-list) is GAQL reads
  // only; the handler strips approved / force so it can never carry a write.
  'keywords-list',
  // Google Tag Manager reads. 'discover' and 'audit' are already here
  // from other connectors; 'list-versions' only shows which container
  // version is live and the change history, which mutates nothing.
  'list-versions',
  'insights', 'products', 'orders', 'analytics', 'cohorts', 'dashboard',
  'calendar', 'wisdom', 'report', 'audit', 'revenue', 'keywords',
  'rankings', 'track', 'gaps', 'status', 'performance', 'lists',
  // 'adlib' was removed 2026-07-26 alongside the dead meta-adlib route (see
  // mcp-meta-intent.js meta_research_competitor_ads). Ad Library research
  // routes through 'competitor-scan', which is right below.
  'campaigns', 'list', 'list-avatars', 'discover',
  'competitor-scan', 'landing-audit', 'dry-run', 'version',
  'blog-list', 'update-rank',
  // Reddit / LinkedIn list ad accounts (no spend, no destructive op).
  'accounts',
  // Reddit ad-group / ad list (parallel to 'campaigns' — read-only listing).
  'adgroups', 'ads',
  // Mailchimp + Klaviyo read-only template / automation enumeration.
  // Adding these here means the destructive=true tool wrapper auto-
  // approves GET endpoints (templates-list / template-get / etc.)
  // while still routing the CRUD verbs (-create / -update / -delete /
  // -bulk-upload) through the approval card. campaign-content is the
  // Mailchimp rendered-HTML export (two GETs, no writes) — NOT to be
  // confused with campaign-set-content, which stays carded.
  'campaign-content',
  'templates-list', 'template-get',
  'automations-list', 'automation-emails',
  'flows-list', 'flow-get',
  // Klaviyo segment enumeration (GET, no writes). NOTE: segment-create is a
  // WRITE and is carded via CARDED_DESTRUCTIVE_ACTIONS below; there is no
  // "destructive-tool default" (main.js's catch-all AUTO-APPROVES anything
  // not in one of these three sets; the 2026-07-10 P0-02 fix corrects this).
  'segments-list',
  // Shopify + Klaviyo full-history bulk exports (2026-09-11 batch) — pure
  // reads (GraphQL bulk op / cursor pagination), no writes. Listed so the
  // read-only intent is explicit rather than relying on the catch-all.
  'export',
  // Google Ads per-ad Demand Gen video performance (GAQL reads only).
  'video-insights',
  // TikTok GMV Max reads (tiktok_audit, 2026-10-05). GET-only in the engine
  // (tiktok_gmv_max.go, AST call-graph test). Listed explicitly so they
  // auto-approve as reads by name rather than via the catch-all.
  'gmv-max-stores', 'gmv-max-campaigns', 'gmv-max-campaign-info',
  'gmv-max-videos', 'gmv-max-report', 'gmv-max-shop-check',
  'gmv-max-authorizations', 'gmv-max-ads',
]));

// SPEND_ACTIONS gate the approval card. `push` is the only action eligible
// for in-cap auto-approve (caller passes an explicit, knowable dailyBudget).
// `duplicate` always cards because the platform inherits the source's
// server-side budget — we cannot verify the eventual spend from canUseTool.
// `kill` always cards because pausing a campaign affects every ad under it
// (the failure mode the meta_pause_asset preview gate guards against —
// E002 lift the same rule into the universal SPEND_ACTIONS set).
// `setup` / `setup-retargeting` always card because they touch ad-account
// state without necessarily moving budget.
// REGRESSION GUARD (2026-05-10, E002): adding 'kill' here means every
// destructive verb on a legacy multiplexer routes through the card path —
// no orphan that auto-approves a stop-spend operation under the catch-all.
const SPEND_ACTIONS = Object.freeze(new Set([
  'push', 'duplicate', 'kill', 'setup', 'setup-retargeting',
  // Reddit explicit creators (the multiplexer routes 'create-campaign' and
  // 'create-ad' to reddit-create-campaign / reddit-create-ad in the binary —
  // both fire real spend without the universal `push` semantics).
  'create-campaign', 'create-ad',
  // REGRESSION GUARD (2026-07-10, audit P0-02, legacy multiplexer fail-open):
  // the intent-tool refactor (Rule 19) carded the NEW named Meta tools but
  // left the LEGACY meta_ads multiplexer's raw spend verbs uncarded, so an
  // agent could reactivate paused ads, change ad-set budgets, launch
  // retargeting, and bulk-push creatives with ZERO confirmation and NO
  // server-side requireApproval backstop (meta.go has none, unlike
  // openai_ads / analytics_writes). Each routes to a live-spend handler in
  // main.go (meta-activate / meta-budget / meta-retarget / meta-bulk-push /
  // meta-lockdown). 'budget' also covers linkedin_ads' budget action.
  'activate', 'retarget', 'budget', 'bulk-push', 'lockdown',
  // Google Ads Demand Gen (YouTube) video push: creates a campaign with a
  // budget. Always cards (not in-cap eligible like 'push'), because it can
  // also add ads under an existing, possibly live, ad group.
  'demandgen-push',
  // Google Ads AI Max for Search (2026-10-07): creates a new Search campaign
  // with its own daily budget. Created PAUSED, but it commits a budget and
  // the copy that will serve, so it always cards. Not 'push', so it is never
  // eligible for the in-cap auto-approve.
  'search-create',
  // Google Ads keyword management (2026-12-08, google-keywords). Each can
  // start spend at once with no budget number to check against a cap:
  //   'keywords-add'   new keywords in a live ad group match new searches.
  //   'adgroup-create' an ENABLED ad group with copied ads in an ENABLED
  //                    campaign is live the moment it exists.
  //   'keyword-status' with status ENABLED restarts paused keywords.
  //                    resolveMerlinAction routes ONLY an exact status
  //                    'PAUSED' to the non-spend 'keyword-pause' (still
  //                    carded); every other value lands here.
  // Never 'push', so never in-cap auto-approved: the card shows every time.
  // The engine also refuses each write without approved:true.
  'keywords-add', 'adgroup-create', 'keyword-status',
  // TikTok GMV Max ROI target (2026-10-05). Lowering a ROI target unlocks
  // spend, so it is SPEND-class. Not 'push', so it is never eligible for the
  // in-cap auto-approve: the card shows every time.
  'roi-target',
  // Unity Ads (2026-12-17, unity-ads). resolveMerlinAction maps the unity_ads
  // tool's four money writes to these platform-specific tokens so the card
  // prints Unity's exact dollar amounts (unityAdsCard below). None is 'push',
  // so none is eligible for the in-cap auto-approve: the card shows every time.
  'unity-create-campaign', 'unity-budget', 'unity-bids', 'unity-activate',
]));

// CARDED_DESTRUCTIVE_ACTIONS gate the generic confirmation card for
// destructive non-spend writes — actions that don't fire ad dollars
// but DO send mail to real subscribers, pause/start workflows, or
// otherwise touch live customer-facing state. Before this tier
// existed, every action that wasn't in READ_ONLY_ACTIONS or
// SPEND_ACTIONS fell through to the unconditional auto-approve at the
// end of the mcp__merlin__ block in main.js. Campaign-send fired real
// emails to thousands of subscribers without a confirmation card.
//
// REGRESSION GUARD (2026-05-11, mailchimp-klaviyo-parity Gitar
// review): the Gitar reviewer flagged the auto-approve fallthrough
// as a WARN on the Mailchimp expansion PR — Mailchimp's CAN-SPAM
// gate is defense-in-depth (refuses non-compliant sends server-side)
// but does NOT replace user confirmation of "yes, send this email
// blast to 25,000 people." Adding 'campaign-send' and
// 'campaign-schedule' here means main.js shows a generic card with
// the action name + tool name so the user gets a "do you want to
// proceed?" beat. The card does NOT include budget context (no
// dollars involved) — handleToolApproval branches on
// CARDED_DESTRUCTIVE_ACTIONS BEFORE the SPEND_ACTIONS branch's
// budget machinery.
//
// Order of evaluation in main.js:
//   1. READ_ONLY → auto-approve
//   2. SPEND     → card with budget context + in-cap auto-approve
//   3. CARDED_DESTRUCTIVE → card WITHOUT budget context, no
//                            auto-approve eligibility
//   4. catch-all → auto-approve (config / voice / content / etc.)
//
// What does NOT belong here:
//   - Read-only enumerations (templates-list, automations-list, …)
//     → READ_ONLY_ACTIONS
//   - Anything that moves ad dollars
//     → SPEND_ACTIONS
//   - Idempotent setup writes a user already pre-authorized (the
//     "click a tile to connect" flow) — those auto-approve.
const CARDED_DESTRUCTIVE_ACTIONS = Object.freeze(new Set([
  // google_ads PMax brand exclusion: attaches a negative brand list to live
  // Performance Max campaigns. Moves no dollars directly but changes what
  // live campaigns bid on, so a human looks first. The engine also refuses
  // it without approved:true (requireApproval).
  'brand-exclusion',
  // google_ads customer exclusion: attaches a user list as a negative
  // audience to live Search / Display campaigns. No dollars move, but it
  // changes who live campaigns reach, so a human looks first. The engine
  // refuses it without approved:true (requireApproval).
  'exclude-audience',
  // google_ads keyword-status with status exactly 'PAUSED' (synthetic action
  // from resolveMerlinAction). Pausing moves no dollars, but it stops live
  // keywords from serving, so a human looks first.
  'keyword-pause',
  // google_ads Performance Max search themes. Adds signals to live asset
  // groups, which changes what live PMax campaigns serve on. No new budget,
  // but carded; the engine refuses it without approved:true and applies the
  // master spend pause like keywords-add.
  'pmax-search-themes',
  // google_ads campaign rename (engine google-ads-rename-campaigns). Moves no
  // dollars, but renames live campaigns that reporting, naming conventions
  // and other tools key on, so a human looks first. The engine previews
  // without approved:true and calls requireApproval before the write.
  'rename-campaigns',
  // Google Tag Manager writes. These do not move ad dollars, so they are
  // costImpact 'api' and would otherwise land on the catch-all
  // auto-approve at step 4 — the same fallthrough that let Mailchimp
  // fire real campaign sends uncarded. The blast radius here is larger
  // than any other entry in this set: 'publish' changes what JavaScript
  // executes on a paying customer's live website for every visitor, and
  // a bad tag can break the store or double-count revenue in a way that
  // silently corrupts every downstream spend decision.
  //
  // 'install-ga4' and 'create-version' write only into a separate Merlin
  // workspace and cannot affect the live site on their own, but they are
  // carded anyway: approving a staged change is the moment a human should
  // look at what is about to be built, not after it is queued.
  // 'tier1-cleanup' stages dual-run tag twins plus caller-named deletions in
  // the Merlin workspace. Staged-only like install-ga4, and carded for the
  // same reason: approving a staged change is the moment a human should look.
  'install-ga4', 'install-quiz-funnel', 'tier1-cleanup', 'create-version', 'publish',
  // Mailchimp / Klaviyo / future-email-platform real-send actions.
  // These deliver mail to live subscriber lists and are not recoverable.
  'campaign-send', 'campaign-schedule',
  // Google Merchant Center catalog push (google_merchant action
  // 'sync-shopify' -> engine 'merchant-sync-shopify'). It writes the
  // brand's whole Shopify catalog into the live Merchant Center account
  // via productInputs:insert, which is what Google Shopping ads serve
  // from: a sync against the wrong bound account, or from a store whose
  // titles/prices/images are mid-edit, changes what real shoppers see and
  // can trip policy disapprovals across the feed. It moves no ad dollars
  // (costImpact 'api'), so it belongs in this tier and not SPEND_ACTIONS.
  // Its sibling 'setup' is already carded via SPEND_ACTIONS; without this
  // entry the actual catalog write was the one that auto-approved.
  'sync-shopify',
  // Marketing-asset DELETES (merlin-core PR #387 gated all four engine
  // runners behind cmd.Approved):
  //   'campaign-delete'  -> mailchimp-campaign-delete
  //   'template-delete'  -> klaviyo-template-delete (the same action name on
  //                         the mailchimp tool maps to mailchimp-template-
  //                         delete, which the engine does not gate today; it
  //                         is equally destructive, so it cards too)
  //   'flow-delete'      -> klaviyo-flow-delete
  //   'automation-delete'-> postscript-automation-delete (already listed below)
  // Each permanently destroys a live marketing asset with no undo on the
  // platform side: a deleted Klaviyo flow takes its steps, templates
  // references and reporting history with it, and a deleted template
  // breaks every campaign or flow message still pointing at it. They move
  // no ad dollars (costImpact 'api'), so they card here rather than in
  // SPEND_ACTIONS. Without these entries the deletes fell through main.js's
  // catch-all auto-approve, which is precisely the state the engine gate
  // now refuses — the user would see no card and the call would fail.
  'campaign-delete', 'template-delete', 'flow-delete',
  // Workflow-level pause / resume. Recoverable (the inverse action
  // exists) but a fat-fingered pause on a brand's welcome series
  // costs revenue until someone notices, so we card.
  'automation-pause', 'automation-start',
  // Postscript SMS automation (flow) writes. These mutate customer-facing
  // SMS flows — automation-create + automation-activate can flip a TCPA-gated
  // flow LIVE to real subscribers, automation-delete destroys a flow, the
  // step CRUD edits what live subscribers receive, and bulk-import-flow can
  // create + activate several flows at once. The binary runs CheckFlowTCPA
  // server-side, but per the Mailchimp precedent (rule above) that is
  // defense-in-depth, NOT a substitute for the user confirming "yes, change
  // this SMS flow." Postscript names its toggles activate/deactivate (not
  // pause/start), so without these entries every Postscript automation write
  // fell through to the catch-all auto-approve. costImpact is 'api' (no ad
  // dollars) → carded WITHOUT budget context.
  'automation-create', 'automation-update', 'automation-delete',
  'automation-activate', 'automation-deactivate',
  'automation-step-create', 'automation-step-update', 'automation-step-delete',
  'bulk-import-flow',
  // REGRESSION GUARD (2026-07-10, audit P0-02, uncarded live writes): these
  // destructive, customer-facing writes fell through to the catch-all
  // auto-approve. main.js consults ONLY these action sets; the per-tool
  // `blastRadius` callback in mcp-tools.js is defined but NEVER read by the
  // approval path, so a tool's "every write requires a card" promise was
  // hollow. Card the live-external mutations here (drafts, template-create,
  // and the creative-generation loop deliberately stay auto-approved; the
  // gate is the SEND/activate/delete/publish, not the draft):
  //   Klaviyo/Mailchimp: segment-create (new live audience targeting),
  //     flow-update-status (flips a live flow on/off),
  //     flow-set-message-template (repoints a live flow email at new content),
  //     flow-delete,
  //     flows-bulk-import (creates+activates flows), template-delete,
  //     campaign-delete.
  //   Social: discord/slack `post` (live channel message).
  //   GMC: sync-shopify (pushes the live product catalog to Google Merchant).
  //   GA4 Admin writes: create-key-event / archive-key-event /
  //     create-custom-dimension / create-custom-metric / create-audience /
  //     update-property-settings / attach-shopify-events. These already
  //     fail-closed at the binary (requireApproval, Rule 18); carded here so
  //     the human confirmation the tool description promises actually fires.
  'segment-create', 'flow-update-status', 'flow-set-message-template',
  'flow-delete', 'flows-bulk-import',
  'template-delete', 'campaign-delete',
  'post',
  'sync-shopify',
  'create-key-event', 'archive-key-event', 'create-custom-dimension',
  'create-custom-metric', 'create-audience', 'update-property-settings',
  // update-stream-settings landed after the P0-02 branch was cut; it is the
  // 8th GA4 Admin write in Rule 18 and flips live Enhanced Measurement
  // collection on a real data stream, so it cards like its seven siblings.
  'update-stream-settings',
  'attach-shopify-events',
  // REGRESSION GUARD (2026-09-04, engine-gate-with-no-card): both of these are
  // approval-gated in the ENGINE (requireApproval), which means the call is
  // guaranteed to fatal unless a card produces `approved:true`. Leaving them
  // out of this set is not "one less prompt", it is a dead action:
  //   'quiz-funnel-gen' -> quiz_funnel.go:runQuizFunnelGen. Generates a live
  //     7-frame quiz funnel from the brand manifest persona + pain_state; the
  //     output is customer-facing copy about a health/pain framing, which is
  //     exactly the thing a human should read before it exists.
  //   'resume-all'      -> spend_pause.go:runResumeAllSpend (engine action
  //     resume-all-spend). Lifting the master kill switch re-arms EVERY
  //     spend-increasing action across every platform for the brand, so it is
  //     the highest-consequence non-spend confirmation in the product. Its
  //     sibling 'pause-all' is deliberately NOT here: an emergency brake that
  //     asks permission is not an emergency brake.
  'quiz-funnel-gen',
  'resume-all',
  // Gorgias RAW export (2026-09-28, gorgias-raw). resolveMerlinAction maps
  // mcp__merlin__gorgias {action:'export', raw:true} to this synthetic
  // action, because plain 'export' is READ_ONLY and would auto-approve.
  // It moves no money and changes nothing at Gorgias, but it writes a
  // brand's customer personal information to disk WITHOUT de-identification,
  // so a human confirms every run. The engine (gorgias-export-raw) also
  // refuses without approved:true.
  'export-raw',
  // Klaviyo bulk consent import (2026-10-20, klaviyo-bulk-subscribe).
  // resolveMerlinAction maps klaviyo {action:'subscribe-bulk'} to this only
  // when dryRun is literally false; every other value routes to READ_ONLY
  // 'dry-run'. A real run subscribes up to millions of profiles to email
  // marketing (and creates missing lists), which is not undoable at scale
  // and changes who a brand can email, so a human confirms every run. The
  // engine refuses without approved:true (requireApproval). 'list-create'
  // is the single idempotent list create, carded as a live account write.
  'subscribe-bulk', 'list-create',
  // Unity Ads non-money writes (2026-12-17, unity-ads), each classified like
  // its closest Meta / Snapchat equivalent on main:
  //   'unity-campaign-edit'  schedule or tracking-link change (a schedule can
  //     start or extend spend; links are meta_edit_ad_link, which cards). A
  //     name-only edit routes to READ_ONLY 'audit' instead, like
  //     meta_rename_ads (resolveMerlinAction below).
  //   'unity-targeting'      who a live campaign reaches; widening it can
  //     raise spend (meta_set_optimization_goal / frequency cap card).
  //   'unity-pack-assign'    what a live campaign shows (meta_swap_ad_creative
  //     cards).
  //   'unity-creative-write' upload-creative / create-pack add assets, no
  //     spend (snapchat upload-media / create-creative card as 'setup').
  // Pause is NOT here: it routes to 'audit', the emergency brake, exactly as
  // meta_pause_asset and meta_batch_pause do.
  'unity-campaign-edit', 'unity-targeting', 'unity-pack-assign', 'unity-creative-write',
]));

// Every unity_ads MCP action and the host action it resolves to. Reads land
// on READ_ONLY 'list'; pause lands on READ_ONLY 'audit' (the emergency brake,
// same slot as meta_pause_asset / meta_batch_pause); the other 10 writes land
// on carded tokens above. An action missing from this map (a future enum
// value) resolves to the carded 'unity-campaign-edit', never to the catch-all
// auto-approve.
const UNITY_ADS_ACTION_ROUTE = Object.freeze({
  connect: 'list', verify: 'list', apps: 'list', campaigns: 'list', campaign: 'list',
  creatives: 'list', packs: 'list', insights: 'list',
  'create-campaign': 'unity-create-campaign', budget: 'unity-budget', bids: 'unity-bids', activate: 'unity-activate',
  'update-campaign': 'unity-campaign-edit', targeting: 'unity-targeting',
  'assign-packs': 'unity-pack-assign', 'unassign-packs': 'unity-pack-assign',
  'upload-creative': 'unity-creative-write', 'create-pack': 'unity-creative-write',
  pause: 'audit',
});

// update-campaign with ONLY a new name moves no money and changes no delivery
// setting, like meta_rename_ads (READ_ONLY 'audit'). Any schedule, end-date or
// tracking-link field, or a force flag, keeps the carded 'unity-campaign-edit'.
function unityRenameOnly(input) {
  const i = input || {};
  if (typeof i.campaignName !== 'string' || !i.campaignName.trim()) return false;
  for (const k of ['unityStart', 'unityEnd', 'unityAttribution', 'force']) {
    if (i[k] !== undefined) return false;
  }
  return true;
}

// ── Intent-tool routing ─────────────────────────────────────────────
//
// Map of intent-style MCP tool name → equivalent legacy `action` value. The
// chosen action determines the gate the call hits in main.js:
//   - In READ_ONLY_ACTIONS  → auto-approve
//   - In SPEND_ACTIONS      → approval card (with cents-detector + budget context)
//   - Anything else         → falls through to the catch-all auto-approve
//
// CONSERVATIVE BIAS: when the routed action's cap-check semantics don't
// match the intent tool's real cost shape (e.g. server-side budget
// inheritance, per-ad budget arrays, "re-activate paused" implying spend
// resumes at an unknowable rate), prefer 'duplicate' over 'push'. Cards
// always fire on duplicate — the user reads exactly what's about to happen
// rather than relying on an opaque "fits under cap" auto-approve.
const INTENT_TOOL_TO_ACTION = Object.freeze({
  // Read / discover / non-mutating — auto-approve via READ_ONLY
  'mcp__merlin__meta_setup_account':            'discover',
  'mcp__merlin__meta_review_performance':       'insights',
  'mcp__merlin__meta_audit':                    'audit',
  'mcp__merlin__tiktok_audit':                  'audit',
  'mcp__merlin__meta_import_account_state':     'discover',
  'mcp__merlin__meta_research_competitor_ads':  'competitor-scan',
  'mcp__merlin__meta_build_lookalike':          'audit',  // costImpact 'api'; non-spend
  // meta_rename_ads is a WRITE, but a reversible one that moves no money and
  // changes no delivery setting (POST /{adId} name). Routed read-only for the
  // same reason meta_pause_asset is: carding it would be pure friction.
  'mcp__merlin__meta_rename_ads':               'audit',
  // meta_pause_asset is destructive at campaign scope, but the SDK preview
  // gate already requires confirm_token for campaignId-scope pauses
  // (mcp-meta-intent.js:271). Ad-scope pause has no spend impact — auto-approve.
  'mcp__merlin__meta_pause_asset':              'audit',
  // Bulk PAUSE is the emergency brake at scale. Carding it would add friction
  // exactly when speed matters, and it moves no money. Its sibling
  // meta_batch_activate DOES fire spend and is routed below.
  'mcp__merlin__meta_batch_pause':              'audit',

  // Spend-firing — approval card mandatory
  // PUSH-style (in-cap auto-approve eligible): explicit `dailyBudget` on the
  // tool input maps directly to the per-day spend created.
  'mcp__merlin__meta_launch_test_ad':           'push',

  // DUPLICATE-style (always cards): per-ad dailyBudget array, server-side
  // budget inheritance, or "re-activate" with no rate signal — the host
  // can't verify the eventual spend without doing platform RPC, so card.
  'mcp__merlin__meta_launch_test_batch':        'duplicate',
  'mcp__merlin__meta_promote_to_retargeting':   'duplicate',
  'mcp__merlin__meta_activate_asset':           'duplicate',
  // Bulk activate starts spend on EVERY id at once, so it cards like its
  // single-object sibling meta_activate_asset. No dailyBudget on the input to
  // in-cap auto-approve against, which is exactly the 'duplicate' case.
  'mcp__merlin__meta_batch_activate':           'duplicate',
  'mcp__merlin__meta_scale_winner':             'duplicate',
  'mcp__merlin__meta_adjust_budget':            'duplicate',
  // DPA setup creates an ad set in PAUSED state, but the configured
  // budget IS the spend surface — once a human flips it to ACTIVE the
  // dollars start. Card it as a duplicate-class spend action so the
  // user confirms the budget + audience targeting + freq cap before
  // the ad set is even created. Activation later goes through
  // meta_activate_asset which has its own card.
  'mcp__merlin__meta_dpa_setup':                'duplicate',
  // meta_edit_ad_link creates NO new spend — it repoints an ad that is
  // already spending at a different URL. That is still money at stake (a
  // wrong destination burns live budget exactly like a bad launch does), and
  // the host cannot verify the destination is correct, so it takes the
  // always-cards duplicate path rather than an in-cap auto-approve.
  'mcp__merlin__meta_edit_ad_link':             'duplicate',
  // meta_refresh_creative_spec swaps a LIVE ad onto a rebuilt creative. Same
  // shape as edit_ad_link: no new spend, but it changes what gets served
  // against budget that is already flowing, and the host cannot verify the
  // resulting creative renders correctly. Always cards.
  'mcp__merlin__meta_refresh_creative_spec':    'duplicate',
  // meta_set_url_tags swaps LIVE ads onto rebuilt creatives with new tags.
  // Same shape as meta_refresh_creative_spec: no new spend, but it changes
  // what already-flowing budget serves and resets learning. Always cards.
  'mcp__merlin__meta_set_url_tags':             'duplicate',
  // meta_swap_ad_creative swaps ONE live ad onto a new creative with a new
  // image and/or copy. Same shape as meta_set_url_tags. Always cards.
  'mcp__merlin__meta_swap_ad_creative':         'duplicate',
  // meta_set_optimization_goal changes what an ALREADY-SPENDING ad set bids
  // for. Same shape as edit_ad_link: no new spend, but every dollar after the
  // edit buys something different, and the host cannot verify the new goal is
  // the right one for that ad set's promoted_object. Always cards.
  'mcp__merlin__meta_set_optimization_goal':    'duplicate',
  // meta_set_attribution changes which conversions an ALREADY-SPENDING ad set
  // learns from and can restart learning. Same shape as the goal edit: no new
  // spend, but the host cannot verify the window is right. Always cards.
  'mcp__merlin__meta_set_attribution':          'duplicate',
  // meta_clone_adset creates a new ad set PAUSED, like meta_dpa_setup, so no
  // spend starts on create — but the budget it carries IS the spend surface
  // once a human activates it. dailyBudget is OPTIONAL and omitting it
  // inherits the source ad set's budget server-side, so there is no reliable
  // rate signal to auto-approve against. Textbook 'duplicate'.
  'mcp__merlin__meta_clone_adset':              'duplicate',
  // meta_create_campaign creates an empty campaign PAUSED, through the same
  // engine helper bulk-push uses when it creates a missing campaign. Under CBO
  // the campaign budget IS the spend surface once anything under it is
  // switched on, so it cards like the other PAUSED-on-create builders.
  'mcp__merlin__meta_create_campaign':          'duplicate',

  // Setup-style — touches ad-account state, no per-call spend
  'mcp__merlin__meta_prepare_retargeting':      'setup',
  // meta_create_custom_audience adds a custom audience to the ad account and
  // is NOT idempotent (a retry mints a second audience with the same name),
  // so it cards like the other ad-account-state writes.
  'mcp__merlin__meta_create_custom_audience':   'setup',
  // Same shape as its pixel sibling above: adds ad-account state, not
  // idempotent, no per-call spend.
  'mcp__merlin__meta_create_engagement_audience': 'setup',
  // Uploading a customer list adds ad-account state and handles customer PII,
  // so it cards like the other audience writes even though it costs no spend.
  'mcp__merlin__meta_upload_customer_list': 'setup',
  'mcp__merlin__tiktok_gmv_max_set_roi_target': 'roi-target',
  // meta_set_frequency_cap moves no money and can only reduce delivery, so it
  // is not a spend action. It does edit a live ad set's delivery settings and
  // capping impressions is a judgement call a human should see, so it cards
  // alongside the other ad-account-state writes instead of auto-approving.
  'mcp__merlin__meta_set_frequency_cap':        'setup',
});

// Per-tool friendly label for the approval card. main.js builds a generic
// label from the action alone ("Publish this ad", "Scale this winning ad"),
// which reads weirdly when the actual operation is e.g. a 50-ad batch.
// Override here so the card matches what's about to happen.
const INTENT_TOOL_LABELS = Object.freeze({
  'mcp__merlin__meta_launch_test_ad':           'Publish this Meta test ad',
  'mcp__merlin__meta_launch_test_batch':        'Launch this Meta ad batch',
  'mcp__merlin__meta_promote_to_retargeting':   'Promote ad into Meta retargeting',
  'mcp__merlin__meta_activate_asset':           'Re-activate paused Meta ad',
  'mcp__merlin__meta_batch_activate':           'Activate MANY Meta objects at once (starts spend on all)',
  'mcp__merlin__meta_scale_winner':             'Scale this winning Meta ad',
  'mcp__merlin__meta_adjust_budget':            'Change Meta ad set budget',
  'mcp__merlin__meta_prepare_retargeting':      'Set up Meta retargeting audience',
  'mcp__merlin__meta_dpa_setup':                'Set up Meta DPA catalog retargeting (PAUSED on create)',
  'mcp__merlin__meta_edit_ad_link':             'Change a live Meta ad\'s destination URL',
  'mcp__merlin__meta_refresh_creative_spec':    'Rebuild a live Meta ad\'s creative enhancement settings',
  'mcp__merlin__meta_set_url_tags':             'Replace the UTM tags on live Meta ads',
  'mcp__merlin__meta_swap_ad_creative':         'Replace the image or copy of a live Meta ad',
  'mcp__merlin__meta_create_custom_audience':   'Create a Meta custom audience',
  'mcp__merlin__meta_create_engagement_audience': 'Create a Meta Page/Instagram engagement audience',
  'mcp__merlin__meta_upload_customer_list': 'Upload a customer list as a Meta audience',
  'mcp__merlin__tiktok_gmv_max_set_roi_target': 'Change a TikTok GMV Max ROI target (a lower target lets GMV Max spend more)',
  'mcp__merlin__meta_set_optimization_goal':    'Change what a live Meta ad set optimizes for',
  'mcp__merlin__meta_set_attribution':          'Change the attribution window of a live Meta ad set',
  'mcp__merlin__meta_clone_adset':              'Clone a Meta ad set into a new PAUSED ad set',
  'mcp__merlin__meta_create_campaign':          'Create an empty PAUSED Meta campaign',
  'mcp__merlin__meta_set_frequency_cap':        'Set a frequency cap on a Meta ad set',
});

// REGRESSION GUARD (2026-11-28, flag-coercion-parity): the policy classifies
// the RAW tool input, but the handler runs on the input AFTER
// coerceArgsToSchema (mcp-define-tool.js step 0b), which turns a z.boolean()
// field sent as the string "true" / "false" into the boolean (safeParse
// fails, JSON.parse then re-validates). Comparing only the raw value let
// confirm:"true" classify as the auto-approved 'dry-run' while the handler
// saw confirm === true and ran the live write with no card. Every write/read
// flag decision below therefore asks "would EITHER reading (raw, or the value
// the handler will execute) make this a write?" and cards if so. Over-carding
// is the only allowed disagreement; under-carding never is. The parity test
// in mcp-approval-policy.test.js runs the REAL zod schema through
// coerceArgsToSchema so this mirror cannot drift from the coercion.
function coercedBooleanFlag(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    try {
      const decoded = JSON.parse(value);
      if (typeof decoded === 'boolean') return decoded;
    } catch { /* not JSON: coerceArgsToSchema leaves it raw too */ }
  }
  return value;
}

// The flag's possible readings: the raw value and the value the handler
// executes after coercion. Deduplicated so callers can use .some().
function flagReadings(input, key) {
  const raw = input ? input[key] : undefined;
  const coerced = coercedBooleanFlag(raw);
  return raw === coerced ? [raw] : [raw, coerced];
}

// True when the input could run as a confirmed write under either reading:
// confirm === true and dryRun !== true, per the engine's contract.
function confirmedWriteUnderAnyReading(input) {
  const confirms = flagReadings(input, 'confirm');
  const dryRuns = flagReadings(input, 'dryRun');
  return confirms.some((c) => c === true) && dryRuns.some((d) => d !== true);
}

// True when dryRun could be exactly false under either reading (the
// "dry run unless literally false" tools).
function dryRunFalseUnderAnyReading(input) {
  return flagReadings(input, 'dryRun').some((d) => d === false);
}

/**
 * Resolve the effective routing action for a Merlin MCP call.
 *
 * Returns the legacy `action` value the caller's gate logic should use —
 * either the multiplexer's own `input.action` field (legacy path) or the
 * mapped action for an intent-style tool (this module's contribution).
 *
 * @param {string} toolName  Full tool name including `mcp__merlin__` prefix
 * @param {object} input     Tool call input as supplied to canUseTool
 * @returns {{ effectiveAction: string, label: string|null }}
 */
function resolveMerlinAction(toolName, input) {
  const rawAction = (input && typeof input.action === 'string') ? input.action : '';
  // REGRESSION GUARD (2026-09-28, gorgias-raw): the Gorgias raw export shares
  // action 'export' with the de-identified export (READ_ONLY). Any raw flag
  // that is not literally false routes to the carded 'export-raw', so a
  // malformed flag over-cards rather than slipping through as a read.
  if (toolName === 'mcp__merlin__gorgias' && rawAction === 'export' &&
      input && input.raw !== undefined && input.raw !== false) {
    return { effectiveAction: 'export-raw', label: null };
  }
  // REGRESSION GUARD (2026-10-17, snap-architecture): the snapchat tool's
  // build surface. build-architecture is a dry run unless dryRun is literally
  // false, so only that exact value routes to the carded 'duplicate' (always
  // cards, never in-cap auto-approve: one build commits several ad squads'
  // budgets at once). Any other value over-protects by planning only, which
  // the engine also enforces (dryRun nil or true makes zero writes).
  // create-ad-squad commits a budget, so it routes to 'duplicate' too;
  // create-audience changes account state (and may upload a hashed customer
  // list), so it routes to the always-carded 'setup'. create-campaign is
  // already in SPEND_ACTIONS by name. The new reads are named explicitly.
  if (toolName === 'mcp__merlin__snapchat') {
    if (rawAction === 'build-architecture') {
      return { effectiveAction: dryRunFalseUnderAnyReading(input) ? 'duplicate' : 'dry-run', label: null };
    }
    if (rawAction === 'create-ad-squad') return { effectiveAction: 'duplicate', label: null };
    if (rawAction === 'create-audience') return { effectiveAction: 'setup', label: null };
    if (rawAction === 'pixels' || rawAction === 'ad-squads') return { effectiveAction: 'list', label: null };
    // REGRESSION GUARD (2026-10-20, snapchat-ads): the ad-creation surface.
    // upload-media and create-creative change account state without spend,
    // so they route to the always-carded 'setup'. create-ad places an ad in
    // a live ad squad (created PAUSED by the engine), so it routes to the
    // always-carded 'duplicate', never the in-cap auto-approvable 'push'.
    // bulk-push is already in SPEND_ACTIONS by name, the same slot as
    // meta bulk-push.
    if (rawAction === 'upload-media' || rawAction === 'create-creative') return { effectiveAction: 'setup', label: null };
    if (rawAction === 'create-ad') return { effectiveAction: 'duplicate', label: null };
    // REGRESSION GUARD (2026-10-20, snap-batch-status): batch-status flips
    // ACTIVE or PAUSED on many campaigns, ad squads and ads at once. Only a
    // batchStatus of exactly 'PAUSED' routes to 'kill' (still carded); any
    // other value routes to the always-carded 'duplicate', never the in-cap
    // auto-approvable 'push', because one call can resume several budgets.
    if (rawAction === 'batch-status') {
      return { effectiveAction: (input && input.batchStatus === 'PAUSED') ? 'kill' : 'duplicate', label: null };
    }
    // REGRESSION GUARD (2026-11-20, snapchat-budget): budget changes the
    // daily budget of one ad squad or campaign. It is the OPPOSITE of
    // build-architecture: the engine writes unless dryRun is literally true,
    // so only that exact value routes to the read-only 'dry-run'; anything
    // else (missing, false, a string) routes to the always-carded 'budget'
    // (SPEND_ACTIONS), never the in-cap auto-approvable 'push'.
    if (rawAction === 'budget') {
      return { effectiveAction: (input && input.dryRun === true) ? 'dry-run' : 'budget', label: null };
    }
    // REGRESSION GUARD (2026-10-26, snapchat-dpa): Dynamic Product Ads.
    // catalogs and pixel-stats are reads (GETs plus Snap's two read-only
    // POST search endpoints) and route to 'list'. create-product-set changes
    // catalog state without spend, so it routes to the always-carded
    // 'setup'. dpa-setup is a dry run unless dryRun is literally false; that
    // exact value builds a catalog campaign with several budgeted ad squads,
    // so it routes to the always-carded 'duplicate' (never the in-cap
    // auto-approvable 'push'), the same slot as a real build-architecture.
    if (rawAction === 'catalogs' || rawAction === 'pixel-stats') return { effectiveAction: 'list', label: null };
    if (rawAction === 'create-product-set') return { effectiveAction: 'setup', label: null };
    if (rawAction === 'dpa-setup') {
      return { effectiveAction: dryRunFalseUnderAnyReading(input) ? 'duplicate' : 'dry-run', label: null };
    }
    // REGRESSION GUARD (2026-11-16, snapchat-dpa-template): profiles lists the
    // organization's Public Profiles (one GET) and routes to 'list'.
    // create-dynamic-template changes ad account state without spend, so it
    // routes to the always-carded 'setup', the same slot as
    // create-product-set. A real dpa-setup that creates a template on the way
    // is already carded as 'duplicate' above.
    if (rawAction === 'profiles') return { effectiveAction: 'list', label: null };
    if (rawAction === 'create-dynamic-template') return { effectiveAction: 'setup', label: null };
  }
  // REGRESSION GUARD (2026-10-20, klaviyo-bulk-subscribe): subscribe-bulk is
  // a dry run unless dryRun is literally false (the engine applies the same
  // rule), so only that exact value routes to the carded 'subscribe-bulk'.
  // Anything else is the read-only plan and auto-approves as 'dry-run'.
  // REGRESSION GUARD (2026-12-08, google-keywords): keyword-status both pauses
  // and enables. Only a status of exactly 'PAUSED' (the schema enum value)
  // routes to the non-spend carded 'keyword-pause'; anything else, including
  // ENABLED, a missing status or another spelling, stays the SPEND-class
  // 'keyword-status'. Over-carding is the only allowed disagreement.
  // REGRESSION GUARD (2026-12-17, unity-ads): unity_ads follows Merlin's
  // standing approval policy (auto mode, app PR #327): spend writes card with
  // the dollar amounts, the other writes card like their Meta / Snapchat
  // equivalents, pause and a name-only update auto-approve like
  // meta_pause_asset and meta_rename_ads, reads are 'list'. Unknown or missing
  // actions over-card as 'unity-campaign-edit' rather than reaching the
  // catch-all.
  if (toolName === 'mcp__merlin__unity_ads') {
    if (rawAction === 'update-campaign' && unityRenameOnly(input)) return { effectiveAction: 'audit', label: null };
    const routed = Object.prototype.hasOwnProperty.call(UNITY_ADS_ACTION_ROUTE, rawAction)
      ? UNITY_ADS_ACTION_ROUTE[rawAction] : 'unity-campaign-edit';
    return { effectiveAction: routed, label: null };
  }
  if (toolName === 'mcp__merlin__google_ads' && rawAction === 'keyword-status') {
    return { effectiveAction: (input && input.status === 'PAUSED') ? 'keyword-pause' : 'keyword-status', label: null };
  }
  if (toolName === 'mcp__merlin__klaviyo' && rawAction === 'subscribe-bulk') {
    return { effectiveAction: dryRunFalseUnderAnyReading(input) ? 'subscribe-bulk' : 'dry-run', label: null };
  }
  if (rawAction) return { effectiveAction: rawAction, label: null };
  // meta_set_url_tags is a pure read in the engine UNLESS confirm is true
  // (batched GETs only, no creative POST, no swap; runMetaSetURLTags returns
  // before requireApproval), and dryRun:true forces that read even with
  // confirm. So only a literal confirm === true without dryRun === true
  // cards. A string flag is judged under BOTH readings (raw, and the boolean
  // coerceArgsToSchema hands the handler), so confirm "true" cards: see the
  // flag-coercion-parity REGRESSION GUARD above.
  // meta_swap_ad_creative follows the identical engine contract
  // (runMetaSwapCreative previews before requireApproval unless confirm is
  // true and dryRun is not), so it routes the same way.
  if ((toolName === 'mcp__merlin__meta_set_url_tags' || toolName === 'mcp__merlin__meta_swap_ad_creative')
      && !confirmedWriteUnderAnyReading(input)) {
    return { effectiveAction: 'dry-run', label: null };
  }
  const mapped = INTENT_TOOL_TO_ACTION[toolName];
  if (mapped) {
    return { effectiveAction: mapped, label: INTENT_TOOL_LABELS[toolName] || null };
  }
  return { effectiveAction: '', label: null };
}

// ── Auto mode: long-tail auto-approve + destructive-shell keep-list ──────
//
// The host gate (handleToolApproval in main.js) runs, in order: a hard-deny
// floor (checkHardDeny: banned ad-platform hosts, protected credential files,
// raw sockets, exfiltration), then the spend / customer-send / destructive
// card tiers, then everything else. Auto mode changes only that last "everything
// else" step: the benign long tail (WebFetch to a non-banned host, benign Bash,
// non-Merlin read tools, standard file/search ops) auto-approves instead of
// carding, because the hard-deny floor already blocked every dangerous vector
// and the tiers already carded every spend / customer-facing action. What is
// left carries no spend or credential risk, so a card there is pure friction.
//
// The single exception the user asked to keep: DESTRUCTIVE SHELL. `rm -rf` and
// its kin cause irreversible LOCAL data loss (a brand's results/ folder, a
// media cache) that checkHardDeny does NOT cover (it guards credential files,
// not arbitrary user data). That stays a "very specific approval" and cards
// even in auto mode.

// Patterns for irreversible local data loss / system-state commands. Kept
// deliberately narrow to avoid carding benign work: a bare `rm file` (no
// recursive/force flag) is allowed, `> /dev/null` is allowed, `npm run format`
// is allowed. Only genuinely destructive shapes match.
const DESTRUCTIVE_SHELL_PATTERNS = Object.freeze([
  /\brm\s+-\w*[rf]/i,                     // rm -r / -f / -rf / -fr
  /\brm\s+--(recursive|force)\b/i,        // rm --recursive / --force
  /\b(rmdir|rd)\s+\/s\b/i,                // Windows recursive dir delete
  /\bdel\s+\/[sfq]/i,                     // Windows del /s /f /q
  /\bRemove-Item\b[^\n]*-(Recurse|Force)\b/i,
  /\bgit\s+reset\s+--hard\b/i,            // discards committed + staged work
  /\bgit\s+clean\s+-\w*f/i,               // git clean -f / -fd
  /\bdd\s+if=/i,                          // raw disk write
  /\bmkfs\b/i,                            // format a filesystem
  /\bshred\b/i,                           // secure-delete
  /\btruncate\s+-s\s*0\b/i,               // zero out a file
  /:\(\)\s*\{/,                           // fork bomb :(){ :|:& };:
  />\s*\/dev\/(sd|nvme|disk|hd)/i,        // overwrite a block device
  /\b(shutdown|reboot|halt|poweroff)\b/i, // host power state
]);

/**
 * True when a Bash command is a destructive-shell shape (irreversible local
 * data loss or a host-state change). Pure over the command string.
 */
function isDestructiveShell(command) {
  const cmd = (command || '').trim();
  if (!cmd) return false;
  return DESTRUCTIVE_SHELL_PATTERNS.some((p) => p.test(cmd));
}

/**
 * Decide how the long tail of tool calls is handled AFTER checkHardDeny and the
 * spend / customer-send / destructive card tiers have already run and not
 * matched. Returns 'allow' (auto-approve, no card) or 'card' (show the generic
 * confirmation card).
 *
 * Auto mode (the product default, strictApprovals !== true): auto-approve the
 * long tail; card only destructive shell. Strict mode (strictApprovals ===
 * true): card the whole long tail, the pre-auto-mode behavior, an explicit
 * opt-in to more prompts.
 *
 * @param {{ toolName: string, command?: string, strictApprovals?: boolean }} args
 * @returns {'allow'|'card'}
 */
function classifyLongTailApproval({ toolName, command, strictApprovals }) {
  // Irreversible local data loss always cards, in either mode.
  if (toolName === 'Bash' && isDestructiveShell(command)) {
    return 'card';
  }
  if (strictApprovals) return 'card';
  return 'allow';
}

// Approval-card text for the 'budget' SPEND action (meta_ads, google_ads,
// linkedin_ads, openai_ads, snapchat). The card names the object the engine
// will change, in the engine's own precedence (Snapchat: targetAdSetId, then
// campaignId; Meta: adId, then campaignId), and the new daily amount. A
// forced call gets FORCE_CARD_NOTE from main.js on the budget line. Pure.
//
// REGRESSION GUARD (2026-11-20, snapchat-budget review): the card used to
// print adSetName / campaignName beside the id. Those names come from the
// model and the engine never checks them against the id it changes, so a
// card could read "Spring prospecting" while the budget moved on a different
// object. Only the id the engine acts on is shown. Model-supplied strings
// are stripped of control, bidi-override and zero-width characters and
// truncated so they cannot reshape or visually reorder the card.
const BUDGET_CARD_PLATFORMS = Object.freeze({
  meta_ads: 'Meta', google_ads: 'Google Ads', linkedin_ads: 'LinkedIn',
  openai_ads: 'ChatGPT', snapchat: 'Snapchat',
});

// C0/C1 controls, DEL, Arabic letter mark, zero-width space/joiners, LRM/RLM,
// line/paragraph separators, bidi embeddings/overrides/isolates, word joiner
// and invisible operators, BOM.
const CARD_UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

function budgetCardText(v, max) {
  if (typeof v !== 'string') return '';
  const s = v.replace(CARD_UNSAFE_CHARS, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

// budgetCardTarget -> 'ad squad (123)' | '' : the object the engine acts on,
// in its own precedence, sanitized. Shared by the MCP budget card and the
// Bash spend card (bash-approval-route.js bashSpendCard).
function budgetCardTarget(toolName, input) {
  const i = input || {};
  const tool = String(toolName || '').replace(/^mcp__merlin__/, '');
  const squad = budgetCardText(i.targetAdSetId, 64);
  const camp = budgetCardText(i.campaignId, 64);
  const ad = budgetCardText(i.adId, 64);
  if (tool === 'snapchat' && squad) return `ad squad (${squad})`;
  if (tool === 'meta_ads' && ad) return `ad set (${ad})`;
  if (camp) return `campaign (${camp})`;
  if (ad) return `ad group (${ad})`;
  return '';
}

function budgetChangeCard(toolName, input) {
  const i = input || {};
  const tool = String(toolName || '').replace(/^mcp__merlin__/, '');
  const platform = BUDGET_CARD_PLATFORMS[tool];
  const what = budgetCardTarget(tool, i) || 'no campaign or ad set id given';
  const amount = Number(i.dailyBudget);
  return {
    label: `Change ${platform ? platform + ' ' : ''}daily budget: ${what}`,
    cost: Number.isFinite(amount) && amount > 0 ? `New daily budget: $${amount}/day` : 'New daily budget: not given',
  };
}

// ── Unity Ads approval card text (2026-12-17, unity-ads) ─────────────
//
// unityAdsCard(action, input) -> { label, cost } for every unity_ads write,
// keyed by the MCP action ('create-campaign', 'bids', ...) or the engine
// action ('unity-ads-bids'). Shared by the MCP spend and destructive cards
// (main.js) and the Bash cards (bash-approval-route.js) so the two paths
// print the same amounts. Money is shown exactly as the engine receives it:
// dollars, rounded for display to at most 4 decimals, never cents. Model
// strings (names, ids, countries) are sanitized like the budget card.
const UNITY_OPTIMIZATION_TEXT = Object.freeze({
  cpi: 'pays per install', roas: 'targets a return on ad spend', appEventConversion: 'optimizes for an in-app event',
});

function unityDollars(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(typeof v === 'string' ? v.trim() : v);
  if (!Number.isFinite(n) || n < 0) return 'an amount Merlin could not read';
  const opts = Number.isInteger(n) ? {} : { minimumFractionDigits: 2, maximumFractionDigits: 4 };
  return '$' + n.toLocaleString('en-US', opts);
}

function unityIdText(input) {
  const i = input || {};
  const one = budgetCardText(i.campaignId, 64);
  if (one) return `campaign (${one})`;
  const many = Array.isArray(i.campaignIds) ? i.campaignIds.map((c) => budgetCardText(c, 64)).filter(Boolean) : [];
  if (many.length === 1) return `campaign (${many[0]})`;
  if (many.length > 1) return `${many.length} campaigns (${many.slice(0, 3).join(', ')}${many.length > 3 ? ', …' : ''})`;
  return 'no campaign id given';
}

function unityBidsText(bids, perWhat) {
  if (!Array.isArray(bids) || bids.length === 0) return 'no bids given';
  const rows = bids.slice(0, 6).map((b) => {
    const r = b || {};
    const country = budgetCardText(r.country, 8) || '??';
    const src = budgetCardText(r.sourceAppId, 32);
    let text;
    if (r.roasTargetPercent !== undefined && r.roasTargetPercent !== null && r.roasTargetPercent !== '') {
      const pct = Number(r.roasTargetPercent);
      text = `${country} ROAS target ${Number.isFinite(pct) ? pct + '%' : 'not readable'}`;
      const max = unityDollars(r.maxBid);
      if (max) text += ` (max bid ${max})`;
    } else {
      text = `${country} ${unityDollars(r.bid) || 'no amount'} ${perWhat}`;
    }
    return src ? `${text} from source app ${src}` : text;
  });
  if (bids.length > 6) rows.push(`and ${bids.length - 6} more`);
  return rows.join('; ');
}

function unityCapsText(i) {
  const parts = [];
  const daily = unityDollars(i.dailyBudget);
  if (daily) parts.push(`Daily budget ${daily}/day`);
  if (Array.isArray(i.unityCountryGroups) && i.unityCountryGroups.length) {
    const groups = i.unityCountryGroups.slice(0, 4).map((g) => {
      const name = budgetCardText(g && g.name, 32) || 'group';
      return `${name} ${unityDollars(g && g.dailyLimit) || 'no amount'}/day`;
    });
    if (i.unityCountryGroups.length > 4) groups.push(`and ${i.unityCountryGroups.length - 4} more`);
    parts.push(`Country caps: ${groups.join(', ')}`);
  }
  const total = unityDollars(i.unityTotalBudget);
  if (total) parts.push(`Total budget ${total}`);
  return parts;
}

function unityAdsCard(action, input) {
  const a = String(action || '').replace(/^unity-ads-/, '');
  const i = input || {};
  const target = unityIdText(i);
  const perWhat = i.unityOptimizationType === 'appEventConversion' ? 'per event' : 'per install';
  switch (a) {
    case 'create-campaign': {
      const name = budgetCardText(i.campaignName, 80) || 'no name given';
      const how = UNITY_OPTIMIZATION_TEXT[i.unityOptimizationType] || 'optimization not given';
      const caps = unityCapsText(i);
      const parts = [`Campaign ${how}`, ...(caps.length ? caps : ['No daily budget given (the engine will refuse it)'])];
      parts.push(`Bids: ${unityBidsText(i.unityBids, perWhat)}`);
      return { label: `Create a Unity Ads campaign, paused: "${name}"`, cost: parts.join(' · ') + ' · Nothing spends until you turn it on' };
    }
    case 'budget': {
      const caps = unityCapsText(i);
      return { label: `Change Unity Ads budget: ${target}`, cost: caps.length ? `New values: ${caps.join(' · ')}` : 'No new amount given' };
    }
    case 'bids': {
      const mode = i.unityBidMode === 'replace' ? 'Replaces every bid on the campaign with this list' : 'Only the listed countries change';
      return { label: `Change Unity Ads bids: ${target}`, cost: `New bids: ${unityBidsText(i.unityBids, 'per install or event')} · ${mode}` };
    }
    case 'activate':
      return { label: `Turn on Unity Ads ${target}`, cost: 'Starts ad spend at the campaign\'s current budget and bids' };
    case 'pause':
      return { label: `Pause Unity Ads ${target}`, cost: 'Stops spend. Nothing is deleted, and you can turn it back on' };
    case 'update-campaign': {
      const what = [];
      if (i.campaignName) what.push('name');
      if (i.unityStart) what.push('start time');
      if (i.unityEnd !== undefined) what.push(i.unityEnd === '' ? 'end time (removed)' : 'end time');
      if (i.unityAttribution) what.push('tracking links');
      return { label: `Change Unity Ads ${target}: ${what.length ? what.join(', ') : 'settings'}`, cost: 'No budget or bid change' };
    }
    case 'targeting':
      return { label: `Change who Unity Ads ${target} reaches`, cost: 'No budget change. Lists you send replace the current lists on a live campaign' };
    case 'assign-packs':
    case 'unassign-packs': {
      const n = Array.isArray(i.unityPackIds) ? i.unityPackIds.length : 0;
      const verb = a === 'assign-packs' ? 'Add' : 'Remove';
      const dir = a === 'assign-packs' ? 'to' : 'from';
      return { label: `${verb} ${n || 'these'} creative pack${n === 1 ? '' : 's'} ${dir} Unity Ads ${target}`, cost: 'No budget change. Changes which ads a live campaign shows' };
    }
    case 'upload-creative': {
      const name = budgetCardText(i.unityCreativeName, 80) || 'no name given';
      const n = Array.isArray(i.unityFiles) ? i.unityFiles.length : 0;
      return { label: `Upload a Unity Ads creative: "${name}"`, cost: `No spend. Adds ${n} file${n === 1 ? '' : 's'} to your Unity organization; nothing shows until a campaign uses it` };
    }
    case 'create-pack': {
      const name = budgetCardText(i.unityPackName, 80) || 'no name given';
      return { label: `Create a Unity Ads creative pack: "${name}"`, cost: 'No spend. Nothing shows until a campaign uses it' };
    }
    default:
      return { label: `Change Unity Ads: ${budgetCardText(a, 40) || 'unknown action'}`, cost: 'Review this change in Unity before approving' };
  }
}

// The 2026-09-28 IPC_APPROVAL_DEADLINE_MS constant was removed on
// 2026-10-04 (desktop-approval): external MCP calls no longer wait on an
// in-app card at all, so there is no wait to bound. See the REGRESSION
// GUARD above resolveExternalOriginCard in main.js.

module.exports = {
  READ_ONLY_ACTIONS,
  SPEND_ACTIONS,
  CARDED_DESTRUCTIVE_ACTIONS,
  INTENT_TOOL_TO_ACTION,
  INTENT_TOOL_LABELS,
  resolveMerlinAction,
  coercedBooleanFlag,
  isDestructiveShell,
  classifyLongTailApproval,
  budgetChangeCard,
  budgetCardTarget,
  unityAdsCard,
  UNITY_ADS_ACTION_ROUTE,
};
