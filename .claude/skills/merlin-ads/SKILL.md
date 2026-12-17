---
name: merlin-ads
description: Use when the user wants to push, publish, pause, kill, scale, duplicate, activate, lookalike, retarget, or set up paid ads on Meta, TikTok, Google Ads, Amazon, Reddit, LinkedIn, Pinterest, Etsy, or Unity Ads (app-install campaigns). Also covers ad performance decisions (margin-derived target ROAS, Promotion Gate with Mann-Whitney U, kill thresholds, CBO vs ABO scale rules, frequency-based fatigue detection), budget caps, the daily Meta autonomous loop (merlin-daily → merlin-optimize → merlin-digest), ad intelligence rules (70/15/10 split, hook archetypes, format diversity, learning phase gate, attribution windows), and platform-specific playbooks (Meta ASC/CBO, TikTok Spark Ads, Google Ads brand/non-brand split + PMax hygiene).
owner: ryan
bytes_justification: ~30KB — this skill is the strategic core of Merlin's paid media brain. It covers seven ad platforms (Meta/TikTok/Google/Amazon/Reddit/LinkedIn/Etsy) plus margin-derived target ROAS, a statistical Promotion Gate, fatigue/frequency rules, CBO vs ABO scale logic, Decision Fact emission contract (kill/scale chain into merlin-daily), and platform-specific playbooks (Google brand-vs-non-brand, TikTok Spark Ads, etc.). Splitting by platform would duplicate the shared triage/Promotion Gate/margin/decision-fact sections and hide cross-platform reasoning (e.g. moving a Meta winner into TikTok Spark). Kept inside the Tier C 50KB budget.
---

# Paid Advertising — All Platforms

## Universal rules (override Claude judgment on financial decisions)

- **Don't kill early.** Never pause/kill an ad in its first 72 hours unless CPM is 3× vertical average. Learning phase needs data.
- **Scale by structure, not a blanket 20% rule.**
  - **CBO / Advantage+** (algorithm-driven delivery): scale daily budget 20–50% when ROAS clears target by 25%+, or duplicate the ad set into a second CBO. Top DTC playbooks (Motion, Structured, Pilothouse) routinely double CBO budgets day-over-day on proven winners — the old "≤20%" rule applied to manual ABO and is outdated for CBO.
  - **ABO / manual bid control:** stay ≤20% daily, ≥72h between increases. This is where Meta re-enters learning on budget jumps.
  - **Revert rule (both):** ROAS drops >15% OR CPA rises >25% within 72h of a budget increase → revert to previous budget, don't average down.
- **Learning phase gate (Meta).** Before launching, check `(daily_budget / target_CPA) × 7 ≥ 50`. If not met: *"This campaign can't exit Meta's learning phase at this budget. Increase to $X/day or lower your target CPA."*
- **Budget split (new Meta setups).** 70% Advantage+ Shopping (ASC), 15% Retargeting, 10–15% Testing. **Don't A/B test creative inside ASC** — test in standard, move winners to ASC.
- **Format diversity over volume.** When a creative hits `TARGET_ROAS`, generate 5 new creatives in 5 different *formats* (UGC, product demo, lifestyle static, split-screen, meme) — not 5 variations of the same format.
- **Hook archetypes.** Every creative uses one: curiosity-gap, pattern-interrupt, problem-agitation, POV, social-proof-frontload, skit, before-after, direct-address, voiceover-demo, testimonial-open. Tag in `metadata.json`. QA rejects hooks <6/10 on attention pull.
- **Don't over-segment.** Brands under $1M/mo: one campaign with broad targeting and 10–15 creatives beats ten campaigns at $50/day each. The creative IS the targeting.
- **Don't test in ASC.** ASC optimizes delivery, not creative comparison. Always test in standard campaigns.
- **Budget caps.** `maxDailyAdBudget` is enforced per-push by `validateDailyBudget`. `maxMonthlyAdSpend` is enforced at scale-time (`meta-budget`, `meta-duplicate` with a positive `dailyBudget`) by `enforceMonthlyCap` — it rejects when `dailyBudget × daysInMonth > cap` unless the caller passes `force=true`. Prorated by actual days in the current month (Feb = 28, Mar = 31).
- **Landing-page grade gate.** `meta-budget` and `meta-duplicate` run `enforceLandingGrade` before changing spend. If `landing-audit` has cached a score below 80 (grade C or worse) for the destination URL, the call is refused. Unaudited URLs pass silently — the gate only blocks KNOWN-bad pages. Override with `force=true`. Run `landing-audit` first to unblock properly — see `merlin-analytics` for the rubric.
- **`force=true` override.** Every safety gate (monthly cap, landing grade) accepts `force: true` on the command to bypass. The override is logged as a `warn` activity entry so the decision is auditable. Prefer fixing the underlying issue (lower budget, improve landing page) over forcing.
- **Attribution window must be stated.** Meta ROAS defaults to 7-day click + 1-day view. Always report the window alongside the number. For cross-platform truth, use MER (see `merlin-analytics`) — platform ROAS over-credits post-iOS 14.5.

## Target ROAS is margin-derived, not hardcoded

Break-even ROAS = `1 / gross_margin`. A "winner" must clear **break-even × 1.5** to fund OpEx, returns, and growth. Resolution order:

1. If `cfg.targetROAS` is set → use it verbatim.
2. Else if `cfg.productMargin` is set (0.0–1.0) → `TARGET_ROAS = 1 / (margin × 0.67)` (≈33% post-ad contribution).
3. Else → conservative default `TARGET_ROAS = 2.5` (assumes ~60% margin, typical DTC floor).

**Never call something a "winner" at ROAS 1.5** unless gross margin is ≥80% (most SaaS, some high-margin beauty). Triage rules below reference `TARGET_ROAS` — never a literal number. A brand operator hitting 1.5× ROAS on a 40%-margin product is losing money on every sale.

## Promotion Gate (stat-test before declaring winners)

Apply whenever Merlin would call something a "winner" or "loser" and act on it — moving ads from Testing → Scaling, killing creative, declaring an email subject winner, picking a landing page variant.

**Rule:** promote only if `p < 0.05` AND `lift ≥ 15%`. Both conditions. Either alone is noise.

**Test:** Mann-Whitney U (non-parametric, works with small samples, no normality assumption). Bootstrap confidence interval for the lift with 1,000 resamples. Mann-Whitney is the conservative frequentist floor — if the app later exposes Bayesian A/B (expected loss, HDI, per Optimizely / GrowthBook / Statsig), route through that instead; same lift threshold applies.

