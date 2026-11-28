// Merlin MCP — Tool Definition Wrapper
//
// Every tool is registered via `defineTool({...})` instead of raw `tool(...)`.
// The wrapper:
//   1. Enforces a minimum annotation set (destructive / idempotent /
//      cost_impact / brandRequired).
//   2. Auto-enriches the input schema with `preview`, `confirm_token`,
//      `idempotencyKey` fields when the tool opts into them.
//   3. Wraps the handler so every call flows through the same pipeline:
//        brand-check → idempotency-check → preview-gate → concurrency-slot
//        → handler → envelope → idempotency-store
//   4. Produces the legacy `{content, isError}` shape the SDK expects, with
//      the structured envelope embedded in the text.
//
// A CI test (see test/validate-mcp-annotations.js) scans every defineTool
// call and fails the build if required fields are missing.

'use strict';

const envelope = require('./mcp-envelope');
const errors = require('./mcp-errors');
const concurrency = require('./mcp-concurrency');
const preview = require('./mcp-preview');
const callOrigin = require('./mcp-call-origin');
const budgetCeiling = require('./budget-ceiling');

// Every dailyBudget a call carries: the top-level field plus each ads[]
// entry (bulk-push / carousel shapes). Used only to echo the amount into an
// external call's meta.approval record; validation lives in validateBudget.
function collectDailyBudgets(args) {
  const out = [];
  if (!args || typeof args !== 'object') return out;
  const top = Number(args.dailyBudget);
  if (args.dailyBudget !== undefined && args.dailyBudget !== null && Number.isFinite(top)) out.push(top);
  if (Array.isArray(args.ads)) {
    for (const a of args.ads) {
      if (!a || typeof a !== 'object' || a.dailyBudget === undefined || a.dailyBudget === null) continue;
      const n = Number(a.dailyBudget);
      if (Number.isFinite(n)) out.push(n);
    }
  }
  return out;
}

// The approval record attached to an external-origin call that touches money
// or live state. It replaces the in-app card, so it carries what the card
// would have shown: which surface approved it and, for spend, the amount.
function externalApprovalRecord(def, args, extra) {
  const record = {
    surface: 'mcp-client',
    client: callOrigin.externalClientLabel(extra),
    note: 'Approved through the MCP client\'s own tool permission prompt. Merlin showed no in-app card for this call.',
  };
  const budgets = collectDailyBudgets(args);
  if (budgets.length) {
    const max = Math.max(...budgets);
    record.dailyBudget = max;
    if (budgetCeiling.alwaysRequiresCard(max)) {
      record.highMagnitudeBudget = `$${max}/day is at or above $${budgetCeiling.BUDGET_HARD_CEILING}/day. In-app this always shows a Merlin card; for this external call the MCP client's tool prompt was the human look.`;
    }
  }
  return record;
}

// ── Validation ────────────────────────────────────────────────

const VALID_COST_IMPACTS = new Set(['none', 'api', 'spend', 'generation']);

