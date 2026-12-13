// Merlin MCP — Meta Intent Tools
//
// Meta's surface area used to live behind one multiplexer tool (`meta_ads`)
// whose single `action` enum routed 17 different operations. That's cheap to
// build but wrong for production:
//
//   • The agent picks the wrong action under ambiguity
//     ("discover" vs "insights" vs "import" all read state).
//   • Tight input validation is impossible — every field is optional at the
//     schema level because it only applies to SOME actions.
//   • Blast-radius gating can't be declared per-action (a $1,000 budget
//     swap and a `status=active` fetch share one registration).
//   • Idempotency semantics differ per action but the tool exposes one
//     idempotent flag.
//
// The 13 intent tools below fix each of those. They call the same binary
// actions as the legacy multiplexer — `meta_ads` is preserved in mcp-tools.js
// for backwards compatibility — but with tight schemas, per-action preview
// gating, and correct destructive/idempotent/costImpact annotations.
//
// Shared contract: every intent tool has brandRequired:true (Meta operations
// are always brand-scoped) and concurrency:{platform:'meta'} (the shared
// Meta rate-limit slot).

'use strict';

const envelope = require('./mcp-envelope');
const errors = require('./mcp-errors');
const { DEFAULT_POLICIES } = require('./mcp-preview');
const { parseMetaDiscoverOutput, planMetaDiscoverPersist, mcpAccountChoiceMessage } = require('./meta-discover-persist');

// REGRESSION GUARD (2026-09-29, Hard-Won Rule 23, bulk ads[] schema gap):
// BulkAd.VideoID and BulkAd.ReuseAdID (autocmo-core/main.go) were read by
// runMetaBulkPush but declared on neither ads[] schema, so zod stripped them
// and "reuse this winner" / "use the video already uploaded" were unreachable.
// Shared by meta_launch_test_batch here and meta_ads in mcp-tools.js so the two
// surfaces cannot drift. Both are Graph ids: reuseAdId is interpolated into a
// Graph GET path by metaGetAdCreativeID, so it is pinned to digits at the
// boundary rather than trusting the engine to reject a crafted path.
const META_NUMERIC_ID = /^\d+$/;
const BULK_AD_VIDEO_ID_DESC = 'Numeric id of a video ALREADY uploaded to this ad account (find ids with meta_audit list-videos). '
  + 'Builds a video ad from it instead of uploading videoPath, so a large file is not re-uploaded. Ignored when reuseAdId or postId is set on the same ad.';
const BULK_AD_REUSE_AD_ID_DESC = 'Numeric id of an existing ad whose exact creative is duplicated into this ad set by creative_id. '
  + 'Keeps the social proof of the source post and, unlike postId, also works for Collection/catalog creatives. '
  + 'Wins over postId, videoId/videoPath and imagePath on the same ad (those are ignored). Refused with publishPageId.';

// Instagram existing-post ads (2026-11-27, pre-merge review). instagramMediaId
// is a Graph id the engine interpolates into a GET path, so it is pinned to
// digits at the boundary like reuseAdId. instagramMediaType mirrors the Go
// json tag on Command and BulkAd (autocmo-core/main.go) and the values
// metaNormalizeIGMediaType accepts in autocmo-core/meta_instagram_post.go.
// While the media read is gated off (no instagram_basic), the hint is the
// only way the engine knows a Reel is a video before it POSTs the creative.
const IG_MEDIA_ID_MSG = 'instagramMediaId must be a numeric Graph media id';
const INSTAGRAM_MEDIA_TYPES = ['image', 'video', 'carousel'];
const INSTAGRAM_MEDIA_TYPE_DESC = 'Type of the existing Instagram post: image, video (a Reel is video) or carousel. '
  + 'Pass "video" for a Reel or video post so the ad is built with the video creative settings on the first try. '
  + 'Optional: when omitted and Meta reports the post is a video, the engine retries once with the video settings.';

// Partnership ads (autocmo-core meta_partner_identity.go and
// meta_partner_existing_post.go). Keys equal the Go json tags on Command and
// BulkAd (Rule 23). Shared by meta_ads and the intent tools so the surfaces
// cannot drift. Ids are numeric Graph ids, pinned at the boundary per ad.
const PARTNER_SCOPE_DESC = ' Where it applies: on bulk-push uploaded images or video the creator is the primary identity and the brand page / Instagram are the sponsor. '
  + 'On an existing Instagram post (instagramPostUrl / instagramMediaId, push or bulk-push) the brand stays the identity and the creator is named as the partner. '
  + 'Refused with a Facebook postId or reuseAdId, and single push refuses partner fields outside the Instagram post path. '
  + 'With creatorOwnedPost:true (or partnershipAdCode) a post the CREATOR owns runs with the creator as identity and the brand as sponsor. '
  + "The creator must have approved the brand's partnership ad permission. The engine reads the creative back and creates no ad if Meta did not store the partnership.";
const PARTNER_PAGE_ID_DESC = "Partnership ad (Meta's Paid partnership label): numeric Facebook Page id of the CREATOR partner, never the brand's own page. "
  + 'Optional when partnerInstagramUserId is given; a creator with no Page is delivered on Instagram only.' + PARTNER_SCOPE_DESC;
const PARTNER_IG_USER_ID_DESC = "Partnership ad: numeric Instagram user id of the CREATOR partner, never the brand's own account. "
  + 'May be passed alone (Instagram-only creator) or with partnerPageId.' + PARTNER_SCOPE_DESC;
const PARTNER_AD_FORMAT_DESC = 'Partnership ad: branded_content.ad_format. 1 = show creator and brand, 2 = show only the primary identity '
  + '(the creator on uploaded media, the brand on its own Instagram post), 3 = let Meta choose (default). Only with partnerPageId / partnerInstagramUserId.';
const BULK_AD_PARTNER_DESC = 'Per-ad partner, existing Instagram post ads only (instagramPostUrl / instagramMediaId): overrides the push-level partner for this ad; '
  + 'refused on any other ad. ';
const PARTNER_ID_MSG = 'partner ids must be numeric Meta ids';
// Creator-owned post partnership (2026-12-08, autocmo-core
// meta_partner_creator_post.go). Keys equal the Go json tags creatorOwnedPost
// / partnershipAdCode on Command and BulkAd (Rule 23).
const CREATOR_OWNED_POST_DESC = "Opt in to run a post the CREATOR owns (instagramMediaId / instagramPostUrl of the creator's post, or partnershipAdCode) as a partnership ad: "
  + 'the creator is the identity, the brand page and brand Instagram are the sponsor. Requires partnerInstagramUserId (the creator). '
  + 'Without this flag a post owned by another account is refused. The engine reads the creative back and deletes it, creating no ad, unless Meta stored exactly that shape. '
  + 'Find eligible creator media with meta_audit partnership-eligible.';
const PARTNERSHIP_AD_CODE_DESC = "Partnership ad code the creator generated for their post (Instagram: Partnership ad code). Runs the creator's post as a partnership ad "
  + 'without a media id; implies creatorOwnedPost. Requires partnerInstagramUserId. Never pass with instagramMediaId or instagramPostUrl. Treat the code like a secret: do not echo it.';

// App install pushes (2026-12-06, autocmo-core meta_app_promotion.go). Read by
// Command.AppID / Command.AppStoreURL; the spellings appId / appStoreUrl are
// pinned by TestMetaBulkPushWireTagsMatchMCPSchema in autocmo-core. Shared by
// meta_launch_test_batch here and meta_ads in mcp-tools.js. No new gating: an
// app push is an ordinary meta-bulk-push and takes the same spend card.
// Host pin only; the engine (autocmo-core meta_app_promotion.go) does the exact shape check,
// port / credential / fragment refusal and the store id match.
const APP_STORE_URL_RE = /^https:\/\/(apps\.apple\.com|play\.google\.com)\//;
const APP_STORE_URL_MSG = 'appStoreUrl must be an https://apps.apple.com/ or https://play.google.com/ store link';
const BULK_PUSH_APP_ID_DESC = 'Run an APP INSTALL push for this Meta app id. Find it with meta_audit list-apps (only apps listed there can be advertised from this ad account). '
  + 'Requires appStoreUrl (both or neither), sharedAdSet:true and an explicit adSetName. Creates an app install campaign (OUTCOME_APP_PROMOTION, PAUSED) with an APP_INSTALLS ad set, or reuses an existing one of that kind for the same app. '
  + 'Only existing Instagram post ads (ads[].instagramPostUrl / instagramMediaId) are supported, all in one shared ad set. ctaType must be omitted or INSTALL_MOBILE_APP.';
const BULK_PUSH_APP_STORE_URL_DESC = 'Required with appId: the app\'s store link, exactly https://apps.apple.com/.../id<digits> or https://play.google.com/store/apps/details?id=<package> (no other host). '
  + 'Must match the store listing registered for the app (see meta_audit list-apps). A vanity redirect such as brand.com/app is refused, and so is a store link on a traffic campaign. '
  + 'adLink / ads[].link must be omitted or equal this URL.';

// REGRESSION GUARD (2026-10-05, google-budget-force, Hard-Won Rules 23 + 25):
// the engine's spend-anomaly guard (checkSpendAnomaly in
// autocmo-core/spend_pause.go) refuses a large single-action budget jump and
// tells the caller to "pass force=true to override". Live hit: a google_ads
// budget change was refused this way, and the remediation was
// unreachable because google_ads did not declare `force`, so defineTool's
// strict check rejected it as an unknown field. Every MCP tool whose engine
// action can reach that guard declares this exact key (Go json tag "force" on
// Command.Force), and runBinary copies it into --cmd verbatim. Locked by
// app/mcp-spend-force-reachability.test.js. `force` never touches the host
// approval card: spend actions card regardless (see handleToolApproval).
const SPEND_GUARD_FORCE_DESC = 'Override an engine spend guard whose refusal explicitly says "pass force=true" '
  + '(the spend-anomaly guard on a large single-action budget jump, the monthly-cap projection, the landing-page grade gate, the push quality gates). '
  + 'Only set true AFTER that refusal was shown to the user and the user explicitly confirmed the large budget jump is intentional. Never set it on a first attempt. '
  + 'It ALSO bypasses the ad quality gates (forbidden brand words, unverified stats, landing grade), so never set it to get past a copy or creative refusal: fix the ad instead. '
  + 'It does not skip the approval card (which flags the override), the spend-pause flag, or the daily budget cap, and every forced override is logged.';

function firstLine(text) {
  if (!text || typeof text !== 'string') return '';
  const idx = text.indexOf('\n');
  return idx === -1 ? text.trim().slice(0, 200) : text.slice(0, idx).trim().slice(0, 200);
}

// REGRESSION GUARD (2026-05-10, D003): opts.nextSuggested + opts.errorNextAction
// thread breadcrumbs into the universal envelope so the agent has a concrete
// follow-up after the tool fires (success) or fails (e.g. budget-cap rejection).
function toEnvelope(result, opts = {}) {
  if (result && result.error) {
    const err = errors.classifyOrFallback(result.text || result.error || '');
    if (opts.errorNextAction && !err.next_action) {
      err.next_action = opts.errorNextAction;
    }
    return envelope.fail(err);
  }
  const text = (result && result.text) || '';
  const data = Object.assign({ summary: firstLine(text) || 'Done.', text }, opts.data || {});
  return envelope.ok({ data, nextSuggested: opts.nextSuggested });
}

function validationEnvelope(message, data) {
  return envelope.fail(errors.makeError('INVALID_INPUT', {
    message,
    next_action: 'Fix the inputs and retry.',
  }), { data });
}

/**
 * Build the Meta intent-tool registrations.
 *
 * @param {object} args
 * @param {Function} args.tool - SDK tool() factory
 * @param {object} args.z - Zod module
 * @param {object} args.ctx - MCP ctx (runBinary callable via args.runBinary)
 * @param {Function} args.defineTool - defineTool wrapper
 * @param {Function} args.runBinary - runBinary(ctx, action, args, opts)
 * @param {Function} args.validateBudget - budget guard
 * @returns {Array} - tool registrations
 */