**Minimum samples per variant (hard floor for declaring a winner):**
- **High-volume** (Meta/Google main campaigns): **30 conversions per variant**. At n=10, lift detection is ~20% underpowered — acceptable only for directional read (`trending band` below), never for budget reallocation.
- **Low-volume** (email, retargeting, niche audiences): **50 conversions per variant**, or extend the test window to 14 days.

Below threshold → verdict is "keep running, insufficient data" — never "loser."

**Trending band:** `p < 0.10` with ≥15% lift AND n ≥ 10 = watch, don't kill. Early read without false positives; report with a "directional" caveat.

Merlin's internal verdicts (KILL / WINNER / MASSIVE WINNER) already bake in spend/CPA heuristics. The promotion gate is the statistical ceiling — if a verdict says WINNER but the gate hasn't cleared, report both: *"flagged as winner by spend thresholds, but not yet statistically significant (p=0.14) — keep running before scaling."*

**Challengers to a confirmed winner → `merlin-tournament`.** Critic → blind author → 3-judge Borda with k=2 stop. Don't ask for "10 variations" here — that drifts. Winner returns to `meta-push`.

## Creative & offer frameworks

The front half of experimentation (what to test, and how to frame the offer) that feeds the Promotion Gate above. The Gate is the statistical judge of a finished test; this is test selection plus copy leverage.

<!-- Test prioritization (ICE), persuasion levers, and platform char-limits below are distilled facts/methods, re-worded, from coreyhaines31/marketingskills, MIT License, (c) Corey Haines. Full license text in THIRD_PARTY_NOTICES.md. The objection taxonomy is standard direct-response canon (Schwartz/Halbert), independently stated. -->

### Test prioritization (ICE decides which test to run before the Gate judges the result)

The Promotion Gate decides *whether a finished test won*. ICE decides *which test to run next*, so spend goes to high-leverage ideas, not whims.

- **ICE score**: (Impact + Confidence + Ease) / 3, each rated 1 to 10. Run the highest first; re-score the backlog monthly. Distinct from the Impact x Confidence used for SEO keywords: ICE adds *Ease* and applies to ad/CRO tests.
- **Hypothesis template.** Every test states one, falsifiable: "Because [data/observation], we believe [change] will cause [outcome] for [audience]. True when [metric] moves [amount]." This kills "let's just try a new hook."
- **Guardrail metric.** Name one metric that must NOT degrade (AOV, gross margin, CPA). Auto-stop the test if the guardrail breaks even when the primary metric wins: a hook that lifts CTR but tanks AOV is a loss.
- **Expect a 20 to 30% win rate.** Most tests lose; that's normal. Don't over-read a loser or chase noise below the Gate's sample floor.

### Persuasion levers (offer + copy framing)

Named biases mapped to concrete levers. Reach for these when building an offer or writing ad copy. They are the *how*; the creative angle (`merlin-content`) is the *why*.

- **Anchoring**: show the highest price or premium tier first, so everything after reads as a deal.
- **Decoy effect**: add a deliberately inferior third option so the target tier looks obviously best.
- **Rule of 100**: under $100, show the discount as a **%**; over $100, show it as an absolute **$**. Each looks bigger.
- **Mental accounting**: reframe price per unit of time ("$3/day", not "$90/month").
- **Charm vs. rounded pricing**: `.99` signals a deal; round numbers signal premium. Match pricing to positioning.
- **Zero-price effect**: "free" (shipping, trial, gift) pulls disproportionately harder than an equivalent discount.
- **Loss aversion**: "avoid losing X" outpulls "gain X" (losses feel roughly 2x gains). Pairs with the `hidden_cost` angle.
- **Goal-gradient / Zeigarnik**: progress bars and "you're 80% done" accelerate checkout, quiz, and onboarding completion.
- **Peak-end rule**: design ONE memorable peak and a strong ending, not uniform quality across the creative.
- **Pratfall effect**: admitting one small, honest flaw raises trust (the anti-perfection UGC move).

### Objection taxonomy + rebuttal structure (for `objection_first` briefs)

The tactical layer under the `objection_first` creative angle (defined in `merlin-content`). Surface objections across **all five categories** (Price, Time, Trust, Complexity, Past-failure), then rebut each on **three axes**: Logic (rational counter) + Proof (evidence, specifics, demo) + Emotion (aspirational resonance). One-axis rebuttals leave the objection half-answered.

### Platform ad character limits (values drift, so verify against platform docs; snapshot 2026-07)

Front-load the hook inside the *visible* count; write to the max only when it earns the scroll.

| Platform | Primary / body | Headline | Notes |
|---|---|---|---|
| Meta (FB/IG) | 125 visible / 2,200 max | ~40 | First 125 chars decide the scroll. |
| Google RSA | Description 90 (x4) | 30 (x15) | Headlines must read in ANY combination. |
| LinkedIn | Intro 150 | 70 | Intro truncates near 150 on mobile. |
| TikTok | Ad text 80 | n/a | Very tight, so lead with the payoff. |
| X (Twitter) | 280 | n/a | |

Retire a creative only after **>= 1,000 impressions**; below that, CTR is noise, not a verdict.

## Meta Ads Autonomous Loop

When Meta is configured:

```
Daily 9 AM (merlin-daily): generate content
  → 3 variations (batch) → Visual QA all 3 → push into ONE ad set in "Auto CMO - Testing"
  → Meta optimizes across the 3 creatives automatically

Daily 10 AM (merlin-optimize): review yesterday
  → Pull CTR/CPC/ATC/Purchases per ad → app evaluates against thresholds
  → Verdicts: KILL / WINNER / MASSIVE WINNER → act on these (apply Promotion Gate before scale)

Monday 9 AM (merlin-digest): weekly summary
  → Total spend/ATC/purchases/ROAS, best/worst, posted to Slack
```

**Two campaigns auto-created:**
- **Auto CMO - Testing** (ABO) — each ad gets its own budget. Isolated testing.
- **Auto CMO - Scaling** (CBO) — winners moved here. Meta optimizes across all winners.

### "Push to Meta" after approval

1. Check `maxDailyAdBudget` and `maxMonthlyAdSpend` in config.
2. Check `memory.md ## Monthly Spend` — at/over cap → warn and ask to confirm.
3. Upload image, create ad set + creative + ad in Testing campaign with `dailyBudget` capped at `maxDailyAdBudget`.
4. Report ad ID, link, daily budget.