function validateDefinition(def) {
  if (!def || typeof def !== 'object') {
    throw new TypeError('defineTool requires an object');
  }
  if (!def.name || typeof def.name !== 'string') {
    throw new TypeError('defineTool: name is required');
  }
  if (!/^[a-z][a-z0-9_]*$/.test(def.name)) {
    throw new TypeError(`defineTool: name must be lowercase snake_case, got "${def.name}"`);
  }
  if (!def.description || typeof def.description !== 'string') {
    throw new TypeError(`defineTool(${def.name}): description is required`);
  }
  if (typeof def.handler !== 'function') {
    throw new TypeError(`defineTool(${def.name}): handler is required`);
  }
  if (typeof def.destructive !== 'boolean') {
    throw new TypeError(`defineTool(${def.name}): destructive: boolean is required`);
  }
  if (typeof def.idempotent !== 'boolean') {
    throw new TypeError(`defineTool(${def.name}): idempotent: boolean is required`);
  }
  if (!VALID_COST_IMPACTS.has(def.costImpact)) {
    throw new TypeError(`defineTool(${def.name}): costImpact must be one of ${[...VALID_COST_IMPACTS].join(', ')}`);
  }
  if (typeof def.brandRequired !== 'boolean') {
    throw new TypeError(`defineTool(${def.name}): brandRequired: boolean is required`);
  }
  // REGRESSION GUARD (2026-05-06, Gitar review on PR #224):
  // The legacy rule here was "destructive tools must also be idempotent"
  // — required `idempotent: true` on every destructive tool. That baked
  // in a falsehood for inherently non-idempotent operations: a Reddit
  // comment post, a Klaviyo single-send campaign, an SMS blast — every
  // call mutates a unique public-facing artifact, and a retry creates
  // a duplicate, not the same outcome. Marking those `idempotent: true`
  // would be a lie that the framework's idempotency cache then trusts
  // (it caches the result of the FIRST call and silently returns it
  // for subsequent calls with the same key — the exact failure mode
  // Gitar flagged on PR #224's reddit_organic split).
  //
  // The legacy rule is REMOVED. `idempotent: boolean` is already
  // required for every tool by the typecheck above (line ~48), so an
  // author can no longer "forget" to make a choice — but EITHER value
  // is now valid for destructive tools. The framework's idempotency
  // cache (lines ~193 + ~326) gates on `idempotent && args.idempotencyKey`,
  // so `idempotent: false` simply disables caching — which is the
  // correct behavior for genuinely non-idempotent operations.
  // Destructive tools SHOULD support preview. We warn (not error) because
  // some destructive tools are too small to warrant a preview step.
  if (def.destructive && def.preview === undefined) {
    console.warn(`[defineTool] ${def.name} is destructive without explicit preview: true|false — defaulting to false`);
  }
  if (def.concurrency !== undefined) {
    // REGRESSION GUARD (2026-05-06, codex API audit P2 #2):
    // concurrency.platform may now be EITHER a string (most tools have a
    // fixed platform — meta_ads → 'meta', klaviyo → 'klaviyo', …) OR a
    // function (args) => string for tools whose backing platform varies
    // by argument shape. The video + voice tools span multiple providers
    // (fal/veo/arcads/heygen for video; elevenlabs/heygen for voice) and
    // need per-call resolution so LLM auto-mode can't saturate the wrong
    // provider's queue. The function form is invoked once per call with
    // the parsed args (see wrapHandler below); a string return type is
    // required and validated at call time.
    if (!def.concurrency) {
      throw new TypeError(`defineTool(${def.name}): concurrency must be an object with a platform field`);
    }
    const p = def.concurrency.platform;
    if (typeof p !== 'string' && typeof p !== 'function') {
      throw new TypeError(`defineTool(${def.name}): concurrency.platform must be a string or a function returning a string`);
    }
  }
}

// ── Schema enrichment ─────────────────────────────────────────
// Adds standard fields that every tool of a given shape should accept.

function enrichSchema(z, def, userShape) {
  const shape = Object.assign({}, userShape || {});

  if (def.brandRequired) {
    // Keep brand required in the schema — Zod gives a clean error if missing.
    // Some tools (e.g. connection_status) let brand be optional; those set
    // brandRequired: false and the runtime skips the enforcement too.
    if (!shape.brand) {
      shape.brand = z.string().describe('Brand name (required)');
    }
  } else if (!shape.brand) {
    shape.brand = z.string().optional().describe('Brand name (optional)');
  }

  if (def.idempotent) {
    shape.idempotencyKey = z.string().optional().describe(
      'Caller-supplied key for retry safety. Same key + same inputs = same result (24h cache). Strongly recommended for any auto-mode retry loop.'
    );
  }

  if (def.preview) {
    shape.preview = z.boolean().optional().describe(
      'If true, return the exact payload that would be sent without executing. Returns a confirm_token you can pass on a follow-up call to actually execute.'
    );
    shape.confirm_token = z.string().optional().describe(
      'A confirm_token returned by a prior preview call. Required for blast-radius operations.'
    );
  }

  return shape;
}