function buildMetaIntentTools({ tool, z, ctx, defineTool, runBinary, validateBudget }) {
  const tools = [];
  // Mirror of app/preload.js BRAND_RE + main.js assertBrandSafe(). MCP calls
  // bypass the renderer's preload validation, so every brand input is bound
  // to this regex at the zod layer. See the matching comment in mcp-tools.js.
  const brandSchema = z.string().regex(/^[a-z0-9_-]{1,100}$/i, 'invalid brand');

  // Shared: every spend-triggering intent tool runs the cents-detection guard
  // before hitting runBinary. Defense-in-depth over the binary's own cap.
  const guardBudget = (args) => {
    const e = validateBudget(ctx, args, 'Meta');
    return e ? validationEnvelope(e) : null;
  };

  // ── meta_setup_account ────────────────────────────────────────────
  //
  // Discover the Meta ad account, page, and pixel IDs for this brand and
  // auto-persist them. Safe to re-run — the binary no-ops if already set.
  tools.push(defineTool({
    name: 'meta_setup_account',
    description: 'Connect a brand to Meta by discovering the ad account, Page, and Pixel IDs and persisting them into the brand config. Re-runnable — idempotent.',
    destructive: false,
    idempotent: true,
    costImpact: 'none',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    input: {
      brand: brandSchema.describe('Brand name'),
      // Pins (2026-11-27): without them discovery picks the ad account by
      // brand name and, when nothing matches, the FIRST active account on the
      // token, which bound lalaandleo and nourishkings to another brand's
      // account. The engine refuses a pin the token cannot see.
      adAccountId: z.string().optional().describe('Use exactly this Meta ad account (act_XXXXXXXXX) instead of matching by brand name. The pixel lookup runs against it. Must be visible to the connected Meta user. Pass ONLY an id the user named in this conversation; never choose one on the user\'s behalf.'),
      pageId: z.string().optional().describe('Use exactly this Facebook Page id instead of ranking pages. Its linked Instagram account id is reported too. Must be a page the connected Meta user manages.'),
    },
    handler: async (args) => {
      const result = await runBinary(ctx, 'meta-discover', args);
      // Auto-persist discovered IDs + display names (the binary prints JSON
      // for us to parse).
      //
      // REGRESSION GUARD (2026-11-27 lalaandleo / nourishkings, 2026-12
      // motion, wrong-ad-account-bound): persist ONLY through
      // planMetaDiscoverPersist (meta-discover-persist.js). An unmatched or
      // ambiguous account is refused, nothing is written, and the caller gets
      // the visible accounts plus the exact adAccountId call to make. This
      // path used to save whatever account the engine guessed.
      if (!result.error && result.text) {
        const discovered = parseMetaDiscoverOutput(result.text);
        if (discovered) {
          // via 'mcp': a passed adAccountId is audited as
          // "assistant-explicit-id" (metaAdAccountSource), never "user-choice".
          const plan = planMetaDiscoverPersist(discovered, { via: 'mcp' });
          if (!plan.persist) {
            if (args.brand && plan.pendingUpdates) {
              try { ctx.writeBrandTokens(args.brand, plan.pendingUpdates); } catch (e) { console.error('[meta_setup_account] pending marker:', e.message); }
            }
            return validationEnvelope(mcpAccountChoiceMessage(args.brand, plan), { needsAccountChoice: true, accountChoiceReason: plan.reason, accounts: plan.accounts });
          }
          try {
            ctx.writeBrandTokens(args.brand, plan.updates);
          } catch (e) {
            console.error('[meta_setup_account] auto-persist failed:', e.message);
          }
        }
      }
      return toEnvelope(result, {
        nextSuggested: ['meta_audit', 'meta_review_performance'],
      });
    },
  }, tool, z, ctx));

  // ── meta_review_performance ───────────────────────────────────────
  tools.push(defineTool({
    name: 'meta_review_performance',
    description: 'Read Meta ad performance at campaign, ad-set, AND ad granularity — spend, CTR, ROAS, CPC, purchases. One pull returns pre-aggregated campaign_summary + adset_summary rollups plus the raw ad-level array, so you can quote any tier without summing rows yourself. Use adset_summary for budget decisions (ad set is the meaningful-volume unit). For trend-shaped questions ("daily ROAS this week", "how does today compare to the weekly average") pass granularity:"daily" — the response then also carries daily_series, an account-level per-day array (date, spend, impressions, clicks, ctr, purchases, purchase_value, roas), so one call answers the trend without N pulls and manual diffs. App promotion campaigns also report app_installs, cost_per_install and app_registrations on each ad, ad-set and campaign row, plus account-level app_install_totals (iOS SKAdNetwork installs arrive late, so recent days undercount). Read-only; does not change campaigns.',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    input: {
      brand: brandSchema.describe('Brand name'),
      batchCount: z.coerce.number().int().optional().describe('Days of data (-1=today, 7=last week, 30=last month). Ignored when startDate + endDate are set.'),
      // REGRESSION GUARD (2026-09-21, Hard-Won Rule 23): meta-insights resolves
      // an exact window through metaResolveInsightsWindow (autocmo-core/meta.go),
      // but these two keys were never declared here, so defineTool's strict check
      // refused an exact Sun-Fri pull with "unknown field(s)" and the caller had
      // to reconstruct the window by subtracting trailing pulls. Same gap, same
      // fix as meta_audit attribution-compare on 2026-08-24.
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Exact window start, YYYY-MM-DD. Give BOTH startDate and endDate or neither. Takes precedence over batchCount. Use for an exact calendar window, e.g. a Sun-Sat reporting week.'),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Exact window end, YYYY-MM-DD, INCLUSIVE. Must be yesterday or earlier: same-day Meta insights are still moving.'),
      granularity: z.enum(['summary', 'daily']).optional().describe('daily = also return daily_series, one account-level row per day in the window (Meta time_increment=1). Default: summary only.'),
      sortBy: z.string().optional().describe('Sort by: spend, roas, ctr, clicks, impressions, cpc, purchases'),
      sortOrder: z.enum(['asc', 'desc']).optional().describe('Sort order (default: desc)'),
      limit: z.number().optional().describe('Max results (e.g. 5 for top 5)'),
    },
    handler: async (args) => {
      // Half a window is never a window. The engine refuses it too; refusing
      // here saves a binary spawn and a rate-limit slot.
      if (Boolean(args.startDate) !== Boolean(args.endDate)) {
        return validationEnvelope('To pull an exact window, give BOTH startDate and endDate (YYYY-MM-DD). For a trailing window, leave both out and use batchCount.');
      }
      if (args.startDate && args.endDate < args.startDate) {
        return validationEnvelope(`endDate ${args.endDate} is before startDate ${args.startDate}. Swap them.`);
      }
      return toEnvelope(await runBinary(ctx, 'meta-insights', args));
    },
  }, tool, z, ctx));

  // ── meta_tofu (top-of-funnel analyzer) ─────────────────────────────
  tools.push(defineTool({
    name: 'meta_tofu',
    description: 'Rank Meta ads by how much TOP-OF-FUNNEL (new-customer acquisition) work they do, by joining two per-ad signals: CPMr (= spend/reach*1000, the cost to reach 1,000 DISTINCT people, a pure-Meta fresh-reach metric) and NVP (new-customer percentage = new-customer orders / all attributed orders, from Triple Whale pixel attribution, joined on the native ad_id). Each ad row returns spend, reach, frequency, cpm, cpmr, and — when Triple Whale is connected — nvp, newCustomerOrders, ncCac (spend/new customers), ncPer1kReach, plus a transparent 0-100 tofuScore blending new-customer VOLUME (0.45), NEWNESS share (0.35), and fresh-reach EFFICIENCY (0.20). Sorted by tofuScore desc; pass sortBy for cpmr/nvp/nccac/ncOrders/reach/frequency/ncPer1kReach. If Triple Whale is unreachable it returns the CPMr/frequency ranking alone and sets newCustomerDataAvailable:false. Read-only; changes nothing. Meta ad_id === Triple Whale ad_id, so the newness join is exact. Use to answer "which creatives are prospecting engines vs coasting on returning buyers".',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    input: {
      brand: brandSchema.describe('Brand name'),
      batchCount: z.coerce.number().int().optional().describe('Trailing days ending yesterday (default 7). Ignored when startDate+endDate are given.'),
      startDate: z.string().optional().describe('Exact window start YYYY-MM-DD (pass with endDate). Both halves — Meta CPMr and TW NVP — use this identical window.'),
      endDate: z.string().optional().describe('Exact window end YYYY-MM-DD (inclusive; pass with startDate).'),
      attributionModel: z.string().optional().describe('Triple Whale attribution model for NVP: "triple" (default), "last-touch", "first-touch", "linear", "linear paid", or a verbatim TW model name.'),
      attributionWindow: z.enum(['7_days', '14_days', '28_days', 'lifetime']).optional().describe('Pixel attribution window for NVP (default 7_days). Bounded windows avoid lifetime over-crediting.'),
      sortBy: z.string().optional().describe('tofuScore (default) | cpmr | nvp | nccac | ncOrders | reach | frequency | ncPer1kReach'),
      sortOrder: z.enum(['asc', 'desc']).optional().describe('Sort order (default: desc)'),
      limit: z.number().optional().describe('Max ads to return (e.g. 10 for the top 10).'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'meta-tofu', args)),
  }, tool, z, ctx));

  // ── meta_launch_test_ad ───────────────────────────────────────────
  tools.push(defineTool({
    name: 'meta_launch_test_ad',
    description: 'Launch a single Meta test ad (image OR video). Spends money immediately once the platform approves. Idempotent by idempotencyKey — retrying with the same key is safe.',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      adImagePath: z.string().optional().describe('Absolute path to the ad image'),
      adVideoPath: z.string().optional().describe('Absolute path to the ad video'),
      // Optional at the schema level ONLY so an Instagram existing-post ad
      // (whose copy is the post's own caption) can omit them; the handler
      // still requires both for every other creative source.
      adHeadline: z.string().optional().describe('Ad headline text. Required unless instagramPostUrl / instagramMediaId is set.'),
      adBody: z.string().optional().describe('Ad primary text / body. Required unless instagramPostUrl / instagramMediaId is set.'),
      // REGRESSION GUARD (2026-08-07, dropped-description incident): the third
      // Meta copy slot. Read by the engine, declared nowhere, so zod stripped
      // it and authored descriptions were silently discarded. See
      // metaLinkDescription in autocmo-core/meta.go.
      adDescription: z.string().optional().describe('Ad DESCRIPTION — the third Meta copy slot, rendered under the headline. Distinct copy from adHeadline: an offer, a spec, or a provenance line ("Free Garden Candle ($56 value) with $120 purchase", "10.5 oz, 60-70 hour burn", "Made in Brooklyn, NY"). Omit and a video ad reuses the headline (its historical behavior) while an image ad carries no description at all.'),
      ctaType: z.string().optional().describe("Call-to-action BUTTON VERB for this push, e.g. 'SHOP_NOW', 'LEARN_MORE', 'GET_OFFER'. "
        + 'Overrides the brand-wide defaultCTA for this one call only, so a batch can pin its own verb without retargeting every future push. '
        + 'Case-insensitive. An unrecognized verb is refused with the valid list rather than sent to Meta, which returns an opaque 400 for a bad verb.'),
      adLink: z.string().describe('Destination URL'),
      dailyBudget: z.number().describe('Daily budget in DOLLARS (not cents). Pass 10 for $10/day.'),
      publishPageId: z.string().optional().describe('Publish this ad from a second brand or retail Facebook page on the same ad account instead of the configured brand page. Numeric page id, verified publishable by the engine (refused otherwise). Not a partnership ad. See meta_launch_test_batch.'),
      publishInstagramId: z.string().optional().describe('Instagram user id to publish from alongside publishPageId. Omit it and the ad carries no Instagram identity (never the brand Instagram).'),
      campaignId: z.string().optional().describe('Target campaign ID. When set, the ad lands in this exact campaign. Wins over campaignName.'),
      campaignName: z.string().optional().describe('Target campaign name. Looked up via metaFindCampaign — fails if not found. Use campaignId for stricter routing.'),
      adFormat: z.enum(['single', 'carousel', 'collection']).optional().describe('Ad format (default: single)'),
      carouselCards: z.array(z.object({
        imagePath: z.string().optional(),
        videoPath: z.string().optional(),
        headline: z.string().optional(),
        description: z.string().optional(),
        link: z.string().optional(),
      })).optional().describe('Carousel card data (2–10 cards)'),
      postId: z.string().optional().describe('Existing Meta post ID to reuse as creative (preserves social proof)'),
      force: z.boolean().optional().describe(SPEND_GUARD_FORCE_DESC),
      // Instagram existing-post ads (meta_instagram_post.go). Keys equal the Go
      // json tags on Command in autocmo-core/main.go (Rule 23).
      instagramPostUrl: z.string().optional().describe('Run an EXISTING organic Instagram post or Reel as the ad, keeping its likes and comments. A post or reel link (instagram.com/p/<code>, /reel/<code>, /tv/<code>) or a bare shortcode, resolved against the brand Instagram account. Refused if another account owns the post, it is a Story, or Meta reports it ineligible to boost. Requires adName plus targetAdSetId or adSetName. Verify first with meta_audit resolve-instagram-post.'),
      instagramMediaId: z.string().regex(META_NUMERIC_ID, IG_MEDIA_ID_MSG).optional().describe('Numeric Graph media id of an existing Instagram post; alternative to instagramPostUrl (pass exactly one). NOT the number inside an instagram.com URL, which Meta rejects.'),
      instagramMediaType: z.enum(INSTAGRAM_MEDIA_TYPES).optional().describe(INSTAGRAM_MEDIA_TYPE_DESC),
      adName: z.string().optional().describe('Explicit ad name. Required with instagramPostUrl / instagramMediaId.'),
      targetAdSetId: z.string().optional().describe('Instagram post ads only: add the ad to this EXISTING ad set; its budget and targeting are untouched and dailyBudget is not applied. Get ids from meta_audit list-adsets.'),
      adSetName: z.string().optional().describe('Instagram post ads only: explicit name of the ad set to create (or reuse when one with this name already exists in the campaign) at dailyBudget.'),
      // Partnership on the brand's existing Instagram post (single push reads
      // Command.PartnerPageID / PartnerInstagramUserID / PartnerAdFormat only
      // on that path and refuses them anywhere else).
      partnerPageId: z.string().regex(META_NUMERIC_ID, PARTNER_ID_MSG).optional().describe('Instagram post ads only. ' + PARTNER_PAGE_ID_DESC),
      partnerInstagramUserId: z.string().regex(META_NUMERIC_ID, PARTNER_ID_MSG).optional().describe('Instagram post ads only. ' + PARTNER_IG_USER_ID_DESC),
      partnerAdFormat: z.number().int().optional().describe('Instagram post ads only. ' + PARTNER_AD_FORMAT_DESC),
      creatorOwnedPost: z.boolean().optional().describe(CREATOR_OWNED_POST_DESC),
      partnershipAdCode: z.string().optional().describe(PARTNERSHIP_AD_CODE_DESC),
    },
    handler: async (args) => {
      const budgetErr = guardBudget(args);
      if (budgetErr) return budgetErr;
      const igPost = !!(args.instagramPostUrl || args.instagramMediaId || args.partnershipAdCode);
      if (!args.adImagePath && !args.adVideoPath && !args.postId && !args.carouselCards && !igPost) {
        return validationEnvelope('Provide adImagePath, adVideoPath, postId, instagramPostUrl, instagramMediaId, or carouselCards. One is required.');
      }
      if (!igPost && (!args.adHeadline || !args.adBody)) {
        return validationEnvelope('adHeadline and adBody are required unless the ad runs an existing Instagram post.');
      }
      if (igPost && !args.adName) {
        return validationEnvelope('An Instagram post ad needs an explicit adName.');
      }
      if (igPost && !args.targetAdSetId && !args.adSetName) {
        return validationEnvelope('An Instagram post ad needs targetAdSetId (existing ad set) or adSetName (ad set to create).');
      }
      return toEnvelope(await runBinary(ctx, 'meta-push', args), {
        nextSuggested: ['meta_review_performance'],
        errorNextAction: 'Check budget context via dashboard',
      });
    },
  }, tool, z, ctx));

  // ── meta_launch_test_batch ────────────────────────────────────────
  //
  // Preview-gated at >= 5 ads. Fires real spend — every ad in the batch
  // gets its own ad set with dailyBudget.
  tools.push(defineTool({
    name: 'meta_launch_test_batch',
    description: 'Launch a batch of Meta test ads (up to 50). By default each ad gets its own ad set and daily budget; with sharedAdSet:true every ad goes into ONE ad set whose budget is the top-level dailyBudget (required when that ad set is new). Preview-gated at 5+ ads — the first call with {preview: true} returns a confirm_token that must be passed back to execute.',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: true,
    blastRadius: (args) => {
      const r = DEFAULT_POLICIES.bulkLaunch(args || {});
      r.reason = r.required
        ? `Launching ${r.count} ads at once fires real spend across all of them — confirm before executing.`
        : null;
      return r;
    },
    // REGRESSION GUARD (2026-07-25, unreachable-engine-params incident):
    // this tool routes to the SAME 'meta-bulk-push' engine action as the
    // legacy meta_ads multiplexer, so every Command/BulkAd field the engine
    // reads on that path has to be declared HERE too, because zod strips unknown
    // keys, and this is the surface new agent code is steered to. Keep the
    // key set in sync with meta_ads in mcp-tools.js; both are locked by
    // app/mcp-meta-param-reachability.test.js.
    input: {
      brand: brandSchema.describe('Brand name'),
      ads: z.array(z.object({
        imagePath: z.string().optional(),
        videoPath: z.string().optional(),
        headline: z.string().optional(),
        body: z.string().optional(),
        // Third Meta copy slot — see the 2026-08-07 guard on adDescription below.
        description: z.string().optional(),
        link: z.string().optional(),
        dailyBudget: z.number().optional(),
        hookStyle: z.string().optional(),
        postId: z.string().optional(),
        name: z.string().optional(),
        // Placement pairing (meta_placement_portrait.go): imagePath is the 1x1;
        // portraitImagePath a 4x5 for feeds; verticalImagePath a 9x16 for Stories/Reels.
        // Shared-ad-set mode only.
        verticalImagePath: z.string().optional(),
        portraitImagePath: z.string().optional(),
        // Pre-uploaded video and winner-creative reuse. See the 2026-09-29 guard
        // on META_NUMERIC_ID above. Per-ad languages and youtubeVideoId are
        // deliberately NOT declared: see BULK_AD_EXEMPT_KEYS in
        // mcp-meta-param-reachability.test.js.
        videoId: z.string().regex(META_NUMERIC_ID, 'videoId must be a numeric Meta video id').optional().describe(BULK_AD_VIDEO_ID_DESC),
        reuseAdId: z.string().regex(META_NUMERIC_ID, 'reuseAdId must be a numeric Meta ad id').optional().describe(BULK_AD_REUSE_AD_ID_DESC),
        // Existing organic Instagram post as the ad (meta_instagram_post.go).
        // Needs name, sharedAdSet:true and targetAdSetId or adSetName.
        instagramMediaId: z.string().regex(META_NUMERIC_ID, IG_MEDIA_ID_MSG).optional(),
        instagramMediaType: z.enum(INSTAGRAM_MEDIA_TYPES).optional().describe(INSTAGRAM_MEDIA_TYPE_DESC),
        instagramPostUrl: z.string().optional(),
        // Per-ad partnership on an existing Instagram post (BulkAd
        // PartnerPageID / PartnerInstagramUserID / PartnerAdFormat). Undeclared,
        // zod stripped them and a per-ad partner request ran as a plain ad.
        partnerPageId: z.string().regex(META_NUMERIC_ID, PARTNER_ID_MSG).optional().describe(BULK_AD_PARTNER_DESC + PARTNER_PAGE_ID_DESC),
        partnerInstagramUserId: z.string().regex(META_NUMERIC_ID, PARTNER_ID_MSG).optional().describe(BULK_AD_PARTNER_DESC + PARTNER_IG_USER_ID_DESC),
        partnerAdFormat: z.number().int().optional().describe(BULK_AD_PARTNER_DESC + PARTNER_AD_FORMAT_DESC),
        // Creator-owned post partnership (BulkAd CreatorOwnedPost /
        // PartnershipAdCode, meta_partner_creator_post.go).
        creatorOwnedPost: z.boolean().optional().describe(CREATOR_OWNED_POST_DESC),
        partnershipAdCode: z.string().optional().describe(PARTNERSHIP_AD_CODE_DESC),
      })).describe('Array of ads (up to 50). An ad with instagramPostUrl (post or Reel link, or bare shortcode) or instagramMediaId (numeric Graph media id) runs that EXISTING organic Instagram post as the ad, keeping its likes and comments; it needs an explicit name, sharedAdSet:true and targetAdSetId or adSetName, and carries no imagePath/videoPath/postId. Each ad accepts an optional `name`, the explicit ad name in Ads Manager. Omit it and the ad is auto-named, which makes a batch reusing several distinct posts impossible to tell apart in reporting. `description` is the third Meta copy slot (under the headline), separate copy from `headline`: an offer or spec line. It falls back to the batch-wide adDescription, then to each creative shape\'s historical default.'),
      campaignId: z.string().optional().describe('Target campaign ID. When set, all ads land in this exact campaign. Wins over campaignName.'),
      campaignName: z.string().optional().describe('Target campaign name, looked up via metaFindCampaign. Fails if not found rather than auto-creating, so the user knows their pick wasn\'t honored. Pass createCampaignIfMissing:true to create it instead. Use campaignId for stricter routing.'),
      createCampaignIfMissing: z.boolean().optional().describe('When campaignName names a campaign that does not exist, create it (objective from the brand config; ABO unless campaignBudgetMode says otherwise) instead of failing. Off by default so a typo\'d campaignName errors instead of minting a junk campaign. New campaigns are always created PAUSED.'),
      // Rule 23 reachability: both fields are copied through runBinary into
      // the --cmd JSON and read by Command.CampaignBudgetMode /
      // Command.CampaignDailyBudget (see metaCreateCampaign in meta.go).
      campaignBudgetMode: z.string().optional().describe('Budget mode for a campaign created by createCampaignIfMissing. \'cbo\' puts the daily budget on the CAMPAIGN - Meta then DISCARDS ad-set budgets, so do NOT also pass dailyBudget (the engine hard-errors on that combination). Omitted or anything else means ABO, with the budget on the ad set.'),
      // REGRESSION GUARD (2026-09-28, Benebone Walmart / Welovedogs, amends Rule 22):
      // per-push publishing identity for multi-identity accounts. Read by
      // Command.PublishPageID / PublishInstagramID (meta_publish_identity.go).
      publishPageId: z.string().optional().describe("meta-push / bulk-push only: publish THIS push from a second brand or retail Facebook page on the same ad account (e.g. a retailer page), instead of the configured brand page. Numeric page id. The engine verifies the page is publishable by the ad account (promote_pages or the token's pages) and refuses otherwise; the override is logged naming both pages and applies to this push only. Not a partnership ad: no Paid-partnership label. Mutually exclusive with partnerPageId, postId and reuseAdId."),
      publishInstagramId: z.string().optional().describe("Instagram user id to publish from alongside publishPageId. Numeric. Omit it and the ads carry NO Instagram identity (the brand Instagram is never used as a fallback). Requires publishPageId."),
      partnerPageId: z.string().optional().describe(PARTNER_PAGE_ID_DESC),
      partnerInstagramUserId: z.string().optional().describe(PARTNER_IG_USER_ID_DESC),
      partnerAdFormat: z.number().int().optional().describe(PARTNER_AD_FORMAT_DESC),
      creatorOwnedPost: z.boolean().optional().describe(CREATOR_OWNED_POST_DESC),
      campaignDailyBudget: z.number().optional().describe('Campaign-level daily budget in DOLLARS. Read only under campaignBudgetMode \'cbo\', where it is the real spend governor and is validated against maxDailyAdBudget - an over-cap value is refused, never silently clamped.'),
      // REGRESSION GUARD (2026-10-08, bulkpush-shared-adset-budget, Rules 1 + 23 + 25):
      // the top-level budget was never declared here, so zod stripped it and a
      // NEW shared ad set was silently created at the engine's $5 default (live
      // Forever 21 push needed $50). Read by Command.DailyBudget in
      // runMetaBulkPush; validated by validateBudget below and by the engine's
      // validateDailyBudget on the final number. The engine now refuses a new
      // shared ad set without it (meta_shared_adset_budget.go).
      dailyBudget: z.number().optional().describe('Daily budget in DOLLARS (not cents): pass 50 for $50/day. With sharedAdSet:true this is the budget of the ONE ad set the batch creates, and it is REQUIRED for a new shared ad set (the engine refuses rather than default to $5). Not needed with targetAdSetId (existing ad set, budget untouched) or campaignBudgetMode "cbo". Without sharedAdSet it is the batch-wide default for ads that set no ads[].dailyBudget.'),
      sharedAdSet: z.boolean().optional().describe('Put EVERY ad in ONE ad set carrying the full dailyBudget, instead of the default one-ad-set-per-ad (ABO) split. Use for cold creative testing where Meta should concentrate budget on the best creatives rather than force an equal per-ad share.'),
      adSetName: z.string().optional().describe('Shared-ad-set mode only: explicit name for the ad set that gets created. Empty = auto-named.'),
      targetAdSetId: z.string().optional().describe('Shared-ad-set mode only: add every ad to this EXISTING ad set instead of creating a new one. '
        + "The ad set's budget, targeting and schedule are left untouched - this only adds creative to a batch that is already running. "
        + 'Requires sharedAdSet:true. Get ids from meta_audit list-adsets.'),
      // REGRESSION GUARD (2026-08-07, dropped-description incident): batch-wide
      // default for the third Meta copy slot, overridden per ad by
      // ads[].description. Read by runMetaBulkPush; declared nowhere until now.
      adDescription: z.string().optional().describe('Batch-wide DESCRIPTION — the third Meta copy slot, rendered under the headline. Distinct copy from the headline: an offer, a spec, or a provenance line. A per-ad ads[].description wins over it. Omit and video ads reuse the headline (their historical behavior) while image ads carry no description at all.'),
      ctaType: z.string().optional().describe("Call-to-action BUTTON VERB for this push, e.g. 'SHOP_NOW', 'LEARN_MORE', 'GET_OFFER'. "
        + 'Overrides the brand-wide defaultCTA for this one call only, so a batch can pin its own verb without retargeting every future push. '
        + 'Case-insensitive. An unrecognized verb is refused with the valid list rather than sent to Meta, which returns an opaque 400 for a bad verb.'),
      languages: z.array(z.string()).optional().describe('ISO 639-1 codes for multi-language variants (e.g. ["es","fr","de"])'),
      appId: z.string().regex(META_NUMERIC_ID, 'appId must be a numeric Meta app id').optional().describe(BULK_PUSH_APP_ID_DESC),
      appStoreUrl: z.string().regex(APP_STORE_URL_RE, APP_STORE_URL_MSG).optional().describe(BULK_PUSH_APP_STORE_URL_DESC),
      force: z.boolean().optional().describe(SPEND_GUARD_FORCE_DESC),
    },
    handler: async (args) => {
      const budgetErr = guardBudget(args);
      if (budgetErr) return budgetErr;
      if (!Array.isArray(args.ads) || args.ads.length === 0) {
        return validationEnvelope('meta_launch_test_batch requires a non-empty `ads` array.');
      }
      return toEnvelope(await runBinary(ctx, 'meta-bulk-push', args), {
        nextSuggested: ['meta_review_performance'],
        errorNextAction: 'Check budget context via dashboard',
      });
    },
  }, tool, z, ctx));

  // ── meta_scale_winner ─────────────────────────────────────────────
  //
  // Clone a winning ad into a higher-budget Look-Alike-Clone (LAC) campaign.
  // Preview-gated when the new budget is a ≥2× or ≤0.25× swing versus the
  // source's daily budget. The binary computes the derived budget via
  // scaling → validateDailyBudget ALWAYS runs on the final derived number.
  tools.push(defineTool({
    name: 'meta_scale_winner',
    description: 'Scale a winning Meta ad by cloning it into a new ad set at a higher budget. Preview-gated on any large budget swing (≥2× or ≤0.25×).',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: true,
    blastRadius: (args) => {
      const prev = typeof args.previousBudget === 'number' ? args.previousBudget : null;
      const r = DEFAULT_POLICIES.budgetChange(args, prev);
      if (r.required) {
        r.reason = `Scaling to $${args.dailyBudget}/day from $${prev}/day is a ${(args.dailyBudget / prev).toFixed(1)}× swing — confirm first.`;
      }
      return r;
    },
    input: {
      brand: brandSchema.describe('Brand name'),
      adId: z.string().describe('Source ad ID to scale from'),
      dailyBudget: z.number().describe('New daily budget in DOLLARS'),
      previousBudget: z.number().optional().describe('Original daily budget — required for blast-radius math. If omitted, preview gate is skipped.'),
      campaignName: z.string().optional(),
      force: z.boolean().optional().describe(SPEND_GUARD_FORCE_DESC),
    },
    handler: async (args) => {
      const budgetErr = guardBudget(args);
      if (budgetErr) return budgetErr;
      // REGRESSION GUARD (2026-05-03, scale_winner-routes-to-warmup incident):
      // pre-fix this routed to 'meta-warmup' which is the API-permissions
      // ladder action (~50 GET endpoints, no spend changes). Users clicking
      // "scale this winner" got back "✓ Meta API Warmup" output and zero
      // ads scaled — silent no-op on a costImpact:'spend' tool. The
      // correct action is 'meta-duplicate' which clones the source ad
      // into a new ad set at the supplied dailyBudget.
      return toEnvelope(await runBinary(ctx, 'meta-duplicate', args), {
        errorNextAction: 'Check budget context via dashboard',
      });
    },
  }, tool, z, ctx));

  // ── meta_set_advantage_audience ───────────────────────────────────
  //
  // REGRESSION GUARD (2026-08-03, Rule 23): the engine action
  // meta-set-advantage-audience shipped in merlin-core #327 with NO MCP route.
  // The capability existed, nothing could call it, and nothing failed — caught
  // only by the reachability test during the v1.36.0 release run. Exposed here
  // rather than exempted, because it is genuinely useful on its own.
  //
  // Toggles Meta's Advantage+ audience expansion on an ad set. It does not
  // create spend, but it does change who a live ad set delivers to, so it is
  // destructive and carded rather than auto-approved.
  tools.push(defineTool({
    name: 'meta_set_advantage_audience',
    description: 'Turn Meta Advantage+ audience expansion on or off for an ad set. Expansion lets Meta deliver beyond your defined targeting when it predicts better results, so switching it changes who sees a live ad set. Use when the user says "turn on advantage audience", "enable audience expansion", "stop Meta broadening my targeting", or "lock this ad set to my audience".',
    destructive: true,
    idempotent: true,
    costImpact: 'none',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: true,
    blastRadius: (args) => ({
      required: true,
      reason: `Change Advantage+ audience expansion to "${(args && args.status) || 'unset'}" on ad set ${(args && args.adId) || '(unspecified)'} — this changes who a live ad set delivers to`,
      action: 'set-advantage-audience',
    }),
    input: {
      brand: brandSchema.describe('Brand name'),
      adId: z.string().describe('The ad set ID to change.'),
      status: z.enum(['on', 'off']).describe('"on" lets Meta expand beyond your targeting; "off" holds delivery to the audience you defined.'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'meta-set-advantage-audience', args)),
  }, tool, z, ctx));

  // ── meta_pause_asset ──────────────────────────────────────────────
  //
  // Pause a single ad, ad set, or entire campaign. Preview-gated when the
  // scope is a campaign (kill-everything is never an accident).
  tools.push(defineTool({
    name: 'meta_pause_asset',
    description: 'Pause a Meta ad, ad set, or campaign. Campaign-level pause is preview-gated — it pauses every ad under the campaign at once.',
    destructive: true,
    idempotent: true,
    costImpact: 'none',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: true,
    blastRadius: (args) => {
      const r = DEFAULT_POLICIES.kill(args || {});
      r.reason = r.required
        ? `Pausing campaign ${args.campaignId} stops every ad under it. Confirm first.`
        : null;
      return r;
    },
    input: {
      brand: brandSchema.describe('Brand name'),
      adId: z.string().optional().describe('Ad ID to pause (use this OR campaignId)'),
      campaignId: z.string().optional().describe('Campaign ID to pause — every ad under it stops'),
    },
    handler: async (args) => {
      if (!args.adId && !args.campaignId) {
        return validationEnvelope('Provide adId or campaignId.');
      }
      return toEnvelope(await runBinary(ctx, 'meta-kill', args));
    },
  }, tool, z, ctx));

  // ── meta_batch_pause / meta_batch_activate ────────────────────────
  // One engine action (meta-batch-status) behind TWO tools on purpose: pausing
  // in bulk is the emergency brake and must stay frictionless, while activating
  // in bulk fires spend and must route through the approval card (Rule 19).
  // Both collapse N objects into ONE batched Graph call and return a per-object
  // result, so a partial failure is visible instead of silently truncated.
  const batchStatusInput = {
    brand: brandSchema.describe('Brand name'),
    // Bounds (non-empty, max 50) are enforced engine-side in
    // runMetaBatchStatus; not declared here because the zod surface these tools
    // are built against does not implement array .min()/.max().
    batchStatusIds: z.array(z.string()).describe('Campaign / ad set / ad ids to flip (1-50 — Meta batch cap)'),
  };
  tools.push(defineTool({
    name: 'meta_batch_pause',
    description: 'Pause MANY Meta campaigns, ad sets, or ads at once in a single batched call. Use to stop a whole campaign\'s worth of objects quickly. Returns per-object success/failure.',
    destructive: true,
    idempotent: true,
    costImpact: 'none',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    // Deliberate opt-out of the blast-radius gate, not an oversight: this is
    // the stop-spend direction, so the failure mode a preview token guards
    // against (an unintended large action) does not exist here — the
    // unintended action would be NOT pausing. It matches the "never block the
    // brake" posture that keeps kill/activate out of the pixel and page
    // reference gates (Rules 20/22), and the host-side routing agrees:
    // meta_batch_pause maps to 'audit' (READ_ONLY → auto-approve) in
    // mcp-approval-policy.js, while its spend-firing sibling
    // meta_batch_activate takes preview: true + blastRadius per Rule 19.
    preview: false,
    input: batchStatusInput,
    handler: async (args) => toEnvelope(
      await runBinary(ctx, 'meta-batch-status', { ...args, batchStatus: 'PAUSED' })),
  }, tool, z, ctx));
  tools.push(defineTool({
    name: 'meta_batch_activate',
    description: 'Activate MANY Meta campaigns, ad sets, or ads at once in a single batched call. THIS STARTS SPEND on every object listed. Returns per-object success/failure.',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: true,
    blastRadius: (args) => ({
      required: true,
      scope: 'batch',
      reason: `Activating ${(args.batchStatusIds || []).length} object(s) starts spend on all of them at once. Confirm first.`,
    }),
    input: batchStatusInput,
    handler: async (args) => toEnvelope(
      await runBinary(ctx, 'meta-batch-status', { ...args, batchStatus: 'ACTIVE' })),
  }, tool, z, ctx));

  // ── meta_activate_asset ───────────────────────────────────────────
  tools.push(defineTool({
    name: 'meta_activate_asset',
    description: 'Re-activate a paused Meta ad. Resumes spend immediately.',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      adId: z.string().describe('Ad ID to re-activate'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'meta-activate', args)),
  }, tool, z, ctx));

  // ── meta_adjust_budget ────────────────────────────────────────────
  //
  // Change the daily budget on an existing ad set. Preview-gated on any
  // ≥2× or ≤0.25× swing. The tamper-resistance test covers this exact
  // scenario (see mcp-preview.test.js).
  tools.push(defineTool({
    name: 'meta_adjust_budget',
    description: 'Change the daily budget on an existing Meta ad set. Preview-gated on large swings (≥2× or ≤0.25×) — those swings require a confirm_token.',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: true,
    blastRadius: (args) => {
      const prev = typeof args.previousBudget === 'number' ? args.previousBudget : null;
      const r = DEFAULT_POLICIES.budgetChange(args, prev);
      if (r.required) {
        r.reason = `Changing daily budget from $${prev} to $${args.dailyBudget} is a ${(args.dailyBudget / prev).toFixed(1)}× swing — confirm first.`;
      }
      return r;
    },
    input: {
      brand: brandSchema.describe('Brand name'),
      adId: z.string().describe('Target ad ID'),
      dailyBudget: z.number().describe('New daily budget in DOLLARS'),
      previousBudget: z.number().optional().describe('Previous daily budget — required for blast-radius math. If omitted, preview gate is skipped.'),
      force: z.boolean().optional().describe(SPEND_GUARD_FORCE_DESC),
    },
    handler: async (args) => {
      const budgetErr = guardBudget(args);
      if (budgetErr) return budgetErr;
      return toEnvelope(await runBinary(ctx, 'meta-budget', args));
    },
  }, tool, z, ctx));

  // ── meta_edit_audiences ───────────────────────────────────────────
  // Rewrites ONLY the custom-audience inclusion/exclusion lists on an existing
  // ad set; every other targeting key (geo, age, placements, expansion) is
  // preserved. The everyday use is exclusion hygiene on a tiered retargeting
  // ladder: each cooler tier must exclude the hotter ones so the same person
  // is not bid on twice.
  tools.push(defineTool({
    name: 'meta_edit_audiences',
    description: 'Change which custom audiences an existing Meta AD SET includes or excludes, leaving the rest of its targeting untouched. REPLACE semantics: pass the full desired list. Omit a list to leave that side alone. Use for retargeting exclusion cascades (e.g. make a 90-day visitor tier exclude the 15/30-day cart tiers and past purchasers).',
    destructive: true,
    idempotent: true,
    costImpact: 'none',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: true,
    blastRadius: (args) => {
      // Clearing exclusions is the genuinely dangerous edit: it re-exposes
      // purchasers and hotter tiers to an ad set that was deliberately
      // excluding them. Adding exclusions only ever narrows delivery.
      const clearing = Array.isArray(args.excludeAudienceIds) && args.excludeAudienceIds.length === 0;
      return clearing
        ? { required: true, scope: 'adset', reason: `Clearing ALL audience exclusions on ad set ${args.adId} re-exposes past purchasers and hotter retargeting tiers. Confirm first.` }
        : { required: false, reason: null };
    },
    input: {
      brand: brandSchema.describe('Brand name'),
      adId: z.string().describe('Target AD SET id (not an ad id)'),
      includeAudienceIds: z.array(z.string()).optional().describe('Full desired list of custom audience IDs to INCLUDE. Omit to leave inclusions unchanged; pass [] to clear.'),
      excludeAudienceIds: z.array(z.string()).optional().describe('Full desired list of custom audience IDs to EXCLUDE. Omit to leave exclusions unchanged; pass [] to clear.'),
    },
    handler: async (args) => {
      if (!args.includeAudienceIds && !args.excludeAudienceIds) {
        return validationEnvelope('Provide includeAudienceIds and/or excludeAudienceIds (replace semantics — give the full desired list).');
      }
      return toEnvelope(await runBinary(ctx, 'meta-edit-audiences', args));
    },
  }, tool, z, ctx));

  // ── meta_prepare_retargeting ──────────────────────────────────────
  tools.push(defineTool({
    name: 'meta_prepare_retargeting',
    description: 'Create a Meta retargeting audience from a source ad or campaign. Required once before meta_promote_to_retargeting can push creative into it.',
    destructive: true,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      campaignId: z.string().optional().describe('Source campaign for the audience'),
      adId: z.string().optional().describe('Source ad for the audience'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'meta-retarget', args)),
  }, tool, z, ctx));

  // ── meta_promote_to_retargeting ───────────────────────────────────
  tools.push(defineTool({
    name: 'meta_promote_to_retargeting',
    description: 'Promote an ad into the prepared retargeting audience — fires real spend immediately. Requires meta_prepare_retargeting to have run first.',
    destructive: true,
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      adId: z.string().describe('Ad to promote into the retargeting set'),
      dailyBudget: z.number().optional().describe('Daily budget for the retargeting ad set (defaults to source ad\'s budget)'),
    },
    handler: async (args) => {
      const budgetErr = guardBudget(args);
      if (budgetErr) return budgetErr;
      return toEnvelope(await runBinary(ctx, 'meta-setup-retargeting', args));
    },
  }, tool, z, ctx));

  // ── meta_dpa_setup ────────────────────────────────────────────────
  //
  // Catalog Dynamic Product Ads — the "real" retargeting surface that
  // the warm-cohort tools above DON'T cover. Takes:
  //   - catalogId (Meta product catalog id; visible in Commerce Manager URL)
  //   - productSetId (optional; auto-creates "All Products" if omitted)
  //   - includeAudienceIds[] (custom audience ids to INCLUDE in targeting)
  //   - excludeAudienceIds[] (custom audience ids to EXCLUDE — usually past
  //     purchasers so spend stays off existing customers)
  //   - frequencyCapEvents/Days (default 3/7)
  //   - attributionClickDays/ViewDays (default 7/1; tighter window e.g.
  //     1d-click for prospecting)
  //   - dpaHeadline / dpaPrimaryText / dpaDescription / dpaCallToAction
  //     (template strings supporting {{product.name}}, {{product.price}},
  //     {{product.url}}, etc — Meta substitutes per-product at delivery)
  //
  // Always creates the ad set in PAUSED status — explicit activation
  // (manually in Ads Manager OR via meta_activate_asset) gates real spend.
  // costImpact: 'spend' because activation is the spend surface, but the
  // creation step itself doesn't ship impressions.
  tools.push(defineTool({
    name: 'meta_dpa_setup',
    description: 'Catalog Dynamic Product Ad (DPA) retargeting setup — full surface (catalog/product set, custom audience include/exclude, frequency cap, attribution window override, dynamic carousel templates with {{product.*}} placeholders). Creates a PAUSED ad set; activate manually OR via meta_activate_asset to fire spend.',
    destructive: true,
    // idempotent: re-running with the same audience id arrays + product
    // set + headline templates returns a fresh ad set each time. The
    // PAUSED status guards against accidental spend; the duplication is
    // safe — orphan PAUSED ad sets cost nothing and can be deleted.
    // Marked idempotent: true to satisfy the destructive-tools-must-be-
    // idempotent invariant in mcp-define-tool.js (a destructive tool that
    // produces drift on re-run is the bug class that flag protects against;
    // re-running this tool produces an additional PAUSED ad set, which is
    // self-evident and recoverable).
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: true,
    blastRadius: (args) => {
      const r = DEFAULT_POLICIES.budgetChange(args, null);
      r.reason = `DPA ad set creation at $${args.dailyBudget}/day — created in PAUSED status, but the spend surface is configured here. Confirm before creating.`;
      return r;
    },
    input: {
      brand: brandSchema.describe('Brand name'),
      catalogId: z.string().describe('Meta product catalog ID (visible in Commerce Manager URL or via mcp__merlin__meta_ads action=catalog)'),
      productSetId: z.string().optional().describe('Product set ID. When omitted, auto-creates "Merlin - All Products" on the catalog (idempotent — re-runs return the same id).'),
      includeAudienceIds: z.array(z.string()).optional().describe('Custom audience IDs to INCLUDE in targeting. Each is validated against the ad account before creation; an unreachable id surfaces Meta\'s error_user_msg verbatim.'),
      excludeAudienceIds: z.array(z.string()).optional().describe('Custom audience IDs to EXCLUDE from targeting. Standard pattern: exclude past purchasers so spend stays off existing customers.'),
      frequencyCapEvents: z.number().optional().describe('Max impressions per user in the cap duration. Default 3.'),
      frequencyCapDays: z.number().optional().describe('Cap duration in days. Default 7.'),
      attributionClickDays: z.number().optional().describe('Click-through attribution window. Default 7. Set 1 for prospecting (tighter signal).'),
      attributionViewDays: z.number().optional().describe('View-through attribution window. Default 1. Set 0 to disable view-through.'),
      dpaHeadline: z.string().optional().describe('Title template (supports {{product.name | titleize}}, {{product.price}}, etc). Default "{{product.name | titleize}}".'),
      dpaPrimaryText: z.string().optional().describe('Body template (supports {{product.*}} placeholders). Default "{{product.name}} — {{product.price}}".'),
      dpaDescription: z.string().optional().describe('Description (optional, same placeholder grammar).'),
      dpaCallToAction: z.string().optional().describe('CTA verb e.g. SHOP_NOW, LEARN_MORE, GET_OFFER. Default SHOP_NOW.'),
      dailyBudget: z.number().describe('Daily budget in DOLLARS (validated against maxDailyAdBudget cap). Pass 50 for $50/day.'),
      campaignId: z.string().optional().describe('Target campaign ID. Wins over campaignName. When neither is set, lands in the auto-created "Merlin - Retargeting" campaign.'),
      campaignName: z.string().optional().describe('Target campaign name (looked up via metaFindCampaign — fails if not found).'),
    },
    handler: async (args) => {
      const budgetErr = guardBudget(args);
      if (budgetErr) return budgetErr;
      if (!args.catalogId) {
        return validationEnvelope('catalogId required — pass the Meta product catalog ID.');
      }
      if (typeof args.dailyBudget !== 'number' || args.dailyBudget <= 0) {
        return validationEnvelope('dailyBudget required (USD/day, > 0).');
      }
      return toEnvelope(await runBinary(ctx, 'meta-dpa-setup', args));
    },
  }, tool, z, ctx));

  // ── meta_build_lookalike ──────────────────────────────────────────
  tools.push(defineTool({
    name: 'meta_build_lookalike',
    description: 'Build a Meta lookalike audience. PREFERRED seed is sourceAudienceId: an existing custom audience in the ad account (an uploaded customer list, a persona segment synced by a third-party tool, any saved cohort). The legacy adId seed does NOT model that ad — it mints a fresh 30-day pixel-purchasers audience and models that instead, and it requires a pixel. Does not launch ads; the lookalike is left ready for meta_launch_test_ad/batch to target.',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    input: {
      brand: brandSchema.describe('Brand name'),
      // Rule 23 reachability: every field here must be copied through
      // runBinary into the --cmd JSON and read by the Go Command struct.
      // sourceAudienceId -> Command.SourceAudienceID (meta.go
      // metaCreateLookalikeFromAudience). Declared but unrouted params are
      // the exact defect Rule 23 exists to prevent.
      sourceAudienceId: z.string().optional().describe('PREFERRED seed: id of an existing custom audience to model (uploaded customer list, synced persona segment, saved cohort). No pixel required.'),
      lookalikeRatio: z.number().optional().describe('Lookalike size as a RATIO, not a percent: 0.01 = 1% (default), 0.2 = 20% (Meta maximum).'),
      lookalikeCountry: z.string().optional().describe('Two-letter country code for the lookalike, e.g. "US". Defaults to the brand primary target country.'),
      audienceName: z.string().optional().describe('Name for the created lookalike. Defaults to "LLA <pct>% <seed name> - <country>".'),
      adId: z.string().optional().describe('LEGACY seed: a winner ad. Mints a fresh 30-day pixel-purchasers audience as the seed (it does NOT model the ad itself) and requires metaPixelId. Prefer sourceAudienceId.'),
      campaignId: z.string().optional().describe('Source campaign (audience derived from its engagers)'),
    },
    handler: async (args) => toEnvelope(await runBinary(ctx, 'meta-lookalike', args)),
  }, tool, z, ctx));

  // ── meta_import_account_state ─────────────────────────────────────
  //
  // Imports every campaign / ad set / ad from Meta into the brand folder —
  // the agent's starting "what do we have" inventory. Read-only.
  tools.push(defineTool({
    name: 'meta_import_account_state',
    description: 'Import the current Meta account state (campaigns, ad sets, ads, targeting) into the brand folder. Read-only. Expensive on large accounts — can take 30–120s.',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    longRunning: true,
    input: {
      brand: brandSchema.describe('Brand name'),
      status: z.enum(['active', 'paused', 'all']).optional().describe('Filter ads by status (default: all)'),
    },
    // 110000, not 120000: 120000 IS the MCP call boundary, so an override that
    // sat exactly on it guaranteed the host timed out first and the caller got
    // an opaque transport error instead of an envelope. See the
    // MCP_CALL_BOUNDARY_MS comment in mcp-tools.js , this is the same bound the
    // default now uses, restated only because the description promises 30-120s
    // and a reader would otherwise assume the default was too tight.
    handler: async (args) => toEnvelope(await runBinary(ctx, 'meta-import', args, { timeout: 110000 })),
  }, tool, z, ctx));

  // ── meta_rename_ads ───────────────────────────────────────────────
  //
  // Batch-rename ads. A WRITE (POST /{adId} name) but a fully reversible one
  // that moves no money: renaming back restores the prior state exactly, and
  // no delivery setting changes. So: destructive true (it mutates account
  // state), idempotent true (same adId + same name twice = same end state),
  // costImpact 'none', and routed to the read-only approval tier in
  // mcp-approval-policy.js rather than the spend card.
  //
  // Why it matters: a batch launched without per-ad names lands in Ads
  // Manager as N rows sharing one auto-generated name, which makes reporting
  // unreadable. Before this tool the only fix was renaming by hand.
  tools.push(defineTool({
    name: 'meta_rename_ads',
    description: 'Rename up to 50 Meta ads in one batch call. Use to fix ads that launched with auto-generated names so a batch reusing several distinct posts is readable in Ads Manager reporting. Fully reversible — renaming changes no delivery setting and spends nothing.',
    destructive: true,
    idempotent: true,
    costImpact: 'none',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      renameAds: z.array(z.object({
        adId: z.string().describe('Ad ID to rename'),
        name: z.string().describe('New ad name'),
      })).describe('Up to 50 {adId, name} pairs. Meta caps a batch request at 50 sub-requests; a longer list is refused rather than silently truncated. Each rename reports its own success/failure.'),
    },
    handler: async (args) => {
      if (!Array.isArray(args.renameAds) || args.renameAds.length === 0) {
        return validationEnvelope('meta_rename_ads requires a non-empty `renameAds` array of {adId, name}.');
      }
      if (args.renameAds.length > 50) {
        return validationEnvelope(`meta_rename_ads accepts at most 50 renames per call (got ${args.renameAds.length}) — Meta's /?batch cap. Split into several calls.`);
      }
      const bad = args.renameAds.findIndex((r) => !r || !String(r.adId || '').trim() || !String(r.name || '').trim());
      if (bad >= 0) {
        return validationEnvelope(`renameAds[${bad}] is missing adId or name — both are required on every entry.`);
      }
      return toEnvelope(await runBinary(ctx, 'meta-rename-ads', args), {
        nextSuggested: ['meta_audit'],
      });
    },
  }, tool, z, ctx));

  // ── meta_edit_ad_link ─────────────────────────────────────────────
  //
  // Repoint a LIVE ad at a new destination URL. Creative link fields are
  // immutable, so the engine clones the creative with every URL rewritten and
  // swaps the ad onto the clone (see autocmo-core/meta_edit_link.go).
  //
  // costImpact is 'spend' even though this creates no new spend: the ad is
  // ALREADY spending, and this changes where those dollars land. A wrong URL
  // here burns the same real money a bad launch does, so it takes the same
  // always-cards path (INTENT_TOOL_TO_ACTION → 'duplicate'). Under-declaring
  // it as 'api' would auto-approve a live-traffic redirect.
  tools.push(defineTool({
    name: 'meta_edit_ad_link',
    description: 'Change a LIVE Meta ad\'s destination URL. The engine clones the ad\'s creative with every link rewritten (media, copy and enhancement settings preserved) and repoints the ad at the clone, because Meta creative link fields are immutable. Use when an ad is running to a broken, wrong, or retired landing page. Spend does not stop, it redirects — so this is confirmed like a spend action.',
    destructive: true,
    // Same ad + same URL applied twice converges on the same end state (the
    // second run clones a creative whose links already match), so a retry is
    // safe. It does leave an extra unused creative behind, which costs nothing.
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      adId: z.string().describe('The ad whose destination URL to change'),
      adLink: z.string().describe('New destination URL. Must be absolute http(s) — a bare path or domain is refused.'),
    },
    handler: async (args) => {
      const link = String(args.adLink || '').trim();
      if (!/^https?:\/\//i.test(link)) {
        return validationEnvelope(`adLink must be an absolute http(s) URL — got ${JSON.stringify(args.adLink || '')}.`);
      }
      return toEnvelope(await runBinary(ctx, 'meta-edit-link', args), {
        nextSuggested: ['meta_review_performance'],
      });
    },
  }, tool, z, ctx));

  // ── meta_refresh_creative_spec ─────────────────────────────────────
  //
  // Rebuild a LIVE ad's creative with the brand's configured Advantage+
  // toggles plus the forced store locator opt-out, leaving media, copy,
  // destination links and UTM tags byte-identical (see
  // autocmo-core/meta_refresh_creative.go). Remediation tool for creatives
  // that were published carrying enhancement settings nobody intended — the
  // 2026-08-12 Forever 21 store locator incident is the reference case.
  //
  // costImpact mirrors meta_edit_ad_link's reasoning: no NEW spend, but the
  // ad is already spending and this changes what gets served against those
  // dollars, so it takes the always-cards path.
  tools.push(defineTool({
    name: 'meta_refresh_creative_spec',
    description: 'Rebuild a LIVE Meta ad\'s creative so it carries the brand\'s configured Advantage+ enhancement toggles, and force the store locator extension OFF. Media, copy, destination URL and UTM tags are preserved exactly — only the enhancement settings change. Use when a live ad is serving an unwanted Meta creative enhancement (store locator buttons, text rewrites) that cannot be edited because Meta creatives are immutable.',
    destructive: true,
    // Same ad refreshed twice converges on the same end state; the repeat run
    // just leaves an extra unused creative behind, which costs nothing.
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      adId: z.string().describe('The ad whose creative enhancement spec to rebuild'),
      force: z.boolean().optional().describe('Rebuild even when the ad already looks correct. By default the engine skips ads whose store locator is already off, because swapping a creative resets that ad\'s learning. Set true after changing OTHER enhancement settings in the brand config (text, CTA, media) — without it those ads are all skipped.'),
    },
    handler: async (args) => toEnvelope(
      await runBinary(ctx, 'meta-refresh-creative-spec', args),
      { nextSuggested: ['meta_review_performance'] },
    ),
  }, tool, z, ctx));

  // ── meta_set_url_tags ──────────────────────────────────────────────
  //
  // Rebuild LIVE ads' creatives with new url_tags, replacing the current
  // tags, and swap each ad onto its new creative (see
  // autocmo-core/meta_set_url_tags.go). The existing post is kept wherever
  // Meta allows it: boosted Instagram posts and partnership ads keep their
  // media id, identity and partnership fields; spec-built dark posts reuse
  // the post they serve; catalog (DPA) ads keep their product set and
  // template. Every new creative is read back and verified before the swap,
  // and the ad's status is re-read after it.
  //
  // PREVIEW BY DEFAULT: without confirm:true the engine only reads (one
  // batched GET per chunk) and prints the per-ad before/after. The approval
  // policy routes anything but confirm === true to the read-only 'dry-run'
  // action, and this handler strips approved/confirm from a preview so a
  // preview can never be upgraded into a write.
  //
  // costImpact 'spend' for the same reason as meta_refresh_creative_spec: no
  // new spend, but a write swaps the creative an already-spending ad serves
  // (and resets that ad's learning), so the write takes the always-cards
  // path. The engine refuses a write without approved:true.
  tools.push(defineTool({
    name: 'meta_set_url_tags',
    description: 'Add or replace the UTM / URL tags (url_tags) on LIVE Meta ads. PREVIEW BY DEFAULT: without confirm:true it only reads and shows, per ad, the current and new url_tags, the creative shape, whether the post\'s likes and comments are kept, and the exact creative that would be created. With confirm:true (and user approval) each ad\'s creative is rebuilt with the new tags and everything else preserved: media, copy, CTA and link, the existing post where Meta allows it (boosted Instagram posts, partnership ads, and dark posts keep the same post), partnership fields, and catalog ads\' product set and template. Every new creative is verified before the ad is switched onto it, and the ad is re-read after. Select ads by adIds, or every ad in targetAdSetId / campaignId; onlyMissing:true skips ads that already carry UTMs. urlTags defaults to the brand\'s standard tags. Switching a creative resets that ad\'s learning.',
    destructive: true,
    // Re-running converges: ads that already carry the tags are skipped.
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      adIds: z.array(z.string()).optional().describe('The ads to retag (max 50 for a preview, 15 for a confirmed write). Use this, adId, targetAdSetId or campaignId.'),
      adId: z.string().optional().describe('A single ad to retag.'),
      targetAdSetId: z.string().optional().describe('Select every ad in this ad set instead of listing ad ids.'),
      campaignId: z.string().optional().describe('Select every ad in this campaign instead of listing ad ids.'),
      onlyMissing: z.boolean().optional().describe('Skip ads that already carry any UTM (in url_tags or in a link). Recommended with targetAdSetId / campaignId; it also lets a capped run be repeated to finish the rest.'),
      urlTags: z.string().optional().describe('The FULL url_tags string to set, e.g. "utm_source=facebook&utm_medium=paidsocial&utm_campaign={{campaign.name}}". It REPLACES the current tags; it is not merged. No leading ? or &. Omit to use the brand\'s standard Merlin tags.'),
      force: z.boolean().optional().describe('Rebuild even when an ad already carries exactly these tags. Off by default because switching a creative resets the ad\'s learning.'),
      confirm: z.boolean().optional().describe('Set true ONLY to actually apply the change after the user has seen the preview. Without it the call is a read-only preview. A write also needs approval.'),
      dryRun: z.boolean().optional().describe('Force a read-only preview even if confirm is set.'),
      acknowledgePartnership: z.boolean().optional().describe('Set true only after the user confirms: rebuild an ad that looks like a partnership ad even though its partnership fields cannot all be read back (so their preservation cannot be verified). The engine refuses such ads without it.'),
      approved: z.boolean().optional().describe('Approval flag for a confirmed write. The engine REFUSES to write without it; set true only with explicit user approval. Ignored on a preview.'),
    },
    handler: async (args) => {
      const ids = [
        ...(Array.isArray(args.adIds) ? args.adIds : []),
        ...(args.adId ? [args.adId] : []),
      ].map((s) => String(s).trim()).filter(Boolean);
      const parent = String(args.targetAdSetId || args.campaignId || '').trim();
      if (ids.length === 0 && !parent) {
        return validationEnvelope('Name the ads to retag: adIds (or adId), or targetAdSetId / campaignId to select every ad under it.');
      }
      if (parent && !/^\d+$/.test(parent)) {
        return validationEnvelope(`targetAdSetId / campaignId must be a numeric Meta id (got ${JSON.stringify(parent)}).`);
      }
      const write = args.confirm === true && args.dryRun !== true;
      const max = write ? 15 : 50;
      if (ids.length > max) {
        return validationEnvelope(`At most ${max} ads per ${write ? 'confirmed write' : 'preview'} (got ${ids.length}). Split the list.`);
      }
      if (args.urlTags !== undefined) {
        const tags = typeof args.urlTags === 'string' ? args.urlTags : '';
        if (!tags.trim() || tags !== tags.trim() || /^[?&]/.test(tags) || /[\s#]/.test(tags) || !tags.includes('=')) {
          return validationEnvelope(`urlTags must be key=value pairs joined by &, with no leading ? or &, no spaces and no # (got ${JSON.stringify(tags)}). Omit it to use the brand's standard tags.`);
        }
      }
      if (!write) {
        // A preview never carries the write approval or the confirm flag, so
        // it can never be mistaken for (or upgraded into) the live rebuild.
        const preview = { ...args };
        delete preview.approved;
        delete preview.confirm;
        return toEnvelope(await runBinary(ctx, 'meta-set-url-tags', preview), {
          nextSuggested: ['meta_set_url_tags'],
        });
      }
      return toEnvelope(await runBinary(ctx, 'meta-set-url-tags', args), {
        nextSuggested: ['meta_review_performance'],
      });
    },
  }, tool, z, ctx));

  // ── meta_swap_ad_creative ──────────────────────────────────────────
  //
  // Replace the image and/or copy (headline, body, description) of ONE live
  // single-image Meta link ad in place (see autocmo-core/meta_swap_creative.go).
  // The ad id, name, status, ad set and budget never change: the engine
  // builds a new creative that keeps the page, Instagram identity, CTA, link
  // and url_tags, creates it through the creative chokepoint, and switches
  // the ad onto it. Video, carousel, catalog, asset-feed, boosted-post and
  // partnership ads are refused with nothing written. The new creative is
  // verified before the swap and the ad is re-read after it; the old
  // creative is never deleted so a rollback is one swap back.
  //
  // PREVIEW BY DEFAULT, same contract as meta_set_url_tags: anything but
  // confirm === true routes to the read-only 'dry-run' action, and a preview
  // never carries approved/confirm. costImpact 'spend' because a write swaps
  // what an already-spending ad serves (and resets its learning), so it takes
  // the always-cards path. The engine refuses a write without approved:true.
  tools.push(defineTool({
    name: 'meta_swap_ad_creative',
    description: 'Replace the image and/or the copy (headline, body, description) of ONE live single-image Meta ad, keeping the same ad (same id, name, status, ad set, budget). Fields you omit are kept. PREVIEW BY DEFAULT: without confirm:true it only reads and shows the current and new value of every field, what is kept (page, Instagram identity, CTA, link, url_tags) and anything that cannot be carried; no image is uploaded. With confirm:true (and user approval) it uploads the image, creates a new creative, verifies it, switches the ad onto it and re-reads the ad. The old creative is kept for rollback. Video, carousel, catalog, boosted-post and partnership ads are refused. To change the landing link use meta_edit_link. The new creative starts without the old post\'s likes and comments, and switching resets the ad\'s learning.',
    destructive: true,
    // Re-running converges: a request identical to the live creative is skipped.
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      adId: z.string().describe('The live ad to update (numeric Meta ad id). One ad per call.'),
      imagePath: z.string().optional().describe('Absolute path to the new image (JPG, PNG, GIF or BMP, max 30MB). Omit to keep the current image.'),
      headline: z.string().optional().describe('New headline. Omit to keep the current one.'),
      body: z.string().optional().describe('New primary text (body). Omit to keep the current one.'),
      description: z.string().optional().describe('New description (the line under the headline). Omit to keep the current one.'),
      confirm: z.boolean().optional().describe('Set true ONLY to actually apply the change after the user has seen the preview. Without it the call is a read-only preview. A write also needs approval.'),
      dryRun: z.boolean().optional().describe('Force a read-only preview even if confirm is set.'),
      approved: z.boolean().optional().describe('Approval flag for a confirmed write. The engine REFUSES to write without it; set true only with explicit user approval. Ignored on a preview.'),
    },
    handler: async (args) => {
      const adId = String(args.adId || '').trim();
      if (!/^\d+$/.test(adId)) {
        return validationEnvelope(`adId must be a numeric Meta ad id (got ${JSON.stringify(args.adId)}).`);
      }
      const fields = ['imagePath', 'headline', 'body', 'description'];
      for (const k of fields) {
        if (args[k] !== undefined && (typeof args[k] !== 'string' || !args[k].trim())) {
          return validationEnvelope(`${k} was sent empty. Omit it to keep the current value.`);
        }
      }
      if (!fields.some((k) => args[k] !== undefined)) {
        return validationEnvelope('Nothing to swap: give at least one of imagePath, headline, body or description.');
      }
      const out = { ...args, adId };
      const write = args.confirm === true && args.dryRun !== true;
      if (!write) {
        // A preview never carries the write approval or the confirm flag, so
        // it can never be mistaken for (or upgraded into) the live swap.
        delete out.approved;
        delete out.confirm;
        return toEnvelope(await runBinary(ctx, 'meta-swap-creative', out), {
          nextSuggested: ['meta_swap_ad_creative'],
        });
      }
      return toEnvelope(await runBinary(ctx, 'meta-swap-creative', out), {
        nextSuggested: ['meta_review_performance'],
      });
    },
  }, tool, z, ctx));

  // ── meta_set_existing_customers ────────────────────
  // Advertising Settings -> existing customers. ACCOUNT-LEVEL with REPLACE
  // semantics, which is why it cards despite spending nothing: a wrong list
  // mis-classifies new vs repeat buyers across every campaign at once, and it
  // is what an Advantage+ Shopping existing-customer budget cap is measured
  // against. idempotent: TRUE, honestly — the write sets the list to exactly
  // what was passed, so a retry converges instead of duplicating (the opposite
  // of meta_create_custom_audience below).
  tools.push(defineTool({
    name: 'meta_set_existing_customers',
    description: 'Designate which custom audiences represent EXISTING CUSTOMERS (people who already bought) in the Meta ad account Advertising Settings. Meta uses this to separate new from repeat buyers in reporting and to enforce an Advantage+ Shopping existing-customer budget cap; with nothing designated it cannot make the distinction and optimises toward whoever converts cheapest, which on a repeat-purchase brand means buyers who were coming back anyway. REPLACE semantics: pass the complete desired list, not an addition. Passing an empty array CLEARS the designation. Account-level, so it affects every campaign at once. Read the current state first with meta_audit action:"existing-customers" and get ids from meta_audit action:"list-audiences". There is no API for the "engaged audience" half of Advertising Settings; that stays a manual Ads Manager task.',
    destructive: true,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      existingCustomerAudienceIds: z.array(z.string()).describe('Complete list of custom audience ids to designate as existing customers. REPLACES the current list. Pass [] to clear it. Every id must belong to THIS brand ad account — an audience from another account in the same Business Manager reads back fine but Meta refuses it on the write.'),
    },
    handler: async (args) => {
      // Reject a missing list rather than passing it through. The engine reads
      // an ABSENT key as report-only mode and an EMPTY array as "clear", so a
      // malformed write would silently become a no-op read and report success
      // for a write that never happened.
      if (!Array.isArray(args.existingCustomerAudienceIds)) {
        return validationEnvelope('existingCustomerAudienceIds must be an array of custom audience ids. Pass [] to clear the designation, or call meta_audit action:"existing-customers" to read the current list without changing it.');
      }
      return toEnvelope(await runBinary(ctx, 'meta-existing-customers', args), {
        nextSuggested: ['meta_audit'],
      });
    },
  }, tool, z, ctx));

  // ── meta_create_custom_audience ───────────────────────────────────
  //
  // Mint one arbitrary pixel WEBSITE custom audience. meta_prepare_retargeting
  // creates the fixed Site-Visitors / Cart / ViewContent trio; this covers the
  // case that trio can't express — most commonly a "Purchasers 30d" audience
  // built purely to EXCLUDE recent buyers from cold prospecting.
  //
  // idempotent: FALSE, honestly. The engine does a bare create, so a retry
  // mints a SECOND audience with the same name. Declaring it idempotent would
  // be a lie the framework's idempotency cache then trusts (see the
  // REGRESSION GUARD in mcp-define-tool.js). Routed to the 'setup' tier so the
  // user confirms before ad-account state is added.
  //
  // Retention cap mirrors the engine (autocmo-core meta_audience.go,
  // normalizeAudienceSpec): up to 720 days for the Purchase event (matched
  // case-insensitively after trimming; the default event is Purchase), 180 for
  // every other event. Meta's docs still say 180; a 720-day Purchase audience
  // was verified live on 2026-12-01. Other events above 180 are untested.
  tools.push(defineTool({
    name: 'meta_create_custom_audience',
    description: 'Create one pixel-based WEBSITE custom audience on the Meta ad account from an event plus a retention window — e.g. a "Purchasers 30d" audience to EXCLUDE recent buyers from cold prospecting. Requires a pixel to be connected. NOT idempotent: calling twice creates two audiences with the same name, so check the existing list (meta_audit action:"list-audiences") first.',
    destructive: true,
    idempotent: false,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      audienceName: z.string().describe('Audience name as it will appear in Ads Manager (e.g. "Purchasers 30d")'),
      audienceEvent: z.string().optional().describe('Pixel event the audience is built from (e.g. Purchase, AddToCart, ViewContent). Default: Purchase.'),
      audienceRetentionDays: z.number().optional().describe('Retention window in days. Purchase audiences allow 1-720 (e.g. "Purchasers 365" or "Purchasers 720"); every other event (AddToCart, ViewContent, PageView, ...) allows 1-180, and a longer window for those is refused rather than sent. Default: 30.'),
    },
    handler: async (args) => {
      const name = String(args.audienceName || '').trim();
      if (!name) return validationEnvelope('audienceName required — the name the audience gets in Ads Manager.');
      // Default here rather than relying on the engine: the engine treats 0 as
      // out-of-range and fatals, and "I didn't specify a window" should mean a
      // sane 30 days, not an error.
      const days = args.audienceRetentionDays === undefined || args.audienceRetentionDays === null
        ? 30
        : Number(args.audienceRetentionDays);
      const event = String(args.audienceEvent || '').trim() || 'Purchase';
      const isPurchase = event.toLowerCase() === 'purchase';
      const maxDays = isPurchase ? 720 : 180;
      if (!Number.isFinite(days) || days < 1 || days > maxDays) {
        const extra = isPurchase ? '' : ' Windows above 180 days (up to 720) are supported only for the Purchase event.';
        return validationEnvelope(`audienceRetentionDays must be 1-${maxDays} for ${event} audiences; got ${JSON.stringify(args.audienceRetentionDays)}.${extra}`);
      }
      return toEnvelope(await runBinary(ctx, 'meta-create-audience', Object.assign({}, args, { audienceRetentionDays: days })), {
        nextSuggested: ['meta_audit'],
      });
    },
  }, tool, z, ctx));

  // ── meta_upload_customer_list ─────────────────────────────────────
  //
  // The OWNED-DATA counterpart to the pixel and engagement audience tools:
  // build an audience from a CSV of known customers. This is the highest-value
  // lookalike seed a brand has, because it is real purchase behaviour rather
  // than an inferred signal, and until now the only way to get one in was to
  // hand-upload in Ads Manager.
  //
  // PII: values are SHA-256 hashed in the engine immediately before transmission
  // and never logged, printed, or persisted. The tool takes a file PATH, never
  // customer data inline, so records never pass through the model context.
  //
  // idempotent: FALSE, like its sibling audience tools. A retry without
  // sourceAudienceId mints a second audience with the same name.
  tools.push(defineTool({
    name: 'meta_upload_customer_list',
    description: 'Upload a CSV of known customers as a Meta customer-list custom audience, which can then seed a lookalike via meta_build_lookalike. Accepts a canonical CSV (email, phone, fn, ln, ct, st, zip, country) or a raw Shopify customer export, and normalises both. Rows with neither email nor phone are dropped because they match poorly and dilute the seed. Values are SHA-256 hashed before transmission and never logged. Pass sourceAudienceId to append to an existing audience instead of creating a new one. NOT idempotent: calling twice without sourceAudienceId creates two audiences.',
    destructive: true,
    idempotent: false,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      inputPath: z.string().describe('Absolute path to the customer CSV on disk. The file is read by the engine; customer records are never passed inline.'),
      audienceName: z.string().describe('Audience name as it will appear in Ads Manager (e.g. "Customers over $100")'),
      audienceDescription: z.string().optional().describe('Optional description recording what the list is and where it came from. Useful when several seeds coexist.'),
      sourceAudienceId: z.string().optional().describe('Append to this existing customer-list audience instead of creating a new one.'),
    },
    handler: async (args) => {
      const path = String(args.inputPath || '').trim();
      if (!path) return validationEnvelope('inputPath required — the customer CSV to upload.');
      const name = String(args.audienceName || '').trim();
      if (!name && !String(args.sourceAudienceId || '').trim()) {
        return validationEnvelope('audienceName required when creating a new audience.');
      }
      return toEnvelope(await runBinary(ctx, 'meta-upload-customer-list', args), {
        nextSuggested: ['meta_build_lookalike', 'meta_audit'],
      });
    },
  }, tool, z, ctx));

  // ── meta_create_engagement_audience ───────────────────────────────
  //
  // The SOCIAL counterpart to meta_create_custom_audience. That one builds
  // from the pixel (people who touched the website); this builds from the
  // Facebook Page or Instagram business profile (people who touched the
  // brand's social presence).
  //
  // Two reasons this is its own tool rather than a flag:
  //   - Engagement audiences BACKFILL from activity that already happened, so
  //     one call can produce a usable pool instantly with no spend and no wait.
  //   - They allow 365 days of retention; pixel audiences are capped at 180
  //     (720 for the Purchase event only).
  //
  // Reach for this when a brand's warm audience is too small to retarget and
  // the cause is thin web traffic rather than broken tracking — a small or
  // local brand with an organic social following is the canonical case.
  //
  // idempotent: FALSE, same as its pixel sibling — the engine does a bare
  // create, so a retry mints a second audience with the same name.
  tools.push(defineTool({
    name: 'meta_create_engagement_audience',
    description: 'Create a Facebook Page or Instagram engagement custom audience — people who visited the profile, engaged with a post or ad, saved, messaged, or clicked the CTA. Unlike pixel audiences these BACKFILL from activity that already happened (so a new audience is populated immediately, with no spend) and allow up to 365 days of retention versus the pixel cap of 180 for non-purchase events (Purchase pixel audiences allow 720). Use when a brand has too little web traffic to build a usable retargeting pool but does have an organic social following. NOT idempotent: calling twice creates two audiences with the same name, so check meta_audit action:"list-audiences" first.',
    destructive: true,
    idempotent: false,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      audienceName: z.string().describe('Audience name as it will appear in Ads Manager (e.g. "IG Engagers 365d")'),
      audienceSource: z.enum(['ig', 'page']).describe('Which social surface to build from: "ig" (Instagram business profile, needs metaInstagramUserId) or "page" (Facebook Page, needs metaPageId).'),
      audienceEvent: z.string().optional().describe('Which interaction to include. Both sources: all (widest, default), visit, engaged, messaged, cta. Instagram also: saved. Page also: liked, saved.'),
      audienceRetentionDays: z.number().optional().describe('Retention window in days, 1-365. Default: 365, because the widest window is almost always the point of building one of these.'),
    },
    handler: async (args) => {
      const name = String(args.audienceName || '').trim();
      if (!name) return validationEnvelope('audienceName required — the name the audience gets in Ads Manager.');
      // Default to the full year rather than the engine's per-call value: a
      // caller who omits the window wants the biggest pool this action can
      // make, which is the whole reason to prefer it over the pixel tool.
      const days = args.audienceRetentionDays === undefined || args.audienceRetentionDays === null
        ? 365
        : Number(args.audienceRetentionDays);
      if (!Number.isFinite(days) || days < 1 || days > 365) {
        return validationEnvelope(`audienceRetentionDays must be 1-365 (Meta's cap for engagement audiences); got ${JSON.stringify(args.audienceRetentionDays)}.`);
      }
      return toEnvelope(await runBinary(ctx, 'meta-create-engagement-audience', Object.assign({}, args, { audienceRetentionDays: days })), {
        nextSuggested: ['meta_audit'],
      });
    },
  }, tool, z, ctx));

  // ── meta_research_competitor_ads ──────────────────────────────────
  //
  // Wraps the Meta Ad Library — read-only, no spend.
  //
  // REGRESSION GUARD (2026-07-26, dead-engine-route incident): this tool
  // shipped routing to 'meta-adlib', an action that has NEVER existed in
  // autocmo-core/main.go's dispatcher — every call returned "unknown action".
  // The live action is 'competitor-scan' (meta_adlib.go:runCompetitorScan).
  // It was flagged as a known gap in app/mcp-action-go-parity.test.js on
  // 2026-05-10 (`exemptions: ['adlib']`) and then sat broken.
  //
  // The engine reads competitor names from cmd.BlogBody as a COMMA-SEPARATED
  // string and ads-per-brand from cmd.ImageCount — historical tag reuse, not a
  // typo. Those spellings are the wire, so the friendly params are translated
  // here (same pattern as the seo tool's keywords → blogBody mapping, added
  // after the 2026-07-21 incident). Declaring `competitor` and
  // forwarding it verbatim is exactly the failure that made this unreachable:
  // the engine never reads a field by that name.
  tools.push(defineTool({
    name: 'meta_research_competitor_ads',
    description: 'Search the Meta Ad Library for competitors\' currently-running ads. Read-only, no spend. Returns creative + copy samples grouped by Page. Pass one or more competitor brand names.',
    destructive: false,
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    input: {
      brand: brandSchema.describe('Brand name (context only — the query targets competitors)'),
      competitors: z.array(z.string()).optional().describe('Competitor brand / Page names, e.g. ["Madhappy","Pangaia"]. Either this or searchTerms is required.'),
      searchTerms: z.string().optional().describe('Freeform Ad Library search, comma-separated for several (e.g. "protein powder, creatine"). Used when competitors is omitted.'),
      limit: z.number().optional().describe('Max ads per competitor (default: 5).'),
    },
    handler: async (args) => {
      const names = Array.isArray(args.competitors)
        ? args.competitors.map((s) => String(s || '').trim()).filter(Boolean)
        : String(args.searchTerms || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (names.length === 0) {
        return validationEnvelope('Provide competitors (array of brand names) or searchTerms — the Ad Library query needs at least one name.');
      }
      // Translate to the engine's wire spelling. Only the mapped keys are
      // forwarded: passing `competitors`/`searchTerms` through would be
      // dropped by the binary and `limit` is not what it reads either.
      const binArgs = {
        brand: args.brand,
        blogBody: names.join(','),
      };
      if (typeof args.limit === 'number' && args.limit > 0) binArgs.imageCount = args.limit;
      return toEnvelope(await runBinary(ctx, 'competitor-scan', binArgs));
    },
  }, tool, z, ctx));

  // ── meta_set_optimization_goal ─────────────────────────────────────
  //
  // Change what an EXISTING Meta ad set optimizes for. The engine
  // (autocmo-core/meta_adset_optimization.go) restates the ad set's current
  // billing_event and promoted_object alongside the new goal, because Meta
  // rejects a bare optimization_goal edit, and then verifies by read-back.
  //
  // Why this is worth a tool: there has been no way to change an ad set's
  // optimization goal from the app at all. A retargeting ad set left on
  // LINK_CLICKS keeps buying the cheapest clicks it can find while the brand
  // believes it is buying purchases, and the only fix was rebuilding the ad
  // set by hand in Ads Manager.
  //
  // costImpact mirrors meta_edit_ad_link: no NEW spend, but the ad set is
  // already spending and this changes what those dollars are bid for, which
  // the host cannot verify is correct. Always cards
  // (INTENT_TOOL_TO_ACTION -> 'duplicate').
  tools.push(defineTool({
    name: 'meta_set_optimization_goal',
    description: 'Change what an existing Meta AD SET optimizes for (e.g. move a retargeting ad set off LINK_CLICKS onto OFFSITE_CONVERSIONS so it buys purchases instead of cheap clicks). Edits the live ad set in place and verifies the change by reading it back. OFFSITE_CONVERSIONS and VALUE require the ad set to already carry a promoted_object (pixel + event) — the engine refuses rather than silently creating a non-delivering ad set. If Meta refuses the edit because the ad set has left the learning phase, use meta_clone_adset instead.',
    destructive: true,
    // Setting the same goal twice converges: the engine no-ops when the live
    // goal already matches, so a retry is safe.
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      targetAdSetId: z.string().describe('The ad set whose optimization goal to change'),
      optimizationGoal: z.enum(['OFFSITE_CONVERSIONS', 'VALUE', 'LANDING_PAGE_VIEW', 'LINK_CLICKS', 'REACH', 'IMPRESSIONS'])
        .describe('New optimization goal. OFFSITE_CONVERSIONS = purchases, VALUE = predicted purchase value; both require an existing promoted_object on the ad set.'),
      approved: z.boolean().optional().describe('Approval flag for this write. The engine REFUSES the edit without it; set true only with explicit user approval to change what a live ad set bids for.'),
    },
    handler: async (args) => {
      const adSetId = String(args.targetAdSetId || '').trim();
      if (!adSetId) {
        return validationEnvelope('targetAdSetId is required — name the ad set whose optimization goal should change.');
      }
      // Handler does NOT auto-set args.approved; that would bypass the safety
      // rail the engine's requireApproval() exists to enforce.
      return toEnvelope(await runBinary(ctx, 'meta-set-optimization-goal', args), {
        nextSuggested: ['meta_review_performance'],
      });
    },
  }, tool, z, ctx));

  // ── meta_set_attribution ───────────────────────────────────────────
  //
  // Change the attribution setting (attribution_spec) of an EXISTING Meta ad
  // set. The engine (autocmo-core/meta_set_attribution.go) writes ONLY
  // attribution_spec, refuses non-conversion goals (Meta rejects the field on
  // LPV / traffic / reach), no-ops when the window already matches, and
  // verifies by read-back.
  //
  // Why this is worth a tool: Merlin sets the 7d click / 1d view / 1d
  // engaged-view standard on every conversion ad set it CREATES, but that is
  // not retroactive, so older or hand-built ad sets had no path onto it short
  // of a rebuild.
  //
  // costImpact mirrors meta_set_optimization_goal: no NEW spend, but it changes
  // which conversions an already-spending ad set learns from and can restart
  // learning. Always cards (INTENT_TOOL_TO_ACTION -> 'duplicate').
  tools.push(defineTool({
    name: 'meta_set_attribution',
    description: 'Change the attribution setting of an existing Meta AD SET (which clicks and views count as conversions). Defaults to the Merlin standard: 7-day click, 1-day view, 1-day engaged-view. Conversion-optimized ad sets only (OFFSITE_CONVERSIONS or VALUE). Edits the live ad set in place and verifies by reading it back; no-ops if it already matches. Can send the ad set back into learning. If Meta refuses the edit on a published ad set, duplicate the ad set and set the window on the copy.',
    destructive: true,
    // Setting the same window twice converges: the engine no-ops when the
    // live spec already matches, so a retry is safe.
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      targetAdSetId: z.string().describe('The ad set whose attribution setting to change'),
      attributionSpec: z.array(z.object({
        event_type: z.enum(['CLICK_THROUGH', 'VIEW_THROUGH', 'ENGAGED_VIDEO_VIEW']),
        window_days: z.number().int(),
      })).optional().describe('Attribution windows to set. Omit for the Merlin standard (7d click, 1d view, 1d engaged-view). Allowed: CLICK_THROUGH 1 or 7 (required), VIEW_THROUGH 1, ENGAGED_VIDEO_VIEW 1.'),
      approved: z.boolean().optional().describe('Approval flag for this write. The engine REFUSES the edit without it; set true only with explicit user approval to change a live ad set\'s attribution.'),
    },
    handler: async (args) => {
      const adSetId = String(args.targetAdSetId || '').trim();
      if (!adSetId) {
        return validationEnvelope('targetAdSetId is required. Name the ad set whose attribution setting should change.');
      }
      if (Array.isArray(args.attributionSpec) && args.attributionSpec.length === 0) {
        return validationEnvelope('attributionSpec is empty. Omit it for the Merlin standard (7d click, 1d view, 1d engaged-view) or pass at least a CLICK_THROUGH window.');
      }
      // Handler does NOT auto-set args.approved; that would bypass the safety
      // rail the engine's requireApproval() exists to enforce.
      return toEnvelope(await runBinary(ctx, 'meta-set-attribution', args), {
        nextSuggested: ['meta_review_performance'],
      });
    },
  }, tool, z, ctx));

  // ── meta_clone_adset ───────────────────────────────────────────────
  //
  // Copy an existing ad set (and its ads) into a NEW ad set, optionally with a
  // different optimization goal, frequency cap or daily budget. This is the
  // documented escape hatch for the two edits Meta refuses in place: an
  // optimization-goal change on an ad set past the learning phase (subcode
  // 3260011) and a frequency cap on a non-REACH ad set (subcode 3858722).
  // Both meta_set_optimization_goal and meta_set_frequency_cap point here when
  // the platform rejects the in-place edit.
  //
  // Everything the engine creates is PAUSED, exactly like meta_dpa_setup, so
  // no spend starts until a human activates it. The budget is still the spend
  // surface, so this cards for the same reason DPA setup does — and because
  // dailyBudget is OPTIONAL (omitting it inherits the source ad set's budget
  // server-side), there is no reliable rate signal for an in-cap auto-approve.
  // That is the textbook 'duplicate' case in mcp-approval-policy.js.
  tools.push(defineTool({
    name: 'meta_clone_adset',
    description: 'Copy an existing Meta AD SET, and the ads inside it, into a new PAUSED ad set — optionally with a different optimization goal, frequency cap, name or daily budget. Use when Meta refuses an in-place edit (an optimization-goal change on an ad set past the learning phase, or a frequency cap on a non-REACH ad set), or when you want to A/B a settings change without disturbing the ad set that is already delivering. Nothing starts spending until someone activates the clone.',
    destructive: true,
    // NOT idempotent: a retry mints a SECOND ad set with the same settings,
    // the same failure mode as meta_create_custom_audience.
    idempotent: false,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      targetAdSetId: z.string().describe('The source ad set to clone'),
      adSetName: z.string().optional().describe('Name for the new ad set. Defaults to the source name suffixed " v2".'),
      optimizationGoal: z.enum(['OFFSITE_CONVERSIONS', 'VALUE', 'LANDING_PAGE_VIEW', 'LINK_CLICKS', 'REACH', 'IMPRESSIONS'])
        .optional().describe('Optimization goal for the clone. Omit to inherit the source ad set goal.'),
      dailyBudget: z.number().optional().describe('Daily budget for the clone in DOLLARS. Omit to inherit the source ad set budget.'),
      frequencyCapEvents: z.number().optional().describe('Impressions allowed per person over frequencyCapDays. Omit for no cap. Meta only honours a frequency cap on a REACH ad set.'),
      frequencyCapDays: z.number().optional().describe('Frequency cap window in days (default 7, max 90).'),
      approved: z.boolean().optional().describe('Approval flag for this write. The engine REFUSES to create the clone without it; set true only with explicit user approval.'),
    },
    handler: async (args) => {
      const adSetId = String(args.targetAdSetId || '').trim();
      if (!adSetId) {
        return validationEnvelope('targetAdSetId is required — name the ad set to clone.');
      }
      // Only guard a budget the caller actually supplied. Omitting dailyBudget
      // means "inherit the source budget", and running the cents-detection
      // guard over an absent field would refuse that legitimate case.
      if (typeof args.dailyBudget === 'number' && args.dailyBudget > 0) {
        const budgetErr = guardBudget(args);
        if (budgetErr) return budgetErr;
      }
      return toEnvelope(await runBinary(ctx, 'meta-clone-adset', args), {
        nextSuggested: ['meta_review_performance'],
      });
    },
  }, tool, z, ctx));

  // ── meta_create_campaign ───────────────────────────────────────────
  //
  // Create ONE empty campaign with an explicit name (Broad_Testing_ABO,
  // Retargeting_ABO, ...), always PAUSED. meta-setup only ever mints the
  // "<prefix> - Testing/Scaling/Retargeting" trio, and its names are
  // load-bearing for existing brands, so this is the explicit-name path.
  // The engine creates through the SAME helper bulk-push createCampaignIfMissing
  // uses, is idempotent by exact name, and verifies by read-back.
  //
  // Cards like the bulk-push campaign creation it mirrors ('duplicate' in
  // mcp-approval-policy.js): PAUSED on create, but a CBO budget is the spend
  // surface the moment anything under it is switched on.
  tools.push(defineTool({
    name: 'meta_create_campaign',
    description: 'Create ONE empty Meta campaign with an exact name, always PAUSED. budgetMode ABO (default) keeps budgets on the ad sets and the campaign carries none; budgetMode CBO puts dailyBudget (dollars, required, capped by maxDailyAdBudget) on the campaign. Idempotent: if a live campaign with exactly that name already exists, it is returned instead of creating a duplicate. Use for the standard structure (Broad_Testing_ABO, Retargeting_ABO, Broad_Scaling_CBO) before launching ad sets into it with meta_launch_test_batch.',
    destructive: true,
    // Idempotent by exact name on the engine side: a retry finds the campaign
    // the first call created and returns it.
    idempotent: true,
    costImpact: 'spend',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      campaignName: z.string().describe('Exact campaign name, e.g. Broad_Testing_ABO. Required; never auto-generated.'),
      budgetMode: z.enum(['ABO', 'CBO']).optional().describe('ABO (default): budget on each ad set, none on the campaign. CBO: budget on the campaign, requires dailyBudget.'),
      dailyBudget: z.number().optional().describe('CBO only: campaign daily budget in DOLLARS. Refused on ABO.'),
      objective: z.enum(['OUTCOME_SALES', 'OUTCOME_TRAFFIC', 'OUTCOME_LEADS', 'OUTCOME_ENGAGEMENT', 'OUTCOME_AWARENESS', 'OUTCOME_APP_PROMOTION'])
        .optional().describe('Campaign objective. Omit for the brand default (OUTCOME_SALES unless the brand config sets another), the same one bulk-push uses.'),
    },
    handler: async (args) => {
      if (!String(args.campaignName || '').trim()) {
        return validationEnvelope('campaignName is required: pass the exact campaign name, e.g. Broad_Testing_ABO.');
      }
      if (args.budgetMode === 'CBO') {
        if (!(typeof args.dailyBudget === 'number' && args.dailyBudget > 0)) {
          return validationEnvelope('budgetMode CBO requires dailyBudget (dollars per day).');
        }
        const budgetErr = guardBudget(args);
        if (budgetErr) return budgetErr;
      } else if (typeof args.dailyBudget === 'number' && args.dailyBudget !== 0) {
        return validationEnvelope('dailyBudget is only allowed with budgetMode CBO: ABO budgets live on each ad set.');
      }
      return toEnvelope(await runBinary(ctx, 'meta-create-campaign', args), {
        nextSuggested: ['meta_launch_test_batch', 'meta_audit'],
      });
    },
  }, tool, z, ctx));

  // ── meta_set_frequency_cap ─────────────────────────────────────────
  //
  // Cap how many times one person can see the ads in an ad set over a rolling
  // window. Meta only accepts frequency_control_specs on a REACH-optimized ad
  // set; the engine reads the live optimization_goal first and refuses locally
  // rather than letting the platform return an opaque error.
  //
  // No money moves and delivery can only go DOWN, so this is not a spend
  // action. It still edits a live ad set's delivery and the cap is a decision
  // a human should see, so it routes to 'setup' and cards alongside the other
  // ad-account-state writes rather than auto-approving.
  tools.push(defineTool({
    name: 'meta_set_frequency_cap',
    description: 'Limit how many times one person can see the ads in an existing Meta AD SET over a rolling window (default 3 impressions per 7 days). Use to stop creative fatigue on a small warm retargeting pool. Meta only honours a frequency cap on a REACH-optimized ad set — the engine checks the live goal first and refuses if it is anything else, in which case clone the ad set to REACH with meta_clone_adset.',
    destructive: true,
    // Re-applying the same cap converges on the same end state.
    idempotent: true,
    costImpact: 'api',
    brandRequired: true,
    concurrency: { platform: 'meta' },
    preview: false,
    input: {
      brand: brandSchema.describe('Brand name'),
      targetAdSetId: z.string().describe('The ad set to cap'),
      frequencyCapEvents: z.number().optional().describe('Impressions allowed per person over the window. Defaults to 3.'),
      frequencyCapDays: z.number().optional().describe('Window length in days. Defaults to 7; the Meta maximum is 90.'),
      approved: z.boolean().optional().describe('Approval flag for this write. The engine REFUSES to set the cap without it; set true only with explicit user approval.'),
    },
    handler: async (args) => {
      const adSetId = String(args.targetAdSetId || '').trim();
      if (!adSetId) {
        return validationEnvelope('targetAdSetId is required — name the ad set to cap.');
      }
      const days = args.frequencyCapDays;
      if (typeof days === 'number' && (days < 1 || days > 90)) {
        return validationEnvelope('frequencyCapDays must be between 1 and 90 — Meta rejects anything longer than a 90-day window.');
      }
      return toEnvelope(await runBinary(ctx, 'meta-set-frequency-cap', args), {
        nextSuggested: ['meta_review_performance'],
      });
    },
  }, tool, z, ctx));

  return tools;
}

module.exports = { buildMetaIntentTools, META_NUMERIC_ID, BULK_AD_VIDEO_ID_DESC, BULK_AD_REUSE_AD_ID_DESC, SPEND_GUARD_FORCE_DESC, IG_MEDIA_ID_MSG, INSTAGRAM_MEDIA_TYPES, INSTAGRAM_MEDIA_TYPE_DESC, BULK_PUSH_APP_ID_DESC, BULK_PUSH_APP_STORE_URL_DESC, APP_STORE_URL_RE, APP_STORE_URL_MSG, PARTNER_PAGE_ID_DESC, PARTNER_IG_USER_ID_DESC, PARTNER_AD_FORMAT_DESC, BULK_AD_PARTNER_DESC, PARTNER_ID_MSG, CREATOR_OWNED_POST_DESC, PARTNERSHIP_AD_CODE_DESC };