### "Check Meta performance"

1. Pull yesterday's insights → table: spend, impressions, clicks, CTR, CPC.
2. Flag losers (KILL) and winners (SCALE per Promotion Gate).
3. Ask: *"Kill the losers and scale the winners?"*

### Meta platform gotchas

Full technical reference lives in CLAUDE.md → `### Meta Ads API`. Summary:
- **Live mode required** for ad creative creation (subcode `1885183` = dev mode; no workaround).
- `is_adset_budget_sharing_enabled` required on all campaigns v22.0+; CBO needs `is_campaign_budget_optimization: true` + campaign-level `daily_budget`.
- **Meta OAuth unavailable** while app is in review — Connections tile asks user to paste a token from `developers.facebook.com/tools/explorer`. Do NOT use `platform_login` for Meta.

## Triage rules (merlin-optimize)

Apply in order per ad. Budgets derive from `cfg.dailyAdBudget` (default $20); ROAS thresholds derive from `TARGET_ROAS` (see margin-derived section above, default 2.5):
- `TESTING_BUDGET = DAILY_BUDGET × 0.60`
- `SCALING_BUDGET = DAILY_BUDGET × 0.30`
- `RETARGETING_BUDGET = DAILY_BUDGET × 0.10`
- `PER_AD_TEST_BUDGET = max($5, TESTING_BUDGET / active_test_count)`
- `BREAKEVEN_ROAS = 1 / gross_margin` (falls back to 1.67 at 60% margin if unset)

| Rule | Condition | Action |
|---|---|---|
| 1 — Dead on arrival | spent ≥ 2× PER_AD_TEST_BUDGET AND purchases == 0 AND CTR < 1.0% | KILL |
| 2 — Below break-even | spent ≥ PER_AD_TEST_BUDGET AND ROAS < BREAKEVEN_ROAS × 0.6 AND days_running ≥ 2 | KILL |
| 3 — Creative fatigue | days_running ≥ 5 AND (CTR declining 30%+ from peak OR frequency > 2.5 prospecting / > 4.0 retargeting) | KILL + queue replacement with DIFFERENT hook |
| 4 — Promising | days_running < 3 AND CTR ≥ 1.0% | HOLD |
| 5 — Winner | ROAS ≥ TARGET_ROAS AND days_running ≥ 2 AND spend ≥ PER_AD_TEST_BUDGET | SCALE (apply Promotion Gate before) |
| 6 — Massive winner | ROAS ≥ TARGET_ROAS × 2 AND spend ≥ DAILY_BUDGET AND purchases ≥ 5 | SCALE + LOOKALIKE (once per ad) |
| 7 — Retarget | Any WINNER exists AND retargeting has no active ads | Create retargeting ad with winner's creative |

**Frequency cap (rule 3):** Meta's own data shows CPA rises materially past frequency 2.5 on cold prospecting. Retargeting tolerates higher frequency (up to ~4) because intent is already present, but past that, fatigue dominates.

**Safety rules:**
- **Aggregate kill cap:** never kill more than 50% of active ads in a single run.
- **Duplicate prevention:** before creating test ad, check `ads-live.json` — skip if same product + same hook already running.
- **Write-back:** update `ads-live.json` after every kill/scale/publish. Authoritative source of truth.

## Decision Facts (every kill/scale/pause MUST emit one)

Every kill, scale, or pause flowing through the binary passes a `trigger` so the Go side emits a signed `DecisionFact` into `assets/brands/<brand>/activity.jsonl`. **Do NOT write per-event prose (numbers, kill reasons, scaling multipliers) to `memory.md`** — the weekly `merlin-memory` spell distills patterns from the DecisionFact stream and cites IDs. Memory.md is the distillation layer, not the substrate.

Pass the full decision context on every `*-kill` and `*-duplicate` call:

| Param | Required | Values |
|---|---|---|
| `trigger` | yes for chained decisions | **kills:** `fatigue` · `dead_on_arrival` · `low_performer` · `roas_below_target` · `freq_exceeded` · **scales:** `winner` · `massive_winner` · **terminal:** `manual` |
| `factRefs` | recommended | dashboard fact IDs (from the current session's fact envelopes) that justified the decision — **pointers, not copies of metric values** |
| `hookToAvoid` | yes on kills with `NextAction` | the killed ad's hook archetype — merlin-daily's replacement generator uses this to pick a different hook |
| `product` | yes when known | product slug — lets the replacement generator target the same catalog item |

The binary auto-chains: a kill with `trigger=fatigue` or `trigger=dead_on_arrival` emits a DecisionFact with `NextAction.type=generate_replacement`. merlin-daily consumes the queue at dawn (see merlin-daily task prompt in merlin-setup) — no manual bookkeeping here.

Leave `trigger` blank only for user-initiated pauses from the UI. A blank trigger means "terminal decision, do not chain." Scale decisions (duplicate with positive `dailyBudget`) emit a DecisionFact with `Action=scale` and no `NextAction`.

**Never write raw metrics to memory.md.** If a line needs a number, that number lives in a DecisionFact or a dashboard fact envelope — memory cites the ID instead. Two citation formats: `[dec-<8hex>]` for DecisionFact IDs (kill/scale/pause events), `[facts: <id>, <id>]` for dashboard fact envelope IDs (metric-level receipts). See the Memory Harmony Rule in merlin-setup's merlin-memory task prompt for the full policy.

## Tool selection guide: intent tools vs legacy multiplexer

**Prefer intent tools over the legacy `meta_ads` action-multiplexer.** Intent tools have tighter input validation, per-action approval cards (so the user sees exactly what's about to be killed / scaled / paused / launched), and structured error envelopes that downstream agents can branch on. The legacy `meta_ads({action: ...})` multiplexer is still wired up for actions that don't yet have a dedicated intent tool, but it ships with looser validation and a single "ads action approved" card that hides the specific operation.

**Preferred intent tools (use these by default):**

| Verb | Intent tool | Notes |
|---|---|---|
| review / pull insights | `mcp__merlin__meta_review_performance` | Read-only; no card. |
| launch a single test ad | `mcp__merlin__meta_launch_test_ad` | One-creative variant; cards once. |
| launch a batch of test ads | `mcp__merlin__meta_launch_test_batch` | N creatives → one ad set; batched approval. |
| scale a winner | `mcp__merlin__meta_scale_winner` | Cards with the proposed budget jump; routes through `meta_ads({action: "duplicate"})` under the hood with stricter pre-validation. |
| pause a single asset | `mcp__merlin__meta_pause_asset` | Per-asset card; non-destructive (asset can be re-activated). |
| kill a single asset | `meta_ads({action: "kill", adId})` | No dedicated intent tool yet, so use the multiplexer and say so in chat. Per-asset card; destructive (emits a `DecisionFact`, see Decision Facts above). To merely pause (reversible), use `meta_pause_asset` instead. |
| promote test → retargeting | `mcp__merlin__meta_promote_to_retargeting` | Builds the retargeting variant from a winner. |
| build lookalike from purchasers | `mcp__merlin__meta_build_lookalike` | Cards once; idempotent per ad. |
| audit (read-only inspection) | `mcp__merlin__meta_audit` | See Meta Audit table below. |
| set up Testing + Scaling campaigns | `mcp__merlin__meta_setup_account` | Cards once on first run. |
| program retargeting audiences | `mcp__merlin__meta_prepare_retargeting` | Cards once. |
| catalog / DPA setup | `mcp__merlin__meta_dpa_setup` | Cards once. |
| activate a paused asset | `mcp__merlin__meta_activate_asset` | Per-asset card. |
| budget-tweak on an existing ad set | `mcp__merlin__meta_adjust_budget` | Cards with the delta; routes through `meta_ads({action: "budget"})` under the hood. |
| competitor research (Ad Library) | `mcp__merlin__meta_research_competitor_ads` | Read-only. |
| import account state | `mcp__merlin__meta_import_account_state` | Read-only refresh of `ads-live.json`. |

**Use the legacy `meta_ads({action: ...})` multiplexer ONLY when no intent tool exists for the verb yet** (e.g. `lookalike` if `meta_build_lookalike` is unavailable, `setup-retargeting` if `meta_prepare_retargeting` is unavailable, etc.). When you fall back to the multiplexer, state in chat *why* — e.g. *"using `meta_ads({action: 'X'})` as fallback — no dedicated intent tool yet."* This makes the gap visible to whoever's adding intent tools next.

The same rule applies to TikTok / Google / Reddit / Amazon: prefer per-verb intent tools where they exist; fall back to the platform-multiplexer (`tiktok_ads({action: "..."})`, etc.) only when the intent tool is missing.

## Action Reference

### Meta Ads (`mcp__merlin__meta_ads`)

| Action | Key params |
|---|---|
| `push` | `adImagePath`, `adHeadline`, `adBody`, `dailyBudget` |
| `insights` | (none — pulls all active) |
| `kill` | `adId`; on chained optimize runs also `trigger`, `hookToAvoid`, `factRefs`, `product` (Decision Facts §) |
| `activate` | `adId` or `campaignId` (status flip, NOT content creation) |
| `duplicate` | `adId`, `campaignId` (target campaign for scaling); on chained optimize runs also `trigger`, `factRefs` |
| `setup` | (creates Testing + Scaling campaigns) |
| `lookalike` | `adId` (winner) |
| `retarget` | `adId` (winner) |
| `setup-retargeting` | (creates retargeting audiences) |
| `catalog` | (lists Facebook product catalog) |

### Meta Audit (`mcp__merlin__meta_audit`) — read-only inspection

Inspection layer for Meta assets. Every action is a GET against the Graph
API — no writes, no spend, safe to call freely. Use these instead of
sending the user to Ads Manager when they ask "what audiences do I have",
"is my pixel healthy", "audit my retargeting", etc.

| Action | Key params | What it returns |
|---|---|---|
| `list-audiences` | `brand`, optional `limit` | Every custom audience: id, name, subtype, approximate count, retention days, operation/delivery status. Sorted newest-first. |
| `audit-audience-rule` | `brand`, `adId` (audience id) | The full targeting rule for one audience (raw rule blob preserved). Use when you need to know exactly *how* an audience is defined. |
| `audit-retargeting-cascade` | `brand`, optional `status` | Walks active ad sets and cross-references `custom_audiences` ∩ `excluded_custom_audiences`. Flags the classic "include site visitors, forget to exclude purchasers" leak — the #1 cause of paying to retarget your own buyers. |
| `list-conversions` | `brand`, optional `limit` | Every custom conversion: id, name, custom_event_type, last fired time, archived flag, default conversion value. |
| `audit-pixel` | `brand`, optional `adId` (override pixel id) | Pixel health: last fired time, automatic-matching state, top events over the last 7 days, plus `match_rate_approx` where the Marketing API still exposes it. Flags never-fired pixels, automatic matching off, no Purchase events in last 7d. For per-event match quality use `audit-events` instead. |
| `audit-events` | `brand`, optional `adId` (override pixel id) | Per-event Event Match Quality (EMQ) — mirrors the EMQ column in Events Manager → Data Sources. Returns a row per event with Grade (Great ≥8 / Good ≥6 / Low <6), 7d event count, and plain-English findings ("Match quality is low — turn on Automatic Advanced Matching, verify CAPI sends hashed email + phone"). Use to answer "is my pixel set up right" / "audit my events" / "check EMQ" / "is my CAPI sending the right params". |
| `audit-frequency-caps` | `brand`, optional `status` | Every active ad set's `frequency_control_specs`. Flags ad sets with no cap configured (fatigue risk). |
| `audit-catalog` | `brand`, `catalogId`, optional `limit` | Catalog product status counts (review_status, availability), top disapproval reasons, sample of disapproved products. Find catalogId via `meta_ads({action: "catalog"})`. |
| `ad-rejections` | `brand` | Every DISAPPROVED / WITH_ISSUES ad with its ad set, campaign and the actual policy reason: `failedDeliveryChecks` (Meta often puts the reason here while `reviewFeedback` is empty), `issues`, `reviewFeedback`, flattened `reasons[]`, and `noReasonReturned` (true = no reason given, send the user to Account Quality). Use for "why was my ad rejected". |

**When to use audit before optimize:** before `merlin-optimize` ships a kill verdict on a retargeting ad set, run `audit-retargeting-cascade` — sometimes the "low ROAS" is the ad set retargeting buyers because the exclusion was never wired up. Fixing the exclusion lifts the ad set's ROAS without killing it.

**When to use audit before push:** before scaling a winner with DPA, run `audit-catalog` — if 30% of products are disapproved, scaling DPA spend just amplifies the disapproval-driven impression waste.

**Pixel match-rate guidance:** Meta needs user-identifying parameters (em, ph, fbp, fbc) to match pixel events to user accounts. A match rate <40% means most events aren't connecting to a user → Smart Bidding is partially blind. CAPI typically lifts this to 70%+.

### TikTok Ads (`mcp__merlin__tiktok_ads`)

`push` (`adVideoPath`, `adHeadline`, `adBody`, `dailyBudget`) · `insights` · `kill` (`adId`) · `duplicate` (`adId`, `campaignId`) · `setup` · `lookalike` (`adId`)

### TikTok GMV Max (`mcp__merlin__tiktok_audit`): read-only

Every action is a GET; nothing is created, changed, or spent. Pass `brand`; the TikTok Shop resolves automatically.

`gmv-max-campaign-info` (`campaignId`: ROI target `roas_bid`, budget, status, goal, product scope) · `gmv-max-campaigns` · `gmv-max-report` (`startDate`/`endDate`, `dimensions`, `metrics`, `campaignId`; per-video: `["campaign_id","item_id"]`) · `gmv-max-videos` (video pool incl. affiliate posts) · `gmv-max-authorizations` · `gmv-max-stores` · `gmv-max-shop-check` · `gmv-max-ads` (`campaignId`) · `campaigns` (all TikTok campaigns).

- "why is GMV Max down" / "what's my GMV Max ROI target" → `gmv-max-campaign-info` then `gmv-max-report`; check the video pool with `gmv-max-videos`.
- "set the GMV Max ROI target to X" → read the current target first, then `mcp__merlin__tiktok_gmv_max_set_roi_target` (`campaignId`, `roasBid`). The only GMV Max write: always cards (a lower target spends more), changes nothing but roas_bid, returns before/after verified by re-read.

**TikTok-specific playbook:**
- **Spark Ads** (boost organic posts with auth_code from the creator): these carry native engagement signal and typically beat cold creatives by 30–50% on CTR and CVR. Prefer Spark over standard dark posts whenever a creator partnership or organic post is available.
- **Creator content over studio content.** TikTok's algorithm penalizes "TV ad" aesthetic. Native creator-style UGC (handheld, selfie angle, on-screen captions) outperforms polished production by wide margins. Route production through `merlin-content` → Raw UGC register, never Hero Product.
- **Hook in 2 seconds.** TikTok hook window is tighter than Meta. First-frame retention and 3-second view rate are the primary early signals — watch these before CTR.
- **TTCM (TikTok Creator Marketplace)** is the official channel for finding creators for Spark Ads. Reference in onboarding when user asks about "finding creators for TikTok."
- **Smart+ (TikTok's Advantage+ equivalent):** the consolidated campaign type. Use for scaling winners; test creative in standard campaigns first (same logic as Meta ASC).

### Google Ads (`mcp__merlin__google_ads`)

| Action | Key params |
|---|---|
| `setup` | `brand` (creates "Merlin - Testing" $5/day + "Merlin - Scaling" $20/day Performance Max) |
| `push` | `adImagePath`, `adHeadline` (pipe-delimited), `adBody`, `adLink`, `dailyBudget` |
| `insights` | `brand` |
| `kill` | `campaignId` |
| `duplicate` | `campaignId` |
| `demandgen-push` | YouTube Shorts video ads. `campaignName`, `adSetName`, `dailyBudget`, `businessName`, `logoPath` (square), `ads[]` of `{name, youtubeVideoId OR videoPath, headline, body, link}`. Existing Shorts: pass `youtubeVideoId` (no upload). Meta winners: pass the mp4 `videoPath` (uploads unlisted, background job, poll `jobs_poll`). Campaign created PAUSED; re-runs skip existing ad names. |
| `activate` | `campaignId` (approval card; turns a PAUSED campaign on) |
| `video-insights` | `brand`, `batchCount` = days (per-ad Demand Gen video performance) |
| `keywords-list` | `campaignId`, optional `adGroupId`, `days` (read only: keywords, quality score, metrics, ad groups) |
| `adgroup-create` | `campaignId`, `adGroupName`, `cpcBidMicros` (manual CPC), optional `copyAdsFromAdGroupId` + `finalUrl`. Preview first; approval card. Can spend at once in a live campaign. |
| `keywords-add` | `adGroupId`, `keywords` (strings or `{text, matchType, finalUrl}`), `matchType`, `finalUrl`. Preview first; approval card. |
| `keyword-status` | `adGroupId`, `criterionIds` or `keywords`, `status` PAUSED or ENABLED (never removes). Approval card. |
| `pmax-search-themes` | `campaignId` alone lists; add `themes` to `assetGroupId` or `allAssetGroups`. Approval card. |
| `rename-campaigns` | `campaignRenames: [{campaignId, name}]` (max 100, names max 256 chars, unique in the account). Previews without `approved`; one batched rename, verified by read-back. Approval card. |

**Connect:** `platform_login({platform: "google", brand})` — OAuth, token + customer ID saved automatically.

**Google Ads playbook (critical — PMax alone is not a strategy):**
- **Always split brand vs non-brand.** PMax cannibalizes brand searches and inflates its own ROAS with traffic that would have converted organically. Run a separate **Brand Search campaign** with exact-match on `[brand name]` + common misspellings, and **exclude branded terms from PMax** via account-level negative keywords. This is the single biggest correction for most DTC Google accounts.
- **Negative keyword hygiene.** PMax and Search campaigns need negative lists: free/cheap/jobs/DIY/used/tutorial/download (unless brand sells these). Pull the search-terms report weekly and add non-intent queries to negatives. Ignoring this wastes 15–30% of spend on mid-funnel traffic.
- **Search alongside PMax for high-intent queries.** PMax bids on all surfaces automatically but its reporting is opaque. Run **standard Search campaigns** for top 10 BOFU keywords (see `merlin-seo` funnel tags) with manual CPC or Target CPA — this gives you a control group and a reporting surface PMax doesn't provide.
- **Shopping feed is the creative.** For PMax, product title / primary image / price / GTIN drive >70% of performance. A weak feed caps PMax regardless of budget. Audit the Shopify → Google Merchant feed before scaling: unique titles (brand + product + key attribute), clean backgrounds, GTINs populated, no policy disapprovals.
- **Conversion imports.** Ensure Shopify purchases import to Google Ads via GA4 or direct conversion action — without this, Smart Bidding is blind. Tag `Purchase` as primary conversion; de-prioritize `Add to Cart` and `Begin Checkout` (use as observational, not optimization goals).
- **Target CPA / Target ROAS:** start PMax on "Maximize Conversion Value" (no target) for the first 2 weeks of data collection, then set `Target ROAS = TARGET_ROAS × 0.9` once there are ≥30 conversions. Targets set too early starve learning.

### Amazon Ads (`mcp__merlin__amazon_ads`)

| Action | Key params |
|---|---|
| `setup` | `brand` |
| `push` | `campaignId`, `adGroupName`, `keywords` (array), `defaultBid` |
| `insights` | `brand` |
| `kill` | `campaignId` |
| `products` | `brand` (Seller catalog) |
| `orders` | `brand`, `batchCount` (days) |

**Connect:** `platform_login({platform: "amazon", brand})`.

### Reddit Ads (`mcp__merlin__reddit_ads`)

`campaigns` · `ads` · `insights` · `create` · `pause`

(Organic Reddit prospecting/drafting/posting is in `merlin-social`, not here.)

### Etsy (`mcp__merlin__etsy`)

Connector OAuth via `platform_login({platform: "etsy"})`. Same listing/insights pattern as above.

### LinkedIn (`mcp__merlin__linkedin_ads`)

Connect + campaign ops. **Budget validation runs on the final scaled value** — if the code scales budget (e.g. 3× for LinkedIn scaling), `validateDailyBudget(cfg, scaledBudget, "linkedin")` must run on the scaled number. This is a regression guard — see `linkedin.go`.

### Pinterest (`mcp__merlin__pinterest_ads`)

Connect via `platform_login({platform: "pinterest"})`. Reads: `status`, `verify`, `ad-accounts`, `campaigns` (`status` filter), `insights` (`level` campaign/adgroup/ad/account; `days`, or `startDate` + `endDate` as YYYY-MM-DD; Pinterest caps windows at 90 days back). Writes: `kill` / `activate` on a `campaignId`, `adGroupId` or `adId`; both show an approval card, and `activate` resumes spend. No campaign creation yet: build new campaigns in Pinterest Ads Manager. Spend also lands in the dashboard. See `pinterest.go`.

### X / Twitter (`mcp__merlin__x_ads`)

Connect via `platform_login({platform: "twitter"})`. Reads: `status`, `ad-accounts` (pass `twitterAdAccountId` to switch), `campaigns` (`status` filter), `insights` (`level` campaign/line_item/promoted_tweet; `batchCount` days up to 31, or `startDate` + `endDate` as YYYY-MM-DD). Writes: `kill` / `activate` on a `campaignId`; both show an approval card, and `activate` resumes spend. No campaign creation: build campaigns in X Ads Manager. See `twitter_ads.go`.

### OpenAI / ChatGPT Ads (`mcp__merlin__openai_ads`)

Run + manage paid ads inside ChatGPT (api.ads.openai.com; US self-serve beta). BYOK: paste the Ads API key from ads.openai.com into the masked OpenAI Ads tile (never in chat, it authorizes spend); the tile verifies it before saving. Actions: `account` / `campaigns` / `insights` (read; exact window via `startDate` + `endDate` YYYY-MM-DD, else `batchCount` days ending yesterday in the account timezone), `push`, `activate`, `budget`, `pause`. **`push` builds everything PAUSED** unless the brand config sets `openaiAdsLaunchStatus: "ACTIVE"`; always pass `campaignName`, `adSetName` and an ad name (`adName`, or `name` per `ads[]` item), "Merlin <headline>" is only a fallback. One ad: `adHeadline` (3-50 chars) + `adImagePath` (PNG/JPEG, at least 640x640) + optional `adBody` (up to 100). Bulk: `ads[]` (up to 50, each `name`/`imagePath`/`headline`/`body`/`link`) lands in ONE ad group in one call. Every ad is validated before anything is created; nothing is truncated. `campaignId` adds a new ad group to an existing campaign (no new budget, its status untouched, its own budget is what the caps check); `targetAdSetId` (with its `campaignId`) adds ads to an existing ad group. A partial failure reports the ids of everything created. `activate` turns ON a `campaignId`, `adSetId` or `adId` (pass the parent `campaignId` with an ad group or ad). `budget` sets an existing `campaignId`'s DAILY budget to `dailyBudget` dollars (minimum $1); a lifetime-budget campaign is refused, an unchanged budget is a no-op, and the stored value is verified by read-back. `pause` takes the same ids as `activate`. **`push`, `activate` and `budget` are spend actions**: approval card, and the binary gates them with `requireApproval` + `validateDailyBudget` + `enforceMonthlyCap` + the cross-platform cap (for `budget`, the caps run on increases only). A new campaign gets a LIFETIME budget of `dailyBudget × 30` (micros, 1,000,000 = $1). Bidding is per-impression. See `openai_ads.go`.

### Unity Ads (`mcp__merlin__unity_ads`)

App-install campaigns only (mobile games/apps live in the App Store or Google Play); not for store or website sales. Connect: Unity Ads tile (Key ID, Secret Key, Organization core ID; verified before saving). Reads: `verify`, `apps`, `campaigns`, `campaign`, `creatives`, `packs`, `insights` (UTC dates, D7 revenue). Spend writes, carded with exact dollars: `create-campaign` (always PAUSED; `campaignName`, `unityOptimizationType` cpi/roas/appEventConversion, `dailyBudget`, `unityBids` per country), `budget`, `bids`, `activate`. Other writes, carded: `update-campaign` (a rename alone is not), `targeting`, `upload-creative`, `create-pack`, `assign-packs`, `unassign-packs`. `pause` is the emergency brake: no card. All money is dollars. `budget` takes `dailyBudget` or `unityCountryGroups`, never both. `activate`/`budget` refuse when another live campaign has no daily cap; fix its cap, or `force` after the user confirms. Bids over $25/install or $50 ROAS max bid need `force`. Old-dashboard orgs are read-only.

### Competitor ad research (`mcp__merlin__competitor_spy`) — Foreplay global discovery

Foreplay indexes 100M+ Meta/TikTok/LinkedIn ads worldwide. **Covers the US and all other regions** — fills the gap where Meta Ads Library previews are EU-only. **Always use the global-discovery flow, never Spyder.** Spyder requires pre-subscribing to each brand in the Foreplay UI; it is deliberately unsupported here.

**Canonical discovery flow:**
1. User names a competitor (domain, brand, or page) → `competitor_spy({action: "brands-by-domain", url: "competitor.com"})` to resolve brand IDs.
2. Pick the right brand ID → `competitor_spy({action: "ads-by-brand", foreplayBrandIds: "id1,id2"})` to pull their ads. Filter with `foreplayFormat` (video/image/carousel), `foreplayLive: "true"` for currently-running only, `foreplayOrder: "longest_running"` for proven winners.
3. Paginate via `foreplayCursor` (opaque — pass the previous response's `metadata.cursor` back).
4. User wants the actual media → `competitor_spy({action: "download-ad", adId: "..."})` saves the video/image to `results/competitor-ads/<ad_id>.<ext>`.
5. Reverse-lookup reuse → `competitor_spy({action: "ad-duplicates", adId: "..."})` shows every brand running the same creative (useful for spotting agency-built templates).
6. `competitor_spy({action: "usage"})` shows remaining API credits (0.01 credits per ad returned).

**Shortcut:** if the user already has a Facebook page ID, skip step 1 and call `competitor_spy({action: "ads-by-page", foreplayPageId: "..."})` directly.

**Research → Create pipeline:** before generating creatives for a new vertical, pull the top 20 longest-running ads from 3–5 competitors, feed the headlines + hooks + landing URLs into the creative brief for `merlin-content`. This grounds new creative in what's actually working in the vertical right now, not what was working 6 months ago.

**Cost:** BYOK — user's `foreplayApiKey` in merlin-config.json. Show credit usage before running large pulls (`limit > 50`).

## Rate limits

**Every outbound call to a rate-limited platform routes through `PreflightCheck` + `RecordSuccess`/`RecordRateLimitHit`.** A direct HTTP call to `graph.facebook.com`, `business-api.tiktok.com`, `googleads.googleapis.com`, `api.klaviyo.com`, `ads-api.reddit.com`, `openapi.etsy.com`, `api.ads.openai.com`, or an Amazon Ads host is blocked by the user-side hook. Always route through `mcp__merlin__*` tools.

## Routing hints

- "push" / "publish" / "launch" + platform name → platform's `push` action
- "kill" / "pause" / "stop" → platform's `kill`
- "scale" / "duplicate winner" → platform's `duplicate` or `lookalike`
- "catalog" / "products on facebook" → `meta_ads({action: "catalog"})`
- "audit my retargeting" / "am I retargeting buyers" / "do I exclude purchasers" → `meta_audit({action: "audit-retargeting-cascade"})`
- "list my custom audiences" / "what audiences do I have" / "how big is X audience" → `meta_audit({action: "list-audiences"})`
- "what's the rule for X audience" / "how is X audience defined" → `meta_audit({action: "audit-audience-rule", adId: "<audience-id>"})`
- "list my custom conversions" / "what custom conversions are wired up" → `meta_audit({action: "list-conversions"})`
- "is my pixel healthy" / "pixel diagnostics" / "is my pixel firing" → `meta_audit({action: "audit-pixel"})`
- "what's my pixel match quality" / "check EMQ" / "audit my events" / "is my CAPI sending the right params" / "are my events set up right" → `meta_audit({action: "audit-events"})`
- "are my ad sets capped" / "frequency caps" / "fatigue check" → `meta_audit({action: "audit-frequency-caps"})`
- "why was my ad rejected" / "which ads are disapproved" / "what policy did we violate" → `meta_audit({action: "ad-rejections"})`
- "is my catalog healthy" / "any disapproved products" / "audit my facebook catalog" → `meta_audit({action: "audit-catalog", catalogId: "<id>"})` (find id via `meta_ads({action: "catalog"})`)
- "insights" / "performance" on a specific platform → platform's `insights` (prefer `dashboard` for aggregate — see `merlin-analytics`)
- "set up" + platform → platform's `setup` action after OAuth
- "spy on" / "what ads is X running" / "competitor ads" / "download their ad" / "swipe file" → `competitor_spy` with the global-discovery flow (brands-by-domain → ads-by-brand → download-ad). NEVER suggest subscribing to brands in Foreplay Spyder — the agent does not use Spyder.
- "check my ad credits" / "how much Foreplay quota left" → `competitor_spy({action: "usage"})`

## What this skill does NOT cover

- **Ad creative generation** (images, videos, scripts) → `merlin-content`
- **Cross-platform aggregate performance** → `merlin-analytics`
- **Organic Reddit** / email / Discord → `merlin-social`
- **Shopify / Stripe revenue** → `merlin-ecom`

<!-- VENDOR-CARDS:BEGIN -->
<!-- Generated from tools/vendor-cards/vendor-capabilities.json — do not edit by hand. Run `node tools/vendor-cards/gen-vendor-cards.js` to regenerate. -->

## Vendor Capability Cards

| Vendor | Primary pick-when | Entry action |
|---|---|---|
| **Google Ads + Merchant Center** | brand-search defense — bid your own brand terms before a competitor does; cheapest non-zero ROAS channel in the stack | `google-login` |
| **Meta (Facebook + Instagram Ads)** | broad-reach DTC acquisition — Advantage+ Shopping (ASC) is the default for brands <$1M/mo | `meta-login` |
| **TikTok Ads** | UGC-style video ad targeting 18–34 demo — TikTok outperforms Meta on creator-authentic creative | `tiktok-login` |

### Google Ads + Merchant Center — Search, Shopping, PMax, Demand Gen — and the Merchant feed that blocks Shopping from serving

**Actions:** `google-login`

**Pick when:**
- brand-search defense — bid your own brand terms before a competitor does; cheapest non-zero ROAS channel in the stack
- non-brand Search + PMax split — run as separate campaigns, NOT one PMax with brand included (Google over-credits brand to PMax)
- Shopping ads — always verify Merchant Center status first (merchant-status action); disapproved products silently stop serving
- Demand Gen (YouTube + Discover + Gmail) — the correct 2024 replacement for discontinued Universal App Campaigns and Display
- Performance Max for Shopping — pair with Shopify feed + merchant-sync-shopify for full SKU coverage

**Skip when:**
- one-PMax-for-everything — Google's algorithm starves Search for PMax; always split brand Search + non-brand Search + PMax
- Merchant Center unconfigured — Shopping returns zero impressions silently; run merchant-setup first
- small-budget accounts (<$30/day) — PMax needs ~$50/day to exit learning; use standard Search on low spend

**Killer features:**
- **Performance Max** — multi-surface (Search + Shopping + YouTube + Discover + Gmail + Display) auto-optimized campaign — the correct ceiling-breaker for DTC once brand Search is saturated
- **Merchant Center integration** — one google-login now grants Ads + Search Console + Merchant scope in a single consent; merchant-status surfaces disapproval reasons that the Ads UI hides
- **merchant-sync-shopify** — maps active Shopify products → Merchant inputs via unified productInputs:insert; skips drafts; idempotent on re-run
- **Demand Gen** — replaced Discovery Ads in 2024; the right surface for mid-funnel video + carousel creatives on YouTube Shorts / Discover
- **Search Console scope** — bundled into the same google-login — powers the SEO skill without a second consent flow

**Constraints:** googleAccessToken + googleAdsCustomerId required; googleMerchantId auto-discovered on login; google_merchant has its own rate-limit bucket (60/min, 1.5K/hr, 20K/day); 401 auto-refresh shared across Ads/SC/Merchant
**Cost:** platform spend only; Search CPCs highly vertical-dependent ($0.30–$50+); Shopping cheaper at ~$0.20–$2 blended
**Output:** results/google-ads_YYYYMMDD.json + merchant-status JSON
**Docs:** <https://developers.google.com/google-ads/api/docs/start>
**Last verified:** 2026-04-19
### Meta (Facebook + Instagram Ads) — paid social on Facebook and Instagram (ASC, CBO, retargeting, catalog, lookalikes)

**Actions:** `meta-login`, `meta-push`, `meta-bulk-push`, `meta-insights`, `meta-kill`, `meta-activate`, `meta-budget`, `meta-duplicate`, `meta-setup`, `meta-warmup`, `meta-discover`, `meta-catalog`, `meta-retarget`, `meta-lookalike`, `meta-lockdown`, `meta-import`, `meta-setup-retargeting`

**Pick when:**
- broad-reach DTC acquisition — Advantage+ Shopping (ASC) is the default for brands <$1M/mo
- warm-audience retargeting — meta-setup-retargeting wires pixel events + creates the retarget ad set
- catalog / DPA (Dynamic Product Ads) — meta-catalog verifies the Shopify feed; DPA always beats static creative on retargeting
- lookalike expansion off a high-LTV seed — meta-lookalike builds 1/3/5% audiences from purchaser lists
- bulk push of a winning creative across N ad sets — meta-bulk-push with ExecuteBatch avoids rate-limit fan-out

**Skip when:**
- A/B testing creative inside ASC — ASC optimizes delivery, not creative comparison; always test in standard campaigns, move winners to ASC
- learning-phase ineligible setups (daily_budget × 7 / target_CPA < 50) — surface the gate error instead of launching
- app must be in Development mode — creative creation returns subcode 1885183; only campaign/ad-set/image-upload work in dev

**Killer features:**
- **Advantage+ Shopping (ASC)** — Meta's AI-driven shopping campaign — the 70% default slot for DTC; don't A/B inside it, feed it winners
- **CBO (Campaign Budget Optimization)** — scale 20–50% daily on proven winners (not the old ≤20% rule); Meta re-enters learning on budget jumps >50%
- **Dynamic Product Ads** — product catalog + pixel events → personalized retargeting at the SKU level; +30–60% ROAS over static retargeting
- **Lookalike audiences** — 1% lookalike off 1K+ purchasers is the single highest-LTV cold audience most DTC brands have
- **Advantage+ Audience** — Meta's 2024 auto-targeting — outperforms manual interest targeting in 7/10 tests; default ON for new setups
- **Spark-compatible organic posts** — any organic IG/FB post can be promoted as an ad via post_id — UGC pulled from creator whitelists this way

**Constraints:** metaAccessToken + metaAdAccountId + metaPageId + metaPixelId required; app must be Live for creative creation; every push runs validateDailyBudget + enforceMonthlyCap + enforceLandingGrade; rate-limited (preflight mandatory)
**Cost:** platform spend only; no per-call fee; budget gates block pushes exceeding maxDailyAdBudget / maxMonthlyAdSpend unless force=true
**Output:** results/meta-push_YYYYMMDD.json with campaign/adset/ad IDs and the attribution window used
**Docs:** <https://developers.facebook.com/docs/marketing-apis/>
**Last verified:** 2026-04-19
### TikTok Ads — paid TikTok + TikTok Shop (Spark Ads, Smart+, VSA, lookalikes)

**Actions:** `tiktok-login`, `tiktok-push`, `tiktok-insights`, `tiktok-setup`, `tiktok-kill`, `tiktok-duplicate`, `tiktok-lookalike`

**Pick when:**
- UGC-style video ad targeting 18–34 demo — TikTok outperforms Meta on creator-authentic creative
- TikTok Shop product push — Video Shopping Ads attach SKUs directly to organic-feeling creator posts
- Spark Ads — promote a real creator's organic post as an ad (keeps creator comments + handle, 2–3× engagement vs branded post)
- Smart+ Campaigns — TikTok's equivalent of Meta ASC; the 2024-default for DTC without a creative testing process

**Skip when:**
- static image ads — TikTok allows them but performance lags video by 5–10× on CTR; regenerate as video first
- >45s creative — TikTok algorithm favors 9–21s; longer assets get throttled after the hook
- B2B / enterprise audience — LinkedIn is the correct surface for software sold above $500 ACV

**Killer features:**
- **Spark Ads** — turn an organic creator post into an ad with the creator's consent — preserves comments, handle, and organic aesthetic; the single highest-performing TikTok ad type
- **Smart+ Campaigns** — auto-targeting + auto-bidding + creative rotation; use for cold acquisition, don't over-segment manually
- **Video Shopping Ads (TikTok Shop)** — SKU attach with in-app checkout — the only way to get TikTok-native conversion attribution
- **Interactive Add-Ons** — stickers, voting, super-like — +20–40% engagement on UGC hooks at zero extra CPM
- **Creative Challenge** — TikTok-run creator brief pool; pay per approved asset (~$50–300/creative) vs sourcing UGC yourself

**Constraints:** tiktokAccessToken + tiktokAdvertiserId + tiktokPixelId required; pixel events must fire 7 days before Smart+ launch (learning period); rate-limited via preflight
**Cost:** platform spend only; Creative Challenge assets ~$50–300/approved creative
**Output:** results/tiktok-push_YYYYMMDD.json
**Docs:** <https://business-api.tiktok.com/portal/docs>
**Last verified:** 2026-04-19

<!-- VENDOR-CARDS:END -->