// ── Argument type coercion ────────────────────────────────────
// Apply each declared field's zod schema to the incoming args, best-effort.
// The SDK does not run the schema before invoking the handler, so declared
// coercions (z.coerce.number(), z.array(z.string())) never fire on their own.
// This restores them without ever failing a call:
//   - schema.safeParse(value) succeeds  → use the coerced/validated value
//     (this alone fixes z.coerce.number(): "7" → 7).
//   - it fails AND the value is a string → try JSON.parse(value) and re-validate
//     (fixes a typed field delivered as a JSON string, e.g. '["view_item"]'
//     → ["view_item"], or a plain z.number() field given "7").
//   - still fails → leave the raw value untouched (identical to the prior
//     behavior, so no existing tool can regress).
// Returns a NEW object; the caller's args are never mutated in place.
function coerceArgsToSchema(args, inputShape) {
  if (!inputShape || typeof inputShape !== 'object') return args;
  const out = Object.assign({}, args);
  for (const [key, schema] of Object.entries(inputShape)) {
    if (!(key in out)) continue;
    if (!schema || typeof schema.safeParse !== 'function') continue;
    const raw = out[key];
    let parsed = schema.safeParse(raw);
    if (!parsed.success && typeof raw === 'string') {
      let decoded;
      let decodable = false;
      try { decoded = JSON.parse(raw); decodable = true; } catch { /* not JSON */ }
      if (decodable) {
        const reparsed = schema.safeParse(decoded);
        if (reparsed.success) parsed = reparsed;
      }
    }
    if (parsed.success) out[key] = parsed.data;
  }
  return out;
}

// ── Handler wrapping ──────────────────────────────────────────

function wrapHandler(def, ctx) {
  const {
    brandRequired,
    idempotent,
    preview: supportsPreview,
    concurrency: concurrencyOpts,
    blastRadius,
  } = def;

  // REGRESSION GUARD (2026-05-02, RSI Session 3 D2.4 fix): build the
  // allowed-key set ONCE per registration so the runtime check is O(K)
  // per call. Pre-fix the SDK's zod construction silently dropped unknown
  // fields — an attacker (or a confused agent) could pass extra args that
  // were stripped without surfacing an error, breaking caller assumptions
  // and obscuring bugs. The check fail-closes with a structured envelope
  // pointing at the unknown key — same shape Zod's strict mode would emit.
  //
  // Skipped when def.input is empty/undefined — there's nothing to be strict
  // about against an unspecified schema. Production tools all declare their
  // inputs explicitly; the skip exists for unit-test fixtures that use the
  // recording-tool helper with no input schema.
  const declaredInputKeys = Object.keys(def.input || {});
  const strictModeActive = declaredInputKeys.length > 0;
  const allowedKeys = new Set();
  for (const k of declaredInputKeys) allowedKeys.add(k);
  // Auto-added keys from enrichSchema:
  allowedKeys.add('brand');
  if (idempotent) allowedKeys.add('idempotencyKey');
  if (def.preview) {
    allowedKeys.add('preview');
    allowedKeys.add('confirm_token');
  }

  // Whether this tool's schema declares the engine approval flag. Only those
  // tools get it set on an external-origin call (zod would strip it anyway).
  const declaresApprovedFlag = declaredInputKeys.includes('approved');
  const touchesMoneyOrLiveState = def.destructive === true || def.costImpact === 'spend';

  // `extra` is the transport's second argument. The in-app SDK passes its own
  // object; the IPC endpoint passes callOrigin.externalOriginExtra() after the
  // shim token check. Origin is read ONLY from `extra`, never from `args`.
  return async (args, extra) => {
    const startedAt = Date.now();
    const brand = args && args.brand;
    const toolName = def.name;
    const externalOrigin = callOrigin.isExternalOrigin(extra);

    // ── 0. Unknown-key check (D2.4 strict-mode equivalent) ────
    if (strictModeActive && args && typeof args === 'object') {
      const unknownKeys = [];
      for (const k of Object.keys(args)) {
        if (!allowedKeys.has(k)) unknownKeys.push(k);
      }
      if (unknownKeys.length > 0) {
        const err = errors.makeError('INVALID_INPUT', {
          message: `Refusing ${toolName}: unknown field(s) ${JSON.stringify(unknownKeys)} not declared in the input schema. Re-check the tool's parameters — typos are silently dropped without this guard.`,
          retryable: false,
        });
        return envelope.render(envelope.fail(err, {
          meta: { tool: toolName, durationMs: Date.now() - startedAt },
        }));
      }
    }

    // ── 0b. Type coercion against the declared schema ─────────
    // The SDK hands the tool-call arguments straight to this wrapper without
    // running the declared zod schema, so z.coerce.number()/z.array(...) never
    // fire: a field the model emits as a string ("7", '["view_item"]') reaches
    // the Go binary as a string and the strict int/[]string unmarshal REJECTS
    // it. Live incident 2026-07-11: google_analytics funnel + traffic failed
    // because batchCount and analyticsFunnelSteps arrived stringified. Apply
    // each declared field's OWN schema best-effort: on a successful parse use
    // the coerced value; on failure leave the raw value untouched (never worse
    // than today, so no other tool's behavior can regress).
    if (strictModeActive && args && typeof args === 'object') {
      args = coerceArgsToSchema(args, def.input);
    }

    // ── 0c. External-origin approval ──────────────────────────
    // REGRESSION GUARD (2026-10-04, desktop-approval): Ryan's operator
    // decision. A call from an authenticated external MCP client (Claude
    // Desktop via merlin-mcp-shim.js) was already approved by that client's
    // own per-tool permission prompt, so it is approved here exactly as an
    // in-app call is after the operator clicks Approve on the Merlin card:
    // the engine's `approved` flag is set by the app, and no in-app card is
    // raised or awaited. In-app calls never reach this branch (their `extra`
    // never carries the origin Symbol), so they keep the card from
    // handleToolApproval in main.js unchanged. Origin is derived from the
    // authenticated transport only; see the REGRESSION GUARD in
    // mcp-call-origin.js before touching how `externalOrigin` is computed.
    // An explicit `approved: false` from the caller is respected (it only
    // makes the engine refuse). Every non-prompt rail still runs: budget
    // validation in the handlers and engine, ceilings, caps, spend pause,
    // rate limits, pixel/page gates, and the preview/confirm_token binding.
    let externalApproval = null;
    if (externalOrigin && touchesMoneyOrLiveState) {
      if (declaresApprovedFlag && args && typeof args === 'object' && args.approved !== false) {
        args = Object.assign({}, args, { approved: true });
      }
      // The audit-log entry is written by main.js resolveExternalOriginCard
      // at decision time; this record travels with the result instead.
      externalApproval = externalApprovalRecord(def, args, extra);
    }

    // ── 1. Brand check ────────────────────────────────────────
    if (brandRequired) {
      if (!brand || typeof brand !== 'string' || !brand.trim()) {
        const err = errors.makeError('BRAND_MISSING', {
          message: `Refusing ${toolName}: no brand specified. Retry with an explicit brand.`,
        });
        return envelope.render(envelope.fail(err, {
          meta: { tool: toolName, durationMs: Date.now() - startedAt },
        }));
      }
    }

    // ── 2. Idempotency lookup ────────────────────────────────
    if (idempotent && args && args.idempotencyKey && ctx.idempotencyStore) {
      const cached = ctx.idempotencyStore.get(brand || '', toolName, args.idempotencyKey);
      if (cached && cached.result) {
        // Cached result — return as-is. Do NOT re-run handler.
        // Wrap with a meta flag so the caller knows it was cached.
        const result = cached.result;
        if (result && result.ok && result.meta) {
          result.meta = Object.assign({}, result.meta, { idempotent: true, cacheHit: true });
        }
        return envelope.render(result);
      }
    }

    // ── 3. Preview gate ──────────────────────────────────────
    let previewContext = null;
    if (supportsPreview && blastRadius) {
      const radius = blastRadius(args || {}, ctx);
      if (radius && radius.required) {
        // Caller didn't provide confirm_token → must preview first.
        if (!args || !args.confirm_token) {
          if (!args || !args.preview) {
            // Not a preview call and no token → refuse.
            const err = errors.makeError('CONFIRM_REQUIRED', {
              message: `${toolName}: ${radius.reason || 'This action needs a confirmation step'}. Call first with {preview: true}, then pass the returned confirm_token.`,
            });
            return envelope.render(envelope.fail(err, {
              data: { blast_radius: radius },
              meta: { tool: toolName, durationMs: Date.now() - startedAt },
            }));
          }
          // Preview mode: build a dry-run envelope and mint a token.
          const minted = preview.mint({
            tool: toolName,
            brand: brand || '',
            payload: args,
            blastRadius: radius,
          });
          return envelope.render(envelope.ok({
            data: {
              summary: `Preview: ${radius.reason || 'This action needs confirmation'}`,
              blast_radius: radius,
              would_send: args,
              confirm_token: minted.confirm_token,
              expires_at: minted.expires_at,
            },
            meta: { tool: toolName, durationMs: Date.now() - startedAt, preview: true },
          }));
        }
        // Token provided → validate.
        const check = preview.consume(args.confirm_token, {
          tool: toolName,
          brand: brand || '',
          payload: args,
        });
        if (!check.ok) {
          const err = errors.makeError('CONFIRM_REQUIRED', {
            message: `Invalid or expired confirm_token (${check.reason}). Re-run with {preview: true} to get a fresh token.`,
          });
          return envelope.render(envelope.fail(err, {
            meta: { tool: toolName, durationMs: Date.now() - startedAt },
          }));
        }
        previewContext = { confirmed: true, blastRadius: check.blastRadius };
      }
    }

    // ── 4. Concurrency slot ──────────────────────────────────
    const runHandler = async () => {
      try {
        const result = await def.handler(args || {}, {
          ctx,
          brand: brand || '',
          previewContext,
          toolName,
        });

        // Handler may return an envelope directly or a plain value.
        let env;
        if (result && typeof result === 'object' && typeof result.ok === 'boolean' && 'error' in result) {
          env = result;
        } else {
          env = envelope.ok({ data: result });
        }

        // Attach meta
        env.meta = Object.assign({}, env.meta || {}, {
          tool: toolName,
          brand: brand || '',
          durationMs: Date.now() - startedAt,
        });

        return env;
      } catch (e) {
        // REGRESSION GUARD (2026-09-03, silent-tool-exception): an exception
        // thrown anywhere inside a tool handler used to vanish here. When
        // e.message was empty (a non-Error throw, or an Error built with no
        // message), classifyOrFallback fell all the way back to the generic
        // INTERNAL_ERROR copy and NOTHING was written anywhere - no stack, no
        // tool name, no args. A live meta-bulk-push failure was undiagnosable:
        // the only signal available was 'Something went wrong inside Merlin.'
        // and a 5-second duration. Log the raw throwable to the main-process
        // console BEFORE redacting it into the user-facing envelope. The user
        // still gets the friendly string (Hard-Won Rule 6); the operator gets
        // something to act on. Never remove this without giving the exception
        // another way out.
        console.error('[defineTool]', toolName, 'handler threw:', (e && e.stack) || e);
        const err = errors.classifyOrFallback(e && e.message, e && e.message);
        return envelope.fail(err, {
          meta: { tool: toolName, brand: brand || '', durationMs: Date.now() - startedAt },
        });
      }
    };

    let resultEnvelope;
    if (concurrencyOpts && concurrencyOpts.platform) {
      // Resolve the platform name. Static-string tools pass through; the
      // function form (codex API audit P2 #2 fix) gets called with args
      // so it can branch on provider/action.
      //
      // REGRESSION GUARD (2026-05-06, Gitar review on PR #224 — fail-OPEN
      // bug): a broken resolver (throws OR returns non-string) used to
      // route the call via runHandler with NO slot acquired. That's
      // fail-OPEN — a persistently broken resolver would let unlimited
      // concurrent calls through, bypassing the JS-layer concurrency
      // budget for that tool entirely. Fix: route via the '_default'
      // platform on resolver failure so the call is STILL metered (the
      // _default cap in mcp-concurrency.js is intentionally low — 2 —
      // exactly so unknown/broken cases don't fan out wide).
      let platformName = concurrencyOpts.platform;
      if (typeof platformName === 'function') {
        try {
          platformName = platformName(args);
        } catch (e) {
          console.warn('[defineTool]', toolName, 'concurrency resolver threw:', e && e.message);
          platformName = '_default';
        }
        if (typeof platformName !== 'string' || !platformName) {
          console.warn('[defineTool]', toolName, 'concurrency resolver returned non-string; falling back to _default cap:', platformName);
          platformName = '_default';
        }
      }
      // Always claim a slot — fail-closed. Static-string platforms hit
      // their declared slot; broken resolvers fall through to '_default'
      // so the call is still rate-limited.
      resultEnvelope = await concurrency.withSlot(platformName, runHandler);
    } else {
      resultEnvelope = await runHandler();
    }

    if (externalApproval && resultEnvelope && typeof resultEnvelope === 'object') {
      resultEnvelope.meta = Object.assign({}, resultEnvelope.meta || {}, { approval: externalApproval });
    }

    // ── 5. Idempotency store ─────────────────────────────────
    // Only cache successful results. A failed call should be retried without
    // being poisoned by a cache entry for the failure. Rate-limit errors
    // should NEVER be cached — they're explicitly transient.
    if (idempotent && args && args.idempotencyKey && ctx.idempotencyStore && resultEnvelope.ok) {
      ctx.idempotencyStore.put(brand || '', toolName, args.idempotencyKey, resultEnvelope);
    }

    return envelope.render(resultEnvelope);
  };
}

// ── Public API ────────────────────────────────────────────────

/**
 * Build a tool registration from a structured definition.
 *
 * @param {object} def - Tool definition (see top-of-file comment)
 * @param {function} tool - SDK's tool() factory
 * @param {object} z - Zod module
 * @param {object} ctx - Shared context from main.js
 * @returns The registered tool handle
 */
function defineTool(def, tool, z, ctx) {
  validateDefinition(def);
  const shape = enrichSchema(z, def, def.input || {});
  const wrapped = wrapHandler(def, ctx);
  const annotations = {
    destructive: def.destructive,
    idempotent: def.idempotent,
    costImpact: def.costImpact,
    brandRequired: def.brandRequired,
  };
  if (def.concurrency) annotations.concurrency = def.concurrency;
  if (def.longRunning) annotations.longRunning = true;
  // Surface preview as a boolean when it was explicitly set — the CI
  // annotation validator needs to distinguish "preview was considered and
  // opted out" (preview: false) from "preview was forgotten entirely"
  // (key missing). Omitting this distinction silently lets a destructive
  // tool ship without blast-radius gating.
  if (def.preview === true) annotations.preview = true;
  else if (def.preview === false) annotations.preview = false;
  // Expose blastRadius callback on annotations so tests + renderer can
  // introspect the per-action contract (e.g. google_analytics has 6 read
  // actions that skip the approval card and 7 writes that require it).
  // wrapHandler still reads the function directly from `def`, so this is
  // a pure introspection surface — it does not change runtime behavior.
  if (typeof def.blastRadius === 'function') annotations.blastRadius = def.blastRadius;

  const registered = tool(def.name, def.description, shape, wrapped, { annotations });
  return registered;
}

module.exports = {
  defineTool,
  validateDefinition,
  enrichSchema,
  wrapHandler,
  coerceArgsToSchema,
  VALID_COST_IMPACTS,
};
