// ── State ────────────────────────────────────────────────────
let currentBubble = null;
let isStreaming = false;
let textBuffer = '';
let rafPending = false;
// REGRESSION GUARD (2026-04-20): one-bubble-per-turn UX. The Claude Agent SDK
// streams one `assistant` message (and its own `message_stop`) per model turn,
// and emits a fresh message every time the model pauses for a tool call. The
// pre-2026-04-20 renderer called finalizeBubble() on EVERY message_stop AND
// every `assistant` envelope, which spawned a new chat bubble for each
// intermediate reasoning step. A single "render a chart" ask produced FOUR
// separate speech bubbles of developer-voice monologue ("Let me check the
// tool output", "Puppeteer is installed globally", …) — the exact opposite of
// the Claude Desktop-style single-response feel Ryan wants. The fix: the turn
// is ONE bubble. We finalize only on `result` (true turn end) or just before
// rendering an image block (image bubbles intentionally stand alone). New
// text after a prior message_stop appends to the same bubble with a blank-
// line separator so multi-message reasoning reads as one flowing response.
// `_pendingMessageBreak` carries the break request from content_block_start
// (where we know a new message is starting) to the next text_delta (where
// we actually have text to prefix). Do NOT restore finalizeBubble() in
// message_stop or in the bare `case 'assistant':` branch without reading
// this comment — the 4-bubble regression lands in two lines.
let _pendingMessageBreak = false;
// REGRESSION GUARD (2026-04-20): auto-embed image artifacts produced during a
// turn. The model often writes a PNG/JPG/SVG (Write tool, Bash + Puppeteer,
// image-gen MCP tools) and then narrates the result WITHOUT emitting the file
// path in its final message — "There it is — rendering works perfectly" with
// nothing to render, per Ryan's 2026-04-20 bug report on the ROAS chart ask.
// We scan every tool_use's `input` that streams by for image-extension paths,
// dedupe them, and on `result` append any that aren't already referenced in
// the final bubble as markdown images. The markdown renderer already handles
// merlin:// local paths and data: URIs, so appending `![chart](path)` lands
// as an inline <img>. List resets on each `result`. Do not remove this
// without replacing it with a proper image-artifact MCP tool that returns
// image content blocks — or the "invisible chart" regression is back.
//
// REGRESSION GUARD (2026-04-23, §5.3):
// Storage is a Set (O(1) dedup) rather than an Array (O(n) `.indexOf`
// scan). Turns that emit many tool_use blocks for chart rendering (daily
// dashboards with 6+ panels) called `.indexOf` per path per stream_event,
// which was an O(n²) hot path during the peak of the streaming burst.
// Keep the Set. The `_turnImageArtifacts` legacy name is preserved as a
// getter so any prior site reading `.length` / iterating still works.
const _turnImageArtifactsSet = new Set();
const _turnImageArtifacts = {
  get length() { return _turnImageArtifactsSet.size; },
  [Symbol.iterator]() { return _turnImageArtifactsSet.values(); },
  add(p) { _turnImageArtifactsSet.add(p); },
  clear() { _turnImageArtifactsSet.clear(); },
  has(p) { return _turnImageArtifactsSet.has(p); },
  toArray() { return Array.from(_turnImageArtifactsSet); },
};

// ── Fact-binding pipeline (DEFAULT OFF) ──────────────────────
// Wires facts-cache + verify-facts passes + TailQuarantine into the streaming
// text path. See FACT-BINDING-PLAN.md + facts/SPEC.md. The flag stays false
// in production until Phase 12 rollout-gate flips it; every helper below is
// a no-op when disabled so behavior is bit-identical to pre-fact-binding
// builds.
//
// Phase 12 rollout: `factBindingEnabled` is resolved at bundle-parse time
// from three sources in priority order:
//   1. `window.__merlinFactBindingForceOn` — set by main.js from version.json
//      feature-flag (`featureFlags.factBinding === true`). This is how we
//      turn it on for real users via a normal version-bump push.
//   2. `globalThis.MERLIN_FACT_BINDING === '1'` — env override for dev.
//      main.js reads `process.env.MERLIN_FACT_BINDING` and forwards it.
//   3. false — default.
// The flag is read ONCE at module-init; it cannot be flipped mid-session
// (facts-cache keyed to the initial session; toggling mid-session would
// corrupt the HMAC chain). This matches rule #12 (no runtime writes to
// `factBindingEnabled` in release builds).
const factBindingEnabled = (() => {
  try {
    if (typeof window !== 'undefined' && window.__merlinFactBindingForceOn === true) return true;
    if (typeof globalThis !== 'undefined' && globalThis.MERLIN_FACT_BINDING === '1') return true;
  } catch { /* isolation error — stay off */ }
  return false;
})();

// ── Bridge-based fact binding ─────────────────────────────────
//
// REGRESSION GUARD (2026-04-18): the renderer runs with
// `contextIsolation: true, nodeIntegration: false, sandbox: false`, so
// there is NO `require`, NO `Buffer`, NO `fs` in this scope. Earlier
// versions of this file did `require('./facts/facts-cache')` and
// `require('./facts/verify-facts')` at call time — both threw
// `ReferenceError: require is not defined`, caught silently by the
// try/catch, and fact-binding became a no-op for every production
// user despite the feature flag being ON.
//
// The facts modules now live in preload (Node context). This renderer
// holds opaque integer handles returned by `window.merlinFactBinding.*`
// calls; every bridge method resolves the handle to the real instance
// in preload. Do NOT reintroduce `require('./facts/…')` here — it will
// throw in production. If you need a new capability, add it to
// `app/preload.js`'s merlinFactBinding surface, not to renderer.js.
//
// `app/facts/renderer-bridge-runtime.test.js` locks the invariant with
// a vm harness that loads renderer.js under strict contextIsolation
// semantics (no require, no Buffer) and a mocked bridge.
const _factBridge = (typeof window !== 'undefined' && window.merlinFactBinding) ? window.merlinFactBinding : null;
let _factCacheHandle = 0;   // preload-side FactCache reference
let _factWatcherHandle = 0; // preload-side file-watcher reference
let _tailHandle = 0;        // per-bubble TailQuarantine reference

/**
 * initFactBinding({ sessionId, vaultKey, brand, toolsDir }) — wired by the
 * preload bridge (`window.merlinFactBinding.onInit(cb)` → this callback).
 * The preload bridge owns the FactCache instance and returns a handle.
 * `vaultKey` arrives as a Uint8Array (contextBridge structured clone of
 * the Buffer preload built from the hex). The renderer never touches the
 * raw bytes — it forwards the Uint8Array straight back to preload's
 * `createCache`, which normalises to Buffer internally.
 * Safe to call even when factBindingEnabled is false (returns 0).
 */
function initFactBinding({ sessionId, vaultKey, brand, toolsDir }) {
  if (!factBindingEnabled || !_factBridge) return 0;
  try {
    const h = _factBridge.createCache({ sessionId, vaultKey, brand });
    if (!h) return 0;
    _factCacheHandle = h;
    if (toolsDir && sessionId) {
      // REGRESSION GUARD (2026-05-10, BUG-H007): facts watcher polls the
      // facts file on a fixed interval. 120ms was burning CPU on idle
      // sessions for marginal latency improvement (the user's keystroke
      // → fact-cache write → renderer render path is dominated by the
      // SDK's own buffer flush, which is well > 100ms). 500ms keeps the
      // observable lag indistinguishable while cutting wakeups by 4x.
      _factWatcherHandle = _factBridge.watchFactsFile({
        toolsDir, sessionId, pollMs: 500, cacheHandle: h,
      }) || 0;
    }
    return h;
  } catch (e) { console.error('[facts] init failed:', e); return 0; }
}
// Subscribe to the preload bridge. When main pushes the session-prelude
// result over `fact-binding:init`, preload converts the hex → Buffer in
// Node context and delivers it here. The hex never enters this JS world.
// When the bridge isn't present (factBinding flag off in preload, or
// test harness loading renderer.js outside Electron) this is a no-op.
try {
  if (_factBridge && typeof _factBridge.onInit === 'function') {
    _factBridge.onInit((cfg) => initFactBinding(cfg || {}));
  }
} catch { /* preload bridge missing — stay off */ }

// REGRESSION GUARD (2026-05-10, BUG-H008): tailPush fires per text_delta,
// which during a long streaming response means hundreds of preload-bridge
// crossings per second. We debounce by accumulating deltas in a 100ms
// window and pushing the merged buffer in one call. The cleaned-output
// return path is preserved by holding the most recent push's result and
// echoing the raw delta when no flushed result is available yet — facts
// quarantining is purely additive sanitization, so a small render lag on
// the tail of a delta is acceptable; the user-visible text either stays
// the same or gets sanitized one tick later.
let _factPushPending = '';
let _factPushTimer = null;
const FACT_PUSH_DEBOUNCE_MS = 100;
function _factStreamStart() {
  if (!factBindingEnabled || !_factBridge) return;
  try { _tailHandle = _factBridge.createTailQuarantine({ absoluteMs: 2000 }) || 0; }
  catch (e) { console.warn('[facts] tail-quarantine start failed:', e && e.message); _tailHandle = 0; }
  _factPushPending = '';
  if (_factPushTimer) { clearTimeout(_factPushTimer); _factPushTimer = null; }
}
function _factStreamFlushPending() {
  if (!factBindingEnabled || !_factBridge || !_tailHandle) return;
  const buf = _factPushPending;
  _factPushPending = '';
  if (_factPushTimer) { clearTimeout(_factPushTimer); _factPushTimer = null; }
  if (!buf) return;
  try { _factBridge.tailPush(_tailHandle, buf); } catch (e) { /* swallow */ }
}
function _factStreamConsume(delta) {
  if (!factBindingEnabled || !_factBridge || !_tailHandle) return delta;
  // Buffer the delta and schedule a debounced push. Return the raw
  // delta synchronously so the render pipeline doesn't stall on the
  // bridge crossing. The preload bridge's tail quarantine is the
  // authoritative cleaner, but its sanitization runs out-of-band.
  _factPushPending += delta;
  if (!_factPushTimer) {
    _factPushTimer = setTimeout(_factStreamFlushPending, FACT_PUSH_DEBOUNCE_MS);
  }
  return delta;
}
function _factStreamFinalize() {
  if (!factBindingEnabled || !_factBridge || !_tailHandle) return '';
  // Flush any pending debounced delta synchronously before finalizing.
  _factStreamFlushPending();
  let rest = '';
  try { rest = _factBridge.tailFinalize(_tailHandle) || ''; }
  catch (e) { rest = ''; }
  _tailHandle = 0;
  return rest;
}
function _factApplyPasses(html) {
  if (!factBindingEnabled || !_factBridge || !_factCacheHandle) return html;
  try {
    const r = _factBridge.runAllPasses(html, _factCacheHandle);
    return (r && typeof r.html === 'string') ? r.html : html;
  } catch (e) { console.warn('[facts] passes failed:', e); return html; }
}
function _factMountCharts(rootEl) {
  // Kept for call-site compatibility: _factApplyPasses output now passes
  // through the bridge's mountCharts string transform before innerHTML
  // assignment (see the `currentBubble.innerHTML = ...` sites below).
  // This function is intentionally a no-op; the real work happens in
  // _factApplyAndMount. Left as a named function so existing call sites
  // and profiling tools keep their referents.
  void rootEl;
}
function _factApplyAndMount(html) {
  if (!factBindingEnabled || !_factBridge || !_factCacheHandle) return html;
  const passed = _factApplyPasses(html);
  try {
    const mounted = _factBridge.mountCharts(passed);
    return typeof mounted === 'string' ? mounted : passed;
  } catch (e) { return passed; }
}

const messages = document.getElementById('messages');
const chat = document.getElementById('chat');
const input = document.getElementById('input');
const sendBtn = document.getElementById('send-btn');
const approval = document.getElementById('approval');

// Platform-specific UI adjustments
if (typeof merlin !== 'undefined' && merlin.platform === 'darwin') {
  // Hide Windows-style controls on Mac (traffic lights are native)
  document.querySelectorAll('.win-ctrl').forEach(el => el.style.display = 'none');
  // Add left padding for traffic lights
  document.getElementById('titlebar').style.paddingLeft = '72px';
  document.body.classList.add('platform-mac');
}
let turnStartTime = null;
let turnTokens = 0;
let sessionTotalTokens = 0;

// ── Inline Modal (replaces native prompt/alert) ────────────
// Pass `body` for plain text (escaped) or `bodyHTML` for trusted HTML.
// Never pass user input through bodyHTML — it bypasses escaping.
// Modal queue prevents stacking — nested calls are deferred until the current modal closes.
//
// REGRESSION GUARD (2026-04-20, Transcription-failed-modal endless-loop
// incident): if any caller triggers the SAME modal repeatedly in rapid
// succession (e.g. a hardware/driver issue where every voice recording comes
// back transcribe:corrupt, or a streaming SDK error that re-fires on every
// retry), the queue used to fill with N identical entries and dismissing the
// active modal just pulled the next duplicate from the queue 100 ms later —
// to the user it felt like the modal was haunted and OK/Cancel did nothing.
// Two defenses below:
//   1. Duplicate-suppression at enqueue time: if a modal with the same
//      (title, body/bodyHTML) signature is already active OR sitting on the
//      queue, skip adding another copy. Prompt-style modals (inputPlaceholder
//      set) are exempt — those are interactive forms, not error alerts, and
//      should never be coalesced.
//   2. Cooldown window: if the same signature was shown + dismissed within
//      the last 2 s, skip re-showing. This catches the "dismiss → immediate
//      new identical failure → another modal" racing against the user's
//      click. Two seconds is slow enough that a genuine second user action
//      (dismiss, wait, retry, fail again) still surfaces; fast enough that
//      a tight failure loop only lands one modal.
// If you add a new always-informational modal (no onConfirm validation, no
// input), the dedupe will just work. If you're building a retry loop where
// each failure is genuinely new information, vary the body text so the
// signature differs.
let _modalQueue = [];
let _modalActive = false;
let _modalActiveSig = null;         // signature of currently-visible modal (null when no modal)
let _modalActiveToken = null;       // identity token for the dismiss() handle
let _modalLastDismissedSig = null;  // signature of the modal last closed via cleanup
let _modalLastDismissedAt = 0;      // timestamp (ms) of that dismissal
const _MODAL_DEDUPE_COOLDOWN_MS = 2000;

// Build a dedupe key from the same fields the user sees. bodyNode isn't
// cheaply hashable, so fall back to the raw object identity — which means
// two bodyNode calls coalesce only if the caller happens to reuse the node
// (safe behavior). Prompt modals include inputPlaceholder so two OTP prompts
// with different placeholders stay distinct even if title/body collide.
function _modalSignature({ title, body, bodyHTML, bodyNode, inputPlaceholder }) {
  if (inputPlaceholder !== undefined) return null; // input modals are always distinct
  return JSON.stringify([
    title || '',
    body || '',
    bodyHTML || '',
    bodyNode ? '__node__' : '',
  ]);
}

// showModal returns a dismiss() handle. Calling it closes THIS modal if it
// is the one on screen, or removes it from the queue if it hasn't shown
// yet; it's a no-op once the modal was dismissed any other way. Needed by
// flows that show a "finish in your browser" prompt and later get a
// deep-link result — without it the result modal queues BEHIND the stale
// prompt and the user sees doubled modals (2026-09-11 Shopify handoff).
function showModal({ title, body, bodyHTML, bodyNode, inputPlaceholder, confirmLabel, cancelLabel, onConfirm, onCancel }) {
  const sig = _modalSignature({ title, body, bodyHTML, bodyNode, inputPlaceholder });
  if (sig !== null) {
    if (_modalActive && _modalActiveSig === sig) return () => {};
    if (_modalQueue.some((entry) => entry._sig === sig)) return () => {};
    if (
      _modalLastDismissedSig === sig
      && (Date.now() - _modalLastDismissedAt) < _MODAL_DEDUPE_COOLDOWN_MS
    ) {
      // REGRESSION GUARD (2026-04-26):
      // The dedupe cooldown previously dropped duplicate modals SILENTLY.
      // From the user's POV the click did nothing — easy to misread as a
      // hang and start clicking faster, which fires more dropped modals.
      // Surface a small toast so the user gets feedback that the action
      // landed but the same alert was already shown. Toast is best-effort
      // (showSpellToast may not be defined yet during very early init);
      // wrap in try/catch so a missing helper never breaks the dedupe.
      try {
        if (typeof showSpellToast === 'function') {
          showSpellToast(title || 'Already shown', 'Tap again in a moment if you need to see this.', 'info');
        }
      } catch { /* dedupe is best-effort feedback; never block on it */ }
      return () => {};
    }
  }
  if (_modalActive) {
    const entry = { title, body, bodyHTML, bodyNode, inputPlaceholder, confirmLabel, cancelLabel, onConfirm, onCancel, _sig: sig };
    _modalQueue.push(entry);
    return () => {
      const i = _modalQueue.indexOf(entry);
      if (i !== -1) _modalQueue.splice(i, 1);
    };
  }
  _modalActive = true;
  _modalActiveSig = sig;
  // Identity token for the dismiss handle — sig is null for input modals,
  // so signature matching can't distinguish two different prompts.
  const _modalToken = {};
  _modalActiveToken = _modalToken;
  const modal = document.getElementById('merlin-modal');
  const titleEl = document.getElementById('merlin-modal-title');
  const bodyEl = document.getElementById('merlin-modal-body');
  const inputEl = document.getElementById('merlin-modal-input');
  const errorEl = document.getElementById('merlin-modal-error');
  const confirmBtn = document.getElementById('merlin-modal-confirm');
  const cancelBtn = document.getElementById('merlin-modal-cancel');
  const closeBtn = document.getElementById('merlin-modal-close');

  titleEl.textContent = title || '';
  // REGRESSION GUARD (2026-05-09 modal-chip-render-fix + 2026-05-10 v1.22.0
  // RSI bug F001): chip-sentinel detection applies to BOTH the `body` plain-
  // string path AND the `bodyHTML` raw-html path. Pre-v1.22.0 the chip-detect
  // only fired for `body`, so any showModal({bodyHTML: friendlyError(...)})
  // call site (none today, but a future one is one PR away) would leak the
  // literal `[[chip:Update Merlin:update]]` text via innerHTML — innerHTML
  // does not know about our chip syntax. Live anchor: same incident class
  // as 2026-05-09 Discord-on-Mac chip-leak in showModal.
  //
  // Order:
  //   1. bodyNode (real DOM node) — caller-built tree, trust it
  //   2. body has chip sentinels → buildErrorChipDom (chip-aware)
  //   3. bodyHTML has chip sentinels → buildErrorChipDom (chip-aware,
  //      strips raw-html intent but that's safer than chip-leak)
  //   4. bodyHTML without chips → innerHTML (raw html as caller intended)
  //   5. body without chips → textContent (plain string)
  const bodyHasChips = body && typeof body === 'string' && /\[\[chip:/.test(body);
  const bodyHTMLHasChips = typeof bodyHTML === 'string' && /\[\[chip:/.test(bodyHTML);
  if (bodyNode instanceof Node) {
    // Prefer a real DOM node over innerHTML — avoids any interpolation foot-gun
    // for callers that want to embed dynamic content (e.g. links).
    bodyEl.replaceChildren(bodyNode);
  } else if (bodyHasChips) {
    bodyEl.replaceChildren(buildErrorChipDom(body));
  } else if (bodyHTMLHasChips) {
    bodyEl.replaceChildren(buildErrorChipDom(bodyHTML));
  } else if (bodyHTML !== undefined) {
    bodyEl.innerHTML = bodyHTML;
  } else {
    bodyEl.textContent = body || '';
  }
  errorEl.textContent = '';
  confirmBtn.textContent = confirmLabel || 'OK';
  cancelBtn.textContent = cancelLabel || 'Cancel';

  if (inputPlaceholder !== undefined) {
    inputEl.classList.remove('hidden');
    inputEl.value = '';
    inputEl.placeholder = inputPlaceholder;
    setTimeout(() => inputEl.focus(), 50);
  } else {
    inputEl.classList.add('hidden');
  }

  modal.classList.remove('hidden');

  // REGRESSION GUARD (2026-04-26): focus trap.
  // Save the element that had focus before the modal opened so we can
  // restore it on close. Without this, a modal that opens from a tile
  // click steals focus and never returns it — the user lands at <body>
  // after dismissal, breaking keyboard-driven flow and screen-reader
  // continuity (WCAG 2.1 SC 2.4.3 Focus Order, 2.4.7 Focus Visible).
  //
  // Duck-type instead of `instanceof HTMLElement` — the modal-dedupe
  // test harness evals showModal in a sandboxed context that doesn't
  // expose HTMLElement; an instanceof check would throw ReferenceError
  // and break dedupe for every shipping user. Calling .focus() through
  // the function check is the same safety bar with broader compatibility.
  const _prevFocus = (document.activeElement && typeof document.activeElement.focus === 'function')
    ? document.activeElement
    : null;

  function cleanup() {
    modal.classList.add('hidden');
    confirmBtn.onclick = null;
    cancelBtn.onclick = null;
    closeBtn.onclick = null;
    inputEl.onkeydown = null;
    document.removeEventListener('keydown', escHandler);
    document.removeEventListener('keydown', tabTrapHandler, true);
    // Use a microtask so any focus events from `modal.classList.add('hidden')`
    // settle first; without it, certain WebKit builds steal focus back to
    // the modal's now-hidden close button.
    if (_prevFocus && typeof _prevFocus.focus === 'function') {
      try { setTimeout(() => _prevFocus.focus(), 0); } catch { /* element may be detached */ }
    }
    // Record what we just dismissed so the dedupe cooldown (see REGRESSION
    // GUARD above) can suppress an identical modal that fires right after.
    if (_modalActiveSig !== null) {
      _modalLastDismissedSig = _modalActiveSig;
      _modalLastDismissedAt = Date.now();
    }
    _modalActive = false;
    _modalActiveSig = null;
    _modalActiveToken = null;
    if (_modalQueue.length > 0) setTimeout(() => showModal(_modalQueue.shift()), 100);
  }

  function escHandler(e) {
    if (e.key === 'Escape') { cleanup(); }
  }
  document.addEventListener('keydown', escHandler);

  // Focus trap: cycle Tab / Shift+Tab through the modal's own focusable
  // controls so keyboard users can't tab out to background elements.
  // Listening in the capture phase so we can intercept before any inner
  // handler swallows the event.
  function _focusableInModal() {
    return Array.from(modal.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )).filter(el => !el.classList.contains('hidden') && el.offsetParent !== null);
  }
  function tabTrapHandler(e) {
    if (e.key !== 'Tab') return;
    const focusable = _focusableInModal();
    if (focusable.length === 0) { e.preventDefault(); return; }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    // Forward-tab off the last element → wrap to first.
    // Backward-tab off the first element → wrap to last.
    // If focus is somewhere outside the modal entirely (which shouldn't
    // happen but can if the page has odd focus management), pull it back.
    if (e.shiftKey) {
      if (active === first || !modal.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else {
      if (active === last || !modal.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    }
  }
  document.addEventListener('keydown', tabTrapHandler, true);

  confirmBtn.onclick = async () => {
    const value = inputPlaceholder !== undefined ? inputEl.value.trim() : true;
    // Run onConfirm BEFORE cleanup — validation may call showModalError()
    // which needs the modal visible. Only cleanup if onConfirm doesn't throw.
    if (onConfirm) {
      try {
        await onConfirm(value);
      } catch {
        return; // validation failed — modal stays open with error visible
      }
    }
    cleanup();
  };
  cancelBtn.onclick = () => {
    cleanup();
    if (onCancel) onCancel();
  };
  closeBtn.onclick = () => { cleanup(); };
  if (inputPlaceholder !== undefined) {
    inputEl.onkeydown = (e) => { if (e.key === 'Enter') confirmBtn.click(); };
  }
  // Dismiss handle: closes this modal only while it is still the active
  // one. Token (not sig) matching — input modals share sig=null, and after
  // cleanup() ran by any path the token no longer matches, so a late
  // dismiss is a safe no-op.
  return () => {
    if (_modalActive && _modalActiveToken === _modalToken) cleanup();
  };
}

function showModalError(text) {
  document.getElementById('merlin-modal-error').textContent = text;
}

// ── Subscription ────────────────────────────────────────────
let _trialExpired = false;

(async function checkSubscription() {
  const sub = await merlin.getSubscription();
  const btn = document.getElementById('subscribe-btn');
  if (sub?.subscribed) {
    // Show "Manage Pro" instead of hiding entirely
    document.getElementById('trial-text').textContent = '✦ Pro';
    document.querySelector('.subscribe-cta').textContent = 'Manage';
    btn.classList.add('subscribed');
  } else {
    const days = sub?.daysLeft ?? 7;
    const bonus = sub?.bonusDays || 0;
    _trialExpired = days === 0;
    const trialEl = document.getElementById('trial-text');
    const ctaEl = document.querySelector('.subscribe-cta');
    if (_trialExpired) {
      trialEl.textContent = 'Expired';
      ctaEl.textContent = 'Upgrade now';
      btn.style.borderColor = 'rgba(239,68,68,.4)';
      btn.style.animation = 'none'; // stop any pulsing
    } else if (days <= 2) {
      const dayText = `${days} day${days === 1 ? '' : 's'} left`;
      trialEl.textContent = bonus > 0 ? `${dayText} (+${bonus})` : dayText;
      ctaEl.textContent = 'Get Pro';
      btn.style.borderColor = 'rgba(251,191,36,.4)';
    } else {
      const dayText = `${days} day${days === 1 ? '' : 's'} left`;
      trialEl.textContent = bonus > 0 ? `${dayText} (+${bonus})` : dayText;
    }
  }
})();

document.getElementById('subscribe-btn').addEventListener('click', async () => {
  // P1-7 recovery hook: before opening the subscribe modal, ask the
  // server whether this machine already has an active license. This
  // rescues users who paid on another device, whose local file was
  // wiped, or whose activation poller timed out before it detected
  // payment completion. If the server says we're active, refreshCheck
  // sends `subscription-activated` and the UI flips to Pro.
  let sub;
  if (merlin.checkSubscriptionStatus) {
    try { sub = await merlin.checkSubscriptionStatus(); }
    catch { sub = await merlin.getSubscription(); }
  } else {
    sub = await merlin.getSubscription();
  }
  if (sub?.subscribed) {
    // Server confirmed we're already Pro — reflect in UI and open billing.
    document.getElementById('trial-text').textContent = '✦ Pro';
    document.querySelector('.subscribe-cta').textContent = 'Manage';
    document.getElementById('subscribe-btn').classList.add('subscribed');
    _trialExpired = false;
    merlin.openManage();
    return;
  }
  showModal({
    title: 'Unlock Merlin Pro',
    body: 'Enter a license key to activate, or subscribe for full access.',
    inputPlaceholder: 'License key (e.g. XXXX-XXXX)',
    confirmLabel: 'Activate',
    cancelLabel: 'Subscribe',
    onConfirm: (key) => {
      if (key && key.length > 0) {
        merlin.activateKey(key).then((result) => {
          if (result.success) {
            document.getElementById('trial-text').textContent = '✦ Pro';
            document.querySelector('.subscribe-cta').textContent = 'Manage';
            document.getElementById('subscribe-btn').classList.add('subscribed');
            _trialExpired = false;
          } else {
            showModal({ title: 'Invalid Key', body: result.error || 'That key didn\'t work. Check for typos and try again.', confirmLabel: 'OK', onConfirm: () => {} });
          }
        });
      } else {
        merlin.openSubscribe();
      }
    },
    onCancel: () => { merlin.openSubscribe(); },
  });
});

// Auto-activate when Stripe payment completes (polled from main.js) OR
// when the launch-time reconcile restores Pro from the server.
merlin.onSubscriptionActivated(() => {
  // Flip the header button to "Manage Pro" state instead of hiding it —
  // the user still needs access to the billing portal.
  document.getElementById('trial-text').textContent = '✦ Pro';
  document.querySelector('.subscribe-cta').textContent = 'Manage';
  const btn = document.getElementById('subscribe-btn');
  btn.classList.remove('hidden-sub');
  btn.classList.add('subscribed');
  btn.style.borderColor = '';
  btn.style.animation = '';
  _trialExpired = false;
  const bubble = addClaudeBubble();
  textBuffer = '✦ Welcome to Merlin Pro — all features unlocked.';
  finalizeBubble();
});

// ── Window Controls ─────────────────────────────────────────
document.getElementById('btn-min').addEventListener('click', () => merlin.winMinimize());
document.getElementById('btn-max').addEventListener('click', () => merlin.winMaximize());
document.getElementById('btn-close').addEventListener('click', () => merlin.winClose());

// ── Theme Toggle (sun/moon in titlebar) ─────────────────────
// Flips `data-theme` on <html>. The head-inline bootstrap script already
// applied the persisted choice before paint — this handler just flips and
// persists subsequent clicks.
document.getElementById('theme-toggle').addEventListener('click', () => {
  const root = document.documentElement;
  const next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
  if (next === 'light') root.setAttribute('data-theme', 'light');
  else root.removeAttribute('data-theme');
  try { localStorage.setItem('merlin.theme', next); } catch (_) { /* storage disabled */ }
});

// ── Startup IPC snapshot ────────────────────────────────────
// getBrands / loadState / getBriefing each fire exactly ONCE at launch.
// Two boot readers used to issue them independently (the module-level
// loadBrands() chain near loadPerfBar startup wiring, and init() below),
// doubling the launch IPC for identical data. bootSnapshot() memoizes the
// three promises; both boot readers await the same objects. Later callers
// (turn-end refresh, brand-activated, magic-panel open) must NOT use this:
// they need live data, so they call the merlin.* IPC directly.
let _bootSnapshot = null;
function bootSnapshot() {
  if (!_bootSnapshot) {
    _bootSnapshot = {
      brands: merlin.getBrands().catch(() => []),
      state: merlin.loadState().catch(() => ({})),
      briefing: merlin.getBriefing().catch(() => null),
    };
  }
  return _bootSnapshot;
}

// ── Setup Flow ──────────────────────────────────────────────
async function init() {
  // Warmup-perf: every IPC in this function used to be awaited serially before
  // the welcome bubble rendered, which left the chat blank for hundreds of ms
  // after the window painted. Fire version in the background (cosmetic titlebar
  // label), show the welcome immediately, then parallelize the main-process
  // reads that personalize it.
  const vLabel = document.getElementById('version-label');
  if (vLabel && merlin.getVersion) {
    merlin.getVersion().then((info) => {
      if (!info) return;
      const ver = typeof info === 'object' ? info.version : info;
      vLabel.textContent = 'v' + ver;
      const bullets = (typeof info === 'object' && info.whatsNew && info.whatsNew.length)
        ? info.whatsNew.slice(0, 3).map(b => '• ' + b).join('\n')
        : '• Up to date';
      vLabel.dataset.tip = '✦ What\'s New\n' + bullets + '\n\nClick to check for updates';
    }).catch(() => {});

    // Click to manually check for updates (auto-check fires every 30 min,
    // but users want a way to force it after seeing a new release land).
    vLabel.style.cursor = 'pointer';
    vLabel.addEventListener('click', async () => {
      if (!merlin.checkForUpdates) return;
      const original = vLabel.textContent;
      vLabel.textContent = 'checking…';
      try {
        const result = await merlin.checkForUpdates();
        if (!result?.ok) {
          vLabel.textContent = 'check failed';
          setTimeout(() => { vLabel.textContent = original; }, 2000);
          return;
        }
        if (result.hasUpdate) {
          // The IPC handler already fired update-available; the toast will appear.
          vLabel.textContent = `v${result.latest} ready`;
        } else {
          vLabel.textContent = 'up to date';
          setTimeout(() => { vLabel.textContent = original; }, 2000);
        }
      } catch {
        vLabel.textContent = 'check failed';
        setTimeout(() => { vLabel.textContent = original; }, 2000);
      }
    });
  }

  // Show chat immediately with a neutral welcome — no blank screen, no "loading…"
  // verbiage. The bubble paints on the very first frame after the window shows,
  // so the user's perception of "ready" lands immediately. Brand name + briefing
  // detail fills in as soon as the parallel IPCs below resolve (~100–300 ms),
  // and the SDK preflight's "✦ brand is ready — N products loaded" response
  // streams in as the definitive readiness signal.
  const welcomeBubble = addClaudeBubble();
  welcomeBubble.classList.remove('streaming');
  // Neutral initial text — "Welcome back." is wrong for a first-run user and
  // would flash visibly into "Hey — I'm Merlin…" once Promise.all resolves.
  // "Welcome." is accurate for both the returning and new-user branches below.
  welcomeBubble.innerHTML = 'Welcome.';

  // Fire the three main-process reads in parallel (previously awaited serially,
  // ~100 ms × 3 = up to ~300 ms of chained IPC latency during first paint).
  // bootSnapshot() shares the promises with the boot loadBrands() chain so
  // launch issues each IPC exactly once (dedup pass, 2026-07-11).
  const bootReads = bootSnapshot();
  const [existingBrands, savedState, briefing] = await Promise.all([
    bootReads.brands,
    bootReads.state,
    bootReads.briefing,
  ]);
  const isReturning = existingBrands && existingBrands.length > 0;
  const activeBrand = savedState?.activeBrand || (isReturning ? existingBrands[0].name : null);
  const activeBrandObj = existingBrands?.find(b => b.name === activeBrand) || existingBrands?.[0];
  const brandName = activeBrandObj?.displayName || activeBrand || (isReturning ? existingBrands[0].name : null);
  // Persist active brand so main.js initial prompt uses the same one
  if (activeBrand && (!savedState?.activeBrand || savedState.activeBrand !== activeBrand)) {
    merlin.saveState({ activeBrand });
  }
  const productCount = isReturning ? existingBrands.reduce((sum, b) => sum + (b.productCount || 0), 0) : 0;

  if (isReturning) {
    // Morning briefing: already fetched by the parallel bootSnapshot() reads
    // above (this branch used to re-issue getBriefing, doubling the IPC).
    // Look up the active brand's prior conversation. If we have one, skip
    // the "Welcome back — loading..." placeholder and paint the history
    // instead — the user resumes exactly where they left off per brand.
    const priorThread = activeBrand
      ? await merlin.getBrandThread(activeBrand).catch(() => ({ bubbles: [] }))
      : { bubbles: [] };
    const hasPriorThread = priorThread && Array.isArray(priorThread.bubbles) && priorThread.bubbles.length > 0;

    if (briefing) {
      welcomeBubble.classList.remove('streaming');
      let briefingHtml = `<div class="briefing-card"><div class="briefing-header">✦ While you were away</div>`;
      if (briefing.ads) briefingHtml += `<div class="briefing-section"><div class="briefing-label">Ad Performance</div><div class="briefing-content">${escapeHtml(briefing.ads)}</div></div>`;
      if (briefing.content) briefingHtml += `<div class="briefing-section"><div class="briefing-label">Content Published</div><div class="briefing-content">${escapeHtml(briefing.content)}</div></div>`;
      if (briefing.revenue) briefingHtml += `<div class="briefing-section"><div class="briefing-label">Revenue</div><div class="briefing-content">${escapeHtml(briefing.revenue)}</div></div>`;
      if (briefing.recommendation) briefingHtml += `<div class="briefing-section"><div class="briefing-label">💡 Recommendation</div><div class="briefing-content">${escapeHtml(briefing.recommendation)}</div></div>`;
      briefingHtml += `</div>`;
      welcomeBubble.innerHTML = briefingHtml;
      merlin.dismissBriefing(); // Mark as seen so it doesn't repeat
      currentBubble = null;
      textBuffer = '';
      // No "Welcome back — loading…" filler bubble: the SDK preflight reply
      // ("✦ {brand} is ready — N products loaded") streams in on its own and
      // stands as the actual welcome. A second placeholder sparkle here was
      // pure duplication.
    } else if (!hasPriorThread) {
      // Reuse welcomeBubble as the streaming target for the SDK preflight
      // reply. Wiring `currentBubble` here makes content_block_start's
      // `if (!currentBubble) addClaudeBubble()` skip the new-bubble path,
      // so the reply replaces "Welcome." in place — one sparkle total,
      // no stray empty bubble above the ready message.
      welcomeBubble.classList.add('streaming');
      currentBubble = welcomeBubble;
      textBuffer = '';
    } else {
      // Prior thread will paint; drop the empty welcome bubble so the chat
      // doesn't start with a stray "..." above the restored history.
      // `welcomeBubble` is the inner .msg-bubble element; removing it alone
      // left the wrapper's ✦ avatar orphaned above the first real message.
      // Remove the whole `.msg` wrapper so the avatar goes with it.
      (welcomeBubble.closest('.msg') || welcomeBubble).remove();
      currentBubble = null;
      textBuffer = '';
    }

    // Paint prior conversation history (if any). Non-streaming, no TTS —
    // this is rehydration, not a new response.
    if (hasPriorThread) {
      for (const b of priorThread.bubbles) {
        if (!b || (b.role !== 'user' && b.role !== 'claude')) continue;
        if (typeof b.text !== 'string' || b.text.length === 0) continue;
        renderBubbleFromLog(b.role, b.text);
      }
      scrollToBottom(true);
    }

    // Native progress bar handles onboarding status — no duplicate in chat
  } else {
    // New user — clean welcome, native progress bar handles status.
    // §3.14: pick starter-chip preset based on the goal persisted by the
    // goal-overlay (Cluster-O). Graceful fallback to 'explore' when the
    // checkpoint bridge isn't available or the user skipped the overlay.
    welcomeBubble.innerHTML = 'Hey — I\'m Merlin, your AI marketing wizard.<br>Tell me your brand or website first, and I\'ll set everything up before we connect stores or ad accounts.';
    const checkpoint = await _readOnboardingCheckpointSafe();
    renderStarterChips(welcomeBubble, 'new', checkpoint && checkpoint.goal);
    // First-run only: stage the reveal so the greeting fades in first, then the
    // starter chips follow in a short stagger (total < 800ms). Returning users
    // never hit this branch, so their history/briefing paints instantly.
    welcomeBubble.classList.add('reveal-item');
    welcomeBubble.style.animationDelay = '0ms';
    const chipRow = welcomeBubble.querySelector('[data-starter-chips]');
    if (chipRow) {
      const chips = chipRow.children;
      for (let i = 0; i < chips.length; i++) {
        const chip = chips[i];
        if (!chip || chip.nodeType !== 1) continue;
        chip.classList.add('reveal-item');
        // Base 220ms so chips land after the greeting, then 90ms per chip.
        chip.style.animationDelay = (220 + Math.min(i * 90, 400)) + 'ms';
      }
    }
  }

  window._welcomeShown = true;

  // Warmup-perf: pre-warm the SDK subprocess in the background so the first
  // user message doesn't pay for a cold spawn + OAuth inject + preflight
  // round-trip. For authenticated returning users the SDK spawns and runs
  // its silent /merlin preflight concurrently with the user reading the
  // welcome; any message they type during warmup queues into
  // pendingMessageQueue (main.js send-message handler) and drains right
  // after the preflight response, so no keystroke is ever lost. For
  // first-run users who aren't signed in, startSession triggers the unified
  // auth-required flow — same behavior as before, just fires proactively
  // instead of waiting for the user's first Enter to surface the missing
  // credentials.
  merlin.checkSetup(false).then(() => { merlin.startSession(); })
    .catch(() => { merlin.startSession(); });
}


// REGRESSION GUARD (2026-04-23, §3.14): the `new`-mode starter chip set
// is chosen from the onboarding checkpoint's `goal` value (persisted by
// Cluster-O's goal-overlay chip click). Each goal maps to a single first-
// action chip written in the USER'S voice ("Let's set up my brand…") not
// meta-instruction to the model ("Help me set up a new brand. Ask me…").
// The old prompt-to-Claude phrasing was a UX regression flagged in the
// 2026-04-23 audit — real users were reading "Ask me for my website and
// walk me through the rest" and wondering why they were being asked to
// instruct Merlin on how to greet them. First-user chips now ARE the
// sentence the user would say. Default chip set (no goal persisted OR
// goal === 'explore') is the exploratory trio. Do not revert to the
// meta-instruction phrasing without re-reading this comment — the audit
// §3.14 row exists to stop this specific regression from re-landing.
const STARTER_CHIPS_BY_GOAL = {
  'first-ad': [
    { glyph: '✦', label: "Let's set up my brand and push your first ad", prompt: "Let's set up my brand and push your first ad." },
    { glyph: '🎨', label: 'Show me what Merlin can make', prompt: 'Make a sample ad so I can see what Merlin can do.' },
    { glyph: '🎓', label: 'Quick tour please', prompt: 'Give me a quick tour of what Merlin can do for my marketing.' },
  ],
  'blog-post': [
    { glyph: '✦', label: "Let's write your first blog post", prompt: "Let's write my first blog post." },
    { glyph: '🔍', label: 'Find blog topics that rank', prompt: 'Find blog topics I could rank on this month.' },
    { glyph: '🎓', label: 'Quick tour please', prompt: 'Give me a quick tour of what Merlin can do for my marketing.' },
  ],
  'seo-audit': [
    { glyph: '✦', label: "Let's audit my SEO", prompt: "Let's audit my SEO — find the biggest wins I can ship this week." },
    { glyph: '🔍', label: 'Keywords my competitors rank for', prompt: 'Show me keywords my top competitors rank for that I don\'t.' },
    { glyph: '🎓', label: 'Quick tour please', prompt: 'Give me a quick tour of what Merlin can do for my marketing.' },
  ],
  'shopify-review': [
    { glyph: '✦', label: "Let's see how my store is doing", prompt: "Let's see how my store is doing." },
    { glyph: '📈', label: 'Revenue + top products', prompt: 'Show me my revenue, top products, and where sales are coming from.' },
    { glyph: '🎓', label: 'Quick tour please', prompt: 'Give me a quick tour of what Merlin can do for my marketing.' },
  ],
  'explore': [
    { glyph: '✦', label: 'Set up my brand', prompt: 'Help me set up a new brand. Ask me for my website and walk me through the rest.' },
    { glyph: '🎨', label: 'Make a sample ad', prompt: 'Make a sample ad so I can see what Merlin can do.' },
    { glyph: '🎓', label: 'Show me how Merlin works', prompt: 'Give me a quick tour of what Merlin can do for my marketing.' },
  ],
};

// §3.14: return the preset list for `new` mode based on persisted goal.
// Exported (via window._merlinTestables) for testing without DOM boot.
function _pickStarterChipsForGoal(goal) {
  if (typeof goal === 'string' && STARTER_CHIPS_BY_GOAL[goal]) return STARTER_CHIPS_BY_GOAL[goal];
  return STARTER_CHIPS_BY_GOAL.explore;
}

// Read the onboarding checkpoint via the IPC bridge. Returns the full
// object or `{}` on missing/malformed/no-bridge. Never throws. The
// renderer-facing wrapper is `window.merlin.readOnboardingCheckpoint` —
// defensively optional because earlier preload builds predate §3.10.
async function _readOnboardingCheckpointSafe() {
  try {
    if (typeof window !== 'undefined' && window.merlin && typeof window.merlin.readOnboardingCheckpoint === 'function') {
      const v = await window.merlin.readOnboardingCheckpoint();
      return (v && typeof v === 'object') ? v : {};
    }
  } catch {}
  return {};
}
async function _writeOnboardingCheckpointSafe(partial) {
  try {
    if (typeof window !== 'undefined' && window.merlin && typeof window.merlin.writeOnboardingCheckpoint === 'function') {
      await window.merlin.writeOnboardingCheckpoint(partial);
      return true;
    }
  } catch {}
  return false;
}

// Starter chips under the first welcome bubble. Give new users a visible
// first-click instead of a blank input box. Each chip, when clicked,
// pre-fills the composer and sends it through the normal sendMessage()
// path so the bubble renders like a real user turn and SDK routing runs
// as if the user typed it. Chips vanish once any user message has been
// sent (handled by dismissStarterChips()).
function renderStarterChips(hostBubble, mode, goal) {
  if (!hostBubble) return;
  const row = document.createElement('div');
  row.className = 'starter-chips';
  row.setAttribute('data-starter-chips', '1');
  const presets = mode === 'new'
    ? _pickStarterChipsForGoal(goal)
    : [
        { glyph: '📈', label: 'How are my ads?',      prompt: 'How are my ads performing right now? Show me the cross-platform dashboard.' },
        { glyph: '🎨', label: 'Make an ad',            prompt: 'Make me a new ad. Ask me which product and which platform.' },
        { glyph: '🚀', label: 'Push to Meta',          prompt: 'Push my latest ad to Meta. Show me the preview and cost before anything runs.' },
        { glyph: '🔍', label: 'Audit my SEO',          prompt: 'Audit my SEO — find the highest-impact wins I can ship this week.' },
        { glyph: '📧', label: 'Plan an email',         prompt: 'Plan a Klaviyo email campaign. Ask me which flow (welcome / cart / win-back / etc.).' },
      ];
  presets.forEach(p => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'starter-chip';
    chip.innerHTML = `<span class="starter-chip-glyph">${p.glyph}</span><span class="starter-chip-label"></span>`;
    chip.querySelector('.starter-chip-label').textContent = p.label;
    chip.addEventListener('click', () => {
      if (!input) return;
      input.value = p.prompt;
      try { autoResize(); } catch {}
      dismissStarterChips();
      sendMessage();
    });
    row.appendChild(chip);
  });
  hostBubble.appendChild(row);
}

function dismissStarterChips() {
  document.querySelectorAll('[data-starter-chips]').forEach(el => el.remove());
}

// Setup overlay was deleted — no setup event handlers needed.
// Claude auth is now checked on message send (see main.js send-message handler).

// ── Message Rendering ───────────────────────────────────────
function addUserBubble(text) {
  const div = document.createElement('div');
  div.className = 'msg msg-user';
  div.style.whiteSpace = 'pre-wrap';
  div.textContent = text;
  messages.appendChild(div);
  // New user turn starts — clear any artifact list that didn't get reset by
  // a successful `result` (e.g. previous turn errored before completion).
  // Without this, artifacts from a failed turn would leak into the next one.
  _turnImageArtifactsSet.clear();
  _pendingMessageBreak = false;
  pruneOldMessages(); // §4.5 reactive eviction — fires only on new-message insert
  scrollToBottom(true); // User sent a message — always scroll to show it
}

function addClaudeBubble() {
  const wrapper = document.createElement('div');
  wrapper.className = 'msg msg-claude';

  const avatar = document.createElement('div');
  avatar.className = 'msg-avatar';
  avatar.textContent = '✦';

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble streaming';

  wrapper.appendChild(avatar);
  wrapper.appendChild(bubble);
  messages.appendChild(wrapper);

  currentBubble = bubble;
  textBuffer = '';
  lastRenderedLength = 0;
  _streamRenderState = null; // §4.2/5.2 reset incremental render cache
  _factStreamStart(); // arms tail quarantine for this bubble; no-op when flag is off
  pruneOldMessages(); // §4.5 reactive eviction — fires only on new-message insert
  scrollToBottom();
  return bubble;
}

// Render a persisted bubble (no streaming, no scroll, no TTS, no sparkle).
// Used to rehydrate the chat from the per-brand thread store on startup
// and on brand switch. Kept isolated from addUserBubble/addClaudeBubble so
// live-streaming state (currentBubble, textBuffer) is never disturbed.
function renderBubbleFromLog(role, text) {
  if (role === 'user') {
    const div = document.createElement('div');
    div.className = 'msg msg-user';
    div.style.whiteSpace = 'pre-wrap';
    div.textContent = String(text);
    messages.appendChild(div);
    return div;
  }
  if (role === 'claude') {
    const wrapper = document.createElement('div');
    wrapper.className = 'msg msg-claude';
    const avatar = document.createElement('div');
    avatar.className = 'msg-avatar';
    avatar.textContent = '✦';
    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';
    bubble.innerHTML = renderMarkdown(String(text));
    // Replay button so the user can still hear past responses aloud.
    if (typeof addReplayButton === 'function') {
      try { addReplayButton(bubble, String(text)); } catch {}
    }
    wrapper.appendChild(avatar);
    wrapper.appendChild(bubble);
    messages.appendChild(wrapper);
    return bubble;
  }
  return null;
}

// Visual divider inserted into the chat when the user switches brands. Makes
// the context boundary obvious — the prior conversation is still visible but
// clearly sits "above" the new brand's history.
function renderBrandDivider(label) {
  const div = document.createElement('div');
  div.className = 'msg-divider brand-divider';
  div.style.cssText = 'text-align:center;color:var(--muted,#888);font-size:12px;padding:12px 0;border-top:1px solid var(--border,#2a2a2a);border-bottom:1px solid var(--border,#2a2a2a);margin:12px 0;letter-spacing:0.05em;';
  div.textContent = `— now working in ${label} —`;
  messages.appendChild(div);
  return div;
}

// Replace the entire chat with a rehydrated thread. Finalizes any streaming
// bubble first so the old session's half-rendered turn doesn't orphan state.
function paintBrandThread(bubbles) {
  try { finalizeBubble(); } catch {}
  messages.innerHTML = '';
  currentBubble = null;
  textBuffer = '';
  isStreaming = false;
  _pendingMessageBreak = false;
  _turnImageArtifactsSet.clear();
  // REGRESSION GUARD (2026-05-04, stuck-chat-brand-switch-no-reset
  // incident): brand switch must ALWAYS clear ALL turn-state flags,
  // not just isStreaming. Pre-fix sessionActive / setInputDisabled /
  // status-pill / typing-indicator / ticking-timer / stream-watchdog
  // could survive a brand switch if the prior turn was hung — Ryan
  // 2026-05-04 reported "even switching brands did not reset" after
  // the no-result-event freeze. Brand switch is the user's escape
  // hatch when the chat is wedged; it MUST work no matter what state
  // the prior turn left behind.
  sessionActive = false;
  try { setInputDisabled(false); } catch {}
  try { removeTypingIndicator(); } catch {}
  try { clearStatusLabel(); } catch {}
  try { stopTickingTimer(); } catch {}
  try { stopStreamWatchdog(); } catch {}
  if (!Array.isArray(bubbles) || bubbles.length === 0) return 0;
  for (const b of bubbles) {
    if (!b || (b.role !== 'user' && b.role !== 'claude')) continue;
    if (typeof b.text !== 'string' || b.text.length === 0) continue;
    renderBubbleFromLog(b.role, b.text);
  }
  scrollToBottom(true);
  return bubbles.length;
}

// REGRESSION GUARD (2026-04-23, §4.8):
// Optimistic preseed for brand switches. `merlin.switchBrand(brand)` does an
// IPC round-trip + reads the brand's bubble log off disk — typical latency
// is 150-450ms, and on slow disks (external HDD, spinning media) it can
// spike to 1.5s. That's the dropdown → SDK-resume hop where the chat would
// previously stay frozen on the prior brand's transcript, making the switch
// feel broken. `preseedBrandSwitch(brand)` is called synchronously at the
// start of the switch handler: it wipes the chat, inserts the new brand
// divider, and drops a single "Switching to <brand>…" placeholder bubble
// immediately. When paintBrandThread runs a few hundred ms later, it blows
// this preseed away and paints the real log. No flicker because both
// operations are rAF-aligned (messages.innerHTML = '' runs under the same
// frame as the first appendChild). Skipped when switching to the same
// brand (the prevBrand === newBrand guard in the caller) — there's nothing
// to preseed then.
function preseedBrandSwitch(brandLabel) {
  try { finalizeBubble(); } catch {}
  messages.innerHTML = '';
  currentBubble = null;
  textBuffer = '';
  isStreaming = false;
  _pendingMessageBreak = false;
  _turnImageArtifactsSet.clear();
  // Mirror paintBrandThread's full-reset (REGRESSION GUARD 2026-05-04,
  // stuck-chat-brand-switch-no-reset). The preseed runs synchronously at
  // brand-switch start; paintBrandThread runs ~150-450ms later when the
  // SDK swap returns — but if the chat is hung BEFORE the swap, the
  // preseed's reset is what actually unsticks the input bar so the user
  // can interact with the new brand immediately.
  sessionActive = false;
  try { setInputDisabled(false); } catch {}
  try { removeTypingIndicator(); } catch {}
  try { clearStatusLabel(); } catch {}
  try { stopTickingTimer(); } catch {}
  try { stopStreamWatchdog(); } catch {}
  const placeholder = document.createElement('div');
  placeholder.className = 'msg msg-claude brand-preseed';
  placeholder.style.cssText = 'opacity:0.6;font-style:italic;padding:14px 18px';
  const label = brandLabel ? String(brandLabel).slice(0, 60) : 'the new brand';
  placeholder.textContent = `Switching to ${label}…`;
  messages.appendChild(placeholder);
  scrollToBottom(true);
  return placeholder;
}

let lastRenderedLength = 0;

// REGRESSION GUARD (2026-04-23, §4.2 / §5.2):
// Incremental streaming render — the bubble's rendered HTML is split into a
// "stable prefix" (paragraphs / blocks that have already closed and won't
// change with more deltas) and a "tail" (the current incomplete paragraph
// that is still growing). The stable prefix's parsed HTML is cached on
// `_streamRenderState`; only the tail is re-parsed per frame. For a long
// response (e.g. a 5KB dashboard summary), this cuts per-frame marked+
// DOMPurify work from O(fullText) to O(tailLen) — typical tail is ≤600
// chars, so even a 10KB buffer only re-parses the last ~6% each frame.
//
// The prefix boundary is the last double-newline (paragraph break) in the
// streamed text, minus any trailing whitespace. If no paragraph break has
// arrived yet we keep everything as tail (first few paragraphs of a reply
// go straight through the old full-render path, which is already fast
// when the text is short). On `finalizeBubble` we always do a full render
// so fact-binding / chart-mount pipelines see the complete document.
//
// Reset on new bubble via `_streamRenderState = null` in addClaudeBubble.
let _streamRenderState = null; // {prefixText, prefixHtml}

// Two-container streaming write (2026-07-11, DOM-churn follow-up to the
// guard above): caching prefix HTML cut the markdown+DOMPurify parse to
// O(tail), but the final `innerHTML = prefixHtml + tailHtml` assignment
// still made the BROWSER re-parse the whole reply's DOM every rAF tick.
// The bubble now streams into two child containers: `.stream-prefix`
// (written only when the paragraph boundary advances) and `.stream-tail`
// (the only per-frame innerHTML write). Both are display:contents in CSS
// so block flow is identical to the flat structure. finalizeBubble still
// does ONE full flat render, so the finished bubble's DOM is exactly what
// it always was; the containers exist only mid-stream. The fact-binding
// path (factBindingEnabled) keeps the legacy full-bubble write because
// _factApplyAndMount operates on the whole document.
function ensureStreamContainers(bubble) {
  let els = bubble._streamEls;
  if (!els || els.prefixEl.parentNode !== bubble || els.tailEl.parentNode !== bubble) {
    bubble.innerHTML = '';
    const prefixEl = document.createElement('div');
    prefixEl.className = 'stream-prefix';
    const tailEl = document.createElement('div');
    tailEl.className = 'stream-tail';
    bubble.appendChild(prefixEl);
    bubble.appendChild(tailEl);
    els = { prefixEl, tailEl, created: true };
    bubble._streamEls = els;
    return els;
  }
  els.created = false;
  return els;
}

// REGRESSION GUARD (2026-04-23, §4.4):
// Hoisted `factBindingEnabled` check to top-level of the per-frame callback
// so the boolean short-circuit (false in all production builds today) skips
// the bridge handle lookup + wrapper calls entirely rather than entering
// them and returning early. Saves ~2ms per frame on hot streaming turns —
// small per-frame, but paid 30-60 times per second during heavy streams.
// REGRESSION GUARD (2026-06-28, streamed-auth-error-leak):
// The Claude Agent SDK streams a 401 credential failure back as ordinary
// assistant TEXT — e.g. "Failed to authenticate. API Error: 401 {...
// "type":"authentication_error" ... request_id ...}". main.js's
// isSdkAuthErrorMessage interceptor swallows the one-shot wrapper and the
// single-delta case, but when the payload arrives fragmented across stream
// deltas no single chunk holds the full fingerprint, so it slips through to
// appendText and the raw JSON (with the request_id) paints into a chat
// bubble — a Rule 6 credential leak a paying user hit 2026-06-28. This is the
// shape-independent renderer backstop: detect the SDK's literal auth signature
// on the ACCUMULATED stream text and route to the sign-in flow instead of ever
// rendering it. The signature is intentionally narrow (the exact "Failed to
// authenticate. API Error: 401" phrase) so legitimate assistant prose that
// merely discusses authentication is never suppressed.
function streamedAuthErrorPresent(text) {
  if (!text || typeof text !== 'string') return false;
  return /failed to authenticate\.\s*api error:\s*401/i.test(text);
}

// interceptStreamedAuthError wipes the partially-streamed raw auth payload off
// screen and hands the UI to the unified sign-in flow (runAuthRequiredFlow) —
// the same path onAuthRequired uses, which auto-opens the browser login and
// replays the triggering message on success. Idempotent via _authLoginInFlight.
function interceptStreamedAuthError() {
  if (_authLoginInFlight) return;
  console.warn('[auth] streamed auth-error detected in renderer — suppressing raw payload, routing to sign-in');
  // Drop the in-flight bubble holding the partial raw payload + reset every
  // streaming-render variable so nothing re-paints the leaked text.
  if (currentBubble) { try { currentBubble.remove(); } catch {} }
  currentBubble = null;
  textBuffer = '';
  _streamRenderState = null;
  lastRenderedLength = 0;
  if (typeof runAuthRequiredFlow === 'function') {
    runAuthRequiredFlow({ context: 'streamed auth error' });
  }
}

function appendText(text) {
  // REGRESSION GUARD (2026-05-03, escape-cancel-leaves-stale-bubble incident):
  // when Escape canceled a turn we marked currentBubble.dataset.canceled='true'.
  // Any late-arriving text_delta events that race the SDK abort would
  // otherwise paint into the canceled bubble (and worse, into the NEXT
  // turn's bubble after addClaudeBubble re-uses the reference). Drop
  // the write — the user has explicitly stopped this turn.
  if (currentBubble && currentBubble.dataset.canceled === 'true') return;
  // REGRESSION GUARD (2026-06-28, streamed-auth-error-leak): once the sign-in
  // flow owns the UI (interceptStreamedAuthError / onAuthRequired), drop any
  // late streamed text from the failed turn so a raw 401 payload can never
  // paint into a bubble behind the sign-in prompt.
  if (_authLoginInFlight) return;
  // Fact binding: pass the delta through the tail quarantine before it joins
  // the text buffer. When the flag is off this returns `text` unchanged, so
  // the streaming behavior is identical to before.
  const safeDelta = factBindingEnabled ? _factStreamConsume(text) : text;
  textBuffer += safeDelta;
  if (!rafPending) {
    rafPending = true;
    requestAnimationFrame(() => {
      if (currentBubble && textBuffer.length !== lastRenderedLength) {
        // Strip leading <voice>speak|silent</voice> before render so the
        // UI metadata tag never flashes visibly during streaming.
        const { speak, cleaned, resolved } = stripVoiceTag(textBuffer);
        // §4.2 / §5.2: try to reuse the cached prefix HTML.
        let prefixHtml = '';
        let tailHtml = '';
        let prefixAdvanced = false;
        const boundary = cleaned.lastIndexOf('\n\n');
        const canReuse = _streamRenderState
          && boundary > 0
          && cleaned.startsWith(_streamRenderState.prefixText);
        if (canReuse && boundary > _streamRenderState.prefixText.length) {
          // REGRESSION GUARD (2026-05-03, chat-sluggishness incident):
          // pre-fix this re-parsed the FULL prefix every frame — the
          // cache.prefixHtml field was stored but never read. On a 5KB
          // dashboard reply that meant DOMPurify ran over ~5000 chars
          // 30-60× per second of streaming. Now we reuse the cached
          // HTML up to the OLD boundary and only render the delta
          // between OLD and NEW boundaries, plus the tail. ~80% less
          // markdown+sanitize work per frame on long streams.
          const oldBoundary = _streamRenderState.prefixText.length;
          const newPrefix = cleaned.slice(0, boundary);
          const newTail = cleaned.slice(boundary);
          const deltaPrefix = cleaned.slice(oldBoundary, boundary);
          const newPrefixHtml = _streamRenderState.prefixHtml + renderMarkdown(deltaPrefix);
          prefixHtml = newPrefixHtml;
          tailHtml = renderMarkdown(newTail);
          prefixAdvanced = true;
          _streamRenderState = { prefixText: newPrefix, prefixHtml: newPrefixHtml };
        } else if (canReuse) {
          // Boundary unchanged: only the tail paragraph grew. Reuse the
          // cached prefix untouched and re-render just the tail. Pre-split,
          // this case fell into the full-re-render branch below, which
          // nuked the cache and re-seeded it next frame: an alternating
          // full parse the two-container structure exists to avoid.
          prefixHtml = _streamRenderState.prefixHtml;
          tailHtml = renderMarkdown(cleaned.slice(_streamRenderState.prefixText.length));
        } else if (boundary > 0 && !_streamRenderState) {
          // First paragraph break — seed the cache.
          const newPrefix = cleaned.slice(0, boundary);
          const newTail = cleaned.slice(boundary);
          const newPrefixHtml = renderMarkdown(newPrefix);
          prefixHtml = newPrefixHtml;
          tailHtml = renderMarkdown(newTail);
          prefixAdvanced = true;
          _streamRenderState = { prefixText: newPrefix, prefixHtml: newPrefixHtml };
        } else {
          // Pre-first-paragraph or content before the cached prefix
          // changed (rare — happens when upstream rewrites an earlier
          // chunk). Full re-render (lands entirely in the tail container;
          // prefixAdvanced forces the prefix container clear).
          prefixHtml = '';
          tailHtml = renderMarkdown(cleaned);
          prefixAdvanced = true;
          _streamRenderState = null;
        }
        // §4.4: top-level gate — skip the bridge helpers entirely when the
        // flag is off. _factApplyAndMount / _factMountCharts return the
        // HTML unchanged when disabled, but we avoid even entering them.
        // Fact binding rewrites the WHOLE document, so that path keeps the
        // legacy full-bubble write.
        if (factBindingEnabled) {
          currentBubble.innerHTML = _factApplyAndMount(prefixHtml + tailHtml);
          _factMountCharts(currentBubble);
        } else {
          // Two-container write (see ensureStreamContainers): the browser
          // re-parses the committed prefix ONLY when the paragraph boundary
          // advances; the tail is the sole per-frame innerHTML write.
          const els = ensureStreamContainers(currentBubble);
          if (els.created || prefixAdvanced) {
            els.prefixEl.innerHTML = prefixHtml;
          }
          els.tailEl.innerHTML = tailHtml;
        }
        lastRenderedLength = textBuffer.length;
        // Streaming TTS: feed complete sentences as they arrive so the
        // wizard starts speaking while Claude is still typing. Guarded on
        // resolved so we never synth the raw "<voice>speak</voice>" tag
        // before we know what Claude is opening with.
        if (voiceEnabled && speak && resolved && cleaned.length > 0) {
          _flushStreamingSpeakSentences(currentBubble, cleaned);
        }
      }
      scrollToBottom();
      rafPending = false;
    });
  }
}

let sessionActive = false;

function setInputDisabled(disabled) {
  const bar = document.getElementById('input-bar');
  if (disabled) {
    bar.classList.add('input-disabled');
    input.setAttribute('readonly', '');
    sendBtn.disabled = true;
  } else {
    bar.classList.remove('input-disabled');
    input.removeAttribute('readonly');
    sendBtn.disabled = false;
  }
}

// ── Offline Detection ────────────────────────────────────────
const offlineBanner = document.getElementById('offline-banner');
function updateOnlineStatus() {
  if (navigator.onLine) {
    offlineBanner.classList.add('hidden');
  } else {
    offlineBanner.classList.remove('hidden');
  }
}
window.addEventListener('online', updateOnlineStatus);
window.addEventListener('offline', updateOnlineStatus);
updateOnlineStatus();

let typingTimeout = null;
let typingStuckTimeout = null;

// REGRESSION GUARD (2026-05-04, stuck-chat-no-result-event incident +
// 2026-05-04 v2 false-positive-on-long-tool incident):
// Stream watchdog with TOOL-AWARE rolling extensions.
//
// Why the extensions matter (v2 incident, 2026-05-04): the v1 watchdog
// fired at a flat 90s of no-events and force-recovered the UI mid-turn
// while legitimate long tools were running. Brand scrape ships with a
// 90s overall timeout (Hard-Won Rule 13) — exactly at the watchdog
// threshold. Competitor lookups, video gen, large image batches all
// run >90s of intentional silence between tool_use → tool_result. The
// v1 watchdog interrupted Ryan's "yes go ahead" competitor scan turn
// at 90s with a "Connection went silent — try sending your message
// again" notice WHILE the scan was actually progressing. Brutal UX.
//
// Two-tier timeout:
//
//   TEXT_STALL_MS = 90s   — fires when NO tool is in flight. Catches
//                            the original stuck-chat case (model
//                            streaming text mid-sentence, Anthropic
//                            stream truncated, no tool active).
//   TOOL_STALL_MS = 600s  — fires when at least one tool_use has
//                            been emitted and not yet returned. 10 min
//                            covers HeyGen renders, full brand scrapes,
//                            large MCP queries — anything legitimately
//                            long.
//   HARD_MAX_STALL_MS = 900s — absolute ceiling regardless of tool
//                            state. Catches forever-hung tools so the
//                            user is NEVER frozen for >15 min.
//
// Tool-flight tracking: increment _pendingToolCount on
// `content_block_start` with type='tool_use', decrement on `result`
// (turn end). The renderer doesn't see explicit tool_result events
// from the SDK in the same way it sees content_block_start, so we
// reset to 0 on result rather than per-tool. This is conservative —
// during a turn with multiple tool calls, the watchdog uses the long
// timeout for the whole turn. Acceptable: a turn that fires 5 tool
// calls is by definition doing real work, and the hard ceiling
// covers the truly-hung case.
const STREAM_STALL_MS = 90000;      // legacy alias for TEXT_STALL_MS — kept as
                                    // a numeric literal so tests asserting
                                    // `const STREAM_STALL_MS = <digits>` keep matching
const TEXT_STALL_MS = STREAM_STALL_MS; // 90s — text-streaming stall (no tool in flight)
const TOOL_STALL_MS = 600000;       // 10 min — rolling extension while tool is in flight
const HARD_MAX_STALL_MS = 900000;   // 15 min — absolute ceiling regardless of state

let _streamWatchdog = null;
let _pendingToolCount = 0;
let _watchdogTurnStartedAt = 0;
let _lastSdkEventAt = 0;

function _watchdogTimeoutMs() {
  return _pendingToolCount > 0 ? TOOL_STALL_MS : TEXT_STALL_MS;
}

function bumpStreamWatchdog() {
  _lastSdkEventAt = Date.now();
  if (!_watchdogTurnStartedAt) _watchdogTurnStartedAt = _lastSdkEventAt;
  if (_streamWatchdog) clearTimeout(_streamWatchdog);
  _streamWatchdog = setTimeout(_streamWatchdogFire, _watchdogTimeoutMs());
}

function _streamWatchdogFire() {
  _streamWatchdog = null;
  if (!isStreaming && !sessionActive) return; // already cleaned up
  const now = Date.now();
  const sinceTurnStart = now - (_watchdogTurnStartedAt || now);
  // Hard ceiling first — any turn running >HARD_MAX_STALL_MS gets
  // recovered, even if a tool is supposedly in flight. Better to
  // interrupt a wedged tool at 15 min than freeze the user forever.
  if (sinceTurnStart < HARD_MAX_STALL_MS && _pendingToolCount > 0) {
    // Tool is in flight and we're under the hard ceiling — re-arm with
    // the long window. Rolling extension.
    try { console.debug('[stream-watchdog] tool in flight (' + _pendingToolCount + ' pending), extending another ' + Math.round(TOOL_STALL_MS/1000) + 's'); } catch {}
    _streamWatchdog = setTimeout(_streamWatchdogFire, TOOL_STALL_MS);
    return;
  }
  // Real stall — force-recover.
  try {
    console.warn('[stream-watchdog] firing recovery — pendingTools=' + _pendingToolCount + ' sinceTurnStart=' + Math.round(sinceTurnStart/1000) + 's');
  } catch {}
  try {
    const seconds = Math.round((now - _lastSdkEventAt) / 1000);
    const note = _pendingToolCount > 0
      ? 'A tool call has been silent for ' + seconds + 's (>' + Math.round(HARD_MAX_STALL_MS/1000) + 's ceiling) — try sending your message again.'
      : 'The response stopped mid-stream (no events for ' + seconds + 's) — try sending your message again.';
    if (textBuffer && !textBuffer.endsWith('\n\n')) textBuffer += '\n\n';
    textBuffer += '⚠️ ' + note;
    finalizeBubble();
  } catch {}
  isStreaming = false;
  sessionActive = false;
  setInputDisabled(false);
  removeTypingIndicator();
  clearStatusLabel();
  stopTickingTimer();
  _pendingToolCount = 0;
  _watchdogTurnStartedAt = 0;
  if (window.merlin && typeof window.merlin.abortActiveQuery === 'function') {
    try { window.merlin.abortActiveQuery().catch(() => {}); } catch {}
  }
}

function stopStreamWatchdog() {
  if (_streamWatchdog) { clearTimeout(_streamWatchdog); _streamWatchdog = null; }
  _pendingToolCount = 0;
  _watchdogTurnStartedAt = 0;
}

// Called by handleStreamEvent when content_block_start arrives with
// type='tool_use'. Increments the in-flight count so the watchdog
// knows to use TOOL_STALL_MS instead of TEXT_STALL_MS for this turn.
function noteToolUseStarted() {
  _pendingToolCount += 1;
  // Re-arm with the (now-longer) timeout so the next fire uses the
  // tool-aware window from this point forward.
  if (isStreaming || sessionActive) bumpStreamWatchdog();
}

// REGRESSION GUARD (2026-07-04, stuck-chat-unarmed-watchdog incident):
// beginAgentTurn is the ONLY place in the renderer allowed to set
// `sessionActive = true`. Before this helper existed, roughly nine
// panel-initiated send paths (brand setup, spellbook panel chat, custom
// spell, first-run "Run now", archive pause/resume/copy-to, Palantir
// generate, competitor merge) each set sessionActive and started the
// ticker by hand but never armed the stream watchdog. Only sendMessage
// and onSdkMessage armed it. If the SDK emitted zero events after one
// of those sends (engine crash before the first frame, dead IPC, SDK
// boot failure), nothing ever scheduled _streamWatchdogFire, so
// sessionActive never cleared and the chat wedged forever: input
// blocked by the double-send guard, ticker counting, no recovery path.
//
// The fix routes EVERY transition to sessionActive=true through this
// helper, which arms the watchdog atomically with the flag. Any future
// code that writes `sessionActive = true` directly is this bug class
// returning; app/renderer-ux.test.js pins the invariant with a source
// scan (exactly one `sessionActive = true` assignment in this file,
// and it lives inside this helper).
//
// Two modes:
//   beginAgentTurn('reason')
//     Full turn arm: typing indicator, turn timers, live ticker,
//     watchdog. Use before any merlin.sendMessage(...) call.
//   beginAgentTurn('reason', { quiet: true })
//     Session (re)start arm: flag + watchdog only, no typing indicator
//     or ticker. Use before merlin.startSession() retry paths where no
//     user turn is pending. The watchdog still guarantees the UI
//     recovers if the restart produces zero events.
function beginAgentTurn(reason, opts) {
  const quiet = !!(opts && opts.quiet);
  if (!quiet) {
    showTypingIndicator();
    turnStartTime = Date.now();
    turnTokens = 0;
    startTickingTimer();
  }
  sessionActive = true;
  bumpStreamWatchdog(); // arm the no-events stall detector
  try { console.debug('[turn] beginAgentTurn:', reason || 'unspecified'); } catch {}
}

function finalizeBubble() {
  if (currentBubble) {
    currentBubble.classList.remove('streaming');
    // Flush any bytes the tail quarantine was holding so the completed
    // bubble has the full text. No-op when fact binding is disabled.
    // §4.4: skip the bridge helpers entirely when disabled.
    if (factBindingEnabled) {
      const tailRest = _factStreamFinalize();
      if (tailRest) textBuffer += tailRest;
    }
    const { speak, cleaned } = stripVoiceTag(textBuffer);
    // §4.2 / §5.2: on finalize we do a full render — the incremental
    // streaming cache is discarded so the complete document flows through
    // fact-binding / chart-mount pipelines one more time. The full innerHTML
    // write below also flattens the mid-stream .stream-prefix/.stream-tail
    // containers, so the finished bubble's DOM is the same flat structure
    // it always was; drop the container refs with the cache.
    _streamRenderState = null;
    delete currentBubble._streamEls;
    if (factBindingEnabled) {
      currentBubble.innerHTML = _factApplyAndMount(renderMarkdown(cleaned));
      _factMountCharts(currentBubble);
    } else {
      currentBubble.innerHTML = renderMarkdown(cleaned);
    }
    // Stack-collapse any artifact galleries the binary just emitted, so a
    // 25-image batch shows as a fanned 4-card preview with click-to-expand
    // into the shared viewer instead of dominating the chat with an open
    // grid. Idempotent — safe to call when the bubble has no galleries.
    try { __transformChatGalleries(currentBubble); } catch {}
    // Assistant bubbles get a replay button + stored raw text so the user
    // can hear any past message even when the global toggle was off.
    if (cleaned && cleaned.trim().length > 0) {
      currentBubble.dataset.speakText = cleaned;
      addReplayButton(currentBubble, cleaned);
      // a11y: announce completion via the visually-hidden live region
      // (#sr-announcer in index.html). Clearing first, then writing on a
      // short delay, makes repeat announcements register with AT.
      try {
        const announcer = document.getElementById('sr-announcer');
        if (announcer) {
          announcer.textContent = '';
          setTimeout(() => { announcer.textContent = 'Merlin finished responding.'; }, 30);
        }
      } catch {}
    }
    if (voiceEnabled && speak && cleaned && cleaned.trim().length > 0) {
      // If a streaming-speak session already fed sentences during the
      // stream, just close it — calling speakMessage here would re-synth
      // the entire response on top of already-playing audio.
      const handledByStream = _finishStreamingSpeak(currentBubble, cleaned);
      if (!handledByStream) speakMessage(cleaned, currentBubble);
    } else if (_streamSpeakState && _streamSpeakState.session.bubbleEl === currentBubble) {
      // Edge case: voice flipped off mid-response (toggle button or Escape
      // already called stopSpeaking, which clears state). If state somehow
      // survived — abandon it cleanly so no stray appends leak to worker.
      _finishStreamingSpeak(currentBubble, cleaned);
    }
  }
  currentBubble = null;
  textBuffer = '';
  isStreaming = false;
  _pendingMessageBreak = false;
  setInputDisabled(false);
  scrollToBottom();
  input.focus();
  // Sparkle hint — show after the user has sent a few messages (past initial setup)
  // This avoids overwhelming new users during their first interaction
  if (!hasShownSparkleHint) {
    _userMessageCount = (_userMessageCount || 0);
    if (_userMessageCount >= 3) {
      hasShownSparkleHint = true;
      setTimeout(() => {
        // Don't show tip while a response is streaming — it would corrupt currentBubble/isStreaming state
        if (isStreaming || currentBubble) return;
        const sparkle = document.getElementById('magic-btn');
        sparkle.classList.add('sparkle-hint');
        // Build tip bubble directly — do NOT use addClaudeBubble()/finalizeBubble()
        // which are stateful and would corrupt any concurrent streaming response
        const wrapper = document.createElement('div');
        wrapper.className = 'msg msg-claude';
        const avatar = document.createElement('div');
        avatar.className = 'msg-avatar';
        avatar.textContent = '✦';
        const bubble = document.createElement('div');
        bubble.className = 'msg-bubble';
        bubble.innerHTML = renderMarkdown('✦ **Tip:** Your connections, spells, and brand settings live behind the ✦ button up top.');
        wrapper.appendChild(avatar);
        wrapper.appendChild(bubble);
        messages.appendChild(wrapper);
        scrollToBottom();
        setTimeout(() => sparkle.classList.remove('sparkle-hint'), 8000);
      }, 1500);
    }
  }

  // Refresh connections if panel is open (picks up newly connected platforms)
  const panel = document.getElementById('magic-panel');
  if (panel && !panel.classList.contains('hidden')) {
    loadConnections();
  }
  // Update progress bar (may have changed after this turn)
  updateProgressBar();
  // If session is still active, show typing indicator after a pause
  // Long delay prevents flickering during rapid stream events
  scheduleTypingIndicator();
}

function scheduleTypingIndicator() {
  if (typingTimeout) clearTimeout(typingTimeout);
  typingTimeout = null;
  if (!sessionActive) return;
  // If status is already showing something, don't override it
  if (document.getElementById('chat-status').innerHTML) return;
  // Show feedback quickly (300ms) so the user never feels abandoned.
  // Previous 2000ms delay created a dead zone where nothing appeared to happen.
  typingTimeout = setTimeout(() => {
    if (sessionActive && !currentBubble && !isStreaming) {
      showTypingIndicator();
    }
  }, 300);
}

// Only auto-scroll if user is near the bottom (respects scroll-up intent)
let _userScrolledUp = false;
const scrollBtn = document.getElementById('scroll-bottom-btn');

// PERF: rAF-coalesce the scroll handler. Browsers fire `scroll` at input
// rate (60-120 Hz on smooth scroll, hundreds/sec on trackpad inertia).
// Reading scrollHeight/scrollTop/clientHeight forces layout on every tick;
// at 120 Hz that's ~8 ms of main-thread budget burned on a read-only check.
// One rAF-coalesced read per frame is sufficient for the scroll-bottom
// affordance — the user can't perceive a staler-by-one-frame answer, and
// we recover the full scroll budget for paint.
let _scrollRafPending = false;
chat.addEventListener('scroll', () => {
  if (_scrollRafPending) return;
  _scrollRafPending = true;
  requestAnimationFrame(() => {
    _scrollRafPending = false;
    const distFromBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight;
    _userScrolledUp = distFromBottom > 80;
    scrollBtn.classList.toggle('hidden', !_userScrolledUp);
  });
}, { passive: true });

scrollBtn.addEventListener('click', () => {
  // Explicit button click gets a SMOOTH scroll (the streaming auto-follow in
  // scrollToBottom stays instant; smooth there would fight every token tick).
  _userScrolledUp = false;
  const anchor = document.getElementById('scroll-anchor');
  if (anchor) anchor.scrollIntoView({ block: 'end', behavior: 'smooth' });
  else chat.scrollTo({ top: chat.scrollHeight, behavior: 'smooth' });
  scrollBtn.classList.add('hidden');
});

function scrollToBottom(force) {
  if (_userScrolledUp && !force) return;
  requestAnimationFrame(() => {
    const anchor = document.getElementById('scroll-anchor');
    if (anchor) {
      anchor.scrollIntoView({ block: 'end' });
    } else {
      chat.scrollTop = chat.scrollHeight;
    }
    _userScrolledUp = false;
  });
}

// ── Performance: limit DOM nodes for long conversations ─────
//
// REGRESSION GUARD (2026-04-23, §4.5):
// Cap dropped from 200 → 120 and the 30s setInterval scanner removed in
// favor of reactive eviction. The old scanner fired every 30 seconds
// regardless of whether new messages had actually arrived — a pure-idle
// tax that contributed to the "renderer warm but not doing anything"
// battery burn Cluster-K measured. New approach: every call to
// `addUserBubble` / `addClaudeBubble` / `renderBubbleFromLog` /
// paintBrandThread ends with `pruneOldMessages()`, so eviction happens
// at most once per new bubble and only when the cap is exceeded. 120 is
// chosen empirically — large enough that a two-hour coding session stays
// in-memory, small enough that a 1GB Electron renderer doesn't grind on
// low-end machines (re-layout cost scales quadratically above ~150 msg
// nodes due to marked.js output + per-image lazy-loading).
const MAX_VISIBLE_MESSAGES = 120;

function pruneOldMessages() {
  const allMsgs = messages.querySelectorAll('.msg, .turn-stats');
  if (allMsgs.length > MAX_VISIBLE_MESSAGES) {
    const toRemove = allMsgs.length - MAX_VISIBLE_MESSAGES;
    for (let i = 0; i < toRemove; i++) {
      allMsgs[i].remove();
    }
  }
}

// ── Markdown Renderer (marked.js) ────────────────────────────
// Configure marked with custom renderers for Merlin-specific features
const markedRenderer = new marked.Renderer();

// PERF: module-scope regex compilation. Previously inlined in renderMarkdown
// where every streaming token re-compiled these three patterns. On a
// 200-token response that's ~600 redundant regex compiles on the main thread.
// Hoisting is functionally identical — the `g` flag means each call still
// resets lastIndex via String.prototype.replace.
const BACKSLASH_PATH_RE = /([a-zA-Z0-9_\-\.]+)\\([a-zA-Z0-9_\-\.\\]+\.(?:jpg|jpeg|png|gif|webp|mp4|webm|mov))/gi;
const BARE_IMG_PATH_RE = /(?<!src="|href="|">)(?:\.\/)?([a-zA-Z0-9_\-\.\/]+\.(?:jpg|jpeg|png|gif|webp))(?![^<]*<\/(?:img|a|code))/gi;
const BARE_VIDEO_PATH_RE = /(?<!src="|href="|">)(?:\.\/)?([a-zA-Z0-9_\-\.\/]+\.(?:mp4|webm|mov))(?![^<]*<\/(?:video|a|code))/gi;
const HTML_ARTIFACT_FENCE_RE = /```html\n([\s\S]*?)```/g;

// Custom image renderer — local paths use merlin:// protocol
markedRenderer.image = function({ href, title, text }) {
  const alt = text || title || 'Image';
  if (href && href.includes('/') && !href.startsWith('http') && !href.startsWith('data:')) {
    return `<img src="merlin://${href}" alt="${alt}" loading="lazy">`;
  }
  return `<img src="${href}" alt="${alt}" loading="lazy">`;
};

// Custom link renderer — external links open in new tab, local file links use merlin://
markedRenderer.link = function({ href, title, tokens }) {
  const text = this.parser.parseInline(tokens);
  if (/^(https?:\/\/|mailto:)/i.test(href)) {
    return `<a href="${href}" target="_blank" rel="noopener noreferrer"${title ? ` title="${title}"` : ''}>${text}</a>`;
  }
  if (href && href.includes('/') && /\.(jpg|jpeg|png|gif|webp|pdf|mp4)$/i.test(href)) {
    return `<a href="merlin://${href}" target="_blank">${text}</a>`;
  }
  return `<a href="${href}"${title ? ` title="${title}"` : ''}>${text}</a>`;
};

// Custom code renderer — add copy button + language label for fenced blocks
markedRenderer.code = function({ text, lang }) {
  const langLabel = lang || 'text';
  const encoded = encodeURIComponent(text.replace(/\n$/, ''));
  return `<div class="code-block"><div class="code-block-header"><span>${langLabel}</span><button class="copy-btn" data-copy="${encoded}">Copy</button></div><pre><code class="lang-${langLabel}">${escapeHtml(text)}</code></pre></div>`;
};

// Custom inline code renderer — add copy button for long/actionable content
markedRenderer.codespan = function({ text }) {
  const decoded = text.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
  const isActionable = decoded.length > 20 || /^(https?:|\/|npm |curl |pip |brew |apt |git |cd |mkdir |xattr )/.test(decoded);
  if (isActionable) {
    return `<code>${text}</code><button class="copy-btn inline-copy" data-copy="${encodeURIComponent(decoded)}">⧉</button>`;
  }
  return `<code>${text}</code>`;
};

marked.setOptions({
  renderer: markedRenderer,
  breaks: true,
  gfm: true,
});

function renderMarkdown(text) {
  if (!text) return '';

  // Strip mascot prefix if Claude prepends it
  text = text.replace(/^\s*✦\s*/g, '');

  // Extract HTML artifacts (```html blocks → sandboxed iframes) before marked processes them
  const artifacts = [];
  text = text.replace(HTML_ARTIFACT_FENCE_RE, (_, code) => {
    artifacts.push(code);
    return `%%ARTIFACT_${artifacts.length - 1}%%`;
  });

  // Parse markdown with marked, then sanitize to prevent XSS.
  //
  // REGRESSION GUARD (2026-04-29, codex enterprise review fix #5):
  // FAIL CLOSED if DOMPurify is missing. The previous fallback was
  // `marked.parse(text)` raw, which renders attacker-supplied markdown
  // (model output, MCP tool output, file contents echoed back) as live
  // HTML — `<img onerror=...>`, `<a href="javascript:...">`, `<iframe>`,
  // etc. all execute in the renderer. DOMPurify is loaded via
  // <script src="purify.min.js"> in index.html and is part of the asar;
  // the only realistic way it goes missing is a packaging regression
  // (purify.min.js dropped from build.files) or a renderer-context bug
  // that fires this code before <script> tags resolve. Both are bugs to
  // surface loudly, never to render around. The fallback now escapes
  // every HTML special character so the user sees raw markdown text
  // instead of a working XSS surface.
  let html;
  if (typeof DOMPurify !== 'undefined') {
    html = DOMPurify.sanitize(marked.parse(text), { ADD_TAGS: ['video'], ADD_ATTR: ['data-path', 'data-file', 'loading', 'controls', 'playsinline', 'preload'], ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|merlin|data):)/i });
  } else {
    console.error('[renderer] DOMPurify is not loaded — falling back to escaped text. This is a packaging bug; check that purify.min.js is included in app/.');
    html = String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Normalize Windows backslash paths to forward slashes
  html = html.replace(BACKSLASH_PATH_RE, (m, a, b) => `${a}/${b.replace(/\\/g, '/')}`);

  // Bare image file paths (not already in <img> tags) → inline <img>
  html = html.replace(BARE_IMG_PATH_RE, (match, p1) => {
    if (p1.includes('/')) return `<img src="merlin://${p1}" alt="Image" loading="lazy">`;
    return match;
  });

  // Bare video file paths → inline <video>
  html = html.replace(BARE_VIDEO_PATH_RE, (match, p1) => {
    if (p1.includes('/')) return `<div class="video-wrap" data-file="${p1}"><video src="merlin://${p1}" controls playsinline preload="metadata" style="max-width:100%;border-radius:10px"></video></div>`;
    return match;
  });

  // Restore HTML artifacts as sandboxed iframes with restrictive CSP
  // No network access (connect-src/fetch/XHR blocked), no sub-frames, no form submission.
  // Scripts allowed for interactive demos but sandboxed — cannot reach parent or network.
  const artifactCSP = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; img-src data: blob:; font-src data:; connect-src \'none\'; frame-src \'none\'; object-src \'none\'; base-uri \'none\'; form-action \'none\';">';
  artifacts.forEach((code, i) => {
    const encoded = encodeURIComponent(code);
    const safeSrc = (artifactCSP + code).replace(/"/g, '&amp;quot;').replace(/'/g, '&#39;');
    html = html.replace(`%%ARTIFACT_${i}%%`,
      `<div class="artifact"><div class="code-block-header"><span>preview</span><button class="copy-btn" data-copy="${encoded}">Copy HTML</button></div><iframe sandbox="allow-scripts" srcdoc="${safeSrc}" style="width:100%;min-height:200px;border:1px solid var(--border);border-radius:0 0 8px 8px;background:#fff"></iframe></div>`
    );
  });

  return html;
}

// Delegated copy handler for all data-copy buttons (prevents XSS from inline
// onclick).
//
// REGRESSION GUARD (2026-05-13, copy-button-tooltip-fix): every code path in
// this handler MUST produce visible user feedback — either a "Copied!" toast
// on success or a "Copy failed" toast on failure. The pre-fix shape silently
// swallowed both the navigator.clipboard rejection AND made the success state
// indiscernible (a 1.5s "⧉" → "✓" glyph swap inside a 12px button — users
// reported clicking and seeing nothing happen). Two layers of robustness:
//
//   1. Tries navigator.clipboard.writeText first (works in 99% of contexts).
//   2. Falls back to merlin.copyText (Electron's native clipboard via IPC)
//      when the browser API rejects — this hits the path where the window
//      isn't focused, the origin policy is strict, or the user is on a
//      version of Electron where ClipboardPermissionPolicy bites. Without
//      the fallback, the click is a silent no-op.
//
// The button still flips its label briefly for visual continuity, but the
// authoritative feedback is the floating .copy-toast (showCopyToast).
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-copy]');
  if (!btn) return;
  let text;
  try {
    text = decodeURIComponent(btn.dataset.copy);
  } catch {
    // data-copy attribute got corrupted somewhere upstream. Don't crash; tell
    // the user it failed so they don't think Merlin silently copied nothing.
    showCopyToast('Copy failed');
    return;
  }

  const flashSuccess = () => {
    const orig = btn.textContent;
    btn.textContent = orig === '⧉' ? '✓' : 'Copied!';
    btn.classList.add('copied');
    setTimeout(() => { btn.textContent = orig; btn.classList.remove('copied'); }, 1500);
    showCopyToast('Copied!');
  };

  const tryElectronFallback = async () => {
    try {
      if (typeof merlin !== 'undefined' && typeof merlin.copyText === 'function') {
        const result = await merlin.copyText(text);
        if (result && result.success) { flashSuccess(); return; }
      }
    } catch { /* fall through to failure toast */ }
    showCopyToast('Copy failed');
  };

  const p = navigator.clipboard && navigator.clipboard.writeText
    ? navigator.clipboard.writeText(text)
    : Promise.reject(new Error('no clipboard API'));
  p.then(flashSuccess).catch(tryElectronFallback);
});

// ── Formatters (shared) ─────────────────────────────────────
// Single source of truth for money + relative-time rendering so every
// surface (revenue tracker, reports, archive cards, Truesight, perf bar,
// wisdom, spellbook) speaks one dialect. Consolidated during the microcopy
// unification pass — previously ~5 money formatters (lowercase "k", two-
// decimal small values, comma-grouped) and 4 time-ago copies drifted apart.
//
// formatMoney: abs < 1000 → comma-grouped whole dollars ("$1,234"); larger
// values collapse to an UPPERCASE compact suffix ("$1.2K" / "$3.4M" /
// "$5.6B"). Returns the em-dash empty glyph for null/NaN.
function formatMoney(n) {
  if (n == null || isNaN(n)) return '—';
  const num = Number(n);
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(1).replace(/\.0$/, '')}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
  return `${sign}$${Math.round(abs).toLocaleString()}`;
}

// timeAgo: accepts a Date, an epoch-ms number, or an ISO string (including
// the space-separated UTC form D1 returns, e.g. "2026-07-04 12:00:00", which
// is re-anchored to UTC before parsing). Floors each unit and special-cases
// "yesterday" — the richest behavior of the four call sites it replaces.
// Returns '' for unparseable input so callers can omit the suffix cleanly.
function timeAgo(date) {
  let ms;
  if (date instanceof Date) ms = date.getTime();
  else if (typeof date === 'number') ms = date;
  else if (typeof date === 'string') {
    ms = Date.parse(date);
    if (!Number.isFinite(ms)) ms = Date.parse(date.replace(' ', 'T') + 'Z');
  }
  if (!Number.isFinite(ms)) return '';
  const diff = Date.now() - ms;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return 'yesterday';
  return `${days}d ago`;
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// Build a safe merlin:// URL from a relative path. URL-encodes each path
// segment (so filenames with spaces, quotes, angle brackets, etc. are safely
// inert inside HTML attributes) while leaving '/' as the segment delimiter.
// Use this anywhere a filename derived from disk flows into `src=` or `href=`
// — the custom merlin:// protocol handler already handles decoding.
//
// Idempotent (mirrors artifact-parser.js:toMerlinUrl): an already-encoded
// segment like `foo%20bar.png` MUST NOT become `foo%2520bar.png` when
// re-piped through this helper. Decode first to collapse prior encoding,
// then re-encode canonically; on a stray literal `%` (decode throws) fall
// back to direct encode so filenames like `5%off.png` still produce a
// valid URL.
function merlinUrl(relPath) {
  if (relPath == null) return '';
  const raw = String(relPath);
  // Pass absolute remote URLs through unchanged — used for platform-hosted
  // thumbnails like Meta CDN creative images that ship into ads-live.json
  // as `creativeUrl`. Encoding them through merlin:// would corrupt the
  // scheme and break the <img src>.
  if (/^https?:\/\//i.test(raw)) return raw;
  const clean = raw.replace(/^merlin:\/\//, '');
  return 'merlin://' + clean.split('/').map((seg) => {
    try {
      return encodeURIComponent(decodeURIComponent(seg));
    } catch {
      return encodeURIComponent(seg);
    }
  }).join('/');
}

// REGRESSION GUARD (2026-07-02, archive-blank-thumbs incident): resolve a
// live ad's creative to a renderable src. The Go binary writes creativePath
// RELATIVE to the brand folder (".creative-cache/<adID>.jpg") and, on
// Windows, with BACKSLASHES. The merlin:// protocol handler resolves
// appRoot-relative against an assets/ results/ pwa/ allowlist, so the bare
// value resolved to appRoot/.creative-cache\… → 403 → every live-ad card
// painted a blank thumb even though all 149 images sat cached on disk
// (live incident). Normalize slashes and qualify with the brand
// assets prefix; every consumer of creativePath (card thumb, click preview,
// context-menu details) MUST route through this helper — piping the raw
// creativePath field straight into merlinUrl is the regression.
function liveAdCreativeSrc(ad) {
  if (!ad) return '';
  if (ad.creativePath) {
    let rel = String(ad.creativePath).replace(/\\/g, '/').replace(/^\.\//, '');
    // Brand-qualify ONLY brand-relative cache paths (".creative-cache/…").
    // Merlin-pushed ads store their source image path instead — already
    // appRoot-relative ("results/img_…/001.png") or absolute — and those
    // resolve as-is; prefixing them would break every Merlin-pushed card.
    const isAbsolute = /^([a-zA-Z]:\/|\/)/.test(rel);
    if (!isAbsolute && !/^(assets|results)\//.test(rel) && ad.brand) {
      rel = 'assets/brands/' + ad.brand + '/' + rel;
    }
    return merlinUrl(rel);
  }
  return ad.creativeUrl || '';
}

// REGRESSION GUARD (2026-04-23, §3.11+§3.12, Cluster-M error chip wiring):
// friendlyError() embeds action sentinels of the form [[chip:LABEL:ACTION]]
// so downstream rendering (renderErrorToBubble) can upgrade them into real
// clickable buttons rather than a bare "/update" slash-command string. The
// sentinel is a plain-text token — if a caller passes the output through
// textContent (non-error surfaces like voice status, scrape pill), the token
// is still human-readable as "Update" / "Reconnect" since the label comes
// first. Only textBuffer/SDK-error paths that explicitly call
// renderErrorToBubble get the upgraded chip UI.
//
// Dead-end codes (Meta 1885183, disabled ad account) route through
// friendlyErrorMeta() which emits `[[deadend:CODE]]` — renderErrorToBubble
// converts that into a banner + waitlist chip and dedupes per session so a
// user doesn't see the same dead-end banner on every retry in one session.
const _deadEndShownThisSession = new Set();
const DEAD_END_META_DEV_MODE = 'meta_dev_mode_1885183';

// Sanitize raw errors into user-friendly messages with actionable "Try:" guidance
function friendlyError(raw, platformName) {
  if (!raw) return `Could not connect to ${platformName || 'the platform'}.\nTry: Check your internet connection and try again.`;
  const s = String(raw);
  const sl = s.toLowerCase();

  // REGRESSION GUARD (2026-05-05, sdk-ede-diagnostic):
  //
  // The Claude Agent SDK emits an `error_during_execution` result subtype
  // when the conversation stream ends in an unexpected state — e.g. a
  // tool returned but the assistant didn't follow up with text, the
  // model exhausted retries on a stream-side hiccup, or an internal
  // abort fired between a tool_result and the next assistant turn.
  // The error string the SDK ships looks like:
  //
  //   [ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null
  //
  // (and similar variants — `result_type` may be `assistant` or
  // `undefined`, `last_content_type` may be `none`/`text`/`tool_use`,
  // `stop_reason` may be a real reason or `null`.) Source: SDK cli.js
  // `error_during_execution` branch — the diagnostic is constructed
  // from `findLast(assistant|user)`'s shape vs. the recorded
  // `stop_reason`. Live incident 2026-05-05: paying user kicked off a
  // 5-variant creative-engine run, the stream ended unexpectedly, and
  // the raw SDK diagnostic surfaced verbatim in chat with the generic
  // "Retrying in 2s... (attempt 1/3)" line below — three lines of
  // SDK internals leaking to a paying user. Hard-Won Security Rule 6:
  // every user-visible error MUST pass through friendlyError.
  //
  // The retry path handles this correctly (transient stream-end is
  // exactly what restart-the-session fixes), so we keep the retry
  // loop running and only swap the user-visible copy. Match BEFORE
  // the generic JSON / 5xx branches below — otherwise the "ede" /
  // "n/a" tokens never make it to a sympathetic message.
  if (sl.includes('[ede_diagnostic]') || sl.includes('ede_diagnostic') || sl.includes('error_during_execution')) {
    return 'Merlin had a hiccup mid-thought.\nTry: Merlin is automatically restarting your session — your last message will replay in a moment.';
  }

  // REGRESSION GUARD (2026-05-14, meta-connect-parse-fix):
  // The OAuth fast-open path's extractJsonBlock heuristic occasionally
  // matched too much (concatenated two JSON blocks the binary printed
  // back-to-back) and JSON.parse failed with "Unexpected non-whitespace
  // character after JSON at position N (line M column K)". The raw
  // parse error surfaced verbatim in the Connection Failed modal —
  // exactly the Rule 6 "raw error visible to user" pattern. We've also
  // hardened extractJsonBlock with a balanced-brace fallback, but this
  // branch catches any future variant where the binary's output shape
  // shifts unexpectedly. Match BEFORE the generic JSON / 5xx branches
  // below so the parse-specific copy wins. The Reconnect chip uses the
  // platformName the caller supplied — we can't infer the platform from
  // the parse error text itself, so this only emits a chip when we know.
  if (sl.includes('failed to parse exchange result') ||
      (sl.includes('unexpected non-whitespace character after json') && sl.includes('position'))) {
    const plat = (platformName || '').trim();
    const platLower = plat.toLowerCase();
    if (plat && platLower !== 'the platform') {
      return `${plat} connected but Merlin had trouble reading the result.\nTry: [[chip:Reconnect ${plat}:reconnect:${platLower}]] — if it keeps failing, restart Merlin and try again.`;
    }
    return 'Almost there — Merlin had trouble finishing the connection.\nTry: Click Connect again. If it keeps failing, restart Merlin.';
  }

  // SDK terminal-state error subtypes — surfaced when the conversation
  // hit a hard ceiling instead of finishing cleanly. Each gets its own
  // friendly translation so the user knows whether to wait, simplify
  // their request, or upgrade their plan.
  if (sl.includes('error_max_turns') || sl.includes('reached maximum number of turns')) {
    return 'That request needed more steps than Merlin could fit in one go.\nTry: Break it into smaller asks (e.g. "make 5 ads" → "make 1 hero ad first").';
  }
  if (sl.includes('error_max_budget_usd') || sl.includes('reached maximum budget')) {
    return 'That request hit Merlin\'s spend ceiling for one turn.\nTry: Break it into smaller asks (e.g. "make 5 ads" → "make 1 first").';
  }
  if (sl.includes('error_max_structured_output_retries') || sl.includes('valid structured output after')) {
    return 'Merlin had trouble producing a clean structured answer.\nTry: Rephrase the request more directly, or [[chip:Update Merlin:update]] to pick up the latest fixes.';
  }

  // REGRESSION GUARD (2026-05-01, ga-scope-reauth):
  // The Go binary's analytics.go returns errAnalyticsScopeMissing with the
  // exact prefix `mcp__merlin__google_analytics: scope_missing:` when a 403
  // arrives from GA4 with a body that DEFINITIVELY cites missing OAuth
  // scope (see autocmo-core/analytics.go for the detector + sentinel).
  // Match here so users with a pre-v1.21.0 Google connection (which lacks
  // the Analytics scope entirely) see a Reconnect-Google chip instead of
  // the raw HTTP error. Match BEFORE the generic "token expired" branch —
  // the word "scope" is in our sentinel and could otherwise route to a
  // less-actionable bucket. Match BEFORE the generic 403/forbidden bucket.
  // The chip target is `reconnect:google` — same as the Google Ads chip,
  // because Merlin uses one Google OAuth tile for all four scopes
  // (adwords + webmasters.readonly + content + analytics.readonly; see
  // Hard-Won Security Rule 18 and the ga-scope-readonly-downgrade
  // REGRESSION GUARD in autocmo-core/oauth.go for why we run on
  // .readonly rather than .edit). Reconnecting from this chip presents
  // all four scopes on one consent screen.
  if (s.startsWith('mcp__merlin__google_analytics: scope_missing:')) {
    return 'Your Google connection is missing the Analytics permission. Reconnecting will add it.\nTry: [[chip:Reconnect Google:reconnect:google]]';
  }

  // ── Platform-specific token expiration ──
  //
  // REGRESSION GUARD (2026-05-09, friendly-error-platform-priority):
  // Routing MUST prioritize the explicit `platformName` arg over substring-
  // matching the error string. Pre-fix this branch matched purely on
  // `sl.includes('google')` etc., which silently misrouted any Meta error
  // whose body happened to mention "google" (Google's auth servers, library
  // traces, redirect-URL fragments containing google domains, etc.) to the
  // Google Ads "Reconnect Google Ads" chip. Live anchor: 2026-05-09 — user
  // clicked Connect Meta and got "Your Google Ads token has expired.
  // Reconnect Google Ads" in the modal because the underlying Meta error
  // string contained "google" somewhere and the substring match won over
  // the platformName signal that the call site KNEW.
  //
  // platformName is the AUTHORITATIVE routing signal — it's set by the
  // caller (main.js's runFastOpenOAuth or the modal showModal call) at the
  // call site that KNOWS which platform the user clicked. The error string
  // is hostile input — it's an opaque server response that may contain
  // ANY substring including names of unrelated platforms.
  //
  // Order:
  //   1. If platformName is set, route by it (canonical, 1:1 mapping).
  //   2. If platformName is empty, fall back to substring matching for
  //      legacy callers without platform context.
  //   3. Generic ${platformName || 'platform'} fallback if neither hits.
  if (sl.includes('token') && (sl.includes('expir') || sl.includes('invalid'))) {
    const pn = (platformName || '').toLowerCase().trim();
    // Priority 1: explicit platformName routing (authoritative).
    if (pn) {
      if (pn === 'meta' || pn === 'facebook' || pn.includes('meta') || pn.includes('facebook')) return 'Your Meta access token has expired (they last ~60 days).\nTry: [[chip:Reconnect Meta:reconnect:meta]]';
      if (pn.includes('tiktok')) return 'Your TikTok access token has expired.\nTry: [[chip:Reconnect TikTok:reconnect:tiktok]]';
      if (pn === 'google' || pn === 'google ads' || pn.startsWith('google')) return 'Your Google Ads token has expired.\nTry: [[chip:Reconnect Google Ads:reconnect:google]]';
      if (pn.includes('shopify')) return 'Your Shopify connection has expired.\nTry: [[chip:Reconnect Shopify:reconnect:shopify]]';
      if (pn.includes('etsy')) return 'Your Etsy access token has expired.\nTry: [[chip:Reconnect Etsy:reconnect:etsy]]';
      if (pn.includes('amazon')) return 'Your Amazon access token has expired.\nTry: [[chip:Reconnect Amazon:reconnect:amazon]]';
      if (pn.includes('reddit')) return 'Your Reddit access token has expired.\nTry: [[chip:Reconnect Reddit:reconnect:reddit]]';
      if (pn.includes('linkedin')) return 'Your LinkedIn access token has expired.\nTry: [[chip:Reconnect LinkedIn:reconnect:linkedin]]';
      if (pn.includes('stripe')) return 'Your Stripe connection has expired.\nTry: [[chip:Reconnect Stripe:reconnect:stripe]]';
      if (pn.includes('slack')) return 'Your Slack connection has expired.\nTry: [[chip:Reconnect Slack:reconnect:slack]]';
    }
    // Priority 2: substring fallback for legacy callers without platformName.
    // Order matters — meta/facebook FIRST so a generic stack trace mentioning
    // multiple platforms still routes correctly.
    if (sl.includes('meta') || sl.includes('facebook')) return 'Your Meta access token has expired (they last ~60 days).\nTry: [[chip:Reconnect Meta:reconnect:meta]]';
    if (sl.includes('tiktok')) return 'Your TikTok access token has expired.\nTry: [[chip:Reconnect TikTok:reconnect:tiktok]]';
    if (sl.includes('google')) return 'Your Google Ads token has expired.\nTry: [[chip:Reconnect Google Ads:reconnect:google]]';
    if (sl.includes('shopify')) return 'Your Shopify connection has expired.\nTry: [[chip:Reconnect Shopify:reconnect:shopify]]';
    if (sl.includes('etsy')) return 'Your Etsy access token has expired.\nTry: [[chip:Reconnect Etsy:reconnect:etsy]]';
    return `Your ${platformName || 'platform'} token has expired.\nTry: [[chip:Reconnect:reconnect:${(platformName || '').toLowerCase()}]]`;
  }

  // ── Meta-specific errors ──
  //
  // REGRESSION GUARD (2026-04-23, §3.12, dead-end 1885183):
  // Meta error subcode 1885183 = app in Development Mode. The /update slash
  // command in the old copy was wrong advice (updating won't fix a platform-
  // side app-review gate), and "Contact support" has no actionable path in
  // the UI. Emit the deadend sentinel so renderErrorToBubble surfaces a
  // banner + waitlist chip. The waitlist chip opens merlingotme.com/waitlist
  // (handled in main.js via openExternal — Cluster-L delivery).
  if (sl.includes('1885183') || sl.includes('development mode')) return `Meta app is in Development Mode — ad creatives are blocked by Meta's platform policy.\nThis requires Meta App Review approval from Meta, not something Merlin can unlock from your side.\n[[deadend:${DEAD_END_META_DEV_MODE}]]`;
  // REGRESSION GUARD (2026-05-06, meta-app-review-error live incident):
  // Meta surfaces THREE distinct "your app needs more approval" errors,
  // each with different root causes — and each requires a different
  // remediation action by Merlin's operator (Ryan), not by the user.
  // Pre-fix only 1885183 was caught; users hitting the other two saw
  // either the raw Meta error JSON or fell through to the generic
  // "Authorization failed" line. Live incident: paying users tried to
  // OAuth Meta and got "the app is still in review" from Meta's auth
  // dialog. The Merlin Meta app (823058806852722) IS Live, but our
  // OAuth URL passes config_id=1258603313068894 which is a Facebook
  // Login for Business "Login Configuration" — a SEPARATE approval
  // surface in Meta Business Manager. The config can be in Pending /
  // Development state independent of the parent app. So a Live app
  // PLUS a not-yet-approved login-config = users see "in review."
  //
  // Other variants in the wild:
  //   - "advanced access required for <permission>" — scope-level
  //     gating; the app is Live but a specific permission is still on
  //     Standard Access (only app team members can use it).
  //   - "this app is pending review" / "pending approval" — same
  //     login-configuration approval gate phrased differently.
  //
  // All three route to the same dead-end banner because none of them
  // are user-fixable; they're Meta-dashboard actions for the operator
  // (Merlin's own team).
  if (
    /still in review|pending review|pending approval|under review|app is in review/.test(sl) ||
    /advanced access (required|needed)/.test(sl) ||
    /not yet (approved|granted)/.test(sl)
  ) {
    return `Meta says this app is still pending approval for one or more permissions — ad creation is gated by Meta's platform policy.\nThis is a Meta Business Manager state and Merlin can't unlock it from your side. We've flagged it for resolution; meanwhile your existing ads continue to run.\n[[deadend:${DEAD_END_META_DEV_MODE}]]`;
  }
  if (sl.includes('ad account') && sl.includes('disabled')) return 'Your Meta ad account has been disabled by Facebook.\nTry: [[chip:Open Meta Business:open-url:https://business.facebook.com]]';

  // ── Balance / billing errors ──
  // Audit Wave D+E — E10: Sim 10 (grandma persona) flagged that
  // surfacing the literal vendor name "fal.ai" / "ElevenLabs" / "HeyGen"
  // to a user who never directly relates to those vendors looks like
  // phishing. Map the vendor to a user-meaningful capability label
  // ("image generation", "voice generation", "video generation") and
  // route the user to Settings rather than a third-party URL she's
  // never seen before. Power users can still find the underlying
  // vendor via the Connections panel; the chat surface stays clean.
  if (sl.includes('exhausted balance') || sl.includes('top up') || sl.includes('insufficient') || sl.includes('billing')) {
    let capability = 'a connected service';
    if (sl.includes('fal.ai') || sl.includes('fal_')) capability = 'image generation';
    else if (sl.includes('elevenlabs')) capability = 'voice generation';
    else if (sl.includes('heygen')) capability = 'video generation';
    else if (platformName) capability = platformName.toLowerCase();
    return `${capability.charAt(0).toUpperCase()}${capability.slice(1)} credits ran out.\nTry: Open the ✦ Magic panel to add more credits.`;
  }
  // Safe mode is NOT a wait-30-seconds situation: the binary paused the
  // platform for up to 24h after detecting tampering or repeated limit hits,
  // and it resumes on its own. Telling the user to retry in 30 seconds is a
  // lie that trains them to hammer a locked door. Must run BEFORE the generic
  // rate-limit branch below (safe-mode strings usually mention rate limits).
  if (sl.includes('safe mode') || sl.includes('safe-mode') || sl.includes('safemode')) {
    return `${platformName || 'This platform'} is paused for safety after too many requests.\nTry: Nothing needed. Merlin resumes it automatically.`;
  }
  if (sl.includes('rate limit') || sl.includes('too many requests') || sl.includes('429')) return 'Too many requests — Merlin is protecting your account.\nTry: Wait 30 seconds and try again. This is normal.';
  // When we don't know which platform hit the quota, say it in plain
  // English. "API quota exceeded" means nothing to a non-technical user.
  if (sl.includes('quota') || sl.includes('exceeded')) {
    return platformName
      ? `${platformName} quota exceeded.\nTry: Check your plan limits or upgrade your ${platformName} account.`
      : 'Daily usage limit reached. Try again tomorrow or upgrade your plan.';
  }

  // ── Shopify scope-gap (stored token predates a newly-requested scope) ──
  // Sentinel `scope_gap` is emitted by shopifyRequestWithStatus / shopifyGraphQL
  // in autocmo-core when Shopify returns 403 "merchant approval for <scope>".
  // Must come BEFORE the generic 401/403 branches below — re-auth fixes this,
  // the generic "check permissions" message does not.
  if (sl.includes('scope_gap') || (sl.includes('shopify') && sl.includes('merchant approval'))) {
    return 'Your Shopify connection needs to be refreshed to unlock new features.\nTry: Open the ✦ Magic panel and reconnect your Shopify store — it takes 10 seconds.';
  }

  // ── OAuth sign-in flow errors (oauth-fast-open.js) ──
  // These fire on the connection tiles and must run BEFORE the generic
  // auth / network branches below, whose copy misdiagnoses them: the
  // sign-in timeout is not an internet problem, a state mismatch is not
  // a permissions problem, and a user-declined consent is not an error
  // at all.
  if (sl.includes('timed out waiting for authorization')) {
    return 'The sign-in window timed out.\nTry: Click the tile to try again.';
  }
  if (sl.includes('state mismatch')) {
    return 'That sign-in window was stale.\nTry: Click the tile to try again.';
  }
  if (sl.includes('access_denied') || sl.includes('user_denied') || sl.includes('user denied') || sl.includes('user cancelled') || sl.includes('user canceled')) {
    return "You declined the connection.\nTry: Click the tile whenever you're ready.";
  }
  if (sl.includes('oauth_canceled_by_user')) {
    return "Sign-in canceled.\nTry: Click the tile whenever you're ready.";
  }

  // ── Auth errors ──
  if (sl.includes('401') || sl.includes('unauthorized') || sl.includes('invalid.*key') || sl.includes('invalid.*token')) return `Authorization failed for ${platformName || 'the platform'}.\nTry: Open the ✦ Magic panel and reconnect your account.`;
  if (sl.includes('403') || sl.includes('forbidden') || sl.includes('locked')) return `Access denied on ${platformName || 'the platform'}.\nTry: Check that your account is active and has the right permissions.`;

  // ── Shopify-specific ──
  if (sl.includes('shopify') && (sl.includes('404') || sl.includes('not found'))) return 'Shopify resource not found.\nTry: Check that the product/order still exists in your Shopify admin.';
  if (sl.includes('shopify') && sl.includes('throttl')) return 'Shopify is rate-limiting requests.\nTry: Wait a moment — Merlin will auto-retry.';

  // ── Network errors ──
  if (sl.includes('enoent') || (sl.includes('not found') && sl.includes('spawn'))) return "Merlin isn't ready yet. Restart Merlin to finish setup.\nTry: [[chip:Update Merlin:update]] or restart the app.";
  if (sl.includes('etimedout') || sl.includes('timeout')) return 'Connection timed out.\nTry: Check your internet connection and try again.';
  if (sl.includes('econnrefused')) return `${platformName || 'Platform'} refused the connection.\nTry: The service may be down — wait a few minutes and retry.`;
  if (sl.includes('enotfound') || sl.includes('dns')) return `Can't reach ${platformName || 'the service'}.\nTry: Check your Wi-Fi or internet connection.`;
  if (sl.includes('econnreset') || sl.includes('socket hang up')) return `Connection was interrupted.\nTry: Check your internet connection and try again.`;

  // ── Command/binary errors — never show raw paths ──
  if (s.includes('Command failed') || s.includes('.exe') || s.includes('--cmd') || s.includes('--config')) {
    return `Something went wrong running that action.\nTry: [[chip:Update Merlin:update]] to make sure you have the latest version, then try again.`;
  }

  // ── JSON / technical errors — strip and simplify ──
  if (s.includes('{"') || s.includes('[ERROR]') || s.includes('HTTP 4') || s.includes('HTTP 5')) {
    if (sl.includes('500') || sl.includes('internal server')) return `${platformName || 'Service'} is having issues.\nTry: Wait a few minutes and try again — this is on their end.`;
    if (sl.includes('404')) return `${platformName || 'Resource'} not found.\nTry: It may have been moved or deleted. Check your ${platformName || 'platform'} dashboard.`;
    if (sl.includes('400') || sl.includes('bad request')) return `${platformName || 'Platform'} didn't accept that request.\nTry: Check that all required fields are filled in and try again.`;
    return `Something went wrong with ${platformName || 'the service'}.\nTry: Wait a moment and try again.`;
  }

  // ── Final safe fallback ──
  // REGRESSION GUARD (2026-04-26):
  // Previously this returned `s.slice(0, 140) + '…'` for any unmatched raw
  // error — a UX cliff-edge that surfaced cryptic strings (Go panic stack
  // fragments, JSON-encoded internal structs, npm-style "ETIMEDOUT { … }")
  // directly to the user. The 5th-grader bar requires that every exit from
  // friendlyError() reads as a complete sentence written for a human, with
  // an actionable next step. Truncating a 500-char stack trace to 140 chars
  // produces unreadable garbage and helps no one.
  //
  // For ≤150-char errors we still pass the original through — short
  // messages are usually a hand-written hint emitted by the Go binary
  // (e.g. "amazonAccessToken required — run amazon-login first") and
  // those ARE useful verbatim. Anything longer is treated as a stack
  // trace / JSON dump / runaway exception chain and replaced with a
  // generic recovery message that includes the [[chip:Update Merlin]]
  // sentinel so the user has a one-click next step.
  if (s.length > 150) {
    return `Something went wrong with ${platformName || 'that'}.\nTry: Wait a moment and try again. If it keeps failing, [[chip:Update Merlin:update]] to make sure you have the latest version.`;
  }
  return s;
}

// friendlyErrorPlain is the compact, plain-text variant for status pills and
// textContent surfaces that do NOT run renderErrorToBubble's chip upgrade
// (the perf bar, the sign-in bubble). It reduces [[chip:LABEL:ACTION]] → LABEL
// and drops [[deadend:CODE]] tokens, then collapses the "Try:" continuation to
// a single line — so a surface that can't render real chips still shows clean
// human copy instead of literal sentinel markup. Rule 6 still holds: the raw
// error never reaches the user, friendlyError humanizes it first.
function friendlyErrorPlain(raw, platformName) {
  return friendlyError(raw, platformName)
    .replace(/\[\[chip:([^:\]]+):[^\]]*\]\]/g, '$1')
    .replace(/\[\[deadend:[^\]]*\]\]/g, '')
    .replace(/\s*\n+\s*/g, ' ')
    .trim();
}

// REGRESSION GUARD (2026-04-23, §3.11+§3.12):
// Error rendering now goes through this helper so sentinel tokens emitted by
// friendlyError ([[chip:...]], [[deadend:...]]) become real clickable chips
// and dead-end banners. Never skip this helper — piping the raw sentinel
// string into textContent surfaces `[[chip:...]]` to the user (test:
// "renders chip sentinel as button, never as literal text").
//
// Actions dispatch:
//  - `update`          → start the update flow via merlin.checkForUpdates()
//  - `reconnect:X`     → open Magic panel + platform connect for X
//  - `open-url:URL`    → merlin.openExternal(URL)
//  - `waitlist:CODE`   → merlin.openExternal('https://merlingotme.com/waitlist?code=CODE')
//
// The banner for deadend codes is dedupe'd via _deadEndShownThisSession so a
// user caught in a retry loop (or a dashboard that refreshes every 30s)
// doesn't see the same "Meta App Review" banner repeatedly. One banner per
// session per code is the UX target — further failures still show the text
// error, just no repeated banner.
function renderErrorToBubble(bubble, rawError, platformName) {
  if (!bubble) return;
  const msg = friendlyError(rawError, platformName || '') || 'Something went wrong.';
  // Extract deadend token first — it influences top-of-bubble banner.
  const deadEndMatch = msg.match(/\[\[deadend:([a-z0-9_]+)\]\]/i);
  let remaining = msg.replace(/\[\[deadend:[a-z0-9_]+\]\]/gi, '').trim();
  if (deadEndMatch) {
    const code = deadEndMatch[1].toLowerCase();
    if (!_deadEndShownThisSession.has(code)) {
      _deadEndShownThisSession.add(code);
      const banner = document.createElement('div');
      banner.className = 'dead-end-banner';
      banner.style.cssText = 'margin:8px 0 12px 0;padding:12px 14px;background:rgba(251,191,36,0.08);border:1px solid rgba(251,191,36,0.35);border-radius:10px;color:#fbbf24;font-size:12px;line-height:1.45;display:flex;flex-direction:column;gap:10px';
      if (code === DEAD_END_META_DEV_MODE) {
        banner.innerHTML = `
          <div style="font-weight:600">✦ Heads up — this needs Meta's approval, not yours</div>
          <div style="color:rgba(251,191,36,0.85)">Meta locks ad creatives behind their App Review process while your app is in Development Mode. Merlin can't skip this — only Meta can. Join the waitlist and we'll notify you when our App Review lane clears for your account.</div>
        `;
      } else {
        banner.innerHTML = `
          <div style="font-weight:600">✦ This one needs outside help</div>
          <div style="color:rgba(251,191,36,0.85)">Something's gated by the platform and Merlin can't unlock it from here. Join the waitlist and we'll loop back when it's cleared.</div>
        `;
      }
      const chipRow = document.createElement('div');
      chipRow.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap';
      const waitlistBtn = document.createElement('button');
      waitlistBtn.textContent = 'Join waitlist';
      waitlistBtn.className = 'btn-chip btn-chip-primary';
      waitlistBtn.dataset.chipAction = `waitlist:${code}`;
      waitlistBtn.style.cssText = 'padding:6px 14px;background:rgba(251,191,36,0.18);border:1px solid rgba(251,191,36,0.5);border-radius:999px;color:#fbbf24;font-size:12px;font-weight:500;cursor:pointer;transition:all .15s ease';
      const dismissBtn = document.createElement('button');
      dismissBtn.textContent = 'Dismiss';
      dismissBtn.className = 'btn-chip';
      dismissBtn.dataset.chipAction = 'dismiss';
      dismissBtn.style.cssText = 'padding:6px 14px;background:transparent;border:1px solid rgba(251,191,36,0.3);border-radius:999px;color:rgba(251,191,36,0.75);font-size:12px;font-weight:500;cursor:pointer;transition:all .15s ease';
      chipRow.appendChild(waitlistBtn);
      chipRow.appendChild(dismissBtn);
      banner.appendChild(chipRow);
      bubble.appendChild(banner);
      // Wire the handlers
      waitlistBtn.addEventListener('click', () => {
        _dispatchErrorChipAction(`waitlist:${code}`);
      });
      dismissBtn.addEventListener('click', () => {
        banner.style.transition = 'opacity .2s ease';
        banner.style.opacity = '0';
        setTimeout(() => { if (banner.parentNode) banner.parentNode.removeChild(banner); }, 220);
      });
    } else {
      // Banner already shown this session — leave the text error in place,
      // skip the banner. User has still been told once.
    }
  }
  // Now split remaining text on chip sentinels and build DOM.
  bubble.appendChild(buildErrorChipDom(remaining));
}

// REGRESSION GUARD (2026-05-09, modal-chip-render-fix):
// buildErrorChipDom — single source of truth for converting friendly-error
// chip sentinels (e.g. [[chip:Reconnect Google:reconnect:google]]) into a
// DOM subtree with clickable buttons interleaved with plain text. Used by
// both renderErrorToBubble (chat surface) AND showModal (alert/dialog
// surface). Pre-fix the modal path's bodyEl.textContent rendered the
// sentinels verbatim — users saw raw "[[chip:Update Merlin:update]]" text
// on every platform's Connection Failed dialog. Live anchor: 2026-05-09
// Discord OAuth failure on Mac surfaced the bug.
//
// Contract: returns a single DOM Node (a div). Caller handles insertion
// (appendChild / replaceChildren). Pure: no side effects beyond DOM
// construction; click handlers wired via addEventListener.
//
// If the input contains no chip sentinels, returns a div with textContent
// set to the input — same shape as the chip case so callers can treat the
// return uniformly.
function buildErrorChipDom(text) {
  const container = document.createElement('div');
  container.className = 'error-chip-host';
  container.style.cssText = 'white-space:pre-wrap;word-wrap:break-word';
  const safeText = typeof text === 'string' ? text : '';
  if (!/\[\[chip:/.test(safeText)) {
    container.textContent = safeText;
    return container;
  }
  const chipRe = /\[\[chip:([^:\]]+):([^\]]+)\]\]/g;
  let lastIdx = 0;
  let match;
  while ((match = chipRe.exec(safeText)) !== null) {
    if (match.index > lastIdx) {
      container.appendChild(document.createTextNode(safeText.slice(lastIdx, match.index)));
    }
    const label = match[1].trim();
    const action = match[2].trim();
    const btn = document.createElement('button');
    btn.textContent = label;
    btn.className = 'btn-chip btn-chip-inline';
    btn.dataset.chipAction = action;
    btn.style.cssText = 'display:inline-block;margin:2px 4px 2px 0;padding:4px 12px;background:rgba(168,85,247,0.15);border:1px solid rgba(168,85,247,0.45);border-radius:999px;color:#c4b5fd;font-size:12px;font-weight:500;cursor:pointer;transition:all .15s ease;vertical-align:baseline';
    btn.addEventListener('click', () => _dispatchErrorChipAction(action));
    container.appendChild(btn);
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < safeText.length) {
    container.appendChild(document.createTextNode(safeText.slice(lastIdx)));
  }
  return container;
}

function _dispatchErrorChipAction(action) {
  if (!action || typeof action !== 'string') return;
  try {
    if (action === 'update') {
      if (typeof merlin.checkForUpdates === 'function') {
        merlin.checkForUpdates();
      } else if (typeof sendMessage === 'function') {
        // Fallback: route through chat if the direct bridge is missing.
        sendMessage('Check for updates');
      }
      return;
    }
    if (action.startsWith('reconnect:')) {
      const platform = action.slice('reconnect:'.length).trim().toLowerCase();
      const panel = document.getElementById('magic-panel');
      if (panel && panel.classList.contains('hidden')) openMagicSlide(panel);
      if (platform && typeof merlin.connectPlatform === 'function') {
        merlin.connectPlatform(platform).catch(() => {});
      }
      return;
    }
    if (action.startsWith('open-url:')) {
      const url = action.slice('open-url:'.length).trim();
      if (url && typeof merlin.openExternal === 'function') merlin.openExternal(url);
      return;
    }
    if (action.startsWith('waitlist:')) {
      const code = action.slice('waitlist:'.length).trim();
      const url = `https://merlingotme.com/waitlist?code=${encodeURIComponent(code)}`;
      if (typeof merlin.openExternal === 'function') merlin.openExternal(url);
      return;
    }
    if (action === 'dismiss') return;
  } catch {}
}

// REGRESSION GUARD (2026-04-14, adversarial review #6 fix):
// humanizeUpdateError sanitizes install/update errors before they hit the UI.
// Do NOT let raw EPERM/EBUSY/ENOSPC/ENOTFOUND strings leak into the toast.
function humanizeUpdateError(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'Update couldn\'t install. Try again in a moment.';
  // The hidden Windows update runner (app/update-runner.js) reported that the
  // installer failed, or it never started. The old version is still installed
  // and working; point the user at the manual installer rather than a retry
  // that would fail the same way.
  if (/^update-install-failed\b/.test(s)) {
    return 'Merlin couldn\'t finish installing the update, so you\'re still on your current version and everything works as before. To update, download the latest installer from merlingotme.com/download.';
  }
  if (/update-runner-not-started/.test(s)) {
    return 'Merlin couldn\'t start the updater on this computer. Nothing was changed. Try again, or download the latest installer from merlingotme.com/download.';
  }
  if (/EPERM|EBUSY|EACCES/i.test(s)) return 'Merlin needs to close before updating. Save your work and try again.';
  if (/ENOSPC/i.test(s)) return 'Not enough disk space for the update. Free up some space and try again.';
  // REGRESSION GUARD (2026-05-01, silent-update-drift fix companion):
  // Phase 1 now hard-fails on any file fetch failure — surface the count
  // and reassure the install is unchanged so the user knows it's safe to
  // retry. Strip file paths from the raw error to avoid leaking install
  // layout into the toast. Match this branch BEFORE the generic /network/
  // branch since "failed to download" can otherwise route there and lose
  // the count.
  if (/Update aborted|files failed to download/i.test(s)) {
    const m = s.match(/(\d+) of (\d+) files failed/);
    const detail = m ? `${m[1]} of ${m[2]} files` : 'some files';
    return `Update couldn\'t finish — ${detail} failed to download. Your install is unchanged. Run /update again when your network and antivirus are clear.`;
  }
  if (/ENOTFOUND|ETIMEDOUT|ECONNREFUSED|ENETUNREACH|network/i.test(s)) return 'Can\'t reach the update server. Check your internet and try again.';
  if (/checksum|hash|integrity/i.test(s)) return 'The update file looks corrupted. Try again in a moment — we\'ll re-download it.';
  if (/signature|signed/i.test(s)) return 'The update couldn\'t be verified. Try again, and if it keeps failing, reinstall from merlingotme.com.';
  return 'Update couldn\'t install. Try again in a moment.';
}

// REGRESSION GUARD (2026-04-19, Transcription-failed-modal incident):
// transcription errors come back from main.js as classified codes
// (transcribe:empty / :corrupt / :ffmpeg / :whisper / :missing-tools /
// :too-large). The previous path piped raw ffmpeg stderr — including hex
// addresses and a cryptic exit code like 3199971767 — straight into a
// modal, violating the "every user-visible error passes through
// friendlyError()" rule. This helper is the single user-facing mapping;
// if you add a new error code in main.js, add a matching branch here.
// Keep copy short, actionable, and free of technical jargon — it lands
// in a modal right after the user tried to speak.
function humanizeTranscriptionError(code, detail) {
  const c = typeof code === 'string' ? code : '';
  // Copy matches Merlin's actual UX: tap the mic once to start, VAD auto-stops
  // on silence (or user taps again). There is NO hold-to-talk mode, so the
  // previous "hold the mic" language was actively misleading — users who
  // followed the instruction by holding the button had no effect. Keep the
  // guidance focused on "try speaking again" + the auto-stop behavior.
  if (c === 'transcribe:empty') return 'I didn\'t catch any audio. Tap the mic and try again — speak a full sentence, Merlin auto-stops when you pause.';
  if (c === 'transcribe:corrupt') return 'That recording didn\'t process cleanly. Tap the mic and try again — Merlin auto-stops when you pause.';
  if (c === 'transcribe:too-large') return 'That recording is too long. Try a shorter clip.';
  if (c === 'transcribe:missing-tools') return detail || 'Voice input isn\'t installed. Reinstall Merlin to restore it.';
  if (c === 'transcribe:ffmpeg' || c === 'transcribe:whisper') return 'Something went wrong transcribing that. Try again — if it keeps failing, restart Merlin.';
  // Legacy / unclassified — strings from older main.js builds still land here.
  const s = String(detail || code || '').trim();
  if (!s) return 'Transcription failed. Try again.';
  if (/ebml|invalid data|header parsing/i.test(s)) return 'That recording didn\'t process cleanly. Tap the mic and try again — Merlin auto-stops when you pause.';
  if (/ffmpeg exit|whisper exit/i.test(s)) return 'Something went wrong transcribing that. Try again — if it keeps failing, restart Merlin.';
  return 'Transcription failed. Try again.';
}

// ── SDK Message Handling ────────────────────────────────────
let firstMessage = true;
let hasShownSparkleHint = false;
let _userMessageCount = 0;

// Pure helpers live in chat-artifacts.js (dual-module: window global + CJS
// module) so Node tests can cover them without JSDOM. This thin wrapper
// binds the DOM-dependent append step; everything path-shaped defers to
// the shared module.
const _chatArtifacts = (typeof window !== 'undefined' && window.MerlinChatArtifacts) || null;

// After a turn ends, append any image artifacts the model produced but did
// NOT reference in its final text. Renders one inline `<img>` per artifact
// so the user sees the chart even when the model forgot to embed it.
function appendUnreferencedImageArtifacts(bubble) {
  if (!bubble || !_turnImageArtifacts.length || !_chatArtifacts) return;
  const existing = bubble.innerHTML || '';
  const unique = _chatArtifacts.uniqueByBasename(_turnImageArtifacts.toArray());
  for (const p of unique) {
    const base = p.split(/[\\\/]/).pop();
    if (_chatArtifacts.bubbleAlreadyReferences(existing, base)) continue;
    const norm = _chatArtifacts.normalizeImagePathForMerlinUrl(p);
    if (!norm) continue;
    const img = document.createElement('img');
    img.src = `merlin://${norm}`;
    img.alt = base;
    img.loading = 'lazy';
    img.style.cssText = 'max-width:100%;border-radius:10px;margin-top:8px;display:block';
    bubble.appendChild(img);
  }
}

merlin.onSdkMessage((msg) => {
  // Suppress internal action responses (spell toggle/create) — no chat bubbles
  if (msg._internal) return;
  // Reset the no-events stall watchdog on every real message — the stream
  // is alive. Synthetic-truncated results from main.js carry _synthetic:true
  // and shouldn't bump (they signal end-of-turn, not progress).
  if (!msg._synthetic) {
    try { bumpStreamWatchdog(); } catch {}
  }

  // When first real SDK content arrives, clean up welcome state
  if (firstMessage && msg.type === 'stream_event') {
    if (window._welcomeInterval) clearInterval(window._welcomeInterval);
    firstMessage = false;
    _restartAttempts = 0; // session connected successfully — reset circuit breaker
    currentBubble = null;
    textBuffer = '';
    _pendingMessageBreak = false;
    _turnImageArtifactsSet.clear();
  }

  // Remove typing indicator + cancel pending when real content starts
  if (msg.type === 'stream_event' && msg.event?.type === 'content_block_start') {
    if (typingTimeout) { clearTimeout(typingTimeout); typingTimeout = null; }
    removeTypingIndicator();
    stopTickingTimer();
  }


  // Track token usage from message_delta events
  if (msg.type === 'stream_event' && msg.event?.type === 'message_delta' && msg.event?.usage) {
    turnTokens = (turnTokens || 0) + (msg.event.usage.output_tokens || 0);
  }

  switch (msg.type) {
    case 'system':
      // Session init — ready
      break;

    case 'stream_event':
      handleStreamEvent(msg);
      break;

    case 'assistant':
      // Intentionally NO finalizeBubble() here — see REGRESSION GUARD at top.
      // The streaming text bubble keeps accumulating across multiple assistant
      // messages within the same turn; it finalizes on `result`.
      // Check for image content blocks in the assistant message. Images stand
      // alone in their own bubble, so we DO finalize the text bubble before
      // rendering the image, then clear currentBubble so subsequent text
      // after the image starts a fresh bubble.
      if (msg.message?.content) {
        for (const block of msg.message.content) {
          if (block.type === 'image' && block.source?.data && block.source.data.length > 100 && block.source.data.length < 10_000_000) { // cap at ~7.5MB decoded
            // REGRESSION GUARD (2026-09-04, unvalidated-base64-into-innerHTML):
            // `block.source.data` came straight off the wire and was
            // interpolated into an innerHTML string. The media_type half was
            // sanitized; the payload half was not, so a single `"` in the
            // data closed the src attribute and everything after it was
            // parsed as markup inside a chat bubble. Validate the WHOLE data
            // URL against a strict allowlist (known raster mime + base64
            // alphabet only) and drop the block if it does not match — a
            // malformed image is a missing image, never a parsed one.
            const mimeType = (block.source.media_type || 'image/png').replace(/[^a-z0-9/+-]/gi, '');
            const dataUrl = `data:${mimeType};base64,${block.source.data}`;
            if (!/^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) {
              continue;
            }
            finalizeBubble();
            const imgBubble = addClaudeBubble();
            // Build via the DOM rather than an innerHTML template so the
            // payload can never be re-parsed as markup even if the regex
            // above is ever loosened.
            const imgEl = document.createElement('img');
            imgEl.src = dataUrl;
            imgEl.alt = 'Image';
            imgEl.style.maxWidth = '100%';
            imgEl.style.borderRadius = '10px';
            imgBubble.replaceChildren(imgEl);
            imgBubble.classList.remove('streaming');
            currentBubble = null;
            textBuffer = '';
            _pendingMessageBreak = false;
          }
          // Track image artifacts produced by tool calls so the `result`
          // handler can auto-embed any the model forgot to reference.
          if (block.type === 'tool_use' && _chatArtifacts) {
            const paths = _chatArtifacts.extractImagePathsFromToolInput(block.name || '', block.input || {});
            // §5.3: Set-backed dedup replaces O(n²) `.indexOf` loop.
            for (const p of paths) _turnImageArtifacts.add(p);
          }
        }
      }
      break;

    case 'result':
      sessionActive = false;
      if (typingTimeout) { clearTimeout(typingTimeout); typingTimeout = null; }
      // REGRESSION GUARD (2026-06-28, streamed-auth-error-leak): if the sign-in
      // flow has taken over (we intercepted a streamed 401), swallow the failed
      // turn's trailing result so it cannot paint a "stream interrupted" / error
      // marker behind the sign-in bubble. The message replays cleanly after
      // sign-in succeeds (runAuthRequiredFlow), so this turn's result is moot.
      if (_authLoginInFlight) break;
      // REGRESSION GUARD (2026-05-04, stuck-chat-no-result-event): when
      // main.js synthesizes a {subtype:'truncated', is_error:true,
      // _synthetic:true} terminal because the SDK iterator ended without
      // emitting a real result, append a visible "stream interrupted"
      // marker to the bubble so the user knows the response was
      // incomplete. The model often stops mid-sentence in this case
      // (Ryan's screenshot 2026-05-04 ended on "fetching their back-image
      // URLs in parallel.|" with a blinking cursor). Without the marker,
      // the user has no signal that what they're seeing is half a
      // response — they think Merlin just got lazy.
      if (msg && msg._synthetic && msg.subtype === 'truncated') {
        try {
          const note = msg.result || 'The model stopped responding mid-turn — try sending your message again.';
          if (textBuffer && !textBuffer.endsWith('\n\n')) textBuffer += '\n\n';
          textBuffer += '⚠️ ' + note;
        } catch {}
      }
      // Auto-embed any unreferenced image artifacts before finalization so
      // they land inside the same bubble the model is closing on. See the
      // `_turnImageArtifacts` REGRESSION GUARD at top of file.
      try { appendUnreferencedImageArtifacts(currentBubble); } catch {}
      finalizeBubble();
      _turnImageArtifactsSet.clear();
      removeTypingIndicator();
      clearStatusLabel();
      isStreaming = false;
      setInputDisabled(false);
      stopTickingTimer();
      stopStreamWatchdog();
      // Refresh brand dropdown after each turn — Claude may have created a
      // new brand, imported products, or changed connections during this turn.
      try { loadBrands().then(() => loadConnections()); } catch {}
      // Clean up empty response bubbles (session died before producing output)
      if (currentBubble && currentBubble.textContent.trim() === '' && currentBubble.innerHTML.trim() === '') {
        const wrapper = currentBubble.closest('.msg');
        if (wrapper) wrapper.remove();
      }
      // Show stats bar like Claude Desktop
      if (turnStartTime) {
        const duration = ((Date.now() - turnStartTime) / 1000).toFixed(0);
        // Don't show stats for empty/failed responses (0 tokens = session died)
        if (turnTokens > 0 || parseInt(duration) > 2) {
          const statsDiv = document.createElement('div');
          statsDiv.className = 'turn-stats';
          let statsText = formatElapsed(parseInt(duration, 10));
          if (turnTokens > 0) {
            const formatted = turnTokens >= 1000 ? (turnTokens / 1000).toFixed(1) + 'K' : String(turnTokens);
            statsText += ` \u00b7 ${formatted} tokens`;
          }
          statsText += ' \u00b7 Merlin can make mistakes';
          statsDiv.textContent = statsText;
          messages.appendChild(statsDiv);
          scrollToBottom();
        }
        turnStartTime = null;
      }
      input.focus();
      // Surface any undo toasts now that the turn has fully ended.
      try { flushUndoQueue(); } catch {}
      break;
  }
});

function handleStreamEvent(msg) {
  // Skip tool subprocess output (subagent messages)
  if (msg.parent_tool_use_id) return;

  const event = msg.event;
  if (!event) return;

  if (event.type === 'content_block_start') {
    if (event.content_block && event.content_block.type === 'text') {
      setStatusLabel('Weaving a response'); // Keep status visible — only clear on turn end
      // REGRESSION GUARD (2026-05-03, escape-cancel-leaves-stale-bubble incident):
      // also open a fresh bubble when the prior currentBubble was
      // canceled by Escape. Pre-fix the canceled bubble was reused
      // for the next assistant message, mixing two turns' content.
      if (!currentBubble || currentBubble.dataset.canceled === 'true') {
        addClaudeBubble();
        isStreaming = true;
      } else if (textBuffer.length > 0) {
        // Reusing the turn's existing bubble for a follow-up assistant message
        // (post tool-call continuation). Arm a blank-line break so the new
        // message's first text_delta renders on its own paragraph instead of
        // concatenating onto the tail of the previous one. See REGRESSION
        // GUARD at top of file.
        _pendingMessageBreak = true;
      }
    }
    // Show tool activity status (like Claude Code) — single persistent row, no stacking
    if (event.content_block && event.content_block.type === 'tool_use') {
      // REGRESSION GUARD (2026-05-04, watchdog-false-positive-on-long-tool):
      // Mark a tool as in-flight so the watchdog uses TOOL_STALL_MS (10 min)
      // instead of TEXT_STALL_MS (90s) for the rest of this turn. Without
      // this, the v1 watchdog interrupted brand scrapes / competitor lookups
      // / video gens / large image batches at 90s — exactly when those tools
      // were doing their real work. The count resets to 0 at turn end (case
      // 'result' in onSdkMessage) so the next turn starts fresh on the short
      // timeout.
      try { noteToolUseStarted(); } catch {}
      const toolName = event.content_block.name || '';
      const input = event.content_block.input || {};
      queueKillForUndo(toolName, input);
      const labels = {
        'Bash': 'Casting a spell', 'Read': 'Reading the scrolls', 'Write': 'Inscribing',
        'Edit': 'Refining the formula', 'Glob': 'Scanning the vault', 'Grep': 'Divining patterns',
        'WebSearch': 'Consulting the oracle', 'WebFetch': 'Summoning knowledge',
        'Agent': 'Dispatching a familiar', 'TodoWrite': 'Charting the course',
        'AskUserQuestion': 'Awaiting your wisdom',
      };
      // MCP Merlin tools — specific labels per action so users see what's happening
      // instead of the generic "Channeling" fallback. Image/video/voice runs can
      // take minutes; a precise label prevents dead-air confusion (e.g. user sees
      // "BREWING AN IMAGE" through the entire long render instead of wondering
      // what the spinner is doing). Pairs with the Cancel-button fade-in below
      // for tools that hang outright.
      let label = labels[toolName];
      if (!label && typeof toolName === 'string' && toolName.indexOf('mcp__merlin__') === 0) {
        const tool = toolName.slice('mcp__merlin__'.length);
        const action = (input && typeof input.action === 'string') ? input.action : '';
        const count = (input && typeof input.count === 'number' && input.count > 0) ? input.count : 0;
        if (tool === 'image' || tool === 'content') {
          label = count > 1 ? ('Brewing ' + count + ' images') : 'Brewing an image';
        } else if (tool === 'video') {
          label = 'Rendering video (this can take a few minutes)';
        } else if (tool === 'voice') {
          label = action === 'clone' ? 'Cloning voice' : 'Synthesizing voice';
        } else if (tool === 'email') {
          label = 'Drafting email';
        } else if (tool === 'seo') {
          label = action === 'audit' ? 'Auditing site' : 'Researching keywords';
        } else if (tool === 'dashboard') {
          label = 'Reading performance';
        } else if (tool === 'meta_ads' || tool === 'tiktok_ads' || tool === 'google_ads' || tool === 'amazon_ads' || tool === 'reddit_ads' || tool === 'pinterest_ads') {
          const platform = tool.replace('_ads', '').replace(/^./, function (c) { return c.toUpperCase(); });
          if (action === 'push') label = 'Publishing ' + platform + ' ad';
          else if (action === 'kill') label = 'Pausing ' + platform + ' ad';
          else if (action === 'duplicate') label = 'Scaling ' + platform + ' ad';
          else if (action === 'insights') label = 'Reading ' + platform + ' insights';
          else if (action === 'setup') label = 'Setting up ' + platform + ' campaign';
          else label = 'Talking to ' + platform;
        } else if (tool === 'shopify') {
          label = 'Reading Shopify';
        } else if (tool === 'klaviyo') {
          label = 'Reading Klaviyo';
        } else if (tool === 'platform_login') {
          label = 'Connecting platform';
        } else if (tool === 'connection_status') {
          label = 'Checking connections';
        } else if (tool === 'config') {
          label = 'Updating config';
        } else if (tool === 'brand_scrape') {
          // Onboarding's longest step (up to 90s) — give it a real verb so
          // the user isn't staring at a generic "Channeling" or a bare timer.
          label = 'Studying your brand';
        } else if (tool === 'brand_activate') {
          label = 'Setting up your brand';
        } else if (tool === 'brand_guide') {
          label = 'Building your brand guide';
        } else if (tool === 'bulk_upload') {
          label = 'Filing your assets';
        } else {
          label = 'Channeling';
        }
      }
      if (!label) label = 'Channeling';
      setStatusLabel(label);
    }
  }

  if (event.type === 'content_block_delta') {
    if (event.delta && event.delta.type === 'text_delta' && event.delta.text) {
      // REGRESSION GUARD (2026-06-28, streamed-auth-error-leak): before this
      // delta paints, check the ACCUMULATED stream text for the SDK's literal
      // 401 auth signature. If present, wipe the partial bubble and route to
      // the sign-in flow instead of leaking the raw payload (with request_id)
      // into chat. See streamedAuthErrorPresent / interceptStreamedAuthError.
      if (!_authLoginInFlight && streamedAuthErrorPresent(textBuffer + event.delta.text)) {
        interceptStreamedAuthError();
        return;
      }
      if (_pendingMessageBreak) {
        const sep = textBuffer.endsWith('\n\n') ? '' : (textBuffer.endsWith('\n') ? '\n' : '\n\n');
        if (sep) appendText(sep);
        _pendingMessageBreak = false;
      }
      appendText(event.delta.text);
    }
  }

  if (event.type === 'message_stop') {
    // Intentionally NO finalizeBubble() — message_stop is not turn-end. The
    // SDK emits one per assistant message, but a single user turn can contain
    // many messages separated by tool calls. We keep the bubble open until
    // `result` (true turn end) so the whole turn lands in one bubble. See
    // REGRESSION GUARD at top of file. Status label is managed elsewhere.
  }
}

// ── Approval Cards ──────────────────────────────────────────
let _approvalCountdown = null; // track active countdown to prevent stacking

merlin.onApprovalRequest(({ toolUseID, label, cost, budget }) => {
  // Clear any previous countdown from a prior approval
  if (_approvalCountdown) { clearInterval(_approvalCountdown); _approvalCountdown = null; }

  document.getElementById('approval-label').textContent = label;
  const costEl = document.getElementById('approval-cost');
  const budgetEl = document.getElementById('approval-budget');
  costEl.textContent = cost ? `Cost: ${cost}` : '';
  costEl.style.color = cost && cost.includes('⚠') ? '#ef4444' : '';
  budgetEl.innerHTML = budget || '';

  const approveBtn = document.getElementById('btn-approve');
  const denyBtn = document.getElementById('btn-deny');

  // Reset button text to action-specific
  approveBtn.textContent = 'Allow';
  if (label.includes('Publish')) approveBtn.textContent = 'Publish';
  else if (label.includes('Generate')) approveBtn.textContent = 'Generate';
  else if (label.includes('Connect')) approveBtn.textContent = 'Connect';
  else if (label.includes('Pause')) approveBtn.textContent = 'Pause';
  else if (label.includes('Scale')) approveBtn.textContent = 'Scale';

  approval.classList.remove('hidden');

  // 15-minute countdown (matches backend APPROVAL_TIMEOUT_MS).
  //
  // RSI-archive-perf iter 2, fix 2-3: replace setInterval(1000) with a
  // two-phase setTimeout schedule. The original fired 900× per approval
  // even though the UI only renders countdown text during the final 60
  // seconds — 840 wakeups (14 min × 60s) of pure overhead per modal.
  // The new shape:
  //   • Phase 1: one 840-second setTimeout. No ticks until the warning
  //     window opens.
  //   • Phase 2: a recursive 1-second setTimeout chain for the final 60
  //     seconds, updating DOM only while the warning is visible.
  // _approvalCountdown holds a setTimeout handle (was: setInterval); the
  // cleanup path uses clearTimeout explicitly for honesty.
  const savedCost = cost;
  const APPROVAL_WARN_SECONDS = 60;
  const APPROVAL_TOTAL_SECONDS = 900;
  let secondsLeft = APPROVAL_TOTAL_SECONDS;
  let _approvalTimerActive = true;
  const finishApprovalTimeout = () => {
    if (!_approvalTimerActive) return;
    _approvalTimerActive = false;
    _approvalCountdown = null;
    approval.classList.add('hidden');
    costEl.style.color = '';
    budgetEl.innerHTML = '';
    // Show toast so user knows it timed out
    const bubble = addClaudeBubble();
    textBuffer = `⏱ Approval timed out for: ${label}. Ask me again if you'd like to retry.`;
    finalizeBubble();
  };
  const tickWarnPhase = () => {
    if (!_approvalTimerActive) return;
    if (secondsLeft <= 0) { finishApprovalTimeout(); return; }
    costEl.textContent = `Expires in ${secondsLeft}s`;
    costEl.style.color = '#ef4444';
    secondsLeft--;
    _approvalCountdown = setTimeout(tickWarnPhase, 1000);
  };
  // Phase 1: wait until the warning window (last APPROVAL_WARN_SECONDS).
  _approvalCountdown = setTimeout(() => {
    if (!_approvalTimerActive) return;
    secondsLeft = APPROVAL_WARN_SECONDS;
    tickWarnPhase();
  }, (APPROVAL_TOTAL_SECONDS - APPROVAL_WARN_SECONDS) * 1000);

  const clearApproval = () => {
    _approvalTimerActive = false;
    if (_approvalCountdown) { clearTimeout(_approvalCountdown); _approvalCountdown = null; }
    approval.classList.add('hidden');
    costEl.style.color = '';
    budgetEl.innerHTML = '';
    // Remove this request's Enter/Escape key handler as soon as the card
    // resolves so a dismissed approval never keeps intercepting keys. The
    // replace-on-next-request removal below stays as belt-and-suspenders
    // for any path that hides the card without calling clearApproval.
    // (keyHandler is declared after this arrow function but is always
    // initialized before any approve/deny click can invoke it.)
    if (window._approvalKeyHandler === keyHandler) {
      document.removeEventListener('keydown', keyHandler);
      window._approvalKeyHandler = null;
    }
  };

  // Replace handlers cleanly (onclick= replaces previous, no stacking)
  approveBtn.onclick = () => { merlin.approveTool(toolUseID); clearApproval(); };
  denyBtn.onclick = () => { merlin.denyTool(toolUseID); clearApproval(); };

  // Enter = approve, Escape = deny
  const keyHandler = (e) => {
    if (approval.classList.contains('hidden')) return;
    if (e.key === 'Enter') { e.preventDefault(); approveBtn.click(); }
    if (e.key === 'Escape') { e.preventDefault(); denyBtn.click(); }
  };
  document.removeEventListener('keydown', window._approvalKeyHandler);
  window._approvalKeyHandler = keyHandler;
  document.addEventListener('keydown', keyHandler);
});

// ── AskUserQuestion (Option Chips) ──────────────────────────
merlin.onAskUserQuestion(({ toolUseID, questions }) => {
  const answers = {};
  const bubble = addClaudeBubble();
  finalizeBubble(); // Stop streaming cursor

  const container = document.createElement('div');

  for (const q of questions) {
    const qDiv = document.createElement('div');
    qDiv.style.marginBottom = '12px';

    const label = document.createElement('p');
    label.className = 'question-text';
    label.textContent = q.question;
    qDiv.appendChild(label);

    const chips = document.createElement('div');
    chips.className = 'option-chips';

    for (const opt of q.options) {
      const chip = document.createElement('button');
      chip.className = 'chip';
      chip.textContent = opt.label;
      if (opt.description) chip.title = opt.description;
      chip.addEventListener('click', () => {
        // Deselect siblings
        chips.querySelectorAll('.chip').forEach(c => c.classList.remove('selected'));
        chip.classList.add('selected');
        answers[q.question] = opt.label;

        // If all questions answered, submit
        if (Object.keys(answers).length === questions.length) {
          setTimeout(() => {
            merlin.answerQuestion(toolUseID, answers);
            // Disable all chips after answering
            container.querySelectorAll('.chip').forEach(c => {
              c.disabled = true;
              c.style.cursor = 'default';
            });
          }, 200);
        }
      });
      chips.appendChild(chip);
    }
    qDiv.appendChild(chips);
    container.appendChild(qDiv);
  }

  bubble.appendChild(container);
  scrollToBottom();
});

// ── Session Phase Progress ──────────────────────────────────
// Replaces the generic "Thinking" label with phase-aware status while a
// session is initializing — so users see "Authenticating…", "Resuming
// session…", "Sending to Claude…" instead of staring at a static spinner
// for what could be tens of seconds (cold subprocess spawn, slow Keychain,
// network round-trip on accountInfo, etc.). Live incident 2026-04-27: a
// paying user re-authed mid-session and waited 3 minutes with only
// "Thinking" + a ticker. Now they see exactly which step is slow.
//
// Once the SDK starts streaming tokens, isStreaming → true and the normal
// "Weaving a response" / per-tool labels take over (renderer.js:1863).
if (merlin.onSessionPhase) {
  merlin.onSessionPhase((data) => {
    if (!data || typeof data !== 'object') return;
    const label = typeof data.label === 'string' ? data.label : '';
    if (!label) return;
    // Don't override active streaming or active tool status.
    if (isStreaming) return;
    setStatusLabel(label);
  });
}

// ── Error Handling ──────────────────────────────────────────
let _restartAttempts = 0;
const MAX_RESTART_ATTEMPTS = 3;

merlin.onSdkError((err) => {
  if (typingTimeout) { clearTimeout(typingTimeout); typingTimeout = null; }
  removeTypingIndicator();
  sessionActive = false;
  _errorCount++;
  checkFrustration('');
  isStreaming = false;
  setInputDisabled(false);
  // A dead/errored turn must not leave its "Sending to Claude…" spinner frozen
  // on screen — query-start cancelled the 120s stuck-clear, so clear it here
  // (matches the onAuthRequired fix; covers the "not logged in" re-auth branch).
  clearStatusLabel();
  // REGRESSION GUARD (2026-06-30, wedged-UI sweep): also stop the live "Ns…"
  // ticker and the stream watchdog. onSdkError previously omitted both, so an
  // SDK error that arrived as a thrown error left the ticker's rAF loop
  // counting forever (calling scrollToBottom every second) in the
  // retry-exhausted terminal state, and the watchdog could not rescue it (it
  // early-returns when !isStreaming && !sessionActive). Every other turn-end
  // path (result / inline / auth / Escape) already stops both.
  stopTickingTimer();
  stopStreamWatchdog();

  _restartAttempts++;

  const errLower = (err || '').toLowerCase();
  console.error('[SDK Error]', err);

  // ── "Not logged in" — Claude Code credentials missing ──
  // On macOS, Claude Desktop and Claude Code use DIFFERENT credential stores
  // (Desktop: "Claude Safe Storage" Keychain, Code: "Claude Code-credentials"
  // Keychain). The user signed into Desktop, but Code has never been authed.
  //
  // Fix: trigger the bundled CLI's login flow automatically. This opens the
  // user's browser for a quick OAuth redirect (they're already signed in to
  // claude.ai so it's usually instant) and creates the CLI credential entry.
  // Then retry the session.
  if (errLower.includes('not logged in') || errLower.includes('please run /login') || errLower.includes('login required')) {
    const bubble = addClaudeBubble();
    textBuffer = 'Connecting to your Claude account…\n\nA browser window will open for a quick sign-in. This only happens once.';
    finalizeBubble();
    bubble.style.borderColor = 'rgba(251,191,36,.3)';

    // Auto-trigger the login flow — opens browser for OAuth
    (async () => {
      try {
        if (merlin.triggerClaudeLogin) {
          const result = await merlin.triggerClaudeLogin();
          if (result.success) {
            // Login succeeded — retry session immediately
            bubble.textContent = 'Signed in! Starting Merlin…';
            setTimeout(() => {
              _restartAttempts = 0;
              beginAgentTurn('login-success-restart', { quiet: true });
              merlin.startSession();
            }, 1000);
            return;
          }
        }
      } catch (e) {
        console.error('[login-trigger]', e);
      }

      // Login failed or not available — show manual buttons
      bubble.textContent = 'Sign in to your Claude account to use Merlin.\n\nClick the button below to open the sign-in page in your browser.';

      // Create both buttons before assigning onclick handlers so closures
      // reference fully-initialized variables (no TDZ issues).
      const retryBtn = document.createElement('button');
      retryBtn.textContent = 'Retry';
      retryBtn.className = 'btn-action btn-deny-style';
      retryBtn.style.cssText = 'margin-top:12px;width:auto;padding:8px 20px;font-size:13px';
      retryBtn.onclick = () => {
        _restartAttempts = 0;
        beginAgentTurn('login-retry-restart', { quiet: true });
        merlin.startSession();
      };

      const loginBtn = document.createElement('button');
      loginBtn.textContent = 'Sign in to Claude';
      loginBtn.className = 'btn-action btn-approve-style';
      loginBtn.style.cssText = 'margin-top:12px;margin-right:8px;width:auto;padding:8px 20px;font-size:13px';
      loginBtn.onclick = async () => {
        loginBtn.textContent = 'Signing in…';
        loginBtn.disabled = true;
        try {
          if (merlin.triggerClaudeLogin) {
            const result = await merlin.triggerClaudeLogin();
            if (result.success) {
              // Dismiss paste dialog if it was open
              const authDialog = document.getElementById('auth-code-dialog');
              if (authDialog) authDialog.remove();
              _restartAttempts = 0;
              beginAgentTurn('login-button-restart', { quiet: true });
              merlin.startSession();
              return;
            }
            // Login failed — re-enable button with error.
            // Rule 6: route the backend string through friendlyErrorPlain so a
            // raw CLI/auth error (ENOENT, timeouts, stack traces) never reaches
            // the user; fall back to a specific message when there's no detail.
            bubble.textContent = result.error
              ? friendlyErrorPlain(result.error, 'Claude sign-in')
              : 'Sign-in failed. Click the button to try again.';
            loginBtn.textContent = 'Sign in to Claude';
            loginBtn.disabled = false;
            bubble.appendChild(loginBtn);
            bubble.appendChild(retryBtn);
            return;
          }
        } catch {}
        // triggerClaudeLogin not available — re-enable
        loginBtn.textContent = 'Sign in to Claude';
        loginBtn.disabled = false;
      };
      bubble.appendChild(loginBtn);
      bubble.appendChild(retryBtn);
    })();
    return;
  }

  // REGRESSION GUARD (2026-04-14, adversarial review #6 fix):
  // This error path used to concat raw err strings into the chat bubble
  // (`Error: ${(err||'').slice(0,200)}`). Paying users saw things like
  // "Error: POST https://queue.fal.run/... HTTP 402: exhausted balance".
  //
  // friendlyError() (defined at line 611 above) already classifies every
  // failure mode we care about — fal.ai balance, Shopify throttling, Meta
  // token expiry, DNS, ECONNREFUSED, HTTP 4xx/5xx, Claude spawn errors, etc.
  // The SDK error path MUST route through friendlyError() before rendering.
  //
  // Why: "UX so good a 5th grader can use it" (CLAUDE.md principle). Raw
  // stack traces and platform JSON errors break that contract instantly.
  //
  // How to apply: any future error-surfacing path added to renderer.js
  // (SDK errors, tool errors, update errors, OAuth errors) MUST pipe the
  // raw string through friendlyError(raw, platformName) BEFORE it enters
  // textBuffer or innerHTML. The helper is side-effect-free and idempotent.
  // If you find yourself writing `.slice(0, N)` on a raw error, stop — use
  // friendlyError() instead. DO NOT revert to raw-error concatenation.
  let userMsg = friendlyError(err, '') || 'Something went wrong.';
  const isClaudeNotFound = errLower.includes('enoent') && (errLower.includes('spawn') || errLower.includes('node'));
  // REGRESSION GUARD (2026-04-24, auth-error-graceful):
  // Widen auth-error detection to cover the SDK's exact fingerprint
  // strings (`failed to authenticate`, `"type":"authentication_error"`,
  // `please run /login`) in addition to the generic 401/unauthorized
  // markers. main.js's `isSdkAuthErrorMessage` interceptor swallows the
  // synthetic assistant payload BEFORE it reaches onSdkError, so in the
  // normal path this branch only fires on true thrown errors — but if a
  // future SDK version changes its emission shape and the interceptor
  // misses, this widened match is the belt-and-suspenders that still
  // routes the user to graceful sign-in instead of the retry loop.
  const isAuthError = errLower.includes('401')
    || errLower.includes('unauthorized')
    || errLower.includes('failed to authenticate')
    || errLower.includes('"type":"authentication_error"')
    || errLower.includes('please run /login')
    || errLower.includes('authentication_failed')
    || errLower.includes('oauth token has been revoked')
    || errLower.includes('oauth token expired');

  // REGRESSION GUARD (2026-04-24, stale-resume-graceful):
  // Detect SDK stale-resume errors. main.js's catch-block has a widened
  // `isResumeFailure` regex that auto-clears the stale sessionId and
  // silently restarts — the user should never see this error. But if
  // that recovery misses for any reason (race, future SDK wording change,
  // thread-store write failure), the renderer MUST NOT run the 3× retry
  // loop. Every retry re-reads the same stale sessionId from state and
  // fails identically, ending on the useless generic "Retry Connection"
  // button — the v1.18.1 incident shape.
  //
  // SDK wordings covered (grep cli.js): "No conversation found with
  // session ID: <uuid>", "No conversation found to continue". The
  // `returned an error result:` prefix is added by the SDK wrapper when
  // converting a `result` message with `is_error:true` into a thrown
  // exception — we match the underlying text so we don't depend on the
  // prefix staying stable across SDK versions.
  const isStaleResumeError = errLower.includes('no conversation found')
    || errLower.includes('session not found')
    || errLower.includes('no such session')
    || errLower.includes('cannot resume')
    || (errLower.includes('session id') && errLower.includes('not found'));

  const bubble = addClaudeBubble();

  // REGRESSION GUARD (2026-04-23, §3.11+§3.12):
  // Route the error message through renderErrorToBubble BEFORE appending any
  // retry text — this turns [[chip:...]] / [[deadend:...]] sentinels into
  // real buttons/banners. The retry countdown then appends as plain text
  // below. Without this split, the sentinel would show up as literal
  // `[[chip:...]]` to the user because textBuffer → marked → innerHTML
  // escapes square brackets.
  renderErrorToBubble(bubble, err, '');
  bubble.style.borderColor = 'rgba(239,68,68,.3)';

  // REGRESSION GUARD (2026-04-24, auth-error-graceful):
  // Auth errors are NOT retryable — refreshing the session without new
  // credentials will fail the same way. Retrying 3× just chains three
  // identical failures and lands the user on the "Merlin tried 3 times"
  // banner instead of the sign-in UI they actually need. User quote
  // 2026-04-23: "this cannot happen, we need to fail and clear
  // gracefully."
  //
  // Fail-fast path: skip the retry loop entirely and show a single
  // "Sign In to Claude" button that calls triggerClaudeLogin (the same
  // path onAuthRequired uses — which re-queues and replays the user's
  // original message on success). No countdown, no exponential backoff,
  // no "attempt 2 of 3" text. The bubble above already carries the
  // friendly "Authorization failed for the platform" copy from
  // friendlyError(). DO NOT fall through to the generic retry path for
  // isAuthError — every added retry is another spam blast at an
  // endpoint that will 401 again in the exact same way.
  if (isAuthError) {
    _restartAttempts = 0; // reset the circuit so post-sign-in startSession isn't penalized
    const signInBtn = document.createElement('button');
    signInBtn.className = 'auth-retry-btn';
    signInBtn.textContent = 'Sign in to Claude';
    signInBtn.style.cssText = 'margin-top:12px;padding:8px 20px;border-radius:10px;border:none;background:var(--accent);color:#fff;font-weight:600;font-size:13px;cursor:pointer';
    signInBtn.onclick = async () => {
      if (!merlin.triggerClaudeLogin) return;
      signInBtn.disabled = true;
      signInBtn.textContent = 'Opening browser…';
      try {
        const result = await merlin.triggerClaudeLogin();
        if (result && result.success) {
          signInBtn.remove();
          // Successful sign-in — replay the triggering message if we have one,
          // matching the onAuthRequired post-success path. Otherwise fall back
          // to a fresh session so the user can continue.
          if (_lastUserMessage && typeof merlin.sendMessage === 'function') {
            beginAgentTurn('auth-fail-fast-replay');
            merlin.sendMessage(_lastUserMessage);
          } else {
            beginAgentTurn('auth-fail-fast-restart', { quiet: true });
            merlin.startSession();
          }
          return;
        }
        // Sign-in failed or was cancelled — re-enable the button so the
        // user can try again without reloading.
        signInBtn.disabled = false;
        signInBtn.textContent = 'Sign in to Claude';
      } catch (e) {
        console.error('[auth-retry]', e);
        signInBtn.disabled = false;
        signInBtn.textContent = 'Sign in to Claude';
      }
    };
    bubble.appendChild(signInBtn);
    return;
  }

  // REGRESSION GUARD (2026-04-24, stale-resume-graceful):
  // Stale-resume errors (SDK "No conversation found with session ID: …")
  // are NOT retryable — every retry re-reads the same stale UUID from
  // thread storage and fails identically. The v1.18.1 incident shape
  // was: user hits an expired/cleared SDK session → 3× retry loop all
  // 404 on the same ID → "Merlin tried 3 times" bubble + useless
  // "Retry Connection" button that just runs another doomed retry.
  //
  // main.js's catch-block has an `isResumeFailure` auto-recovery that
  // clears the stale sessionId silently — this branch is the
  // belt-and-suspenders for when that recovery misses (race, future
  // SDK wording change, thread-store write failure). We skip the retry
  // loop entirely and render a single "Start Fresh Session" button
  // wired to `merlin.startFreshSession()` which clears the thread +
  // restarts clean. On success, the user's last message replays just
  // like the auth fail-fast path. No countdown, no "attempt 2 of 3".
  //
  // Classification lives in `isStaleResumeError` above; DO NOT fall
  // through to the retry path on stale-resume — the retries cannot
  // possibly succeed and every one of them shows the same raw SDK
  // error to the user.
  if (isStaleResumeError) {
    _restartAttempts = 0; // reset circuit — the fresh-session restart isn't a retry in disguise
    const freshBtn = document.createElement('button');
    freshBtn.className = 'stale-resume-btn';
    freshBtn.textContent = 'Start fresh session';
    freshBtn.style.cssText = 'margin-top:12px;padding:8px 20px;border-radius:10px;border:none;background:var(--accent);color:#fff;font-weight:600;font-size:13px;cursor:pointer';
    freshBtn.onclick = async () => {
      if (!merlin.startFreshSession) return;
      freshBtn.disabled = true;
      freshBtn.textContent = 'Starting fresh session…';
      try {
        const result = await merlin.startFreshSession();
        if (result && result.success) {
          freshBtn.remove();
          // Replay the triggering message if we have one, matching the
          // auth fail-fast contract. Otherwise the fresh session will
          // just reach the ready state and wait for input.
          if (_lastUserMessage && typeof merlin.sendMessage === 'function') {
            beginAgentTurn('stale-resume-replay');
            merlin.sendMessage(_lastUserMessage);
          } else {
            beginAgentTurn('stale-resume-fresh', { quiet: true });
          }
          return;
        }
        freshBtn.disabled = false;
        freshBtn.textContent = 'Start fresh session';
      } catch (e) {
        console.error('[stale-resume-retry]', e);
        freshBtn.disabled = false;
        freshBtn.textContent = 'Start fresh session';
      }
    };
    bubble.appendChild(freshBtn);
    return;
  }

  if (_restartAttempts > MAX_RESTART_ATTEMPTS) {
    // REGRESSION GUARD (2026-04-14, Codex P3 #6 — stale Desktop nudges):
    // Merlin no longer requires Claude Desktop — auth runs through the
    // in-app OAuth flow (triggerClaudeLogin above). These recovery
    // messages used to tell users to "open Claude Desktop and make
    // sure you're logged in", which was dead advice that pointed at
    // the wrong app. Phrase recoveries in terms of the in-app sign-in
    // the user has already seen.
    let reason;
    if (isClaudeNotFound) {
      reason = 'Merlin could not find its Claude connection. Please reinstall Merlin.';
    } else if (isAuthError) {
      reason = 'Your Claude session has expired. Click Retry to sign in again.';
    } else {
      reason = 'Check your internet connection and click Retry when ready.';
    }
    // userMsg already rendered as chip-aware DOM by renderErrorToBubble above.
    // Append the retry exhausted message via a plain text node so the chip
    // DOM above isn't blown away by a fresh marked.parse() pass.
    const retryExhausted = document.createElement('div');
    retryExhausted.style.cssText = 'margin-top:10px;color:rgba(228,228,231,0.85);white-space:pre-wrap';
    retryExhausted.textContent = `Merlin tried ${MAX_RESTART_ATTEMPTS} times but couldn't connect.\n\n${reason}`;
    bubble.appendChild(retryExhausted);

    const retryBtn = document.createElement('button');
    retryBtn.textContent = 'Retry connection';
    retryBtn.className = 'btn-action btn-approve-style';
    retryBtn.style.cssText = 'margin-top:12px;width:auto;padding:8px 20px;font-size:13px';
    retryBtn.onclick = () => {
      _restartAttempts = 0;
      retryBtn.remove();
      beginAgentTurn('retry-connection', { quiet: true });
      merlin.startSession();
    };
    bubble.appendChild(retryBtn);
    return;
  }

  const delay = Math.min(2000 * Math.pow(2, _restartAttempts - 1), 8000);
  // userMsg already rendered as chip-aware DOM above; append retry line as text node.
  const retryLine = document.createElement('div');
  retryLine.style.cssText = 'margin-top:10px;color:rgba(228,228,231,0.7);font-size:12px';
  retryLine.textContent = `Retrying in ${delay / 1000}s… (attempt ${_restartAttempts}/${MAX_RESTART_ATTEMPTS})`;
  bubble.appendChild(retryLine);

  setTimeout(() => {
    beginAgentTurn('auto-restart', { quiet: true });
    merlin.startSession();
  }, delay);
});

// ── Inline System Messages ──────────────────────────────────
// Fired by main.js via sendInlineMessage() for non-SDK chat bubbles:
// auth prompts, engine download status, etc. Completely resets the
// UI turn state so the user can immediately try again without a
// stuck typing indicator or dangling session timer.
merlin.onInlineMessage(({ text, kind }) => {
  // Clear any in-flight turn state
  if (typingTimeout) { clearTimeout(typingTimeout); typingTimeout = null; }
  removeTypingIndicator();
  stopTickingTimer();
  // REGRESSION GUARD (2026-06-30, wedged-UI sweep): clear the phase label and
  // stop the watchdog too. startSession's subscription-refused / trial-expired
  // early return emits 'starting' ("Starting session…") and then routes here;
  // onInlineMessage reset everything EXCEPT the status label, so that phase bar
  // sat frozen behind the inline error bubble. Mirrors the onAuthRequired fix.
  clearStatusLabel();
  stopStreamWatchdog();
  finalizeBubble(); // commits any streaming bubble, then resets currentBubble/textBuffer
  sessionActive = false;
  isStreaming = false;
  setInputDisabled(false);

  // Render the inline bubble
  const bubble = addClaudeBubble();
  textBuffer = String(text || '');
  finalizeBubble();

  // Style auth prompts with a subtle amber accent so the user notices
  if (kind === 'auth') {
    bubble.style.borderColor = 'rgba(251,191,36,.3)';
  }

  input.focus();
});

// ── Update Toast ────────────────────────────────────────────
merlin.onUpdateAvailable(({ current, latest }) => {
  // Double-check: don't show if versions are equal
  if (current === latest) return;
  document.getElementById('update-text').textContent = `Merlin ${latest} is available`;
  document.getElementById('update-btn').textContent = 'Update';
  document.getElementById('update-toast').classList.remove('hidden');

  document.getElementById('update-btn').onclick = () => {
    document.getElementById('update-btn').disabled = true;
    document.getElementById('update-btn').textContent = 'Updating…';
    document.getElementById('update-dismiss').classList.add('hidden');
    merlin.applyUpdate();
  };
  document.getElementById('update-dismiss').onclick = () => {
    document.getElementById('update-toast').classList.add('hidden');
  };
});

merlin.onUpdateProgress((msg) => {
  document.getElementById('update-text').textContent = msg;
});

merlin.onUpdateReady(({ latest, needsReinstall }) => {
  // Always restore the dismiss button — onUpdateAvailable hides it during the
  // "Updating..." phase, but the user must always be able to close the toast.
  const dismiss = document.getElementById('update-dismiss');
  dismiss.classList.remove('hidden');
  dismiss.onclick = () => document.getElementById('update-toast').classList.add('hidden');

  if (needsReinstall) {
    // Shell asar can't be hot-swapped — we need to run the new installer.
    // The Install button kicks off a download + silent install + relaunch.
    document.getElementById('update-text').textContent = `Merlin ${latest} ready — install now?`;
    document.getElementById('update-btn').textContent = 'Install now';
    document.getElementById('update-btn').disabled = false;
    document.getElementById('update-btn').onclick = async () => {
      document.getElementById('update-btn').disabled = true;
      document.getElementById('update-btn').textContent = 'Installing…';
      dismiss.classList.add('hidden');
      try {
        const r = await merlin.installUpdate();
        if (!r?.ok) {
          // REGRESSION GUARD (2026-04-14): never show raw r.error. Users
          // saw "Install failed: EPERM: operation not permitted, open
          // 'C:\\Program Files\\Merlin\\...'" and had no idea what to do.
          document.getElementById('update-text').textContent = humanizeUpdateError(r?.error);
          document.getElementById('update-btn').textContent = 'Retry';
          document.getElementById('update-btn').disabled = false;
          dismiss.classList.remove('hidden');
        }
        // On success, the app will quit shortly — no further UI needed
      } catch (e) {
        document.getElementById('update-text').textContent = humanizeUpdateError(e.message);
        document.getElementById('update-btn').textContent = 'Retry';
        document.getElementById('update-btn').disabled = false;
        dismiss.classList.remove('hidden');
      }
    };
  } else {
    document.getElementById('update-text').textContent = `Merlin ${latest} installed`;
    document.getElementById('update-btn').textContent = 'Restart';
    document.getElementById('update-btn').disabled = false;
    document.getElementById('update-btn').onclick = () => {
      merlin.restartApp();
    };
  }
});

// A previous in-app install failed (the runner relaunched the old build and
// left a marker). Plain-English notice through humanizeUpdateError (Rule 6),
// with a one-click manual download instead of an auto-retry loop.
merlin.onUpdateInstallFailed(() => {
  const toast = document.getElementById('update-toast');
  if (!toast) return;
  toast.classList.remove('hidden');
  document.getElementById('update-text').textContent = humanizeUpdateError('update-install-failed');
  const btn = document.getElementById('update-btn');
  btn.textContent = 'Download';
  btn.disabled = false;
  btn.onclick = () => {
    if (typeof merlin.openExternal === 'function') merlin.openExternal('https://merlingotme.com/download');
    toast.classList.add('hidden');
  };
  const dismiss = document.getElementById('update-dismiss');
  dismiss.classList.remove('hidden');
  dismiss.onclick = () => toast.classList.add('hidden');
});

merlin.onUpdateError((err) => {
  // REGRESSION GUARD (2026-04-14): humanize raw update errors.
  document.getElementById('update-text').textContent = humanizeUpdateError(err);
  document.getElementById('update-btn').textContent = 'Retry';
  document.getElementById('update-btn').disabled = false;
  document.getElementById('update-btn').onclick = () => {
    document.getElementById('update-btn').textContent = 'Updating…';
    document.getElementById('update-btn').disabled = true;
    merlin.applyUpdate();
  };
  document.getElementById('update-dismiss').classList.remove('hidden');
});

// REGRESSION GUARD (2026-05-09, binary-update-rsi):
// Pending-restart banner — fires when /update wrote a JS module that's
// already in require.cache. This is a CHANGE FROM PRIOR /update UX
// where a Restart button appeared in a dismissible toast. The
// pending-restart state is a stronger signal: until the user restarts,
// they're running mixed-version code (renderer + main loaded fresh,
// version.json fresh, but main.js + cached modules stale). Make it
// less dismissible so users can't get stuck in a stale-code state for
// hours like the 2026-05-08 → 05-09 fast-open scope debugging tour.
//
// We re-use the existing update-toast element rather than introducing
// a new banner, but we hide its dismiss button and change the copy.
merlin.onUpdatePendingRestart((info) => {
  try {
    const toast = document.getElementById('update-toast');
    if (!toast) return;
    toast.classList.remove('hidden');
    const textEl = document.getElementById('update-text');
    const btnEl = document.getElementById('update-btn');
    const dismissEl = document.getElementById('update-dismiss');
    if (textEl) {
      const ver = info && info.toVersion ? `v${info.toVersion}` : 'the new version';
      textEl.textContent = `Update applied — restart Merlin to activate ${ver}.`;
    }
    if (btnEl) {
      btnEl.textContent = 'Restart';
      btnEl.disabled = false;
      btnEl.onclick = () => {
        btnEl.disabled = true;
        btnEl.textContent = 'Restarting…';
        merlin.restartApp();
      };
    }
    // REGRESSION GUARD (2026-05-10, BUG-F008): pending-restart toast
    // is non-dismissible by policy. Pre-fix, only the .hidden class
    // was applied — but a stylesheet override or programmatic
    // .classList.remove('hidden') from another handler could resurface
    // the dismiss button and let the user close the toast while
    // running mixed-version code. Belt-and-suspenders: hide via class,
    // override inline display, disable the button, set aria-disabled,
    // and clear any prior onclick handler so even an event already
    // bound from a previous show cycle is severed.
    if (dismissEl) {
      dismissEl.classList.add('hidden');
      dismissEl.style.display = 'none';
      dismissEl.disabled = true;
      dismissEl.setAttribute('aria-disabled', 'true');
      dismissEl.onclick = null;
    }
  } catch {}
});

// One-time success toast on the launch immediately following a
// pending-restart cycle. Fired from main.js's pending-restart marker
// check after the marker is cleared. Safe to ignore.
merlin.onUpdateApplied((info) => {
  try {
    if (typeof showToast === 'function') {
      const ver = info && info.toVersion ? `v${info.toVersion}` : '';
      showToast(`Merlin ${ver} is now active.`, { kind: 'success', duration: 4000 });
    }
  } catch {}
});

// ── Auth Code Paste Dialog ─────────────────────────────────
// FALLBACK path only. The happy path is: the Claude Agent SDK opens the
// browser, the user signs in, Claude redirects to http://localhost:<port>/
// callback, and the SDK's own HTTP listener catches the code without any
// manual intervention. This dialog only appears when the SDK detects the
// localhost flow failed and it has to prompt for manual paste — which we
// detect from its stdout ("paste code here if prompted").
//
// CRITICAL: the exact paste format the SDK wants is `code#state` — a code
// string, a literal `#` separator, then the state string. Confirmed by
// inspecting node_modules/@anthropic-ai/claude-agent-sdk/cli.js: it calls
// `b.split("#")` and rejects input with "Invalid code. Please make sure
// the full code was copied" if either half is missing.
//
// The paste page at https://platform.claude.com/oauth/code/success shows
// the combined `code#state` string with a "Copy Code" button. Users who
// click the button get the right format automatically. Users who partial-
// select or type fragments get the format validation below.
//
// Escape-listener hygiene: the dialog's document-level Escape handler is
// held at module scope so EVERY dismiss path (Cancel button, Escape key,
// onAuthCodeDismiss when the CLI exits) can remove it. Pre-fix only the
// Escape path removed the listener; Cancel and CLI-exit leaked it, and the
// leaked handler called merlin.cancelClaudeLogin() on every future Escape
// press, which could kill an unrelated in-flight sign-in.
let _authCodeEscHandler = null;
function removeAuthCodeEscHandler() {
  if (_authCodeEscHandler) {
    document.removeEventListener('keydown', _authCodeEscHandler);
    _authCodeEscHandler = null;
  }
}
if (merlin.onAuthCodePrompt) {
  merlin.onAuthCodePrompt(() => {
    if (document.getElementById('auth-code-dialog')) return;

    const dialog = document.createElement('div');
    dialog.id = 'auth-code-dialog';
    dialog.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:10000;background:var(--bg-deep);border:1px solid var(--accent);border-radius:16px;padding:24px 32px;max-width:460px;width:90%;box-shadow:0 16px 48px rgba(0,0,0,.6);text-align:center';
    dialog.innerHTML = `
      <div style="font-size:16px;font-weight:600;color:var(--text);margin-bottom:8px">Paste your authentication code</div>
      <div style="font-size:13px;color:var(--text-muted);margin-bottom:16px;line-height:1.5">Your browser should have opened a Claude page. Click the <b>Copy Code</b> button on that page and paste the full string below. It looks like <code style="background:var(--surface);padding:1px 5px;border-radius:4px">xxxxxxxx#yyyyyyyy</code> — make sure you copy the part after the <code style="background:var(--surface);padding:1px 5px;border-radius:4px">#</code> too.</div>
      <input id="auth-code-input" type="text" placeholder="Paste the full code here…" style="width:100%;padding:10px 14px;border-radius:10px;border:1px solid var(--border);background:var(--surface);color:var(--text);font-family:var(--font);font-size:13px;outline:none;margin-bottom:12px;text-align:center" autocomplete="off" spellcheck="false">
      <div style="display:flex;gap:8px">
        <button id="auth-code-submit-btn" style="flex:1;padding:10px 24px;border-radius:10px;border:none;background:var(--accent);color:#fff;font-weight:600;font-size:14px;cursor:pointer">Submit</button>
        <button id="auth-code-cancel-btn" style="padding:10px 16px;border-radius:10px;border:1px solid var(--border);background:transparent;color:var(--text-muted);font-size:14px;cursor:pointer">Cancel</button>
      </div>
    `;
    document.body.appendChild(dialog);

    const inputEl = document.getElementById('auth-code-input');
    const btn = document.getElementById('auth-code-submit-btn');
    inputEl.focus();

    function showHint(text, color) {
      let hint = document.getElementById('auth-code-hint');
      if (!hint) {
        hint = document.createElement('div');
        hint.id = 'auth-code-hint';
        hint.style.cssText = 'font-size:11px;margin-bottom:8px;line-height:1.4';
        inputEl.parentNode.insertBefore(hint, inputEl.nextSibling);
      }
      hint.style.color = color || 'var(--text-muted)';
      hint.textContent = text;
    }

    async function submit() {
      const code = inputEl.value.trim();
      if (!code) {
        showHint('Paste the full code first.', '#ef4444');
        return;
      }
      // Client-side format validation: the CLI expects `code#state`. If the
      // user only pasted one half we can tell them immediately instead of
      // writing garbage to stdin and waiting for a silent rejection.
      if (!code.includes('#')) {
        showHint('That looks incomplete — the code should contain a # character. Copy it from Claude again using the Copy Code button.', '#ef4444');
        return;
      }
      const parts = code.split('#');
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        showHint('That code is missing one half. Make sure you copy the entire string including everything after the #.', '#ef4444');
        return;
      }

      btn.textContent = 'Submitting…';
      btn.disabled = true;
      inputEl.disabled = true;

      // Use the invoke path so we get feedback on whether the paste actually
      // reached the CLI subprocess. The legacy fire-and-forget path silently
      // failed when child.stdin was closed, leaving users with no indication
      // why their click did nothing.
      let result = { ok: false, reason: 'no-handler' };
      if (merlin.submitAuthCodeWithResult) {
        try {
          result = await merlin.submitAuthCodeWithResult(code);
        } catch (e) {
          result = { ok: false, reason: e && e.message ? e.message : 'invoke-threw' };
        }
      } else if (merlin.submitAuthCode) {
        merlin.submitAuthCode(code);
        result = { ok: true };
      }

      if (!document.getElementById('auth-code-dialog')) return;

      if (result.ok) {
        showHint('Sent to Claude — waiting for the token exchange to complete…', 'var(--text-muted)');
        btn.textContent = 'Submit';
        btn.disabled = false;
        inputEl.disabled = false;
        inputEl.value = '';
        inputEl.focus();
      } else {
        const reason = result.reason === 'child-stdin-destroyed'
          ? 'The Claude login process already exited. Close this dialog and try again.'
          : result.reason === 'empty'
          ? 'Please paste the code first.'
          : 'Could not send the code (' + (result.reason || 'unknown') + '). Close and try again.';
        showHint(reason, '#ef4444');
        btn.textContent = 'Submit';
        btn.disabled = false;
        inputEl.disabled = false;
      }
    }

    // Cancel actually kills the subprocess — not just the UI (Codex P2 #7).
    // Every dismiss path removes the Escape listener via
    // removeAuthCodeEscHandler() (see the module-scope comment above).
    async function dismissDialog() {
      removeAuthCodeEscHandler();
      const d = document.getElementById('auth-code-dialog');
      if (d) d.remove();
      if (merlin.cancelClaudeLogin) {
        try { await merlin.cancelClaudeLogin(); } catch {}
      }
    }

    btn.onclick = submit;
    inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    document.getElementById('auth-code-cancel-btn').onclick = dismissDialog;
    removeAuthCodeEscHandler(); // never stack two handlers if a stale one leaked
    _authCodeEscHandler = (e) => {
      if (e.key === 'Escape') dismissDialog();
    };
    document.addEventListener('keydown', _authCodeEscHandler);
  });
}

// ── Auth Code Dismiss (CLI exited — dialog no longer needed) ──
// Fires when the Claude CLI subprocess closes (success or failure). Removes
// the paste dialog if it was open.
if (merlin.onAuthCodeDismiss) {
  merlin.onAuthCodeDismiss(() => {
    removeAuthCodeEscHandler();
    const d = document.getElementById('auth-code-dialog');
    if (d) d.remove();
  });
}

// ── Unified Auth-Required Handler ──────────────────────────────────────────
// Single source of truth for "user has no working Claude credentials". Fired
// by the main process from startSession() (missing creds) and from SDK auth
// errors. This handler:
//
//   1. Shows an inline bubble so the user knows what's happening
//   2. Auto-triggers triggerClaudeLogin() — no button click required
//   3. On success: re-sends the triggering user message, so the user's
//      original request completes as if nothing happened (Codex P1 #5)
//   4. On failure: shows a Sign In button so the user can retry manually,
//      and surfaces the real error from the CLI instead of a silent shrug
//
// If an auth-required event fires while a login is already in progress,
// we ignore the duplicate so we don't spawn a second subprocess.
let _authLoginInFlight = false;
// REGRESSION GUARD (2026-06-28, streamed-auth-error-leak): extracted from the
// onAuthRequired inline handler into a named function so the streaming-text auth
// backstop (interceptStreamedAuthError, see appendText) can invoke the EXACT
// same login + replay flow instead of forking a second copy. Body is verbatim;
// registration with merlin.onAuthRequired is at the end of the function.
async function runAuthRequiredFlow(data) {
    if (_authLoginInFlight) {
      console.log('[auth] onAuthRequired fired while login already in flight — ignoring duplicate');
      return;
    }
    _authLoginInFlight = true;

    // Capture the triggering message NOW (before any async ops) so we can
    // replay it even if _lastUserMessage gets overwritten by some other path
    // while login is running.
    const pendingMessage = _lastUserMessage;

    // Clear in-flight turn state — same cleanup onInlineMessage does
    if (typingTimeout) { clearTimeout(typingTimeout); typingTimeout = null; }
    removeTypingIndicator();
    stopTickingTimer();
    finalizeBubble();
    sessionActive = false;
    isStreaming = false;
    setInputDisabled(false);
    // REGRESSION GUARD (2026-06-27): the auth flow OWNS the UI now, so wipe the
    // stale session-phase bar that query-start left set to "Sending to Claude…".
    // Without this it freezes on screen alongside the sign-in bubble — query-start
    // already cancelled its 120s stuck-clear (the label isn't "Thinking"), so
    // nothing else clears it, and the app LOOKS hung mid-send when it is really
    // just waiting for the user to finish the browser sign-in. Live incident:
    // "Set up North Swell" stuck on SENDING TO CLAUDE behind a sign-in prompt.
    clearStatusLabel();

    // Show a live status bubble that updates as auth progresses
    const bubble = addClaudeBubble();
    bubble.style.borderColor = 'rgba(251,191,36,.3)';
    const statusEl = bubble.querySelector('.bubble-text') || bubble;
    function setStatus(text) {
      if (statusEl === bubble) {
        textBuffer = text;
        finalizeBubble();
      } else {
        statusEl.textContent = text;
      }
    }
    // Be explicit that the ball is in the user's court — a silent "Opening…"
    // for up to the 5-minute login timeout reads as a hang.
    setStatus('Opening Claude sign-in in your browser — finish signing in there and I’ll pick up right where you left off.');

    try {
      if (!merlin.triggerClaudeLogin) {
        setStatus('Claude sign-in is not available in this build. Please restart Merlin.');
        return;
      }
      const result = await merlin.triggerClaudeLogin();
      if (result && result.success) {
        // REGRESSION GUARD (2026-04-14, Codex P1 #1 — duplicate replay):
        // Do NOT call addUserBubble() here. The original user bubble
        // is already in the DOM from the first sendMessage() call
        // (renderer.js line ~3071) — calling addUserBubble again
        // creates a visible duplicate of the same prompt.
        //
        // The renderer IS still responsible for replaying via
        // merlin.sendMessage(): there are two auth-failure scenarios
        // and they have different queue states.
        //
        //   A) Pre-session auth fail (no creds at startSession):
        //      message sits in pendingMessageQueue, frozen.
        //   B) Mid-session auth fail (SDK throws 401 while running):
        //      message was consumed via resolveNextMessage() and is
        //      NOT in the queue — nothing would replay without us.
        //
        // Main's send-message handler is the single source of truth
        // for de-duplication: when _queueFrozenForAuth is set, it
        // clears any stale belt-and-suspenders copy before pushing
        // the renderer's authoritative replay. So calling sendMessage
        // here is safe for BOTH scenarios and results in exactly one
        // delivery to Claude.
        //
        // Do NOT "simplify" this to call startSession() — that loses
        // scenario B (mid-session). Do NOT re-add addUserBubble —
        // that visibly duplicates scenario A.
        if (pendingMessage) {
          setStatus('Signed in — continuing your request…');
          // Small delay so the user sees the transition
          await new Promise(r => setTimeout(r, 250));
          bubble.remove(); // remove the "signing in" status bubble
          _lastUserMessage = pendingMessage;
          beginAgentTurn('auth-required-replay');
          merlin.sendMessage(pendingMessage);
        } else {
          setStatus('Signed in to Claude. Ask me anything.');
        }
      } else if (result && result.cancelled) {
        setStatus('Sign-in cancelled. Click the button below to try again.');
        addRetryButton(bubble);
      } else {
        // REGRESSION GUARD (2026-06-30, Rule 6 sweep): route through
        // friendlyErrorPlain — result.error here can be a raw
        // "Claude Code login exited with code N: <node/CLI stderr>" or a raw
        // spawn e.message. The sibling retry-button path already wraps; this
        // parallel path in runAuthRequiredFlow was missed by the v1.31.2 fix.
        const err = (result && result.error) || 'Sign-in failed.';
        setStatus(friendlyErrorPlain(err, 'Claude'));
        addRetryButton(bubble);
      }
    } catch (e) {
      console.error('[auth] triggerClaudeLogin threw:', e);
      // Never append a raw IPC rejection ("Error invoking remote method …") to
      // a chat bubble — friendlyErrorPlain strips it to a plain-English line.
      setStatus(friendlyErrorPlain((e && e.message) ? e.message : 'Sign-in failed.', 'Claude'));
      addRetryButton(bubble);
    } finally {
      _authLoginInFlight = false;
    }
}
if (merlin.onAuthRequired) merlin.onAuthRequired(runAuthRequiredFlow);

// addRetryButton appends a "Sign In to Claude" button to a bubble. Clicking
// it fires the auth-required flow again. Used when the first auto-triggered
// login attempt failed and we want the user to try manually.
function addRetryButton(bubble) {
  if (!bubble || bubble.querySelector('.auth-retry-btn')) return;
  const btn = document.createElement('button');
  btn.className = 'auth-retry-btn';
  btn.textContent = 'Sign in to Claude';
  btn.style.cssText = 'margin-top:12px;padding:8px 20px;border-radius:10px;border:none;background:var(--accent);color:#fff;font-weight:600;font-size:13px;cursor:pointer';
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = 'Opening…';
    if (!merlin.triggerClaudeLogin) return;
    try {
      const result = await merlin.triggerClaudeLogin();
      if (result && result.success && _lastUserMessage) {
        // REGRESSION GUARD (2026-04-14, Codex P1 #1): see the long
        // comment in the onAuthRequired handler above. DO NOT
        // addUserBubble — the original is still in the DOM and we'd
        // visibly duplicate it. sendMessage is still the right replay
        // path; main.js's send-message handler clears the stale
        // belt-and-suspenders queue copy (via the _queueFrozenForAuth
        // check) before pushing, so Claude receives the prompt exactly
        // once.
        bubble.remove();
        beginAgentTurn('auth-retry-button-replay');
        merlin.sendMessage(_lastUserMessage);
      } else if (result && !result.success) {
        btn.disabled = false;
        btn.textContent = 'Sign in to Claude';
      }
    } catch {
      btn.disabled = false;
      btn.textContent = 'Sign in to Claude';
    }
  };
  bubble.appendChild(btn);
}

// ── Engine Status (binary download progress) ─────────────────
// Renders the engine download status into a persistent toast at the bottom
// of the screen. The toast is reused across updates so progress appears to
// "tick" rather than spamming new bubbles. Auto-dismisses 4s after a
// "complete" / "ready" message.
merlin.onEngineStatus((msg) => {
  console.log('[engine]', msg);
  if (!msg) return;
  // Single bottom-center status ticker, updated in place by id. Sticky
  // (duration:0) while work is in flight; on a terminal state it holds 4s
  // then hides. showToast owns the shell/positioning/fade now.
  const terminal = /ready|complete|done|failed/i.test(msg);
  showToast('✦ ' + msg, {
    id: 'engine-toast',
    center: true,
    variant: /failed/i.test(msg) ? 'error' : 'info',
    duration: terminal ? 4000 : 0,
  });
});

// ── Security: bypass attempt toast ──────────────────────────
// Surfaces when the hook or canUseTool blocks an API bypass attempt.
// Tells the user something was blocked without alarming them — it's
// expected behavior when Claude is exploring.
merlin.onBypassAttempt(({ reason }) => {
  // Title + body, warn tone, 7s. textContent-set the body via a temp node so a
  // hostile `reason` can never inject markup (it lands as text, not innerHTML).
  const bodyText = reason || 'An unauthorized action was blocked.';
  const safe = document.createElement('div');
  safe.textContent = bodyText;
  showToast(null, {
    id: 'bypass-toast',
    variant: 'warn',
    duration: 7000,
    html: '<div style="font-weight:600;color:#fbbf24;margin-bottom:4px">✦ Merlin prevented an unsafe action</div><div style="color:rgba(228,228,231,0.8)">' + safe.innerHTML + '</div>',
  });
});

// ── Remote User Messages (from PWA) ─────────────────────────
merlin.onRemoteUserMessage((text) => {
  addUserBubble('📱 ' + text);
});

// ── Post-Crash Reload Toast ────────────────────────────────────
//
// REGRESSION GUARD (2026-04-23, §5/crash-reload):
// When the Electron main process catches a renderer/engine crash and
// reloads the window, `main.js` sends a `post-crash-reload` IPC event
// carrying `{reason, exitCode}`. The toast below is the user-facing
// acknowledgement — "Merlin recovered from a hiccup — your last turn is
// saved." — so the user knows (a) something happened, (b) their work is
// intact. Dismissible, auto-hides after 8s. Shown once per reload — the
// IPC handler only fires once by construction, so no dedupe counter
// needed here. Guard `window.merlin.onPostCrashReload` existence because
// the bridge may not yet be wired in preload during rollout (Cluster-L
// coordination pending).
if (window.merlin && typeof window.merlin.onPostCrashReload === 'function') {
  window.merlin.onPostCrashReload((payload) => {
    try {
      // REGRESSION GUARD (2026-04-23, Rule 6 review gate):
      // Electron's render-process-gone `details.reason` is a raw string from
      // Chromium and must NEVER land in `innerHTML` verbatim — `.slice(0, N)`
      // on a raw value is the exact anti-pattern Rule 6 prohibits. Map the
      // known enum values to plain-English labels via a static lookup; drop
      // the hint entirely for anything unrecognized. (The consolidation onto
      // showToast preserves this: only the STATIC label ever reaches innerHTML,
      // never rawReason.)
      const CRASH_REASON_LABELS = {
        'crashed': 'the app crashed',
        'oom': 'it ran out of memory',
        'killed': 'the system stopped it',
        'abnormal-exit': 'it shut down unexpectedly',
        'launch-failed': 'it failed to start',
        'integrity-failure': 'a file was corrupted',
      };
      const rawReason = payload && typeof payload === 'object' && typeof payload.reason === 'string' ? payload.reason : '';
      const reasonLabel = Object.prototype.hasOwnProperty.call(CRASH_REASON_LABELS, rawReason) ? CRASH_REASON_LABELS[rawReason] : '';
      const hintHtml = reasonLabel
        ? `<div style="color:rgba(228,228,231,0.55);font-size:11px;margin-top:4px">(${reasonLabel})</div>`
        : '';
      const html = `
        <div style="display:flex;align-items:flex-start;gap:10px">
        <span style="font-size:16px;color:#22c55e;flex-shrink:0">✓</span>
        <div style="flex:1" id="post-crash-toast-body">
          <div style="font-weight:600;margin-bottom:2px;color:#22c55e">Merlin recovered from a hiccup</div>
          <div style="color:rgba(228,228,231,0.85)">Your last turn is saved.</div>${hintHtml}
        </div>
        <button id="post-crash-toast-close" style="background:transparent;border:none;color:rgba(228,228,231,0.5);cursor:pointer;font-size:16px;padding:0;line-height:1;flex-shrink:0">×</button>
        </div>
      `;
      const { el, hide } = showToast(null, { id: 'post-crash-toast', variant: 'success', duration: 8000, html });
      const closeBtn = el.querySelector('#post-crash-toast-close');
      if (closeBtn) closeBtn.addEventListener('click', hide);
    } catch {}
  });
}

// ── MCP Progress Pills (Cluster-F payload) ──────────────────────
//
// REGRESSION GUARD (2026-04-23, §3.6, Cluster-M wiring):
// Cluster-F emits per-tool progress via `window.merlin.onMcpProgress`
// with payload `{channel, ts, tool, scrapeId, url, stage, label, pct,
// detail?, errorCode?}`. Onboarding's brand_scrape step was previously
// silent for 60-90s while Puppeteer crawled — paying users saw the
// chat stall on "Now let me dig into the brand itself…" with no
// heartbeat. The pill below is keyed by `scrapeId` so concurrent
// scrapes (batch onboarding of multiple brands) each get their own
// row; updates coalesce through `requestAnimationFrame` so a chatty
// engine (10+ events/sec during render-wait) can't pin the main
// thread. Stages other than 'brand_scrape' are ignored — if a future
// tool wants a pill it must add an explicit case here, never auto-
// surface unknown tools (would leak internal step names to end users).
//
// Lifecycle: first `start` event creates the pill. `progress` events
// update label/pct. `done` holds the pill for 800ms then removes.
// `error` holds for 2500ms (longer so users can read) then removes.
// All DOM writes batched in a single rAF tick per flush.
const _mcpProgressPills = new Map(); // scrapeId → {el, labelEl, barEl, pendingUpdate, removeTimer}
let _mcpProgressRafScheduled = false;
const _mcpProgressFlushQueue = new Set(); // scrapeIds with pending updates

function _ensureMcpProgressContainer() {
  let host = document.getElementById('mcp-progress-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'mcp-progress-host';
    host.style.cssText = 'position:fixed;top:60px;right:20px;display:flex;flex-direction:column;gap:8px;z-index:9998;pointer-events:none;max-width:320px';
    document.body.appendChild(host);
  }
  return host;
}

function _scheduleMcpProgressFlush() {
  if (_mcpProgressRafScheduled) return;
  _mcpProgressRafScheduled = true;
  requestAnimationFrame(() => {
    _mcpProgressRafScheduled = false;
    for (const scrapeId of _mcpProgressFlushQueue) {
      const pill = _mcpProgressPills.get(scrapeId);
      if (!pill || !pill.pendingUpdate) continue;
      const { label, pct } = pill.pendingUpdate;
      if (pill.labelEl && typeof label === 'string') pill.labelEl.textContent = label;
      if (pill.barEl && typeof pct === 'number') {
        const clamped = Math.max(0, Math.min(100, pct));
        pill.barEl.style.width = `${clamped}%`;
      }
      pill.pendingUpdate = null;
    }
    _mcpProgressFlushQueue.clear();
  });
}

function _createMcpProgressPill(scrapeId, initialLabel) {
  const host = _ensureMcpProgressContainer();
  const el = document.createElement('div');
  el.className = 'mcp-progress-pill';
  el.style.cssText = 'pointer-events:auto;padding:10px 14px;background:rgba(20,20,24,0.96);border:1px solid rgba(168,85,247,0.4);border-radius:12px;color:#e4e4e7;font-size:12px;line-height:1.4;box-shadow:0 8px 32px rgba(0,0,0,0.5);backdrop-filter:blur(12px);opacity:0;transform:translateY(-6px);transition:all .3s ease';
  el.innerHTML = `
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
      <span style="color:#a855f7;font-size:14px">✦</span>
      <span class="mcp-progress-label" style="color:rgba(228,228,231,0.92);font-weight:500"></span>
    </div>
    <div style="height:3px;background:rgba(168,85,247,0.15);border-radius:2px;overflow:hidden">
      <div class="mcp-progress-bar" style="height:100%;width:0%;background:#a855f7;transition:width .3s ease"></div>
    </div>
  `;
  const labelEl = el.querySelector('.mcp-progress-label');
  const barEl = el.querySelector('.mcp-progress-bar');
  if (labelEl) labelEl.textContent = initialLabel || 'Working…';
  host.appendChild(el);
  requestAnimationFrame(() => {
    el.style.opacity = '1';
    el.style.transform = 'translateY(0)';
  });
  const pill = { el, labelEl, barEl, pendingUpdate: null, removeTimer: null };
  _mcpProgressPills.set(scrapeId, pill);
  return pill;
}

function _removeMcpProgressPill(scrapeId, holdMs) {
  const pill = _mcpProgressPills.get(scrapeId);
  if (!pill) return;
  if (pill.removeTimer) clearTimeout(pill.removeTimer);
  pill.removeTimer = setTimeout(() => {
    if (!pill.el) return;
    pill.el.style.opacity = '0';
    pill.el.style.transform = 'translateY(-6px)';
    setTimeout(() => {
      if (pill.el && pill.el.parentNode) pill.el.parentNode.removeChild(pill.el);
      _mcpProgressPills.delete(scrapeId);
      _mcpProgressFlushQueue.delete(scrapeId);
    }, 300);
  }, holdMs);
}

if (window.merlin && typeof window.merlin.onMcpProgress === 'function') {
  window.merlin.onMcpProgress((payload) => {
    try {
      if (!payload || typeof payload !== 'object') return;
      if (payload.tool !== 'brand_scrape') return;
      const scrapeId = payload.scrapeId || payload.url || 'brand_scrape';
      const stage = payload.stage;
      if (stage === 'start') {
        if (!_mcpProgressPills.has(scrapeId)) {
          _createMcpProgressPill(scrapeId, payload.label || 'Reading brand site…');
        }
        return;
      }
      if (stage === 'done') {
        const pill = _mcpProgressPills.get(scrapeId);
        if (pill) {
          pill.pendingUpdate = { label: payload.label || 'Brand read.', pct: 100 };
          _mcpProgressFlushQueue.add(scrapeId);
          _scheduleMcpProgressFlush();
        }
        _removeMcpProgressPill(scrapeId, 800);
        return;
      }
      if (stage === 'error') {
        const pill = _mcpProgressPills.get(scrapeId);
        if (pill) {
          const msg = friendlyError(payload.label || payload.detail || payload.errorCode || 'Scrape failed', 'brand scrape');
          pill.pendingUpdate = { label: msg, pct: 100 };
          if (pill.barEl) pill.barEl.style.background = '#ef4444';
          if (pill.el) pill.el.style.borderColor = 'rgba(239,68,68,0.4)';
          _mcpProgressFlushQueue.add(scrapeId);
          _scheduleMcpProgressFlush();
        }
        _removeMcpProgressPill(scrapeId, 2500);
        return;
      }
      // progress / in-flight — coalesce through rAF
      let pill = _mcpProgressPills.get(scrapeId);
      if (!pill) pill = _createMcpProgressPill(scrapeId, payload.label || 'Reading brand site…');
      pill.pendingUpdate = { label: payload.label, pct: payload.pct };
      _mcpProgressFlushQueue.add(scrapeId);
      _scheduleMcpProgressFlush();
    } catch {}
  });
}

// ── Mobile QR ───────────────────────────────────────────────
function paintQrPayload(img, url, note, payload) {
  img.src = payload.qrDataUri;
  url.textContent = payload.pwaUrl;
  // Surface the fallback so a phone on cellular doesn't silently get a LAN
  // URL that only works on the same WiFi.
  if (payload.mode === 'lan') {
    // payload.relayError is a boolean marker (Rule 6 — never a raw exception).
    note.textContent = 'Roaming unavailable right now — connect on the same Wi-Fi.';
    note.classList.remove('hidden');
  } else {
    note.textContent = '';
    note.classList.add('hidden');
  }
}

document.getElementById('mobile-btn').addEventListener('click', async () => {
  const modal = document.getElementById('qr-modal');
  const img = document.getElementById('qr-image');
  const url = document.getElementById('qr-url');
  const note = document.getElementById('qr-mode-note');
  // Main pre-warms the QR at app start, so the IPC almost always returns a
  // cached payload in <5ms. Race that against a 60ms timer: if the cache is
  // warm we paint *before* showing the modal (no broken-image flash); if
  // it's cold we open the modal with a placeholder so the button still
  // feels responsive while the relay handshake completes.
  const ipc = merlin.getMobileQR();
  const fast = await Promise.race([
    ipc.then(p => ({ ok: true, payload: p }), e => ({ ok: false, err: e })),
    new Promise(resolve => setTimeout(() => resolve(null), 60)),
  ]);
  if (fast && fast.ok) {
    paintQrPayload(img, url, note, fast.payload);
    modal.classList.remove('hidden');
    return;
  }
  // Cold path — show neutral placeholder, then paint when IPC settles.
  // Either the 60ms timer beat the IPC (fast === null) or the IPC settled
  // with an error (fast.ok === false) and we surface it via catch.
  img.removeAttribute('src');
  url.textContent = 'Generating pairing QR…';
  note.textContent = '';
  note.classList.add('hidden');
  modal.classList.remove('hidden');
  try {
    if (fast && !fast.ok) throw fast.err;
    const payload = await ipc;
    paintQrPayload(img, url, note, payload);
  } catch (err) {
    // Rule 6: raw IPC errors must pass through friendlyErrorPlain before
    // surfacing to the user. `err.message` can carry Go stack traces or relay
    // details, and this textContent sink can't render [[chip:...]] sentinels.
    url.textContent = friendlyErrorPlain(String(err && err.message || err), 'Mobile');
  }
});

document.getElementById('qr-close').addEventListener('click', () => {
  document.getElementById('qr-modal').classList.add('hidden');
});

document.getElementById('qr-modal').addEventListener('click', (e) => {
  if (e.target.id === 'qr-modal') {
    document.getElementById('qr-modal').classList.add('hidden');
  }
});

// Escape closes the QR modal, matching every other overlay's keyboard
// affordance (wisdom, previews, archive). Visibility-gated so the handler
// is inert while the modal is hidden; mirrors wisdomEscHandler's style.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const modal = document.getElementById('qr-modal');
  if (!modal || modal.classList.contains('hidden')) return;
  e.preventDefault();
  modal.classList.add('hidden');
});

// ── Magic Panel ─────────────────────────────────────────────
// Display names for the brand/platform tiles. Naive capitalize()
// mangles "Tiktok", "Linkedin", "Elevenlabs", "Heygen" — use the
// canonical brand casing instead. Falls back to capitalize() for
// platforms not listed here.
const PLATFORM_DISPLAY_NAMES = {
  meta: 'Meta', tiktok: 'TikTok', google: 'Google Ads', amazon: 'Amazon',
  reddit: 'Reddit', linkedin: 'LinkedIn', shopify: 'Shopify', etsy: 'Etsy',
  klaviyo: 'Klaviyo', pinterest: 'Pinterest', snapchat: 'Snapchat',
  twitter: 'X', slack: 'Slack', discord: 'Discord', stripe: 'Stripe',
  fal: 'fal.ai', elevenlabs: 'ElevenLabs', heygen: 'HeyGen', arcads: 'Arcads',
  foreplay: 'Foreplay',
  applovin: 'AppLovin', postscript: 'Postscript',
  triplewhale: 'Triple Whale',
  openai_ads: 'OpenAI Ads', unity_ads: 'Unity Ads',
  rokt: 'Rokt',
  rakuten: 'Rakuten Advertising',
  impact: 'impact.com',
  clarity: 'Microsoft Clarity',
  posthog: 'PostHog',
  alia: 'Alia Popups',
  yotpo: 'Yotpo', sesami: 'Sesami', faire: 'Faire', quickbooks: 'QuickBooks',
  shopify_payments: 'Shopify Payments', shipstation: 'ShipStation',
  loop_returns: 'Loop Returns', cin7: 'Cin7', gorgias: 'Gorgias',
};
function platformDisplayName(platform) {
  if (!platform) return '';
  if (PLATFORM_DISPLAY_NAMES[platform]) return PLATFORM_DISPLAY_NAMES[platform];
  return platform.charAt(0).toUpperCase() + platform.slice(1);
}

// ── Vertical Profiles (mirrors autocmo-core/vertical.go) ────────
// Canonical business-category registry. The Go binary's vertical.go is the
// single source of truth — every field/key here must match it exactly so
// the setup flow, dashboard defaults, and renderer stay in sync. When you
// add or rename a vertical: edit vertical.go first, then mirror the change
// here. Keep this in JS (rather than IPC'ing into the binary on every
// render) because context menus, tile filters, and offering-noun lookups
// all fire on user events — a 100-500ms binary roundtrip per event would
// be visibly sluggish.
//
// The visual-creative tools (fal/elevenlabs/heygen/arcads) and social
// plumbing (slack/discord) are applicable to every vertical that runs
// ads, so we append them from BASE_CREATIVE_TOOLS instead of re-listing
// in each row. Previously these were missing from SaaS / local and
// caused otherwise-connected tiles to hide.
const BASE_CREATIVE_TOOLS = ['fal','elevenlabs','heygen','arcads','slack','discord'];
const VERTICAL_PROFILES = {
  ecommerce: {
    key: 'ecommerce',
    label: 'eCommerce',
    offeringNoun: 'product',
    offeringNounPlural: 'products',
    audienceNoun: 'customers',
    primaryKPI: 'revenue',
    defaultRevenueConnector: 'shopify',
    hasShoppableCatalog: true,
    integrations: ['meta','tiktok','shopify','stripe','klaviyo','mailchimp','postscript','google','pinterest','amazon','reddit','etsy','snapchat','twitter','linkedin','openai_ads','unity_ads','triplewhale','rokt', 'rakuten', 'impact', 'clarity', 'posthog', 'alia', 'yotpo', 'sesami', 'faire', 'quickbooks', 'shopify_payments', 'shipstation', 'loop_returns', 'cin7', 'gorgias', ...BASE_CREATIVE_TOOLS],
  },
  saas: {
    key: 'saas',
    label: 'SaaS',
    offeringNoun: 'plan',
    offeringNounPlural: 'plans',
    audienceNoun: 'users',
    primaryKPI: 'MRR',
    defaultRevenueConnector: 'stripe',
    hasShoppableCatalog: false,
    integrations: ['meta','google','linkedin','stripe','klaviyo','mailchimp','reddit','twitter','openai_ads','unity_ads', 'clarity', 'posthog', 'alia', ...BASE_CREATIVE_TOOLS],
  },
  games: {
    key: 'games',
    label: 'Games',
    offeringNoun: 'title',
    offeringNounPlural: 'titles',
    audienceNoun: 'players',
    primaryKPI: 'installs',
    defaultRevenueConnector: 'stripe',
    hasShoppableCatalog: false,
    integrations: ['meta','tiktok','google','applovin','stripe','reddit','snapchat','twitter','openai_ads','unity_ads', 'clarity', 'posthog', 'alia', ...BASE_CREATIVE_TOOLS],
  },
  creator: {
    key: 'creator',
    label: 'Creator',
    offeringNoun: 'course',
    offeringNounPlural: 'courses',
    audienceNoun: 'students',
    primaryKPI: 'enrollments',
    defaultRevenueConnector: 'stripe',
    hasShoppableCatalog: false,
    integrations: ['meta','tiktok','google','twitter','reddit','klaviyo','mailchimp','postscript','stripe','openai_ads','unity_ads', 'clarity', 'posthog', 'alia', ...BASE_CREATIVE_TOOLS],
  },
  local: {
    key: 'local',
    label: 'Local Services',
    offeringNoun: 'service',
    offeringNounPlural: 'services',
    audienceNoun: 'clients',
    primaryKPI: 'leads',
    defaultRevenueConnector: '',
    hasShoppableCatalog: false,
    integrations: ['meta','google','reddit','openai_ads','unity_ads', 'clarity', 'posthog', 'alia', ...BASE_CREATIVE_TOOLS],
  },
  agency: {
    key: 'agency',
    label: 'Agency',
    offeringNoun: 'engagement',
    offeringNounPlural: 'engagements',
    audienceNoun: 'clients',
    primaryKPI: 'qualified leads',
    defaultRevenueConnector: 'stripe',
    hasShoppableCatalog: false,
    integrations: ['linkedin','meta','google','twitter','reddit','stripe','klaviyo','mailchimp','openai_ads','unity_ads', 'clarity', 'posthog', 'alia', ...BASE_CREATIVE_TOOLS],
  },
  b2b: {
    key: 'b2b',
    label: 'B2B',
    offeringNoun: 'solution',
    offeringNounPlural: 'solutions',
    audienceNoun: 'accounts',
    primaryKPI: 'pipeline',
    defaultRevenueConnector: 'stripe',
    hasShoppableCatalog: false,
    integrations: ['linkedin','google','meta','twitter','reddit','stripe','openai_ads','unity_ads', 'clarity', 'posthog', 'alia', ...BASE_CREATIVE_TOOLS],
  },
};

// Fallback profile for brands with an unrecognized or empty vertical.
// Never special-cases as ecommerce — if we don't know, we don't assume
// the user has products to push, which would surface Shopify/Etsy
// tiles to a SaaS owner.
const UNKNOWN_VERTICAL_PROFILE = {
  key: '',
  label: 'Unspecified',
  offeringNoun: 'offering',
  offeringNounPlural: 'offerings',
  audienceNoun: 'customers',
  primaryKPI: 'revenue',
  defaultRevenueConnector: '',
  hasShoppableCatalog: false,
  // When vertical is unknown we show every tile — better to reveal than
  // hide, because a mis-detected vertical shouldn't amputate the UI.
  integrations: null,
};

// Alias table — free-form user input → canonical key. Matches the
// NormalizeVertical function in autocmo-core/vertical.go. Keep the
// two in sync when adding verticals. "ecom" is the most common legacy
// alias in existing brand.md files; map it to the canonical "ecommerce".
const VERTICAL_ALIASES = {
  'ecom': 'ecommerce',
  'e-com': 'ecommerce',
  'e-commerce': 'ecommerce',
  'dtc': 'ecommerce',
  'd2c': 'ecommerce',
  'shopify': 'ecommerce',
  'retail': 'ecommerce',
  'apparel': 'ecommerce',
  'fashion': 'ecommerce',
  'skincare': 'ecommerce',
  'beauty': 'ecommerce',
  'cpg': 'ecommerce',
  'software': 'saas',
  'platform': 'saas',
  'game': 'games',
  'gaming': 'games',
  'info-product': 'creator',
  'course': 'creator',
  'coach': 'creator',
  'coaching': 'creator',
  'newsletter': 'creator',
  'services': 'local',
  'service': 'local',
  'consultancy': 'agency',
  'consultant': 'agency',
  'enterprise': 'b2b',
  'b-to-b': 'b2b',
};

function normalizeVertical(raw) {
  if (!raw) return '';
  const lower = String(raw).trim().toLowerCase();
  if (!lower) return '';
  if (VERTICAL_PROFILES[lower]) return lower;
  if (VERTICAL_ALIASES[lower]) return VERTICAL_ALIASES[lower];
  // Substring match for compound inputs ("game studio", "marketing agency").
  if (/\bb2b\b|business-to-business|enterprise/.test(lower)) return 'b2b';
  if (/\bgame/.test(lower)) return 'games';
  if (/agency|consultancy|studio/.test(lower)) return 'agency';
  if (/ecom|shopify|apparel|skincare|cpg|online store|retail/.test(lower)) return 'ecommerce';
  if (/saas|software|platform/.test(lower)) return 'saas';
  if (/creator|course|coach|newsletter|info.?product/.test(lower)) return 'creator';
  if (/local|service|plumber|dentist|clinic|hvac/.test(lower)) return 'local';
  return '';
}

function getVerticalProfile(raw) {
  const key = normalizeVertical(raw);
  return VERTICAL_PROFILES[key] || UNKNOWN_VERTICAL_PROFILE;
}

// currentVerticalProfile — module-level cache, refreshed on brand change.
// Kept in sync by updateVertical(). Consumers (kill dialog, tile filter,
// prompt bubbles) read from here instead of re-normalizing every time.
let currentVerticalProfile = UNKNOWN_VERTICAL_PROFILE;

// bootReads (optional): the shared { brands, state } promises from
// bootSnapshot(). ONLY the startup chain passes this; every other caller
// (turn-end refresh, brand-activated, magic-panel open) omits it so the
// dropdown rebuilds from live data.
async function loadBrands(bootReads) {
  try {
    const brands = await (bootReads?.brands ?? merlin.getBrands());
    const select = document.getElementById('brand-select');
    const state = await (bootReads?.state ?? merlin.loadState());
    select.innerHTML = '';
    const addBrandOption = () => {
      const addOpt = document.createElement('option');
      addOpt.value = '__add__';
      addOpt.textContent = '+ New brand';
      select.appendChild(addOpt);
    };
    if (!brands || brands.length === 0) {
      // REGRESSION GUARD (2026-05-10, BUG-F010): fresh-user state.
      // Pre-fix, the dropdown showed "No brand" as the default option,
      // which confused first-time users into thinking the app was
      // misconfigured. Replace the placeholder with an inline
      // "Set up your first brand →" chip option that, when chosen,
      // routes through the same setup flow as the "+ New Brand"
      // option. The dropdown shape is preserved so existing layout +
      // change-event wiring stay intact; only the affordance copy
      // changes for the empty case.
      const setupOpt = document.createElement('option');
      setupOpt.value = '__add__';
      setupOpt.textContent = 'Set up your first brand →';
      setupOpt.dataset.freshUser = 'true';
      select.appendChild(setupOpt);
      select.value = '__add__';
      select.dataset.lastValue = '';
      updateVertical('');
      updateBrandSwitcherLabel();
      return;
    }
    const savedBrand = state?.activeBrand || '';
    let selectedBrand = brands[0];
    let matched = false;
    brands.forEach((b) => {
      const opt = document.createElement('option');
      opt.value = b.name;
      opt.textContent = b.displayName || b.name;
      if (b.name === savedBrand) { opt.selected = true; selectedBrand = b; matched = true; }
      select.appendChild(opt);
    });
    addBrandOption();

    // REGRESSION GUARD (2026-05-10, BUG-F010): when brands exist but
    // none match the saved active-brand state, auto-select the first.
    // Pre-fix, an unmatched savedBrand could leave the select with the
    // "+ New Brand" option (last in DOM) eligible as the default,
    // which would auto-trigger startBrandSetupConversation on the
    // next change event. Explicit selection eliminates that ambiguity.
    if (!matched) {
      const firstOpt = select.querySelector('option');
      if (firstOpt) firstOpt.selected = true;
      selectedBrand = brands[0];
    }
    select.dataset.lastValue = selectedBrand?.name || brands[0]?.name || '';
    if (selectedBrand?.vertical) updateVertical(selectedBrand.vertical);
    updateBrandSwitcherLabel();
  } catch (err) { console.warn('[brands]', err); }
}

function updateVertical(vertical) {
  const tag = document.getElementById('vertical-tag');
  const tiles = document.querySelectorAll('.magic-tile');
  const profile = getVerticalProfile(vertical);
  currentVerticalProfile = profile;

  if (tag) {
    // Read-only status pill: confirms what Merlin inferred at onboarding so
    // the user knows the tailoring is in effect. No click affordance — the
    // vertical follows the active brand. To re-classify, edit brand.md or
    // re-run /merlin setup for that brand.
    if (profile.key) {
      tag.textContent = profile.label;
      tag.title = `Category: ${profile.label} (set during setup)`;
      tag.style.display = '';
    } else if (vertical) {
      tag.textContent = vertical;
      tag.title = 'Category: unrecognized — re-run /merlin to re-classify';
      tag.style.display = '';
    } else {
      // Hide the chip entirely until onboarding writes a vertical.
      tag.textContent = '';
      tag.title = '';
      tag.style.display = 'none';
    }
    tag.style.cursor = 'default';
  }

  // Tile filter: only hide tiles when we recognize the vertical. Unknown
  // vertical → show everything (user hasn't picked yet, don't amputate
  // the UI based on a guess).
  //
  // REGRESSION GUARD (2026-06-19): data-scope="universal" tiles are NEVER
  // vertical-filtered. They are tools that apply to every brand regardless
  // of vertical — creative generation (fal/elevenlabs/heygen/arcads),
  // cross-brand intelligence (foreplay/trendtrack), and notification
  // channels (slack/discord). Previously a universal tile only survived the
  // filter by being duplicated into a vertical's integrations list (via
  // BASE_CREATIVE_TOOLS). foreplay + trendtrack were never added to that
  // spread, so on every RECOGNIZED vertical (ecommerce/saas/...) they got
  // display:none and silently vanished — they only showed for brands whose
  // vertical was unknown (the integrations:null branch below). Scoping the
  // filter to brand tiles fixes the class of bug, not just the two symptoms.
  // Guarded by app/magic-tiles.test.js.
  if (profile.integrations) {
    tiles.forEach(tile => {
      if (tile.dataset.scope === 'universal') { tile.style.display = ''; return; }
      tile.style.display = profile.integrations.includes(tile.dataset.platform) ? '' : 'none';
    });
  } else {
    tiles.forEach(t => { t.style.display = ''; });
  }
}

// Monotonic ticket for renderer-initiated brand switches. Only the change
// handler below bumps it, so comparing a captured ticket against the current
// value answers exactly one question: "did the user start another switch while
// mine was in flight?" See the superseded branch for why the main process's
// own coalescer sequence cannot answer that.
let _brandSwitchSeq = 0;

document.getElementById('brand-select').addEventListener('change', async (e) => {
  // Handle "+ New Brand" option
  if (e.target.value === '__add__') {
    // Reset to previous selection
    e.target.value = e.target.dataset.lastValue || '';
    startBrandSetupConversation();
    return;
  }

  const newBrand = e.target.value;
  const prevBrand = e.target.dataset.lastValue || '';
  // Renderer-side switch ticket. The main process's coalescer bumps its own
  // sequence on EVERY switch-brand call, including ones this handler did not
  // start (the failure-recovery re-switch below, brand_activate, etc.), so a
  // `superseded` reply does NOT by itself prove a newer USER click exists.
  // This ticket lets the superseded branch tell the two apart.
  const mySwitchSeq = ++_brandSwitchSeq;
  // Do NOT update lastValue until we know the swap succeeded. Previously we
  // wrote newBrand here eagerly — on IPC rejection or a `success: false`
  // response, the dropdown was reverted to prevBrand but lastValue had
  // already advanced, so the NEXT change event computed the wrong prevBrand
  // and the rollback-on-failure logic revert-to-prevBrand reverted to a
  // brand the user was never actually working in. Symptom: "— now working
  // in BrightCo —" divider sticks around after a failed switch to AcmeLabs.

  // Brand context swap — the main process aborts the current SDK turn,
  // resumes the target brand's SDK session by ID, and returns that brand's
  // bubble log. We repaint the chat synchronously so the switch feels
  // immediate; the new SDK session boots in the background. Never inferred
  // from conversation content — only this explicit dropdown change fires.
  //
  // §4.8: optimistic preseed — drop a placeholder bubble BEFORE awaiting
  // the IPC so the chat doesn't freeze on the prior brand's transcript
  // for the 150-450ms the swap takes. paintBrandThread below wipes it.
  let preseedPlaceholder = null;
  let stillSwitchingTimer = null;
  if (newBrand && prevBrand !== newBrand) {
    const preseedLabel = (() => {
      try {
        const opt = e.target.querySelector(`option[value="${CSS.escape(newBrand)}"]`);
        return opt?.textContent?.trim() || newBrand;
      } catch { return newBrand; }
    })();
    preseedPlaceholder = preseedBrandSwitch(preseedLabel);
    // Honest progress: a switch can legitimately take seconds when the main
    // process is unwinding a busy turn or waiting out a prior session boot
    // (it now queues with last-click-wins instead of failing with "try
    // again"). Past the snappy window, say so instead of leaving a
    // placeholder that reads as dead.
    stillSwitchingTimer = setTimeout(() => {
      if (preseedPlaceholder && preseedPlaceholder.isConnected) {
        preseedPlaceholder.textContent = `Still switching to ${preseedLabel}, wrapping up the last task…`;
      }
    }, 800);
  }
  let swapResult = null;
  if (newBrand) {
    try {
      swapResult = await merlin.switchBrand(newBrand);
    } catch (err) {
      console.warn('[switch-brand]', err);
    }
  }
  if (stillSwitchingTimer) clearTimeout(stillSwitchingTimer);

  // A newer brand click superseded this one while it was queued in the main
  // process. The newer click's handler owns the UI (its own preseed already
  // replaced ours): touch nothing, revert nothing, no toast.
  //
  // REGRESSION GUARD (2026-07-23, brand-switch-stuck-on-previous): "touch
  // nothing" is only correct when a newer switch from THIS handler is actually
  // pending. The main process bumps its coalescer sequence on every
  // switch-brand call, including ones no user click produced, so a superseded
  // reply can arrive with nothing newer behind it. Returning early there left
  // sel.value advanced ("B") while the live session stayed on prevBrand ("A"),
  // and since the takeover's re-click guard compares against the confirmed
  // brand, an unreconciled value would keep the UI lying about which brand is
  // live. Reconcile instead: put the value back on the confirmed brand and
  // repaint that brand's thread so the chat never keeps a dead
  // "Switching to B..." placeholder. No toast: nothing failed from the user's
  // point of view, and their next click now works.
  if (swapResult && swapResult.superseded) {
    if (mySwitchSeq === _brandSwitchSeq) {
      e.target.value = prevBrand || '';
      updateBrandSwitcherLabel();
      if (preseedPlaceholder && prevBrand) {
        try {
          const restored = await merlin.switchBrand(prevBrand);
          if (restored && restored.success) paintBrandThread(restored.bubbles);
        } catch {}
      }
    }
    return;
  }

  if (swapResult && swapResult.success) {
    e.target.dataset.lastValue = newBrand || '';
    updateBrandSwitcherLabel();
    paintBrandThread(swapResult.bubbles);
    // Only show the divider if we actually switched between distinct
    // brands — selecting the same brand again shouldn't pollute the chat.
    if (prevBrand && prevBrand !== newBrand) {
      const label = (() => {
        try {
          const opt = e.target.querySelector(`option[value="${CSS.escape(newBrand)}"]`);
          return opt?.textContent?.trim() || newBrand;
        } catch { return newBrand; }
      })();
      renderBrandDivider(label);
    }
  } else {
    // Swap either rejected (IPC threw) or returned { success: false }.
    // In both cases the UI must revert to prevBrand so the dropdown matches
    // the brand whose SDK session is still live. Without the revert on a
    // thrown swap, the dropdown would advertise the new brand while the
    // session kept running as the old one.
    if (swapResult && !swapResult.success) {
      console.warn('[switch-brand] failed:', swapResult.error);
    }
    if (prevBrand) e.target.value = prevBrand;
    // lastValue already matches prevBrand (we didn't advance it above), so
    // no rollback needed here. Re-sync the brand-switcher button label so it
    // reverts to prevBrand too (the optimistic tile-swap label showed the
    // new brand; setting .value above fires no change event) — Gitar #279.
    updateBrandSwitcherLabel();
    // The optimistic preseed wiped the chat and left "Switching to X…" as
    // the last visible message. Repaint the previous brand's thread: the
    // main process is still on prevBrand, so switch-brand's same-brand
    // no-op path returns its bubbles without restarting anything. If even
    // that fails, replace the placeholder with an honest error line so the
    // chat never reads as wiped with no explanation.
    if (preseedPlaceholder) {
      let recovered = null;
      if (prevBrand) {
        try { recovered = await merlin.switchBrand(prevBrand); } catch {}
      }
      if (recovered && recovered.success) {
        paintBrandThread(recovered.bubbles);
      } else if (preseedPlaceholder.isConnected) {
        preseedPlaceholder.style.fontStyle = 'normal';
        preseedPlaceholder.textContent = "Couldn't switch brands. Pick a brand to try again.";
      }
      const prevLabel = (() => {
        try {
          const opt = e.target.querySelector(`option[value="${CSS.escape(prevBrand)}"]`);
          return opt?.textContent?.trim() || prevBrand;
        } catch { return prevBrand; }
      })();
      showToast(
        prevBrand
          ? `Couldn't switch brands. You're still on ${prevLabel}.`
          : "Couldn't switch brands. Try again.",
        { kind: 'error' },
      );
    }
    return;
  }

  // Update peripheral UI (vertical, connections, spells, perf) for the new brand.
  merlin.getBrands().then((brands) => {
    const brand = brands.find(b => b.name === newBrand);
    if (brand?.vertical) updateVertical(brand.vertical);
    else updateVertical('');
  }).catch((err) => { console.warn('[brands]', err); });
  loadConnections();
  loadSpells();
  const activePeriod = document.querySelector('.perf-period-btn.active')?.dataset.days || '7';
  const cached = perfState.cache[newBrand]?.[parseInt(activePeriod)];
  if (cached) renderPerfBar(cached);
  else renderPerfBarSkeleton();
  loadPerfBar(parseInt(activePeriod), newBrand);
  // Keep Truesight in step with the active brand: reload it if open, else warm
  // the cache so the next open is instant for the brand just switched to.
  const tsPanel = document.getElementById('truesight-panel');
  if (tsPanel && !tsPanel.classList.contains('hidden')) loadTruesightData();
  else prefetchTruesight();
  // Warm every report window + live ads for the new brand in the background
  // (staleness-gated, aborts if the user switches again mid-warm).
  warmBrandData(newBrand);
});

// add-brand-btn moved into brand dropdown as "+ New Brand" option

function startBrandSetupConversation(prompt = 'Set up a new brand for me') {
  addUserBubble(prompt);
  beginAgentTurn('brand-setup');
  merlin.sendMessage(prompt);
}

function getActiveBrandSelection() {
  const value = document.getElementById('brand-select')?.value || '';
  return value && value !== '__add__' ? value : '';
}

// ── Brand switcher takeover (button + full-window tile grid) ────────────
// Replaces the cramped dropdown. Tiles drive the swap through the hidden
// #brand-select (reusing its proven change-handler), so a tile click is a
// 1-click instant swap. "+ New Brand" opens a Name/URL form whose Add activates
// the brand instantly and runs ALL ingestion async (zero friction / zero wait).
function brandInitials(name) {
  const s = String(name || '').trim();
  if (!s) return '?';
  const parts = s.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return s.slice(0, 2).toUpperCase();
}

function updateBrandSwitcherLabel() {
  const label = document.getElementById('brand-switcher-label');
  if (!label) return;
  const sel = document.getElementById('brand-select');
  const active = getActiveBrandSelection();
  if (!active) { label.textContent = 'Set up a brand'; return; }
  let text = active;
  try {
    const opt = sel && sel.querySelector(`option[value="${CSS.escape(active)}"]`);
    if (opt && opt.textContent) text = opt.textContent.trim();
  } catch {}
  label.textContent = text;
}

// ── Shared takeover enter/exit motion ───────────────────────────────────
// The six full-window surfaces (brand switcher, Wisdom, Palantir, Truesight,
// Archive, Magic) used to pop in/out via a bare `.hidden` (display:none)
// toggle with no motion. openTakeover / closeTakeover add the `.takeover-anim`
// opacity+scale transition (style.css) and gate the `.open` flip on a double
// rAF so the browser paints the resting (hidden) frame before the transition
// runs. Callers still own their own data-load / focus / closeOtherOverlays
// logic; these helpers ONLY wrap the visibility toggle.
//
// The Magic panel is the exception: it carries an authored translateX slide in
// CSS (`.magic-panel:not(.hidden)` sets translateX(0)), defeated by
// display:none. Removing `.hidden` alone jumps it to translateX(0) with no
// transition (no rendered start frame). openMagicSlide / closeMagicSlide force
// a translateX(100%) start frame via an inline transform, then clear it on the
// next frame so the authored CSS transition has a value to animate FROM.
function openTakeover(el) {
  if (!el) return;
  // Cancel any still-pending close: its 260ms fallback timer (or a late
  // transitionend) would re-hide the freshly opened panel on a fast
  // close-then-reopen.
  if (el._takeoverCloseTimer) { clearTimeout(el._takeoverCloseTimer); el._takeoverCloseTimer = null; }
  if (el._takeoverCloseDone) { el.removeEventListener('transitionend', el._takeoverCloseDone); el._takeoverCloseDone = null; }
  el.classList.add('takeover-anim');
  el.classList.remove('hidden');
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('open')));
}
function closeTakeover(el) {
  if (!el) return;
  el.classList.remove('open');
  // Replace any pending close cleanly (double-close is a no-op, not a leak).
  if (el._takeoverCloseTimer) clearTimeout(el._takeoverCloseTimer);
  if (el._takeoverCloseDone) el.removeEventListener('transitionend', el._takeoverCloseDone);
  const done = () => {
    el.classList.add('hidden');
    el.removeEventListener('transitionend', done);
    clearTimeout(el._takeoverCloseTimer);
    el._takeoverCloseTimer = null;
    if (el._takeoverCloseDone === done) el._takeoverCloseDone = null;
  };
  el._takeoverCloseDone = done;
  el.addEventListener('transitionend', done, { once: true });
  // Fallback in case transitionend never fires (element removed, reduced
  // motion collapsing the transition to ~0ms, or a display change racing it).
  // Stashed on the element so openTakeover can cancel it (see above).
  el._takeoverCloseTimer = setTimeout(done, 260);
}
// Magic panel: make its authored translateX slide actually play. On open we
// remove `.hidden` (element now rendered) but force translateX(100%) inline
// for one painted frame, then clear the inline transform on the next frame so
// the CSS `:not(.hidden)` rule (translateX(0)) transitions in. On close we set
// translateX(100%) inline to slide out, then add `.hidden` after the slide.
function openMagicSlide(el) {
  if (!el) return;
  el.style.transform = 'translateX(100%)';
  el.classList.remove('hidden');
  requestAnimationFrame(() => requestAnimationFrame(() => { el.style.transform = ''; }));
}
function closeMagicSlide(el) {
  if (!el) return;
  el.style.transform = 'translateX(100%)';
  const done = () => {
    el.classList.add('hidden');
    el.style.transform = '';
    el.removeEventListener('transitionend', done);
  };
  el.addEventListener('transitionend', done, { once: true });
  setTimeout(done, 340);
}

// revealGrid staggers the arrival of a freshly-rebuilt grid's children by
// adding `.reveal-item` (fadeUp) with an incremental per-child animation-delay
// (capped at 300ms so a large grid doesn't crawl). No-op on an empty grid so
// an empty-state placeholder never gets a stray fade.
function revealGrid(gridEl) {
  if (!gridEl) return;
  const kids = gridEl.children;
  if (!kids || kids.length === 0) return;
  for (let i = 0; i < kids.length; i++) {
    const child = kids[i];
    if (!child || child.nodeType !== 1) continue;
    child.classList.add('reveal-item');
    child.style.animationDelay = Math.min(i * 25, 300) + 'ms';
  }
}

// ── Unified app toast ───────────────────────────────────────────────────
// showToast(msg, opts) is the single bottom-anchored notification toast. It
// replaced four near-identical hand-rolled cssText blobs (engine status,
// bypass-blocked, referral-auto-applied, post-crash) that each re-declared the
// same fixed positioning, blur, shadow and fade. Options:
//   variant | kind : 'success' | 'info' | 'warn' | 'error' (border tone via
//                    the existing .spell-toast-* classes in style.css)
//   duration       : ms before auto-hide (0 = sticky, caller hides manually)
//   id             : reuse/update one toast in place (engine status ticker)
//   center         : bottom-CENTER instead of bottom-right (engine status)
//   html           : rich innerHTML (title + body, close button) instead of msg
// Returns { el, hide } so callers can wire a close button or terminal dismiss.
const _appToasts = new Map();
function showToast(msg, opts = {}) {
  const variant = opts.variant || opts.kind || 'info';
  const cls = variant === 'success' ? 'spell-toast-success'
    : variant === 'error' ? 'spell-toast-error'
    : 'spell-toast-info'; // 'info' and 'warn' both map to the info border tone
  const duration = typeof opts.duration === 'number' ? opts.duration : 5000;
  const id = opts.id || null;
  const center = !!opts.center;
  // Shared shell: positioning + blur + shadow + fade transition lived
  // duplicated across four blobs; it lives here now. Border color + text tone
  // come from the .spell-toast-* class. center anchors bottom-center (was the
  // engine status toast) via translateX(-50%); default is bottom-right.
  const hidden = center ? 'translateX(-50%) translateY(10px)' : 'translateY(10px)';
  const shown = center ? 'translateX(-50%) translateY(0)' : 'translateY(0)';
  const anchor = center ? 'bottom:20px;left:50%;' : 'bottom:20px;right:20px;';
  let toast = id ? _appToasts.get(id) : null;
  if (!toast || !toast.isConnected) {
    toast = document.createElement('div');
    toast.className = 'app-toast ' + cls;
    toast.style.cssText = 'position:fixed;' + anchor + 'max-width:' + (center ? '420px' : '360px') + ';padding:12px 16px;border-radius:12px;font-size:12px;line-height:1.4;z-index:9999;box-shadow:0 8px 32px rgba(0,0,0,0.5);backdrop-filter:blur(12px);opacity:0;transform:' + hidden + ';transition:opacity .3s ease,transform .3s ease';
    document.body.appendChild(toast);
    if (id) _appToasts.set(id, toast);
  } else {
    toast.className = 'app-toast ' + cls;
  }
  if (opts.html != null) toast.innerHTML = opts.html;
  else if (typeof msg === 'string') toast.textContent = msg;
  requestAnimationFrame(() => {
    toast.style.opacity = '1';
    toast.style.transform = shown;
  });
  const hide = () => {
    toast.style.opacity = '0';
    toast.style.transform = hidden;
    setTimeout(() => { if (toast.parentNode) toast.parentNode.removeChild(toast); if (id) _appToasts.delete(id); }, 320);
  };
  if (toast._hideTimer) clearTimeout(toast._hideTimer);
  if (duration > 0) toast._hideTimer = setTimeout(hide, duration);
  return { el: toast, hide };
}

function closeBrandSwitcher() {
  closeTakeover(document.getElementById('brand-switcher-overlay'));
}

// anyModalTakeoverOpen reports whether a full-window modal takeover (brand
// switcher, Wisdom, Palantir, Agency) is currently visible. Base-layer click
// handlers (e.g. the perf-bar -> Revenue overlay opener) consult this so a click
// can never open a window BEHIND an already-open takeover. The perf-bar sits
// above the takeovers (perf-bar at top:0, takeovers start at top:40px), so
// without this a stray bar click while a takeover is up would open the Revenue
// overlay behind it. Handles both toggle styles: .hidden-class overlays and the
// agency overlay (created-on-open / removed-on-close, so presence == open).
// RSI 2026-06-22 (overlay click-fallthrough).
function anyModalTakeoverOpen() {
  return ['brand-switcher-overlay', 'wisdom-overlay', 'palantir-panel', 'agency-overlay', 'truesight-panel', 'archive-panel'].some((id) => {
    const el = document.getElementById(id);
    return !!el && !el.classList.contains('hidden');
  });
}

// closeOtherOverlays(keepId) hides every full-window takeover + sidebar panel
// EXCEPT keepId, using each surface's canonical close path (hideSidebarPanel
// clears pin state, closeWisdom tears down its Esc handler, etc.). Single source
// of truth that replaces five hand-maintained sibling-hide lists which had
// drifted out of sync (RSI 2026-06-22): Wisdom didn't close Palantir, Agency
// didn't close Palantir or the brand switcher, NO opener closed the brand
// switcher (z-index 210, the highest), and the Revenue opener didn't close the
// sidebars. The symptom in every case: opening surface B left surface A stacked
// behind it, and closing B revealed A unexpectedly. Centralizing the list means
// adding a new overlay updates one place, not six.
function closeOtherOverlays(keepId) {
  if (keepId !== 'magic-panel') hideSidebarPanel('magic');
  if (keepId !== 'archive-panel') hideSidebarPanel('archive');
  if (keepId !== 'wisdom-overlay') closeWisdom();
  if (keepId !== 'palantir-panel') {
    closeTakeover(document.getElementById('palantir-panel'));
    try { closePalantirDetail(); } catch {}
  }
  if (keepId !== 'truesight-panel') closeTakeover(document.getElementById('truesight-panel'));
  if (keepId !== 'brand-switcher-overlay') closeBrandSwitcher();
  if (keepId !== 'stats-overlay') closeTakeover(document.getElementById('stats-overlay'));
  if (keepId !== 'agency-overlay') closeAgencyOverlay();
}

function showBrandNewForm(show) {
  const grid = document.getElementById('brand-switcher-grid');
  const form = document.getElementById('brand-new-form');
  const err = document.getElementById('brand-new-error');
  if (form) form.classList.toggle('hidden', !show);
  if (grid) grid.style.display = show ? 'none' : '';
  if (err) { err.style.display = 'none'; err.textContent = ''; }
  if (show) {
    const n = document.getElementById('brand-new-name');
    if (n) { n.value = ''; try { n.focus(); } catch {} }
    const u = document.getElementById('brand-new-url');
    if (u) u.value = '';
  }
}

async function openBrandSwitcher() {
  const ov = document.getElementById('brand-switcher-overlay');
  const grid = document.getElementById('brand-switcher-grid');
  if (!ov || !grid) return;
  // Close every sibling surface so none renders behind the takeover.
  closeOtherOverlays('brand-switcher-overlay');
  showBrandNewForm(false);
  openTakeover(ov);
  // a11y: move focus into the aria-modal takeover (mirrors Truesight).
  document.getElementById('brand-switcher-close')?.focus();
  grid.innerHTML = '<div class="palantir-portal"><div class="palantir-portal-orb">✦</div><div class="palantir-portal-sub">Loading your brands…</div></div>';

  let brands = [];
  let brandsLoadFailed = false;
  try { brands = await merlin.getBrands(); } catch (e) { brandsLoadFailed = true; console.warn('[brand-switcher]', e); }
  const active = getActiveBrandSelection();
  grid.innerHTML = '';
  // Load failure is NOT "you have no brands": rendering only "+ New Brand"
  // here read as data loss. Say what happened and how to recover.
  if (brandsLoadFailed) {
    const note = document.createElement('div');
    note.className = 'palantir-portal';
    note.innerHTML = '<div class="palantir-portal-orb">✦</div><div class="palantir-portal-sub"></div>';
    note.querySelector('.palantir-portal-sub').textContent = "Couldn't load your brands. Close and reopen to try again.";
    grid.appendChild(note);
  }
  (brands || []).forEach((b) => {
    const tile = document.createElement('button');
    tile.className = 'brand-tile' + (b.name === active ? ' active' : '');
    tile.setAttribute('aria-label', 'Switch to ' + (b.displayName || b.name));
    const av = document.createElement('div');
    av.className = 'brand-tile-avatar';
    av.textContent = brandInitials(b.displayName || b.name);
    tile.appendChild(av);
    const nm = document.createElement('div');
    nm.className = 'brand-tile-name';
    nm.textContent = b.displayName || b.name;
    tile.appendChild(nm);
    if (b.name === active) {
      const badge = document.createElement('div');
      badge.className = 'brand-tile-active-badge';
      badge.textContent = 'Active';
      tile.appendChild(badge);
    }
    tile.addEventListener('click', () => chooseBrandFromTakeover(b.name));
    grid.appendChild(tile);
  });
  // "+ New Brand" tile — always last.
  const addTile = document.createElement('button');
  addTile.className = 'brand-tile brand-tile-add';
  addTile.id = 'brand-tile-add';
  addTile.setAttribute('aria-label', 'Add a new brand');
  const aav = document.createElement('div');
  aav.className = 'brand-tile-avatar';
  aav.textContent = '+';
  addTile.appendChild(aav);
  const anm = document.createElement('div');
  anm.className = 'brand-tile-name';
  anm.textContent = 'New brand';
  addTile.appendChild(anm);
  addTile.addEventListener('click', () => showBrandNewForm(true));
  grid.appendChild(addTile);
  revealGrid(grid);
}

// chooseBrandFromTakeover swaps brand in ONE click by driving the hidden
// #brand-select's proven change handler, then closes the overlay immediately so
// the swap feels instant (the handler's optimistic preseed paints right away).
function chooseBrandFromTakeover(name) {
  const sel = document.getElementById('brand-select');
  if (!sel) return;
  closeBrandSwitcher();

  // REGRESSION GUARD (2026-07-23, brand-switch-stuck-on-previous):
  // Compare against the CONFIRMED brand (dataset.lastValue), never against
  // sel.value.
  //
  // sel.value is OPTIMISTIC: it is advanced below, before the switch is
  // confirmed, so the change handler can read it as the new target. Only
  // dataset.lastValue advances on a confirmed success. Any path that ends a
  // switch without reverting sel.value therefore leaves the two disagreeing:
  // sel.value says "B" while the live session is still "A". The `superseded`
  // branch was exactly such a path.
  //
  // Guarding on sel.value in that state made this a PERMANENT trap: the user
  // is on A, sel.value already reads B, so every subsequent click on B hit
  // "already active - no-op" and did nothing at all. The user's report was
  // "I click Brand B and it stays stuck on Brand A." The only escape was to
  // switch to some third brand first. Comparing against the confirmed value
  // makes a click on the brand you are NOT on always dispatch.
  const confirmedBrand = sel.dataset.lastValue || '';
  if (name === confirmedBrand) {
    // Genuinely already on this brand. Re-sync the optimistic value in case a
    // previous attempt left it dangling, so the NEXT switch computes the right
    // prevBrand from it.
    if (sel.value !== confirmedBrand) {
      sel.value = confirmedBrand;
      updateBrandSwitcherLabel();
    }
    return;
  }

  brandSwitchCrossfade(); // 150ms chat opacity dip + label scale pulse (see fn)
  sel.value = name;
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  setTimeout(updateBrandSwitcherLabel, 0);
}

// brandSwitchCrossfade runs a short, purely-cosmetic transition on brand swap.
// Inline styles only (no style.css touch): a 150ms opacity dip on #chat and a
// scale pulse on the brand label. Both self-clean so nothing lingers.
function brandSwitchCrossfade() {
  try {
    if (chat) {
      const prevTransition = chat.style.transition;
      chat.style.transition = 'opacity .15s ease';
      chat.style.opacity = '0.5';
      setTimeout(() => {
        chat.style.opacity = '1';
        setTimeout(() => { chat.style.transition = prevTransition; }, 160);
      }, 150);
    }
    const label = document.getElementById('brand-switcher-label');
    if (label) {
      label.style.transition = 'transform .12s ease';
      label.style.transform = 'scale(1.06)';
      setTimeout(() => { label.style.transform = 'scale(1)'; }, 130);
      setTimeout(() => { label.style.transition = ''; label.style.transform = ''; }, 320);
    }
  } catch {}
}

// addBrandFromForm validates Name + URL, then activates the brand INSTANTLY and
// runs ALL ingestion async (scrape / guide / products / competitors) in the
// background via the proven brand_activate-first flow — zero friction, zero
// wait, zero mid-flow approvals (honors the Brand Onboarding Zero-Friction rule).
function addBrandFromForm() {
  const nameEl = document.getElementById('brand-new-name');
  const urlEl = document.getElementById('brand-new-url');
  const err = document.getElementById('brand-new-error');
  const addBtn = document.getElementById('brand-new-add');
  const name = (nameEl?.value || '').trim();
  let url = (urlEl?.value || '').trim();
  const fail = (msg) => { if (err) { err.textContent = msg; err.style.display = ''; } };
  if (!name) { fail('Enter a brand name.'); try { nameEl.focus(); } catch {} return; }
  if (!url) { fail('Enter your brand website.'); try { urlEl.focus(); } catch {} return; }
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url; // accept "gymshark.com"
  try { new URL(url); } catch { fail('That website doesn’t look right. Try e.g. gymshark.com'); return; }
  if (addBtn) addBtn.disabled = true;
  closeBrandSwitcher();
  const prompt = `Set up a new brand named "${name}" with the website ${url}. Activate it immediately so I can use it right now, then scrape the site, build the brand guide, import products, and find competitors in the background. Don't ask me any questions — use sensible defaults.`;
  try { startBrandSetupConversation(prompt); } catch (e) { console.warn('[brand-new]', e); }
  if (addBtn) setTimeout(() => { addBtn.disabled = false; }, 1500);
}

(function wireBrandSwitcher() {
  // The brand switcher is a full-window takeover (like Wisdom/Palantir), so it
  // has no distinct backdrop to "click outside" — a backdrop-click-to-close
  // would be a footgun. Instead the toolbar button TOGGLES (open <-> close),
  // giving three consistent, intentional exits: the button, the ✕, and Esc.
  document.getElementById('brand-switcher-btn')?.addEventListener('click', (e) => {
    // The brand-switcher button is a CHILD of #perf-bar, whose click handler
    // opens the Revenue (stats) overlay. Without stopPropagation the
    // open-switcher click ALSO bubbles to the perf-bar handler and opens the
    // Revenue window BEHIND the takeover; clicking a brand tile then closes the
    // takeover and reveals it (the reported bug). Stop the bubble at the source.
    // RSI 2026-06-22 (overlay click-fallthrough).
    e.stopPropagation();
    const ov = document.getElementById('brand-switcher-overlay');
    if (ov && !ov.classList.contains('hidden')) {
      closeBrandSwitcher();
      document.getElementById('brand-switcher-btn')?.focus(); // a11y: restore focus to the opener
    } else {
      openBrandSwitcher();
    }
  });
  document.getElementById('brand-switcher-close')?.addEventListener('click', () => {
    closeBrandSwitcher();
    document.getElementById('brand-switcher-btn')?.focus(); // a11y: restore focus to the opener
  });
  document.getElementById('brand-new-back')?.addEventListener('click', () => showBrandNewForm(false));
  document.getElementById('brand-new-add')?.addEventListener('click', addBrandFromForm);
  ['brand-new-name', 'brand-new-url'].forEach((id) => {
    document.getElementById(id)?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); addBrandFromForm(); }
    });
  });
  // Keep the button label in sync with any brand change (swap or programmatic).
  document.getElementById('brand-select')?.addEventListener('change', () => setTimeout(updateBrandSwitcherLabel, 0));
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const ov = document.getElementById('brand-switcher-overlay');
    if (!ov || ov.classList.contains('hidden')) return;
    const form = document.getElementById('brand-new-form');
    if (form && !form.classList.contains('hidden')) { showBrandNewForm(false); return; }
    closeBrandSwitcher();
    document.getElementById('brand-switcher-btn')?.focus(); // a11y: restore focus to the opener
  });
})();

function getBrandRequiredMessage(platform) {
  if (platform === 'shopify') {
    return 'Set up a brand with Merlin before connecting your store.';
  }
  return 'Set up a brand with Merlin before connecting this platform.';
}

function promptBrandSetupBeforeConnect(platform) {
  const body = platform === 'shopify'
    ? 'Set up a brand with Merlin before connecting your store. Merlin will grab the website, product context, and brand details first so Shopify lands in the right place.'
    : `Set up a brand with Merlin before connecting ${platformDisplayName(platform)}. Merlin needs a brand context first so this connection is saved to the right business.`;
  showModal({
    title: 'Set Up A Brand First',
    body,
    confirmLabel: 'Set Up Brand',
    cancelLabel: 'Not Now',
    onConfirm: () => startBrandSetupConversation(),
  });
}

// ── Revenue Tracker (Merlin Made Me) ────────────────────────
// Revenue Tracker money — routes through the shared formatMoney helper so
// the "$1.2K/M/B" + comma-grouped-small-values dialect stays consistent with
// reports, archive cards, and Truesight. (Was a local lowercase-"k" copy.)
function fmtMoney(n) {
  return formatMoney(n);
}

const STATS_PERIOD_LABELS = { 1: 'Yesterday', 7: 'Last 7 days', 30: 'Last 30 days', 90: 'Last 90 days', 365: 'Last 12 months' };

const PLATFORM_DISPLAY = {
  'Meta Ads': 'Meta', 'meta': 'Meta',
  'Google Ads': 'Google', 'google': 'Google',
  'TikTok Ads': 'TikTok', 'tiktok': 'TikTok',
  'Amazon Ads': 'Amazon', 'amazon': 'Amazon',
  'LinkedIn Ads': 'LinkedIn', 'linkedin': 'LinkedIn',
};
function platformShortName(p) { return PLATFORM_DISPLAY[p] || p || ''; }

function setStatsEmpty() {
  ['stats-revenue','stats-roas','stats-spend','stats-customers'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = '—';
  });
  document.getElementById('stats-period').textContent = 'No data yet — run a performance check first';
  document.getElementById('stats-story').textContent = '';
  document.getElementById('stats-top-ad').textContent = '';
  document.getElementById('stats-bar-spend').style.width = '50%';
  document.getElementById('stats-bar-revenue').style.width = '50%';
  document.getElementById('stats-bar-spend').querySelector('.stats-bar-label').textContent = '';
  document.getElementById('stats-bar-revenue').querySelector('.stats-bar-label').textContent = '';
  const pill = document.getElementById('stats-trend-pill');
  if (pill) { pill.classList.add('hidden'); pill.textContent = ''; pill.classList.remove('up','down','flat'); }
  const label = document.getElementById('stats-revenue-label');
  if (label) label.textContent = 'revenue generated with Merlin';
  setStatsPeriodActive(null);
}

function setStatsPeriodActive(days) {
  document.querySelectorAll('.stats-period-btn').forEach(btn => {
    const d = parseInt(btn.dataset.days, 10);
    const isActive = !!days && d === days;
    btn.classList.toggle('active', isActive);
    // a11y: the visual .active state must also be announced (toggle buttons).
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  });
}

function updateStatsBarAndStory(rev, spend, mer) {
  const total = rev + spend;
  if (total > 0) {
    const spendPct = Math.max(10, Math.round((spend / total) * 100));
    const revPct = 100 - spendPct;
    document.getElementById('stats-bar-spend').style.width = spendPct + '%';
    document.getElementById('stats-bar-revenue').style.width = revPct + '%';
    document.getElementById('stats-bar-spend').querySelector('.stats-bar-label').textContent = fmtMoney(spend) + ' spent';
    document.getElementById('stats-bar-revenue').querySelector('.stats-bar-label').textContent = fmtMoney(rev) + ' back';
  } else {
    document.getElementById('stats-bar-spend').style.width = '50%';
    document.getElementById('stats-bar-revenue').style.width = '50%';
    document.getElementById('stats-bar-spend').querySelector('.stats-bar-label').textContent = '';
    document.getElementById('stats-bar-revenue').querySelector('.stats-bar-label').textContent = '';
  }
  if (mer > 0 && spend > 0) {
    document.getElementById('stats-story').textContent = '$1 in \u2192 $' + mer.toFixed(2) + ' out';
  } else if (rev > 0) {
    document.getElementById('stats-story').textContent = fmtMoney(rev) + ' in revenue tracked';
  } else {
    document.getElementById('stats-story').textContent = '';
  }
}

function renderStatsTrendPill(trend) {
  const pill = document.getElementById('stats-trend-pill');
  if (!pill) return;
  pill.classList.remove('up', 'down', 'flat');
  if (trend == null || isNaN(trend)) {
    pill.classList.add('hidden');
    pill.textContent = '';
    return;
  }
  const rounded = Math.round(trend);
  let arrow, cls;
  if (rounded > 0) { arrow = '\u2191'; cls = 'up'; }
  else if (rounded < 0) { arrow = '\u2193'; cls = 'down'; }
  else { arrow = '\u2192'; cls = 'flat'; }
  pill.classList.add(cls);
  pill.classList.remove('hidden');
  pill.textContent = `${arrow} ${Math.abs(rounded)}% vs prior`;
}

function renderStatsTopChannel(topChannel) {
  const el = document.getElementById('stats-top-ad');
  if (!el) return;
  if (!topChannel) { el.textContent = ''; return; }
  const name = platformShortName(topChannel.name);
  const parts = [];
  if (topChannel.revenue > 0 && topChannel.spend > 0) {
    parts.push(`${fmtMoney(topChannel.revenue)} from ${fmtMoney(topChannel.spend)}`);
  } else if (topChannel.spend > 0) {
    parts.push(`${fmtMoney(topChannel.spend)} spent`);
  }
  if (topChannel.roas > 0) parts.push(`${topChannel.roas.toFixed(1)}x return`);
  el.textContent = parts.length > 0 ? `\u2726 Top win: ${name} \u2014 ${parts.join(' \u00b7 ')}` : '';
}

// Paint the whole card from a perf object. Ad-attributed revenue is preferred
// for the hero number (honest — it excludes organic, direct, email, referrals
// that Merlin can't claim credit for). Falls back to total revenue if no ad
// platforms reported purchase value (fresh accounts, TikTok-only, etc.).
function renderStatsCard(perf, days) {
  const totalRev = perf.revenue > 0 ? perf.revenue : 0;
  const adRev = perf.adRevenue > 0 ? perf.adRevenue : 0;
  const spend = perf.spend > 0 ? perf.spend : 0;

  const heroVal = adRev > 0 ? adRev : totalRev;
  const heroIsAdRev = adRev > 0;
  const effMer = heroIsAdRev && spend > 0 ? (adRev / spend) : (perf.mer > 0 ? perf.mer : (spend > 0 ? totalRev / spend : 0));

  document.getElementById('stats-revenue').textContent = heroVal > 0 ? fmtMoney(heroVal) : '—';
  document.getElementById('stats-spend').textContent = spend > 0 ? fmtMoney(spend) : '—';
  document.getElementById('stats-roas').textContent = effMer > 0 ? effMer.toFixed(1) + 'x' : '—';
  document.getElementById('stats-customers').textContent = perf.newCustomers > 0 ? String(perf.newCustomers) : '—';

  const revLabel = document.getElementById('stats-revenue-label');
  if (revLabel) {
    revLabel.textContent = heroIsAdRev
      ? 'revenue generated with Merlin'
      : (heroVal > 0 ? 'revenue tracked' : 'revenue generated with Merlin');
  }

  document.getElementById('stats-period').textContent = STATS_PERIOD_LABELS[days] || `Last ${days} days`;
  setStatsPeriodActive(days);
  updateStatsBarAndStory(heroVal, spend, effMer);
  renderStatsTrendPill(perf.trend);
  renderStatsTopChannel(perf.topChannel);
}

// populateStatsCard was removed on 2026-04-15 alongside the action-keyed
// legacy fallback in the revenue overlay click handler. The perf bar is now
// the single source of truth for brand-scoped revenue/spend/ROAS, and the
// overlay reads perfState.cache directly. See the REGRESSION GUARD on the
// #perf-bar click handler (codex audit finding #3) before reintroducing any
// action-keyed aggregation on the renderer.

// brand-stats-btn removed — revenue tracker opens via perf bar click

document.getElementById('stats-close').addEventListener('click', () => {
  closeTakeover(document.getElementById('stats-overlay'));
});

// ── Wisdom Overlay ─────────────────────────────────────────
//
// Wisdom server schema — the client reads BOTH the current and legacy
// shapes so it keeps working during a worker redeploy window.
//
// Current (autocmo-core/wisdom-api/worker.js:aggregate):
//   hooks:     { [name]: {ctr, cpc, roas, win, cpa?, n} }
//   formats?:  { [name]: {ctr, roas, win, n} }
//   timing:    { days: [topDowIndexes], hours: [topHourIndexes] }
//   platforms: { [name]: {ctr, roas?, n} }
//   models?:   { [name]: {roas, win, n} }   (min 2 samples)
//
// Legacy (pre-2026-04-14 worker):
//   timing:    { best_days: [...], best_hours: [...] }
//   platforms: { [name]: {avg_ctr, sample} }
//
// REGRESSION GUARD (2026-04-15, wisdom-collecting incident):
// Shipping a client that only understood the NEW keys made every panel show
// "Collecting..." even when the API returned real numbers. The normalizers
// below read the new key first and fall back to the legacy name so both
// worker versions render the same UI. Don't remove the fallbacks until the
// server redeploy has been verified live (curl the endpoint, confirm `days`
// not `best_days`, `n` not `sample`).

// Known video-generation models. Word-token matching (NOT substring) so a
// name like "taiwan-img" never matches "wan" and "stable-diffusion-luminous"
// never matches "luma". Versioned tokens like "veo3" / "seedance-2" still
// match by stripping trailing digits.
const WISDOM_VIDEO_MODELS = new Set([
  'veo', 'veo2', 'veo3', 'kling', 'seedance', 'minimax', 'hunyuan', 'wan',
  'hailuo', 'luma', 'heygen', 'arcads',
]);

function wisdomIsVideoModel(name) {
  if (!name) return false;
  const lower = String(name).toLowerCase();
  if (WISDOM_VIDEO_MODELS.has(lower)) return true;
  const tokens = lower.split(/[^a-z0-9]+/).filter(Boolean);
  for (const tok of tokens) {
    if (WISDOM_VIDEO_MODELS.has(tok)) return true;
    const stripped = tok.replace(/\d+$/, '');
    if (stripped && WISDOM_VIDEO_MODELS.has(stripped)) return true;
  }
  return false;
}

function wisdomNormalizeRow(row) {
  if (!row || typeof row !== 'object') return {};
  const out = { ...row };
  if (out.ctr === undefined && row.avg_ctr !== undefined) out.ctr = row.avg_ctr;
  if (out.cpc === undefined && row.avg_cpc !== undefined) out.cpc = row.avg_cpc;
  if (out.roas === undefined && row.avg_roas !== undefined) out.roas = row.avg_roas;
  if (out.win === undefined && row.win_rate !== undefined) out.win = row.win_rate;
  if (out.cpa === undefined && row.avg_cpa !== undefined) out.cpa = row.avg_cpa;
  if (out.n === undefined && row.sample !== undefined) out.n = row.sample;
  if (out.n === undefined && row.samples !== undefined) out.n = row.samples;
  return out;
}

// Server returns "YYYY-MM-DD HH:MM:SS" without a timezone — D1's
// datetime('now') is UTC. The shared timeAgo helper re-anchors this
// space-separated form to UTC before parsing, so we just delegate.
function wisdomRelTime(iso) {
  if (!iso || typeof iso !== 'string') return '';
  return timeAgo(iso);
}

function wisdomEscHandler(e) {
  if (e.key !== 'Escape') return;
  const overlay = document.getElementById('wisdom-overlay');
  if (!overlay || overlay.classList.contains('hidden')) return;
  e.preventDefault();
  closeWisdom();
  document.getElementById('wisdom-header-btn')?.focus(); // a11y: restore focus to the opener
}

function closeWisdom() {
  closeTakeover(document.getElementById('wisdom-overlay'));
  document.removeEventListener('keydown', wisdomEscHandler);
}

async function loadWisdom({ force = false } = {}) {
  const grid = document.getElementById('wisdom-grid');
  const sampleEl = document.getElementById('wisdom-sample');
  const refreshBtn = document.getElementById('wisdom-refresh-btn');

  // Content-shaped loading: ~8 skeleton cards in the wisdom grid instead of a
  // bare "Loading…" line, so the panel reads as "cards incoming" not "empty".
  grid.innerHTML = Array.from({ length: 8 }, () => '<div class="skeleton-card"></div>').join('');
  if (refreshBtn) refreshBtn.classList.add('refreshing');

  let w = null;
  let wisdomFetchFailed = false;
  try { w = await merlin.getWisdom(undefined, { force }); } catch { wisdomFetchFailed = true; }

  if (refreshBtn) refreshBtn.classList.remove('refreshing');

  // A fetch failure is not "no data yet": say the truth so the user knows
  // a refresh can fix it, instead of the misleading genuine-empty copy.
  if (wisdomFetchFailed) {
    sampleEl.textContent = '';
    grid.innerHTML = '<div class="wisdom-loading">Couldn\'t reach Wisdom. Check your connection and tap refresh.</div>';
    return;
  }

  if (!w) {
    sampleEl.textContent = '';
    grid.innerHTML = '<div class="wisdom-loading">No data yet — Wisdom grows as ads run.</div>';
    return;
  }

  await renderWisdom(w);
}

async function renderWisdom(w) {
  const grid = document.getElementById('wisdom-grid');
  const sampleEl = document.getElementById('wisdom-sample');

  const sample = Number(w.sample_size) || 0;
  const ageStr = wisdomRelTime(w.updated);
  if (sample > 0) {
    sampleEl.textContent = `From ${sample.toLocaleString()} anonymized ads${ageStr ? ' · updated ' + ageStr : ''}`;
  } else {
    sampleEl.textContent = 'Collecting…';
  }

  // Object-shape guards — reject arrays and null masquerading as objects.
  const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const hooksObj = isPlainObject(w.hooks) ? w.hooks : {};
  const formatsObj = isPlainObject(w.formats) ? w.formats : {};
  const modelsObj = isPlainObject(w.models) ? w.models : {};
  const platformsObj = isPlainObject(w.platforms) ? w.platforms : {};
  const timing = isPlainObject(w.timing) ? w.timing : {};

  const objToSortedArray = (obj, nameKey) => Object.entries(obj)
    .map(([name, v]) => ({ [nameKey]: name, ...wisdomNormalizeRow(v) }))
    .sort((a, b) => (b.roas || 0) - (a.roas || 0));

  // "external" is the Go-side fallback label when inferHookFromName can't
  // parse a hook out of an ad name (see autocmo-core/wisdom.go). It's not a
  // real hook style — it just means "uncategorized externally-created ad" —
  // so it's meaningless at the top of a ranked list. Same story for any
  // empty / "unknown" buckets. Filter them out before ranking; the sample
  // still lives in the server-side aggregate for downstream consumers.
  const MEANINGLESS_HOOKS = new Set(['external', 'unknown', '', 'other', 'uncategorized']);
  const topHooks = objToSortedArray(hooksObj, 'hook')
    .filter(h => !MEANINGLESS_HOOKS.has(String(h.hook || '').toLowerCase()))
    .slice(0, 4);
  const formatList = objToSortedArray(formatsObj, 'name').slice(0, 4);
  const allModels = objToSortedArray(modelsObj, 'model');
  const imageModels = allModels.filter(m => !wisdomIsVideoModel(m.model)).slice(0, 3);
  const videoModels = allModels.filter(m => wisdomIsVideoModel(m.model)).slice(0, 3);
  const platformItems = objToSortedArray(platformsObj, 'platform').slice(0, 4);

  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  // Validate dow ∈ [0,6] and hour ∈ [0,23] before display — server SHOULD
  // clamp these (sanitizeAds in worker.js), but a malformed/legacy row
  // shouldn't render "undefined" or stray indexes to users.
  const timingDaysRaw = Array.isArray(timing.days) ? timing.days
    : Array.isArray(timing.best_days) ? timing.best_days : [];
  const timingHoursRaw = Array.isArray(timing.hours) ? timing.hours
    : Array.isArray(timing.best_hours) ? timing.best_hours : [];
  const bestDays = timingDaysRaw
    .map(i => Number(i))
    .filter(i => Number.isInteger(i) && i >= 0 && i <= 6)
    .map(i => dayNames[i])
    .join(', ');
  const bestHours = timingHoursRaw
    .map(i => Number(i))
    .filter(i => Number.isInteger(i) && i >= 0 && i <= 23)
    .map(hh => {
      const ampm = hh >= 12 ? 'PM' : 'AM';
      return (hh === 0 ? 12 : hh > 12 ? hh - 12 : hh) + ampm;
    })
    .join(', ');

  // Empty-state copy depends on whether the server has ANY samples for
  // the vertical. With samples > 0 but no rows in a dimension, the truth
  // is "not enough variety" not "still collecting" — be honest.
  const emptyMsg = sample > 0
    ? '<div class="wisdom-empty">Not enough variety yet — needs more reports.</div>'
    : '<div class="wisdom-empty">Collecting…</div>';

  function rankRows(items, valFn, colorClass, maxVal) {
    if (!items.length) return emptyMsg;
    const safeMax = Math.max(Number(maxVal) || 0, 0.0001);
    return items.map(item => {
      const val = Math.max(0, Number(valFn(item)) || 0);
      const pct = Math.min(100, (val / safeMax) * 100);
      return `<div class="wisdom-rank">
        <div class="wisdom-rank-row">
          <span class="wisdom-rank-label">${escapeHtml(item.label)}</span>
          <span class="wisdom-rank-value ${colorClass}">${escapeHtml(item.display)}</span>
        </div>
        <div class="wisdom-bar"><div class="wisdom-bar-fill ${colorClass}" style="width:${pct.toFixed(2)}%"></div></div>
        ${item.sub ? `<div class="wisdom-rank-sub">${escapeHtml(item.sub)}</div>` : ''}
      </div>`;
    }).join('');
  }

  const fmtRoas = (r) => (Number(r) || 0).toFixed(2) + 'x';
  const fmtCtr = (c) => (Number(c) || 0).toFixed(2) + '% CTR';
  const fmtWinPct = (wn) => Math.round((Number(wn) || 0) * 100) + '% wins';

  const prettyPlatform = (p) => {
    if (!p) return '';
    const map = { meta: 'Meta', tiktok: 'TikTok', google: 'Google', amazon: 'Amazon', reddit: 'Reddit', linkedin: 'LinkedIn', shopify: 'Shopify', stripe: 'Stripe' };
    return map[String(p).toLowerCase()] || String(p).charAt(0).toUpperCase() + String(p).slice(1);
  };

  const hookItems = topHooks.map(h => ({
    label: h.hook, display: fmtRoas(h.roas), sub: (h.n || 0) + ' ads', val: h.roas || 0,
  }));
  const imgItems = imageModels.map(m => ({
    label: m.model, display: fmtRoas(m.roas), sub: fmtWinPct(m.win) + ' · ' + (m.n || 0) + ' ads', val: m.roas || 0,
  }));
  const vidItems = videoModels.map(m => ({
    label: m.model, display: fmtRoas(m.roas), sub: fmtWinPct(m.win) + ' · ' + (m.n || 0) + ' ads', val: m.roas || 0,
  }));
  const fmtItems = formatList.map(f => ({
    label: f.name, display: fmtRoas(f.roas), sub: fmtWinPct(f.win), val: f.roas || 0,
  }));

  // Platform card: prefer ROAS as the bar value when ANY platform reports it,
  // else fall back to CTR (legacy worker schema). Once the worker redeploy
  // lands, every platform row carries ROAS and the inconsistency closes.
  const platformHasRoas = platformItems.some(p => (p.roas || 0) > 0);
  const platItems = platformItems.map(p => {
    const ctrPart = p.ctr !== undefined ? fmtCtr(p.ctr) : '';
    const display = platformHasRoas ? fmtRoas(p.roas) : (ctrPart || '—');
    const subParts = [(p.n || 0) + ' ad' + ((p.n || 0) === 1 ? '' : 's')];
    if (platformHasRoas && ctrPart) subParts.push(ctrPart);
    return {
      label: prettyPlatform(p.platform),
      display,
      sub: subParts.join(' · '),
      val: platformHasRoas ? (p.roas || 0) : (Number(p.ctr) || 0),
    };
  });

  // Benchmark vs network. Limited to top hooks (4) — the 7-day brand MER is a
  // rough proxy; a precise benchmark would need server-side per-vertical
  // averages (tracked separately).
  const brand = document.getElementById('brand-select')?.value || '';
  const userPerf = perfState.cache[brand]?.[7] || perfState.cache[brand]?.[perfState.currentPeriod];
  let benchmarkHtml = '';
  if (userPerf && topHooks.length > 0) {
    const avgROAS = topHooks.reduce((s, h) => s + (Number(h.roas) || 0), 0) / topHooks.length;
    const userMER = Number(userPerf.mer) || 0;
    const above = userMER >= avgROAS;
    benchmarkHtml = `<div class="wisdom-benchmark">
      <div class="wisdom-card-title">Your Performance vs Network</div>
      <div class="wisdom-benchmark-row">
        <div>
          <span class="wisdom-benchmark-value ${above ? 'positive' : 'negative'}">${userMER > 0 ? userMER.toFixed(1) + 'x' : '—'}</span>
          <span class="wisdom-benchmark-sub">your MER vs ${avgROAS > 0 ? avgROAS.toFixed(1) + 'x' : '—'} top-hook avg</span>
        </div>
        <div class="wisdom-benchmark-sub">${above ? '✦ Above network top-hook average' : '↑ Room to improve — check top hooks'}</div>
      </div>
    </div>`;
  }

  let intelHtml = '';
  if (topHooks.length >= 2) {
    const best = topHooks[0];
    const worst = topHooks[topHooks.length - 1];
    const bestR = Number(best.roas) || 0;
    const worstR = Number(worst.roas) || 0;
    const diff = bestR > 0 && worstR > 0 ? Math.round(((bestR - worstR) / worstR) * 100) : 0;
    if (diff > 10) {
      intelHtml = `<div class="wisdom-callout intel">✦ <strong>${escapeHtml(best.hook)}</strong> hooks outperform <strong>${escapeHtml(worst.hook)}</strong> by ${diff}% in your vertical right now.</div>`;
    }
  }

  // Seasonal insight loaded via IPC from app root — fetch('seasonal.json')
  // resolved relative to app/index.html, which 404'd because the file lives
  // one directory above. IPC reads from app.getAppPath() so the file is
  // packaged in both dev and shipped builds.
  const month = String(new Date().getMonth() + 1);
  let seasonalHtml = '';
  try {
    const seasonal = await merlin.getSeasonal();
    if (seasonal && typeof seasonal === 'object' && typeof seasonal[month] === 'string') {
      seasonalHtml = `<div class="wisdom-callout seasonal">📅 ${escapeHtml(seasonal[month])}</div>`;
    }
  } catch {}

  // Layout: benchmark + callouts are full-width banners. Then two 3-card rows:
  //   Row 1: Top Hooks · Top Platforms · Best Formats   (what's winning)
  //   Row 2: Image Models · Video Models · Best Timing   (how/when)
  // Keeping Image + Video adjacent makes the "pick a model" comparison obvious.
  // RSI-archive-perf iter 3, fix 3-2: precompute the per-card max once.
  // Pre-fix: each of the 5 cards spread its full items array into Math.max
  // (Math.max(...arr.map(...))) — 5× O(n) map + 5× argument-spread arity.
  // On a brand with rolling-history wisdom (50+ samples per metric per
  // vertical) that's 250 map iters per render plus VM call-arity overhead.
  // Single-pass loop is O(n) and allocates nothing per call.
  const maxVal = (items) => {
    if (!items || !items.length) return 1;
    let m = -Infinity;
    for (let i = 0; i < items.length; i++) {
      const v = items[i].val;
      if (v > m) m = v;
    }
    return m === -Infinity ? 1 : m;
  };
  const hookMax = maxVal(hookItems);
  const platMax = maxVal(platItems);
  const fmtMax  = maxVal(fmtItems);
  const imgMax  = maxVal(imgItems);
  const vidMax  = maxVal(vidItems);

  // "Your Winning Patterns" — the brand's OWN creative leaderboard from its live
  // ads (BrandWisdom, w.brand). Each tagged dimension is ranked by ROAS, with
  // the video hook/hold rates shown per bucket where present (Motion parity).
  // Renders only when the active brand has tagged live ads; otherwise the
  // overlay shows the collective wisdom exactly as before (back-compat).
  let brandHtml = '';
  const bw = isPlainObject(w.brand) ? w.brand : null;
  if (bw) {
    const prettify = (s) => String(s || '').replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    const dimCard = (title, obj, colorClass) => {
      if (!isPlainObject(obj)) return '';
      const items = Object.entries(obj).map(([key, v]) => {
        const n = Number(v && v.n) || 0;
        const roas = Number(v && v.roas) || 0;
        const hook = Number(v && v.hook_rate) || 0;
        const hold = Number(v && v.hold_rate) || 0;
        const subParts = [n + ' ad' + (n === 1 ? '' : 's')];
        if (hook > 0) subParts.push(hook.toFixed(0) + '% hook');
        if (hold > 0) subParts.push(hold.toFixed(0) + '% hold');
        return { label: prettify(key), display: roas > 0 ? roas.toFixed(2) + 'x' : (n + ' ad' + (n === 1 ? '' : 's')), sub: subParts.join(' · '), val: roas, n };
      }).filter(it => it.label).sort((a, b) => (b.val - a.val) || (b.n - a.n)).slice(0, 4);
      if (!items.length) return '';
      const mx = items.reduce((m, it) => Math.max(m, it.val), 0.0001);
      return `<div class="wisdom-card"><div class="wisdom-card-title">${escapeHtml(title)} <span class="wisdom-card-unit">avg ROAS</span></div>${rankRows(items, i => i.val, colorClass, mx)}</div>`;
    };
    const cards = [
      dimCard('Your Top Angles', bw.angles, 'color-hooks'),
      dimCard('Your Top Hooks', bw.hooks, 'color-formats'),
      dimCard('Your Asset Types', bw.asset_types, 'color-platforms'),
      dimCard('Your Visual Formats', bw.visual_formats, 'color-vid'),
      dimCard('Your Offers', bw.offers, 'color-img'),
      dimCard('Your CTAs', bw.ctas, 'color-hooks'),
      dimCard('Your Personas', bw.personas, 'color-platforms'),
    ].filter(Boolean).join('');
    if (cards) {
      const total = Number(bw.ads_total) || 0;
      const tagged = Number(bw.ads_categorized) || 0;
      brandHtml = `<div class="wisdom-section-title">Your Winning Patterns <span class="wisdom-card-unit">${tagged} of ${total} live ads tagged</span></div>${cards}<div class="wisdom-section-title">What's Working Across Merlin</div>`;
    }
  }

  grid.innerHTML = `
    ${benchmarkHtml}
    ${intelHtml}
    ${seasonalHtml}
    ${brandHtml}
    <div class="wisdom-card">
      <div class="wisdom-card-title">Top Hooks <span class="wisdom-card-unit">avg ROAS</span></div>
      ${rankRows(hookItems, i => i.val, 'color-hooks', hookMax)}
    </div>
    <div class="wisdom-card">
      <div class="wisdom-card-title">Top Platforms <span class="wisdom-card-unit">${platformHasRoas ? 'avg ROAS' : 'avg CTR'}</span></div>
      ${rankRows(platItems, i => i.val, 'color-platforms', platMax)}
    </div>
    <div class="wisdom-card">
      <div class="wisdom-card-title">Best Formats <span class="wisdom-card-unit">avg ROAS</span></div>
      ${rankRows(fmtItems, i => i.val, 'color-formats', fmtMax)}
    </div>
    <div class="wisdom-card">
      <div class="wisdom-card-title">Image Models <span class="wisdom-card-unit">avg ROAS</span></div>
      ${rankRows(imgItems, i => i.val, 'color-img', imgMax)}
    </div>
    <div class="wisdom-card">
      <div class="wisdom-card-title">Video Models <span class="wisdom-card-unit">avg ROAS</span></div>
      ${rankRows(vidItems, i => i.val, 'color-vid', vidMax)}
    </div>
    <div class="wisdom-card">
      <div class="wisdom-card-title">Best Timing</div>
      <div class="wisdom-timing-label">BEST DAYS</div>
      <div class="wisdom-timing-value">${escapeHtml(bestDays || (sample > 0 ? '—' : 'Collecting…'))}</div>
      <div class="wisdom-timing-label">BEST HOURS</div>
      <div class="wisdom-timing-value last">${escapeHtml(bestHours || (sample > 0 ? '—' : 'Collecting…'))}</div>
    </div>
  `;
  // Stagger the freshly-built cards in, replacing the skeletons.
  revealGrid(grid);
}

document.getElementById('wisdom-header-btn').addEventListener('click', async () => {
  // REGRESSION GUARD (2026-05-05, pin-sidebar bugfix): force-closing
  // both sidebar panels for the wisdom overlay must ALSO clear their
  // pin state — otherwise the body class stays set and the chat
  // reflows around a phantom 340px reservation behind the wisdom
  // overlay. Same invariant as magic-btn / archive-btn handlers:
  // every sidebar `classList.add('hidden')` is paired with
  // setSidebarPinned(id, false).
  closeOtherOverlays('wisdom-overlay');
  const overlay = document.getElementById('wisdom-overlay');

  if (!overlay.classList.contains('hidden')) {
    closeWisdom();
    return;
  }

  openTakeover(overlay);
  // a11y: move focus into the aria-modal takeover so keyboard/SR users land
  // inside it (mirrors Truesight).
  document.getElementById('wisdom-close')?.focus();
  document.addEventListener('keydown', wisdomEscHandler);
  await loadWisdom();
});

document.getElementById('wisdom-close').addEventListener('click', () => {
  closeWisdom();
  document.getElementById('wisdom-header-btn')?.focus(); // a11y: restore focus to the opener
});

// The info button's data-tip only shows on hover, which touch and keyboard
// users can never trigger. Click surfaces the same privacy disclosure in
// the standard modal so the "what data does Wisdom share" answer is
// reachable by every input method.
document.getElementById('wisdom-info-btn').addEventListener('click', (e) => {
  const btn = e.currentTarget;
  showModal({
    title: 'About Wisdom data',
    body: (btn && btn.dataset && btn.dataset.tip)
      || 'Wisdom is built from anonymized, aggregated metrics (CTR, CPC, format, timing) shared across all Merlin users. No brand names, ad copy, or personal data is shared.',
    confirmLabel: 'Got it',
    onConfirm: () => {},
  });
});

document.getElementById('wisdom-refresh-btn').addEventListener('click', () => {
  loadWisdom({ force: true });
});
document.getElementById('stats-overlay').addEventListener('click', (e) => {
  if (e.target.id === 'stats-overlay') closeTakeover(document.getElementById('stats-overlay'));
});

// Escape closes the revenue/stats overlay, matching every other overlay's
// keyboard affordance. Visibility-gated, wisdomEscHandler style. Exactly one
// handler: a second Esc listener that set .hidden directly used to race this
// one and kill the close animation.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const overlay = document.getElementById('stats-overlay');
  if (!overlay || overlay.classList.contains('hidden')) return;
  e.preventDefault();
  closeTakeover(overlay);
});

// Share — build a self-contained PNG card via the native Canvas API and drop
// it on the clipboard as image + text. Image is what people actually paste into
// IG Story / X / Discord; text is the fallback when ClipboardItem isn't
// available (older browsers, non-https contexts, privacy-restricted setups).
//
// No new npm dep — the renderer is hand-drawn so the output is identical on
// every machine and doesn't depend on the user's installed fonts or theme.
function drawStatsShareCard() {
  const W = 1080, H = 1350; // IG Story-ish aspect, safe for X/Discord too.
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');

  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#0a0a0a');
  bg.addColorStop(1, '#141420');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);

  const glow = ctx.createRadialGradient(W/2, H*0.35, 100, W/2, H*0.35, W*0.7);
  glow.addColorStop(0, 'rgba(167,139,250,0.15)');
  glow.addColorStop(1, 'rgba(167,139,250,0)');
  ctx.fillStyle = glow; ctx.fillRect(0, 0, W, H);

  const PAD = 80;
  const cardX = PAD, cardY = PAD, cardW = W - PAD*2, cardH = H - PAD*2;
  const r = 44;
  ctx.fillStyle = 'rgba(255,255,255,0.02)';
  ctx.strokeStyle = 'rgba(167,139,250,0.35)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(cardX+r, cardY);
  ctx.lineTo(cardX+cardW-r, cardY); ctx.quadraticCurveTo(cardX+cardW, cardY, cardX+cardW, cardY+r);
  ctx.lineTo(cardX+cardW, cardY+cardH-r); ctx.quadraticCurveTo(cardX+cardW, cardY+cardH, cardX+cardW-r, cardY+cardH);
  ctx.lineTo(cardX+r, cardY+cardH); ctx.quadraticCurveTo(cardX, cardY+cardH, cardX, cardY+cardH-r);
  ctx.lineTo(cardX, cardY+r); ctx.quadraticCurveTo(cardX, cardY, cardX+r, cardY);
  ctx.closePath(); ctx.fill(); ctx.stroke();

  const brand = document.getElementById('stats-brand-name').textContent || 'Merlin';
  const period = document.getElementById('stats-period').textContent || '';
  const revText = document.getElementById('stats-revenue').textContent || '—';
  const revLabel = document.getElementById('stats-revenue-label').textContent || '';
  const story = document.getElementById('stats-story').textContent || '';
  const spend = document.getElementById('stats-spend').textContent || '—';
  const roas = document.getElementById('stats-roas').textContent || '—';
  const customers = document.getElementById('stats-customers').textContent || '—';
  const topLine = document.getElementById('stats-top-ad').textContent || '';
  const trendPill = document.getElementById('stats-trend-pill');
  const trendText = trendPill && !trendPill.classList.contains('hidden') ? trendPill.textContent : '';
  const trendUp = trendPill?.classList.contains('up');
  const trendDown = trendPill?.classList.contains('down');

  ctx.textAlign = 'center';
  const cx = W / 2;

  // Brand name leads — the old "MERLIN GOT ME" eyebrow was redundant
  // alongside the ✦ Merlin footer wordmark and made the card feel busy.
  let y = cardY + 130;
  ctx.fillStyle = '#ffffff';
  ctx.font = '800 56px -apple-system, Segoe UI, system-ui, sans-serif';
  ctx.fillText(brand, cx, y);

  y += 42;
  ctx.fillStyle = 'rgba(255,255,255,0.5)';
  ctx.font = '500 22px -apple-system, Segoe UI, system-ui, sans-serif';
  ctx.fillText(period, cx, y);

  y += 150;
  const heroGrad = ctx.createLinearGradient(cx-300, y, cx+300, y);
  heroGrad.addColorStop(0, '#34d399');
  heroGrad.addColorStop(1, '#a78bfa');
  ctx.fillStyle = heroGrad;
  ctx.font = '800 160px -apple-system, Segoe UI, system-ui, sans-serif';
  ctx.fillText(revText, cx, y);

  y += 52;
  ctx.fillStyle = 'rgba(255,255,255,0.7)';
  ctx.font = '500 26px -apple-system, Segoe UI, system-ui, sans-serif';
  ctx.fillText(revLabel, cx, y);

  if (trendText) {
    y += 60;
    const pillW = 280, pillH = 54;
    const pillX = cx - pillW/2, pillY = y - pillH/2 + 8;
    ctx.fillStyle = trendUp ? 'rgba(52,211,153,0.15)' : trendDown ? 'rgba(248,113,113,0.15)' : 'rgba(255,255,255,0.08)';
    ctx.strokeStyle = trendUp ? 'rgba(52,211,153,0.5)' : trendDown ? 'rgba(248,113,113,0.5)' : 'rgba(255,255,255,0.2)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    const pr = pillH/2;
    ctx.moveTo(pillX+pr, pillY);
    ctx.lineTo(pillX+pillW-pr, pillY); ctx.quadraticCurveTo(pillX+pillW, pillY, pillX+pillW, pillY+pr);
    ctx.lineTo(pillX+pillW, pillY+pillH-pr); ctx.quadraticCurveTo(pillX+pillW, pillY+pillH, pillX+pillW-pr, pillY+pillH);
    ctx.lineTo(pillX+pr, pillY+pillH); ctx.quadraticCurveTo(pillX, pillY+pillH, pillX, pillY+pillH-pr);
    ctx.lineTo(pillX, pillY+pr); ctx.quadraticCurveTo(pillX, pillY, pillX+pr, pillY);
    ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.fillStyle = trendUp ? '#34d399' : trendDown ? '#f87171' : '#ffffff';
    ctx.font = '700 22px -apple-system, Segoe UI, system-ui, sans-serif';
    ctx.fillText(trendText, cx, y + 19);
  }

  if (story) {
    y += 100;
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 34px -apple-system, Segoe UI, system-ui, sans-serif';
    ctx.fillText(story, cx, y);
  }

  y += 80;
  const cellH = 130, cellW = (cardW - 80) / 3, gap = 20;
  const gridX = cardX + 40;
  const cells = [
    { v: spend, l: 'AD SPEND' },
    { v: roas, l: 'RETURN' },
    { v: customers, l: 'NEW CUSTOMERS' },
  ];
  cells.forEach((c, i) => {
    const x = gridX + i * (cellW + gap) - (gap * (cells.length-1))/cells.length + (i * (gap/cells.length));
    const cellX = gridX + i * ((cardW - 80 - gap*2) / 3 + gap);
    const w = (cardW - 80 - gap*2) / 3;
    ctx.fillStyle = 'rgba(255,255,255,0.04)';
    ctx.strokeStyle = 'rgba(255,255,255,0.1)';
    ctx.lineWidth = 1;
    const cr = 16;
    ctx.beginPath();
    ctx.moveTo(cellX+cr, y);
    ctx.lineTo(cellX+w-cr, y); ctx.quadraticCurveTo(cellX+w, y, cellX+w, y+cr);
    ctx.lineTo(cellX+w, y+cellH-cr); ctx.quadraticCurveTo(cellX+w, y+cellH, cellX+w-cr, y+cellH);
    ctx.lineTo(cellX+cr, y+cellH); ctx.quadraticCurveTo(cellX, y+cellH, cellX, y+cellH-cr);
    ctx.lineTo(cellX, y+cr); ctx.quadraticCurveTo(cellX, y, cellX+cr, y);
    ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 42px -apple-system, Segoe UI, system-ui, sans-serif';
    ctx.fillText(c.v, cellX + w/2, y + 60);
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    ctx.font = '600 16px -apple-system, Segoe UI, system-ui, sans-serif';
    ctx.fillText(c.l, cellX + w/2, y + 100);
  });
  y += cellH;

  if (topLine) {
    y += 50;
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.font = 'italic 500 26px -apple-system, Segoe UI, system-ui, sans-serif';
    const maxW = cardW - 80;
    let txt = topLine;
    while (ctx.measureText(txt).width > maxW && txt.length > 10) {
      txt = txt.slice(0, -4) + '\u2026';
    }
    ctx.fillText(txt, cx, y);
  }

  const footerY = cardY + cardH - 60;
  ctx.fillStyle = 'rgba(255,255,255,0.4)';
  ctx.font = '600 20px -apple-system, Segoe UI, system-ui, sans-serif';
  ctx.fillText('\u2726 Merlin', cx, footerY);

  return canvas;
}

async function copyShareCardToClipboard() {
  const canvas = drawStatsShareCard();
  // Path 1 — browser ClipboardItem. Fast, zero round-trip. Fails in many
  // Electron window states (unfocused, file:// origin, strict perms).
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
      if (blob) {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        return 'image';
      }
    }
  } catch { /* fall through to IPC */ }
  // Path 2 — Electron main-process clipboard. Bypasses browser sandbox
  // entirely. This is the reliable path; the ClipboardItem attempt above
  // is only there to stay fast when it happens to work.
  try {
    const dataUrl = canvas.toDataURL('image/png');
    const res = await merlin.copyImageDataUrl(dataUrl);
    if (res && res.success) return 'image';
  } catch { /* fall through to save */ }
  // Path 3 — save to disk and reveal. Still an image, never text.
  try {
    const dataUrl = canvas.toDataURL('image/png');
    const name = `merlin-share-${Date.now()}.png`;
    const res = await merlin.saveImageDataUrl(dataUrl, name);
    if (res && res.success) return 'saved';
  } catch { /* fall through */ }
  throw new Error('no-image-clipboard');
}

document.getElementById('stats-share').addEventListener('click', async () => {
  const btn = document.getElementById('stats-share');
  const orig = btn.innerHTML;
  let mode = 'failed';
  try {
    mode = await copyShareCardToClipboard();
  } catch { mode = 'failed'; }
  const label = mode === 'image' ? 'Image copied!'
              : mode === 'saved' ? 'Saved to Downloads'
              : 'Couldn\u2019t copy';
  btn.textContent = label;
  btn.style.background = mode === 'failed' ? '' : 'var(--success)';
  setTimeout(() => { btn.innerHTML = orig; btn.style.background = ''; }, 2000);
});

// Paint the Universal + Brand Specific tile groups with connection state.
//
// Previously the sidebar had separate "Connected" and "Available" sections
// and connected tiles were cloned into the Connected list while the original
// was hidden. The groups-by-scope layout keeps tiles in place — we just
// toggle a `.connected` class on each tile so the visual indicator (green
// accent) shows without re-parenting the DOM. Stubbed / unavailable tiles
// stay in their original position and render dark gray via `.unavailable`.
// Platforms that support a right-click "Use my API key" override — used
// to surface a hint in the tile tooltip so users know the escape hatch
// exists. The canonical list is MANUAL_KEY_HANDLERS (defined below); this
// Set must stay in sync. Kept as a Set for O(1) lookup in loadConnections.
// Platforms whose tooltip hints at the right-click "Use my API key" affordance.
// MUST be a subset of (or equal to) MANUAL_KEY_HANDLERS keys — drift means
// users with a working manual-key path don't get the tooltip nudge to
// discover it. AppLovin shipped its right-click two-input modal in v1.18.0
// but was missing from this set, so its tile tooltip never mentioned the
// escape hatch. Source-scan test enforces parity with MANUAL_KEY_HANDLERS.
const MANUAL_KEY_PLATFORMS = new Set(['meta', 'shopify', 'applovin']);

// REGRESSION GUARD (2026-04-26):
// Single source of truth for "is this tile a stub / Coming Soon platform?"
// Five distinct call sites previously ran `tile.dataset.stubbed === 'true'`
// inline (paint, context menu, primary-click handler, credit decoration,
// settings sheet opener); a sixth site that forgot the check would let
// users click through to a non-functional OAuth flow on a `data-stubbed`
// tile. Centralizing the check + always taking a tile element argument
// keeps every entry point honest and makes future stub-state changes
// (e.g. multi-state availability) a one-line edit.
//
// Returns true if the tile carries `data-stubbed="true"`. Defensive:
// returns false on null / undefined so calling it on a missing element
// never falsely silences a legitimate click.
function isStubbedTile(tile) {
  return !!(tile && tile.dataset && (tile.dataset.stubbed === 'true' || isAwaitingClientId(tile)));
}

// Tiles marked `data-needs-client-id="true"` belong to OAuth providers that
// ship no hardcoded client_id: the canonical id arrives from the BFF
// (Hard-Won Rule 17) and main.js reports its presence through
// getOAuthAvailability. Until that IPC confirms it, the tile is treated as
// unavailable everywhere isStubbedTile is consulted, and a click explains
// why instead of silently doing nothing.
function isAwaitingClientId(tile) {
  return !!(tile && tile.dataset && tile.dataset.needsClientId === 'true' && tile.dataset.clientIdReady !== 'true');
}

function clientIdUnavailableMessage(tile) {
  const name = tile.querySelector('.tile-name')?.textContent || platformDisplayName(tile.dataset.platform);
  return `${name} isn't available yet`;
}

// Applies the { provider: boolean } map from merlin.getOAuthAvailability to
// every needs-client-id tile. Unknown or missing entries stay unavailable.
function applyOAuthAvailability(avail) {
  document.querySelectorAll('.magic-tile[data-needs-client-id="true"]').forEach((t) => {
    t.dataset.clientIdReady = (avail && avail[t.dataset.platform] === true) ? 'true' : 'false';
  });
}

function loadConnections() {
  const brand = getActiveBrandSelection();
  // REGRESSION GUARD (2026-04-27, brand-switch race): rapidly switching
  // brand A → B → C could let the (slower) brand-A response resolve last
  // and paint over brand C's tiles with brand A's connection state.
  // Mirrors the archive-grid race guard pattern. Every call bumps a
  // sequence token; async resolves bail if the token has moved on or
  // if the brand selector has changed by the time the IPC returns.
  const mySeq = (window._connLoadSeq = (window._connLoadSeq || 0) + 1);

  // REGRESSION GUARD (2026-05-10, BUG-F002): pre-resolve, paint every
  // tile with `.loading` so the previous (now-stale) `.connected`
  // accent doesn't flicker through the async window. pointer-events
  // are suppressed via the .loading CSS class so a click during the
  // fetch can't fire the OAuth flow against ambiguous state.
  // RSI-archive-perf iter 3, fix 3-3: reuse the tile NodeList across all
  // three branches (pre-loading paint, safety timer, resolved branch).
  // Pre-fix, the same selector ran three times per refresh; on a brand
  // switch this fires per change. The NodeList is captured-once and
  // stays valid because the tiles' DOM identity doesn't change between
  // these phases (only classes mutate).
  const _preTiles = document.querySelectorAll('#universal-tiles .magic-tile, #brand-tiles .magic-tile');
  _preTiles.forEach(t => t.classList.add('loading'));
  // Safety: even if the resolve callback never runs, drop .loading
  // after 10s so tiles aren't stuck wait-cursor forever.
  const _loadingClearTimer = setTimeout(() => {
    _preTiles.forEach(t => t.classList.remove('loading'));
  }, 10000);

  // REGRESSION GUARD (2026-05-10, BUG-F003): merlin.getConnectedPlatforms
  // is an IPC round-trip into the main process; with no timeout, a
  // hung handler (slow disk, stuck handle, unresponsive vault) freezes
  // every tile with the .loading wait cursor forever. Race the IPC
  // against a 10s deadline; on timeout we restore last-known visual
  // state (drop .loading) and surface a recoverable toast.
  const availabilityPromise = (typeof merlin.getOAuthAvailability === 'function')
    ? Promise.resolve(merlin.getOAuthAvailability()).catch(() => ({}))
    : Promise.resolve({});
  const fetchPromise = Promise.all([merlin.getConnectedPlatforms(brand), availabilityPromise])
    .then(([conns, avail]) => { applyOAuthAvailability(avail); return conns; });
  const timeoutPromise = new Promise((_, rej) => setTimeout(
    () => rej(new Error('connection-status-timeout')),
    10000,
  ));
  Promise.race([fetchPromise, timeoutPromise]).then((connected) => {
    clearTimeout(_loadingClearTimer);
    _preTiles.forEach(t => t.classList.remove('loading'));
    if (window._connLoadSeq !== mySeq) return;
    if (getActiveBrandSelection() !== brand) return;
    // RSI-archive-perf iter 3, fix 3-3: reuse the pre-paint tile NodeList.
    // The selector and the underlying tiles haven't changed since line ~5026.
    const allTiles = _preTiles;

    // Reset every tile to its default state first. Stubbed platforms get
    // `.unavailable` sticky-applied so they stay dark gray regardless of
    // connection state — you can't be "connected" to something that isn't
    // shipped yet.
    allTiles.forEach(t => {
      t.classList.remove('connected', 'expired', 'needs-brand', 'needs-account');
      // connStatus is what the tile context menu reads to decide whether to
      // offer Disconnect. Reset with the classes so a stale value can never
      // outlive the brand it was painted for.
      delete t.dataset.connStatus;
      if (!t.dataset.baseTip && t.dataset.tip) t.dataset.baseTip = t.dataset.tip;
      if (isStubbedTile(t)) {
        t.classList.add('unavailable');
        if (isAwaitingClientId(t)) t.dataset.tip = clientIdUnavailableMessage(t);
      } else {
        t.classList.remove('unavailable');
        t.dataset.tip = t.dataset.baseTip || t.dataset.tip;
        if (!brand && t.dataset.scope === 'brand') {
          t.classList.add('needs-brand');
          t.dataset.tip = getBrandRequiredMessage(t.dataset.platform);
        } else if (MANUAL_KEY_PLATFORMS.has(t.dataset.platform)) {
          // Surface the right-click escape hatch — otherwise users with an
          // existing access token have no affordance that it's available.
          t.dataset.tip = `${t.dataset.baseTip || t.dataset.tip} (right-click to paste)`;
        }
      }
    });

    if (!connected || connected.length === 0) return;

    // Build a lookup for quick access by platform name.
    const state = new Map();
    connected.forEach(conn => {
      const platform = typeof conn === 'string' ? conn : conn.platform;
      const status = typeof conn === 'string' ? 'connected' : (conn.status || 'connected');
      state.set(platform, status);
    });

    allTiles.forEach(tile => {
      const platform = tile.dataset.platform;
      if (!platform) return;
      if (tile.classList.contains('needs-brand')) return;
      // A tile still waiting on its OAuth client id paints unavailable, but
      // if the brand already holds a grant for it the user must still be
      // able to disconnect that grant (a sign-in to the wrong brand is
      // exactly the case that needs it). Record the status for the context
      // menu without painting the tile connected. Coming Soon stubs
      // (data-stubbed) can never hold a grant and are skipped outright.
      if (isStubbedTile(tile)) {
        if (tile.dataset.stubbed !== 'true' && state.get(platform)) tile.dataset.connStatus = state.get(platform);
        return; // unavailable wins visually
      }
      const status = state.get(platform);
      if (!status) return;
      tile.dataset.connStatus = status;
      tile.classList.add('connected');
      const name = tile.querySelector('.tile-name')?.textContent || platformDisplayName(platform);
      if (status === 'expired') {
        tile.classList.add('expired');
        tile.dataset.tip = `${name} · expired — click to reconnect`;
      } else if (status === 'needs-account') {
        tile.classList.add('needs-account');
        tile.dataset.tip = `${name} · signed in, but no ad account chosen for this brand. Click to choose one`;
      } else {
        tile.dataset.tip = `${name} · connected (right-click to disconnect)`;
      }
    });

    // Right-click / keyboard Disconnect lives in openTileContextMenu (one
    // document-level handler for every tile; see the REGRESSION GUARD there).
  }).catch((err) => {
    // REGRESSION GUARD (2026-05-10, BUG-F003): on timeout (or any IPC
    // rejection), drop the .loading wait cursor so the tiles return
    // to their last-known visual state rather than freezing forever.
    // A toast prompts the user to retry; the underlying fetchPromise
    // is abandoned (the next loadConnections() call will issue a
    // fresh sequence token and supersede it).
    clearTimeout(_loadingClearTimer);
    _preTiles.forEach(t => t.classList.remove('loading'));
    console.warn('[connections]', err);
    if (err && err.message === 'connection-status-timeout') {
      try {
        // Honest guidance: clicking a tile starts a sign-in flow, it does not
        // re-run the check. Reopening the panel is what re-runs loadConnections.
        if (typeof showSpellToast === 'function') {
          showSpellToast('Connection check timed out', 'Close and reopen this panel to try again.', 'error');
        } else if (typeof showToast === 'function') {
          showToast('Connection check timed out. Close and reopen this panel to try again.', { kind: 'error', duration: 5000 });
        }
      } catch {}
    }
  });
}

// Auto-refresh connections when tokens change (e.g., OAuth completed in background).
// Also seed the morning-briefing spell for any brand that just picked up its first
// ad platform — users shouldn't have to visit the Spellbook to get proactive reports.
merlin.onConnectionsChanged(() => {
  loadConnections();
  autoSeedMorningBriefing();
});

document.getElementById('magic-btn').addEventListener('click', () => {
  // REGRESSION GUARD (2026-05-05, pin-sidebar bugfix): forcibly hiding
  // the OTHER panel here used to leave its pinned-state body class set
  // (`has-pinned-archive-sidebar`), so the chat stayed reflowed for a
  // 340px void after the archive panel slid out of view. Pair every
  // cross-panel hide with `setSidebarPinned(other, false)` so layout
  // and pin state stay in lockstep. Mutual exclusivity (only one
  // sidebar pinned at a time) is enforced inside setSidebarPinned —
  // we explicitly clear archive here so opening magic doesn't inherit
  // a stranded pin.
  closeOtherOverlays('magic-panel');
  const panel = document.getElementById('magic-panel');
  const willOpen = panel.classList.contains('hidden');
  // Magic slides in/out via its authored translateX transition (openMagicSlide
  // / closeMagicSlide gate the display flip so the slide actually plays, rather
  // than the panel popping via a bare display:none toggle).
  if (willOpen) openMagicSlide(panel);
  else closeMagicSlide(panel);
  // If we're hiding magic via toggle, also clear its pinned state so
  // the body class doesn't outlive the visible panel.
  if (!willOpen) {
    setSidebarPinned('magic', false);
  }
  // Load brands first (sets vertical filter), then connections (hides connected from available)
  if (willOpen) {
    loadBrands().then(() => loadConnections());
    loadSpells();
    loadReferralInfo();
    const creditBrand = document.getElementById('brand-select')?.value || '';
    merlin.getCredits(creditBrand).then((credits) => {
      if (!credits) return;
      // Show credits as tooltip on hover, not inline text.
      // Skip stubbed (`unavailable`) tiles so their "Coming soon" tooltip
      // survives — stubbed platforms never have credits anyway.
      document.querySelectorAll('.magic-tile').forEach(tile => {
        if (isStubbedTile(tile)) return;
        const platform = tile.dataset.platform;
        const existing = tile.querySelector('.tile-credits');
        if (existing) existing.remove();
        if (credits[platform]) {
          tile.setAttribute('data-tip', `${tile.querySelector('.tile-name')?.textContent || platform} · ${credits[platform]}`);
        }
      });
    }).catch((err) => { console.warn('[credits]', err); });
  }
});
document.getElementById('magic-close').addEventListener('click', () => {
  closeMagicSlide(document.getElementById('magic-panel'));
  // Closing a sidebar implicitly unpins it — without this, the body
  // class stays set and the chat reflow reserves 340px for an empty
  // void. Mirror in archive-close below.
  setSidebarPinned('magic', false);
});

// REGRESSION GUARD (2026-05-04, pin-sidebar feature):
//
// Per-sidebar pin state. When pinned, the sidebar stays open AND the
// chat reflows to make room (no overlay) — `body.has-pinned-<id>-
// sidebar` triggers the CSS `margin-right: 340px` rule on #chat,
// #input-bar, and #chat-status.
//
// State lives in localStorage so it survives app restarts:
//   merlin.sidebar-pin.magic   — "true" | "false" | absent
//   merlin.sidebar-pin.archive — "true" | "false" | absent
//
// The boot script in index.html's <head> reads localStorage BEFORE
// first paint and sets the body class so the layout doesn't flicker
// between unpinned and pinned on first paint. setSidebarPinned()
// keeps localStorage + body class + button aria-pressed in sync.
//
// Mutual exclusivity: only ONE sidebar can be pinned at a time. The
// CSS margin-right rule resolves to the same value either way (340px),
// but allowing both pinned simultaneously would visually stack them
// on top of each other (both `position:fixed; right:0`). Pinning A
// auto-unpins B for clarity.
const SIDEBAR_PIN_KEY_PREFIX = 'merlin.sidebar-pin.';
const SIDEBAR_BODY_CLASS_PREFIX = 'has-pinned-';
const SIDEBAR_BODY_CLASS_SUFFIX = '-sidebar';

function _sidebarPinReadStored(id) {
  try { return localStorage.getItem(SIDEBAR_PIN_KEY_PREFIX + id) === 'true'; }
  catch { return false; }
}
function _sidebarPinWriteStored(id, pinned) {
  try {
    if (pinned) localStorage.setItem(SIDEBAR_PIN_KEY_PREFIX + id, 'true');
    else localStorage.removeItem(SIDEBAR_PIN_KEY_PREFIX + id);
  } catch { /* localStorage disabled — runtime state still works */ }
}

function setSidebarPinned(id, pinned) {
  // 2026-07-03: 'magic' is the ONLY pinnable sidebar — Archive became a
  // full-page takeover (always full width, nothing to pin). Callers that
  // still pass 'archive' (hideSidebarPanel) no-op here harmlessly. The old
  // mutual-exclusivity loop over ['magic','archive'] is gone with it.
  if (id !== 'magic') return;
  const cls = SIDEBAR_BODY_CLASS_PREFIX + id + SIDEBAR_BODY_CLASS_SUFFIX;
  if (pinned) {
    document.body.classList.add(cls);
    // Mirror to <html> data-attr so the CSS first-paint selector (used
    // by boot-pin.js for FOUC prevention) stays in sync at runtime too.
    // Without this, a runtime pin from an unpinned start would never
    // set the data-attr, and a future relaunch would briefly render
    // unpinned because the data-attr-based first-paint rule didn't
    // match (only the body class would; body class only sticks
    // post-DOMContentLoaded).
    document.documentElement.setAttribute('data-pinned-sidebar', id);
  } else {
    document.body.classList.remove(cls);
    // REGRESSION GUARD (2026-05-04, audit followup — stale-html-attr-leak):
    // setSidebarPinned(id, false) MUST clear the <html> data-attr too,
    // not just the body class. Pre-fix the data-attr was set by the
    // boot script and never touched again at runtime — unpinning a
    // sidebar removed the body class but left
    // <html data-pinned-sidebar="magic"> set, and the CSS rule
    // `html[data-pinned-sidebar="magic"] #chat { margin-right:340px }`
    // kept the chat shrunk to a 340px void on the right. Clear the
    // attr ONLY if it currently matches THIS id — otherwise we'd
    // clobber the OTHER sidebar's pinned state during the
    // mutual-exclusivity unpin path above.
    if (document.documentElement.getAttribute('data-pinned-sidebar') === id) {
      document.documentElement.removeAttribute('data-pinned-sidebar');
    }
  }
  _sidebarPinWriteStored(id, pinned);
  const btn = document.getElementById(id + '-pin');
  if (btn) btn.setAttribute('aria-pressed', pinned ? 'true' : 'false');
}

// REGRESSION GUARD (2026-05-05, pin-sidebar bugfix):
// Single helper to hide a sidebar panel AND clear its pin state in
// lockstep. Every code path that wants the panel gone for good (user
// transitioning to chat, modal opening, agency overlay, etc.) MUST
// call this instead of the inline `panel.classList.add('hidden')` pair
// — otherwise the body class outlives the visible panel and the chat
// reflows around a phantom 340px reservation.
//
// Three legitimate non-helper exceptions:
//   1. setSidebarPinned itself (it OWNS the body class and pin state).
//   2. The boot-time restoration loop (sets pinned=true; doesn't hide).
//   3. The magic-close / archive-close handlers, which already call
//      setSidebarPinned(id, false) inline directly after the hide.
function hideSidebarPanel(id) {
  if (id !== 'magic' && id !== 'archive') return;
  const panel = document.getElementById(id + '-panel');
  if (id === 'magic') closeMagicSlide(panel); else closeTakeover(panel);
  setSidebarPinned(id, false);
}

// Stale-state cleanup (2026-07-03): installs that pinned the Archive back
// when it was a sidebar carry 'merlin.sidebar-pin.archive' in localStorage.
// boot-pin.js no longer reads it, but remove it outright so nothing can
// ever resurrect a 340px reservation for a panel that no longer docks.
try { localStorage.removeItem(SIDEBAR_PIN_KEY_PREFIX + 'archive'); } catch {}

// Restore pin state on launch — runs once at module load.
for (const id of ['magic']) {
  const stored = _sidebarPinReadStored(id);
  if (stored) {
    // Open the panel + apply the pinned state. `setSidebarPinned` handles
    // body class and button state.
    const panel = document.getElementById(id + '-panel');
    if (panel) panel.classList.remove('hidden');
    setSidebarPinned(id, true);
  } else {
    // Ensure the button reflects unpinned even if it was never restored.
    const btn = document.getElementById(id + '-pin');
    if (btn) btn.setAttribute('aria-pressed', 'false');
  }
}

// Click handlers — toggle pin on each button.
for (const id of ['magic']) {
  const btn = document.getElementById(id + '-pin');
  if (!btn) continue;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isPinned = btn.getAttribute('aria-pressed') === 'true';
    setSidebarPinned(id, !isPinned);
  });
}

// Escape closes the Magic panel when open and nothing more urgent (modal,
// streaming response, recording) is in-flight. Escape is already bound for
// stop-generation on the input; we only claim it here when the panel is the
// top-most dismissable surface.
//
// REGRESSION GUARD (2026-05-05, pin-sidebar bugfix): if the panel is
// pinned, Escape MUST NOT dismiss it. Pinning is an explicit user
// commitment to keep the panel open — a stray Escape (often pressed
// after closing a modal or cancelling a stream) would silently undo it
// and leave a dangling `body.has-pinned-magic-sidebar` class shrinking
// the chat into 340px of nothing. The pin button is the ONLY way out.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const panel = document.getElementById('magic-panel');
  if (!panel || panel.classList.contains('hidden')) return;
  // Don't steal Escape from an open modal, an active stream, or the recorder.
  const modalOpen = !document.getElementById('merlin-modal')?.classList.contains('hidden');
  if (modalOpen) return;
  if (typeof isStreaming !== 'undefined' && isStreaming) return;
  if (typeof sessionActive !== 'undefined' && sessionActive) return;
  if (typeof isRecording !== 'undefined' && isRecording) return;
  // Pinned panels stay open — see REGRESSION GUARD above.
  if (document.body.classList.contains('has-pinned-magic-sidebar')) return;
  closeMagicSlide(panel);
});

// Close panel on any outside click (except on the Magic button itself,
// which toggles it, and except on the tile context menu which lives outside
// the panel DOM but is part of the panel UX).
//
// REGRESSION GUARD (2026-05-05, pin-sidebar bugfix): when the panel is
// pinned (`body.has-pinned-magic-sidebar`), outside clicks MUST NOT
// dismiss it. The whole point of pinning is "this stays open while I
// work in the chat." Pre-fix, every click in the chat transcript or
// titlebar instantly hid the panel and left the chat reflowed to a
// 340px-narrower-than-it-needed-to-be void (because the body class
// stayed set). Test: pin → click anywhere outside → panel must stay
// visible AND `body.has-pinned-magic-sidebar` must stay set.
document.addEventListener('click', (e) => {
  const panel = document.getElementById('magic-panel');
  const btn = document.getElementById('magic-btn');
  if (panel.classList.contains('hidden')) return;
  if (panel.contains(e.target)) return;
  if (e.target === btn || e.target.closest('#magic-btn')) return;
  // Don't close while an overlaid modal or the tile context menu is open —
  // the user is interacting with a child of the panel UX.
  if (e.target.closest('#merlin-modal')) return;
  if (e.target.closest('.tile-context-menu')) return;
  // Pinned panels stay open — see REGRESSION GUARD above.
  if (document.body.classList.contains('has-pinned-magic-sidebar')) return;
  closeMagicSlide(panel);
});

// Connect platform tiles — ALL connections handled directly in UI, zero chat involvement
// REGRESSION GUARD (2026-04-27, RSI integration audit): every platform
// whose OAuth flow is registered in autocmo-core/oauth.go MUST be in
// this Set, otherwise the tile click handler at the bottom of this
// section falls through to API_KEY_PLATFORMS lookup; if the platform
// isn't there either, the click is a silent no-op. LinkedIn shipped
// with a complete Go OAuth implementation but was missing here, so
// users saw a "LinkedIn" tile that did nothing on click.
// The new source-scan test in oauth-persist.test.js cross-checks
// every connector_id in oauth-provider-config.js against this Set.
const OAUTH_PLATFORMS = new Set(['meta', 'tiktok', 'shopify', 'google', 'amazon', 'pinterest', 'slack', 'discord', 'etsy', 'reddit', 'stripe', 'linkedin', 'threads', 'quickbooks', 'snapchat', 'twitter']);
const API_KEY_PLATFORMS = {
  fal:        { key: 'falApiKey', label: 'fal.ai', placeholder: 'fal-xxxx…', url: 'https://fal.ai/dashboard/keys' },
  elevenlabs: { key: 'elevenLabsApiKey', label: 'ElevenLabs', placeholder: 'xi_xxxx…', url: 'https://elevenlabs.io/app/settings/api-keys' },
  heygen:     { key: 'heygenApiKey', label: 'HeyGen', placeholder: 'your-api-key', url: 'https://app.heygen.com/settings?nav=API' },
  arcads:     { key: 'arcadsApiKey', label: 'Arcads', placeholder: 'your-api-key', url: 'https://app.arcads.ai/settings' },
  foreplay:   { key: 'foreplayApiKey', label: 'Foreplay', placeholder: 'fp_xxxx…', url: 'https://app.foreplay.co/settings/api' },
  trendtrack: { key: 'trendtrackApiKey', label: 'TrendTrack', placeholder: 'tt_xxxx…', url: 'https://app.trendtrack.io/workspace/settings/api' },
  postscript: { key: 'postscriptApiKey', label: 'Postscript', placeholder: 'sk_live_xxxx…', url: 'https://app.postscript.io/settings/api' },
  // Microsoft Clarity Data Export API token (brand-scoped). Generated by a
  // project admin in Clarity → Settings → Data Export. Saved to clarityApiToken
  // (vaulted; in VAULT_SENSITIVE_KEYS + CONFIG_FIELD_ALLOWLIST). Validated lazily
  // on the first insights pull (clarity.go returns a friendly "token rejected").
  clarity: { key: 'clarityApiToken', label: 'Microsoft Clarity', placeholder: 'Data Export API token (Clarity → Settings → Data Export)', url: 'https://clarity.microsoft.com/' },
  // Alia Popups public API key (brand-scoped, read-only). The key must carry
  // every read scope so reports can combine merchant, campaign, and event data.
  alia: { key: 'aliaApiKey', label: 'Alia Popups', placeholder: 'API key with read:merchant, read:events, and read:segments', url: 'https://api.alia-prod.com/v1/docs' },
  // OpenAI / ChatGPT Ads — paste the Ads API key minted at ads.openai.com.
  // Masked tile (not chat-pasted) because this key authorizes real ad spend.
  // verify: the preload bridge that checks the key before it is saved.
  openai_ads: { key: 'openaiAdsApiKey', label: 'OpenAI Ads', placeholder: 'Ads API key from ads.openai.com (not your ChatGPT key)', url: 'https://ads.openai.com', verify: 'verifyOpenAIAdsKey' },
  triplewhale: { key: 'triplewhaleApiKey', label: 'Triple Whale', placeholder: 'API key from Settings → API Keys', url: 'https://app.triplewhale.com/api-keys' },
  // Klaviyo Private API Key (pk_…). Marketplace OAuth requires a long
  // partner-review pipeline; private keys cover every scope Merlin uses
  // (campaigns:read/write, flows:read, lists:read, metrics:read,
  // profiles:read) and ship today. The link drops users on the
  // "API Keys" tab where the "Create Private API Key" button lives.
  klaviyo:    { key: 'klaviyoApiKey', label: 'Klaviyo', placeholder: 'pk_xxxxxxxxxxxxxxxxxxxxxxxxxxxx', url: 'https://www.klaviyo.com/account#api-keys-tab' },
  // Mailchimp Marketing API key — formatted as 32 hex chars + `-<dc>`
  // suffix (e.g. abc123…-us6 → datacenter "us6"). The binary parses
  // the dc from the suffix and constructs <dc>.api.mailchimp.com URLs
  // on every call. Marketplace OAuth requires a long partner-review
  // pipeline; private API keys cover every scope Merlin uses
  // (audiences:read, campaigns:read/write, reports:read) and ship
  // today. The link drops users on the Account → Extras → API keys
  // page where the "Create A Key" button lives.
  // REGRESSION GUARD (2026-05-12, post-audit UX): the URL was
  // hardcoded to https://us1.admin.mailchimp.com/account/api/ —
  // that only works for the ~10% of users on the us1 datacenter;
  // everyone else lands on a forced-redirect / sign-in loop.
  // login.mailchimp.com is the canonical entry point; it auto-
  // detects the user's account datacenter post-login and routes to
  // the right account/api page. Placeholder hint now spells out
  // the `-<dc>` suffix requirement so users don't paste a bare
  // 32-hex string and hit the "must end with -<datacenter>" gate.
  mailchimp:  { key: 'mailchimpApiKey', label: 'Mailchimp', placeholder: 'paste the full key (looks like abc123…-us6)', url: 'https://login.mailchimp.com/?redirect=%2Faccount%2Fapi%2F' },
  // AppLovin default tile click saves the MAX (publisher) key. Users who have
  // an AppDiscovery (advertiser) key instead — or both — can switch via the
  // tile's right-click "Use my API key" override, which opens the two-input
  // modal below.
  applovin:   { key: 'applovinMaxReportKey', label: 'AppLovin (MAX)', placeholder: 'applovin-report-key', url: 'https://dash.applovin.com/o/account#keys' },
  // Faire wholesale marketplace — single X-FAIRE-ACCESS-TOKEN header key
  // minted at faire.com → Settings → API (brand-scoped, read-only).
  faire: { key: 'faireApiToken', label: 'Faire', placeholder: 'X-FAIRE-ACCESS-TOKEN from faire.com → Settings → API', url: 'https://www.faire.com/' },
  // Loop Returns — single API key from Loop admin → Developers → API keys
  // (brand-scoped, read-only returns/exchanges reporting).
  loop_returns: { key: 'loopApiKey', label: 'Loop Returns', placeholder: 'API key from Loop admin → Developers → API keys', url: 'https://docs.loopreturns.com/api-reference/authentication' },
};

// Shopify connect — App-Store-compliant install flow.
//
// REGRESSION GUARD (2026-04-25, App Store review unblock):
//   Shopify App Store requirement 2.3.1 prohibits the renderer from
//   collecting a .myshopify-domain URL or shop's domain via any input
//   field. The previous implementation showed a modal with a shop-URL
//   placeholder — a hard rejection ground. This file MUST NOT contain
//   a Shopify store-URL input modal, a manual shpat_* token input
//   modal, or any `merlin.saveConfigField(..., 'shopifyStore' ...)`
//   call from a user-typed value. The install starts with
//   merlin.runOAuth('shopify', ...) which short-circuits in main.js to
//   shell.openExternal(SHOPIFY_CONNECT_URL) and returns
//   { awaiting: 'browser' }. The token arrives back via
//   merlin.onMerlinDeepLink → merlin.runShopifyHandoff. See
//   shopify-app-review.test.js for the source-scan that pins this.
// Dismiss handle for the "Finish in your browser" prompt. The deep-link
// handler calls it the moment merlin://oauth-complete arrives so the
// result modal doesn't queue behind the stale prompt (2026-09-11).
let _dismissShopifyBrowserPrompt = null;
function runShopifyOAuthWithStore(activeBrand) {
  return merlin.runOAuth('shopify', activeBrand).then(result => {
    if (result && result.error) {
      showModal({ title: 'Connection Failed', body: friendlyError(result.error, 'Shopify'), confirmLabel: 'OK', onConfirm: () => {} });
      return;
    }
    if (result && result.awaiting === 'browser') {
      _dismissShopifyBrowserPrompt = showModal({
        title: 'Finish in your browser',
        body: 'Merlin opened Shopify in your browser. Pick the store you want to connect, then click Install. Merlin will reconnect automatically when you finish.',
        confirmLabel: 'OK',
        onConfirm: () => {},
      });
      return;
    }
    loadConnections();
  }).catch(err => {
    showModal({ title: 'Connection Failed', body: friendlyError(err.message, 'Shopify'), confirmLabel: 'OK', onConfirm: () => {} });
  });
}
// startShopifyFlow — kickoff for the Shopify install flow. The in-flight
// guard key is pinned to 'shopify:<brand>' so a double-click can't spawn
// two parallel installs.
function startShopifyFlow(activeBrand) {
  const guardKey = `shopify:${activeBrand || ''}`;
  if (_oauthInFlight.has(guardKey)) return;
  _oauthInFlight.add(guardKey);
  Promise.resolve(runShopifyOAuthWithStore(activeBrand)).finally(() => {
    _oauthInFlight.delete(guardKey);
  });
}


// onMerlinDeepLink handler — the post-install Shopify dashboard fires
// merlin://oauth-complete?handoff=<base64url>&shop=<slug> after the
// merchant completes consent. We parse the URL and dispatch to the
// shopify-handoff binary action via the run-shopify-handoff IPC; the
// resulting token is vaulted by applyExchangeResult on the main side.
//
// This is the ONLY oauth-complete deep link handler. If you add a new
// platform that uses merlin:// for handoff, branch off the action
// query param here — DO NOT register a second top-level
// onMerlinDeepLink listener (only the most recent registration wins
// for the deep-link buffer).
(function registerOAuthDeepLinkHandler() {
  if (typeof merlin === 'undefined' || typeof merlin.onMerlinDeepLink !== 'function') return;
  merlin.onMerlinDeepLink((rawURL) => {
    if (!rawURL || typeof rawURL !== 'string') return;
    let parsed;
    try { parsed = new URL(rawURL); } catch { return; }
    if (parsed.protocol !== 'merlin:') return;
    // REGRESSION GUARD (2026-04-25, security review): require a STRICT
    // host match. A previous version accepted `parsed.pathname ===
    // '//oauth-complete'` as a fallback to handle URL-parser quirks,
    // but that allowed `merlin://attacker.com//oauth-complete?...` to
    // pass — the parser lands host='attacker.com' and pathname=
    // '//oauth-complete'. The pathname disjunct fired, the host check
    // was bypassed, and the dispatch proceeded. The handoff was
    // server-side single-use so impact was DoS-class, but the bypass
    // itself was real. Strict host match closes the hole; the
    // legitimate URL `merlin://oauth-complete?handoff=…` parses with
    // host='oauth-complete' (verified in shopify-app-review.test.js).
    if (parsed.host !== 'oauth-complete') {
      // Future: dispatch other merlin:// actions here.
      return;
    }
    // The browser leg is done — close the "Finish in your browser" prompt
    // before any result modal so they don't stack (2026-09-11).
    if (typeof _dismissShopifyBrowserPrompt === 'function') {
      _dismissShopifyBrowserPrompt();
      _dismissShopifyBrowserPrompt = null;
    }
    const handoff = parsed.searchParams.get('handoff') || '';
    const shop = parsed.searchParams.get('shop') || '';
    if (!handoff || !/^[A-Za-z0-9_-]{22,86}$/.test(handoff)) {
      showModal({ title: 'Connection Failed', body: 'The Shopify install link looked malformed. Reinstall from Shopify to try again.', confirmLabel: 'OK', onConfirm: () => {} });
      return;
    }
    const activeBrand = getActiveBrandSelection();
    if (!activeBrand) {
      showModal({ title: 'Pick a brand first', body: 'Open a brand in Merlin, then click "Open in Merlin Desktop" on the Shopify dashboard again.', confirmLabel: 'OK', onConfirm: () => {} });
      return;
    }
    merlin.runShopifyHandoff(handoff, activeBrand).then(result => {
      if (result && result.error) {
        showModal({ title: 'Shopify Install Failed', body: friendlyError(result.error, 'Shopify'), confirmLabel: 'OK', onConfirm: () => {} });
        return;
      }
      const shopName = (result && result.shop) || shop || 'your store';
      showModal({
        title: 'Shopify connected',
        body: `Merlin is now connected to ${shopName}.myshopify.com.`,
        confirmLabel: 'OK',
        onConfirm: () => {},
      });
      loadConnections();
    }).catch(err => {
      showModal({ title: 'Shopify Install Failed', body: friendlyError(err.message, 'Shopify'), confirmLabel: 'OK', onConfirm: () => {} });
    });
  });
})();

// In-flight guard — prevents a double-click from launching two OAuth
// browser windows for the same platform. Cleared when the OAuth promise
// settles (success, error, or rejection).
const _oauthInFlight = new Set();
// Per-key flow tokens: a canceled-then-restarted flow for the same
// platform:brand must not have its guard or tile state torn down when the
// STALE flow finally settles (the abandoned listener can take up to 5
// minutes to time out). Each start bumps the token; every settle callback
// checks it still owns the key before touching shared state.
const _oauthFlowTokens = new Map();
let _oauthFlowSeq = 0;

// ── OAuth tile waiting state (2026-07-11) ──
// After a tile click opens the browser, the tile used to look dead for up
// to 5 minutes (re-clicks silently swallowed by the in-flight guard).
// setOAuthTileWaiting gives it a visible "Waiting…" state plus a Cancel
// affordance; clearOAuthTileWaiting restores the tile when the flow
// settles. Cancel clears the renderer guard immediately and calls
// merlin.cancelOAuth when the bridge exists (see the WIRING NOTE in
// oauth-fast-open.js: the main.js/preload.js half ships separately; until
// then the orphaned listener self-expires on its 5-minute timeout).
function setOAuthTileWaiting(tile, onCancel) {
  if (!tile || !tile.isConnected) return;
  tile.classList.add('oauth-waiting');
  const nameEl = tile.querySelector('.tile-name');
  if (nameEl) {
    if (!tile.dataset.waitingPrevName) tile.dataset.waitingPrevName = nameEl.textContent || '';
    nameEl.textContent = 'Waiting…';
  }
  if (!tile.dataset.baseTip && tile.dataset.tip) tile.dataset.baseTip = tile.dataset.tip;
  tile.dataset.tip = 'Waiting for you in the browser…';
  if (!tile.querySelector('.tile-cancel')) {
    // span, not <button>: the tile itself is a <button> and nested buttons
    // are invalid HTML with inconsistent click routing.
    const cancel = document.createElement('span');
    cancel.className = 'tile-cancel';
    cancel.setAttribute('role', 'button');
    cancel.setAttribute('tabindex', '0');
    cancel.setAttribute('aria-label', 'Cancel this sign-in');
    cancel.textContent = 'Cancel';
    const doCancel = (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
      onCancel();
    };
    cancel.addEventListener('click', doCancel);
    cancel.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') doCancel(ev);
    });
    tile.appendChild(cancel);
  }
}
function clearOAuthTileWaiting(platform) {
  let tile = null;
  try { tile = document.querySelector(`.magic-tile[data-platform="${CSS.escape(platform)}"]`); } catch {}
  if (!tile) return;
  tile.classList.remove('oauth-waiting');
  const nameEl = tile.querySelector('.tile-name');
  if (nameEl && tile.dataset.waitingPrevName) nameEl.textContent = tile.dataset.waitingPrevName;
  delete tile.dataset.waitingPrevName;
  if (tile.dataset.baseTip) tile.dataset.tip = tile.dataset.baseTip;
  const cancel = tile.querySelector('.tile-cancel');
  if (cancel) cancel.remove();
}

document.addEventListener('click', async (e) => {
  const tile = e.target.closest('.magic-tile');
  if (!tile) return;
  if (isAwaitingClientId(tile)) {
    // Not a dead click: say plainly why nothing opens.
    showToast(`${clientIdUnavailableMessage(tile)}. It turns on automatically once sign-in is ready, no update needed.`, { variant: 'info' });
    return;
  }
  if (isStubbedTile(tile)) return;
  const platform = tile.dataset.platform;
  const activeBrand = getActiveBrandSelection();
  const displayName = platformDisplayName(platform);

  if (!platform) {
    // Tile had no data-platform and no other special-case action above.
    // The bulk-upload tile (v1.19.1) used to live here; v1.19.2 replaces it
    // with window-level paste/drop into the chat composer (see "Window-level
    // paste / drag-drop" section below). Drop the click silently rather than
    // letting `_oauthInFlight.add(`${undefined}:${brand}`)` poison the guard.
    return;
  }
  if (tile.classList.contains('needs-brand')) {
    promptBrandSetupBeforeConnect(platform);
    return;
  }

  const inFlightKey = `${platform}:${activeBrand || ''}`;
  if (_oauthInFlight.has(inFlightKey)) {
    // A re-click while a flow is pending used to be swallowed in silence
    // for up to 5 minutes. Say what's happening instead.
    showToast(`Still waiting for you to finish the ${displayName} sign-in in your browser. Use Cancel on the tile to start over.`, { kind: 'info', id: 'oauth-waiting-' + inFlightKey });
    return;
  }

  if (platform === 'shopify') {
    startShopifyFlow(activeBrand);
    return;
  }

  // Meta signed in but no ad account chosen for this brand (2026-12, motion):
  // the click re-opens the account picker instead of a whole new sign-in.
  // forceSignIn: set for one synchronous click by the picker's "sign in with
  // a different Facebook login" action (startMetaSignInFromPicker).
  if (platform === 'meta' && tile.dataset.connStatus === 'needs-account' && tile.dataset.forceSignIn !== '1') {
    openMetaAccountPicker(activeBrand);
    return;
  }

  if (OAUTH_PLATFORMS.has(platform)) {
    _oauthInFlight.add(inFlightKey);
    const flowToken = (_oauthFlowSeq += 1);
    _oauthFlowTokens.set(inFlightKey, flowToken);
    const isCurrentFlow = () => _oauthFlowTokens.get(inFlightKey) === flowToken;
    setOAuthTileWaiting(tile, () => {
      // Cancel: invalidate this flow so its eventual settle (cancel ack,
      // or the 5-minute timeout when the cancel bridge isn't wired yet)
      // can't touch the guard or the tile, then free the click path.
      _oauthFlowTokens.delete(inFlightKey);
      _oauthInFlight.delete(inFlightKey);
      clearOAuthTileWaiting(platform);
      try { merlin.cancelOAuth?.(platform, activeBrand); } catch {}
      showToast('Sign-in canceled. You can close the browser tab it opened.', { kind: 'info' });
    });
    merlin.runOAuth(platform, activeBrand).then(result => {
      if (!isCurrentFlow()) return; // canceled (and maybe restarted): stay quiet
      if (result.error) {
        // The user's own cancel is not a failure: no modal for the sentinel.
        if (!String(result.error).includes('oauth_canceled_by_user')) {
          showModal({ title: 'Connection Failed', body: friendlyError(result.error, displayName), confirmLabel: 'OK', onConfirm: () => {} });
        }
      } else {
        loadConnections();
        // Meta login could not tell which ad account is this brand's
        // (2026-12, motion, phase 2): the exchange finished with no account
        // saved. Ask now, after the exchange, never on the click path.
        if (platform === 'meta' && result.needsAccountChoice) {
          showMetaAccountChoiceModal(activeBrand, result.accounts, result.accountChoiceReason);
        }
      }
    }).catch(err => {
      if (!isCurrentFlow()) return;
      showModal({ title: 'Connection Failed', body: friendlyError(err.message, displayName), confirmLabel: 'OK', onConfirm: () => {} });
    }).finally(() => {
      if (!isCurrentFlow()) return;
      _oauthFlowTokens.delete(inFlightKey);
      _oauthInFlight.delete(inFlightKey);
      clearOAuthTileWaiting(platform);
    });
    return;
  }

  const customConnect = CUSTOM_CONNECT_HANDLERS[platform];
  if (customConnect) {
    customConnect(activeBrand);
    return;
  }

  const apiDef = API_KEY_PLATFORMS[platform];
  if (apiDef) {
    // API key entry via modal — build body as real DOM nodes and pass the
    // wrapper directly via bodyNode. Prior version stringified to innerHTML,
    // which defeated the point.
    const wrapper = document.createElement('div');
    if (apiDef.url) {
      wrapper.appendChild(document.createTextNode('Paste your API key below. '));
      const link = document.createElement('a');
      link.href = apiDef.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.style.color = 'var(--accent)';
      link.textContent = 'Get your key here';
      wrapper.appendChild(link);
    } else {
      wrapper.appendChild(document.createTextNode('Paste your API key or webhook URL below.'));
    }

    showModal({
      title: `Connect ${apiDef.label}`,
      bodyNode: wrapper,
      inputPlaceholder: apiDef.placeholder,
      confirmLabel: apiDef.verify ? 'Verify and save' : 'Save',
      cancelLabel: 'Cancel',
      onConfirm: async (value) => {
        if (!value || value.trim().length < 5) { showModalError('Key is too short'); throw new Error('validation'); }
        if (apiDef.verify) {
          // Verify-then-save: the key is only stored once the platform accepts
          // it (see verify-openai-ads-key in main.js). Rule 6: the engine's
          // message still passes through friendlyErrorPlain before render.
          let vr;
          try { vr = await merlin[apiDef.verify](value.trim(), activeBrand); } catch { vr = null; }
          if (vr && vr.success) { loadConnections(); return; }
          showModalError(friendlyErrorPlain((vr && vr.error) || 'Could not verify that key', apiDef.label));
          throw new Error('verify-failed');
        }
        const result = await merlin.saveConfigField(apiDef.key, value.trim(), activeBrand);
        if (result.success) {
          loadConnections();
          return;
        }
        // REGRESSION GUARD (2026-04-27, postscript-save-broken incident):
        // surface the failure INSIDE the still-open input modal via
        // showModalError. The previous code called showModal({title:'Error'…})
        // which queued behind the active input modal and never displayed,
        // so a save rejection (e.g. "Unknown config field" when a key is
        // missing from CONFIG_FIELD_ALLOWLIST) looked exactly like
        // "nothing happened" to the user. Match the inline-error pattern
        // every other tile save uses (Shopify, Meta manual key, etc.).
        showModalError(result.error || 'Failed to save');
        throw new Error('save-failed');
      },
    });
    return;
  }
});

// ── Window-level paste / drag-drop → chat-input attachment chips ───
//
// v1.19.2 retired the dedicated "Bulk upload" tile. Modern apps (Linear,
// Slack, ChatGPT desktop, Claude.ai, Cursor) all handle file input as
// window-level paste/drop into the composer — the LLM sees the attachments
// alongside the user's typed context and decides routing (file with a
// product, QA-review, embed in an ad brief, etc.).
//
// What this section does:
//   1. window-level paste handler — image clipboard items materialize to
//      assets/brands/<active>/inbox/ via the new `materialize-pasted-blob`
//      IPC. File items in clipboardData.files (Finder/Explorer copy) skip
//      the materialize step and use the OS path directly.
//   2. window-level drag-drop overlay — full-window dim with a centered
//      "Drop files to attach to chat" card. Counter pattern prevents the
//      flicker that single-boolean impls produce when the cursor crosses
//      child elements.
//   3. attachment chips — one chip per attached file above the textarea,
//      thumbnail + filename + size + remove (×). When the user sends a
//      message, paths get appended to the outgoing text as a structured
//      "Attached files:" block so Claude can Read each file as multimodal
//      context.
//
// IPC backend (`bulk-upload-assets`) is unchanged — the LLM can still call
// it explicitly via the new `bulk_upload` MCP tool when batch product
// routing is the right move (5+ files + clear "file these" intent).

const ATTACHMENT_MAX_BYTES_PER_FILE = 500 * 1024 * 1024; // mirrors bulk-upload BULK_UPLOAD_MAX_BYTES_PER_FILE
const PASTED_BLOB_MAX_BYTES = 25 * 1024 * 1024;          // 25 MB cap for clipboard images — RAM, not disk
const MEDIA_EXT_RE = /\.(png|jpe?g|gif|webp|heic|heif|mp4|mov|webm|m4v|avi)$/i;

let _attachmentDragCounter = 0;
// _attachments — ordered list of { id, name, path, size, mimeType } for the
// chips currently shown above the composer. Cleared after send.
const _attachments = [];
let _nextAttachmentId = 1;

function getChatDropOverlay() {
  return document.getElementById('chat-drop-overlay');
}

function showChatDropOverlay() {
  const el = getChatDropOverlay();
  if (el) el.classList.add('active');
}

function hideChatDropOverlay() {
  const el = getChatDropOverlay();
  if (el) el.classList.remove('active');
  _attachmentDragCounter = 0;
}

function getAttachmentRow() {
  return document.getElementById('attachment-row');
}

// formatBytes — human-readable file size for the chip (e.g. "1.2 MB", "340 KB").
// Rounds to 1 decimal for MB/GB, integer for KB to keep the chip compact.
function formatBytes(n) {
  if (typeof n !== 'number' || !isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

// truncateName — clip the visible name to 24 chars, preserving the extension
// so a 60-char "campaign_overview_final_v3.png" still reads as "...final_v3.png".
function truncateName(name, max = 24) {
  if (typeof name !== 'string') return '';
  if (name.length <= max) return name;
  const dot = name.lastIndexOf('.');
  if (dot > 0 && dot > name.length - 8) {
    const ext = name.slice(dot);
    const stemBudget = Math.max(1, max - ext.length - 1);
    return name.slice(0, stemBudget) + '…' + ext;
  }
  return name.slice(0, max - 1) + '…';
}

// hasMediaExt — front-line filter for paths the user dragged in. We mirror
// the bulk-upload allowlist so a chip never accepts a file the IPC backend
// will later reject. MIME from `File.type` is OS-derived and unreliable —
// extension is what we trust.
function hasMediaExt(name) {
  return typeof name === 'string' && MEDIA_EXT_RE.test(name);
}

// renderAttachments — re-paint the chip row from _attachments. Cheap to
// re-render fully (chip count is bounded by sanity caps elsewhere) and
// avoids the partial-update bug class.
function renderAttachments() {
  const row = getAttachmentRow();
  if (!row) return;
  row.replaceChildren();
  if (_attachments.length === 0) {
    row.classList.add('hidden');
    return;
  }
  row.classList.remove('hidden');
  for (const att of _attachments) {
    const chip = document.createElement('div');
    chip.className = 'attachment-chip';
    chip.dataset.attachmentId = String(att.id);

    const thumb = document.createElement('div');
    thumb.className = 'attachment-chip-thumb';
    const lower = (att.name || '').toLowerCase();
    const isImage = /\.(png|jpe?g|gif|webp)$/i.test(lower);
    const isVideo = /\.(mp4|mov|webm|m4v|avi)$/i.test(lower);
    if (isImage && att.path) {
      const img = document.createElement('img');
      // Electron renderer with webSecurity:true allows file:// for local files
      // referenced by the user's own action (paste/drop). The img is not
      // loaded cross-origin and has no scripting affordance — same pattern
      // the existing chat-paste flow uses (savePastedMedia → reader.result).
      img.src = 'file://' + att.path.replace(/\\/g, '/');
      img.alt = att.name || '';
      thumb.appendChild(img);
    } else if (isVideo) {
      // Generic film-strip glyph — browsers cannot reliably render an inline
      // video preview without playback overhead, so a static icon is both
      // faster and clearer about "this is a video clip you attached".
      thumb.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="6" width="18" height="12" rx="2"/><path d="M10 10l5 2-5 2z" fill="currentColor"/></svg>';
    } else {
      // HEIC/HEIF and other non-previewable image formats fall here. Use a
      // generic image icon so the user still gets a visual confirmation that
      // their file landed in the chip set.
      thumb.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>';
    }
    chip.appendChild(thumb);

    const meta = document.createElement('div');
    meta.className = 'attachment-chip-meta';
    const nameEl = document.createElement('span');
    nameEl.className = 'attachment-chip-name';
    nameEl.title = att.name || '';
    nameEl.textContent = truncateName(att.name || '');
    const sizeEl = document.createElement('span');
    sizeEl.className = 'attachment-chip-size';
    sizeEl.textContent = formatBytes(att.size);
    meta.appendChild(nameEl);
    meta.appendChild(sizeEl);
    chip.appendChild(meta);

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'attachment-chip-remove';
    close.setAttribute('aria-label', `Remove ${att.name || 'attachment'}`);
    close.textContent = '×';
    close.addEventListener('click', (ev) => {
      ev.preventDefault();
      removeAttachment(att.id);
    });
    chip.appendChild(close);

    row.appendChild(chip);
  }
}

function addAttachment(att) {
  if (!att || typeof att.path !== 'string' || !att.path) return;
  // Dedup — same path attached twice in one composition is almost never
  // intentional and makes the LLM see the file twice in the prompt.
  if (_attachments.some((a) => a.path === att.path)) return;
  _attachments.push({
    id: _nextAttachmentId++,
    name: att.name || 'file',
    path: att.path,
    size: typeof att.size === 'number' ? att.size : 0,
    mimeType: att.mimeType || '',
  });
  renderAttachments();
}

function removeAttachment(id) {
  const idx = _attachments.findIndex((a) => a.id === id);
  if (idx === -1) return;
  _attachments.splice(idx, 1);
  renderAttachments();
}

function clearAttachments() {
  if (_attachments.length === 0) return;
  _attachments.length = 0;
  renderAttachments();
}

// _getAttachmentsForSend — exposed for sendMessage() to drain the chip set
// when the user hits Enter. Returns a SHALLOW COPY so a caller iterating
// the list while we splice it (we don't, but defensively) wouldn't break.
function _getAttachmentsForSend() {
  return _attachments.slice();
}

// formatAttachmentsForMessage — append "Attached files:" block to the user
// text so Claude sees the file paths and can Read each one. We use absolute
// paths so the agent never has to resolve relative-to-cwd. Intentionally
// plain text rather than markdown image embeds — Claude's Read tool prefers
// raw paths and the SDK has no multimodal slot in our send-message IPC.
function formatAttachmentsForMessage(text, attachments) {
  if (!attachments || attachments.length === 0) return text;
  // REGRESSION GUARD (2026-04-29, Gitar PR #143 finding 3): null-guard the
  // path lookup so a malformed entry that bypasses addAttachment's check
  // can't surface as `- undefined` in the outgoing message. Mirrors the
  // defensive shape in the paste-drop.js test target — keep both copies
  // (renderer vs pure helper) in lockstep so the test surface stays valid.
  const lines = attachments.map((a) => `- ${a && a.path ? a.path : ''}`);
  const header = attachments.length === 1 ? 'Attached file:' : 'Attached files:';
  const body = `${header}\n${lines.join('\n')}`;
  if (!text || !text.trim()) return body;
  return `${text}\n\n${body}`;
}

// materializePastedBlob — turn a clipboard image File (no `.path`, just
// in-memory bytes) into an on-disk file at assets/brands/<brand>/inbox/.
// Returns the new attachment record on success, null on failure (with a
// friendly modal already shown).
async function materializePastedBlob(file, brand) {
  if (!file) return null;
  if (typeof file.size === 'number' && file.size > PASTED_BLOB_MAX_BYTES) {
    showModalError(`Pasted image is too large (max ${(PASTED_BLOB_MAX_BYTES / (1024 * 1024)).toFixed(0)} MB).`);
    return null;
  }
  // FileReader → base64 round-trip. We strip the `data:<mime>;base64,` prefix
  // before sending so the IPC payload is just the encoded bytes; the main-
  // process handler re-derives the MIME from a separate field rather than
  // re-parsing the data URL (smaller, easier to validate).
  const reader = new FileReader();
  const base64Data = await new Promise((resolve, reject) => {
    reader.onload = () => {
      const result = String(reader.result || '');
      const idx = result.indexOf(';base64,');
      if (idx === -1) { reject(new Error('paste-decode-failed')); return; }
      resolve(result.slice(idx + ';base64,'.length));
    };
    reader.onerror = () => reject(new Error('paste-read-failed'));
    reader.readAsDataURL(file);
  }).catch((err) => {
    showModalError(friendlyError(err && err.message ? err.message : 'Could not read pasted image.', 'paste'));
    return null;
  });
  if (!base64Data) return null;
  let result;
  try {
    result = await merlin.materializePastedBlob({
      brand,
      mimeType: file.type || '',
      base64Data,
    });
  } catch (err) {
    showModalError(friendlyError(err && err.message ? err.message : String(err), 'paste'));
    return null;
  }
  if (!result || result.error) {
    showModalError(friendlyError((result && result.error) || 'Paste failed', 'paste'));
    return null;
  }
  return { name: result.name, path: result.path, size: result.size, mimeType: file.type || '' };
}

// attachOsFile — for files that already have an OS path (drag-drop from
// Finder/Explorer, or clipboard items copied as files). No materialize step
// needed — we just validate the extension + push a chip.
function attachOsFile(file) {
  if (!file) return false;
  const filepath = file.path || '';
  if (!filepath) return false;
  const name = file.name || '';
  if (!hasMediaExt(name) && !hasMediaExt(filepath)) return false;
  const size = typeof file.size === 'number' ? file.size : 0;
  if (size > ATTACHMENT_MAX_BYTES_PER_FILE) {
    showModalError(`File too large (max ${(ATTACHMENT_MAX_BYTES_PER_FILE / (1024 * 1024)).toFixed(0)} MB).`);
    return false;
  }
  addAttachment({ name, path: filepath, size, mimeType: file.type || '' });
  return true;
}

// Window-level PASTE handler. Image clipboard items materialize, file items
// in clipboardData.files use OS path directly. Plain text falls through to
// default textarea-paste behavior.
window.addEventListener('paste', async (e) => {
  if (!e.clipboardData) return;
  const items = e.clipboardData.items ? Array.from(e.clipboardData.items) : [];
  const files = e.clipboardData.files ? Array.from(e.clipboardData.files) : [];

  // Path 1: clipboardData.files (user copied a file from Finder/Explorer).
  // These have `.path` so we can chip them without materializing.
  if (files.length > 0) {
    let attached = false;
    for (const f of files) {
      if (attachOsFile(f)) attached = true;
    }
    if (attached) {
      e.preventDefault();
      return;
    }
  }

  // Path 2: image items in clipboardData.items (screenshot / "copy image").
  // No `.path`; we materialize via IPC into the brand's inbox/.
  //
  // REGRESSION GUARD (2026-04-29, Gitar PR #143 finding 1): the DataTransfer
  // spec says items become unavailable after the event dispatch completes —
  // and `await materializePastedBlob(...)` yields the microtask queue past
  // that boundary. If we extract files INSIDE the async loop via
  // `it.getAsFile()` after the first await, only the first image is
  // reliably materialized; subsequent calls return null and silently skip.
  // Fix: drain every File object synchronously BEFORE any await. Today's
  // clipboards rarely produce multi-image pastes (so the bug was latent),
  // but multi-region screenshot tools and Shottr-style "copy all crops" do
  // surface this; the cost of the fix is one filter() pass.
  const imageFiles = items
    .filter((it) => it && it.type && it.type.startsWith('image/'))
    .map((it) => (typeof it.getAsFile === 'function' ? it.getAsFile() : null))
    .filter(Boolean);
  if (imageFiles.length === 0) return; // text-only paste — let textarea handle it
  e.preventDefault();
  const brand = getActiveBrandSelection();
  if (!brand) {
    showModal({
      title: 'Pick a brand first',
      body: 'Pasted images get saved to the active brand\'s inbox so Merlin can reuse them later. Switch to (or create) a brand and paste again.',
      confirmLabel: 'OK',
      onConfirm: () => {},
    });
    return;
  }
  for (const file of imageFiles) {
    const att = await materializePastedBlob(file, brand);
    if (att) addAttachment(att);
  }
});

// Window-level DRAG/DROP handlers. Counter pattern (not boolean) avoids
// flicker as the cursor crosses child elements — every child transition
// fires dragleave on the parent.
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer) return;
  const types = Array.from(e.dataTransfer.types || []);
  if (!types.includes('Files')) return;
  _attachmentDragCounter += 1;
  if (_attachmentDragCounter === 1) showChatDropOverlay();
});
window.addEventListener('dragleave', (e) => {
  if (!e.dataTransfer) return;
  _attachmentDragCounter = Math.max(0, _attachmentDragCounter - 1);
  if (_attachmentDragCounter === 0) hideChatDropOverlay();
});
window.addEventListener('dragover', (e) => {
  if (!e.dataTransfer) return;
  const types = Array.from(e.dataTransfer.types || []);
  if (!types.includes('Files')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});
window.addEventListener('drop', (e) => {
  if (!e.dataTransfer) return;
  const types = Array.from(e.dataTransfer.types || []);
  if (!types.includes('Files')) return;
  e.preventDefault();
  hideChatDropOverlay();
  const files = Array.from(e.dataTransfer.files || []);
  if (files.length === 0) return;

  let attached = 0;
  let rejected = 0;
  for (const f of files) {
    if (attachOsFile(f)) attached++;
    else rejected++;
  }
  if (attached === 0 && rejected > 0) {
    showModalError('Drop only images or videos (PNG, JPG, GIF, WebP, HEIC, MP4, MOV, WebM, M4V, AVI).');
  }
});

// Manual API key modal for Meta — escape hatch for users with a long-lived
// access token (e.g. from Graph API Explorer, System User, or a pre-existing
// business integration). Normal flow is OAuth (runOAuth). This single-step
// flow saves the token, then asks the binary to auto-resolve ad account /
// page / pixel via `meta-discover` — same discovery the OAuth path uses.
// Users never type an ad account ID: the token already knows it.
function showMetaApiKeyModal(activeBrand) {
  // Build body as real DOM nodes so the Graph API Explorer link is clickable
  // rather than a stringified URL embedded in prose. Matches the pattern used
  // by the API_KEY_PLATFORMS modal above.
  const metaBody = document.createElement('div');
  metaBody.appendChild(document.createTextNode('Paste your Meta access token. '));
  const metaLink = document.createElement('a');
  metaLink.href = 'https://developers.facebook.com/tools/explorer/';
  metaLink.target = '_blank';
  metaLink.rel = 'noopener noreferrer';
  metaLink.style.color = 'var(--accent)';
  metaLink.textContent = 'Get one from the Graph API Explorer';
  metaBody.appendChild(metaLink);
  metaBody.appendChild(document.createTextNode('.'));

  showModal({
    title: 'Meta — Access Token',
    bodyNode: metaBody,
    inputPlaceholder: 'EAAL…',
    confirmLabel: 'Connect',
    onConfirm: async (tokenValue) => {
      if (!tokenValue || tokenValue.trim().length < 20) { showModalError('Token looks too short'); throw new Error('validation'); }
      const token = tokenValue.trim();
      const r1 = await merlin.saveConfigField('metaAccessToken', token, activeBrand);
      if (!r1.success) { showModalError(friendlyError(r1.error || 'Failed to save token', 'Meta')); throw new Error('save'); }
      const d = await merlin.discoverMetaIds(activeBrand);
      // REGRESSION GUARD (2026-06-30, Rule 6 sweep): d.error / r1.error can be a
      // raw execFile "Command failed: <full Merlin.exe path> --config … --cmd {…}"
      // or a raw vault/fs message. friendlyError has a dedicated Command-failed
      // branch — route through it so the modal never shows the binary command line.
      if (d.error) { showModalError(friendlyError(d.error, 'Meta')); throw new Error('discover'); }
      if (d.needsAccountChoice) {
        // Token is saved; the account is not. Ask which one (2026-12, motion).
        setTimeout(() => showMetaAccountChoiceModal(activeBrand, d.accounts, d.reason), 0);
        return;
      }
      loadConnections();
    },
  });
}

// REGRESSION GUARD (2026-11-27 lalaandleo / nourishkings, 2026-12 motion,
// wrong-ad-account-bound): when discovery or the OAuth login cannot tell which
// ad account is this brand's, the main process saves NO account and returns
// needsAccountChoice + the visible accounts + a reason. Show them as clickable
// rows and let the USER pick; never auto-pick or persist the first one. The
// pick re-runs discovery pinned to that id (recorded as metaAdAccountSource
// "user-choice"), so page and pixel are ranked against the right account and
// the engine still refuses an id the token cannot see. Account names are
// rendered with textContent only (they come from Meta, not from us).
const META_ACCOUNT_CHOICE_COPY = {
  'no-match': 'None of the Meta ad accounts this login can see is named like this brand, so Merlin did not pick one and saved no account. Choose this brand\'s ad account.',
  'single-account-unconfirmed': 'This Meta login can see one ad account, but it is not named like this brand and other brands here already use Meta (or the account is not active), so Merlin did not pick it. Choose it only if it is this brand\'s account.',
  'multiple-matches': 'More than one Meta ad account is named like this brand, so Merlin did not pick one and saved no account. Choose the right one.',
  'stored-not-visible': 'The ad account this brand was connected to is not visible to this Meta login. Nothing was changed. Sign in as a user with access to it, or choose this brand\'s account below.',
  'stored-shared': 'The ad account saved for this brand is also connected to another brand and was never confirmed for this one. Choose this brand\'s ad account (it can be the same one if that is right).',
};

function metaAccountChoiceCopy(reason) {
  return META_ACCOUNT_CHOICE_COPY[reason] || META_ACCOUNT_CHOICE_COPY['no-match'];
}

// Re-open the picker from the Meta tile when an account still needs choosing.
// Discovery without a pin either resolves cleanly (stored / name match, which
// persists) or returns the list again.
async function openMetaAccountPicker(activeBrand) {
  let d;
  try { d = await merlin.discoverMetaIds(activeBrand); } catch (err) { d = { error: (err && err.message) || 'discover failed' }; }
  if (d && d.error) {
    showModal({ title: 'Meta', body: friendlyError(d.error, 'Meta'), confirmLabel: 'OK', onConfirm: () => {} });
    loadConnections();
    return;
  }
  if (d && d.needsAccountChoice) { showMetaAccountChoiceModal(activeBrand, d.accounts, d.reason); return; }
  loadConnections();
}

function metaTileEl() {
  try { return document.querySelector('.magic-tile[data-platform="meta"]'); } catch { return null; }
}

// Start a normal Meta sign-in from the picker through the tile click path
// (in-flight guard, waiting state, cancel, post-exchange picker). The flag
// only lives for the synchronous dispatch, so it can never stick.
function startMetaSignInFromPicker() {
  const tile = metaTileEl();
  if (!tile) return;
  tile.dataset.forceSignIn = '1';
  try { tile.click(); } finally { delete tile.dataset.forceSignIn; }
}

function showMetaAccountChoiceModal(activeBrand, accounts, reason) {
  const list = Array.isArray(accounts) ? accounts : [];
  const body = document.createElement('div');
  const intro = document.createElement('p');
  intro.className = 'meta-account-choice-intro';
  intro.textContent = metaAccountChoiceCopy(reason);
  body.appendChild(intro);

  let selectedId = '';
  const group = document.createElement('div');
  group.className = 'meta-account-choice-list';
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', 'Meta ad accounts');
  const rows = [];
  for (const a of list) {
    if (!a || typeof a.id !== 'string') continue;
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'meta-account-choice';
    row.setAttribute('role', 'radio');
    row.setAttribute('aria-checked', 'false');
    row.dataset.accountId = a.id;
    const name = document.createElement('span');
    name.className = 'meta-account-choice-name';
    name.textContent = a.name || '(unnamed account)';
    const meta = document.createElement('span');
    meta.className = 'meta-account-choice-meta';
    meta.textContent = a.status ? `${a.id} · ${a.status}` : a.id;
    row.appendChild(name);
    row.appendChild(meta);
    row.addEventListener('click', () => {
      selectedId = a.id;
      manual.value = '';
      for (const r of rows) r.setAttribute('aria-checked', r === row ? 'true' : 'false');
      showModalError('');
    });
    rows.push(row);
    group.appendChild(row);
  }
  if (rows.length) body.appendChild(group);

  // Secondary: a manual id, for an account this login lists under another name.
  const manualLabel = document.createElement('label');
  manualLabel.className = 'meta-account-choice-manual';
  manualLabel.textContent = 'Or enter an ad account id';
  const manual = document.createElement('input');
  manual.type = 'text';
  manual.placeholder = 'act_1234567890';
  manual.autocomplete = 'off';
  manual.addEventListener('input', () => {
    if (manual.value.trim()) { selectedId = ''; for (const r of rows) r.setAttribute('aria-checked', 'false'); }
  });
  manualLabel.appendChild(manual);
  body.appendChild(manualLabel);

  // stored-not-visible (2026-12, phase 3): the usual fix is signing in as the
  // Facebook user who can see the brand account. Reuses the Meta tile sign-in
  // (fast-open, browser-first in main), so no subprocess on this click path.
  let dismiss = () => {};
  if (reason === 'stored-not-visible' && metaTileEl()) {
    const relogin = document.createElement('button');
    relogin.type = 'button';
    relogin.className = 'meta-account-choice-relogin';
    relogin.textContent = 'Sign in with a different Facebook login';
    relogin.addEventListener('click', () => { dismiss(); startMetaSignInFromPicker(); });
    body.appendChild(relogin);
  }

  dismiss = showModal({
    title: 'Meta: Which ad account is this brand\'s?',
    bodyNode: body,
    confirmLabel: 'Use this account',
    cancelLabel: 'Not now',
    onConfirm: async () => {
      const id = (selectedId || manual.value || '').trim();
      if (!id) { showModalError('Choose an ad account from the list.'); throw new Error('validation'); }
      if (!/^(act_)?\d{1,30}$/.test(id)) { showModalError('Ad account ids look like act_1234567890.'); throw new Error('validation'); }
      const d = await merlin.discoverMetaIds(activeBrand, id);
      if (d.error) { showModalError(friendlyError(d.error, 'Meta')); throw new Error('discover'); }
      if (d.needsAccountChoice) { showModalError('That account could not be confirmed. Choose one from the list.'); throw new Error('choice'); }
      loadConnections();
    },
    // Dismissed: the token stays saved with no account chosen. Refresh so the
    // tile shows "choose account" (metaAccountChoicePending) and offers this
    // picker again on click.
    onCancel: () => { loadConnections(); },
  });
}

// AppLovin two-key modal — used by the right-click override on the AppLovin
// tile. MAX is publisher (monetization), AppDiscovery is advertiser (UA).
// Either key alone is a valid connection; both is fine for dual-role users.
function showApplovinApiKeyModal(activeBrand) {
  showModal({
    title: 'AppLovin — MAX Report Key',
    body: 'Paste your MAX (publisher) report key. Leave blank if you only use AppDiscovery. (Step 1 of 2)',
    inputPlaceholder: 'MAX report key (optional)',
    confirmLabel: 'Next',
    onConfirm: async (maxValue) => {
      const maxKey = (maxValue || '').trim();
      setTimeout(() => {
        showModal({
          title: 'AppLovin — AppDiscovery Report Key',
          body: 'Paste your AppDiscovery (advertiser) report key. Leave blank if you only use MAX. (Step 2 of 2)',
          inputPlaceholder: 'AppDiscovery report key (optional)',
          confirmLabel: 'Save',
          onConfirm: async (adValue) => {
            const adKey = (adValue || '').trim();
            if (!maxKey && !adKey) { showModalError('Enter at least one key'); throw new Error('validation'); }
            if (maxKey) {
              const r = await merlin.saveConfigField('applovinMaxReportKey', maxKey, activeBrand);
              if (!r.success) { showModalError(r.error || 'Failed to save MAX key'); throw new Error('save'); }
            }
            if (adKey) {
              const r = await merlin.saveConfigField('applovinAdReportKey', adKey, activeBrand);
              if (!r.success) { showModalError(r.error || 'Failed to save AppDiscovery key'); throw new Error('save'); }
            }
            loadConnections();
          },
        });
      }, 0);
    },
  });
}

// Rokt connect modal — three chained steps (App ID -> App Secret -> Account ID),
// because Rokt's BYOK reporting credentials are three fields, not one (so it
// can't use the generic single-field API_KEY_PLATFORMS modal). Each field is
// saved via save-config-field; the App Secret is vaulted (VAULT_SENSITIVE_KEYS).
// Like every other API-key tile, the connection dot lights on save; a live
// validation pass is the tracked verify-on-save follow-up (the user can also run
// mcp__merlin__rokt action "verify" to validate immediately).
function showRoktConnectModal(activeBrand) {
  showModal({
    title: 'Rokt — App ID',
    body: 'Enter your Rokt App ID from my.rokt.com (One Platform → your integration App). Requires an active Rokt advertiser account. (Step 1 of 3)',
    inputPlaceholder: 'Rokt App ID',
    confirmLabel: 'Next',
    cancelLabel: 'Cancel',
    onConfirm: async (v1) => {
      const appId = (v1 || '').trim();
      if (!appId) { showModalError('Enter your App ID'); throw new Error('validation'); }
      setTimeout(() => {
        showModal({
          title: 'Rokt — App Secret',
          body: 'Enter your Rokt App Secret. It is stored encrypted and never shown again. (Step 2 of 3)',
          inputPlaceholder: 'Rokt App Secret',
          confirmLabel: 'Next',
          cancelLabel: 'Cancel',
          onConfirm: async (v2) => {
            const appSecret = (v2 || '').trim();
            if (!appSecret) { showModalError('Enter your App Secret'); throw new Error('validation'); }
            setTimeout(() => {
              showModal({
                title: 'Rokt — Account ID',
                body: 'Enter your Rokt Account ID (the advertiser account these reports cover). (Step 3 of 3)',
                inputPlaceholder: 'Rokt Account ID',
                confirmLabel: 'Save',
                cancelLabel: 'Cancel',
                onConfirm: async (v3) => {
                  const accountId = (v3 || '').trim();
                  if (!accountId) { showModalError('Enter your Account ID'); throw new Error('validation'); }
                  let r = await merlin.saveConfigField('roktAppId', appId, activeBrand);
                  if (!r.success) { showModalError(r.error || 'Failed to save App ID'); throw new Error('save'); }
                  r = await merlin.saveConfigField('roktAppSecret', appSecret, activeBrand);
                  if (!r.success) { showModalError(r.error || 'Failed to save App Secret'); throw new Error('save'); }
                  r = await merlin.saveConfigField('roktAccountId', accountId, activeBrand);
                  if (!r.success) { showModalError(r.error || 'Failed to save Account ID'); throw new Error('save'); }
                  loadConnections();
                },
              });
            }, 0);
          },
        });
      }, 0);
    },
  });
}

// PostHog needs three brand-scoped fields (Personal API Key + numeric Project
// ID + optional host), so like Rokt it can't use the single-field
// API_KEY_PLATFORMS modal. posthogApiKey is vaulted (VAULT_SENSITIVE_KEYS);
// projectId/host are non-secret identifiers (CONFIG_FIELD_ALLOWLIST only). Host
// is optional and defaults to US Cloud server-side (posthog.go). The connection
// dot lights on save; the token is validated on the first insights pull
// (posthog.go returns a friendly "missing permissions" message on a bad key).
function showPosthogConnectModal(activeBrand) {
  showModal({
    title: 'PostHog: Personal API Key',
    body: 'Paste a PostHog Personal API Key with the "Query Read" + "Project Read" scopes (PostHog -> Settings -> Personal API Keys). It is stored encrypted and never shown again. (Step 1 of 3)',
    inputPlaceholder: 'phx_… (Personal API Key)',
    confirmLabel: 'Next',
    cancelLabel: 'Cancel',
    onConfirm: async (v1) => {
      const apiKey = (v1 || '').trim();
      if (!apiKey) { showModalError('Enter your Personal API Key'); throw new Error('validation'); }
      setTimeout(() => {
        showModal({
          title: 'PostHog: Project ID',
          body: 'Enter your numeric PostHog Project ID (PostHog -> Settings -> Project -> Project ID). (Step 2 of 3)',
          inputPlaceholder: 'e.g. 12345',
          confirmLabel: 'Next',
          cancelLabel: 'Cancel',
          onConfirm: async (v2) => {
            const projectId = (v2 || '').trim();
            if (!projectId) { showModalError('Enter your Project ID'); throw new Error('validation'); }
            // PostHog project ids are numeric; reject anything else so a pasted
            // project NAME or URL fails here (in the modal) instead of silently
            // 404-ing on the first insights pull (per Gitar review on PR #284).
            if (!/^\d+$/.test(projectId)) { showModalError('Project ID must be a number (e.g. 12345), found in PostHog -> Settings -> Project'); throw new Error('validation'); }
            setTimeout(() => {
              showModal({
                title: 'PostHog: Host (optional)',
                body: 'Enter your PostHog host ONLY if you self-host or use EU Cloud (e.g. https://eu.posthog.com). Leave blank for US Cloud (us.posthog.com). (Step 3 of 3)',
                inputPlaceholder: 'Leave blank for US Cloud',
                confirmLabel: 'Save',
                cancelLabel: 'Cancel',
                onConfirm: async (v3) => {
                  const host = (v3 || '').trim();
                  let r = await merlin.saveConfigField('posthogApiKey', apiKey, activeBrand);
                  if (!r.success) { showModalError(r.error || 'Failed to save API Key'); throw new Error('save'); }
                  r = await merlin.saveConfigField('posthogProjectId', projectId, activeBrand);
                  if (!r.success) { showModalError(r.error || 'Failed to save Project ID'); throw new Error('save'); }
                  if (host) {
                    r = await merlin.saveConfigField('posthogHost', host, activeBrand);
                    if (!r.success) { showModalError(r.error || 'Failed to save Host'); throw new Error('save'); }
                  }
                  loadConnections();
                },
              });
            }, 0);
          },
        });
      }, 0);
    },
  });
}

// Yotpo connect modal — two chained steps (App Key -> Secret Key). Yotpo's
// BYOK reporting credentials are two fields, so it can't use the generic
// single-field API_KEY_PLATFORMS modal (same pattern as Rokt). Both fields
// are vaulted (VAULT_SENSITIVE_KEYS); the connection dot lights on save and
// yotpo-verify validates live. See yotpo.go.
function showYotpoConnectModal(activeBrand) {
  showModal({
    title: 'Yotpo — App Key',
    body: 'Enter your Yotpo App Key (Yotpo admin → Settings → General Settings → App Key). (Step 1 of 2)',
    inputPlaceholder: 'Yotpo App Key',
    confirmLabel: 'Next',
    cancelLabel: 'Cancel',
    onConfirm: async (v1) => {
      const appKey = (v1 || '').trim();
      if (!appKey) { showModalError('Enter your App Key'); throw new Error('validation'); }
      setTimeout(() => {
        showModal({
          title: 'Yotpo — Secret Key',
          body: 'Enter your Yotpo Secret Key (same page as the App Key). It is stored encrypted and never shown again. (Step 2 of 2)',
          inputPlaceholder: 'Yotpo Secret Key',
          confirmLabel: 'Save',
          cancelLabel: 'Cancel',
          onConfirm: async (v2) => {
            const secretKey = (v2 || '').trim();
            if (!secretKey) { showModalError('Enter your Secret Key'); throw new Error('validation'); }
            let r = await merlin.saveConfigField('yotpoAppKey', appKey, activeBrand);
            if (!r.success) { showModalError(r.error || 'Failed to save App Key'); throw new Error('save'); }
            r = await merlin.saveConfigField('yotpoSecretKey', secretKey, activeBrand);
            if (!r.success) { showModalError(r.error || 'Failed to save Secret Key'); throw new Error('save'); }
            loadConnections();
          },
        });
      }, 0);
    },
  });
}

// Sesami connect modal — three chained steps (Personal Access Token ->
// Client ID -> Shop ID). Sesami's API requires all three on every call, so
// it can't use the single-field API_KEY_PLATFORMS modal. All three fields
// are vaulted (VAULT_SENSITIVE_KEYS). See sesami.go.
function showSesamiConnectModal(activeBrand) {
  showModal({
    title: 'Sesami — Personal Access Token',
    body: 'Paste your Sesami Personal Access Token (Sesami admin → Settings → API). It is stored encrypted and never shown again. (Step 1 of 3)',
    inputPlaceholder: 'Sesami Personal Access Token',
    confirmLabel: 'Next',
    cancelLabel: 'Cancel',
    onConfirm: async (v1) => {
      const apiKey = (v1 || '').trim();
      if (!apiKey) { showModalError('Enter your Personal Access Token'); throw new Error('validation'); }
      setTimeout(() => {
        showModal({
          title: 'Sesami — Client ID',
          body: 'Enter your Sesami Client ID (same API settings page). (Step 2 of 3)',
          inputPlaceholder: 'Sesami Client ID',
          confirmLabel: 'Next',
          cancelLabel: 'Cancel',
          onConfirm: async (v2) => {
            const clientId = (v2 || '').trim();
            if (!clientId) { showModalError('Enter your Client ID'); throw new Error('validation'); }
            setTimeout(() => {
              showModal({
                title: 'Sesami — Shop ID',
                body: 'Enter your Sesami Shop ID (the shop these bookings belong to). (Step 3 of 3)',
                inputPlaceholder: 'Sesami Shop ID',
                confirmLabel: 'Save',
                cancelLabel: 'Cancel',
                onConfirm: async (v3) => {
                  const shopId = (v3 || '').trim();
                  if (!shopId) { showModalError('Enter your Shop ID'); throw new Error('validation'); }
                  let r = await merlin.saveConfigField('sesamiApiKey', apiKey, activeBrand);
                  if (!r.success) { showModalError(r.error || 'Failed to save Personal Access Token'); throw new Error('save'); }
                  r = await merlin.saveConfigField('sesamiClientId', clientId, activeBrand);
                  if (!r.success) { showModalError(r.error || 'Failed to save Client ID'); throw new Error('save'); }
                  r = await merlin.saveConfigField('sesamiShopId', shopId, activeBrand);
                  if (!r.success) { showModalError(r.error || 'Failed to save Shop ID'); throw new Error('save'); }
                  loadConnections();
                },
              });
            }, 0);
          },
        });
      }, 0);
    },
  });
}

// ShipStation connect modal — two chained steps (API Key -> API Secret).
// ShipStation uses HTTP Basic auth (key:secret), so both fields are needed
// and the single-field API_KEY_PLATFORMS modal can't collect them. Both
// fields are vaulted (VAULT_SENSITIVE_KEYS). See shipstation.go.
function showShipStationConnectModal(activeBrand) {
  showModal({
    title: 'ShipStation: API Key',
    body: 'In ShipStation open Settings, Account, API Settings, pick API Version V1 and generate API keys. Paste the API Key here. V1 API access needs the Gold plan or higher (US and Canada) or Scale or higher (UK, AU, NZ, EU). (Step 1 of 2)',
    inputPlaceholder: 'ShipStation API Key',
    confirmLabel: 'Next',
    cancelLabel: 'Cancel',
    onConfirm: async (v1) => {
      const apiKey = (v1 || '').trim();
      if (!apiKey) { showModalError('Enter your API Key'); throw new Error('validation'); }
      setTimeout(() => {
        showModal({
          title: 'ShipStation — API Secret',
          body: 'Enter your ShipStation API Secret (shown once when the key pair is generated). It is stored encrypted and never shown again. (Step 2 of 2)',
          inputPlaceholder: 'ShipStation API Secret',
          confirmLabel: 'Save',
          cancelLabel: 'Cancel',
          onConfirm: async (v2) => {
            const apiSecret = (v2 || '').trim();
            if (!apiSecret) { showModalError('Enter your API Secret'); throw new Error('validation'); }
            let r = await merlin.saveConfigField('shipStationApiKey', apiKey, activeBrand);
            if (!r.success) { showModalError(r.error || 'Failed to save API Key'); throw new Error('save'); }
            r = await merlin.saveConfigField('shipStationApiSecret', apiSecret, activeBrand);
            if (!r.success) { showModalError(r.error || 'Failed to save API Secret'); throw new Error('save'); }
            loadConnections();
          },
        });
      }, 0);
    },
  });
}

// Unity Ads connect modal (2026-12-17, unity-ads): three chained steps (Key
// ID -> Secret Key -> Organization core ID), then verify-then-save through the
// engine (verify-unity-ads-key in main.js). Nothing is stored until Unity
// accepts all three. Unity Ads is for app-install campaigns; the copy says so
// up front so a store-only brand knows what the tile is for. Errors pass
// through friendlyErrorPlain (Rule 6).
const UNITY_ADS_ROLES_TEXT = 'Give the service account the Advertise API organization roles (Apps, Campaigns, Bids, Budgets, Targeting, Creative Packs) and the Advertise Stats API Viewer role. For reports only, Advertise API Viewer plus Advertise Stats API Viewer is enough.';
function showUnityAdsConnectModal(activeBrand) {
  showModal({
    title: 'Unity Ads: Key ID',
    body: 'Unity Ads runs app-install campaigns for mobile games and apps. In the Unity dashboard open Settings, then API management, then Service accounts, and create a service account. ' + UNITY_ADS_ROLES_TEXT + ' Then click Add key and paste the Key ID here. (Step 1 of 3)',
    inputPlaceholder: 'Unity service account Key ID',
    confirmLabel: 'Next',
    cancelLabel: 'Cancel',
    onConfirm: async (v1) => {
      const keyId = (v1 || '').trim();
      if (!keyId) { showModalError('Enter the Key ID'); throw new Error('validation'); }
      if (keyId.length > 512) { showModalError('That Key ID looks too long. Paste it exactly as Unity shows it.'); throw new Error('validation'); }
      setTimeout(() => {
        showModal({
          title: 'Unity Ads: Secret Key',
          body: 'Paste the Secret Key Unity showed when you created the key. Unity shows it only once; if you lost it, add a new key. It is stored encrypted and never shown again. (Step 2 of 3)',
          inputPlaceholder: 'Unity service account Secret Key',
          confirmLabel: 'Next',
          cancelLabel: 'Cancel',
          onConfirm: async (v2) => {
            const secret = (v2 || '').trim();
            if (!secret) { showModalError('Enter the Secret Key'); throw new Error('validation'); }
            if (secret.length > 2048) { showModalError('That Secret Key looks too long. Paste it exactly as Unity shows it.'); throw new Error('validation'); }
            setTimeout(() => {
              showModal({
                title: 'Unity Ads: Organization core ID',
                body: 'Last step: in the Unity dashboard open Settings, then Organization, and copy the Organization core ID (a number). Merlin checks all three with Unity before saving. (Step 3 of 3)',
                inputPlaceholder: 'Organization core ID, for example 1234567890',
                confirmLabel: 'Verify and save',
                cancelLabel: 'Cancel',
                onConfirm: async (v3) => {
                  const orgId = (v3 || '').trim();
                  if (!/^[0-9]{1,32}$/.test(orgId)) { showModalError('The Organization core ID is a number. Copy it from Settings, then Organization.'); throw new Error('validation'); }
                  let vr;
                  try { vr = await merlin.verifyUnityAdsKey(keyId, secret, orgId, activeBrand); } catch { vr = null; }
                  if (!(vr && vr.success)) {
                    showModalError(friendlyErrorPlain((vr && vr.error) || 'Could not verify those Unity details', 'Unity Ads') +
                      ' To change the Key ID or Secret Key, cancel and click the tile again.');
                    throw new Error('verify-failed');
                  }
                  loadConnections();
                  const lines = [];
                  lines.push(vr.appCount === 1 ? 'Unity Ads is connected. Merlin found 1 app and will use it by default.'
                    : `Unity Ads is connected. Merlin found ${vr.appCount || 0} apps; tell Merlin which one when you make a campaign.`);
                  if (!vr.reporting) lines.push('Reports are not available yet.');
                  for (const w of (vr.warnings || [])) lines.push(friendlyErrorPlain(w, 'Unity Ads'));
                  setTimeout(() => {
                    showModal({ title: 'Unity Ads connected', body: lines.join(' '), confirmLabel: 'Done', cancelLabel: 'Close' });
                  }, 0);
                },
              });
            }, 0);
          },
        });
      }, 0);
    },
  });
}

// Cin7 connect modal: a product choice (Cin7 Core or Cin7 Omni), then two
// chained credential steps. Both products authenticate with two values on
// every request, so the single-field API_KEY_PLATFORMS modal can't collect
// them. The choice is saved as cin7Product so the engine never has to guess
// (cin7Mode in cin7.go falls back to the id shape only when it is unset).
// Both credentials are vaulted (VAULT_SENSITIVE_KEYS); cin7Product is not a
// secret. See cin7.go and cin7_omni.go.
const CIN7_PRODUCT_COPY = {
  core: {
    name: 'Cin7 Core',
    idTitle: 'Cin7 Core: Account ID',
    idBody: 'In Cin7 Core open Settings, then API, and copy the Account ID. (Step 2 of 3)',
    idPlaceholder: 'Cin7 Core Account ID',
    idMissing: 'Enter your Account ID',
    keyTitle: 'Cin7 Core: Application Key',
    keyBody: 'Enter the Application Key from the same API page. It is stored encrypted and never shown again. Merlin only reads from Cin7. (Step 3 of 3)',
    keyPlaceholder: 'Cin7 Core Application Key',
    keyMissing: 'Enter your Application Key',
  },
  omni: {
    name: 'Cin7 Omni',
    idTitle: 'Cin7 Omni: API username',
    idBody: 'In Cin7 Omni open Settings, then Integrations & API, then API v1. Add an API connection with Read permission on the areas you want in Merlin, then copy its API username. (Step 2 of 3)',
    idPlaceholder: 'Cin7 Omni API username',
    idMissing: 'Enter your API username',
    keyTitle: 'Cin7 Omni: API key',
    keyBody: 'Enter the API key from the same API connection. It is stored encrypted and never shown again. Merlin only reads from Cin7. (Step 3 of 3)',
    keyPlaceholder: 'Cin7 Omni API key',
    keyMissing: 'Enter your API key',
  },
};
function buildCin7ProductChoiceNode() {
  const wrap = document.createElement('div');
  const intro = document.createElement('p');
  intro.textContent = 'Which Cin7 do you use? (Step 1 of 3)';
  wrap.appendChild(intro);
  [['omni', 'Cin7 Omni', 'Older Cin7, login at go.cin7.com'], ['core', 'Cin7 Core', 'Formerly DEAR Inventory, login at inventory.dearsystems.com']].forEach(([value, label, hint], i) => {
    const row = document.createElement('label');
    row.style.display = 'block';
    row.style.margin = '8px 0';
    row.style.cursor = 'pointer';
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'cin7-product';
    input.value = value;
    if (i === 0) input.checked = true;
    row.appendChild(input);
    const text = document.createElement('span');
    text.textContent = ' ' + label + ': ' + hint;
    row.appendChild(text);
    wrap.appendChild(row);
  });
  return wrap;
}
function showCin7ConnectModal(activeBrand) {
  const choiceNode = buildCin7ProductChoiceNode();
  showModal({
    title: 'Connect Cin7',
    bodyNode: choiceNode,
    confirmLabel: 'Next',
    cancelLabel: 'Cancel',
    onConfirm: async () => {
      const picked = choiceNode.querySelector('input[name="cin7-product"]:checked');
      const product = picked && CIN7_PRODUCT_COPY[picked.value] ? picked.value : 'omni';
      const copy = CIN7_PRODUCT_COPY[product];
      setTimeout(() => {
        showModal({
          title: copy.idTitle,
          body: copy.idBody,
          inputPlaceholder: copy.idPlaceholder,
          confirmLabel: 'Next',
          cancelLabel: 'Cancel',
          onConfirm: async (v1) => {
            const accountId = (v1 || '').trim();
            if (!accountId) { showModalError(copy.idMissing); throw new Error('validation'); }
            setTimeout(() => {
              showModal({
                title: copy.keyTitle,
                body: copy.keyBody,
                inputPlaceholder: copy.keyPlaceholder,
                confirmLabel: 'Save',
                cancelLabel: 'Cancel',
                onConfirm: async (v2) => {
                  const appKey = (v2 || '').trim();
                  if (!appKey) { showModalError(copy.keyMissing); throw new Error('validation'); }
                  let r = await merlin.saveConfigField('cin7Product', product, activeBrand);
                  if (!r.success) { showModalError(friendlyErrorPlain(r.error || 'Failed to save your Cin7 product', 'Cin7')); throw new Error('save'); }
                  r = await merlin.saveConfigField('cin7AccountId', accountId, activeBrand);
                  if (!r.success) { showModalError(friendlyErrorPlain(r.error || 'Failed to save ' + copy.idPlaceholder, 'Cin7')); throw new Error('save'); }
                  r = await merlin.saveConfigField('cin7ApplicationKey', appKey, activeBrand);
                  if (!r.success) { showModalError(friendlyErrorPlain(r.error || 'Failed to save ' + copy.keyPlaceholder, 'Cin7')); throw new Error('save'); }
                  loadConnections();
                },
              });
            }, 0);
          },
        });
      }, 0);
    },
  });
}

// Gorgias connect modal: three chained steps (Base API URL -> Username ->
// Password). Gorgias Settings -> REST API shows exactly these three values;
// the API authenticates with HTTP Basic (email:apikey) against
// https://<subdomain>.gorgias.com/api, so the single-field API_KEY_PLATFORMS
// modal can't collect them. All three are vaulted (VAULT_SENSITIVE_KEYS):
// the key is a secret and the email is personal data. See gorgias.go.
function normalizeGorgiasDomain(raw) {
  let s = String(raw || '').trim().toLowerCase();
  s = s.replace(/^https?:\/\//, '').split(/[/?#]/)[0];
  s = s.replace(/\.gorgias\.(com|io)$/, '');
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(s) ? s : '';
}
function showGorgiasConnectModal(activeBrand) {
  showModal({
    title: 'Gorgias: Base API URL',
    body: 'In Gorgias open Settings, then REST API, and create an API key. Paste the Base API URL shown there (for example https://yourstore.gorgias.com/api), or just the subdomain. (Step 1 of 3)',
    inputPlaceholder: 'https://yourstore.gorgias.com/api',
    confirmLabel: 'Next',
    cancelLabel: 'Cancel',
    onConfirm: async (v1) => {
      const domain = normalizeGorgiasDomain(v1);
      if (!domain) { showModalError('Paste the Base API URL, like https://yourstore.gorgias.com/api'); throw new Error('validation'); }
      setTimeout(() => {
        showModal({
          title: 'Gorgias: Username',
          body: 'Enter the Username shown on the same REST API page. It is the email address of the Gorgias user that owns the key. (Step 2 of 3)',
          inputPlaceholder: 'you@yourstore.com',
          confirmLabel: 'Next',
          cancelLabel: 'Cancel',
          onConfirm: async (v2) => {
            const email = (v2 || '').trim();
            if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { showModalError('Enter the Username (an email address)'); throw new Error('validation'); }
            setTimeout(() => {
              showModal({
                title: 'Gorgias: Password (API key)',
                body: 'Enter the Password shown on the REST API page. This is your API key. It is stored encrypted and never shown again. Merlin only reads from Gorgias and never changes tickets. (Step 3 of 3)',
                inputPlaceholder: 'Gorgias API key',
                confirmLabel: 'Save',
                cancelLabel: 'Cancel',
                onConfirm: async (v3) => {
                  const apiKey = (v3 || '').trim();
                  if (!apiKey) { showModalError('Enter the Password (API key)'); throw new Error('validation'); }
                  let r = await merlin.saveConfigField('gorgiasDomain', domain, activeBrand);
                  if (!r.success) { showModalError(friendlyErrorPlain(r.error || 'Failed to save the Base API URL', 'Gorgias')); throw new Error('save'); }
                  r = await merlin.saveConfigField('gorgiasEmail', email, activeBrand);
                  if (!r.success) { showModalError(friendlyErrorPlain(r.error || 'Failed to save the Username', 'Gorgias')); throw new Error('save'); }
                  r = await merlin.saveConfigField('gorgiasApiKey', apiKey, activeBrand);
                  if (!r.success) { showModalError(friendlyErrorPlain(r.error || 'Failed to save the API key', 'Gorgias')); throw new Error('save'); }
                  loadConnections();
                },
              });
            }, 0);
          },
        });
      }, 0);
    },
  });
}

// Rakuten Advertising connect modal: two chained steps (performance report
// link -> optional transactions report link). The Advertiser Reporting API
// authenticates with a per-report token embedded in the report's "Get API"
// link (https://ran-reporting.rakutenmarketing.com/<locale>/reports/<key>/
// filters?...&token=...), so the user pastes that link once and Merlin
// extracts the token, report key, locale and network from it. Every field is
// vaulted (VAULT_SENSITIVE_KEYS); the token is a secret. See rakuten.go.
// The key and locale patterns mirror rakutenReportKeyRe / rakutenLocaleRe in
// rakuten.go so a link the modal accepts is one the engine accepts.
function parseRakutenReportUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch (_) { return null; }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'ran-reporting.rakutenmarketing.com') return null;
  const m = u.pathname.match(/^\/([a-z]{2}(?:-[a-z]{2})?)\/reports\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\/filters\/?$/);
  if (!m) return null;
  const token = (u.searchParams.get('token') || '').trim();
  if (!token) return null;
  let network = (u.searchParams.get('network') || '1').trim();
  if (!/^[0-9]{1,4}$/.test(network)) network = '1';
  return { locale: m[1], reportKey: m[2], token, network };
}
function showRakutenConnectModal(activeBrand) {
  showModal({
    title: 'Rakuten Advertising: performance report link',
    body: 'In Rakuten Advertising open Reports, run a performance report with publisher and date columns, then click Get API and copy the link. Paste the whole link here. It contains a private token, which is stored encrypted. Merlin only reads reports and never changes your program. (Step 1 of 2)',
    inputPlaceholder: 'https://ran-reporting.rakutenmarketing.com/en/reports/...',
    confirmLabel: 'Next',
    cancelLabel: 'Cancel',
    onConfirm: async (v1) => {
      const perf = parseRakutenReportUrl(v1);
      if (!perf) { showModalError('Paste the full Get API link from a Rakuten report. It starts with https://ran-reporting.rakutenmarketing.com/'); throw new Error('validation'); }
      setTimeout(() => {
        showModal({
          title: 'Rakuten Advertising: transactions report link (optional)',
          body: 'For order-level detail, open a transaction-level report, click Get API and paste that link. Leave this blank to skip; you can add it later by reconnecting. (Step 2 of 2)',
          inputPlaceholder: 'Optional: https://ran-reporting.rakutenmarketing.com/en/reports/...',
          confirmLabel: 'Save',
          cancelLabel: 'Cancel',
          onConfirm: async (v2) => {
            let txKey = '';
            if ((v2 || '').trim()) {
              const tx = parseRakutenReportUrl(v2);
              if (!tx) { showModalError('That is not a Rakuten report Get API link. Paste the full link or leave this blank.'); throw new Error('validation'); }
              if (tx.token !== perf.token) { showModalError('Both reports must come from the same Rakuten login, so their links carry the same token. Copy both links from the same account.'); throw new Error('validation'); }
              txKey = tx.reportKey;
            }
            const fields = [
              ['rakutenReportToken', perf.token, 'the report token'],
              ['rakutenReportKey', perf.reportKey, 'the report key'],
              ['rakutenReportLocale', perf.locale, 'the report locale'],
              ['rakutenNetwork', perf.network, 'the network'],
            ];
            if (txKey) fields.push(['rakutenTransactionsReportKey', txKey, 'the transactions report key']);
            for (const [key, value, label] of fields) {
              const r = await merlin.saveConfigField(key, value, activeBrand);
              if (!r.success) { showModalError(friendlyErrorPlain(r.error || ('Failed to save ' + label), 'Rakuten Advertising')); throw new Error('save'); }
            }
            loadConnections();
          },
        });
      }, 0);
    },
  });
}

// impact.com connect modal: three chained steps (Account SID -> Auth Token ->
// optional default program id). impact's Advertiser API uses HTTP Basic auth
// with the Account SID as the username and the Auth Token as the password;
// both are created self-serve in app.impact.com under Settings > API, where a
// read-only token can be generated. Every field is vaulted
// (VAULT_SENSITIVE_KEYS); the token is a secret. The SID and program patterns
// mirror impactSIDRe / impactProgramRe in impact.go so a value the modal
// accepts is one the engine accepts. See impact.go.
function showImpactConnectModal(activeBrand) {
  showModal({
    title: 'impact.com: Account SID',
    body: 'In impact.com open Settings, then API (app.impact.com > Settings > API). Copy the Account SID shown there and paste it here. Merlin only reads reports and never changes your program. (Step 1 of 3)',
    inputPlaceholder: 'Account SID (starts with IR...)',
    confirmLabel: 'Next',
    cancelLabel: 'Cancel',
    onConfirm: async (v1) => {
      const sid = (v1 || '').trim();
      if (!/^[A-Za-z0-9]{8,64}$/.test(sid)) { showModalError('Paste the Account SID from Settings > API. It is letters and numbers only.'); throw new Error('validation'); }
      setTimeout(() => {
        showModal({
          title: 'impact.com: Auth Token',
          body: 'On the same page, copy the Auth Token. A read-only token is enough and is the safer choice. It is stored encrypted and never shown again. (Step 2 of 3)',
          inputPlaceholder: 'Auth Token',
          confirmLabel: 'Next',
          cancelLabel: 'Cancel',
          onConfirm: async (v2) => {
            const token = (v2 || '').trim();
            if (!token || /\s/.test(token)) { showModalError('Paste the Auth Token from Settings > API.'); throw new Error('validation'); }
            setTimeout(() => {
              showModal({
                title: 'impact.com: default program (optional)',
                body: 'If your account runs more than one program, enter the program id to report on by default. Leave this blank to report across every program. (Step 3 of 3)',
                inputPlaceholder: 'Optional: program id, for example 12345',
                confirmLabel: 'Save',
                cancelLabel: 'Cancel',
                onConfirm: async (v3) => {
                  const program = (v3 || '').trim();
                  if (program && !/^[0-9]{1,12}$/.test(program)) { showModalError('The program id is a number. Leave it blank to use every program.'); throw new Error('validation'); }
                  const fields = [
                    ['impactAccountSid', sid, 'the Account SID'],
                    ['impactAuthToken', token, 'the Auth Token'],
                  ];
                  if (program) fields.push(['impactProgramId', program, 'the program id']);
                  for (const [key, value, label] of fields) {
                    const r = await merlin.saveConfigField(key, value, activeBrand);
                    if (!r.success) { showModalError(friendlyErrorPlain(r.error || ('Failed to save ' + label), 'impact.com')); throw new Error('save'); }
                  }
                  loadConnections();
                },
              });
            }, 0);
          },
        });
      }, 0);
    },
  });
}

// Shopify Payments connect — NOT a separate connection. It rides the
// Shopify OAuth token (shopify_payments.go runs shopifyGraphQL against
// cfg.ShopifyStore + cfg.ShopifyAccessToken), so "connecting" it means
// connecting Shopify. If Shopify is already connected the tile is already
// lit and this modal just explains that; otherwise it hands off to the
// same startShopifyFlow the Shopify tile uses.
function showShopifyPaymentsConnectModal(activeBrand) {
  const shopifyTile = document.querySelector('.magic-tile[data-platform="shopify"]');
  if (shopifyTile && shopifyTile.classList.contains('connected')) {
    showModal({
      title: 'Shopify Payments',
      body: 'Shopify Payments reporting rides your existing Shopify connection — it is already connected. Payout and balance data is available in reports.',
      confirmLabel: 'OK',
      onConfirm: () => {},
    });
    return;
  }
  showModal({
    title: 'Connect Shopify first',
    body: 'Shopify Payments reporting uses your Shopify connection — there is no separate sign-in. Connect Shopify and this tile lights up automatically.',
    confirmLabel: 'Connect Shopify',
    cancelLabel: 'Cancel',
    onConfirm: () => { startShopifyFlow(activeBrand); },
  });
}


// Platforms whose tile LEFT-CLICK opens a custom multi-field connect modal
// instead of OAuth or the single-field API_KEY_PLATFORMS modal. Checked in the
// tile click handler before the API_KEY_PLATFORMS fallback.
const CUSTOM_CONNECT_HANDLERS = {
  rokt: showRoktConnectModal,
  rakuten: showRakutenConnectModal,
  impact: showImpactConnectModal,
  posthog: showPosthogConnectModal,
  yotpo: showYotpoConnectModal,
  sesami: showSesamiConnectModal,
  shipstation: showShipStationConnectModal,
  cin7: showCin7ConnectModal,
  gorgias: showGorgiasConnectModal,
  shopify_payments: showShopifyPaymentsConnectModal,
  unity_ads: showUnityAdsConnectModal,
};

// Platforms that support a "Use my API key" right-click override. Each entry
// maps the platform data attribute to its manual-credential modal.
//
// REGRESSION GUARD (2026-04-25, App Store review unblock):
//   Shopify is intentionally absent. App Store requirement 2.3.1
//   forbids any UI flow that asks for a .myshopify.com URL or shop's
//   domain — the manual shpat_* path was that exact UI. The OAuth
//   flow (left-click on the tile) is the only supported entry. DO NOT
//   re-add a Shopify entry without first replacing the URL prompt
//   with a Shopify-services-initiated flow.
const MANUAL_KEY_HANDLERS = {
  meta: showMetaApiKeyModal,
  applovin: showApplovinApiKeyModal,
};

// ── Tile context menu: right-click, the ContextMenu key, or Shift+F10 ──────
//
// REGRESSION GUARD (2026-10-17, tile-disconnect): ONE document-level handler
// owns the context menu for every connection tile. Before this there were two:
// a document listener for the manual-API-key escape hatch, and a magic-panel
// listener for Disconnect that was only attached after the first
// loadConnections() that found a connection (an install with zero connections
// never got it), opened a second menu on top of the first for Meta, sent
// whatever brand was selected at CONFIRM time rather than the brand the user
// was looking at, and swallowed IPC failures silently. Rules this handler
// keeps, each one locked by tile-disconnect.test.js:
//   * The menu item names the platform AND the scope it applies to
//     ("Disconnect Snapchat from Forever 21", or "(all brands)" for the
//     universal tiles), and the brand is captured when the menu OPENS, so a
//     brand switch while the confirm is showing can never redirect it.
//   * Connection state comes from tile.dataset.connStatus (set by
//     loadConnections), which is recorded even for a tile that paints
//     unavailable while its OAuth client id is pending, so a grant made to
//     the wrong brand can always be removed.
//   * Failures go through friendlyErrorPlain (Hard-Won Rule 6); every label
//     is set with textContent, never innerHTML.
//   * Keyboard: the ContextMenu key and Shift+F10 open the same menu anchored
//     to the focused tile; arrows move, Enter/Space activate, Escape closes
//     and returns focus to the tile.
let activeTileMenuCleanup = null;
function closeTileContextMenu(restoreFocus) {
  if (activeTileMenuCleanup) {
    const cleanup = activeTileMenuCleanup;
    activeTileMenuCleanup = null;
    cleanup(restoreFocus);
  }
}

function getActiveBrandLabel(brandValue) {
  const sel = document.getElementById('brand-select');
  const opt = sel && sel.selectedOptions && sel.selectedOptions[0];
  if (opt && opt.value === brandValue) {
    const label = String(opt.textContent || '').trim();
    if (label) return label;
  }
  return brandValue;
}

function tileDisplayName(tile) {
  return tile.querySelector('.tile-name')?.textContent || platformDisplayName(tile.dataset.platform);
}

// Flip a tile to disconnected immediately after a successful disconnect,
// before the loadConnections() round-trip repaints the panel.
function markTileDisconnected(tile) {
  tile.classList.remove('connected', 'expired');
  delete tile.dataset.connStatus;
  if (tile.dataset.baseTip) tile.dataset.tip = tile.dataset.baseTip;
}

function confirmTileDisconnect(tile, platform, name, brand, brandLabel, isUniversal) {
  const where = isUniversal ? 'for every brand on this computer' : `for ${brandLabel} only`;
  const others = isUniversal ? '' : ' Your other brands and other connections stay as they are.';
  showModal({
    title: isUniversal ? `Disconnect ${name}?` : `Disconnect ${name} from ${brandLabel}?`,
    body: `Merlin will forget the ${name} sign-in ${where}.${others} To undo it, click the ${name} tile and connect again.`,
    confirmLabel: 'Disconnect',
    cancelLabel: 'Keep connected',
    onConfirm: async () => {
      let res;
      try {
        res = await merlin.disconnectPlatform(platform, isUniversal ? '' : brand);
      } catch (err) {
        res = { success: false, error: (err && err.message) || '' };
      }
      if (!res || res.success === false) {
        const raw = (res && res.error) || `Could not disconnect ${name}. Try again in a moment.`;
        showToast(friendlyErrorPlain(raw, name), { kind: 'error', duration: 6000 });
        return;
      }
      // Only repaint the tile now if the panel is still showing the brand the
      // disconnect applied to. loadConnections() below repaints regardless.
      if (isUniversal || getActiveBrandSelection() === brand) markTileDisconnected(tile);
      showToast(isUniversal ? `${name} disconnected.` : `${name} disconnected from ${brandLabel}.`, { kind: 'success' });
      loadConnections();
    },
  });
}

// Build the menu items for a tile. Reads only the tile and the brand
// selector; returns [] when there is nothing to offer.
function buildTileMenuItems(tile) {
  const platform = tile.dataset.platform;
  if (!platform || tile.dataset.stubbed === 'true') return [];
  const name = tileDisplayName(tile);
  const isUniversal = tile.dataset.scope === 'universal';
  const brand = getActiveBrandSelection();
  const items = [];
  const status = tile.dataset.connStatus;
  if (status && (isUniversal || brand)) {
    const brandLabel = isUniversal ? '' : getActiveBrandLabel(brand);
    if (platform === 'shopify_payments') {
      items.push({ label: 'Shopify Payments uses your Shopify connection', disabled: true });
    } else {
      items.push({
        label: isUniversal ? `Disconnect ${name} (all brands)` : `Disconnect ${name} from ${brandLabel}`,
        danger: true,
        action: () => confirmTileDisconnect(tile, platform, name, brand, brandLabel, isUniversal),
      });
    }
  }
  const handler = MANUAL_KEY_HANDLERS[platform];
  if (handler && !isStubbedTile(tile)) {
    items.push({ label: 'Use my API key', action: () => handler(brand) });
  }
  return items;
}

function openTileContextMenu(tile, x, y, fromKeyboard) {
  const items = buildTileMenuItems(tile);
  if (items.length === 0) return false;
  closeTileContextMenu();
  document.querySelectorAll('.merlin-context-menu').forEach(m => m.remove());
  const menu = document.createElement('div');
  // tile-context-menu keeps the magic panel's outside-click guard from
  // closing the panel when an item is clicked.
  menu.className = 'merlin-context-menu tile-context-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', `${tileDisplayName(tile)} options`);
  const buttons = [];
  items.forEach(item => {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'context-menu-item';
    el.setAttribute('role', 'menuitem');
    el.textContent = item.label;
    if (item.danger) el.classList.add('context-menu-item-danger');
    if (item.disabled) {
      el.disabled = true;
      el.setAttribute('aria-disabled', 'true');
    } else {
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeTileContextMenu(false);
        item.action();
      });
      buttons.push(el);
    }
    menu.appendChild(el);
  });
  menu.style.left = '-9999px';
  menu.style.top = '-9999px';
  document.body.appendChild(menu);
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  menu.style.left = Math.max(4, Math.min(x, window.innerWidth - mw - 8)) + 'px';
  menu.style.top = Math.max(4, Math.min(y, window.innerHeight - mh - 8)) + 'px';

  const onKey = (ev) => {
    const i = buttons.indexOf(document.activeElement);
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closeTileContextMenu(true);
    } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (buttons.length === 0) return;
      const next = ev.key === 'ArrowDown' ? (i + 1) % buttons.length : (i - 1 + buttons.length) % buttons.length;
      buttons[next].focus();
    } else if (ev.key === 'Tab') {
      closeTileContextMenu(false);
    }
  };
  menu.addEventListener('keydown', onKey);
  const dismiss = (ev) => {
    if (menu.contains(ev.target)) return;
    closeTileContextMenu(false);
  };
  const timer = setTimeout(() => {
    document.addEventListener('click', dismiss);
    document.addEventListener('contextmenu', dismiss);
  }, 10);
  activeTileMenuCleanup = (restoreFocus) => {
    clearTimeout(timer);
    document.removeEventListener('click', dismiss);
    document.removeEventListener('contextmenu', dismiss);
    menu.removeEventListener('keydown', onKey);
    menu.remove();
    if (restoreFocus && tile.isConnected) { try { tile.focus(); } catch { /* detached */ } }
  };
  if (fromKeyboard && buttons.length) buttons[0].focus();
  return true;
}

document.addEventListener('contextmenu', (e) => {
  const tile = e.target.closest('.magic-tile');
  if (!tile) return;
  // A keyboard-originated contextmenu event (ContextMenu key) arrives with
  // zero coordinates; anchor the menu to the tile instead of the corner.
  let x = e.clientX;
  let y = e.clientY;
  const fromKeyboard = (x === 0 && y === 0);
  if (fromKeyboard) {
    const r = tile.getBoundingClientRect();
    x = r.left + 8;
    y = r.bottom - 4;
  }
  if (openTileContextMenu(tile, x, y, fromKeyboard)) e.preventDefault();
});

// Shift+F10 / ContextMenu key on a focused tile. Chromium usually also fires a
// contextmenu event for these; openTileContextMenu replaces any open menu, so
// whichever arrives second is a harmless re-open at the same anchor.
document.addEventListener('keydown', (e) => {
  if (!(e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) return;
  const active = document.activeElement;
  const tile = active && typeof active.closest === 'function' ? active.closest('.magic-tile') : null;
  if (!tile) return;
  const r = tile.getBoundingClientRect();
  if (openTileContextMenu(tile, r.left + 8, r.bottom - 4, true)) e.preventDefault();
});

// Request a platform
document.getElementById('request-toggle').addEventListener('click', () => {
  document.getElementById('request-form').classList.toggle('hidden');
});
async function sendPlatformRequest() {
  const input = document.getElementById('request-input');
  const sendBtn = document.getElementById('request-send');
  const thanks = document.getElementById('request-thanks');
  const text = input.value.trim();
  if (!text) return;
  sendBtn.disabled = true;
  const origLabel = sendBtn.textContent;
  sendBtn.textContent = 'Sending…';
  try {
    const res = await fetch('https://merlingotme.com/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'platform-request', text }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    document.getElementById('request-form').classList.add('hidden');
    thanks.textContent = "✦ Sent! We'll look into it.";
    thanks.style.color = '';
    thanks.classList.remove('hidden');
    input.value = '';
    setTimeout(() => thanks.classList.add('hidden'), 3000);
  } catch {
    thanks.textContent = "Couldn't send — check your connection and try again.";
    thanks.style.color = '#f87171';
    thanks.classList.remove('hidden');
    setTimeout(() => { thanks.classList.add('hidden'); thanks.style.color = ''; }, 4000);
  } finally {
    sendBtn.disabled = false;
    sendBtn.textContent = origLabel;
  }
}
document.getElementById('request-send').addEventListener('click', sendPlatformRequest);
document.getElementById('request-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sendPlatformRequest();
});

// ── Share Merlin (Referrals) ────────────────────────────────
async function loadReferralInfo() {
  const linkInput = document.getElementById('referral-link');
  const stats = document.getElementById('referral-stats');
  const copyBtn = document.getElementById('referral-copy');
  try {
    const info = await merlin.getReferralInfo();
    // Don't render a broken `?ref=` URL when the code hasn't loaded yet —
    // the copy button would paste an empty-reference link. Fall back to the
    // bare domain, and disable the copy button until a real code shows up.
    if (info.referralCode) {
      linkInput.value = `merlingotme.com?ref=${info.referralCode}`;
      if (copyBtn) copyBtn.disabled = false;
    } else {
      linkInput.value = 'merlingotme.com';
      if (copyBtn) copyBtn.disabled = true;
    }

    // R2-2: split registered vs subscribed counts so the user sees both
    // "3 friends installed" and "+21 bonus days locked in".
    const total = info.referralCount || 0;
    const subscribed = info.subscribedCount || 0;
    const bonus = info.trialExtensionDays || 0;
    if (total > 0) {
      const friendsLabel = `${total} friend${total !== 1 ? 's' : ''} installed`;
      const subLabel = subscribed > 0 ? ` · ${subscribed} subscribed` : '';
      const bonusLabel = ` · +${bonus} bonus day${bonus !== 1 ? 's' : ''}`;
      stats.textContent = friendsLabel + subLabel + bonusLabel;
    } else {
      stats.textContent = '';
    }

    // If the user has already applied a friend's code, hide the input and
    // show a confirmed state in the status line.
    const applyRow = document.getElementById('referral-apply-row');
    const applyStatus = document.getElementById('referral-apply-status');
    const applyInput = document.getElementById('referral-apply-input');
    const applyBtn = document.getElementById('referral-apply-btn');
    if (info.appliedReferralCode) {
      if (applyRow) applyRow.style.display = 'none';
      if (applyStatus) {
        applyStatus.textContent = `✦ Applied code ${info.appliedReferralCode} — your friend gets the bonus when you subscribe`;
        applyStatus.className = 'referral-apply-status success';
      }
      if (applyInput) applyInput.disabled = true;
      if (applyBtn) applyBtn.disabled = true;
    }
  } catch (err) {
    // Surface an inline retry instead of leaving the input stuck at "loading…"
    if (linkInput) linkInput.value = 'Could not load — click to retry';
    if (stats) stats.textContent = '';
    if (copyBtn) copyBtn.disabled = true;
    if (linkInput && !linkInput.dataset.retryHooked) {
      linkInput.dataset.retryHooked = '1';
      linkInput.addEventListener('click', () => {
        if (linkInput.value === 'Could not load — click to retry') {
          linkInput.value = 'loading…';
          loadReferralInfo();
        }
      });
    }
    console.warn('[referral]', err);
  }
}

// First-launch auto-apply toast: main.js calls /api/claim-pending-ref on
// boot and fires this event if a pending referral was stashed by the
// landing page. Surfaces a dismissible toast so the user sees their
// friend got credit without ever having to type a code.
merlin.onReferralAutoApplied(({ code, bonus }) => {
  const safeCode = String(code || '').replace(/[^0-9a-f]/gi, '').slice(0, 8);
  const bonusDays = Math.max(0, Math.min(21, Number(bonus) || 0));
  const bonusLabel = bonusDays > 0 ? ` Your friend now has +${bonusDays} trial day${bonusDays !== 1 ? 's' : ''}.` : '';
  // safeCode is already stripped to [0-9a-f]{0,8}; bonusLabel is built from a
  // clamped integer, so neither can inject markup and the body is safe inline.
  const body = `Code ${safeCode} from your invite link was applied automatically.${bonusLabel}`;
  showToast(null, {
    id: 'referral-auto-toast',
    variant: 'success',
    duration: 8000,
    html: '<div style="font-weight:600;color:#34d399;margin-bottom:4px">✦ Referral applied</div><div style="color:rgba(228,228,231,0.8)">' + body + '</div>',
  });
  // Refresh the Share Merlin panel so its state reflects the applied code
  // without waiting for the user to reopen it.
  try { loadReferralInfo(); } catch {}
});

document.getElementById('referral-copy').addEventListener('click', () => {
  const linkInput = document.getElementById('referral-link');
  const btn = document.getElementById('referral-copy');
  // Guard against copying a placeholder value (loading / error / bare domain
  // without a ref code). The input-disabled / button-disabled state keeps this
  // reachable only as a defensive check.
  if (!linkInput.value || !linkInput.value.includes('?ref=')) return;
  navigator.clipboard.writeText('https://' + linkInput.value).then(() => {
    btn.textContent = 'Copied!';
    btn.classList.add('copied');
    setTimeout(() => { btn.textContent = 'Copy'; btn.classList.remove('copied'); }, 2000);
  });
});

// R1-1: Apply a friend's referral code. Calls main's apply-referral-code
// IPC (which hits /api/register-referral) and shows inline feedback.
(function setupReferralApply() {
  const input = document.getElementById('referral-apply-input');
  const btn = document.getElementById('referral-apply-btn');
  const status = document.getElementById('referral-apply-status');
  if (!input || !btn || !status) return;

  async function applyCode() {
    const code = (input.value || '').trim().toLowerCase();
    if (!code) {
      status.textContent = 'Enter the 8-character code your friend shared.';
      status.className = 'referral-apply-status error';
      return;
    }
    if (!/^[0-9a-f]{8}$/.test(code)) {
      status.textContent = 'Invalid format — should be 8 characters (0-9 and a-f).';
      status.className = 'referral-apply-status error';
      return;
    }
    btn.disabled = true;
    input.disabled = true;
    status.textContent = 'Applying…';
    status.className = 'referral-apply-status';
    try {
      const result = await merlin.applyReferralCode(code);
      if (result && result.success) {
        status.textContent = `✦ Applied! Your friend gets +7 trial days when you subscribe to Pro.`;
        status.className = 'referral-apply-status success';
        document.getElementById('referral-apply-row').style.display = 'none';
        await loadReferralInfo();
      } else {
        status.textContent = (result && result.error) ? friendlyErrorPlain(result.error, 'referral') : 'Could not apply that code.';
        status.className = 'referral-apply-status error';
        btn.disabled = false;
        input.disabled = false;
      }
    } catch (err) {
      status.textContent = 'Network error — try again.';
      status.className = 'referral-apply-status error';
      btn.disabled = false;
      input.disabled = false;
    }
  }

  btn.addEventListener('click', applyCode);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') applyCode(); });
  // Strip invalid characters as the user types (hex only, 8 max).
  input.addEventListener('input', () => {
    const cleaned = input.value.toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 8);
    if (cleaned !== input.value) input.value = cleaned;
  });
})();

// Subscription canceled (server told us via /api/check-license)
if (merlin.onSubscriptionCanceled) {
  merlin.onSubscriptionCanceled((data) => {
    const trialEl = document.getElementById('trial-text');
    const ctaEl = document.querySelector('.subscribe-cta');
    const btn = document.getElementById('subscribe-btn');
    if (btn) {
      btn.classList.remove('subscribed');
      btn.classList.remove('hidden-sub');
    }
    if (trialEl) trialEl.textContent = 'Expired';
    if (ctaEl) ctaEl.textContent = 'Upgrade now';
    const bubble = addClaudeBubble();
    textBuffer = `✦ Your subscription was ${data && data.reason === 'refunded' ? 'refunded' : 'canceled'}. You can re-subscribe anytime from the button up top.`;
    finalizeBubble();
  });
}

// Activation poller gave up — give the user a manual-check path.
if (merlin.onActivationTimeout) {
  merlin.onActivationTimeout(() => {
    const bubble = addClaudeBubble();
    textBuffer = `✦ Still finishing up on Stripe? If you've already paid, click the trial button up top — we'll re-check with the server.`;
    finalizeBubble();
  });
}

// ── Spellbook ──────────────────────────────────────────────
function formatCron(cron) {
  if (!cron) return '';
  const parts = cron.split(' ');
  if (parts.length < 5) return cron;
  const [min, hour, , , dow] = parts;
  const h = parseInt(hour);
  if (isNaN(h) || h < 0 || h > 23) return cron; // invalid hour — show raw
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
  const timeStr = `${h12}${min !== '0' ? ':' + min.padStart(2, '0') : ''} ${ampm}`;
  const dayMap = { '*': '', '1-5': 'Weekdays', '0,6': 'Weekends', '1': 'Mon', '2': 'Tue', '3': 'Wed', '4': 'Thu', '5': 'Fri', '6': 'Sat', '0': 'Sun' };
  const dayStr = dayMap[dow] || '';
  return dayStr ? `${dayStr} ${timeStr}` : timeStr;
}

// Thin wrapper over the shared timeAgo helper (kept for its existing call
// sites / name). timeAgo carries the richest behavior this used to own —
// floors + the "yesterday" special-case.
function formatTimeAgo(timestamp) {
  return timeAgo(timestamp);
}

// Morning-briefing preset + SPELLS template list now live in spellbook.js
// (loaded as a <script> tag before this file; attaches to window.MerlinSpellbook).
// Re-export the preset under the original name so downstream code that references
// MORNING_BRIEFING_PRESET continues to work unchanged.
const MORNING_BRIEFING_PRESET = (window.MerlinSpellbook && window.MerlinSpellbook.MORNING_BRIEFING_PRESET) || null;

// Silently seed the morning-briefing spell for any brand that has an ad
// platform connected but no spells yet. Fired from onConnectionsChanged so
// new users get proactive reporting the moment they connect their first
// platform — no manual Spellbook trip required. Idempotent: brands with
// any existing spell are skipped so users who intentionally disabled the
// briefing don't get it resurrected on the next OAuth.
let autoSeedInFlight = false;
async function autoSeedMorningBriefing() {
  if (autoSeedInFlight) return;
  autoSeedInFlight = true;
  try {
    const targets = await discoverBrandsForSpellActivation();
    for (const brand of targets) {
      try {
        const existing = await merlin.listSpells(brand).catch(() => []);
        if (existing && existing.length > 0) continue;
        const staggered = offsetCronMinutes(MORNING_BRIEFING_PRESET.cron, brandHashMinuteOffset(brand));
        await merlin.createSpell(
          `merlin-${MORNING_BRIEFING_PRESET.spell}`,
          staggered,
          MORNING_BRIEFING_PRESET.name,
          MORNING_BRIEFING_PRESET.prompt,
          brand,
        );
      } catch (err) { console.warn('[auto-seed]', brand, err?.message); }
    }
  } finally {
    autoSeedInFlight = false;
  }
}

async function loadSpells() {
  // Brand-switch race guard (mirrors loadConnections): a slow listSpells for
  // brand A must not paint A's spells into B's open Spellbook on a fast A->B
  // switch. Bail after each await if the sequence moved or the brand changed.
  // RSI 2026-06-22.
  const mySeq = (window._spellLoadSeq = (window._spellLoadSeq || 0) + 1);
  const activeBrand = document.getElementById('brand-select')?.value || '';
  const spellLoadStale = () => window._spellLoadSeq !== mySeq
    || (document.getElementById('brand-select')?.value || '') !== activeBrand;
  let spells;
  try { spells = await merlin.listSpells(activeBrand); } catch { spells = []; }
  if (spellLoadStale()) return;
  const list = document.getElementById('spellbook-list');
  const warning = document.getElementById('spellbook-warning');

  // Check if Claude Desktop is running
  if (spells && spells.length > 0) {
    try {
      const running = await merlin.checkClaudeRunning();
      warning.style.display = running ? 'none' : 'block';
    } catch { warning.style.display = 'none'; }
  } else {
    warning.style.display = 'none';
  }
  if (spellLoadStale()) return;

  list.innerHTML = '';

  // Build set of active spell SLUGS for deduplication.
  // REGRESSION GUARD (2026-04-24, spellbook-audit-fixes):
  // The prior implementation put full IDs (`merlin-{brand}-daily-ads`)
  // into this set and compared them against `merlin-${t.spell}` below.
  // The comparison never matched because the template key has no brand
  // prefix, so every active spell ALSO rendered as an un-activated
  // template row. Clicking the duplicate template re-created the spell
  // for every brand. list-spells now returns `s.spell` (the bare slug
  // — see spell-config.js:stripBrandPrefix) so dedup compares like-to-
  // like. Fall back to id-minus-`merlin-` for older payloads.
  const activeSlugs = new Set(
    (spells || []).map(s => s.spell || (s.id || '').replace(/^merlin-/, '')).filter(Boolean)
  );

  // Render active spells first (from disk)
  (spells || []).forEach(spell => {
    list.appendChild(buildSpellRow(spell, true));
  });

  // Then render available templates that aren't active yet (gray dots).
  // Agency-tier spell prompts with IVT, fatigue detection, and budget
  // optimization rules — the canonical list lives in spellbook.js (loaded
  // via <script> tag before renderer.js; attached to window.MerlinSpellbook).
  const templateData = (window.MerlinSpellbook && window.MerlinSpellbook.SPELLS) || [];

  // Merge active + templates into one list, collapse after 5
  const allRows = [];

  templateData.forEach(t => {
    if (activeSlugs.has(t.spell)) return;
    const row = document.createElement('div');
    row.className = 'spell-row spell-row-template';
    // a11y: keyboard-activatable row (same pattern as the gallery cards).
    row.setAttribute('tabindex', '0');
    row.setAttribute('role', 'button');
    row.setAttribute('aria-label', `Turn on spell: ${t.name}`);
    row.innerHTML = `
      <span class="spell-dot dot-pending"></span>
      <div class="spell-info">
        <div class="spell-name">${escapeHtml(t.name)}</div>
        <div class="spell-meta">${escapeHtml(t.desc)}</div>
      </div>
    `;
    row.addEventListener('click', () => activateSpell(t, row));
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activateSpell(t, row); }
    });
    allRows.push(row);
  });

  // Add "Create custom spell" row at the end
  const customRow = document.createElement('div');
  customRow.className = 'spell-row spell-row-template';
  // a11y: keyboard-activatable row (same pattern as the gallery cards).
  customRow.setAttribute('tabindex', '0');
  customRow.setAttribute('role', 'button');
  customRow.setAttribute('aria-label', 'Create your own spell');
  customRow.innerHTML = `
    <span class="spell-dot" style="background:var(--accent);opacity:.5"></span>
    <div class="spell-info">
      <div class="spell-name">+ Custom spell</div>
      <div class="spell-meta">Create your own spell</div>
    </div>
  `;
  customRow.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); customRow.click(); }
  });
  customRow.addEventListener('click', () => {
    hideSidebarPanel('magic');
    addUserBubble('I want to create a custom spell');
    beginAgentTurn('custom-spell');
    // REGRESSION GUARD (2026-04-24, spellbook-audit-fixes):
    // Instruct Claude to name the task with the `merlin-{brand}-` prefix
    // the Spellbook list filter expects (list-spells drops any task whose
    // id lacks `merlin-`, and the brand filter drops any task lacking
    // `merlin-{brand}-`). Without this hint Claude picked freeform names
    // and the resulting task was invisible in the Spellbook panel even
    // though it ran on schedule.
    const activeBrand = document.getElementById('brand-select')?.value || '';
    const validBrand = activeBrand && activeBrand !== '__add__' && /^[a-z0-9_-]+$/i.test(activeBrand);
    const namingHint = validBrand
      ? ` Name it with the prefix "merlin-${activeBrand}-" (for example "merlin-${activeBrand}-my-task") so it appears in the Spellbook panel for brand ${activeBrand}.`
      : ' Name it with a "merlin-" prefix (for example "merlin-my-task") so it appears in the Spellbook panel.';
    merlin.sendMessage(
      'I want to create a custom scheduled task. Ask me what I want to automate, what schedule I want, then create it using mcp__scheduled-tasks__create_scheduled_task.' +
      namingHint,
    );
  });
  allRows.push(customRow);

  // Collapse: show first 5, hide rest behind "Show more"
  const totalInList = list.children.length; // active spells already added
  const visibleLimit = Math.max(0, 5 - totalInList); // how many template slots remain

  allRows.forEach((row, i) => {
    if (i >= visibleLimit) row.classList.add('spell-collapsed');
    list.appendChild(row);
  });

  if (allRows.length > visibleLimit && visibleLimit < allRows.length) {
    const hiddenCount = allRows.length - visibleLimit;
    const showMore = document.createElement('div');
    showMore.className = 'spell-show-more';
    showMore.textContent = `Show ${hiddenCount} more`;
    // a11y: keyboard-activatable expander (same pattern as the gallery cards).
    showMore.setAttribute('tabindex', '0');
    showMore.setAttribute('role', 'button');
    showMore.setAttribute('aria-expanded', 'false');
    showMore.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showMore.click(); }
    });
    showMore.addEventListener('click', (e) => {
      e.stopPropagation();
      if (showMore.dataset.expanded === 'true') {
        // Collapse back
        allRows.forEach((row, i) => {
          if (i >= visibleLimit) row.classList.add('spell-collapsed');
        });
        showMore.textContent = `Show ${hiddenCount} more`;
        showMore.dataset.expanded = 'false';
        showMore.setAttribute('aria-expanded', 'false');
      } else {
        // Expand
        list.querySelectorAll('.spell-collapsed').forEach(r => r.classList.remove('spell-collapsed'));
        showMore.textContent = 'Show less';
        showMore.dataset.expanded = 'true';
        showMore.setAttribute('aria-expanded', 'true');
      }
    });
    list.appendChild(showMore);
  }
}

function buildSpellRow(spell, isActive) {
  const row = document.createElement('div');
  row.className = 'spell-row';
  row.dataset.id = spell.id;

  const dot = document.createElement('span');
  let dotClass = 'dot-pending';
  if (spell.enabled) {
    if (spell.consecutiveFailures >= 2) dotClass = 'dot-error';
    else if (spell.consecutiveFailures === 1) dotClass = 'dot-warning';
    else dotClass = 'dot-active';
  }
  dot.className = `spell-dot ${dotClass}`;
  if (spell.lastSummary && spell.lastStatus === 'failed') {
    dot.title = `Last failure: ${spell.lastSummary}`;
  } else if (spell.lastRun) {
    dot.title = `Last run: ${new Date(spell.lastRun).toLocaleString()} — ${spell.lastStatus || 'success'}`;
  }

  const info = document.createElement('div');
  info.className = 'spell-info';

  const nameRow = document.createElement('div');
  nameRow.className = 'spell-name';
  nameRow.textContent = spell.description || spell.name;

  const meta = document.createElement('div');
  meta.className = 'spell-meta';
  const parts = [];
  if (spell.cron) parts.push(formatCron(spell.cron));
  if (spell.lastRun) parts.push(`Last: ${formatTimeAgo(spell.lastRun)}`);
  meta.textContent = parts.join(' · ');

  info.appendChild(nameRow);
  info.appendChild(meta);

  // Outcome summary from activity.jsonl — populated server-side in
  // list-spells by readSpellOutcomes(). Prefers DecisionFact counts
  // (kills/scales/generated) over free-form prose so the row reflects
  // what the binary actually *did*, not what the spell prompt said.
  // Empty (all zeros) → skip the second line; no signal is its own signal.
  const o = spell.outcomes;
  if (o && (o.kills || o.scales || o.generated || o.errors)) {
    const summary = document.createElement('div');
    summary.className = 'spell-meta spell-outcome';
    const bits = [];
    if (o.kills) bits.push(`${o.kills} killed`);
    if (o.scales) bits.push(`${o.scales} scaled`);
    if (o.generated) bits.push(`${o.generated} generated`);
    if (o.errors) bits.push(`${o.errors} error${o.errors === 1 ? '' : 's'}`);
    summary.textContent = bits.join(' · ');
    if (o.errors) summary.style.color = 'var(--danger, #c44)';
    info.appendChild(summary);
  }

  const toggle = document.createElement('button');
  toggle.className = `spell-toggle ${spell.enabled ? 'spell-on' : ''}`;
  toggle.textContent = spell.enabled ? 'On' : 'Off';
  // REGRESSION GUARD (2026-04-27, spellbook-rsi):
  // Toggle path is in-flight-aware: the button disables itself the
  // instant the user clicks, shows a lozenge while the daemon write is
  // in-flight, and reverts to the OLD state with a friendly toast if
  // the daemon write fails. This kills the "double-click inverts state"
  // failure mode AND surfaces drift loudly instead of silently.
  toggle.onclick = async (e) => {
    e.stopPropagation();
    if (toggle.disabled) return; // double-click guard
    const prevText = toggle.textContent;
    const prevClass = toggle.className;
    const requested = !spell.enabled;
    // Optimistic: flip immediately so the user sees feedback < 100ms.
    toggle.disabled = true;
    toggle.textContent = '…';
    toggle.className = `spell-toggle spell-pending ${requested ? 'spell-on' : ''}`;
    let result;
    try {
      result = await merlin.toggleSpell(spell.id, requested);
    } catch (err) {
      result = { success: false, error: 'Couldn\'t reach the app — try again.' };
    }
    if (result && result.success) {
      // Daemon confirmed. Refresh from source of truth so any other
      // changes (e.g. lastRunAt updates) land too.
      setTimeout(loadSpells, 250);
    } else {
      // Drift: revert to prior visual state and surface the friendly
      // error inline. The next loadSpells will re-pull authoritative
      // state if the user taps again.
      toggle.disabled = false;
      toggle.textContent = prevText;
      toggle.className = prevClass;
      // Prefer result.error (always plain English from friendlyReason()
      // at the IPC boundary). Never leak result.reason — those are
      // stable technical codes ('not-found', 'lock-timeout', ...) that
      // belong in logs, not in toasts. REGRESSION GUARD (2026-04-27):
      // the old `result.error || result.reason` fallback would have
      // leaked the raw code if a future IPC return omitted `error`.
      const msg = (result && typeof result.error === 'string' && result.error)
        ? result.error
        : 'Couldn\'t change the spell. Please try again.';
      showSpellToast(msg);
    }
  };

  // Show retry button for failed spells
  if (spell.consecutiveFailures >= 2 && spell.enabled) {
    const retry = document.createElement('button');
    retry.className = 'spell-retry';
    retry.textContent = 'Retry';
    retry.title = spell.lastSummary || 'Tap to retry now';
    retry.onclick = (e) => {
      e.stopPropagation();
      retry.textContent = '…';
      retry.disabled = true;
      // Reset failure count and trigger a run
      merlin.updateSpellMeta(spell.id, { consecutiveFailures: 0, lastStatus: 'running' });
      merlin.sendSilent(`Run the scheduled task "${spell.id}" now. It has been failing — diagnose and fix if possible.`);
      setTimeout(loadSpells, 2000);
    };
    row.appendChild(dot);
    row.appendChild(info);
    row.appendChild(retry);
    row.appendChild(toggle);
  } else {
    row.appendChild(dot);
    row.appendChild(info);
    row.appendChild(toggle);
  }
  return row;
}

// Deterministic minute offset per brand based on a simple 32-bit string hash.
// Returns a value in [0, 30) so spells for different brands are spread
// across the first half-hour of the trigger slot, avoiding thundering-herd
// API calls at 9:00 / 5:00 / 14:00 etc. 30 minutes is narrow enough that a
// "5 AM morning briefing" still fires during morning, wide enough that
// realistic brand counts don't collide (birthday-paradox ~50% collision at
// 6+ brands for 30 slots; acceptable for the staggering goal).
function brandHashMinuteOffset(brand) {
  let h = 0;
  for (let i = 0; i < brand.length; i++) {
    h = ((h << 5) - h + brand.charCodeAt(i)) | 0;
  }
  return Math.abs(h) % 30;
}

// Add a minute offset to a standard 5-field cron expression. Only the minute
// field is adjusted — the hour/day/month/dow fields are untouched. If the
// minute field is a wildcard ("*", "*/5", ranges, lists), the expression is
// returned unchanged because shifting a pattern like "*/5" by an offset
// would change its meaning.
function offsetCronMinutes(cron, offset) {
  const parts = String(cron || '').trim().split(/\s+/);
  if (parts.length !== 5) return cron;
  const minField = parts[0];
  if (!/^\d+$/.test(minField)) return cron;
  const newMin = (parseInt(minField, 10) + ((offset % 60) + 60)) % 60;
  parts[0] = String(newMin);
  return parts.join(' ');
}

// Discover every brand the user has set up that has at least one ad platform
// connected. Enterprise default: scheduled tasks get created for all of them.
// Single-brand users get identical behavior to before since the array has
// one element.
async function discoverBrandsForSpellActivation() {
  const targets = [];
  try {
    const brands = await merlin.getBrands();
    for (const b of (brands || [])) {
      const name = b?.name;
      if (!name) continue;
      try {
        const conns = await merlin.getConnectedPlatforms(name);
        const hasAdPlatform = (conns || []).some(c => {
          // Ad platforms, not notification channels — scheduled reporting
          // only makes sense for brands where there's ad spend to report on.
          return ['meta', 'tiktok', 'google', 'amazon', 'linkedin', 'reddit', 'shopify', 'klaviyo'].includes(c.platform);
        });
        if (hasAdPlatform) targets.push(name);
      } catch {}
    }
  } catch {}
  return targets;
}

async function activateSpell(template, row) {
  // Optimistic: show creating state
  row.querySelector('.spell-dot').className = 'spell-dot dot-creating';
  row.querySelector('.spell-meta').textContent = 'Setting up…';
  row.style.pointerEvents = 'none';

  // Enterprise default: enable the spell for EVERY brand that has at least
  // one ad platform or shopify connected. That way the user gets portfolio-
  // wide reporting without having to re-activate per brand. The bug this
  // prevents is the one we just fixed — a single-brand spell silently
  // producing empty data because it was only wired to the currently-
  // selected brand in the dropdown while other brands went dark.
  let targetBrands = await discoverBrandsForSpellActivation();

  // Fallback: if discovery failed (no brands, IPC error) use whatever the
  // dropdown currently shows. This keeps a first-run single-brand user
  // working even before they've connected a platform — the spell gets
  // created, and the brand-lock in Part C ensures it routes correctly once
  // they connect one. Filter out reserved sentinel values so activating
  // with "+ New Brand" or the empty placeholder doesn't spawn a ghost spell.
  if (targetBrands.length === 0) {
    const selected = document.getElementById('brand-select')?.value || '';
    if (selected && selected !== '__add__' && /^[a-z0-9_-]+$/i.test(selected)) {
      targetBrands = [selected];
    }
  }

  if (targetBrands.length === 0) {
    row.querySelector('.spell-dot').className = 'spell-dot dot-error';
    row.querySelector('.spell-meta').textContent = 'No brands yet — set one up first';
    row.style.pointerEvents = '';
    return;
  }

  // Stagger cron minutes per brand so N spells don't all hit platform APIs
  // at exactly the same instant. Hash-based offset is deterministic so a
  // given brand always lands on the same minute — reruns/migrations don't
  // cause a spell to drift across the clock.
  const results = [];
  for (let i = 0; i < targetBrands.length; i++) {
    const brand = targetBrands[i];
    const staggeredCron = offsetCronMinutes(template.cron, brandHashMinuteOffset(brand));
    try {
      const r = await merlin.createSpell(`merlin-${template.spell}`, staggeredCron, template.name, template.prompt, brand);
      // Two layers of "ok": the SKILL.md write (r.success) AND the
      // daemon registration (r.daemon.ok). The renderer separates these
      // so the user gets a precise hint when only the daemon side
      // failed (e.g. Claude Code Desktop not installed yet) — they can
      // install it later and the spell will pick up.
      results.push({
        brand,
        ok: r && r.success === true,
        daemonOk: r && r.daemon && r.daemon.ok === true,
        daemonError: r && r.daemonError,
        error: r && r.error,
      });
    } catch (err) {
      // REGRESSION GUARD (2026-04-27, spellbook-rsi):
      // Never surface raw err.message to the user — that path leaks
      // Electron internals + stack traces into the failure-display row
      // and violates the friendlyError rule. Map every catch into a
      // generic "couldn't reach the app" toast and log the raw detail
      // to the console for support.
      console.warn('[activateSpell] IPC error for brand', brand, err);
      results.push({ brand, ok: false, daemonOk: false, error: 'Couldn\'t save the spell — try again.' });
    }
  }

  const okCount = results.filter(r => r.ok).length;
  const failed = results.filter(r => !r.ok);
  const daemonMissCount = results.filter(r => r.ok && !r.daemonOk).length;

  if (okCount === targetBrands.length && daemonMissCount === 0) {
    row.querySelector('.spell-dot').className = 'spell-dot dot-active';
    row.querySelector('.spell-meta').textContent = okCount === 1 ? 'Active ✓' : `Active for ${okCount} brands ✓`;
    setTimeout(() => loadSpells(), 2000);

    // First-run confirmation uses the currently-selected brand as the
    // "primary" one to run immediately. Other brands will fire on schedule.
    const primaryBrand = document.getElementById('brand-select')?.value || targetBrands[0];
    showFirstRunPrompt(template, primaryBrand);
  } else if (okCount === targetBrands.length && daemonMissCount > 0) {
    // SKILL.md wrote everywhere but daemon registration is missing on at
    // least one brand. Most common cause: Claude Code Desktop not
    // installed yet. Show a friendly hint instead of a red dot — the
    // spell IS saved and will activate as soon as CCD is installed.
    row.querySelector('.spell-dot').className = 'spell-dot dot-warning';
    row.querySelector('.spell-meta').textContent = 'Saved. Open Claude Desktop to start running';
    row.style.pointerEvents = '';
    const firstHint = (results.find(r => r.daemonError) || {}).daemonError;
    if (firstHint) showSpellToast('Spell saved', friendlyErrorPlain(firstHint, 'spell'), 'info');
    setTimeout(() => loadSpells(), 2000);
  } else if (okCount > 0) {
    // Partial success — show both counts so the user knows some worked
    row.querySelector('.spell-dot').className = 'spell-dot dot-warning';
    row.querySelector('.spell-meta').textContent = `Active for ${okCount} of ${targetBrands.length} — check errors`;
    row.style.pointerEvents = '';
    console.warn('[spell] Multi-brand creation partial failure:', failed);
    setTimeout(() => loadSpells(), 2000);
  } else {
    row.querySelector('.spell-dot').className = 'spell-dot dot-error';
    row.querySelector('.spell-meta').textContent = failed[0]?.error ? friendlyErrorPlain(failed[0].error, 'spell') : 'Failed, tap to retry';
    row.style.pointerEvents = '';
    console.warn('[spell] All creations failed:', failed);
  }
}

// First-run: prompt user to run the spell immediately after activation
function showFirstRunPrompt(template, brand) {
  // Close the sidebar so the chat is visible
  hideSidebarPanel('magic');

  // Build a confirmation card in chat
  const card = document.createElement('div');
  card.className = 'message assistant';
  const brandLabel = brand ? ` for ${brand}` : '';
  card.innerHTML = `
    <div class="bubble" style="border:1px solid var(--accent-dim);padding:16px">
      <strong>${escapeHtml(template.name)}</strong> is now scheduled${escapeHtml(brandLabel)}.<br>
      <span style="color:var(--text-dim);font-size:13px">Want to run it now so you can see the results?</span>
      <div style="display:flex;gap:8px;margin-top:12px">
        <button class="btn-primary first-run-yes" style="flex:1;padding:8px 0">Run now</button>
        <button class="btn-secondary first-run-no" style="flex:1;padding:8px 0">I'll wait for the schedule</button>
      </div>
    </div>
  `;
  document.getElementById('chat').appendChild(card);
  card.scrollIntoView({ behavior: 'smooth' });

  card.querySelector('.first-run-yes').addEventListener('click', () => {
    // Replace buttons with "Running..." state
    card.querySelector('.bubble div:last-child').innerHTML = '<span style="color:var(--accent)">Running now…</span>';

    // Send the spell prompt as a chat message so user sees it execute live
    const firstRunPrompt = `This is the FIRST RUN of "${template.name}"${brandLabel}. The user just activated this automation and wants to see it in action.\n\n` +
      `IMPORTANT — First run rules:\n` +
      `1. Use the best quality settings available\n` +
      `2. Show your work: narrate each step as you do it\n` +
      `3. Present results visually — show images inline, show metrics in a clear summary\n` +
      `4. End with: what you did, what to expect next time, and when the next scheduled run is\n\n` +
      `Now execute: ${template.prompt}`;

    addUserBubble(`Run "${template.name}" now`);
    beginAgentTurn('spell-first-run');
    merlin.sendMessage(firstRunPrompt);
  });

  card.querySelector('.first-run-no').addEventListener('click', () => {
    // Replace with confirmation
    const cronDesc = describeCron(template.cron);
    card.querySelector('.bubble div:last-child').innerHTML =
      `<span style="color:var(--text-dim);font-size:13px">Got it. Next run: ${escapeHtml(cronDesc)}</span>`;
  });
}

// Human-readable cron description
function describeCron(cron) {
  if (!cron) return 'on schedule';
  const parts = cron.split(' ');
  if (parts.length !== 5) return cron;
  const [min, hour, , , dow] = parts;
  const h = parseInt(hour);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
  const time = `${h12}:${min.padStart(2, '0')} ${ampm}`;
  const days = { '1-5': 'Weekdays', '0,6': 'Weekends', '*': 'Daily', '1': 'Monday', '2': 'Tuesday', '3': 'Wednesday', '4': 'Thursday', '5': 'Friday', '6': 'Saturday', '0': 'Sunday', '2,4': 'Tue + Thu' };
  return `${days[dow] || dow} at ${time}`;
}

// Real-time spell updates
merlin.onSpellActivity(() => {
  const panel = document.getElementById('magic-panel');
  if (panel && !panel.classList.contains('hidden')) setTimeout(loadSpells, 1000);
});
merlin.onSpellCompleted(({ taskId, status, summary, timestamp }) => {
  // Config already updated by main.js — just refresh UI
  const panel = document.getElementById('magic-panel');
  if (panel && !panel.classList.contains('hidden')) loadSpells();

  // Toast notification
  const name = (taskId || '').replace('merlin-', '').replace(/-/g, ' ');
  // Only toast on failures — success is shown by the green dot
  if (status === 'failed' || status === 'error') {
    showSpellToast(`⚠ ${name} failed`, summary, 'error');
  }
});

// REGRESSION GUARD (2026-05-10, BUG-F004): single-active-toast policy.
// Pre-fix, every showSpellToast() call dropped a fresh DOM node and
// stacked it 56px above the previous one. A noisy turn (10+ tool
// failures, a burst of background spell errors) would pile half the
// viewport with toasts. New behavior: one toast in the DOM at a time,
// queued FIFO. When 3+ are pending we coalesce the queue tail into a
// "(N) Notifications — click to expand" summary toast so the user
// knows there's more without each one demanding 5s of screen time.
let _toastCount = 0;
const _toastQueue = [];
let _toastActive = false;
function _toastBuildEl(title, detail, type) {
  const toast = document.createElement('div');
  toast.className = `spell-toast spell-toast-${type}`;
  toast.style.bottom = `80px`;
  toast.innerHTML = `<strong>${escapeHtml(title)}</strong>`;
  if (detail) toast.innerHTML += `<br><span style="font-size:11px;opacity:.7">${escapeHtml(detail).slice(0, 80)}</span>`;
  return toast;
}
function _toastShowNext() {
  if (_toastActive) return;
  if (_toastQueue.length === 0) return;
  // Coalesce 3+ queued items into a summary entry so the user isn't
  // forced to wait through every individual notification.
  let item;
  if (_toastQueue.length >= 3) {
    const n = _toastQueue.length;
    _toastQueue.length = 0;
    item = { title: `(${n}) Notifications`, detail: 'Click to expand', type: 'info' };
  } else {
    item = _toastQueue.shift();
  }
  _toastActive = true;
  _toastCount = 1;
  const toast = _toastBuildEl(item.title, item.detail, item.type);
  document.body.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    setTimeout(() => {
      toast.remove();
      _toastCount = 0;
      _toastActive = false;
      _toastShowNext();
    }, 300);
  }, 5000);
}
function showSpellToast(title, detail, type) {
  _toastQueue.push({ title, detail, type });
  _toastShowNext();
}

// Undo toast — appears after a destructive turn (ad pause) and offers a
// one-click revert that re-routes through the SDK as a silent message.
// The SDK / skill layer is the source of truth for what was killed, so
// we just describe the intent ("reactivate the ad you just paused") and
// let Claude resolve the target from recent conversation context.
function showUndoToast({ title, detail, undoPrompt }) {
  const offset = _toastCount * 56;
  _toastCount++;
  const toast = document.createElement('div');
  toast.className = 'spell-toast spell-toast-undo';
  toast.style.bottom = `${80 + offset}px`;
  const body = document.createElement('div');
  body.style.flex = '1';
  body.innerHTML = `<strong>${escapeHtml(title)}</strong>`;
  if (detail) body.innerHTML += `<br><span style="font-size:11px;opacity:.7">${escapeHtml(detail).slice(0, 80)}</span>`;
  toast.appendChild(body);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'spell-toast-undo-btn';
  btn.textContent = 'Undo';
  let fired = false;
  const dismiss = () => {
    toast.style.opacity = '0';
    setTimeout(() => { toast.remove(); _toastCount = Math.max(0, _toastCount - 1); }, 300);
  };
  btn.addEventListener('click', () => {
    if (fired) return;
    fired = true;
    btn.textContent = 'Undoing…';
    btn.disabled = true;
    try { merlin.sendSilent(undoPrompt); } catch {}
    dismiss();
  });
  toast.appendChild(btn);
  document.body.appendChild(toast);
  setTimeout(() => { if (!fired) dismiss(); }, 6000);
}

// Queue of kill actions observed this turn. We wait until `result` (turn
// end) before surfacing the undo toast so the toast only appears after
// the model's response has printed — otherwise the toast overlaps the
// still-streaming "Pausing…" status row and feels like a glitch.
let _undoQueue = [];
function queueKillForUndo(toolName, input) {
  if (!toolName || typeof toolName !== 'string') return;
  if (!toolName.startsWith('mcp__merlin__')) return;
  if (!input || input.action !== 'kill') return;
  const tool = toolName.slice('mcp__merlin__'.length);
  const platformKey = tool.replace('_ads', '');
  const platformLabel = platformKey.charAt(0).toUpperCase() + platformKey.slice(1);
  const adRef = input.adId || input.ad_id || input.name || '';
  _undoQueue.push({
    platformKey,
    platformLabel,
    adRef,
  });
}
function flushUndoQueue() {
  if (!_undoQueue.length) return;
  // Collapse to one toast per platform — if Claude killed six ads in a
  // turn, surfacing six toasts would bury the rest of the UI. One toast
  // offering to "reactivate what you just paused on Meta" covers the
  // batch; Claude resolves the set from recent conversation context.
  const byPlatform = new Map();
  for (const k of _undoQueue) {
    if (!byPlatform.has(k.platformKey)) byPlatform.set(k.platformKey, k);
  }
  _undoQueue = [];
  for (const k of byPlatform.values()) {
    showUndoToast({
      title: `Paused ${k.platformLabel} ad${k.adRef ? '' : 's'}`,
      detail: k.adRef ? k.adRef : 'Tap Undo to reactivate.',
      undoPrompt: `Reactivate the ${k.platformLabel} ad${k.adRef ? ` (${k.adRef})` : 's'} you just paused. Use the activate action on ${k.platformKey}.`,
    });
  }
}

// ── Input Handling ──────────────────────────────────────────
// ── Ticking Timer ───────────────────────────────────────────
//
// REGRESSION GUARD (2026-04-23, §4.9):
// The ticker previously ran on `setInterval(…, 1000)`, which fired every
// second even while the main thread was busy rendering streaming tokens —
// compounding jank because setInterval drifts and queues multiple callbacks
// when the thread stalls. Moving to requestAnimationFrame achieves two
// things: (a) the updater yields to the browser's compositor so large
// streaming turns don't double-jank on the ticker callback, and (b) the
// callback naturally pauses when the tab is backgrounded (rAF is suspended
// in hidden tabs) — the old timer kept firing and rebuilding DOM for a tab
// nobody was looking at. We additionally `_tickerPaused` while streaming
// (`isStreaming === true`) so the ticker doesn't repaint every single
// frame during heavy token bursts — we update only when the visible-second
// boundary crosses. Never switch back to setInterval without reading this.
let tickerRafHandle = null;
let tickerEl = null;
let _tickerStart = 0;
let _tickerLastSec = -1;

// formatElapsed renders an elapsed-seconds count as a compact human
// duration: 45 → "45s", 160 → "2m 40s", 3725 → "1h 2m 5s". Used by the
// live turn ticker AND the post-turn stats line so long onboarding /
// render / batch turns read as minutes+seconds instead of a raw 3-digit
// second count ("160s..." was confusing — see Ryan's report 2026-05-22).
function formatElapsed(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m ${sec}s`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

function _tickerLoop() {
  tickerRafHandle = null;
  if (!tickerEl) return;
  const elapsed = Math.floor((Date.now() - _tickerStart) / 1000);
  // Pause paint during streaming heavy bursts — we still advance the
  // second counter below so the ticker jumps forward when we resume.
  if (elapsed !== _tickerLastSec) {
    _tickerLastSec = elapsed;
    // Skip DOM write while streaming high-rate token deltas; the next
    // finalize will refresh the visible second. Always paint first
    // second so the ticker doesn't appear stuck at "0s" on turn start.
    if (!isStreaming || elapsed < 2) {
      tickerEl.textContent = `${formatElapsed(elapsed)}…`;
      scrollToBottom();
    }
  }
  tickerRafHandle = requestAnimationFrame(_tickerLoop);
}

function startTickingTimer() {
  stopTickingTimer();
  tickerEl = document.createElement('div');
  tickerEl.className = 'turn-stats ticker-live';
  tickerEl.textContent = '0s';
  messages.appendChild(tickerEl);
  scrollToBottom();
  _tickerStart = Date.now();
  _tickerLastSec = -1;
  tickerRafHandle = requestAnimationFrame(_tickerLoop);
}

function stopTickingTimer() {
  if (tickerRafHandle) { cancelAnimationFrame(tickerRafHandle); tickerRafHandle = null; }
  if (tickerEl) { tickerEl.remove(); tickerEl = null; }
}

// ── Status Label (persistent, debounced, no layout shift) ───
let _statusDebounce = null;
let _currentStatusLabel = '';

let _stuckTimer = null;
let _cancelBtnTimer = null;
// CANCEL_BTN_DELAY_MS — when a single tool-use status persists this long
// without changing, fade in a Cancel button next to the spinner. 30s is
// short enough to escape a hung WebFetch / brand-scrape / external API
// call before the user gets frustrated, long enough to avoid noise on
// legitimately-long tools (HeyGen renders, large image batches).
//
// REGRESSION GUARD (2026-04-29, trypog.co WebFetch 5-minute hang):
// Before this affordance, a hung tool call left the user staring at
// the spinner with no escape — only force-quitting Merlin would
// reclaim the chat. The Cancel button calls
// merlin.abortActiveQuery() which interrupts the SDK turn and unwinds
// the for-await loop. Pairs with the brand_scrape routing rule in
// commands/merlin.md (prevents the most-common cause) + the abort-active-
// query IPC handler in main.js (the actual escape hatch).
//
// (The "— taking a while..." textual stuck hint that originally
// accompanied this affordance was removed 2026-05-04 per Ryan: it
// added visual noise on legitimately-long tools and the Cancel
// button is the actionable escape, not the suffix.)
const CANCEL_BTN_DELAY_MS = 30000;

function _onCancelButtonClick() {
  // Optimistic UI — disable the button so the user can't double-click,
  // show "Cancelling…" so they know the click registered. The IPC reply
  // is fire-and-forget; the real state reset arrives via the
  // 'query-aborted' event broadcast from main.js, which the existing
  // session-event listener already handles (clears the spinner + status
  // row when the for-await loop unwinds).
  const btn = document.querySelector('.chat-status-cancel');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Cancelling…';
  }
  if (window.merlin && typeof window.merlin.abortActiveQuery === 'function') {
    window.merlin.abortActiveQuery().catch(() => {});
  }
}

function setStatusLabel(label) {
  if (label === _currentStatusLabel) return; // no-op if same
  _currentStatusLabel = label;
  // REGRESSION GUARD (2026-05-22, onboarding-verb-vanishes-at-2min):
  // showTypingIndicator() arms a 120s `typingStuckTimeout` that calls
  // clearStatusLabel() to wipe a stale "Thinking" if a turn silently dies.
  // But a real progress verb (a tool label or "Weaving a response") proves
  // the turn is ALIVE — so once we set one, cancel that stuck-clear. Without
  // this, any turn longer than 2 minutes (onboarding scrape + product import,
  // video render, large ad batch) had its spinner verb erased mid-flight,
  // leaving just the bare timer counting (Ryan's "160s..., no verb" report).
  // Genuine hangs are still caught by the session watchdog (TOOL_STALL_MS /
  // TEXT_STALL_MS) + the Cancel button; turn end clears the label normally.
  // The stuck-clear stays armed only while the label is still the initial
  // "Thinking" (the turn has produced nothing yet).
  if (label !== 'Thinking' && typingStuckTimeout) {
    clearTimeout(typingStuckTimeout);
    typingStuckTimeout = null;
  }
  if (_statusDebounce) clearTimeout(_statusDebounce);
  if (_stuckTimer) clearTimeout(_stuckTimer);
  if (_cancelBtnTimer) clearTimeout(_cancelBtnTimer);
  // Short debounce (50ms) to batch rapid status changes without creating a visible dead zone.
  // Previous 300ms delay combined with the 2s scheduleTypingIndicator delay left users
  // with no feedback for up to 2.3 seconds between responses.
  _statusDebounce = setTimeout(() => {
    const status = document.getElementById('chat-status');
    const existing = status.querySelector('.chat-status-label');
    if (existing) {
      existing.textContent = label;
      // Remove a stale Cancel button from the prior status — fresh status
      // means whatever was hanging just resolved.
      const staleBtn = status.querySelector('.chat-status-cancel');
      if (staleBtn) staleBtn.remove();
    } else {
      status.innerHTML = `<div class="chat-status-row"><span class="status-spinner">✦</span> <span class="chat-status-label">${escapeHtml(label)}</span></div>`;
    }
    _statusDebounce = null;
  }, 50);

  // (The "— taking a while..." stuck-detection suffix was removed at
  // Ryan's explicit request 2026-05-04: it was visual noise on
  // legitimately-long tools — image/video gen, brand scrape, large
  // ad batches, HeyGen renders — and the Cancel-button fade-in below
  // is the real escape hatch for hung calls anyway. The status label
  // now stays exactly as the tool first set it; users see "BREWING
  // AN IMAGE" instead of "BREWING AN IMAGE — taking a while..." on
  // long generations. _stuckTimer is intentionally unset; clearStatusLabel
  // still calls clearTimeout(_stuckTimer) on a possibly-null handle,
  // which is a no-op — preserved for forward compatibility if a
  // future visual stuck-affordance is reintroduced.)

  // Cancel-button fade-in — at CANCEL_BTN_DELAY_MS, append a Cancel
  // button next to the spinner so the user can break out of a hung tool.
  _cancelBtnTimer = setTimeout(() => {
    const statusEl = document.getElementById('chat-status');
    const row = statusEl?.querySelector('.chat-status-row');
    const labelEl = statusEl?.querySelector('.chat-status-label');
    if (!row || !labelEl) return;
    // Only show if the label still hasn't moved — same-label-still-here
    // signals the underlying tool call hasn't progressed.
    if (!labelEl.textContent.startsWith(label)) return;
    if (row.querySelector('.chat-status-cancel')) return; // already there
    const btn = document.createElement('button');
    btn.className = 'chat-status-cancel';
    btn.type = 'button';
    btn.textContent = 'Cancel';
    btn.title = 'Stop the current tool call (use this if Merlin is hung on a slow website fetch).';
    // Inline style — keeps the addition self-contained (no style.css edit
    // needed in the same release; aesthetic mirrors the Cancel button on
    // the manual-key modals).
    btn.style.cssText = 'margin-left:10px;padding:2px 10px;font-size:12px;background:transparent;color:var(--text-secondary,#a1a1aa);border:1px solid var(--border,#3a3a40);border-radius:4px;cursor:pointer;font-family:inherit;';
    btn.onmouseenter = () => { btn.style.background = 'var(--accent-bg,#2a2a30)'; btn.style.color = 'var(--text,#e4e4e7)'; };
    btn.onmouseleave = () => { btn.style.background = 'transparent'; btn.style.color = 'var(--text-secondary,#a1a1aa)'; };
    btn.onclick = _onCancelButtonClick;
    row.appendChild(btn);
  }, CANCEL_BTN_DELAY_MS);
}

// Reusable context menu
function showContextMenu(e, items) {
  document.querySelectorAll('.merlin-context-menu').forEach(m => m.remove());
  const menu = document.createElement('div');
  menu.className = 'merlin-context-menu';
  items.forEach(item => {
    const el = document.createElement('div');
    el.className = 'context-menu-item';
    el.textContent = item.label;
    if (item.danger) el.style.color = '#ef4444';
    el.addEventListener('click', () => { menu.remove(); item.action(); });
    menu.appendChild(el);
  });
  // Position off-screen first so the menu can be measured, then clamp to
  // viewport so it never clips at the right or bottom edge (users right-click
  // anywhere, including on platform cards near the window edge — "Disconnect"
  // was being cut off when the card sat close to the right border).
  menu.style.left = '-9999px';
  menu.style.top = '-9999px';
  document.body.appendChild(menu);
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  const left = Math.max(4, Math.min(e.clientX, window.innerWidth - mw - 8));
  const top = Math.max(4, Math.min(e.clientY, window.innerHeight - mh - 8));
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
  const close = (ev) => { if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener('click', close); } };
  setTimeout(() => document.addEventListener('click', close), 0);
}

function closeAgencyOverlay() {
  const o = document.getElementById('agency-overlay');
  if (!o) return;
  // Fire the teardown event so the Reports modal can unregister its
  // document-level Escape/Tab listeners before the element is removed.
  // The handler is registered with {once:true}, so the recursive call
  // from inside cleanup() won't re-fire it.
  o.dispatchEvent(new CustomEvent('report:cleanup'));
  const still = document.getElementById('agency-overlay');
  if (still) still.remove();
}

function clearStatusLabel() {
  if (_statusDebounce) { clearTimeout(_statusDebounce); _statusDebounce = null; }
  if (_stuckTimer) { clearTimeout(_stuckTimer); _stuckTimer = null; }
  if (_cancelBtnTimer) { clearTimeout(_cancelBtnTimer); _cancelBtnTimer = null; }
  _currentStatusLabel = '';
  document.getElementById('chat-status').innerHTML = '';
}

// query-aborted — fired by main.js's abort-active-query IPC handler
// when the user clicks the Cancel button. Clear the status row + show a
// brief "Cancelled" toast so the user sees their click took effect even
// if the SDK takes a beat to fully unwind. The for-await loop's natural
// finally block will also reset state, so this is a UX-immediacy hook.
if (merlin && typeof merlin.onQueryAborted === 'function') {
  merlin.onQueryAborted(() => {
    clearStatusLabel();
    _queueBadgeState = { depth: 0, lastChange: null };
    _renderQueueBadge();
    if (typeof showToast === 'function') {
      showToast('Cancelled. Send a new message when you\'re ready.');
    }
  });
}

// ── Mid-turn queue badge ────────────────────────────────────────
//
// REGRESSION GUARD (2026-04-29, mid-turn-queue-visible-feedback):
// While the SDK is in the middle of a tool call (image generation,
// brand_scrape, WebFetch, anything taking >1s), resolveNextMessage in
// main.js is null, so any message the user types lands in
// pendingMessageQueue. main.js drains it on the NEXT turn boundary
// (the while(true) drain in messageGenerator). But without this badge,
// the user has zero UI feedback that the message landed — appears
// identical to typing into a void. The 2026-04-29 incident: Ryan typed
// "?" then "helloe?" while a tool was hung; both messages disappeared
// from the agent's perspective until the long tool finished, and the
// user assumed they were silently dropped.
//
// State machine lives in app/sdk-parity.js:queueBadgeReducer (pure,
// fully unit-tested at app/sdk-parity.test.js). The reducer is fed
// 'queued' / 'drained' / 'reset' events. We render the resulting
// badge string into a small chip inside the chat-status-row so it
// sits next to the spinner.

let _queueBadgeState = { depth: 0, lastChange: null };
// sdk-parity.js exposes window.MerlinSdkParity via UMD shim (see app/sdk-parity.js
// header). It's loaded by index.html as a <script src> tag BEFORE renderer.js.
// If the global isn't there for any reason (script tag removed, CSP block,
// load order regression), the badge silently no-ops — better to not show a
// "queued" indicator than to crash the chat-status row.
const _queueBadgeReducer = (typeof window !== 'undefined' && window.MerlinSdkParity)
  ? window.MerlinSdkParity.queueBadgeReducer
  : null;

// _queueBadgeLabel — cached badge string returned by the reducer. Single
// source of truth for the visible label so renderer + reducer can never
// drift on format/cap/null-when-zero. Set in the IPC event handlers when
// the reducer runs; read by _renderQueueBadge.
//
// REGRESSION GUARD (2026-04-29, Gitar PR #148 finding): an earlier
// version recomputed the label inline as
//   const label = `queued (${_queueBadgeState.depth})`;
// duplicating the formatting that the reducer at sdk-parity.js:81-84
// already encapsulated (50-cap, null-when-zero). Currently the two
// implementations agreed, but a future change to the badge format
// (localization, different cap, different copy) would only update one
// site. Use the reducer's `badge` field directly.
let _queueBadgeLabel = null;

function _renderQueueBadge() {
  const status = document.getElementById('chat-status');
  if (!status) return;
  let badge = status.querySelector('.chat-status-queued');
  if (!_queueBadgeLabel) {
    if (badge) badge.remove();
    return;
  }
  // If the chat-status-row hasn't been rendered yet (typing indicator
  // hasn't fired), inject a minimal row so the user still sees feedback.
  let row = status.querySelector('.chat-status-row');
  if (!row) {
    status.innerHTML = `<div class="chat-status-row"><span class="status-spinner">✦</span> <span class="chat-status-label">Thinking</span></div>`;
    row = status.querySelector('.chat-status-row');
  }
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'chat-status-queued';
    badge.style.cssText = 'margin-left:10px;padding:2px 8px;font-size:11px;background:rgba(99,102,241,0.18);color:#c7d2fe;border:1px solid rgba(99,102,241,0.35);border-radius:4px;font-family:inherit;letter-spacing:0.02em;';
    badge.title = "You typed while Merlin was busy. We'll handle these as soon as the current step finishes.";
    row.appendChild(badge);
  }
  badge.textContent = _queueBadgeLabel;
  // Subtle pulse on update so the user notices the count tick.
  badge.style.animation = 'none';
  // Force a reflow so the next animation reapplies (DOM trick).
  void badge.offsetWidth;
  badge.style.animation = 'merlin-queue-pulse 600ms ease-out';
}

// Inject the keyframe once. style.css is updateable but we keep the
// animation here so the badge ships self-contained.
(function ensureQueuePulseKeyframe() {
  if (document.getElementById('merlin-queue-pulse-style')) return;
  const s = document.createElement('style');
  s.id = 'merlin-queue-pulse-style';
  s.textContent = '@keyframes merlin-queue-pulse { 0% { transform: scale(1); } 30% { transform: scale(1.08); } 100% { transform: scale(1); } }';
  document.head.appendChild(s);
})();

// REGRESSION GUARD (2026-05-10, BUG-F002): connection-tile loading state.
// Applied during the async getConnectedPlatforms fetch so the previous
// .connected accent doesn't flicker against ambiguous state. Cleared
// when the IPC resolves OR after a 10s safety timeout (matches the
// BUG-F003 IPC deadline).
(function ensureMagicTileLoadingStyle() {
  if (document.getElementById('merlin-magic-tile-loading-style')) return;
  const s = document.createElement('style');
  s.id = 'merlin-magic-tile-loading-style';
  s.textContent = '.magic-tile.loading { opacity: 0.5; pointer-events: none; cursor: wait; }';
  document.head.appendChild(s);
})();

if (merlin && typeof merlin.onMessageQueued === 'function' && _queueBadgeReducer) {
  merlin.onMessageQueued((payload) => {
    const { state, badge } = _queueBadgeReducer(_queueBadgeState, { type: 'queued', depth: payload && payload.depth });
    _queueBadgeState = state;
    _queueBadgeLabel = badge;
    _renderQueueBadge();
  });
}
if (merlin && typeof merlin.onMessageQueueDrained === 'function' && _queueBadgeReducer) {
  merlin.onMessageQueueDrained((payload) => {
    const { state, badge } = _queueBadgeReducer(_queueBadgeState, { type: 'drained', depth: payload && payload.depth });
    _queueBadgeState = state;
    _queueBadgeLabel = badge;
    _renderQueueBadge();
  });
}

// ── Typing Indicator ────────────────────────────────────────
function showTypingIndicator() {
  // Only set if nothing else is already showing
  if (!document.getElementById('chat-status').innerHTML) {
    setStatusLabel('Thinking');
  }
  // Auto-clear after 2 minutes to prevent stuck status
  if (typingStuckTimeout) clearTimeout(typingStuckTimeout);
  typingStuckTimeout = setTimeout(() => {
    clearStatusLabel();
    typingStuckTimeout = null;
  }, 120000);
}

function removeTypingIndicator() {
  if (typingStuckTimeout) { clearTimeout(typingStuckTimeout); typingStuckTimeout = null; }
  // Don't clear status — let tool status take over. Only clear on session end.
}

function sendMessage() {
  // Double-submit guard: Enter held, or Enter+click before the input gets
  // disabled, can call this several times and fire multiple real agent turns.
  // sessionActive is set synchronously below (before this returns) and cleared
  // by the existing finalize/error lifecycle, so re-entry while a turn is in
  // flight is a safe no-op that reuses managed state. RSI 2026-06-22.
  if (isStreaming || sessionActive) return;
  const rawText = input.value.trim();
  const attachments = (typeof _getAttachmentsForSend === 'function') ? _getAttachmentsForSend() : [];
  // Allow sending with attachments-only (no typed text) — common pattern when
  // the user drops a screenshot and wants Merlin to "look at this" with no
  // accompanying instruction. The agent's content SKILL routes the implicit
  // "what do I do with these?" intent.
  if (!rawText && attachments.length === 0) return;
  const text = (typeof formatAttachmentsForMessage === 'function')
    ? formatAttachmentsForMessage(rawText, attachments)
    : rawText;

  // Offline gate — prevent sending when disconnected
  if (!navigator.onLine) {
    const bubble = addClaudeBubble();
    textBuffer = 'You\'re offline. Check your internet connection and try again.';
    finalizeBubble();
    return;
  }

  // Trial expiry gate — soft block, allow key activation
  if (_trialExpired) {
    showModal({
      title: 'Your Free Trial Has Ended',
      body: 'Your brands, products, and all creative learnings are saved and ready to go. Subscribe to pick up right where you left off, or enter a license key below.',
      inputPlaceholder: 'License key (e.g. XXXX-XXXX)',
      confirmLabel: 'Activate Key',
      cancelLabel: 'Subscribe',
      onConfirm: (key) => {
        if (key && key.length > 0) {
          merlin.activateKey(key).then((result) => {
            if (result.success) {
              // Flip to "Manage Pro" state — hiding the button leaves
              // the user with no path to the billing portal.
              const btn = document.getElementById('subscribe-btn');
              btn.classList.remove('hidden-sub');
              btn.classList.add('subscribed');
              btn.style.borderColor = '';
              btn.style.animation = '';
              document.getElementById('trial-text').textContent = '✦ Pro';
              document.querySelector('.subscribe-cta').textContent = 'Manage';
              _trialExpired = false;
              const bubble = addClaudeBubble();
              textBuffer = '✦ Welcome to Merlin Pro — all features unlocked.';
              finalizeBubble();
              sendMessage();
            } else {
              showModal({ title: 'Invalid Key', body: result.error || 'That key didn\'t work. Check for typos and try again.', confirmLabel: 'OK', onConfirm: () => {} });
            }
          });
        } else {
          merlin.openSubscribe();
        }
      },
      onCancel: () => { merlin.openSubscribe(); },
    });
    return;
  }

  checkFrustration(text);
  // First real turn — clear the starter chips so they don't clutter the
  // thread once the conversation has begun.
  try { dismissStarterChips(); } catch {}
  // New turn cancels any in-flight TTS so the wizard never talks over itself.
  stopSpeaking();
  // Voice-output mode: play a short "thinking" filler to mask the gap between
  // send and the first streamed voice chunk (~500-2000 ms in practice). Fire-
  // and-forget; the first real speak chunk stops it via stopFiller() inside
  // _createSpeakPlayback.playNext. If the cache isn't ready yet, the helper
  // no-ops silently — no modal, no error.
  if (voiceEnabled) playFiller();
  _userMessageCount = (_userMessageCount || 0) + 1;
  _lastUserMessage = text;
  addUserBubble(text);
  beginAgentTurn('send-message'); // arms the no-events stall detector
  merlin.sendMessage(text);
  input.value = '';
  autoResize();
  // Clear chips after the message is committed to the queue. Removing earlier
  // would race with a renderer-side error path (e.g. trial-expired modal)
  // that returns from sendMessage without actually sending — the user would
  // lose their attachments without seeing them go anywhere.
  if (typeof clearAttachments === 'function') clearAttachments();
}

let _lastUserMessage = '';

input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
  // Escape to stop generation.
  //
  // REGRESSION GUARD (2026-05-03, escape-cancel-leaves-stale-bubble-absorbing-tokens incident):
  // Pre-fix this called only `merlin.stopGeneration()` which signals
  // the message GENERATOR (the iterable feeding new user turns) but
  // does NOT abort the in-flight SDK query. The for-await loop in
  // main.js kept consuming SDK frames; late text_delta events landed
  // in `appendText`, opened a fresh "stale" bubble (because
  // finalizeBubble had nulled currentBubble), and then absorbed the
  // NEXT user turn's tokens — the two-conversations-in-one-bubble
  // bug the user reported. Plus the "TALKING TO META" status pill
  // never cleared because clearStatusLabel was missing.
  //
  // Fix:
  //   1. Mark the current bubble dataset.canceled='true' so
  //      appendText drops late-arrival writes.
  //   2. Call merlin.abortActiveQuery() — the REAL SDK interrupt
  //      (main.js:abort-active-query → activeQuery.interrupt()).
  //      stopGeneration alone never stopped the stream.
  //   3. clearStatusLabel() — belt-and-suspenders before the
  //      `query-aborted` IPC fires (covers the < 50ms gap).
  if (e.key === 'Escape' && (isStreaming || sessionActive)) {
    e.preventDefault();
    stopSpeaking();
    if (currentBubble) currentBubble.dataset.canceled = 'true';
    if (typeof merlin.abortActiveQuery === 'function') {
      try { merlin.abortActiveQuery().catch(() => {}); } catch {}
    }
    if (typeof merlin.stopGeneration === 'function') {
      // Still call stopGeneration so the generator terminates cleanly
      // for the next user turn — abortActiveQuery only unwinds the
      // current SDK call.
      try { merlin.stopGeneration(); } catch {}
    }
    finalizeBubble();
    removeTypingIndicator();
    stopTickingTimer();
    if (typeof clearStatusLabel === 'function') {
      try { clearStatusLabel(); } catch {}
    }
    sessionActive = false;
    isStreaming = false;
    setInputDisabled(false);
    input.focus();
  }
  // Up arrow in empty input to recall last message
  if (e.key === 'ArrowUp' && input.value === '' && _lastUserMessage) {
    e.preventDefault();
    input.value = _lastUserMessage;
    autoResize();
    // Put cursor at end
    input.selectionStart = input.selectionEnd = input.value.length;
  }
});

sendBtn.addEventListener('click', sendMessage);

// ── Voice Input (streaming MediaRecorder → whisper.cpp) ──────
// Records mic audio in the renderer (webm/opus) with a 1s timeslice,
// so `ondataavailable` fires every ~1s with more audio. Each firing
// re-transcribes the cumulative blob via main.js (ffmpeg → whisper-cli)
// and updates the input with the latest text in desaturated gray
// (.voice-interim). On stop, the final transcription flips the color
// back to normal. Escape cancels and restores whatever was in the
// input before recording.
//
// Why 1 s (tightened from 2.5 s in v1.16): a typical PTT utterance is
// 1.5–3 s. With a 2.5 s timeslice, MOST sessions end before any
// interim fires — the user sees nothing until whisper finishes the
// final transcription. Dropping to 1 s guarantees at least one interim
// during any meaningful utterance so the user sees their words appear
// as they speak (Jarvis-tier feedback loop), AND trims the FINAL
// chunk's size at stop() — after a 1.2 s utterance, the final chunk
// is ~200 ms of encoded audio instead of 1.2 s, measurably tightening
// the speech-end → input.value latency. The `streamBusy` guard below
// prevents overlapping whisper calls when interims take longer than
// one timeslice window on slow machines.
//
// S-tier PTT flow (v1.16 upgrade):
//   * One tap to start (unchanged), auto-stop on 700 ms of silence after
//     the user has spoken. No second tap required.
//   * A VAD (voice-activity-detector.js) polls the mic energy at 50 Hz,
//     calibrates the room baseline for ~300 ms, then fires
//     onSilenceDetected → stopRecording. If Web Audio isn't available,
//     recording falls back to fully manual (tap-again-to-stop).
//   * Final transcript lands in the input box and stays there. The user
//     reviews it and presses Enter / the send button when ready. No
//     auto-send — a misheard word shouldn't ship a message before the
//     user has a chance to fix it.
const micBtn = document.getElementById('mic-btn');
let mediaRecorder = null;
let audioStream = null;
let recordingChunks = [];
let isRecording = false;
let isCanceled = false;
let streamBusy = false;     // prevents overlapping whisper-cli calls
let voiceBaseText = '';     // text that was in input before recording started
let vadHandle = null;       // active voice-activity-detector handle (null when idle)

async function transcribeCurrent(isInterim) {
  if (recordingChunks.length === 0) return;
  const blob = new Blob(recordingChunks, { type: 'audio/webm' });
  const arrayBuffer = await blob.arrayBuffer();
  const bytes = Array.from(new Uint8Array(arrayBuffer));
  try {
    const result = await merlin.transcribeAudio(bytes);
    if (result && result.transcript && result.transcript.trim()) {
      const text = result.transcript.trim();
      input.value = (voiceBaseText + text).replace(/^\s+/, '');
      if (isInterim) input.classList.add('voice-interim');
      else input.classList.remove('voice-interim');
      autoResize();
    } else if (result && result.error && !isInterim) {
      // "empty" isn't really a failure — the user either didn't speak or
      // clicked too quickly. Silently drop it; no modal. Any other code
      // gets the humanized message.
      if (result.error === 'transcribe:empty') return;
      showModal({
        title: 'Transcription failed',
        body: humanizeTranscriptionError(result.error, result.errorDetail),
        confirmLabel: 'OK',
      });
    }
  } catch (err) {
    // Interim failures are silent — next chunk will retry. Only surface
    // the error on the final (post-stop) transcription.
    if (!isInterim) {
      console.warn('transcribeAudio threw:', err);
      showModal({
        title: 'Transcription failed',
        body: humanizeTranscriptionError('', err && err.message ? err.message : String(err)),
        confirmLabel: 'OK',
      });
    }
  }
}

async function startRecording() {
  try {
    audioStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        // All three browser processors ON. echoCancellation is critical for
        // barge-in — without it, Kokoro's own audio bleeds back into the mic
        // during a user interrupt and Whisper transcribes Merlin's voice as
        // user input. noiseSuppression keeps baseline RMS low for the VAD's
        // adaptive threshold. autoGainControl levels quiet speakers so the
        // VAD doesn't need to chase a moving target.
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err) {
    console.warn('getUserMedia failed:', err);
    showModal({
      title: 'Microphone blocked',
      body: 'Voice input needs microphone access. Check Windows mic permissions for Merlin and try again.',
      confirmLabel: 'OK',
    });
    return;
  }
  // Capture whatever was in the input so streaming updates append to it
  voiceBaseText = input.value ? input.value.trimEnd() + ' ' : '';
  recordingChunks = [];
  isCanceled = false;
  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
    ? 'audio/webm;codecs=opus'
    : 'audio/webm';
  mediaRecorder = new MediaRecorder(audioStream, { mimeType: mime });

  mediaRecorder.ondataavailable = async (e) => {
    if (e.data && e.data.size > 0) recordingChunks.push(e.data);
    // Interim streaming transcription (gray) — skip if a previous call
    // is still in flight; we'll catch up on the next chunk.
    if (isRecording && !isCanceled && !streamBusy && recordingChunks.length > 0) {
      streamBusy = true;
      try { await transcribeCurrent(true); }
      finally { streamBusy = false; }
    }
  };

  mediaRecorder.onstop = async () => {
    try { audioStream.getTracks().forEach(t => t.stop()); } catch {}
    audioStream = null;
    stopVAD();
    micBtn.classList.remove('recording');
    // Wait for any in-flight interim transcription to settle before final
    while (streamBusy) await new Promise(r => setTimeout(r, 50));

    if (isCanceled) {
      // Revert to whatever was in the input before recording
      input.value = voiceBaseText.trimEnd();
      input.classList.remove('voice-interim');
      autoResize();
      isCanceled = false;
      return;
    }
    if (recordingChunks.length === 0) return;

    micBtn.classList.add('transcribing');
    micBtn.disabled = true;
    try {
      await transcribeCurrent(false);  // final → strips gray class
      input.focus();
      // Transcript now sits in the input box. User reviews it and hits
      // Enter (or the send button) to send. Whisper mis-hears often
      // enough — "push my Meta ads" / "crush my Meta ads" — that a
      // review beat is worth more than a one-tap send.
    } finally {
      micBtn.classList.remove('transcribing');
      micBtn.disabled = false;
    }
  };

  // 1000ms timeslice — see the voice-input section header comment for
  // why this is 1 s instead of the old 2.5 s (interim coverage + smaller
  // tail chunk at stop()).
  mediaRecorder.start(1000);
  isRecording = true;
  micBtn.classList.add('recording');

  // Attach the VAD last, after the MediaRecorder is running and bound to
  // the stream. A speech-start event is informational (no UI change beyond
  // the existing `.recording` class), but silence-end triggers the auto-
  // stop that closes the PTT turn. If Web Audio isn't available the
  // attachVAD stub no-ops and the user falls back to tap-again-to-stop.
  if (window.MerlinVAD && window.MerlinVAD.attachVAD) {
    try {
      vadHandle = window.MerlinVAD.attachVAD(audioStream, {
        onSilenceDetected: () => {
          if (isRecording && !isCanceled) stopRecording();
        },
        onMaxDuration: () => {
          if (isRecording && !isCanceled) stopRecording();
        },
      });
    } catch (err) {
      console.warn('[vad] attach failed, falling back to manual stop:', err);
      vadHandle = null;
    }
  }
}

// Tear down the VAD before MediaRecorder.stop fires the final
// `ondataavailable` — otherwise a stray tick between stop() and the
// handle.stop() call could kick off another transcribeCurrent pass after
// the user's turn is already over.
function stopVAD() {
  if (vadHandle) {
    try { vadHandle.stop(); } catch (_) {}
    vadHandle = null;
  }
}

function stopRecording() {
  if (mediaRecorder && isRecording) {
    stopVAD();
    try { mediaRecorder.stop(); } catch (e) { console.warn('stop error', e); }
    isRecording = false;
  }
}

function cancelRecording() {
  if (mediaRecorder && isRecording) {
    stopVAD();
    isCanceled = true;
    try { mediaRecorder.stop(); } catch (e) { console.warn('cancel error', e); }
    isRecording = false;
  }
}

micBtn.addEventListener('click', () => {
  // Barge-in: if Merlin is currently speaking, ramp Kokoro's volume to
  // zero over 150 ms before tearing down the playback session. Abrupt
  // stops click audibly; the ramp produces a clean "Merlin stops mid-
  // sentence because the user started talking" handoff. Runs in parallel
  // with startRecording so the mic is already open by the time the ramp
  // completes.
  if (currentAudio) rampDownAndStopSpeaking();
  if (isRecording) stopRecording();
  else startRecording();
});

// Escape cancels recording entirely (restores pre-recording text).
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && isRecording) cancelRecording();
});

// Ctrl/Cmd+D toggles the microphone (mirrors mic-btn click).
// Ctrl/Cmd+S narrates the most recent assistant bubble (mirrors replay-btn click).
// Plain Ctrl/Cmd only — let Shift/Alt variants fall through to browser defaults.
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
  const k = (e.key || '').toLowerCase();
  if (k === 'd') {
    e.preventDefault();
    if (isRecording) stopRecording();
    else startRecording();
  } else if (k === 's') {
    e.preventDefault();
    const bubbles = document.querySelectorAll('.msg-bubble[data-speak-text]');
    const last = bubbles[bubbles.length - 1];
    if (!last) return;
    if (currentSpeakingBubble === last) stopSpeaking();
    else speakMessage(last.dataset.speakText, last);
  }
});

// ── Voice Output (Kokoro TTS → bm_george wizard voice) ──────
// Claude opts into speaking a response via a leading `<voice>speak</voice>`
// metadata tag. The tag is stripped before render (during streaming and on
// finalize) so the user never sees it. When the speaker is toggled on AND
// Claude opted in, the cleaned text is synthesized in main.js and played
// via Blob URL + HTMLAudioElement. Every assistant bubble also gets a
// replay button so the user can hear any past message on demand, even when
// the global toggle is off. Last-writer-wins: a new playback aborts the
// prior one, and any of (Escape, toggle off, new message send) stops audio.
const speakerBtn = document.getElementById('speaker-btn');
let voiceEnabled = localStorage.getItem('merlin.voiceOutput') === '1';
let currentAudio = null;
let currentSpeakingBubble = null;
let _speakReqSeq = 0;          // monotonic id per playback session — lets chunks from a stale request be ignored
let _activeSpeakReqId = null;  // only chunks tagged with this id are queued
// Streaming-speak session for the bubble currently being produced by Claude.
// Unlike one-shot speakMessage, this session is fed sentence-by-sentence as
// Claude's stream arrives so audio starts before the response finishes.
// See _ensureStreamingSpeak / _flushStreamingSpeakSentences below.
let _streamSpeakState = null;

function stripVoiceTag(raw) {
  if (!raw) return { speak: false, cleaned: '', resolved: true };
  const m = raw.match(/^<voice>(speak|silent)<\/voice>\s*\n?/);
  if (m) return { speak: m[1] === 'speak', cleaned: raw.slice(m[0].length), resolved: true };
  // Partial tag still streaming in — suppress the first line until we
  // know whether Claude is opening with a voice tag or real content.
  // The tag is at most 21 chars; beyond 30 we assume it was never there.
  if (raw.length < 30) {
    if ('<voice>speak</voice>'.startsWith(raw) || '<voice>silent</voice>'.startsWith(raw)) {
      return { speak: false, cleaned: '', resolved: false };
    }
  }
  return { speak: false, cleaned: raw, resolved: true };
}

function applySpeakerState() {
  if (!speakerBtn) return;
  if (voiceEnabled) speakerBtn.classList.add('on');
  else speakerBtn.classList.remove('on');
  speakerBtn.setAttribute('aria-pressed', voiceEnabled ? 'true' : 'false');
  speakerBtn.title = voiceEnabled
    ? 'Voice on — Merlin speaks insights aloud. Click to mute.'
    : 'Voice off — Click to let Merlin speak insights aloud.';
}
applySpeakerState();

if (speakerBtn) {
  speakerBtn.addEventListener('click', () => {
    voiceEnabled = !voiceEnabled;
    localStorage.setItem('merlin.voiceOutput', voiceEnabled ? '1' : '0');
    applySpeakerState();
    if (!voiceEnabled) stopSpeaking();
  });
}

function clearSpeakingIndicator(bubbleEl) {
  if (!bubbleEl) return;
  bubbleEl.classList.remove('speaking');
  const btn = bubbleEl.querySelector('.replay-btn');
  if (btn) btn.classList.remove('speaking');
}

// Ramp-and-stop for barge-in. Fades the currently-playing chunk from its
// present volume to 0 over BARGE_RAMP_MS, then calls stopSpeaking() to
// tear down the queue. Uses requestAnimationFrame so the ramp tracks the
// compositor rather than a fixed setInterval — feels smoother on
// high-refresh displays. If the audio element vanishes mid-ramp (e.g. a
// later stopSpeaking beats us to it), we exit quietly.
//
// Why not Web Audio GainNode: HTMLAudioElement.volume is a direct
// multiplier that takes effect on the next buffer pull, which is
// indistinguishable from a GainNode at this short a ramp. Avoiding the
// extra node keeps barge-in purely additive to the existing playback
// path — no risk of regressing normal playback.
//
// Why 80 ms (tightened from 150 ms): Jarvis-tier barge-in should feel
// instant. 80 ms is still long enough to dodge the perceptible "click"
// of a hard audio stop at non-zero volume (anything under ~40 ms
// sounds abrupt on the majority of voices/content), but short enough
// that the user's "stop talking to me" signal is honored in well under
// one speech frame — indistinguishable from instant to the ear.
const BARGE_RAMP_MS = 80;

// ── Filler phrase playback ────────────────────────────────────
// Masks the Claude-response TTFB. On every voice-enabled send we play a
// short pre-synthesized "thinking" phrase (Got it, one sec. / Okay, let me
// take a look. / ...). The first real streaming-speak chunk killfades it
// immediately via stopFiller() so the user never hears an overlap.
//
// State:
//   _fillerPlayback — { els: Array<{url, audio}>, idx, alive: bool } | null
//                     `alive` is the single flag every async callback
//                     checks before advancing/ending — that way stopFiller
//                     can interrupt in the middle of playNext without
//                     races.
let _fillerPlayback = null;

async function playFiller() {
  if (!voiceEnabled) return;
  if (!merlin.getFillerAudio) return;
  // Don't layer fillers — if one's already playing from a rapid double-send,
  // drop it and start fresh.
  stopFiller();
  let res;
  try { res = await merlin.getFillerAudio(); }
  catch { return; }
  // After await the user may have already cancelled voice, or real speech
  // may have started. Bail if so.
  if (!voiceEnabled) return;
  if (!res || !res.audio || !res.audio.length) return;
  const els = res.audio.map((bytes) => {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const blob = new Blob([u8], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    return { url, audio: new Audio(url) };
  });
  const play = { els, idx: 0, alive: true };
  _fillerPlayback = play;
  const playNext = () => {
    if (!play.alive) return;
    if (play.idx >= play.els.length) { _fillerPlayback = null; return; }
    const { url, audio } = play.els[play.idx++];
    const afterChunk = () => {
      try { URL.revokeObjectURL(url); } catch {}
      if (play.alive) playNext();
    };
    audio.onended = afterChunk;
    audio.onerror = afterChunk;
    audio.play().catch(afterChunk);
  };
  playNext();
}

function stopFiller() {
  if (!_fillerPlayback) return;
  const play = _fillerPlayback;
  _fillerPlayback = null;
  play.alive = false;
  for (const { url, audio } of play.els) {
    try { audio.pause(); } catch {}
    try { audio.src = ''; } catch {}
    try { URL.revokeObjectURL(url); } catch {}
  }
}

function rampDownAndStopSpeaking() {
  if (!currentAudio) { stopSpeaking(); return; }
  const target = currentAudio;
  const startVol = typeof target.volume === 'number' ? target.volume : 1;
  const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  const now = () => (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  const step = () => {
    if (currentAudio !== target) return;   // superseded — another caller already stopped
    const dt = now() - t0;
    if (dt >= BARGE_RAMP_MS) {
      try { target.volume = 0; } catch (_) {}
      stopSpeaking();
      return;
    }
    const k = 1 - (dt / BARGE_RAMP_MS);
    try { target.volume = Math.max(0, startVol * k); } catch (_) {}
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(step);
    else setTimeout(step, 16);
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(step);
  else setTimeout(step, 16);
}

function stopSpeaking() {
  // Kill any filler first — a lingering "thinking" clip after stop would be
  // bizarre. Cheap and idempotent.
  stopFiller();
  // Tear down any live streaming-speak session first. It owns a playback
  // session whose listener must unsubscribe synchronously — otherwise stray
  // chunks arriving after the abort leak blob URLs for the window's life.
  if (_streamSpeakState) {
    const state = _streamSpeakState;
    _streamSpeakState = null;
    try { state.session.abort(null); } catch {}
  }
  if (currentAudio) {
    try { currentAudio.pause(); } catch {}
    try {
      if (currentAudio.src && currentAudio.src.startsWith('blob:')) {
        URL.revokeObjectURL(currentAudio.src);
      }
    } catch {}
    currentAudio = null;
  }
  // Invalidate any in-flight streaming request — stray chunks that arrive
  // after this point will be rejected by the onVoiceOutputChunk guard.
  _activeSpeakReqId = null;
  if (currentSpeakingBubble) {
    clearSpeakingIndicator(currentSpeakingBubble);
    currentSpeakingBubble = null;
  }
  try { merlin.stopSpeaking && merlin.stopSpeaking(); } catch {}
}

// Convert a raw TTS error into something a non-technical user can act on.
// Voice-specific branches take priority; everything else falls through to
// the generic friendlyError. Hoisted out of the per-session closure so
// one-shot + streaming paths share one definition.
function _voiceFriendlyError(raw) {
  const s = String(raw || '').toLowerCase();
  if (s.includes('voice worker exited') || s.includes('uncaught')) {
    return 'Voice engine crashed. Restart Merlin and try again.';
  }
  if (s.includes('init timeout') || s.includes('ensuretts')) {
    return 'Voice model is still loading (first run downloads ~92 MB).\nTry again in a moment — or check your internet connection.';
  }
  if (s.includes('text too long')) {
    return 'That message is too long to read aloud (5000-char cap).';
  }
  return friendlyError(raw, 'voice');
}

// Creates a playback session bound to a fresh reqId. Subscribes to the
// voice-output-chunk IPC, filters for this session's reqId, decodes WAV
// blobs into <audio> elements, plays them in FIFO order, and cleans up
// blob URLs the moment each chunk finishes (or is abandoned).
//
// Returns:
//   reqId     — stamp this onto every IPC that feeds the session
//   bubbleEl  — the bubble the session is speaking for (identity key)
//   abort(e)  — synchronous teardown; drains queued blobs + surfaces error
//
// Invariants:
//   1. Exactly one session "owns" playback at a time. Ownership is held via
//      `_activeSpeakReqId`. Any other session's chunks are dropped (for
//      non-final) or used to unsubscribe + drain (for final).
//   2. Every Object URL created in the queue is revoked on one of: played
//      to completion, drainQueue() on abort/error, or finishIfDrained at
//      end-of-stream. No path leaks.
function _createSpeakPlayback(bubbleEl) {
  const reqId = ++_speakReqSeq;
  _activeSpeakReqId = reqId;
  currentSpeakingBubble = bubbleEl;
  if (bubbleEl) {
    bubbleEl.classList.add('speaking');
    const replayBtn = bubbleEl.querySelector('.replay-btn');
    if (replayBtn) replayBtn.classList.add('speaking');
  }

  const queue = [];          // FIFO of {url, audio} ready to play
  let playing = false;
  let streamDone = false;
  let unsubscribed = false;

  const drainQueue = () => {
    while (queue.length) {
      const { url } = queue.shift();
      try { URL.revokeObjectURL(url); } catch {}
    }
  };

  const releaseOwnership = () => {
    if (_activeSpeakReqId === reqId) _activeSpeakReqId = null;
    if (currentSpeakingBubble === bubbleEl) {
      clearSpeakingIndicator(bubbleEl);
      currentSpeakingBubble = null;
    }
  };

  const finishIfDrained = () => {
    if (!streamDone || playing || queue.length > 0) return;
    releaseOwnership();
  };

  const surfaceError = (raw) => {
    if (!raw) return;
    const msg = _voiceFriendlyError(raw);
    const [title, detail] = msg.split('\n', 2);
    showSpellToast(title || 'Voice output failed', detail || '', 'error');
  };

  const playNext = () => {
    if (playing) return;
    if (_activeSpeakReqId !== reqId) return;   // superseded
    if (queue.length === 0) { finishIfDrained(); return; }
    // Real speech is starting — kill any TTFB-masking filler so the user
    // doesn't hear the tail of "one sec." overlapping the actual reply.
    stopFiller();
    playing = true;
    const { url, audio } = queue.shift();
    currentAudio = audio;
    const afterChunk = () => {
      try { URL.revokeObjectURL(url); } catch {}
      if (currentAudio === audio) currentAudio = null;
      playing = false;
      playNext();
    };
    audio.onended = afterChunk;
    audio.onerror = afterChunk;
    audio.play().catch((err) => {
      console.warn('audio.play failed:', err);
      afterChunk();
    });
  };

  const rawUnsubscribe = merlin.onVoiceOutputChunk((payload) => {
    if (!payload) return;
    if (payload.requestId !== reqId) return;
    if (_activeSpeakReqId !== reqId) {
      // Session was superseded. Unsubscribe on final + drain queued blobs so
      // we don't hold Object URLs for audio the user will never hear.
      if (payload.final) { doUnsubscribe(); drainQueue(); }
      return;
    }
    if (payload.final) {
      streamDone = true;
      doUnsubscribe();
      if (payload.error) {
        surfaceError(payload.error);
        drainQueue();
      }
      playNext();
      return;
    }
    if (!payload.audio) return;
    const bytes = payload.audio instanceof Uint8Array
      ? payload.audio
      : new Uint8Array(payload.audio);
    const blob = new Blob([bytes], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    queue.push({ url, audio: new Audio(url) });
    playNext();
  });

  const doUnsubscribe = () => {
    if (unsubscribed) return;
    unsubscribed = true;
    try { rawUnsubscribe(); } catch {}
  };

  return {
    reqId,
    bubbleEl,
    surfaceError,
    // Synchronous teardown. Idempotent. Drops the subscription, drains
    // queued blob URLs, and releases ownership so a subsequent session can
    // take over without waiting for the worker's final+aborted round-trip.
    abort(error) {
      doUnsubscribe();
      streamDone = true;
      drainQueue();
      if (error) surfaceError(error);
      if (!playing) releaseOwnership();
    },
  };
}

// speakMessage: one-shot synthesis of `text`. Used by the replay button and
// as a fallback when a streaming-speak session never started (speak=false,
// or the response was too short to produce a sentence boundary).
async function speakMessage(text, bubbleEl) {
  if (!text || !text.trim()) return;
  if (!merlin.speakText) return;
  // Strip markdown/emoji/URLs so Kokoro speaks the words, not the syntax.
  // `cleaned` stays the visible text; `spoken` is what goes to the model.
  const spoken = window.MerlinSpeechCleanup
    ? window.MerlinSpeechCleanup.cleanTextForSpeech(text)
    : text;
  if (!spoken || !spoken.trim()) return;
  stopSpeaking();  // last-writer-wins
  const session = _createSpeakPlayback(bubbleEl);

  let result;
  try {
    result = await merlin.speakText(spoken, undefined, session.reqId);
  } catch (err) {
    session.abort(err && err.message ? err.message : err);
    return;
  }
  // If main refused the request, fail fast without waiting for a final that
  // will never come. `aborted` isn't an error — it means a newer session
  // already superseded us, and that session's final will clean up playback.
  if (!result || !result.success) {
    if (result && result.error && !result.aborted) session.abort(result.error);
    else session.abort(null);
  }
}

// ── Streaming-speak session ─────────────────────────────────────
// Fed sentence-by-sentence from `appendText` as Claude's stream arrives.
// The first complete sentence kicks off synthesis while Claude is still
// generating — closing the gap between end-of-response and start-of-audio
// from ~2-3 s (old one-shot flow) to ~400-700 ms (first sentence + one
// Kokoro pass on a warm model).
//
// State shape:
//   session:      _createSpeakPlayback handle (reqId + abort + bubbleEl)
//   consumed:     char index into the bubble's `cleaned` text already sent
//   started:      true once speak-text-stream-start has been dispatched
//                 (lazy — we only open the worker session when the first
//                 real sentence is ready to send)
//   finalized:    true once we've sent the worker stream-end; guards
//                 against double-finalize and late appends after close

function _ensureStreamingSpeak(bubbleEl) {
  if (_streamSpeakState && _streamSpeakState.session.bubbleEl === bubbleEl) {
    return _streamSpeakState;
  }
  // Different bubble (or stale state) — tear down and start fresh.
  stopSpeaking();
  const session = _createSpeakPlayback(bubbleEl);
  // `hasFlushedOnce` arms the first-flush TTFB path below: until we've
  // shipped our first sentence to Kokoro we use a 30-char soft-boundary
  // threshold so the opening clause ("Okay, pulling your dashboard,…")
  // starts audio ~half a sentence sooner. After the first flush we revert
  // to the 80-char default so the rest of the response doesn't fragment
  // into choppy per-clause synth calls.
  _streamSpeakState = { session, consumed: 0, started: false, finalized: false, hasFlushedOnce: false };
  return _streamSpeakState;
}

async function _startStreamingSpeakWorker(state) {
  if (state.started || state.finalized) return;
  state.started = true;
  let res;
  try {
    res = await merlin.speakTextStreamStart(state.session.reqId);
  } catch (err) {
    state.session.abort(err && err.message ? err.message : err);
    if (_streamSpeakState === state) _streamSpeakState = null;
    return;
  }
  if (!res || res.error) {
    state.session.abort(res && res.error);
    if (_streamSpeakState === state) _streamSpeakState = null;
  }
}

// Called from appendText on every delta. Extracts any newly-complete
// sentences from `cleaned` and ships them to the worker. No-op if the
// streaming session has been torn down (e.g. user pressed Escape).
function _flushStreamingSpeakSentences(bubbleEl, cleaned) {
  const splitter = window.MerlinSentenceSplitter;
  if (!splitter) return;
  const state = _ensureStreamingSpeak(bubbleEl);
  if (!state || state.finalized) return;
  // Jarvis-tier first-flush: the opening clause ships at a 30-char
  // soft boundary for minimum TTFB, then we revert to the default
  // 80-char threshold for the rest of the response so the body
  // doesn't fragment into choppy per-clause synth calls.
  const minClauseChars = state.hasFlushedOnce
    ? splitter.MIN_CLAUSE_CHARS
    : splitter.FIRST_FLUSH_CLAUSE_CHARS;
  const { sentences, nextIdx } = splitter.extractCompleteSentences(
    cleaned,
    state.consumed,
    { minClauseChars },
  );
  if (sentences.length === 0) return;
  state.consumed = nextIdx;
  state.hasFlushedOnce = true;
  // Lazily open the worker session on the first complete sentence. Avoids
  // reserving Kokoro for a speak=true response that turns out to be empty
  // or shorter than MIN_SENTENCE_CHARS.
  if (!state.started) _startStreamingSpeakWorker(state);
  const cleaner = window.MerlinSpeechCleanup && window.MerlinSpeechCleanup.cleanTextForSpeech;
  for (const sentence of sentences) {
    // Strip markdown/emoji/URLs per-sentence before handing to Kokoro.
    // An all-markdown sentence (`---`, a code-fence line) cleans to empty
    // — skip it rather than send a blank append.
    const spoken = cleaner ? cleaner(sentence) : sentence;
    if (!spoken || !spoken.trim()) continue;
    // Fire-and-forget. A failed append just drops that sentence — earlier
    // sentences still play, and the worker's final will clean up regardless.
    try { merlin.speakTextStreamAppend(state.session.reqId, spoken).catch(() => {}); } catch {}
  }
}

// Called from finalizeBubble. If a streaming session is active for this
// bubble, flush any trailing partial sentence and close. Returns true if
// the streaming path handled this bubble (caller must NOT also fire the
// one-shot fallback — that would re-speak everything).
function _finishStreamingSpeak(bubbleEl, cleaned) {
  const state = _streamSpeakState;
  if (!state || state.session.bubbleEl !== bubbleEl) return false;
  _streamSpeakState = null;
  if (!state.started) {
    // No sentence ever completed — nothing was sent to the worker and no
    // playback session should be held open. Tear down and let the caller
    // fall back to one-shot speakMessage for the full text.
    state.session.abort(null);
    return false;
  }
  state.finalized = true;
  const splitter = window.MerlinSentenceSplitter;
  const tail = splitter ? splitter.drainRemaining(cleaned, state.consumed) : '';
  if (tail) {
    const cleaner = window.MerlinSpeechCleanup && window.MerlinSpeechCleanup.cleanTextForSpeech;
    const spokenTail = cleaner ? cleaner(tail) : tail;
    if (spokenTail && spokenTail.trim()) {
      try { merlin.speakTextStreamAppend(state.session.reqId, spokenTail).catch(() => {}); } catch {}
    }
  }
  try { merlin.speakTextStreamEnd(state.session.reqId).catch(() => {}); } catch {}
  return true;
}

function addReplayButton(bubbleEl, text) {
  if (!bubbleEl || bubbleEl.querySelector('.replay-btn')) return;
  const btn = document.createElement('button');
  btn.className = 'replay-btn';
  btn.type = 'button';
  btn.title = 'Play this message aloud';
  btn.setAttribute('aria-label', 'Play this message aloud');
  btn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (currentSpeakingBubble === bubbleEl) {
      stopSpeaking();
      return;
    }
    const stored = bubbleEl.dataset.speakText || text;
    speakMessage(stored, bubbleEl);
  });
  bubbleEl.appendChild(btn);
}

if (merlin.onVoiceOutputProgress) {
  merlin.onVoiceOutputProgress((payload) => {
    if (!payload) return;
    const status = String(payload.status || '');
    const file = String(payload.file || '');
    const pct = typeof payload.progress === 'number' ? Math.round(payload.progress) : null;
    console.log('[kokoro]', status, file, pct !== null ? pct + '%' : '');
  });
}

// Escape stops speaking when nothing more urgent is in flight.
// Recording Escape and stream-stop Escape handlers run first and match
// their own conditions, so this only fires during standalone playback.
// Uses the same gain ramp as barge-in so Escape-to-silence feels smooth
// instead of clicking off mid-word.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && currentAudio && !isRecording && !isStreaming && !sessionActive) {
    rampDownAndStopSpeaking();
  }
});

// Auto-resize textarea.
//
// REGRESSION GUARD (2026-04-15, input-scrollbar incident):
// overflow-y stays `hidden` by default (see matching comment in
// style.css) and we flip it to `auto` only when the text is longer than
// the 120px cap. Chromium otherwise reserves a scrollbar track for
// single-line content, which paying users reported as a visible gray
// bar on the right edge of the input.
function autoResize() {
  input.style.height = 'auto';
  const MAX_INPUT_HEIGHT = 120;
  const contentHeight = input.scrollHeight;
  if (contentHeight > MAX_INPUT_HEIGHT) {
    input.style.height = MAX_INPUT_HEIGHT + 'px';
    input.style.overflowY = 'auto';
  } else {
    input.style.height = contentHeight + 'px';
    input.style.overflowY = 'hidden';
  }
}
// PERF: one listener per event — two listeners both read input.scrollHeight
// on every keystroke, triggering two synchronous layout passes per character.
// The voice-interim cleanup fits inline; autoResize still runs exactly once.
input.addEventListener('input', () => {
  if (input.classList.contains('voice-interim')) input.classList.remove('voice-interim');
  autoResize();
});

// ── Image/Video Paste + Drag-Drop (RETIRED v1.19.2) ──────────
// The old input-scoped paste handler + chat-element drag-drop fire-and-forget
// flow ("I just pasted a video — saved at <path>. Take a look.") was retired
// in v1.19.2. Paste/drop is now window-level and lands in the chat composer
// as attachment chips so the LLM sees the file alongside whatever context the
// user types. See the "Window-level paste / drag-drop → chat-input attachment
// chips" section earlier in this file. The `save-pasted-media` IPC + the
// pasted-media.js validator stay shipped — they're still wired in main.js
// for any future caller, and removing them mid-release would break the
// regression-guard test surface (REGRESSION GUARD 2026-04-23 in
// pasted-media.js maps 1:1 to the codex audit on save-pasted-media).

// ── Help Nudge (frustration detection) ──────────────────────
// Cooldown: once dismissed or shown, don't show again for 7 days
const NUDGE_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
let _nudgeShown = false;
let _errorCount = 0;
let _rapidMessageCount = 0;
let _lastMessageTime = 0;

// Check if nudge is in cooldown from a previous session
(function initNudgeCooldown() {
  try {
    const lastShown = parseInt(localStorage.getItem('merlin-nudge-last') || '0');
    if (Date.now() - lastShown < NUDGE_COOLDOWN_MS) _nudgeShown = true;
  } catch {}
})();

function checkFrustration(text) {
  if (_nudgeShown) return;

  const t = (text || '').toLowerCase();
  const now = Date.now();

  // Detect rapid repeated messages (5+ messages within 20 seconds — genuine frustration, not normal pace)
  if (now - _lastMessageTime < 20000) {
    _rapidMessageCount++;
  } else {
    _rapidMessageCount = 0;
  }
  _lastMessageTime = now;

  // Only trigger on strong frustration signals — not common words like "help" or "error"
  const frustrated =
    _rapidMessageCount >= 5 ||
    _errorCount >= 3 ||
    /\b(broken|not working|doesn'?t work|why won'?t|wtf|this is wrong|nothing happens|keeps failing)\b/i.test(t);

  if (frustrated) showHelpNudge();
}

function showHelpNudge() {
  if (_nudgeShown) return;
  _nudgeShown = true;
  try { localStorage.setItem('merlin-nudge-last', String(Date.now())); } catch {}
  const nudge = document.getElementById('help-nudge');
  nudge.classList.remove('hidden');
  // Auto-hide after 10 seconds
  setTimeout(() => nudge.classList.add('hidden'), 10000);
}

document.getElementById('help-nudge-close').addEventListener('click', () => {
  document.getElementById('help-nudge').classList.add('hidden');
  try { localStorage.setItem('merlin-nudge-last', String(Date.now())); } catch {}
});

// ── Creative Gallery Viewer (shared, chat + archive) ─────────
// One full-screen viewer is the point of contact for every batch creative
// review surface — chat-rendered artifact galleries collapse into a stack
// of 1–4 fanned cards (transformGalleryToStack) and click-to-expand into
// the same viewer used by the Archive tab. See app/gallery-viewer.js for
// the full keyboard / swipe / virtualization story.
//
// REGRESSION GUARD (2026-04-26, batch-cull-at-scale rollout): the legacy
// chat lightbox (single-image zoom, no nav) lives below and remains the
// fallback for inline images that are NOT inside a Merlin gallery (user-
// pasted screenshots, briefing cards, etc.). Gallery images route to the
// viewer instead — `img.closest('.merlin-gallery-stack')` short-circuits
// the lightbox. Do NOT remove that guard, or every gallery item silently
// reverts to a no-nav lightbox.
let __merlinSharedViewer = null;
function __getSharedViewer() {
  if (!__merlinSharedViewer && window.MerlinGalleryViewer) {
    __merlinSharedViewer = window.MerlinGalleryViewer.createGalleryViewer();
  }
  return __merlinSharedViewer;
}

// Translate a gallery item's merlin:// src back to a relative path the
// `delete-file` IPC accepts. Decodes URL-encoded segments because the
// parser encodes paths with spaces / parens — the trash handler validates
// against the on-disk path, not the URL form.
function __merlinSrcToRelPath(src) {
  const raw = String(src || '').replace(/^merlin:\/\//, '');
  try { return decodeURI(raw); } catch { return raw; }
}

async function __viewerTrash(key, item) {
  const rel = __merlinSrcToRelPath(item && item.src ? item.src : key);
  if (!rel) return { success: false };
  const result = await merlin.deleteFile(rel);
  if (result && result.success) {
    showCopyToast(result.partial ? 'Some items could not be moved' : 'Moved to Trash');
  } else {
    showCopyToast('Trash failed');
  }
  return result || { success: false };
}

function __openChatViewer(items, startIndex) {
  if (!items || items.length === 0) return;
  const viewer = __getSharedViewer();
  if (!viewer) return;
  viewer.open({
    items,
    startIndex: Math.max(0, Math.min(startIndex || 0, items.length - 1)),
    mode: 'chat',
    onTrash: __viewerTrash,
  });
}

// Walk a freshly-rendered chat bubble and convert every .merlin-gallery
// (open grid emitted by artifact-parser.js) into a stacked-card preview.
// Called after every renderMarkdown finalization. Idempotent — transform
// guards against double-application via data-merlin-stacked.
function __transformChatGalleries(root) {
  if (!root || !window.MerlinGalleryViewer) return;
  const galleries = root.querySelectorAll && root.querySelectorAll('.merlin-gallery');
  if (!galleries) return;
  for (const g of galleries) {
    try {
      window.MerlinGalleryViewer.transformGalleryToStack(g, __openChatViewer);
    } catch (err) {
      // Never let a malformed gallery crash the bubble render — fall back
      // to the open grid (still functional, just not stacked).
      try { console.warn('[gallery] transform failed', err); } catch {}
    }
  }
  // REGRESSION GUARD (2026-05-03, chat-gallery-partial-render v2):
  // wire load + error listeners on every IMG in the freshly-rendered
  // gallery so CSS can flip from the shimmer ::before pseudo to the
  // fully-loaded image only AFTER the bitmap is in the browser.
  // Pre-fix the IMG element painted received scanlines as bytes
  // arrived, leaving a sharp black band stuck on screen on slow
  // CDN responses. The data-loaded gate + opacity-fade in
  // .merlin-artifact img CSS guarantees the user sees either the
  // shimmer or the fully-loaded image — never a half-decoded frame.
  try {
    const imgs = root.querySelectorAll('.merlin-artifact img:not([data-loaded])');
    if (imgs && imgs.length) {
      for (const img of imgs) {
        if (img.complete && img.naturalWidth > 0) {
          // Already loaded by the time the hook fires (cache hit) —
          // flip immediately so the shimmer doesn't blink.
          img.dataset.loaded = 'true';
          continue;
        }
        const onDone = () => { img.dataset.loaded = 'true'; };
        img.addEventListener('load', onDone, { once: true });
        // On error, also flip data-loaded so the shimmer stops; the
        // alt text + fallback styling carries the broken-image surface.
        img.addEventListener('error', onDone, { once: true });
      }
    }
  } catch {}
}

// ── Image Lightbox (click to zoom, click/Esc to close) ──────
document.addEventListener('click', (e) => {
  const img = e.target.closest('.msg-bubble img');
  if (!img) return;
  // Gallery items have their own viewer (see __openChatViewer). Skip the
  // legacy single-image lightbox so the stack click handler can fire.
  if (img.closest('.merlin-gallery-stack')) return;
  if (img.closest('.gv-viewer')) return;
  const lb = document.createElement('div');
  lb.className = 'lightbox';
  const lbImg = document.createElement('img');
  lbImg.src = img.src;
  lbImg.dataset.file = img.src.replace('merlin://', '');
  lb.appendChild(lbImg);
  document.body.appendChild(lb);
  const escHandler = (ev) => { if (ev.key === 'Escape') { lb.remove(); document.removeEventListener('keydown', escHandler); } };
  lb.addEventListener('click', (ev) => { if (ev.target === lb) { lb.remove(); document.removeEventListener('keydown', escHandler); } });
  document.addEventListener('keydown', escHandler);
});

// ── Copy Toast ──────────────────────────────────────────────
function showCopyToast(text) {
  const toast = document.createElement('div');
  toast.className = 'copy-toast';
  toast.textContent = text;
  document.body.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('show'));
  setTimeout(() => { toast.classList.remove('show'); setTimeout(() => toast.remove(), 300); }, 1500);
}

// ── Media Context Menu (right-click: copy, save, open folder, delete) ──
let _ctxMenu = null;

function closeCtxMenu() {
  if (_ctxMenu) { _ctxMenu.remove(); _ctxMenu = null; }
}

// Single persistent listeners — no accumulation
document.addEventListener('click', (e) => {
  if (_ctxMenu && !_ctxMenu.contains(e.target)) closeCtxMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && _ctxMenu) closeCtxMenu();
});

document.addEventListener('contextmenu', (e) => {
  // Skip if this is a Live tab ad card (has its own context menu)
  if (e.target.closest('.archive-card') && document.querySelector('.archive-filter[data-filter="live"].active')) {
    return; // Let the Live tab's own contextmenu handler handle it
  }

  const media = e.target.closest('.video-wrap')
    || e.target.closest('img[src^="merlin://"]')
    || e.target.closest('video[src^="merlin://"]')
    || e.target.closest('.archive-preview img, .archive-preview video')
    || e.target.closest('.lightbox img')
    || e.target.closest('.archive-card');
  if (!media) { closeCtxMenu(); return; }
  e.preventDefault();
  closeCtxMenu();

  const mediaEl = media.matches('img, video') ? media
    : media.querySelector('img[src^="merlin://"], video[src^="merlin://"]');
  const archiveCard = media.closest('.archive-card');
  // Prefer data-file attributes (stored raw). Fall back to the element's src,
  // which IS URL-encoded (merlinUrl applies encodeURIComponent per segment for
  // XSS safety). Decode the src back to a raw filesystem path so IPC handlers
  // (copyImage, deleteFile, openFolder) receive a path that actually exists
  // on disk. `decodeURI` preserves the '/' separator.
  let filePath = '';
  if (media.dataset?.file) {
    filePath = media.dataset.file;
  } else if (mediaEl?.dataset?.file) {
    filePath = mediaEl.dataset.file;
  } else if (mediaEl?.src) {
    const raw = mediaEl.src.replace(/^merlin:\/\//, '');
    try { filePath = decodeURI(raw); } catch { filePath = raw; }
  }
  const folderPath = filePath ? filePath.split('/').slice(0, -1).join('/') : (archiveCard?.dataset?.folder || '');
  const isVideo = mediaEl?.tagName === 'VIDEO'
    || media.closest('.video-wrap')
    || archiveCard?.dataset?.type === 'video'
    || archiveCard?.querySelector('.badge-video');

  // Pick the correct delete targets based on the item's source.
  //
  // REGRESSION GUARD (2026-04-16, loose-delete data-loss incident): this
  // used to always pass `folderPath` (the parent directory) to delete-file.
  // For run items (`ad_YYYYMMDD_HHMMSS/`) that's the run folder itself and
  // deleting it is correct. For LOOSE files (seedance_*.mp4 dropped into a
  // brand folder shared with other clips), `folderPath` was the brand folder
  // — deleting it wiped every sibling clip the user never asked to remove.
  // Loose items now carry an explicit `data-files` JSON array of their own
  // file(s) so we delete exactly what was shown on the card.
  const cardSource = archiveCard?.dataset?.source || '';
  let deleteTargets = [];
  if (cardSource === 'loose' && archiveCard?.dataset?.files) {
    try {
      const parsed = JSON.parse(archiveCard.dataset.files);
      if (Array.isArray(parsed)) deleteTargets = parsed.filter(p => typeof p === 'string' && p);
    } catch {}
    if (deleteTargets.length === 0 && filePath) deleteTargets = [filePath];
  } else if (cardSource === 'run' && archiveCard?.dataset?.folder) {
    deleteTargets = [archiveCard.dataset.folder];
  } else if (folderPath) {
    // Fallback for non-card contexts (chat message images, preview overlay
    // before source is set): legacy behaviour — delete the folder.
    deleteTargets = [folderPath];
  }

  let menuItems = '';
  if (!isVideo && filePath) menuItems += '<button data-action="copy">Copy Image</button>';
  if (filePath) menuItems += '<button data-action="save">Save as…</button>';
  if (folderPath) menuItems += '<button data-action="folder">Open Folder</button>';
  if (deleteTargets.length > 0) menuItems += '<div class="img-context-divider"></div><button data-action="delete" class="img-context-danger">Delete</button>';
  if (!menuItems) return;

  _ctxMenu = document.createElement('div');
  _ctxMenu.className = 'img-context-menu';
  _ctxMenu.innerHTML = menuItems;
  _ctxMenu.style.left = e.clientX + 'px';
  _ctxMenu.style.top = e.clientY + 'px';
  document.body.appendChild(_ctxMenu);

  const rect = _ctxMenu.getBoundingClientRect();
  if (rect.right > window.innerWidth) _ctxMenu.style.left = (window.innerWidth - rect.width - 8) + 'px';
  if (rect.bottom > window.innerHeight) _ctxMenu.style.top = (window.innerHeight - rect.height - 8) + 'px';

  _ctxMenu.addEventListener('click', async (ev) => {
    const action = ev.target.dataset.action;
    if (!action) return;
    if (action === 'copy') {
      const result = await merlin.copyImage(filePath);
      closeCtxMenu();
      showCopyToast(result?.success ? 'Copied!' : 'Copy failed');
    } else if (action === 'save') {
      const a = document.createElement('a');
      // Prefer the element's already-encoded src; fall back to encoding filePath
      a.href = mediaEl?.src || merlinUrl(filePath);
      a.download = filePath.split('/').pop();
      a.click();
      closeCtxMenu();
    } else if (action === 'folder') {
      merlin.openFolder(folderPath);
      closeCtxMenu();
    } else if (action === 'delete') {
      // Pass the array form when we have multiple targets (loose items: the
      // clip + its paired thumbnail). Single-path call sites (chat message
      // images, legacy folder delete) still pass a string for backwards
      // compatibility with the main-process handler.
      const target = deleteTargets.length > 1 ? deleteTargets : (deleteTargets[0] || folderPath);
      // REGRESSION GUARD (2026-05-04, archive-grid-flicker-on-delete
      // adversarial-audit followup): the right-click context-menu Delete
      // path was missed by the initial flicker fix. It operates on
      // archive cards (it reads archiveCard.dataset.source/folder/files
      // — pure archive code path) so it MUST route through the
      // archiveDeleteFile wrapper to suppress the file-watcher's reload
      // race. Without this, right-click → Delete reproduces the
      // original flicker on every archive card. The preview-mode
      // sub-branch still calls loadArchive() explicitly because it
      // needs to refresh the panel after closing the preview overlay
      // (different lifecycle); that loadArchive happens AFTER the
      // grace window so it converges normally.
      const result = await archiveDeleteFile(target);
      closeCtxMenu();
      if (result?.success) {
        showCopyToast('Deleted');
        const card = media.closest('.archive-card');
        if (card) { card.style.opacity = '0'; setTimeout(() => card.remove(), 300); }
        const preview = media.closest('.archive-preview');
        if (preview) { preview.remove(); openTakeover(document.getElementById('archive-panel')); loadArchive(); }
      } else {
        showCopyToast('Delete failed');
      }
    }
  });
});

// ── Tooltips (fixed position, never clipped by overflow) ────
// REGRESSION GUARD (2026-04-18, tooltip-flicker incident): mouseover/mouseout
// fire for EVERY descendant transition (e.g. moving the cursor a pixel within
// an icon button walks between <svg>/<path> children). The previous impl
// remove()+createElement()'d the tooltip on each of those events, which showed
// up visually as rapid flicker whenever the mouse crossed child boundaries —
// notably when sliding from the mic button onto the spawned speaker button.
// Fix: track the owning [data-tip] element and (a) no-op mouseover when the
// same element is still active, (b) reuse the tooltip DOM node across element
// swaps (rewrite innerHTML + reposition, no remove/create), (c) use relatedTarget
// on mouseout to distinguish "leaving to a child" from "leaving the element".
(function() {
  let tip = null;
  let tipEl = null;

  function positionTip(el) {
    const rect = el.getBoundingClientRect();
    const pos = el.getAttribute('data-tip-pos');
    const tipW = tip.offsetWidth;
    let left = rect.left + rect.width / 2 - tipW / 2;
    if (left < 4) left = 4;
    if (left + tipW > window.innerWidth - 4) left = window.innerWidth - tipW - 4;

    const tipH = tip.offsetHeight;
    const spaceAbove = rect.top;
    const spaceBelow = window.innerHeight - rect.bottom;
    const showBelow = pos === 'bottom' || (spaceAbove < tipH + 10 && spaceBelow > tipH + 10);
    tip.style.top = (showBelow ? rect.bottom + 6 : rect.top - tipH - 6) + 'px';
    tip.style.left = left + 'px';
  }

  function showTip(el) {
    if (tipEl === el) return;
    const tipText = el.getAttribute('data-tip');
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'merlin-tooltip';
      document.body.appendChild(tip);
    }
    tip.innerHTML = escapeHtml(tipText).replace(/\n/g, '<br>');
    tipEl = el;
    positionTip(el);
  }

  function hideTip() {
    if (tip) { tip.remove(); tip = null; }
    tipEl = null;
  }

  document.addEventListener('mouseover', (e) => {
    const el = e.target.closest('[data-tip]');
    if (!el) return;
    showTip(el);
  });
  document.addEventListener('mouseout', (e) => {
    if (!tipEl) return;
    const rel = e.relatedTarget;
    const relTipEl = rel && rel.nodeType === 1 ? rel.closest('[data-tip]') : null;
    if (relTipEl === tipEl) return; // moved to a child of the same tip owner
    if (!relTipEl) hideTip();
    // If moving to a different [data-tip], mouseover will swap content in place.
  });
})();

// ── Performance Status Bar (always visible) ─────────────────
// ── Perf bar state machine ─────────────────────────────────
const perfState = {
  currentBrand: '',
  currentPeriod: 7,
  cache: {},    // { [brand]: { [days]: summaryData } }
};

// Brand-scoped perf check is running right now — button debounce.
const perfRunInFlight = new Set();

function renderPerfBar(perf) {
  const text = document.getElementById('perf-text');
  if (!perf || !perf.generatedAt) {
    renderPerfBarEmpty(text);
    return;
  }
  // REGRESSION GUARD (2026-05-10, BUG-F006): a perf payload with a
  // generatedAt timestamp but an empty `metrics` map is structurally
  // valid (the dashboard ran, returned no data points) but the parts
  // join below would render "·" or an empty string and freeze the
  // perf bar in a confusing state. Treat empty metrics as the no-data
  // empty state.
  if (perf.metrics && typeof perf.metrics === 'object' && Object.keys(perf.metrics).length === 0
      && !(perf.revenue > 0) && !(perf.spend > 0)) {
    renderPerfBarEmpty(text);
    return;
  }
  const rev = perf.revenue > 0 ? `<strong>${fmtMoney(perf.revenue)}</strong> revenue` : '';
  const spend = perf.spend > 0 ? `${fmtMoney(perf.spend)} spent` : '';
  const mer = perf.mer > 0 ? `<strong>${perf.mer.toFixed(1)}x</strong> MER` : '';
  const parts = [rev, spend, mer].filter(Boolean).join(' · ');

  let trendHtml = '';
  if (perf.trend !== null && perf.trend !== undefined) {
    const cls = perf.trend >= 0 ? 'perf-trend-up' : 'perf-trend-down';
    const arrow = perf.trend >= 0 ? '▲' : '▼';
    trendHtml = ` · <span class="${cls}">${arrow} ${Math.abs(perf.trend)}%</span>`;
  }

  let budgetHtml = '';
  if (perf.dailyBudget > 0) {
    budgetHtml = ` · <span id="budget-indicator" class="budget-indicator">Daily Budget: ${formatMoney(perf.dailyBudget)}/day</span>`;
  }

  let updatedHtml = '';
  if (perf.generatedAt) {
    const agoStr = timeAgo(new Date(perf.generatedAt).getTime());
    updatedHtml = ` · <span class="perf-updated">Updated ${agoStr}</span>`;
  }

  text.innerHTML = parts + trendHtml + budgetHtml + updatedHtml;

  // Platform spend breakdown dropdown. House rule (see the wisdom-info-btn
  // comment): hover-only affordances are unreachable for touch and keyboard
  // users, so the breakdown opens on hover, click, OR focus.
  if (perf.platformBreakdown && perf.platformBreakdown.length > 0) {
    setTimeout(() => {
      const indicator = document.getElementById('budget-indicator');
      if (!indicator) return;
      indicator.setAttribute('tabindex', '0');
      indicator.setAttribute('role', 'button');
      indicator.setAttribute('aria-label', 'Show spend by platform');
      const closeDropdown = () => {
        const el = document.getElementById('platform-dropdown');
        if (el) el.remove();
      };
      const openDropdown = () => {
        closeDropdown();
        const dd = document.createElement('div');
        dd.id = 'platform-dropdown';
        dd.className = 'platform-dropdown';
        dd.innerHTML = `<div class="platform-dd-header">Spend by Platform</div>${perf.platformBreakdown.map(p =>
          `<div class="platform-dd-row"><span class="platform-badge platform-${String(p.name || '').split(' ')[0].toLowerCase().replace(/[^a-z0-9]/g, '')}">${escapeHtml(p.name)}</span><span>${formatMoney(p.spend)}</span><span>${p.roas > 0 ? p.roas.toFixed(1) + 'x' : '—'}</span></div>`
        ).join('')}`;
        const rect = indicator.getBoundingClientRect();
        dd.style.top = (rect.bottom + 4) + 'px';
        dd.style.left = Math.max(4, rect.left - 40) + 'px';
        document.body.appendChild(dd);
        dd.addEventListener('mouseleave', () => dd.remove());
      };
      indicator.addEventListener('mouseenter', () => {
        openDropdown();
        indicator.addEventListener('mouseleave', () => {
          setTimeout(() => { const el = document.getElementById('platform-dropdown'); if (el && !el.matches(':hover')) el.remove(); }, 200);
        }, { once: true });
      });
      // Focus opens the dropdown; a click that arrives right after that
      // focus (same tap or same mouse press) must NOT instantly toggle it
      // closed, or the first touch-tap would open-and-close in one gesture.
      let focusOpenedAt = 0;
      indicator.addEventListener('click', (e) => {
        // Don't bubble to the perf-bar click handler (it opens the Revenue
        // overlay); a click on the indicator toggles the breakdown instead.
        e.stopPropagation();
        const open = document.getElementById('platform-dropdown');
        if (open && Date.now() - focusOpenedAt < 400) return;
        if (open) closeDropdown();
        else openDropdown();
      });
      indicator.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); indicator.click(); }
      });
      indicator.addEventListener('focus', () => { focusOpenedAt = Date.now(); openDropdown(); });
      indicator.addEventListener('blur', closeDropdown);
    }, 100);
  }
}

function renderPerfBarSkeleton() {
  document.getElementById('perf-text').innerHTML = '<span class="perf-shimmer"></span>';
}

// Render the empty-state message truthfully. The old copy ("connect an ad
// platform to start tracking") was a lie when a platform WAS connected but
// no dashboard had been pulled yet — which is the most common case on first
// launch. We differentiate via getConnectedPlatforms:
//
//   - No ad platforms connected → "Connect an ad platform..." (accurate)
//   - Ad platform connected, no data → "No performance data yet — run a
//     check now" with an inline button that kicks off refreshPerf for the
//     selected brand and period. One click to recovery.
async function renderPerfBarEmpty(text) {
  const brand = perfState.currentBrand;
  let hasAdPlatform = false;
  if (brand) {
    try {
      const conns = await merlin.getConnectedPlatforms(brand);
      hasAdPlatform = (conns || []).some(c => ['meta', 'tiktok', 'google', 'amazon', 'linkedin', 'reddit'].includes(c.platform));
    } catch {}
  }

  // Race guard: if the user switched brands during the getConnectedPlatforms
  // await, abandon this render — a newer call against the new brand will
  // already have taken over the shared perf-text element, and our delayed
  // innerHTML would stomp it with stale data.
  if (perfState.currentBrand !== brand) return;

  if (!hasAdPlatform) {
    text.innerHTML = 'Connect an ad platform to start tracking revenue';
    return;
  }

  // Button id includes brand so double-wiring across brand switches doesn't
  // leak listeners onto the wrong handler. Using inline styles to avoid
  // touching the stylesheet for this small affordance.
  const btnId = `perf-run-now-${brand || 'global'}`;
  text.innerHTML = `No performance data yet — <a href="#" id="${btnId}" style="color:var(--accent);text-decoration:underline;cursor:pointer">run a check now</a>`;

  const btn = document.getElementById(btnId);
  if (!btn) return;
  btn.addEventListener('click', async (e) => {
    e.preventDefault();
    if (perfRunInFlight.has(brand)) return; // debounce double-click
    perfRunInFlight.add(brand);
    btn.textContent = 'running…';
    btn.style.pointerEvents = 'none';

    // Clear the "already refreshed once this session" guard that loadPerfBar
    // uses — without this, a user who landed in the empty state due to a
    // first-launch failure would click the button and the refresh would be
    // skipped. The guard only exists to prevent infinite refresh loops on
    // brands with no connected platforms, which we already verified above.
    perfState._refreshedBrands?.delete(brand);

    try {
      const result = await merlin.refreshPerf(brand, perfState.currentPeriod || 7);

      // Race guard: if the user switched brands during the 30-60s refresh,
      // don't yank the UI back to this (now inactive) brand's data.
      if (perfState.currentBrand !== brand) return;

      // Surface backend errors (e.g. _binaryTooOld gate, binary missing,
      // stale config) so the user isn't left staring at a blank bar with
      // no explanation. The handler returns { error } on refusal.
      // Rule 6: never render the raw backend string — friendlyErrorPlain
      // humanizes known technical patterns (and passes through copy that's
      // already friendly) into a clean one-liner for this compact status bar.
      if (result && result.error) {
        text.innerHTML = escapeHtml(friendlyErrorPlain(result.error));
        return;
      }

      // perf-data-changed event fires on success and reloads the bar
      // automatically. Also trigger loadPerfBar here so the render happens
      // even if the IPC notification was dropped.
      loadPerfBar(perfState.currentPeriod || 7, brand);
    } catch (err) {
      if (perfState.currentBrand !== brand) return;
      text.innerHTML = "Merlin isn't responding. Restart Merlin and try again.";
      console.warn('[perf-bar] refresh failed:', err);
    } finally {
      perfRunInFlight.delete(brand);
    }
  });
}

async function fetchPerfData(days, brand) {
  const perf = await merlin.getPerfSummary(days, brand);
  // Cache if data exists (generatedAt proves a dashboard run happened, even if values are zero)
  if (perf && perf.generatedAt) {
    if (!perfState.cache[brand]) perfState.cache[brand] = {};
    perfState.cache[brand][days] = perf;
  }
  return perf;
}

async function loadPerfBar(days, brandOverride) {
  const brand = brandOverride !== undefined ? brandOverride : (document.getElementById('brand-select')?.value || '');
  perfState.currentPeriod = days;
  perfState.currentBrand = brand;

  // REGRESSION GUARD (2026-05-10, BUG-F006): the perf bar previously
  // sat on the "Loading…" shimmer forever when no brand was selected
  // (first-launch + no brands yet) or when the brand had genuinely
  // empty metrics. Render an actionable empty state immediately so
  // there's never a permanent shimmer, then continue with the normal
  // cache + fetch flow. The empty state is overwritten as soon as
  // real data arrives.
  if (!brand) {
    const text = document.getElementById('perf-text');
    if (text) {
      // Truthful copy: this branch means NO brand is selected at all, so the
      // fix is brand setup, not "run a campaign". Mirrors the brand-switcher
      // label ("Set up a brand") and opens the same surface.
      text.innerHTML = '<a href="#" id="perf-empty-connect" style="color:var(--accent);text-decoration:underline;cursor:pointer">Set up a brand</a> to start tracking performance.';
      const link = document.getElementById('perf-empty-connect');
      if (link) link.addEventListener('click', (e) => {
        e.preventDefault();
        openBrandSwitcher();
      });
    }
    return;
  }

  // Instant render from cache if available
  const cached = perfState.cache[brand]?.[days];
  if (cached) {
    renderPerfBar(cached);
  }

  // Fetch fresh data in background
  try {
    const perf = await fetchPerfData(days, brand);
    // Race guard: only render if still on the same brand+period
    if (perfState.currentBrand !== brand || perfState.currentPeriod !== days) return;
    if (perf && perf.generatedAt) {
      // Data exists (even if revenue/spend are zero — that's a valid state, not "no data")
      renderPerfBar(perf);
    } else if (!cached && brand) {
      // REGRESSION GUARD (2026-04-15, codex per-brand revenue audit — finding #1):
      // The refresh-loop guard is keyed by `${brand}:${days}`, not just
      // `brand`. Previously the key was brand-only, which meant a single
      // 7D refresh on launch "satisfied" the guard forever — so when the
      // user clicked 30D or 90D and the cache miss hit this branch,
      // loadPerfBar skipped the refresh and rendered empty. The UI
      // appeared to quietly lose longer windows. Key the guard by the
      // full (brand, period) pair so each period gets exactly one
      // refresh attempt per session, independently.
      const refreshKey = `${brand}:${days}`;
      if (!perfState._refreshedBrands) perfState._refreshedBrands = new Set();
      if (!perfState._refreshedBrands.has(refreshKey)) {
        perfState._refreshedBrands.add(refreshKey);
        renderPerfBar(null);
        try {
          // Pass `days` through — the binary writes the dashboard file with
          // period_days: <days>, and computePerfSummary will only surface
          // files whose period matches. Omitting this would default to a
          // 1-day refresh that the perf bar then couldn't read back.
          await merlin.refreshPerf(brand, days);
          // Re-check that user hasn't switched brands during the 30-60s refresh
          if (perfState.currentBrand !== brand || perfState.currentPeriod !== days) return;
          const retryPerf = await fetchPerfData(days, brand);
          if (perfState.currentBrand === brand && perfState.currentPeriod === days) {
            renderPerfBar(retryPerf);
          }
        } catch {}
      } else {
        renderPerfBar(null);
      }
    } else if (!cached) {
      renderPerfBar(null);
    }
    // If cached exists but fresh is null, keep showing cached (don't blank)
  } catch {
    if (!cached) renderPerfBar(null);
  }
}

// Listen for push invalidation from main process
if (merlin.onPerfDataChanged) {
  merlin.onPerfDataChanged(({ brand }) => {
    // Invalidate renderer cache for this brand
    delete perfState.cache[brand || ''];
    // Re-fetch if currently viewing this brand
    if (perfState.currentBrand === (brand || '')) {
      loadPerfBar(perfState.currentPeriod, perfState.currentBrand);
    }
  });
}

// Load on startup — wait for brands to load FIRST, then load perf bar with the active brand.
// Previous bug: loadPerfBar(7) ran before brands loaded, so it used empty brand → global data.
// bootSnapshot() shares the getBrands/loadState reads with init() so launch
// issues each IPC exactly once (dedup pass, 2026-07-11).
loadBrands(bootSnapshot()).then(() => {
  loadConnections();
  loadSpells();
  const activeBrand = document.getElementById('brand-select')?.value || '';
  loadPerfBar(7, activeBrand);

  // Background perf refresh — pull fresh data on launch if brand data is stale.
  //
  // REGRESSION GUARD (2026-04-15, codex per-brand revenue audit — finding #1):
  // Pass the active period to refreshPerf. Previously this called
  // refreshPerf(activeBrand) with no days argument, which defaults to 1
  // in the main-process handler. The binary then wrote a 1-day dashboard
  // file, and computePerfSummary — which now filters by period_days —
  // would not surface it for the user's 7D/30D/90D selection. The
  // on-launch refresh must match the UI's active period so the file
  // landing on disk is actually consumable.
  (async function refreshPerfOnLaunch() {
    try {
      const lastUpdate = await merlin.getPerfUpdated(activeBrand);
      const stale = !lastUpdate || (Date.now() - new Date(lastUpdate).getTime() > 4 * 60 * 60 * 1000);
      if (stale) {
        const launchPeriodAttr = document.querySelector('.perf-period-btn.active')?.dataset.days;
        const launchPeriod = Number.isFinite(parseInt(launchPeriodAttr)) ? parseInt(launchPeriodAttr) : 7;
        await merlin.refreshPerf(activeBrand, launchPeriod);
        // Re-read the current brand from DOM — user may have switched during the 30-60s refresh
        const currentBrand = document.getElementById('brand-select')?.value || '';
        if (currentBrand === activeBrand) {
          const activePeriod = document.querySelector('.perf-period-btn.active')?.dataset.days || '7';
          loadPerfBar(parseInt(activePeriod), activeBrand);
        }
        // If user switched brands, don't overwrite their selection
      }
    } catch {}
    // The active window is on screen — now warm everything else in the
    // background so no report surface ever greets the user with
    // "No data yet — run a performance check first".
    warmBrandData(activeBrand);
  })();
});

// ── Background data warmer (2026-07-02, async-data-warm) ─────────────
// Every report window (1D/7D/30D/90D/12M) plus the live-ads snapshot is
// warmed in the background — on launch, on brand switch, and every 4h —
// so data is instantly ready when the user asks for it. The user only
// ever waits on a first-ever populate. Two side effects are the point:
//  - refresh-live-ads runs each platform's insights action, and those
//    contribute anonymized metrics to the Wisdom machine (reportMetrics
//    in the Go binary) — so Wisdom is now fed continuously by live ad
//    data instead of only when the user happens to open the Archive.
//  - every window's dashboard file lands on disk, which is what the
//    Revenue overlay's 90D/12M tabs read.
// Cost control: each step is gated on a 4h staleness check, runs
// serially (main-side refresh-perf queue + one warm cycle at a time),
// aborts when the user switches brands mid-warm, and the Go binary's
// PreflightCheck enforces per-platform rate limits underneath.
const PERF_WARM_WINDOWS = [1, 7, 30, 90, 365];
const WARM_FRESH_MS = 4 * 60 * 60 * 1000;
let _warmCycleRunning = false;
async function warmBrandData(brand) {
  if (_warmCycleRunning) return;
  const target = brand || document.getElementById('brand-select')?.value || '';
  if (!target) return;
  _warmCycleRunning = true;
  try {
    const brandChanged = () => (document.getElementById('brand-select')?.value || '') !== target;

    // 1. Live ads (Archive freshness + continuous Wisdom contribution).
    //    Skip when the newest entry is < 4h old (manual ↻ just ran, or a
    //    prior warm cycle covered it).
    try {
      const ads = await merlin.getLiveAds(target);
      const newest = (Array.isArray(ads) ? ads : []).reduce((m, a) => {
        const t = Date.parse(a && (a.updatedAt || a.publishedAt) || 0) || 0;
        return t > m ? t : m;
      }, 0);
      if (!newest || (Date.now() - newest) > WARM_FRESH_MS) {
        if (!brandChanged()) await merlin.refreshLiveAds(target);
      }
    } catch {}

    // 2. Every perf window, serially, freshest-skipped.
    for (const days of PERF_WARM_WINDOWS) {
      if (brandChanged()) break;
      let existing = null;
      try { existing = await fetchPerfData(days, target); } catch {}
      const freshAt = existing && existing.generatedAt ? new Date(existing.generatedAt).getTime() : 0;
      if (freshAt && (Date.now() - freshAt) < WARM_FRESH_MS) {
        if (!perfState.cache[target]) perfState.cache[target] = {};
        perfState.cache[target][days] = existing;
        continue;
      }
      try { await merlin.refreshPerf(target, days); } catch {}
      try {
        const fresh = await fetchPerfData(days, target);
        if (fresh) {
          if (!perfState.cache[target]) perfState.cache[target] = {};
          perfState.cache[target][days] = fresh;
        }
      } catch {}
    }
  } finally {
    _warmCycleRunning = false;
  }
}

// Periodic refresh — every 4 hours, refresh the active window on-screen
// first (see the REGRESSION GUARD above on refreshPerfOnLaunch for why
// days must flow through), then warm every other window + live ads.
setInterval(async () => {
  try {
    const activeBrand = document.getElementById('brand-select')?.value || '';
    const activePeriod = document.querySelector('.perf-period-btn.active')?.dataset.days || '7';
    const days = parseInt(activePeriod) || 7;
    await merlin.refreshPerf(activeBrand, days);
    loadPerfBar(days, activeBrand);
    warmBrandData(activeBrand);
  } catch {}
}, 4 * 60 * 60 * 1000); // every 4 hours

// ── brand-activated: mid-onboarding atomic switch ────────────────
//
// Fires from the host the moment the merlin-setup skill calls the
// `brand_activate` MCP tool (immediately after writing brand.md). Unlike
// the dropdown-driven switch-brand flow, this does NOT abort the running
// SDK turn (the active turn IS the setup turn — interrupting it would
// orphan the WOW summary + autopilot creation) and does NOT repaint chat
// (the user is watching setup unfold; a chat wipe mid-stream is jarring).
//
// All we need to do: refresh the dropdown to show the new brand, advance
// `lastValue` so a later user-driven switch computes the right `prevBrand`,
// then refetch the peripherals (vertical chip, connections tiles, spells
// list, perf bar) which all read from active-brand state. loadBrands()
// rebuilds the option list (the freshly-scaffolded brand wasn't there at
// startup, so we can't just set `select.value`).
if (merlin && typeof merlin.onBrandActivated === 'function') {
  merlin.onBrandActivated(({ brand }) => {
    if (!brand) return;
    loadBrands().then(() => {
      const select = document.getElementById('brand-select');
      if (select) {
        select.value = brand;
        select.dataset.lastValue = brand;
      }
      updateBrandSwitcherLabel();
      // Vertical chip — read fresh from get-brands so the just-written
      // brand.md vertical lands in the chip without a race against the
      // host's filesystem write.
      merlin.getBrands().then((brands) => {
        const b = brands.find(x => x.name === brand);
        updateVertical(b?.vertical || '');
      }).catch(() => {});
      loadConnections();
      loadSpells();
      const activePeriod = document.querySelector('.perf-period-btn.active')?.dataset.days || '7';
      renderPerfBarSkeleton();
      loadPerfBar(parseInt(activePeriod) || 7, brand);
    }).catch((err) => { console.warn('[brand-activated]', err); });
  });
}

// Period selector buttons
document.querySelectorAll('.perf-period-btn').forEach(btn => {
  btn.addEventListener('click', (e) => {
    e.stopPropagation(); // don't trigger the bar click (revenue overlay)
    document.querySelectorAll('.perf-period-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    loadPerfBar(parseInt(btn.dataset.days));
  });
});

// ── Reports (Agency-wide performance) ───────────────────────
// Aggregates each selected brand's latest dashboard JSON for the chosen
// period and renders a printable report. See main.js:get-agency-report
// REGRESSION GUARD for the per-brand sourcing rules.
const REPORT_PERIODS = [
  { days: 7, label: 'Last 7 Days' },
  { days: 30, label: 'Last 30 Days' },
  { days: 90, label: 'Last 90 Days' },
  { days: 365, label: 'Last 12 Months' },
];

function reportPeriodLabel(days) {
  return REPORT_PERIODS.find(p => p.days === days)?.label || `Last ${days} Days`;
}

document.getElementById('agency-report-btn').addEventListener('click', async (e) => {
  e.stopPropagation();
  // Toggle — if already open, close. closeAgencyOverlay() dispatches the
  // report:cleanup event before removing the element, so the modal's
  // Escape/Tab document listeners are torn down cleanly.
  if (document.getElementById('agency-overlay')) { closeAgencyOverlay(); return; }
  // Close sibling surfaces so they don't render behind the modal.
  closeOtherOverlays('agency-overlay');

  let brands = [];
  try { brands = await merlin.getBrands(); } catch {}

  // Initial period pulls from the perf bar so the report matches what the
  // user was just looking at, but can be changed inside the overlay.
  const initialPeriod = parseInt(document.querySelector('.perf-period-btn.active')?.dataset.days, 10) || 7;
  let currentPeriod = initialPeriod;

  // Safety net — shouldn't stack since we return early above, but guards
  // against a prior overlay lingering from a DOM exception.
  closeAgencyOverlay();

  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.id = 'agency-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-labelledby', 'report-title');

  const periodButtons = REPORT_PERIODS.map(p => `
    <button type="button" class="report-period-btn" data-days="${p.days}"
      style="flex:1;padding:6px 8px;border-radius:6px;border:1px solid var(--border);background:transparent;color:var(--text-dim);font-size:11px;font-weight:600;cursor:pointer;transition:all .15s">${escapeHtml(p.label)}</button>
  `).join('');

  const brandRows = brands.map(b => `
    <label style="display:flex;align-items:center;gap:8px;padding:6px 0;cursor:pointer;font-size:13px;color:var(--text-muted)">
      <input type="checkbox" checked data-brand="${escapeHtml(b.name).replace(/"/g, '&quot;')}" style="accent-color:var(--accent)">
      ${escapeHtml(b.displayName || b.name)}
    </label>
  `).join('');

  overlay.innerHTML = `
    <div class="setup-card" style="max-width:460px;text-align:left">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px">
        <h2 id="report-title" style="font-size:18px;font-weight:700;color:var(--text);margin:0">Reports</h2>
        <button type="button" class="agency-x magic-close" aria-label="Close">&times;</button>
      </div>

      <div style="display:flex;gap:6px;margin-bottom:14px" role="group" aria-label="Report period">
        ${periodButtons}
      </div>

      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
        <p style="font-size:12px;color:var(--text-dim);margin:0">Select brands to include</p>
        ${brands.length > 1 ? `
          <div style="display:flex;gap:8px">
            <button type="button" class="agency-select-all" style="background:none;border:none;color:var(--accent);font-size:11px;font-weight:600;cursor:pointer;padding:2px 4px">All</button>
            <button type="button" class="agency-select-none" style="background:none;border:none;color:var(--text-dim);font-size:11px;font-weight:600;cursor:pointer;padding:2px 4px">None</button>
          </div>
        ` : ''}
      </div>

      <div id="agency-brands" style="margin-bottom:16px;max-height:240px;overflow-y:auto">
        ${brandRows}
        ${brands.length === 0 ? '<p style="color:var(--text-dim);font-size:12px;margin:6px 0">No brands found. Run onboarding to add a brand first.</p>' : ''}
      </div>

      <div class="agency-status" style="font-size:12px;color:var(--text-dim);margin-bottom:12px;min-height:16px" role="status" aria-live="polite"></div>

      <button type="button" class="agency-gen btn-primary" style="width:100%">Generate report</button>
    </div>
  `;

  document.body.appendChild(overlay);

  // ── Close plumbing (single cleanup path, no listener leaks) ──
  const escHandler = (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); cleanup(); } };
  const trapHandler = (ev) => {
    if (ev.key !== 'Tab') return;
    const focusables = overlay.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
    );
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (ev.shiftKey && document.activeElement === first) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && document.activeElement === last) {
      ev.preventDefault();
      first.focus();
    }
  };
  const cleanup = () => {
    document.removeEventListener('keydown', escHandler);
    document.removeEventListener('keydown', trapHandler);
    closeAgencyOverlay();
  };
  // {once:true} — closeAgencyOverlay() re-dispatches report:cleanup from
  // within cleanup() itself, so the listener must auto-remove after first
  // fire to avoid re-entry.
  overlay.addEventListener('report:cleanup', cleanup, { once: true });
  overlay.querySelector('.agency-x').addEventListener('click', cleanup);
  overlay.addEventListener('click', (ev) => { if (ev.target === overlay) cleanup(); });
  document.addEventListener('keydown', escHandler);
  document.addEventListener('keydown', trapHandler);

  // ── State UI ──
  const statusEl = overlay.querySelector('.agency-status');
  const genBtn = overlay.querySelector('.agency-gen');
  const setStatus = (msg, tone) => {
    statusEl.textContent = msg || '';
    statusEl.style.color = tone === 'error' ? 'var(--danger, #ef4444)' : 'var(--text-dim)';
  };
  const updateGenState = () => {
    const hasBrands = brands.length > 0;
    const selectedCount = overlay.querySelectorAll('#agency-brands input:checked').length;
    genBtn.disabled = !hasBrands || selectedCount === 0;
    genBtn.style.opacity = genBtn.disabled ? '0.5' : '1';
    genBtn.style.cursor = genBtn.disabled ? 'not-allowed' : 'pointer';
    if (!hasBrands) {
      genBtn.textContent = 'No brands to report';
    } else if (selectedCount === 0) {
      genBtn.textContent = 'Select at least one brand';
    } else {
      genBtn.textContent = `Generate report (${selectedCount})`;
    }
  };

  const setActivePeriodBtn = () => {
    overlay.querySelectorAll('.report-period-btn').forEach(b => {
      const active = parseInt(b.dataset.days, 10) === currentPeriod;
      b.style.background = active ? 'var(--accent-bg)' : 'transparent';
      b.style.color = active ? 'var(--accent)' : 'var(--text-dim)';
      b.style.borderColor = active ? 'var(--accent-border)' : 'var(--border)';
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  };
  setActivePeriodBtn();

  overlay.querySelectorAll('.report-period-btn').forEach(b => {
    b.addEventListener('click', () => {
      currentPeriod = parseInt(b.dataset.days, 10);
      setActivePeriodBtn();
    });
  });

  overlay.querySelector('.agency-select-all')?.addEventListener('click', () => {
    overlay.querySelectorAll('#agency-brands input[type="checkbox"]').forEach(cb => { cb.checked = true; });
    updateGenState();
  });
  overlay.querySelector('.agency-select-none')?.addEventListener('click', () => {
    overlay.querySelectorAll('#agency-brands input[type="checkbox"]').forEach(cb => { cb.checked = false; });
    updateGenState();
  });
  overlay.querySelectorAll('#agency-brands input[type="checkbox"]').forEach(cb => {
    cb.addEventListener('change', updateGenState);
  });
  updateGenState();

  // Move focus into the modal for keyboard users.
  setTimeout(() => {
    const firstFocusable = overlay.querySelector('.report-period-btn') || genBtn;
    firstFocusable?.focus();
  }, 0);

  // ── Generate ──
  genBtn.addEventListener('click', async () => {
    const selectedBrands = [...overlay.querySelectorAll('#agency-brands input:checked')].map(cb => cb.dataset.brand);
    if (selectedBrands.length === 0) return;

    genBtn.disabled = true;
    genBtn.style.opacity = '0.5';
    genBtn.textContent = 'Generating…';
    setStatus('Aggregating brand dashboards…');

    let report;
    try {
      report = await merlin.getAgencyReport(currentPeriod, selectedBrands);
    } catch (err) {
      console.error('[report]', err);
      // friendlyErrorPlain: this status pill is textContent, [[chip:...]]
      // sentinels from friendlyError would show as literal markup.
      setStatus(friendlyErrorPlain(err?.message || String(err), 'report'), 'error');
      updateGenState();
      return;
    }

    if (!report || report.summary.brandsWithData === 0) {
      setStatus('No dashboard data found for the selected brands and period. Ask Merlin "how are my ads doing" for each brand first.', 'error');
      updateGenState();
      return;
    }

    const reportHtml = buildReportHtml(report, brands);
    // The renderer cannot open a browser window — setWindowOpenHandler denies
    // every renderer-initiated window open by design, so the old popup returned
    // null every time and surfaced a bogus "popup blocker" error. Hand the HTML
    // to main, which writes it to a temp file and opens it in the OS browser
    // (shell.openPath) — nothing a popup blocker can intercept.
    let opened;
    try {
      opened = await merlin.openAgencyReport(reportHtml);
    } catch (err) {
      // Raw err → console for debugging; user gets a friendly, actionable
      // message, never a raw IPC/OS string (RSI 2026-06-26, Rule 6).
      console.error('[report]', err);
      setStatus('Something interrupted opening your report. Please try generating it again.', 'error');
      updateGenState();
      return;
    }
    if (!opened || !opened.ok) {
      // opened.error is a raw shell.openPath / fs string that friendlyError
      // does not humanize — show fixed actionable copy instead of leaking it.
      console.error('[report]', opened && opened.error);
      setStatus('Your report was created, but your computer could not open it automatically. Make sure a default web browser is set, then try generating it again.', 'error');
      updateGenState();
      return;
    }

    cleanup();
  });
});

function buildReportHtml(report, allBrands) {
  const periodLabel = reportPeriodLabel(report.period);
  const s = report.summary;
  const fmtMoney = (n) => formatMoney(n || 0); // shared money dialect
  const fmtMer = (n) => (n > 0 ? n.toFixed(2) + 'x' : '—');
  const fmtRoas = (n) => (n > 0 ? n.toFixed(2) + 'x' : '—');
  const fmtInt = (n) => Math.round(n || 0).toLocaleString();

  // Single consistent timestamp derived from the report's generatedAt.
  // Using one source avoids the "header local / footer UTC" mismatch the
  // prior version could hit near midnight.
  const genDate = report.generatedAt ? new Date(report.generatedAt) : new Date();
  const genLabel = genDate.toLocaleString(undefined, {
    year: 'numeric', month: 'long', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  });

  const brandPages = report.perBrand.map(b => {
    const meta = allBrands.find(a => a.name === b.name);
    const displayName = meta?.displayName || b.name;
    if (!b.hasData || !b.data) {
      return `
        <section class="page-break">
          <h2>${escapeHtml(displayName)}</h2>
          <p class="subtitle">${escapeHtml(periodLabel)}</p>
          <div class="empty">No dashboard data for this period. Ask Merlin "how are my ads doing" for this brand to populate the report.</div>
        </section>
      `;
    }
    const d = b.data;
    const staleBadge = d.stale
      ? `<span class="stale" title="Data older than 48 hours">Stale</span>`
      : '';
    const brandGen = d.generatedAt
      ? new Date(d.generatedAt).toLocaleString(undefined, { year:'numeric', month:'short', day:'numeric', hour:'numeric', minute:'2-digit' })
      : '—';
    return `
      <section class="page-break">
        <h2>${escapeHtml(displayName)} ${staleBadge}</h2>
        <p class="subtitle">${escapeHtml(periodLabel)} · Dashboard refreshed ${escapeHtml(brandGen)}</p>
        <div class="kpi-grid">
          <div class="kpi"><span class="kpi-value">${escapeHtml(fmtMoney(d.revenue))}</span><span class="kpi-label">Revenue</span></div>
          <div class="kpi"><span class="kpi-value">${escapeHtml(fmtMoney(d.spend))}</span><span class="kpi-label">Ad Spend</span></div>
          <div class="kpi"><span class="kpi-value">${escapeHtml(fmtRoas(d.roas))}</span><span class="kpi-label">ROAS</span></div>
          <div class="kpi"><span class="kpi-value">${escapeHtml(fmtInt(d.newCustomers))}</span><span class="kpi-label">New Customers</span></div>
        </div>
      </section>
    `;
  }).join('');

  const missingNote = s.brandsRequested > s.brandsWithData
    ? `<p class="note">${escapeHtml(String(s.brandsRequested - s.brandsWithData))} of ${escapeHtml(String(s.brandsRequested))} selected brands had no dashboard data for this period and appear as empty sections.</p>`
    : '';

  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<title>Merlin Performance Report — ${escapeHtml(periodLabel)}</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1a1a1a; background: #fff; padding: 40px; max-width: 820px; margin: 0 auto; }
  h1 { font-size: 24px; font-weight: 700; margin-bottom: 4px; }
  h2 { font-size: 20px; font-weight: 700; margin-bottom: 4px; border-bottom: 2px solid #e5e5e5; padding-bottom: 8px; display: flex; align-items: center; gap: 10px; }
  .subtitle { font-size: 13px; color: #888; margin-bottom: 20px; }
  .summary { background: #f8f8f8; border-radius: 12px; padding: 24px; margin-bottom: 32px; }
  .kpi-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 16px; margin: 20px 0; }
  .kpi { text-align: center; }
  .kpi-value { display: block; font-size: 22px; font-weight: 700; color: #1a1a1a; }
  .kpi-label { display: block; font-size: 11px; color: #888; text-transform: uppercase; letter-spacing: .05em; margin-top: 4px; }
  .page-break { page-break-before: always; margin-top: 40px; }
  .page-break:first-of-type { page-break-before: auto; }
  .note { font-size: 12px; color: #777; margin-top: 16px; }
  .empty { font-size: 13px; color: #999; padding: 24px; background: #fafafa; border-radius: 8px; text-align: center; }
  .stale { display: inline-block; font-size: 10px; font-weight: 600; background: #fef3c7; color: #92400e; padding: 2px 6px; border-radius: 4px; border: 1px solid #fde68a; }
  .footer { margin-top: 48px; text-align: center; font-size: 11px; color: #aaa; }
  .toolbar { margin-bottom: 20px; text-align: right; }
  #print-btn { padding: 8px 16px; border-radius: 6px; border: 1px solid #ddd; background: #fff; cursor: pointer; font-size: 13px; font-family: inherit; color: #1a1a1a; }
  #print-btn:hover { background: #f5f5f5; }
  @media print { .no-print { display: none !important; } body { padding: 20px; } }
</style></head><body>
  <div class="toolbar no-print">
    <button id="print-btn" type="button">Print / Save as PDF</button>
  </div>

  <h1>Performance Report</h1>
  <p class="subtitle">${escapeHtml(periodLabel)} · Generated ${escapeHtml(genLabel)}</p>

  <div class="summary">
    <h2 style="border:none;padding:0;margin-bottom:16px">Summary — All Brands</h2>
    <div class="kpi-grid">
      <div class="kpi"><span class="kpi-value">${escapeHtml(fmtMoney(s.revenue))}</span><span class="kpi-label">Revenue</span></div>
      <div class="kpi"><span class="kpi-value">${escapeHtml(fmtMoney(s.spend))}</span><span class="kpi-label">Total Spend</span></div>
      <div class="kpi"><span class="kpi-value">${escapeHtml(fmtMer(s.mer))}</span><span class="kpi-label">Blended MER</span></div>
      <div class="kpi"><span class="kpi-value">${escapeHtml(String(s.activeBrandsCount))}</span><span class="kpi-label">Active Brands</span></div>
    </div>
    <div class="kpi-grid" style="grid-template-columns:repeat(2,1fr);margin-top:4px">
      <div class="kpi"><span class="kpi-value">${escapeHtml(fmtInt(s.newCustomers))}</span><span class="kpi-label">New Customers</span></div>
      <div class="kpi"><span class="kpi-value">${escapeHtml(String(s.brandsWithData))} / ${escapeHtml(String(s.brandsRequested))}</span><span class="kpi-label">Brands With Data</span></div>
    </div>
    ${missingNote}
  </div>

  ${brandPages}

  <div class="footer">Merlin · Generated ${escapeHtml(genLabel)}</div>

  <script>
    // No inline handlers — satisfies strict CSP if the popup ever inherits one.
    document.getElementById('print-btn').addEventListener('click', function () { window.print(); });
  </script>
</body></html>`;
}

// Click bar to open revenue tracker (load brands first if needed)
document.getElementById('perf-bar').addEventListener('click', async (e) => {
  // Don't open the Revenue overlay from a click that belongs to a control inside
  // the bar (period toggle, agency report, brand select, brand-switcher button),
  // or while a full-window modal takeover is open on top. The brand-switcher
  // button bubbling here used to open the Revenue window behind the takeover.
  // RSI 2026-06-22 (overlay click-fallthrough).
  if (e.target.closest('.perf-period-group') || e.target.closest('#agency-report-btn') || e.target.closest('#brand-select') || e.target.id === 'brand-select' || e.target.closest('#brand-switcher-btn')) return;
  if (anyModalTakeoverOpen()) return;
  const overlay = document.getElementById('stats-overlay');
  if (!overlay) return;

  // Ensure we have a brand loaded
  let brand = document.getElementById('brand-select').value;
  if (!brand) {
    try {
      const brands = await merlin.getBrands();
      if (brands && brands.length > 0) brand = brands[0].name;
    } catch {}
  }

  if (brand) {
    const cleanBrand = brand.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    document.getElementById('stats-brand-name').textContent = cleanBrand;
  }

  // Hide any sibling surface (sidebars, takeovers) before showing Revenue, so
  // closing Revenue never reveals a panel left open behind it. RSI 2026-06-22.
  closeOtherOverlays('stats-overlay');
  // Fade the .overlay scrim in WITH its card (the .stats-card runs its own
  // fadeUp on top) instead of the backdrop popping to full opacity frame 1.
  openTakeover(overlay);
  // a11y: the overlay is aria-modal, so move focus into it on open. No
  // restore target on close: the opener is the (non-focusable) perf bar.
  document.getElementById('stats-close')?.focus();
  // REGRESSION GUARD (2026-04-15, codex per-brand revenue audit — findings #3 + #5):
  // Use perfState.cache as the SINGLE source of truth for this overlay.
  //
  // Previously, when the perf cache was empty this handler fell back to
  // `merlin.getStatsCache()` which is keyed only by action name — not
  // brand and not period. A cached "dashboard" entry from a different
  // brand would populate this overlay as if it belonged to the current
  // brand, and the loose heuristic in populateStatsCard would happily
  // pick the first revenue-looking field it saw from any action. That
  // stitched together Frankenstein metrics from unrelated brands.
  //
  // The overlay now shows `setStatsEmpty()` when there is no
  // brand-scoped perf data, which is accurate and honest. The revenue
  // bar in the header will trigger a targeted refresh for the selected
  // period, and the overlay reads whatever lands in perfState.cache.
  //
  // Also: `days === 1` is labeled "Yesterday", not "Today". Meta,
  // TikTok, Google, and Amazon all report yesterday's calendar data on
  // a days=1 request, so labeling the aggregate as "Today" was a lie —
  // it showed yesterday's spend next to yesterday's revenue, not a live
  // current-day number.
  try {
    const brand = document.getElementById('brand-select')?.value || '';
    const days = perfState.currentPeriod || 7;
    let perf = perfState.cache[brand]?.[days];
    if (!perf) perf = await fetchPerfData(days, brand);
    if (perf) {
      renderStatsCard(perf, days);
    } else {
      // No brand-scoped perf data available. DO NOT fall back to the
      // action-keyed stats cache — see the regression guard above.
      setStatsEmpty();
    }
  } catch {
    setStatsEmpty();
  }
});

// In-card period toggle — switch the overlay between 1D/7D/30D/90D/12M without
// having to close + click a different button on the perf bar. Pivoting inside
// the card matters for the share flow: users want to pick the most flattering
// period before screenshotting.
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('.stats-period-btn');
  if (!btn) return;
  e.stopPropagation();
  const days = parseInt(btn.dataset.days, 10);
  if (!days) return;
  const brand = document.getElementById('brand-select')?.value || '';
  setStatsPeriodActive(days);
  try {
    let perf = perfState.cache[brand]?.[days];
    if (!perf) perf = await fetchPerfData(days, brand);
    if (perf) renderStatsCard(perf, days);
    else setStatsEmpty();
  } catch {
    setStatsEmpty();
  }
});

// ── Activity Feed (full panel view, toggled via Activity button) ──
let _archiveView = 'grid'; // 'grid' or 'activity'

// setActivityBtnLabel updates ONLY the text inside the button's styled
// <span class="subscribe-cta"> child. Assigning activity-btn.textContent
// directly wiped that span, permanently killing the gradient styling after
// a single Activity/Gallery toggle. Rebuilds the span if a legacy code
// path already flattened the button to bare text.
function setActivityBtnLabel(label) {
  const btn = document.getElementById('activity-btn');
  if (!btn) return;
  let span = btn.querySelector('.subscribe-cta');
  if (!span) {
    btn.textContent = '';
    span = document.createElement('span');
    span.className = 'subscribe-cta';
    btn.appendChild(span);
  }
  span.textContent = label;
}

function showArchiveView() {
  _archiveView = 'grid';
  setActivityBtnLabel('Activity');
  document.querySelector('.archive-filters').style.display = '';
  document.getElementById('archive-grid').style.display = '';
  document.getElementById('archive-empty').style.display = 'none';
  const feed = document.getElementById('activity-feed-section');
  if (feed) feed.remove();
  if (typeof updateArchiveRefreshVisibility === 'function') updateArchiveRefreshVisibility();
  loadArchive();
}

// Activity view state — held in module scope so the toolbar filters,
// search box, and the fetched entries all stay in sync without having
// to thread them through every helper. Declared ahead of showActivityView
// because the activity-btn click handler can fire before later `let`
// declarations execute, and `let` is in the temporal dead zone until its
// declaration line runs.
let _activityState = { items: [], query: '', full: true };
// Monotonic token identifying the newest renderActivityBody pass. Idle-time
// tail chunks compare against it and drop themselves when a newer pass
// (search keystroke, feed reload, brand switch) owns the body, mirroring the
// archive grid's isStale() guard so two passes never interleave rows.
let _activityRenderToken = 0;

function showActivityView() {
  _archiveView = 'activity';
  setActivityBtnLabel('Gallery');
  document.querySelector('.archive-filters').style.display = 'none';
  document.getElementById('archive-grid').style.display = 'none';
  document.getElementById('archive-empty').style.display = 'none';
  document.getElementById('archive-loading').style.display = 'none';
  loadActivityFeed();
}

document.getElementById('activity-btn').addEventListener('click', () => {
  if (_archiveView === 'grid') showActivityView();
  else showArchiveView();
});

async function loadActivityFeed(forceFull = false) {
  const existing = document.getElementById('activity-feed-section');
  if (existing) existing.remove();

  try {
    const activityBrand = document.getElementById('brand-select')?.value || null;
    const wantFull = forceFull || _activityState.full;
    let items = wantFull
      ? await merlin.getActivityFeedFull(activityBrand)
      : await merlin.getActivityFeed(activityBrand, 100);
    if (!Array.isArray(items)) items = [];
    _activityState.items = items;
    _activityState.full = wantFull;

    const section = document.createElement('div');
    section.id = 'activity-feed-section';
    section.className = 'activity-section';

    // Toolbar: search + type filter chips + export/copy-all. Always shown
    // even when the feed is empty — users connecting Merlin for the first
    // time still see the controls, not a dead panel.
    const toolbar = renderActivityToolbar();
    section.appendChild(toolbar);

    const body = document.createElement('div');
    body.id = 'activity-feed-body';
    section.appendChild(body);

    renderActivityBody(body);

    const grid = document.getElementById('archive-grid');
    grid.parentNode.insertBefore(section, grid);
  } catch (err) {
    console.warn('[activity]', err);
    // A rejected feed pull used to leave the panel fully blank. Render the
    // empty shell with honest copy plus a one-click retry instead.
    const section = document.createElement('div');
    section.id = 'activity-feed-section';
    section.className = 'activity-section';
    const empty = document.createElement('div');
    empty.className = 'activity-empty';
    empty.innerHTML = '<div class="activity-empty-icon">✦</div>Couldn\'t load activity.<br><span class="activity-empty-sub"></span>';
    const retry = document.createElement('a');
    retry.href = '#';
    retry.textContent = 'Try again';
    retry.style.color = 'var(--accent)';
    retry.style.textDecoration = 'underline';
    retry.style.cursor = 'pointer';
    retry.addEventListener('click', (e) => { e.preventDefault(); loadActivityFeed(forceFull); });
    empty.querySelector('.activity-empty-sub').appendChild(retry);
    section.appendChild(empty);
    const grid = document.getElementById('archive-grid');
    if (grid && grid.parentNode) grid.parentNode.insertBefore(section, grid);
  }
}

function renderActivityToolbar() {
  const bar = document.createElement('div');
  bar.className = 'activity-toolbar';
  bar.innerHTML = `
    <input id="activity-search" type="text" placeholder="Search activity…" class="activity-search" value="${escapeHtml(_activityState.query)}">
    <button id="activity-export" class="activity-icon-btn" title="Export to JSON file" aria-label="Export to JSON file">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
    </button>
  `;
  // Debounced (300ms) like the archive search box: re-rendering the feed on
  // every keystroke turned typing into a full rebuild per character on
  // large histories.
  let _activitySearchTimeout;
  bar.querySelector('#activity-search').addEventListener('input', (e) => {
    clearTimeout(_activitySearchTimeout);
    _activitySearchTimeout = setTimeout(() => {
      _activityState.query = e.target.value.trim().toLowerCase();
      const body = document.getElementById('activity-feed-body');
      if (body) renderActivityBody(body);
    }, 300);
  });
  bar.querySelector('#activity-export').addEventListener('click', () => {
    const filtered = filterActivity(_activityState.items);
    const blob = new Blob([JSON.stringify(filtered, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const brand = document.getElementById('brand-select')?.value || 'brand';
    a.href = url;
    a.download = `merlin-activity-${brand}-${new Date().toISOString().slice(0,10)}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const btn = bar.querySelector('#activity-export');
    if (btn) {
      btn.classList.add('flash');
      setTimeout(() => btn.classList.remove('flash'), 900);
    }
  });
  return bar;
}

function filterActivity(items) {
  const q = _activityState.query;
  return items.filter(item => {
    if (!q) return true;
    const hay = [item.action, item.detail, item.product, item.sessionId, item.type]
      .filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q);
  });
}

// Unity-player-log style single-line format. Timestamps are UTC ISO so
// support tickets are unambiguous across time zones.
function formatActivityForCopy(item) {
  const ts = item.ts || '';
  const sev = (item.severity || item.type || 'info').toUpperCase().padEnd(5);
  const sid = item.sessionId ? `[${item.sessionId}] ` : '';
  const ver = item.version ? ` v${item.version}` : '';
  const prod = item.product ? ` {${item.product}}` : '';
  const action = item.action || '';
  const detail = item.detail || '';
  return `${ts} ${sev} ${sid}${action}${prod}${ver} — ${detail}`;
}

function renderActivityBody(body) {
  body.innerHTML = '';
  // Claim the render token FIRST (even for the empty-state early return)
  // so any idle-time tail still pending from a previous pass cancels
  // itself instead of appending rows after this pass's content.
  const renderToken = ++_activityRenderToken;
  const items = filterActivity(_activityState.items);

  if (items.length === 0) {
    const hasAny = _activityState.items.length > 0;
    body.innerHTML = hasAny
      ? '<div class="activity-empty-filtered">No matches for your search.</div>'
      : '<div class="activity-empty"><div class="activity-empty-icon">✦</div>No activity yet<br><span class="activity-empty-sub">Actions appear here as you create ads and run campaigns</span></div>';
    return;
  }

  // Chunked render, mirroring the archive grid idiom (see REGRESSION GUARD
  // 2026-05-13, rsi-archive-perf iter 1): the first
  // INITIAL_VISIBLE_ACTIVITY_ROWS land synchronously in one
  // DocumentFragment; the tail renders in ACTIVITY_CHUNK_SIZE batches via
  // requestIdleCallback (16ms setTimeout fallback) so a multi-thousand-entry
  // history never blocks the panel's first paint. Export/copy still operate
  // on the FULL fetched set (_activityState.items), never the rendered
  // subset.
  const INITIAL_VISIBLE_ACTIVITY_ROWS = 300;
  const ACTIVITY_CHUNK_SIZE = 200;
  let lastDate = '';
  const appendRow = (item, container) => {
    const d = item.ts ? new Date(item.ts) : new Date();
    const dateStr = formatArchiveDate(d);
    if (dateStr !== lastDate) {
      const header = document.createElement('div');
      header.className = 'activity-section-label';
      header.textContent = dateStr;
      container.appendChild(header);
      lastDate = dateStr;
    }
    container.appendChild(renderActivityItem(item));
  };

  const firstChunkEnd = Math.min(items.length, INITIAL_VISIBLE_ACTIVITY_ROWS);
  const initialFrag = document.createDocumentFragment();
  for (let i = 0; i < firstChunkEnd; i++) appendRow(items[i], initialFrag);
  body.appendChild(initialFrag);

  if (firstChunkEnd < items.length) {
    let cursor = firstChunkEnd;
    const scheduleNext = (fn) => {
      if (typeof requestIdleCallback === 'function') requestIdleCallback(fn, { timeout: 500 });
      else setTimeout(fn, 16);
    };
    const renderNextActivityChunk = () => {
      // Stale-render guard: a newer pass owns the body, or the body left
      // the DOM (user toggled back to the gallery). Drop this tail.
      if (renderToken !== _activityRenderToken || !body.isConnected) return;
      const chunkEnd = Math.min(items.length, cursor + ACTIVITY_CHUNK_SIZE);
      const frag = document.createDocumentFragment();
      for (let i = cursor; i < chunkEnd; i++) appendRow(items[i], frag);
      body.appendChild(frag);
      cursor = chunkEnd;
      if (cursor < items.length) scheduleNext(renderNextActivityChunk);
    };
    scheduleNext(renderNextActivityChunk);
  }
}

function renderActivityItem(item) {
  const div = document.createElement('div');
  div.className = 'activity-item';
  const severity = item.severity || (item.type === 'error' ? 'error' : 'info');
  if (severity === 'error') div.classList.add('activity-item--error');
  else if (severity === 'warn') div.classList.add('activity-item--warn');

  const validTypes = ['create', 'optimize', 'publish', 'report', 'error', 'auth', 'config', 'sync', 'launch', 'scan', 'manage', 'setup', 'info'];
  const safeType = validTypes.includes(item.type) ? item.type : 'info';
  const dotClass = `activity-dot activity-dot-${safeType}`;
  const action = item.action || '';
  const detail = item.detail || '';
  const product = item.product ? ` · ${item.product}` : '';

  // Convert the raw action + detail into a plain-English description.
  //
  // REGRESSION GUARD (2026-04-15, human-readable-activity incident):
  // Spell entries used to render as the raw UUID — "a5c5e05c3107f48c0
  // completed" — because the default case did
  // `spellName = action.replace('spell-','')` which for auto-created
  // spells (taskId is a 16-char hex hash) produces the hash itself,
  // not a name. The `detail` field ALREADY contains a human sentence
  // ("Check bright-co product completeness") — we just weren't
  // reading it. Always prefer `detail` over action-derived labels.
  // If you add a new action, either extend this switch with a short
  // label OR make sure the binary writes a readable `detail` string
  // on the activity.jsonl entry.
  const cleanDetail = (s) => {
    if (!s || typeof s !== 'string') return '';
    const out = s.trim().replace(/^[\-\s·•]+/, '');
    return out.length > 120 ? out.slice(0, 117) + '…' : out;
  };
  const humanizeSpellId = (id) => {
    if (!id) return 'Spell';
    const stripped = id.replace(/^spell-/, '');
    if (/^[0-9a-f]{8,}$/i.test(stripped)) return 'Scheduled spell';
    const words = stripped.replace(/-/g, ' ').trim();
    if (!words) return 'Scheduled spell';
    return words.charAt(0).toUpperCase() + words.slice(1);
  };
  const prettyDetail = cleanDetail(detail);
  const isTechDetail = (s) => {
    if (!s) return true;
    if (/^[a-z0-9_:.\s-]+$/.test(s) && s.includes(':') && !/\s[A-Z]/.test(s)) return true;
    return false;
  };
  const friendlyDetail = isTechDetail(prettyDetail) ? '' : prettyDetail;

  let desc = '';
  switch (action) {
    case 'video': desc = friendlyDetail || `New video${product}`; break;
    case 'image': desc = friendlyDetail || `New ad image${product}`; break;
    case 'blog': desc = friendlyDetail || 'Blog post published'; break;
    case 'kill': desc = `Ad paused${friendlyDetail ? ' — ' + friendlyDetail : ''}`; break;
    case 'scale': desc = `Winner scaled${friendlyDetail ? ' — ' + friendlyDetail : ''}`; break;
    case 'meta-push': desc = friendlyDetail || 'Ad live on Meta'; break;
    case 'tiktok-push': desc = friendlyDetail || 'Ad live on TikTok'; break;
    case 'google-ads-push': desc = friendlyDetail || 'Ad live on Google'; break;
    case 'amazon-ads-push': desc = friendlyDetail || 'Ad live on Amazon'; break;
    case 'reddit-create-ad': desc = friendlyDetail || 'Ad live on Reddit'; break;
    case 'linkedin-push': desc = friendlyDetail || 'Ad live on LinkedIn'; break;
    case 'dashboard': desc = friendlyDetail || 'Performance check'; break;
    case 'report': desc = friendlyDetail || 'Report generated'; break;
    default:
      if (action && action.startsWith('spell-')) {
        const spellName = humanizeSpellId(action);
        const failed = prettyDetail.toLowerCase().includes('failed')
          || (item.type === 'error');
        if (prettyDetail && !prettyDetail.toLowerCase().endsWith('completed')
                         && !prettyDetail.toLowerCase().endsWith('failed')) {
          desc = failed ? `⚠ ${prettyDetail}` : `✓ ${prettyDetail}`;
        } else {
          desc = failed ? `⚠ ${spellName} failed` : `✓ ${spellName} completed`;
        }
      } else if (prettyDetail) {
        desc = prettyDetail;
      } else if (action) {
        desc = action.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
      } else {
        desc = 'Activity';
      }
  }

  const time = item.ts ? new Date(item.ts).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : '';
  div.innerHTML = `
    <span class="${dotClass}"></span>
    <span class="activity-desc">${escapeHtml(desc)}</span>
    <span class="activity-time">${time}</span>
  `;

  // a11y: keyboard-activatable row (same pattern as the gallery cards).
  div.setAttribute('tabindex', '0');
  div.setAttribute('role', 'button');
  div.setAttribute('aria-label', `${desc}${time ? ', ' + time : ''}. Show details`);
  div.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); div.click(); }
  });

  // Click the row to reveal the raw JSON entry. This is the "Unity player
  // log" affordance — support asks "paste me the line", the user clicks,
  // hits copy, done. No export required for a single entry.
  div.addEventListener('click', (e) => {
    // Ignore clicks that land on the copy button inside an expanded panel.
    if (e.target.closest('.activity-raw-copy')) return;
    const next = div.nextElementSibling;
    if (next && next.classList.contains('activity-raw')) {
      next.remove();
      return;
    }
    const raw = document.createElement('div');
    raw.className = 'activity-raw';
    const pretty = JSON.stringify(item, null, 2);
    raw.innerHTML = `
      <button class="activity-raw-copy" title="Copy JSON">Copy</button>
      <pre>${escapeHtml(pretty)}</pre>
    `;
    raw.querySelector('.activity-raw-copy').addEventListener('click', (ev) => {
      ev.stopPropagation();
      navigator.clipboard.writeText(formatActivityForCopy(item) + '\n' + pretty).catch(() => {});
      const b = ev.currentTarget; const prev = b.textContent;
      b.textContent = 'Copied'; setTimeout(() => (b.textContent = prev), 900);
    });
    div.after(raw);
  });

  return div;
}

// ── Archive Panel ──────────────────────────────────────────
document.getElementById('archive-btn').addEventListener('click', () => {
  // REGRESSION GUARD (2026-05-05, pin-sidebar bugfix): mirrors the
  // magic-btn handler above — forcibly hiding the OTHER panel must
  // also clear its pinned state, otherwise the chat stays reflowed
  // around an invisible 340px sidebar reservation. Symmetric pairing
  // is the invariant: every `panel.classList.add('hidden')` for a
  // sidebar gets a matching `setSidebarPinned(id, false)`.
  closeOtherOverlays('archive-panel');
  const panel = document.getElementById('archive-panel');
  const willOpen = panel.classList.contains('hidden');
  if (willOpen) {
    openTakeover(panel);
    showArchiveView();
    // a11y: move focus into the aria-modal takeover (mirrors Truesight).
    document.getElementById('archive-close')?.focus();
  } else {
    closeTakeover(panel);
    setSidebarPinned('archive', false);
    document.getElementById('archive-btn')?.focus(); // a11y: restore focus to the opener
  }
});

// REGRESSION GUARD (2026-05-10, BUG-F007): archive auto-refresh on visible.
// Prior behavior relied on the archive-btn click handler to call
// showArchiveView() which calls loadArchive(). Any other code path that
// flipped the .hidden class on #archive-panel (programmatic pin, deep
// link, splash dismiss, modal close routing) bypassed that refresh and
// left users staring at a stale grid until they manually flipped a
// filter. A MutationObserver on the panel's class attribute catches
// every hidden→visible transition.
(function ensureArchiveAutoRefreshOnVisible() {
  const panel = document.getElementById('archive-panel');
  if (!panel || typeof MutationObserver !== 'function') return;
  let _wasHidden = panel.classList.contains('hidden');
  const obs = new MutationObserver(() => {
    const isHidden = panel.classList.contains('hidden');
    if (_wasHidden && !isHidden) {
      try {
        if (typeof loadArchive === 'function') loadArchive();
      } catch (e) { console.warn('[archive] auto-refresh failed', e); }
    }
    _wasHidden = isHidden;
  });
  obs.observe(panel, { attributes: true, attributeFilter: ['class'] });
})();
// 2026-07-03: Archive is a full-page takeover now — the expand toggle and
// pin are gone (a takeover is always full width, nothing to dock).
document.getElementById('archive-close').addEventListener('click', () => {
  closeTakeover(document.getElementById('archive-panel'));
  document.getElementById('archive-btn')?.focus(); // a11y: restore focus to the opener
});

// ── Palantir — competitor ad feed ──────────────────────────────────
// An infinite-scroll wall of competitor / market ads for creative
// research. Ads + locally-cached thumbnails come from the binary's
// `palantir-feed` action (Foreplay-backed) — see palantir.go and the
// palantir-feed IPC handler in main.js. The feed paginates via an opaque
// Foreplay cursor; an IntersectionObserver on #palantir-sentinel pulls
// the next page as the user scrolls. All media loads through merlin://
// (thumbnails cached locally by the binary, video downloaded on demand)
// so the renderer CSP never has to trust a remote ad-CDN host.
const palantirState = {
  loading: false,
  hasMore: false,
  cursor: '',
  brandIds: '',
  domain: '',
  count: 0,
};
let palantirObserver = null;
// Hard cap on feed cards in the DOM — an infinite scroll must not grow
// without bound (mirrors the chat pane's MAX_VISIBLE_MESSAGES). Oldest
// cards are pruned from the top once the cap is exceeded.
const PALANTIR_MAX_CARDS = 300;

function palantirEl(id) { return document.getElementById(id); }

function palantirSetStatus(msg, kind) {
  const el = palantirEl('palantir-status');
  if (!el) return;
  el.textContent = msg || '';
  el.className = 'palantir-status' + (kind ? ' palantir-status-' + kind : '');
  el.style.display = msg ? '' : 'none';
}

function palantirTruncate(s, n) {
  s = String(s == null ? '' : s);
  if (s.length <= n) return s;
  return s.slice(0, Math.max(1, n - 1)).trimEnd() + '…';
}

function palantirFormatLabel(f) {
  const map = {
    video: 'Video', image: 'Image', carousel: 'Carousel', dco: 'Dynamic',
    dpa: 'Catalog', multi_images: 'Multi-image', multi_videos: 'Multi-video',
  };
  return map[String(f || '').toLowerCase()] || (f ? String(f) : 'Ad');
}

function palantirCtaLabel(c) {
  return String(c || '').replace(/_/g, ' ').toLowerCase()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function palantirDaysRunning(started) {
  let s = Number(started) || 0;
  if (s <= 0) return 0;
  if (s > 1e12) s = s / 1000; // tolerate millisecond timestamps
  const days = Math.floor((Date.now() / 1000 - s) / 86400);
  return days > 0 ? days : 0;
}

function palantirThumbUrl(thumbFile) {
  if (!thumbFile) return '';
  return merlinUrl('results/competitor-ads/thumbs/' + thumbFile);
}

function palantirRenderCard(ad) {
  const card = document.createElement('div');
  card.className = 'palantir-card';
  card.dataset.adId = ad.adId || '';
  // a11y: keyboard-activatable card (same pattern as the gallery cards).
  card.setAttribute('tabindex', '0');
  card.setAttribute('role', 'button');
  card.setAttribute('aria-label', `Competitor ad: ${ad.headline || ad.name || 'ad'}. Open details`);
  const thumb = palantirThumbUrl(ad.thumbFile);
  const headline = ad.headline || ad.name || '';
  const body = ad.description || '';
  const liveBadge = ad.live
    ? '<span class="palantir-badge palantir-badge-live">● Live</span>'
    : '<span class="palantir-badge palantir-badge-off">Inactive</span>';
  const fmtLabel = ad.hasVideo ? 'Video' : palantirFormatLabel(ad.displayFormat);
  const noImg = `<span class="palantir-card-noimg">${ad.hasVideo ? '▶ Video ad' : 'Ad creative'}</span>`;
  const mediaInner = thumb
    ? `<img class="palantir-card-thumb" src="${escapeHtml(thumb)}" alt="" loading="lazy" decoding="async">${ad.hasVideo ? '<span class="palantir-play-badge" aria-hidden="true">▶</span>' : ''}`
    : noImg;
  card.innerHTML =
    `<div class="palantir-card-media${thumb ? '' : ' palantir-card-media-empty'}">${mediaInner}</div>` +
    `<div class="palantir-card-body">` +
      (headline ? `<div class="palantir-card-headline">${escapeHtml(palantirTruncate(headline, 90))}</div>` : '') +
      (body ? `<div class="palantir-card-copy">${escapeHtml(palantirTruncate(body, 150))}</div>` : '') +
      `<div class="palantir-card-meta">${liveBadge}<span class="palantir-badge">${escapeHtml(fmtLabel)}</span>` +
        (ad.ctaType ? `<span class="palantir-badge">${escapeHtml(palantirCtaLabel(ad.ctaType))}</span>` : '') +
      `</div>` +
    `</div>`;
  const img = card.querySelector('img.palantir-card-thumb');
  if (img) {
    img.addEventListener('error', () => {
      const media = card.querySelector('.palantir-card-media');
      if (media) {
        media.classList.add('palantir-card-media-empty');
        media.innerHTML = noImg;
      }
    }, { once: true });
  }
  card.addEventListener('click', () => openPalantirDetail(ad));
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPalantirDetail(ad); }
  });
  return card;
}

function palantirEnsureObserver() {
  if (palantirObserver) return;
  const sentinel = palantirEl('palantir-sentinel');
  if (!sentinel || typeof IntersectionObserver !== 'function') return;
  const panel = palantirEl('palantir-panel');
  const root = panel ? panel.querySelector('.palantir-scroll') : null;
  palantirObserver = new IntersectionObserver((entries) => {
    // RSI guard: never page a hidden panel. A sibling tab reflowing
    // #palantir-panel can re-intersect the sentinel — without this check
    // that would fire a zombie binary spawn against an off-screen feed.
    const p = palantirEl('palantir-panel');
    if (!p || p.classList.contains('hidden')) return;
    for (const e of entries) {
      if (e.isIntersecting && palantirState.hasMore && !palantirState.loading) {
        loadPalantirFeed({ reset: false });
      }
    }
  }, { root: root || null, rootMargin: '500px 0px', threshold: 0.01 });
  palantirObserver.observe(sentinel);
}

// palantirCloseCleanup tears down the infinite-scroll observer when the
// panel closes. Without it the IntersectionObserver survives the app's
// whole lifetime and keeps firing against a hidden panel.
function palantirCloseCleanup() {
  if (palantirObserver) {
    palantirObserver.disconnect();
    palantirObserver = null;
  }
}

// Disconnect the observer whenever #palantir-panel is hidden — by the
// close button, a sibling tab, or any programmatic path. Single-point
// lifecycle hook; mirrors ensureArchiveAutoRefreshOnVisible.
(function ensurePalantirObserverLifecycle() {
  const panel = document.getElementById('palantir-panel');
  if (!panel || typeof MutationObserver !== 'function') return;
  const obs = new MutationObserver(() => {
    if (panel.classList.contains('hidden')) palantirCloseCleanup();
  });
  obs.observe(panel, { attributes: true, attributeFilter: ['class'] });
})();

// loadPalantirFeed fetches one page of competitor ads. reset:true starts
// a fresh search from the domain input; reset:false appends the next
// cursor page. Concurrent calls are coalesced via palantirState.loading.
async function loadPalantirFeed(opts) {
  opts = opts || {};
  const reset = opts.reset === true;
  if (palantirState.loading) return;

  const grid = palantirEl('palantir-grid');
  const empty = palantirEl('palantir-empty');
  const brandsEl = palantirEl('palantir-brands');
  if (!grid) return;

  if (reset) {
    const domain = ((palantirEl('palantir-search') || {}).value || '').trim();
    grid.innerHTML = '';
    if (brandsEl) brandsEl.innerHTML = '';
    palantirState.cursor = '';
    palantirState.brandIds = '';
    palantirState.hasMore = false;
    palantirState.count = 0;
    if (!domain) {
      if (empty) empty.style.display = '';
      palantirSetStatus('');
      return;
    }
    palantirState.domain = domain;
    if (empty) empty.style.display = 'none';
  } else if (!palantirState.hasMore || !palantirState.brandIds) {
    return; // nothing more to page
  }

  const feedOpts = { limit: 24 };
  const fmt = (palantirEl('palantir-format') || {}).value || '';
  const live = (palantirEl('palantir-live') || {}).value || '';
  const order = (palantirEl('palantir-order') || {}).value || '';
  if (fmt) feedOpts.foreplayFormat = fmt;
  if (live) feedOpts.foreplayLive = live;
  if (order) feedOpts.foreplayOrder = order;
  const brand = (typeof getActiveBrandSelection === 'function') ? getActiveBrandSelection() : '';
  if (brand) feedOpts.brand = brand;
  if (reset) {
    feedOpts.url = palantirState.domain;
  } else {
    feedOpts.foreplayBrandIds = palantirState.brandIds;
    feedOpts.foreplayCursor = palantirState.cursor;
  }

  palantirState.loading = true;
  palantirSetStatus(reset ? 'Loading competitor ads…' : 'Loading more ads…', 'loading');

  let res;
  try {
    res = await window.merlin.palantirFeed(feedOpts);
  } catch (e) {
    palantirState.loading = false;
    palantirSetStatus('Could not reach Merlin. Check your connection and try again.', 'error');
    return;
  }
  palantirState.loading = false;

  if (!res || typeof res !== 'object') {
    palantirSetStatus('Could not load competitor ads. Try again.', 'error');
    return;
  }
  if (res.error) {
    // Defend locally: never render an upstream error string raw (Rule 6).
    // friendlyErrorPlain, not friendlyError: this sink is textContent and
    // cannot render [[chip:...]] sentinels.
    palantirSetStatus(friendlyErrorPlain(res.error, 'Palantir'), 'error');
    if (reset && empty && palantirState.count === 0) empty.style.display = '';
    return;
  }

  if (res.brandIds) palantirState.brandIds = res.brandIds;
  palantirState.cursor = res.cursor || '';
  palantirState.hasMore = !!res.hasMore;

  if (reset && brandsEl && Array.isArray(res.brands) && res.brands.length) {
    brandsEl.innerHTML = res.brands.map((b) =>
      `<span class="palantir-brand-chip">${escapeHtml(b.name || b.domain || b.id || '')}</span>`
    ).join('');
  }

  const ads = Array.isArray(res.ads) ? res.ads : [];
  for (const ad of ads) {
    if (!ad || !ad.adId) continue;
    grid.appendChild(palantirRenderCard(ad));
    palantirState.count += 1;
  }
  // Cap the feed DOM — prune oldest cards from the top once over the cap.
  // Scroll compensation (2026-07-11): pruning top cards shrinks the content
  // above the viewport, which used to yank a deep scroller upward by the
  // pruned height mid-read. Measure the scroll-height delta across the prune
  // and subtract it from scrollTop so the on-screen cards stay visually fixed.
  if (grid.children.length > PALANTIR_MAX_CARDS) {
    const scroller = grid.closest('.palantir-scroll');
    const heightBefore = scroller ? scroller.scrollHeight : 0;
    while (grid.children.length > PALANTIR_MAX_CARDS) {
      grid.removeChild(grid.firstChild);
    }
    if (scroller) {
      const delta = heightBefore - scroller.scrollHeight;
      if (delta > 0) scroller.scrollTop = Math.max(0, scroller.scrollTop - delta);
    }
  }

  if (palantirState.count === 0) {
    if (empty) empty.style.display = '';
    palantirSetStatus(res.note || 'No ads found for this competitor. Try the root domain (example.com).', '');
    return;
  }
  if (empty) empty.style.display = 'none';
  const palantirCountLabel = palantirState.count + ' ad' + (palantirState.count === 1 ? '' : 's');
  if (palantirState.hasMore) {
    palantirSetStatus(palantirCountLabel + ' · scroll for more', '');
  } else {
    palantirSetStatus(palantirCountLabel + ' · end of feed', '');
  }

  palantirEnsureObserver();
  // Re-arm the observer so a still-visible sentinel pulls the next page
  // even though its intersection boolean did not flip.
  if (palantirObserver && palantirState.hasMore) {
    const sentinel = palantirEl('palantir-sentinel');
    if (sentinel) { palantirObserver.unobserve(sentinel); palantirObserver.observe(sentinel); }
  }
}

function palantirDetailNote(msg) {
  const n = palantirEl('palantir-detail-note');
  if (n) { n.textContent = msg || ''; n.style.display = msg ? '' : 'none'; }
}

function openPalantirDetail(ad) {
  if (!ad) return;
  const overlay = palantirEl('palantir-detail');
  const bodyEl = palantirEl('palantir-detail-body');
  if (!overlay || !bodyEl) return;

  const thumb = palantirThumbUrl(ad.thumbFile);
  const days = palantirDaysRunning(ad.startedRunning);
  const chips = [];
  chips.push(ad.live
    ? '<span class="palantir-badge palantir-badge-live">● Live</span>'
    : '<span class="palantir-badge palantir-badge-off">Inactive</span>');
  chips.push(`<span class="palantir-badge">${escapeHtml(ad.hasVideo ? 'Video' : palantirFormatLabel(ad.displayFormat))}</span>`);
  if (ad.ctaType) chips.push(`<span class="palantir-badge">${escapeHtml(palantirCtaLabel(ad.ctaType))}</span>`);
  if (days > 0) chips.push(`<span class="palantir-badge">${days} day${days === 1 ? '' : 's'} running</span>`);
  if (Array.isArray(ad.platforms)) {
    for (const p of ad.platforms) {
      if (p) chips.push(`<span class="palantir-badge">${escapeHtml(palantirCtaLabel(p))}</span>`);
    }
  }
  const headline = ad.headline || ad.name || '';
  const mediaHtml = thumb
    ? `<img class="palantir-detail-thumb" src="${escapeHtml(thumb)}" alt="">`
    : `<div class="palantir-detail-noimg">${ad.hasVideo ? '▶ Video ad' : 'Ad creative'}</div>`;
  bodyEl.innerHTML =
    `<div class="palantir-detail-media" id="palantir-detail-media">${mediaHtml}` +
      (ad.hasVideo ? `<button class="palantir-detail-play" id="palantir-detail-play">▶ Play video</button>` : '') +
    `</div>` +
    `<div class="palantir-detail-info">` +
      (headline ? `<div class="palantir-detail-headline">${escapeHtml(headline)}</div>` : '') +
      (ad.description ? `<div class="palantir-detail-copy">${escapeHtml(ad.description)}</div>` : '') +
      `<div class="palantir-detail-chips">${chips.join('')}</div>` +
      (ad.transcription ? `<details class="palantir-detail-transcript"><summary>Video transcript</summary><div>${escapeHtml(ad.transcription)}</div></details>` : '') +
      (ad.linkUrl ? `<div class="palantir-detail-landing"><span class="palantir-detail-landing-label">Landing page</span><span class="palantir-detail-landing-url">${escapeHtml(ad.linkUrl)}</span></div>` : '') +
      `<div class="palantir-detail-actions">` +
        `<button class="palantir-action-primary" id="palantir-action-inspire">Use as inspiration</button>` +
        (ad.linkUrl ? `<button class="palantir-action" id="palantir-action-landing">Open landing page</button>` : '') +
      `</div>` +
      `<div class="palantir-detail-note" id="palantir-detail-note" style="display:none"></div>` +
    `</div>`;

  const playBtn = bodyEl.querySelector('#palantir-detail-play');
  if (playBtn) playBtn.addEventListener('click', () => palantirPlayVideo(ad, playBtn));
  const inspireBtn = bodyEl.querySelector('#palantir-action-inspire');
  if (inspireBtn) inspireBtn.addEventListener('click', () => palantirUseAsInspiration(ad));
  const landingBtn = bodyEl.querySelector('#palantir-action-landing');
  if (landingBtn) landingBtn.addEventListener('click', () => {
    try { window.merlin.openExternal(ad.linkUrl); }
    catch (e) { palantirDetailNote('Could not open that link.'); }
  });
  overlay.classList.remove('hidden');
}

function closePalantirDetail() {
  const overlay = palantirEl('palantir-detail');
  if (overlay) overlay.classList.add('hidden');
  const bodyEl = palantirEl('palantir-detail-body');
  if (bodyEl) bodyEl.innerHTML = ''; // tears down any playing <video>
}

async function palantirPlayVideo(ad, btn) {
  if (!ad || !ad.adId || !ad.hasVideo) return;
  btn.disabled = true;
  btn.textContent = 'Loading video…';
  palantirDetailNote('');
  let res;
  try {
    res = await window.merlin.palantirDownloadAd({ adId: ad.adId });
  } catch (e) {
    res = { error: 'Could not load the video.' };
  }
  if (!res || res.error || !res.path) {
    btn.disabled = false;
    btn.textContent = '▶ Play video';
    // Rule 6: friendlyErrorPlain so raw Go error strings never reach the
    // user, and [[chip:...]] sentinels never leak into this textContent sink.
    palantirDetailNote(res && res.error ? friendlyErrorPlain(res.error, 'Palantir') : 'Could not load the video.');
    return;
  }
  const media = palantirEl('palantir-detail-media');
  if (!media) return;
  const vid = document.createElement('video');
  vid.className = 'palantir-detail-video';
  vid.src = merlinUrl(res.path);
  vid.controls = true;
  vid.autoplay = true;
  vid.setAttribute('playsinline', '');
  media.innerHTML = '';
  media.appendChild(vid);
}

// palantirUseAsInspiration drops a competitor ad into the chat input as a
// creative-brief seed. It populates (does not auto-send) so the user can
// name the product / tweak before sending.
function palantirUseAsInspiration(ad) {
  if (!ad) return;
  const bits = ["Here's a competitor ad I want to riff on for my brand."];
  if (ad.headline) bits.push('Headline: "' + ad.headline + '".');
  if (ad.description) bits.push('Primary text: "' + palantirTruncate(ad.description, 280) + '".');
  if (ad.ctaType) bits.push('Call-to-action: ' + palantirCtaLabel(ad.ctaType) + '.');
  bits.push(ad.hasVideo ? 'It is a video ad.' : 'It is a static image ad.');
  bits.push('Give me 3 fresh ad concepts in this style — keep what works about the angle, but make the copy original to my product.');
  closePalantirDetail();
  // closeTakeover, not a raw .hidden flip: keeps the exit animation and
  // clears the .open state so the next open animates correctly.
  closeTakeover(palantirEl('palantir-panel'));
  if (typeof input !== 'undefined' && input) {
    input.value = bits.join(' ');
    try { autoResize(); } catch (e) {}
    try { input.focus(); } catch (e) {}
  }
}

// ── Palantir winning-ideas wall (TrendTrack-backed, auto-tailored) ──────
// The PRIMARY Palantir surface: with zero typing, it pulls the top-performing
// ads in the brand's niche and renders each as an idea card with a one-click
// "Generate for my brand" bridge into the creative engine. The competitor-spy
// (Foreplay) lives in the collapsed <details> below as the secondary path.
let palantirIdeasLoading = false;

// palantirEsc — local HTML-escaper so portal copy can't inject markup (the
// strings are our own friendly notes, but escape defensively).
function palantirEsc(s) {
  const d = document.createElement('div');
  d.textContent = String(s == null ? '' : s);
  return d.innerHTML;
}

// palantirPortalHTML renders the sci-fi portal states (loading / empty /
// connect / error) — a glowing orb the media buyer scries into.
function palantirPortalHTML(kind, msg) {
  const orb = '<div class="palantir-portal-orb">✦</div>';
  if (kind === 'loading') {
    return '<div class="palantir-portal">' + orb +
      '<div class="palantir-portal-title">Scrying the ad library…</div>' +
      '<div class="palantir-portal-sub">Finding the top-performing ads in your niche.</div></div>';
  }
  if (kind === 'connect') {
    return '<div class="palantir-portal">' + orb +
      '<div class="palantir-portal-title">Light up your idea wall</div>' +
      '<div class="palantir-portal-sub">' + palantirEsc(msg) + '</div>' +
      '<button class="palantir-portal-cta" id="palantir-connect-btn">Connect TrendTrack</button></div>';
  }
  const title = kind === 'error' ? 'Could not load the wall' : 'No ideas yet';
  return '<div class="palantir-portal">' + orb +
    '<div class="palantir-portal-title">' + title + '</div>' +
    '<div class="palantir-portal-sub">' + palantirEsc(msg) + '</div></div>';
}

// palantirRenderIdea builds one idea card with a one-click generate bridge.
function palantirRenderIdea(idea) {
  const card = document.createElement('div');
  card.className = 'palantir-idea';

  const thumb = idea.thumbnailUrl || idea.mediaUrl;
  if (thumb) {
    const img = document.createElement('img');
    img.className = 'palantir-idea-thumb';
    img.loading = 'lazy';
    img.alt = idea.hook || 'Winning ad';
    img.src = thumb;
    img.addEventListener('error', () => {
      const fb = document.createElement('div');
      fb.className = 'palantir-idea-thumb-fallback';
      fb.textContent = '✦';
      img.replaceWith(fb);
    });
    card.appendChild(img);
  } else {
    const fb = document.createElement('div');
    fb.className = 'palantir-idea-thumb-fallback';
    fb.textContent = '✦';
    card.appendChild(fb);
  }

  const badges = document.createElement('div');
  badges.className = 'palantir-idea-badges';
  const win = document.createElement('span');
  win.className = 'palantir-idea-badge';
  win.textContent = 'Winning';
  badges.appendChild(win);
  if (idea.format) {
    const f = document.createElement('span');
    f.className = 'palantir-idea-badge format';
    f.textContent = idea.format;
    badges.appendChild(f);
  }
  card.appendChild(badges);

  const body = document.createElement('div');
  body.className = 'palantir-idea-body';
  const hook = document.createElement('div');
  hook.className = 'palantir-idea-hook';
  hook.textContent = idea.hook || 'Winning ad';
  body.appendChild(hook);
  if (idea.whyWinning) {
    const why = document.createElement('div');
    why.className = 'palantir-idea-why';
    why.textContent = idea.whyWinning;
    body.appendChild(why);
  }
  if (idea.advertiser) {
    const m = document.createElement('div');
    m.className = 'palantir-idea-meta';
    m.textContent = 'by ' + idea.advertiser;
    body.appendChild(m);
  }
  const gen = document.createElement('button');
  gen.className = 'palantir-idea-gen';
  gen.textContent = '✦ Generate for my brand';
  gen.addEventListener('click', () => palantirGenerateFromIdea(idea));
  body.appendChild(gen);
  card.appendChild(body);
  return card;
}

// palantirGenerateFromIdea closes the wall and seeds the chat with the idea's
// on-brand generation instruction (auto-sends), so Claude produces a fresh riff
// using the brand's guide + products + persona via the creative engine. Mirrors
// startBrandSetupConversation's send pattern.
function palantirGenerateFromIdea(idea) {
  const seed = (idea && idea.generateSeed) ? idea.generateSeed : '';
  if (!seed) return;
  closeTakeover(document.getElementById('palantir-panel'));
  closePalantirDetail();
  try {
    addUserBubble(seed);
    beginAgentTurn('palantir-generate');
    merlin.sendMessage(seed);
  } catch (e) { console.warn('[palantir-generate]', e); }
}

// loadPalantirIdeas auto-pulls the brand's niche winners and renders the wall.
// No user input — the Go palantir-ideas action reads the active brand's niche.
// Paint the Palantir connect state (no TrendTrack): clear the grid + niche
// and show the connect CTA. Shared by the pre-fetch early-exit gate and the
// binary's needConnect backstop so both paths render identically.
function palantirRenderConnectState(grid, cta, niche, note) {
  if (niche) niche.textContent = ''; // no "tailored to X" while disconnected
  if (grid) grid.innerHTML = '';
  if (cta) {
    cta.style.display = '';
    cta.innerHTML = palantirPortalHTML('connect', note || 'Connect TrendTrack to light up your idea wall.');
    const cbtn = document.getElementById('palantir-connect-btn');
    if (cbtn) cbtn.addEventListener('click', () => {
      closeTakeover(document.getElementById('palantir-panel'));
      const magicBtn = document.getElementById('magic-btn');
      if (magicBtn) magicBtn.click();
    });
  }
}

async function loadPalantirIdeas(opts) {
  opts = opts || {};
  if (palantirIdeasLoading) return;
  palantirIdeasLoading = true;
  const grid = document.getElementById('palantir-ideas-grid');
  const cta = document.getElementById('palantir-connect-cta');
  const niche = document.getElementById('palantir-niche');
  if (cta) { cta.style.display = 'none'; cta.innerHTML = ''; }

  // REGRESSION GUARD (2026-07-02, palantir-portal-jitter): check the TrendTrack
  // connection BEFORE painting the "Scrying the ad library…" portal or firing
  // the binary. Pre-fix, the portal painted immediately, the binary ran for
  // 1-3s, then needConnect swapped it to the connect CTA — a visible jitter
  // between UI stages on every open for unconnected users. The gate is a fast
  // local-config IPC raced at 3s; on timeout/failure we fall through to the
  // normal fetch, whose needConnect backstop still renders the same state.
  try {
    const brand = (typeof getActiveBrandSelection === 'function' ? getActiveBrandSelection() : '') || '';
    const conns = await Promise.race([
      merlin.getConnectedPlatforms(brand),
      new Promise((_, rej) => setTimeout(() => rej(new Error('conn-gate-timeout')), 3000)),
    ]);
    const hasTrendTrack = Array.isArray(conns) && conns.some((c) => c && c.platform === 'trendtrack');
    if (!hasTrendTrack) {
      palantirIdeasLoading = false;
      palantirRenderConnectState(grid, cta, niche, 'Connect TrendTrack to light up your idea wall.');
      return;
    }
  } catch { /* gate unavailable — fall through, backstop below covers it */ }

  // Content-shaped loading: fill the wall with ~12 skeleton cards so the grid
  // reads as "ideas incoming" rather than a bare portal orb over empty space.
  if (opts.reset && grid) grid.innerHTML = Array.from({ length: 12 }, () => '<div class="skeleton-card"></div>').join('');

  let res = null;
  try {
    const brand = (typeof getActiveBrandSelection === 'function' ? getActiveBrandSelection() : '') || '';
    res = await merlin.palantirIdeas({ brand, batchCount: 24 });
  } catch (err) { console.warn('[palantir-ideas]', err); }
  palantirIdeasLoading = false;

  if (!res || res.error) {
    // friendlyErrorPlain: palantirPortalHTML escapes msg, so a [[chip:...]]
    // sentinel would render as literal text. Plain variant strips it.
    if (grid) grid.innerHTML = palantirPortalHTML('error', (res && res.error) ? friendlyErrorPlain(res.error, 'Palantir') : 'Could not load your idea wall. Try again in a moment.');
    return;
  }
  if (niche) niche.textContent = res.niche || '';

  if (res.needConnect) {
    palantirRenderConnectState(grid, cta, niche, res.note);
    return;
  }

  const ideas = Array.isArray(res.ideas) ? res.ideas : [];
  if (!grid) return;
  if (ideas.length === 0) {
    grid.innerHTML = palantirPortalHTML('empty', res.note || 'No standout ads in your niche right now. Try a competitor below.');
    return;
  }
  grid.innerHTML = '';
  for (const idea of ideas) grid.appendChild(palantirRenderIdea(idea));
  revealGrid(grid);
}

document.getElementById('palantir-btn').addEventListener('click', () => {
  // Mirror the wisdom/archive/magic handlers: hide sibling surfaces + clear
  // pin state so the chat reflow stays in lockstep. Palantir is now a
  // FULL-FRAME takeover (toggled via .hidden = display:none in CSS).
  closeOtherOverlays('palantir-panel');
  const panel = document.getElementById('palantir-panel');
  const willOpen = panel.classList.contains('hidden');
  if (willOpen) {
    openTakeover(panel);
    // a11y: move focus into the aria-modal takeover (mirrors Truesight).
    document.getElementById('palantir-close')?.focus();
    // Auto-load the brand-tailored winning-ideas wall — zero typing required.
    loadPalantirIdeas({ reset: true });
  } else {
    closeTakeover(panel);
    closePalantirDetail();
    document.getElementById('palantir-btn')?.focus(); // a11y: restore focus to the opener
  }
});

document.getElementById('palantir-close').addEventListener('click', () => {
  closeTakeover(document.getElementById('palantir-panel'));
  closePalantirDetail();
  document.getElementById('palantir-btn')?.focus(); // a11y: restore focus to the opener
});

// Refresh the wall (re-pull the niche winners).
(function () {
  const r = document.getElementById('palantir-refresh');
  if (r) r.addEventListener('click', () => loadPalantirIdeas({ reset: true }));
})();

// Esc closes the full-frame takeover (after the detail lightbox, if open).
// closeTakeover keeps the exit animation + .open state consistent, and focus
// returns to the opener (mirrors Truesight's Esc handler).
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const panel = document.getElementById('palantir-panel');
  if (!panel || panel.classList.contains('hidden')) return;
  const detail = document.getElementById('palantir-detail');
  if (detail && !detail.classList.contains('hidden')) return;
  closeTakeover(panel);
  document.getElementById('palantir-btn')?.focus(); // a11y: restore focus to the opener
});

// ── Truesight: full-funnel takeover ────────────────────────────────
// Opens a full-window view of the whole brand funnel (awareness -> visits ->
// add to cart -> bought) aggregated from every connected source by the Go
// `truesight` action. Zero config; default 7-day window with a 7/30/90 toggle.
// ── Truesight funnel: caching + prefetch + revenue-bar window ──────
const tsCache = new Map(); // key "brand|days" -> last funnel result (instant re-open)
// Fixed funnel-bar widths by stage index: a clean, always-legible narrowing
// shape. The big numbers + conversion %s carry the exact values; widths are
// deliberately NOT data-proportional so a ~500:1 impressions->orders range can
// never collapse the lower stages into slivers (matches the reviewed mockup).
const TS_BAR_WIDTHS = [100, 66, 44, 28];
// Truesight always follows the window picked in the revenue (perf) bar.
function tsCurrentDays() {
  return parseInt(document.querySelector('.perf-period-btn.active')?.dataset.days || '7', 10) || 7;
}
function tsKey(brand, days) { return (brand || '') + '|' + days; }
function truesightWindowLabel(days) {
  if (days <= 1) return 'Today';
  if (days >= 365) return 'Last 12 months';
  if (days % 30 === 0) { const m = days / 30; return 'Last ' + m + (m === 1 ? ' month' : ' months'); }
  return 'Last ' + days + ' days';
}
// Consecutive all-disconnected refreshes (per brand|window) before we trust a
// downgrade. One blip is treated as transient (keep the good funnel); a
// PERSISTENT disconnect surfaces so a genuinely revoked OAuth / removed store
// isn't hidden until app restart (Gitar #288).
const TS_DISCONNECT_STREAK_TO_TRUST = 2;
const tsDisconnectStreak = new Map();
// Fire the funnel pull. tsFetch is the single authority on the no-downgrade
// rule: it decides whether a fresh result replaces the cached one, and returns
// exactly what loadTruesightData should render (the fresh result, or the kept
// cached funnel when a downgrade is being suppressed).
async function tsFetch(brand, days) {
  const key = tsKey(brand, days);
  let res;
  try { res = await merlin.truesight({ brand, batchCount: days }); }
  catch (e) { res = { error: 'Could not load your funnel just now. Please try again.' }; }
  if (!res || typeof res !== 'object' || res.error) return res; // error: leave cache + streak alone

  const prev = tsCache.get(key);
  if (prev && prev.any_connected && !res.any_connected) {
    // Cached funnel was connected but this refresh says all-disconnected.
    const streak = (tsDisconnectStreak.get(key) || 0) + 1;
    tsDisconnectStreak.set(key, streak);
    if (streak < TS_DISCONNECT_STREAK_TO_TRUST) return prev; // transient blip: keep the good funnel, don't cache the downgrade
    // Persistent disconnect — accept it (fall through to cache + return res).
  } else {
    tsDisconnectStreak.delete(key); // connected (or no prior good funnel): reset the streak
  }
  tsCache.set(key, res);
  return res;
}
// Background prefetch so the tab opens instantly (warms the cache, no render).
function prefetchTruesight() {
  const brand = getActiveBrandSelection();
  if (brand) tsFetch(brand, tsCurrentDays());
}

// tsNum renders a compact human number (1234 -> "1.2K", 1.5e6 -> "1.5M").
function tsNum(n) {
  n = Number(n) || 0;
  if (!Number.isFinite(n)) n = 0; // never leak "Infinity"/"NaN" into the DOM
  const abs = Math.abs(n);
  if (abs >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
  if (abs >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (abs >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(Math.round(n));
}

let tsReqSeq = 0; // monotonic request id — drops stale renders on rapid re-opens / window changes (Gitar #287)
async function loadTruesightData() {
  const panel = document.getElementById('truesight-panel');
  if (!panel || panel.classList.contains('hidden')) return;
  const brand = getActiveBrandSelection();
  const days = tsCurrentDays();
  const myReq = ++tsReqSeq;
  // Instant render from cache (stale-while-revalidate); only show the loading
  // state when nothing is cached for this brand+window yet, so re-opening a
  // window we've already pulled never flashes a spinner.
  const cached = tsCache.get(tsKey(brand, days));
  if (cached) renderTruesightResult(cached, days);
  else showTruesightLoading(days);

  const res = await tsFetch(brand, days);
  if (myReq !== tsReqSeq) return; // superseded by a newer open / window change — don't render stale data
  // No-downgrade on a transient REFRESH ERROR: keep the cached funnel rather
  // than replacing it with an error message. (The all-disconnected downgrade is
  // handled inside tsFetch via the consecutive-disconnect streak — it returns
  // the kept funnel while suppressing, and the fresh disconnected result once a
  // disconnect is confirmed persistent, so this path just renders what it gets.)
  if (cached && res && res.error) return;
  renderTruesightResult(res, days);
}

function showTruesightLoading(days) {
  const funnel = document.getElementById('truesight-funnel');
  const cta = document.getElementById('truesight-connect-cta');
  const status = document.getElementById('truesight-status');
  const periodLabel = document.getElementById('truesight-period-label');
  if (periodLabel) periodLabel.textContent = truesightWindowLabel(days);
  if (cta) { cta.style.display = 'none'; cta.innerHTML = ''; }
  // Content-shaped loading: 4 skeleton bars in a narrowing funnel silhouette
  // (matching TS_BAR_WIDTHS) instead of a bare empty area under the status line.
  if (funnel) {
    funnel.innerHTML = TS_BAR_WIDTHS.map((w) =>
      '<div class="ts-bar-track"><div class="skeleton-bar" style="height:30px;border-radius:var(--r-md);width:' + w + '%;margin:0 auto"></div></div>'
    ).join('');
  }
  if (status) { status.style.display = ''; status.textContent = 'Reading your funnel…'; }
}

function renderTruesightResult(res, days) {
  const funnel = document.getElementById('truesight-funnel');
  const cta = document.getElementById('truesight-connect-cta');
  const status = document.getElementById('truesight-status');
  const periodLabel = document.getElementById('truesight-period-label');
  if (!res || typeof res !== 'object') res = { error: 'Could not load your funnel just now.' };
  if (periodLabel) periodLabel.textContent = res.period_label || truesightWindowLabel(days);
  if (status) status.style.display = 'none';
  if (cta) { cta.style.display = 'none'; cta.innerHTML = ''; }

  if (res.error) {
    if (funnel) funnel.innerHTML = '';
    // Rule 6 (2026-06-30): friendlyErrorPlain(res.error) — defense-in-depth so a future raw Go error can't leak.
    if (status) { status.style.display = ''; status.textContent = friendlyErrorPlain(res.error, 'your funnel'); }
    return;
  }
  if (!res.any_connected) {
    if (funnel) funnel.innerHTML = '';
    if (cta) {
      cta.style.display = '';
      cta.innerHTML = '<div class="ts-portal-title">See your whole funnel</div>' +
        '<div>Connect your ad platforms, Google Analytics, and store to light up every stage — from awareness to purchase.</div>' +
        '<button class="ts-portal-cta" id="ts-connect-btn">Connect your data</button>';
      const b = document.getElementById('ts-connect-btn');
      if (b) b.addEventListener('click', () => { closeTakeover(document.getElementById('truesight-panel')); document.getElementById('magic-btn')?.click(); });
    }
    return;
  }
  renderTruesightFunnel(res);
}

// tsPctFmt renders an already-rounded (1-decimal, from the Go side) percentage
// without a trailing ".0" — "20" not "20.0", but "12.3" stays.
function tsPctFmt(n) {
  const v = Math.abs(Number(n) || 0);
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

// tsDeltaBadge renders a stage's week-over-week growth chip. Contract (set by
// autocmo-core/truesight.go): has_prior=true means a prior-window value exists;
// prior=0 with value>0 means the stage is brand-new this period ("new"); a
// positive/negative delta_pct is the rounded % change. Arrow + color carries the
// direction so the magnitude reads clean without a redundant sign.
function tsDeltaBadge(stage) {
  if (!stage || !stage.has_prior) return '';
  const v = Number(stage.value) || 0;
  const prior = Number(stage.prior) || 0;
  if (prior === 0) {
    return v > 0 ? '<span class="ts-delta ts-delta-new">new</span>' : '';
  }
  const d = Number(stage.delta_pct) || 0;
  if (d > 0) return '<span class="ts-delta ts-delta-up" title="up vs the previous period">&#9650; ' + tsPctFmt(d) + '%</span>';
  if (d < 0) return '<span class="ts-delta ts-delta-down" title="down vs the previous period">&#9660; ' + tsPctFmt(d) + '%</span>';
  return '<span class="ts-delta ts-delta-flat" title="no change vs the previous period">no change</span>';
}

// truesightCompareLabel names the WoW comparison for whatever window is active
// (the funnel follows the revenue-bar window), mirroring truesightWindowLabel so
// "Last 3 months" pairs with "vs the previous 3 months". Always reads as
// current-period vs the immediately-preceding same-length period.
function truesightCompareLabel(days) {
  if (days <= 1) return 'vs yesterday';
  if (days === 7) return 'Week over week';
  if (days % 30 === 0) { const m = days / 30; return 'vs the previous ' + m + (m === 1 ? ' month' : ' months'); }
  return 'vs the previous ' + days + ' days';
}

// truesightGrowthHeader leads the funnel with the LEADING indicators — Reach
// (awareness) and Mindshare (visits) — because those climb before revenue does.
// It is the "here is how your brand is growing" story the funnel bars then back
// up stage-by-stage. Returns '' when no leading stage has a prior window yet
// (first-ever week, or a window too long for week-over-week).
function truesightGrowthHeader(stages, wowDays) {
  if (!Array.isArray(stages) || !wowDays) return '';
  const byKey = {};
  stages.forEach((s) => { if (s && s.key) byKey[s.key] = s; });
  const tiles = [
    { stage: byKey.awareness, label: 'Reach', sub: 'people who saw you' },
    { stage: byKey.visits, label: 'Mindshare', sub: 'came to your site' },
    { stage: byKey.joined_list, label: 'List Joins', sub: 'joined email/SMS list' },
    { stage: byKey.add_to_cart, label: 'Intent', sub: 'added to cart' },
    { stage: byKey.converted, label: 'Revenue', sub: 'bought' },
  ];
  const have = tiles.filter((t) => t.stage && t.stage.available && t.stage.has_prior);
  // Need at least one of the two LEADING indicators (reach/mindshare) to tell
  // the growth-before-revenue story; otherwise skip the header entirely.
  const hasLeading = have.some((t) => t.label === 'Reach' || t.label === 'Mindshare');
  if (!have.length || !hasLeading) return '';
  const title = truesightCompareLabel(wowDays);
  let h = '<div class="ts-growth">';
  h += '<div class="ts-growth-title">' + escapeHtml(title) + '</div>';
  h += '<div class="ts-growth-row">';
  have.forEach((t) => {
    h += '<div class="ts-growth-tile">' +
      '<div class="ts-growth-metric">' + escapeHtml(t.label) + '</div>' +
      '<div class="ts-growth-delta">' + tsDeltaBadge(t.stage) + '</div>' +
      '<div class="ts-growth-sub">' + escapeHtml(t.sub) + '</div>' +
      '</div>';
  });
  h += '</div>';
  h += '</div>';
  return h;
}

function renderTruesightFunnel(data) {
  const funnel = document.getElementById('truesight-funnel');
  if (!funnel) return;
  const stages = Array.isArray(data.stages) ? data.stages : [];
  const steps = Array.isArray(data.steps) ? data.steps : [];
  const stepByFrom = {};
  steps.forEach((s) => { if (s && s.from) stepByFrom[s.from] = s; });
  // Lead with the growth story (reach + mindshare WoW), then the funnel bars.
  let html = truesightGrowthHeader(stages, data.wow_days);
  // joined_list is a growth-header-only metric (WoW tile), not a funnel step —
  // list joins sit alongside the funnel, not inside the narrowing shape.
  const barStages = stages.filter((s) => s && s.key !== 'joined_list');
  barStages.forEach((stage, i) => {
    const avail = !!stage.available;
    // Fixed funnel-bar widths by stage position (TS_BAR_WIDTHS): always a clean
    // narrowing shape, matching the reviewed mockup. Deliberately NOT
    // data-proportional — a ~500:1 impressions->orders range would otherwise
    // collapse the lower stages into slivers. The big numbers + conversion %s
    // carry the exact values; the bar is just an at-a-glance funnel cue.
    const pct = avail ? TS_BAR_WIDTHS[Math.min(i, TS_BAR_WIDTHS.length - 1)] : 0;
    // stage.key lands in an HTML attribute; escapeHtml doesn't escape quotes,
    // so also neutralize them (defense-in-depth — keys are fixed today, but the
    // renderer must be safe regardless of payload source).
    const keyAttr = escapeHtml(stage.key || '').replace(/"/g, '&quot;');
    html += '<div class="ts-stage' + (avail ? '' : ' unavailable') + '" data-key="' + keyAttr + '">';
    html += '<div class="ts-stage-head"><span class="ts-stage-label">' + escapeHtml(stage.label || '') + '</span>';
    if (avail) {
      html += '<span class="ts-stage-num">' + tsNum(stage.value) + tsDeltaBadge(stage) + '</span>';
    } else {
      html += '<button class="ts-connect-inline" type="button">Connect</button>';
    }
    html += '</div>';
    if (avail) {
      // Funnel draw (item 5): bar starts at width:0 with its target in data-tw;
      // a rAF after innerHTML applies the real width so .ts-bar's width
      // transition draws the funnel out (see the requestAnimationFrame below).
      html += '<div class="ts-bar-track"><div class="ts-bar" style="width:0%" data-tw="' + pct.toFixed(1) + '"><span class="ts-bar-num">' + tsNum(stage.value) + '</span></div></div>';
      if (stage.source) html += '<div class="ts-stage-source">' + escapeHtml(stage.source) + '</div>';
    } else if (stage.note) {
      html += '<div class="ts-stage-source">' + escapeHtml(stage.note) + '</div>';
    }
    html += '</div>';
    const step = stepByFrom[stage.key];
    if (step && i < barStages.length - 1) {
      const pctTxt = (typeof step.pct === 'number') ? step.pct.toFixed(1) + '%' : '—';
      html += '<div class="ts-step"><span class="ts-step-pct">' + pctTxt + '</span>';
      if (step.soft) html += '<span class="ts-step-soft" title="These two stages come from different measurement sources, so this rate is directional.">directional</span>';
      html += '</div>';
    }
  });
  if (typeof data.revenue === 'number' && data.revenue > 0) {
    html += '<div class="ts-revenue">Revenue this period: <strong>' + formatMoney(data.revenue) + '</strong>' +
      (data.revenue_source ? ' <span style="opacity:.7">(' + escapeHtml(data.revenue_source) + ')</span>' : '') + '</div>';
  }
  // Honesty: when the upper-funnel stages fall back to ad pixels (Google
  // Analytics not connected), the visit / add-to-cart counts are ad-attributed
  // only — a sliver of true site-wide totals. Say so plainly and offer the fix,
  // so a low number reads as "connect GA4" rather than "the math is wrong".
  // Contract: the Go truesight aggregator (autocmo-core/truesight.go) sets
  // FunnelStage.Provider (json "provider") to "ads" on the visits + add_to_cart
  // stages ONLY when they fall back to ad-pixel events (GA4 not connected); a
  // GA4-sourced stage carries "ga4". So provider==='ads' on those two stages is
  // exactly the "thin data" signal. Verified against truesight.go (provider
  // values: ads | ga4 | shopify | stripe | triplewhale).
  const adAttributed = stages.some((s) => s && s.available && s.provider === 'ads' && (s.key === 'visits' || s.key === 'add_to_cart'));
  if (adAttributed) {
    html += '<div class="ts-note">Some stages show <strong>ad-attributed</strong> activity only. ' +
      '<button class="ts-connect-inline" type="button">Connect Google Analytics</button> for site-wide totals.</div>';
  }
  funnel.innerHTML = html;
  // Draw the funnel: apply each bar's target width on the next frame so the
  // width transition plays from 0 -> stage width.
  requestAnimationFrame(() => {
    funnel.querySelectorAll('.ts-bar[data-tw]').forEach((bar) => {
      bar.style.width = bar.getAttribute('data-tw') + '%';
    });
  });
  // Inline "Connect" buttons (for a missing stage) open the Magic panel.
  funnel.querySelectorAll('.ts-connect-inline').forEach((b) => {
    b.addEventListener('click', () => { closeTakeover(document.getElementById('truesight-panel')); document.getElementById('magic-btn')?.click(); });
  });
}

document.getElementById('truesight-btn')?.addEventListener('click', () => {
  closeOtherOverlays('truesight-panel');
  const panel = document.getElementById('truesight-panel');
  if (!panel) return;
  if (panel.classList.contains('hidden')) {
    openTakeover(panel);
    loadTruesightData();
    // a11y: move focus into the aria-modal takeover so keyboard/SR users land inside it.
    document.getElementById('truesight-close')?.focus();
  } else {
    closeTakeover(panel);
    document.getElementById('truesight-btn')?.focus();
  }
});

document.getElementById('truesight-close')?.addEventListener('click', () => {
  closeTakeover(document.getElementById('truesight-panel'));
  document.getElementById('truesight-btn')?.focus(); // a11y: restore focus to the opener
});

(function wireTruesightControls() {
  // Truesight has no window selector or refresh button of its own — it follows
  // the window picked in the revenue (perf) bar. When that window changes,
  // refresh Truesight if it's open, otherwise warm the cache so the next open
  // is instant. The setTimeout(0) defers past the perf-bar's own click handler
  // so the .active class is already updated when tsCurrentDays() reads it.
  document.querySelectorAll('.perf-period-btn').forEach((b) => {
    b.addEventListener('click', () => setTimeout(() => {
      const tp = document.getElementById('truesight-panel');
      if (tp && !tp.classList.contains('hidden')) loadTruesightData();
      else prefetchTruesight();
    }, 0));
  });
  // Warm the cache shortly after launch (once brands + the perf bar have
  // settled) so the very first open of Truesight is instant too.
  setTimeout(prefetchTruesight, 2500);
})();

// Esc closes the Truesight takeover.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const panel = document.getElementById('truesight-panel');
  if (panel && !panel.classList.contains('hidden')) {
    closeTakeover(panel);
    document.getElementById('truesight-btn')?.focus(); // a11y: restore focus to the opener
  }
});

document.getElementById('palantir-search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  loadPalantirFeed({ reset: true });
});

['palantir-format', 'palantir-live', 'palantir-order'].forEach((id) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('change', () => {
    const domain = ((document.getElementById('palantir-search') || {}).value || '').trim();
    if (domain) loadPalantirFeed({ reset: true });
  });
});

document.getElementById('palantir-detail-close').addEventListener('click', closePalantirDetail);
document.getElementById('palantir-detail-backdrop').addEventListener('click', closePalantirDetail);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const detail = document.getElementById('palantir-detail');
  if (detail && !detail.classList.contains('hidden')) {
    e.stopPropagation();
    closePalantirDetail();
  }
});

// Refresh button: only visible on the Live Ads tab. Click triggers a full
// platform sweep (Meta/TikTok/Google/Amazon/Reddit/LinkedIn) for the active
// brand — ads-live.json gets rewritten, then the panel auto-reloads via the
// live-ads-changed event.
(() => {
  const refreshBtn = document.getElementById('archive-refresh-btn');
  if (!refreshBtn) return;
  refreshBtn.style.display = 'none';

  // Progress feedback is conveyed entirely via the spinner + refresh button
  // aria-busy state. Inline status text was wrapping character-per-line in the
  // narrow (340px) Archive panel — spinner alone is cleaner. Failures surface
  // through the chat toast below.

  refreshBtn.addEventListener('click', async (e) => {
    e.preventDefault();
    if (refreshBtn.classList.contains('refreshing')) return;
    refreshBtn.classList.add('refreshing');
    refreshBtn.setAttribute('aria-busy', 'true');
    const brand = document.getElementById('brand-select')?.value || '';
    let ok = false;
    try {
      await merlin.refreshLiveAds(brand || null);
      ok = true;
    } catch (err) {
      console.warn('[archive] refresh failed', err);
    }
    refreshBtn.classList.remove('refreshing');
    refreshBtn.removeAttribute('aria-busy');
    if (!ok && typeof showCopyToast === 'function') {
      showCopyToast('Refresh failed — check connections');
    }
    // User explicitly clicked the refresh button — reset scroll to
    // top so freshly-pulled live ads are immediately visible.
    loadArchive({ resetScroll: true });
  });
  if (merlin.onLiveAdsChanged) {
    merlin.onLiveAdsChanged(() => {
      // Only reload if the Live Ads tab is currently showing. Other tabs
      // render generated content or swipes, which don't care about ads-live.
      const active = document.querySelector('.archive-filter.active')?.dataset.filter;
      if (active === 'live') loadArchive();
    });
  }
})();

function updateArchiveRefreshVisibility() {
  const btn = document.getElementById('archive-refresh-btn');
  if (!btn) return;
  const active = document.querySelector('.archive-filter.active')?.dataset.filter;
  btn.style.display = active === 'live' ? '' : 'none';
}

// Archive filter buttons — switching filters changes the content set,
// so reset scroll to the top (current scroll position is meaningless
// in the new tab's content).
document.querySelectorAll('.archive-filter').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.archive-filter').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    updateArchiveRefreshVisibility();
    loadArchive({ resetScroll: true });
  });
});

// Archive search (debounced) — narrowing the visible set with a search
// query changes the content; reset scroll so the user sees results
// from the top.
let _archiveSearchTimeout;
document.getElementById('archive-search').addEventListener('input', () => {
  clearTimeout(_archiveSearchTimeout);
  _archiveSearchTimeout = setTimeout(() => loadArchive({ resetScroll: true }), 300);
});

async function loadArchive(opts = {}) {
  // resetScroll=true scrolls to the top of the panel after the rebuild
  // (current-filter changed: filter button click, search input change,
  // explicit refresh button — the user expects a fresh starting point).
  // resetScroll=false (default) preserves whatever scrollTop the panel
  // had before the rebuild (auto-refresh paths: archive-changed
  // watcher, live-ads-changed event, bulk-flag completion, hidden→
  // visible MutationObserver) — the user was reading at some scroll
  // position and the rebuild was an INVISIBLE event from their POV.
  // Mismatching this in a new call site is a UX regression: pick by
  // asking "did the user explicitly ask for different content here?".
  const resetScroll = opts.resetScroll === true;
  const grid = document.getElementById('archive-grid');
  const empty = document.getElementById('archive-empty');
  const loading = document.getElementById('archive-loading');

  // REGRESSION GUARD (2026-05-11, archive-scroll-jumps-on-alt-tab):
  // Live user report: "When I have the archive sidebar open and alt-tab
  // away from the Merlin window, on return the scroll snaps back to
  // the TOP." Root cause: alt-tab pauses some FS watch events on
  // Windows/macOS; on focus regain the OS delivers queued events; the
  // results-watcher fires `archive-changed`; renderer's
  // onArchiveChanged handler debounces 200ms then calls loadArchive()
  // — which does `grid.innerHTML = ''` and rebuilds, destroying the
  // scroll position. The 2026-04-something comment on the handler
  // CLAIMS "refresh the panel without losing focus or scroll position"
  // but the implementation didn't honor that claim until this fix.
  //
  // Fix: capture scrollTop on the .archive-panel-scroll container
  // BEFORE the innerHTML wipe, then watch the grid via MutationObserver
  // and restore scrollTop after the FIRST batch of children is appended
  // (the new cards have measurable height) + a double rAF (style recalc
  // + layout pass). MutationObserver beats scheduling the restore at
  // the top of this async function because every typeFilter branch
  // appends cards on its OWN await timeline (swipes, live-ads,
  // generated-images, swipes-image, etc.) and many of them have early
  // returns — a top-of-function rAF would fire while the grid is still
  // empty (scrollHeight === clientHeight → max=0 → savedScrollTop
  // clamped to 0, defeating the fix). The observer fires the first
  // time content actually lands.
  //
  // 5-second timeout disconnects the observer for the empty-state
  // case (no cards ever land) so we don't leak an observer per filter
  // change.
  const scrollContainer = grid ? grid.closest('.archive-panel-scroll') : null;
  const savedScrollTop = scrollContainer ? scrollContainer.scrollTop : 0;

  // REGRESSION GUARD (2026-05-12, post-audit UX — archive-follow-new-content):
  // Capture whether the user is "near the bottom" of the archive
  // BEFORE the innerHTML wipe. If so, on reload we auto-scroll to
  // the new bottom rather than restoring the old scrollTop —
  // matches the Slack / iMessage / Messenger convention where a
  // user reading at the tail of a feed gets new content pushed
  // into view rather than missing it.
  //
  // Threshold = within 100px of the max scrollable position. Tight
  // enough that scroll-and-stop-mid-feed users don't get jumped
  // around; loose enough that "I'm at the bottom" feels reliable
  // even when scrollbar snap can leave a 1-2px gap.
  const FOLLOW_NEW_CONTENT_THRESHOLD_PX = 100;
  let userWasNearBottom = false;
  if (scrollContainer && !resetScroll) {
    const oldMax = Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight);
    userWasNearBottom = oldMax > 0 && (oldMax - savedScrollTop) <= FOLLOW_NEW_CONTENT_THRESHOLD_PX;
  }

  // ── Smooth auto-refresh reconcile (2026-07-23, archive-grid-flicker) ─────
  // The archive-changed / live-ads-changed watchers call loadArchive with
  // resetScroll=false. Pre-fix that still ran grid.innerHTML='' + a skeleton
  // strip + a full rebuild, so every existing thumbnail node was destroyed and
  // re-created. Re-created <img>s re-fire the load-gate shimmer, so the whole
  // grid appeared to "regenerate" every time a single new image landed. On
  // these invisible refreshes we reconcile instead: snapshot the current cards
  // by key, reuse the unchanged ones (a re-attached, already-loaded <img> does
  // not re-fetch or re-fire load, so no shimmer), and swap the grid contents
  // in ONE synchronous op below: no empty-grid frame, no skeleton flash, no
  // re-animation. Only new cards fade in. Deliberate loads (resetScroll=true:
  // filter / search / refresh button) keep the wipe+skeleton+stagger; a fresh
  // start is the right UX there. Only the default (generated-images) branch
  // reconciles; swipes/live always rebuild fresh.
  const earlyTypeFilter = document.querySelector('.archive-filter.active')?.dataset.filter || 'all';
  const canReconcile = !resetScroll
    && earlyTypeFilter !== 'swipes' && earlyTypeFilter !== 'live'
    && !!grid.querySelector('.archive-card[data-archive-key]');
  const prevArchiveCards = new Map();
  if (canReconcile) {
    for (const c of grid.querySelectorAll('.archive-card[data-archive-key]')) {
      prevArchiveCards.set(c.dataset.archiveKey, c);
    }
  }

  // Content-shaped loading: fill the loading strip with ~10 skeleton cards in
  // the same auto-fill grid as the real archive, so the panel reads as "tiles
  // incoming" instead of a bare "Loading…" line. Rendered in the dedicated
  // #archive-loading element (NOT #archive-grid) so the scroll-restore
  // MutationObserver on the grid never mistakes skeletons for real content.
  // Skipped on a reconcile so the user's current content stays on screen,
  // untouched, until the atomic swap replaces it.
  if (!canReconcile) {
    loading.style.display = 'grid';
    loading.style.gridTemplateColumns = 'repeat(auto-fill, minmax(160px, 1fr))';
    loading.style.gap = '10px';
    loading.innerHTML = Array.from({ length: 10 }, () => '<div class="skeleton-card"></div>').join('');
    grid.innerHTML = '';
  }
  empty.style.display = 'none';

  // Race guard: every call bumps a sequence token; async results from a
  // stale call (user rapidly switched tabs/brands) bail out instead of
  // appending cards into a grid that already belongs to a newer load.
  const mySeq = (window._archiveLoadSeq = (window._archiveLoadSeq || 0) + 1);
  const isStale = () => window._archiveLoadSeq !== mySeq;

  // Wire up the scroll-restore observer ONLY when:
  //   • The caller asked us to preserve (resetScroll === false), AND
  //   • There's something to restore (savedScrollTop > 0) OR the user
  //     was near the bottom (which we want to follow on reload), AND
  //   • We can locate the scroll container, AND
  //   • The MutationObserver API is available (always true in Chromium).
  // resetScroll=true short-circuits — the rebuild's natural innerHTML
  // wipe sends the panel to the top, exactly the desired UX for filter
  // / search / refresh-button paths.
  if (!resetScroll && !canReconcile && (savedScrollTop > 0 || userWasNearBottom) && scrollContainer && typeof MutationObserver === 'function') {
    let restored = false;
    const tryRestore = () => {
      if (restored) return;
      if (window._archiveLoadSeq !== mySeq) { restored = true; return; }
      // Wait one more frame for layout if scrollHeight hasn't grown
      // yet (cards added to DOM but not yet measured). After two
      // frames have already passed at the call site, this catches
      // the edge case of slow image-size resolution.
      const max = Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight);
      if (max <= 0) return; // still empty; keep observing
      // Follow-new-content: if the user was within 100px of the
      // bottom pre-reload, snap to the NEW bottom instead of
      // restoring the old scrollTop. Matches the Slack/iMessage
      // convention. Otherwise restore the saved position clamped
      // to the new max.
      scrollContainer.scrollTop = userWasNearBottom ? max : Math.min(savedScrollTop, max);
      restored = true;
      obs.disconnect();
    };
    const obs = new MutationObserver(() => {
      // Wait for layout: rAF flushes the style recalc; second rAF
      // ensures the new scrollHeight is observable.
      requestAnimationFrame(() => requestAnimationFrame(tryRestore));
    });
    obs.observe(grid, { childList: true });
    // Hard timeout — empty-state branch never appends, so the
    // observer would sit forever. 5s is comfortably longer than any
    // legitimate filter load on a populated archive.
    setTimeout(() => { if (!restored) obs.disconnect(); }, 5000);
  }

  const typeFilter = document.querySelector('.archive-filter.active')?.dataset.filter || 'all';
  const search = document.getElementById('archive-search').value.trim().toLowerCase();
  const activeBrandRaw = document.getElementById('brand-select')?.value || '';
  const brandLabel = activeBrandRaw ? activeBrandRaw.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : '';

  // Clear multi-select on tab switch
  window._archiveSelected = [];
  window._archiveItemsByKey = new Map();
  window._archiveVisibleItems = [];
  if (__archiveModel) __archiveModel.clear();
  const existingMerge = document.getElementById('merge-btn');
  if (existingMerge) existingMerge.style.display = 'none';

  if (typeFilter === 'swipes') {
    // Show competitor swipe files
    const brand = activeBrandRaw;
    loading.style.display = 'none';

    let swipes = [];
    try {
      swipes = await merlin.getSwipes(brand);
    } catch {}
    if (isStale()) return;

    // Client-side search filter — match brand, hook, or platform
    if (search) {
      swipes = swipes.filter(s => {
        const hay = `${s.brand || ''} ${s.hook || ''} ${s.platform || ''}`.toLowerCase();
        return hay.includes(search);
      });
    }

    if (!swipes || swipes.length === 0) {
      empty.querySelector('p').textContent = search ? 'No swipes match that search' : 'No swipes yet';
      empty.querySelector('.archive-empty-sub').textContent = search
        ? 'Try a different brand, hook, or platform name'
        : (brandLabel ? `Run a competitor scan for ${brandLabel} to collect ad swipes` : 'Run a competitor scan to collect ad swipes');
      empty.style.display = 'block';
      return;
    }

    swipes.forEach(swipe => {
      const card = document.createElement('div');
      card.className = 'archive-card swipe-card';
      card.dataset.path = swipe.path || '';
      card.dataset.id = swipe.id || '';
      // a11y: keyboard-activatable card (same pattern as the gallery cards).
      card.setAttribute('tabindex', '0');
      card.setAttribute('role', 'button');
      card.setAttribute('aria-label', `Competitor swipe from ${swipe.brand || 'Competitor'}`);
      const thumb = swipe.thumbnail ? `<img src="${escapeHtml(merlinUrl(swipe.thumbnail))}" alt="" loading="lazy">` : '<div class="archive-card-placeholder">✦</div>';
      card.innerHTML = `
        ${thumb}
        <div class="archive-card-info">
          <div class="archive-card-title">${escapeHtml(swipe.brand || 'Competitor')}</div>
          <div class="archive-card-meta">${escapeHtml(swipe.hook || '')} ${swipe.platform ? '· ' + escapeHtml(swipe.platform) : ''}</div>
        </div>
      `;
      // Click (or Enter/Space) to select for pairing
      card.addEventListener('click', () => toggleArchiveSelect(card, swipe));
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleArchiveSelect(card, swipe); }
      });
      grid.appendChild(card);
    });
    revealGrid(grid);

    // Show merge button if selections exist
    updateMergeButton();
    return;
  }

  if (typeFilter === 'live') {
    // Show live ads instead of archive items
    const activeBrand = activeBrandRaw || null;
    // Guard the IPC like the sibling branches (swipes/all): a rejected or hung
    // get-live-ads must not skip the `loading` clear (stuck spinner) or escape
    // as an unhandled rejection; fall back to an empty state. RSI 2026-06-22.
    let ads = [];
    try {
      ads = await merlin.getLiveAds(activeBrand);
    } catch (e) {
      console.warn('[archive] getLiveAds failed', e);
      ads = [];
    }
    if (isStale()) return;
    loading.style.display = 'none';

    // Client-side search filter — match product, ad name, brand, platform, or status
    if (search) {
      ads = (ads || []).filter(a => {
        const hay = `${a.product || ''} ${a.adName || ''} ${a.brand || ''} ${a.platform || ''} ${a.status || ''}`.toLowerCase();
        return hay.includes(search);
      });
    }

    if (!ads || ads.length === 0) {
      empty.querySelector('p').textContent = search ? 'No live ads match that search' : (brandLabel ? `No live ads cached for ${brandLabel}` : 'No live ads cached yet');
      empty.querySelector('.archive-empty-sub').textContent = search
        ? 'Try a different product, platform, or status'
        : 'Click ↻ to pull your current ads from Meta, TikTok, Google, Amazon, Reddit and LinkedIn';
      empty.style.display = 'block';
      return;
    }

    // Rank ads by decision-value so the Archive doesn't flood with dozens of
    // zero-impression shells. Order of priority:
    //   1. Paused ads stay visible but sink (so users see them last, not lost)
    //   2. Ads with spend > 0 sort by spend desc — these are the ones a CMO
    //      actually has to act on (kill/scale)
    //   3. Recently-updated ads come next
    //   4. Pure placeholder entries (zero impressions + zero spend) drop to
    //      the end and visually dim so they don't crowd the grid
    const adValue = (a) => {
      const spend = Number(a.spend) || 0;
      const imps = Number(a.impressions) || 0;
      const roas = Number(a.lastRoas) || 0;
      // Paused ads get a floor below any live ad so they sink — but still
      // within-group sorted by spend so high-spend paused ads surface first.
      const statusPenalty = a.status === 'paused' ? -1e9 : 0;
      // Strong signal: actual spend. Secondary: ROAS as a tiebreaker so two
      // equal-spend ads still surface the winner. Impressions as third-tier.
      return statusPenalty + spend * 1000 + roas * 100 + imps * 0.001;
    };
    ads = ads.slice().sort((a, b) => adValue(b) - adValue(a));

    // Group by campaignName so the Archive "Ads" tab reads like a Campaign
    // Manager dashboard, not a flat firehose — each Merlin campaign
    // (Testing / Scaling / Retargeting, or whatever the user named them on
    // the platform) gets its own header with ad-count + total spend. Ads
    // without a campaign label (legacy rows pre-2026-04-22, or non-Meta
    // platforms that don't yet populate the fields) fall into an
    // "Uncategorized" bucket that renders last. Headers only appear when
    // there are 2+ buckets so single-campaign / legacy-only brands stay
    // flat and uncluttered.
    //
    // The actual bucketing lives in archive-campaign-group.js so it can be
    // unit-tested from Node — we just consume `{ flatAds, showHeaders }`
    // plus a key function here and preserve the existing forEach shape.
    // Staleness chip — show "as of X ago" plus auto-trigger refresh when
    // the cached state is older than 4h. The user's complaint
    // "Anime is NOT live but is showing Live" maps to this case: the binary
    // last wrote ads-live.json hours ago and the platform-side status has
    // since changed. This chip + auto-refresh closes the freshness loop
    // without forcing the user to remember to click ↻.
    // REGRESSION GUARD (2026-05-03, archive-stale-live-status incident):
    // the auto-refresh fires at most once per panel population to avoid
    // a refresh storm; the chip still surfaces the relative age so the
    // user can see when the last sync ran.
    try {
      const STALE_THRESHOLD_MS = 4 * 60 * 60 * 1000; // 4 hours
      const newestUpdatedAt = ads.reduce((max, a) => {
        const t = Date.parse(a.updatedAt || a.publishedAt || 0) || 0;
        return t > max ? t : max;
      }, 0);
      const ageMs = newestUpdatedAt > 0 ? Date.now() - newestUpdatedAt : 0;
      if (newestUpdatedAt > 0) {
        const chip = document.createElement('div');
        chip.className = 'archive-staleness-chip';
        const isStale = ageMs > STALE_THRESHOLD_MS;
        if (isStale) chip.classList.add('archive-staleness-chip-stale');
        chip.textContent = `Live ad data: ${timeAgo(newestUpdatedAt)}` + (isStale ? ' — refreshing…' : '');
        grid.appendChild(chip);
        if (isStale && !window.__merlinAutoRefreshFiredFor) {
          window.__merlinAutoRefreshFiredFor = newestUpdatedAt;
          // Auto-refresh, then resolve the chip when the call settles:
          // success flips it to a fresh timestamp, failure keeps the
          // saved-data framing. No grid auto-redraw (the call can take
          // 5-15s and the user may be reading current data), but the
          // chip must never say "refreshing" forever.
          (async () => {
            let refreshed = false;
            try {
              await merlin.refreshLiveAds(activeBrand || null);
              refreshed = true;
            } catch {}
            if (!chip.isConnected) return;
            if (refreshed) {
              chip.textContent = 'Live ad data: refreshed just now';
              chip.classList.remove('archive-staleness-chip-stale');
            } else {
              chip.textContent = `Live ad data: couldn't refresh, showing saved data (${timeAgo(newestUpdatedAt)})`;
            }
          })();
        }
      }
    } catch {}

    const MerlinArchiveCampaignGroup = window.MerlinArchiveCampaignGroup;
    const { groups: campaignGroups, flatAds, showHeaders: showCampaignHeaders } =
      MerlinArchiveCampaignGroup.groupLiveAdsByCampaign(ads);
    // makeAdCampaignKey is THE key construction for a single ad; re-using it
    // here (instead of re-implementing the platform+name rule inline) means a
    // future tweak in the library — name normalization, platform aliasing,
    // whatever — can never silently diverge from the header bucketing. If
    // renderer.js and groupLiveAdsByCampaign disagree on an ad's key, the
    // card renders under the wrong (or no) header and we silently mis-group.
    const { makeAdCampaignKey } = MerlinArchiveCampaignGroup;
    const groupByKey = new Map(campaignGroups.map(g => [g.key, g]));
    ads = flatAds;
    let currentGroupKey = null;
    const fmtGroupSpend = (n) => formatMoney(n); // shared money dialect

    ads.forEach(ad => {
      if (showCampaignHeaders) {
        const key = makeAdCampaignKey(ad);
        if (key !== currentGroupKey) {
          const g = groupByKey.get(key);
          const header = document.createElement('div');
          header.className = 'archive-campaign-header';
          const label = g.name || 'Uncategorized';
          const count = g.ads.length;
          const spend = g.totalSpend;
          // Platform strings are system-controlled today ("meta", "tiktok",
          // …) but we escape BOTH the class-attribute and text-content uses
          // so a future API-derived or brand-derived platform string can't
          // inject class- or attribute-breakout markup into the header's
          // innerHTML assignment.
          const platformBadge = g.platform
            ? `<span class="platform-badge platform-${g.platform.toLowerCase().replace(/[^a-z0-9]/g, '')}">${escapeHtml(g.platform)}</span>`
            : '';
          const spendChip = spend > 0 ? ` · ${fmtGroupSpend(spend)}` : '';
          header.innerHTML = `
            <span class="archive-campaign-name" title="${escapeHtml(label)}">${escapeHtml(label)}</span>
            ${platformBadge}
            <span class="archive-campaign-meta">${count} ad${count === 1 ? '' : 's'}${spendChip}</span>
          `;
          grid.appendChild(header);
          currentGroupKey = key;
        }
      }

      const card = document.createElement('div');
      card.className = 'archive-card';

      const statusClass = ad.status === 'live' ? 'status-live' : ad.status === 'paused' ? 'status-paused' : 'status-pending';
      const statusText = ad.status === 'live' ? '● Live' : ad.status === 'paused' ? '○ Paused' : '◐ Pending';
      // a11y: keyboard-activatable card (same pattern as the gallery cards).
      card.setAttribute('tabindex', '0');
      card.setAttribute('role', 'button');
      card.setAttribute('aria-label', `${ad.name || 'Ad'}, ${ad.platform || ''}, ${ad.status || ''}`.replace(/, $/, ''));
      const budgetText = ad.budget ? `${formatMoney(ad.budget)}/day` : '';

      // Format KPIs defensively — insights may not have run yet for a new ad
      const fmtMoney = (n) => formatMoney(n); // shared money dialect
      const fmtInt = (n) => n >= 1000 ? `${(n/1000).toFixed(1)}K` : `${Math.round(n)}`;
      const roas = Number(ad.lastRoas) || 0;
      const spend = Number(ad.spend) || 0;
      const impressions = Number(ad.impressions) || 0;
      const ctr = Number(ad.ctr) || 0;
      const cpa = Number(ad.cpa) || 0;
      const hasMetrics = spend > 0 || impressions > 0;
      // A card is "dormant" (visually de-emphasized) only when there are no
      // metrics AND no image to show. Either a local creative path OR a remote
      // platform thumbnail counts as "has a visual", so externally-run Meta
      // ads with live impressions now render at full opacity.
      const hasThumb = !!(ad.creativePath || ad.creativeUrl);
      const isDormant = !hasMetrics && !hasThumb;

      // ROAS coloring: green >= 2x, amber 1-2x, red < 1x, dim for no data
      let roasClass = 'kpi-dim';
      if (roas >= 2) roasClass = 'kpi-good';
      else if (roas >= 1) roasClass = 'kpi-warn';
      else if (roas > 0) roasClass = 'kpi-bad';

      // Dim the whole card if it's a pure placeholder — still visible but
      // clearly deprioritized so users don't mistake it for a live winner.
      if (isDormant) card.classList.add('archive-card-dormant');

      // Prefer local creativePath (ads pushed through Merlin) since it's
      // permanent; fall back to creativeUrl (Meta CDN thumbnail) for ads the
      // user launched outside Merlin — those URLs are signed and expire in
      // ~24h but get re-fetched on every insights refresh.
      // Thumb and info render in a single innerHTML pass below so the image
      // element's error/load handlers (bound after insertion) survive — an
      // earlier "card.innerHTML = img; card.innerHTML += info" sequence
      // destroyed the img element during the += reparse and silently
      // discarded the fallback handlers, leaving broken CDN URLs to paint as
      // the browser's default broken-image glyph.
      const platformName = escapeHtml(ad.platform || '');
      const placeholderHTML = `<div class="archive-card-thumb archive-card-thumb-placeholder">
          <div class="placeholder-mark" aria-hidden="true">✦</div>
          ${platformName ? `<div class="placeholder-platform-chip">${platformName}</div>` : ''}
        </div>`;
      const altText = escapeHtml(ad.adName || ad.product || 'Ad creative');
      let thumbHtml;
      // decoding="async" lets the browser decode bitmaps off the main
      // thread, eliminating the per-tile decode-then-paint stall that
      // shows up as scroll jank with 50+ archive cards. loading="lazy"
      // stays — IntersectionObserver is correct for grids; the agent's
      // earlier suggestion to switch to eager would force every tile
      // to fetch immediately. (image-browse-perf incident, 2026-05-03)
      if (ad.creativePath) {
        // liveAdCreativeSrc (NOT bare merlinUrl) — brand-qualifies + normalizes
        // the Windows backslash path so the merlin:// allowlist accepts it.
        // data-fallback-src carries the Meta CDN URL so a missing/corrupt cache
        // file degrades to the remote thumbnail before the sparkle placeholder.
        const fallbackAttr = ad.creativeUrl ? ` data-fallback-src="${escapeHtml(ad.creativeUrl)}"` : '';
        thumbHtml = `<img class="archive-card-thumb" src="${escapeHtml(liveAdCreativeSrc(ad))}"${fallbackAttr} alt="${altText}" loading="lazy" decoding="async">`;
      } else if (ad.creativeUrl) {
        thumbHtml = `<img class="archive-card-thumb" src="${escapeHtml(ad.creativeUrl)}" alt="${altText}" loading="lazy" decoding="async" referrerpolicy="no-referrer">`;
      } else {
        thumbHtml = placeholderHTML;
      }

      const brandLabel = ad.brand ? ad.brand.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : '';
      const displayTitle = ad.adName || ad.product || ad.platform || 'Ad';

      // KPI strip — show only what we actually have. Avoids "Collecting..."
      // soup that made every card look identical.
      const kpiChips = [];
      if (roas > 0) {
        kpiChips.push(`<span class="kpi-chip ${roasClass}" data-tip="Return on ad spend — revenue ÷ spend" data-tip-pos="top">${roas.toFixed(2)}x ROAS</span>`);
      }
      if (spend > 0) {
        kpiChips.push(`<span class="kpi-chip" data-tip="Total spend this window" data-tip-pos="top">${fmtMoney(spend)}</span>`);
      }
      if (ctr > 0) {
        const ctrClass = ctr >= 2 ? 'kpi-good' : ctr >= 1 ? 'kpi-warn' : 'kpi-bad';
        kpiChips.push(`<span class="kpi-chip ${ctrClass}" data-tip="Click-through rate — clicks ÷ impressions" data-tip-pos="top">${ctr.toFixed(2)}% CTR</span>`);
      }
      if (cpa > 0) {
        kpiChips.push(`<span class="kpi-chip" data-tip="Cost per acquisition" data-tip-pos="top">${fmtMoney(cpa)} CPA</span>`);
      }
      if (impressions > 0) {
        kpiChips.push(`<span class="kpi-chip kpi-dim" data-tip="Impressions this window" data-tip-pos="top">${fmtInt(impressions)} imp</span>`);
      }

      const infoHtml = `
        <div class="archive-card-info">
          <div class="archive-card-title" title="${escapeHtml(displayTitle)}">${escapeHtml(displayTitle)}</div>
          <div class="archive-card-meta">
            <span class="archive-card-badge ${statusClass}">${statusText}</span>
            <span class="platform-badge platform-${(ad.platform || '').toLowerCase().replace(/[^a-z0-9]/g, '')}">${escapeHtml(ad.platform || '')}</span>
            ${budgetText ? `<span>${budgetText}</span>` : ''}
          </div>
          ${kpiChips.length ? `<div class="archive-card-kpis">${kpiChips.join('')}</div>` :
            hasMetrics ? '' : `<div class="archive-card-meta archive-card-hint">0 impressions</div>`}
          ${brandLabel ? `<div class="archive-card-meta archive-card-brand">${escapeHtml(brandLabel)}</div>` : ''}
        </div>`;

      card.innerHTML = thumbHtml + infoHtml;

      // Bind error/load fallbacks AFTER the final innerHTML is parsed — an
      // earlier "innerHTML = img; innerHTML += info" sequence tore down the
      // img element during the += reparse and silently discarded these
      // handlers, which is why expired Meta CDN URLs were painting as the
      // browser's default broken-image glyph instead of our placeholder.
      // outerHTML replacement scopes the fallback to the thumb, leaving the
      // KPI strip + brand label untouched.
      //
      // REGRESSION GUARD (2026-04-20, archive-thumb-fix incident):
      // Do NOT gate the swap on naturalWidth — an earlier guard swapped any
      // image < 80px to the sparkle placeholder to hide Meta's generic DPA
      // silhouette, but Meta's `thumbnail_url` for LEGITIMATE image/video
      // creatives is also 64x64, so every externally-run ad in the Archive
      // rendered as a sparkle even though creativeUrl was populated. CSS
      // (`object-fit: cover`, `aspect-ratio: 1`) upscales small thumbnails
      // cleanly; DPA silhouettes upscale too but that's a far smaller UX hit
      // than hiding every real creative. Keep ONLY the error handler — it's
      // the reliable signal for expired/404 CDN URLs.
      //
      // REGRESSION GUARD (2026-05-03, archive-tiles-not-clickable incident):
      // Pre-fix the card had `if (isStaticCard) return;` in the click
      // handler so any tile rendering the sparkle placeholder was a dead
      // pixel — the comment above (now relocated) said "must NOT be
      // clickable" because clicking opened a broken-image preview modal,
      // but the user-facing failure mode was worse: no click meant no way
      // to inspect the metrics for ads whose Meta CDN URL had expired or
      // whose insights run hadn't yet cached creativePath. Fix: every
      // tile is always clickable; clicks on cards without a renderable
      // creative open the same preview modal in `noThumbnail` mode which
      // surfaces the metrics panel and a "↻ Refresh thumbnail" action
      // that re-runs refreshLiveAds for that brand to re-fetch the
      // creativeUrl from Meta. The .archive-card-static class still
      // applies for visual styling (subtle dim) but no longer gates
      // pointer events or click handlers.
      let isStaticCard = !ad.creativePath && !ad.creativeUrl;
      const thumbImg = card.querySelector('img.archive-card-thumb');
      if (thumbImg) {
        // Two-stage fallback (2026-07-02): local cache file missing/corrupt →
        // retry once with the Meta CDN URL (data-fallback-src) → then the
        // sparkle placeholder. Not {once:true} — the CDN retry needs a second
        // error event to reach the placeholder.
        let triedFallback = false;
        thumbImg.addEventListener('error', () => {
          const fb = thumbImg.dataset ? thumbImg.dataset.fallbackSrc : '';
          if (fb && !triedFallback) {
            triedFallback = true;
            thumbImg.referrerPolicy = 'no-referrer';
            thumbImg.src = fb;
            return;
          }
          thumbImg.outerHTML = placeholderHTML;
          isStaticCard = true;
          card.classList.add('archive-card-static');
        });
      }
      if (isStaticCard) card.classList.add('archive-card-static');

      // Left click: preview the creative. Prefer local path over remote URL.
      // When neither path nor URL is available (sparkle placeholder), open
      // the preview in `noThumbnail` mode so the user sees metrics +
      // refresh action instead of a dead-pixel tile.
      const openLiveAdPreview = () => {
        // liveAdCreativeSrc, not raw creativePath — the preview modal hits the
        // same merlin:// allowlist as the card thumb (archive-blank-thumbs).
        const previewSrc = liveAdCreativeSrc(ad);
        if (previewSrc) {
          openArchivePreview({
            type: 'image',
            thumbnail: previewSrc,
            folder: '',
            files: [],
            ad,
          });
        } else {
          openArchivePreview({
            type: 'image',
            thumbnail: '',
            folder: '',
            files: [],
            ad,
            noThumbnail: true,
          });
        }
      };
      card.addEventListener('click', openLiveAdPreview);
      // a11y: Enter/Space activate, same as the gallery cards.
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openLiveAdPreview(); }
      });

      // Right click: context menu with Pause option
      card.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        // Remove any existing context menu
        document.querySelectorAll('.merlin-context-menu').forEach(m => m.remove());

        const menu = document.createElement('div');
        menu.className = 'merlin-context-menu';
        // Clamp to viewport
        requestAnimationFrame(() => {
          const mw = menu.offsetWidth || 180;
          const mh = menu.offsetHeight || 200;
          menu.style.left = Math.min(e.clientX, window.innerWidth - mw - 8) + 'px';
          menu.style.top = Math.min(e.clientY, window.innerHeight - mh - 8) + 'px';
        });
        menu.style.left = e.clientX + 'px';
        menu.style.top = e.clientY + 'px';

        // Map a platform name to the Go binary's kill action. When we can't
        // match (new platform, typo, or missing `platform` field) we fall
        // back to a natural-language instruction — Claude can still route
        // it, but we prefer naming the exact action when we know it.
        const killActionByPlatform = {
          meta: 'meta-kill',
          facebook: 'meta-kill',
          instagram: 'meta-kill',
          tiktok: 'tiktok-kill',
          google: 'google-ads-kill',
          'google ads': 'google-ads-kill',
          amazon: 'amazon-ads-kill',
          'amazon ads': 'amazon-ads-kill',
          reddit: 'reddit-kill',
          linkedin: 'linkedin-kill',
        };
        const platformKey = (ad.platform || '').toLowerCase().trim();
        const killAction = killActionByPlatform[platformKey] || '';

        if (ad.status === 'live') {
          const pauseItem = document.createElement('div');
          pauseItem.className = 'context-menu-item';
          pauseItem.textContent = '⏸ Pause this ad';
          pauseItem.addEventListener('click', () => {
            menu.remove();
            document.querySelectorAll('.context-submenu').forEach(s => s.remove());
            hideSidebarPanel('archive');
            // Vertical-aware fallback: when the ad has no resolvable "product"
            // (typical for SaaS/games/creator/services) use the vertical's
            // offeringNoun (plan/title/course/service) so the user bubble
            // and LLM prompt read naturally instead of saying "ad" twice.
            const label = ad.product || currentVerticalProfile.offeringNoun || 'ad';
            addUserBubble(`Pause ${label} on ${ad.platform}`);
            beginAgentTurn('archive-pause-ad');
            const killHint = killAction
              ? `Use ${killAction} with adId "${ad.adId}".`
              : `Use the appropriate pause action for ${ad.platform} with adId "${ad.adId}".`;
            merlin.sendMessage(`Pause the ad "${label}" on ${ad.platform} (Ad ID: ${ad.adId}). ${killHint}`);
          });
          menu.appendChild(pauseItem);
        }

        if (ad.status === 'paused') {
          const resumeItem = document.createElement('div');
          resumeItem.className = 'context-menu-item';
          resumeItem.textContent = '▶ Resume this ad';
          resumeItem.addEventListener('click', () => {
            menu.remove();
            document.querySelectorAll('.context-submenu').forEach(s => s.remove());
            hideSidebarPanel('archive');
            const label = ad.product || currentVerticalProfile.offeringNoun || 'ad';
            addUserBubble(`Resume ${label} on ${ad.platform}`);
            beginAgentTurn('archive-resume-ad');
            merlin.sendMessage(`Resume the paused ad "${label}" on ${ad.platform} (Ad ID: ${ad.adId}). Re-enable it at the same budget using the appropriate resume/update action for ${ad.platform}.`);
          });
          menu.appendChild(resumeItem);
        }

        // Cross-platform duplicate submenu
        if (ad.status === 'live') {
          const platforms = ['Meta', 'TikTok', 'Google', 'Amazon'].filter(p => p.toLowerCase() !== ad.platform?.toLowerCase());
          const copyItem = document.createElement('div');
          copyItem.className = 'context-menu-item';
          copyItem.textContent = '🚀 Copy to…';
          copyItem.style.position = 'relative';
          // Track the current submenu on the copy item so mouseleave, menu
          // close, and option-click all have a single source of truth to
          // remove from the document body. Before this, submenus leaked
          // after Copy→option clicks (menu removed, submenu orphaned).
          const removeSubmenu = () => {
            if (copyItem._submenu) {
              try { copyItem._submenu.remove(); } catch {}
              copyItem._submenu = null;
            }
          };
          copyItem.addEventListener('mouseenter', () => {
            if (copyItem._submenu) return;
            const sub = document.createElement('div');
            sub.className = 'context-submenu';
            copyItem._submenu = sub;
            const positionSub = () => {
              const r = copyItem.getBoundingClientRect();
              const sw = sub.offsetWidth || 140;
              const sh = sub.offsetHeight || 200;
              let left = r.right + 4;
              if (left + sw > window.innerWidth) left = r.left - sw - 4;
              let top = r.top;
              if (top + sh > window.innerHeight) top = window.innerHeight - sh - 4;
              sub.style.left = Math.max(4, left) + 'px';
              sub.style.top = Math.max(4, top) + 'px';
            };
            const closeAll = () => { removeSubmenu(); menu.remove(); };
            // "All" option at top
            const allOpt = document.createElement('div');
            allOpt.className = 'context-menu-item';
            allOpt.textContent = 'All platforms';
            allOpt.addEventListener('click', () => {
              closeAll();
              addUserBubble(`Copy "${ad.product}" ad to all platforms`);
              beginAgentTurn('archive-copy-all');
              merlin.sendMessage(`Duplicate the winning ad "${ad.product}" (Ad ID: ${ad.adId}, platform: ${ad.platform}) to ALL other connected platforms. Use the same creative and budget. Report what was created.`);
            });
            sub.appendChild(allOpt);
            platforms.forEach(p => {
              const opt = document.createElement('div');
              opt.className = 'context-menu-item';
              opt.textContent = p;
              opt.addEventListener('click', () => {
                closeAll();
                addUserBubble(`Copy "${ad.product}" ad to ${p}`);
                beginAgentTurn('archive-copy-platform');
                merlin.sendMessage(`Duplicate the winning ad "${ad.product}" (Ad ID: ${ad.adId}, platform: ${ad.platform}) to ${p}. Use the same creative and budget.`);
              });
              sub.appendChild(opt);
            });
            document.body.appendChild(sub);
            requestAnimationFrame(positionSub);
          });
          // Hide the submenu when the pointer leaves BOTH the copy row
          // and the submenu itself — use relatedTarget so moving INTO
          // the submenu does not trigger a close.
          copyItem.addEventListener('mouseleave', (ev) => {
            const next = ev.relatedTarget;
            if (next && copyItem._submenu && copyItem._submenu.contains(next)) return;
            removeSubmenu();
          });
          menu.appendChild(copyItem);
        }

        const detailsItem = document.createElement('div');
        detailsItem.className = 'context-menu-item';
        detailsItem.textContent = '📋 View details';
        detailsItem.addEventListener('click', () => {
          menu.remove();
          document.querySelectorAll('.context-submenu').forEach(s => s.remove());
          const src = liveAdCreativeSrc(ad);
          if (src) openArchivePreview({ type: 'image', thumbnail: src, folder: '', files: [] });
        });
        menu.appendChild(detailsItem);

        document.body.appendChild(menu);
        // Close on click outside (or Escape)
        setTimeout(() => {
          const cleanup = () => {
            try { menu.remove(); } catch {}
            document.querySelectorAll('.context-submenu').forEach(s => s.remove());
            document.removeEventListener('click', dismiss);
            document.removeEventListener('contextmenu', dismiss);
            document.removeEventListener('keydown', escDismiss);
          };
          const dismiss = (ev) => {
            if (!menu.contains(ev.target) && !ev.target.closest('.context-submenu')) {
              cleanup();
            }
          };
          const escDismiss = (ev) => {
            if (ev.key === 'Escape') cleanup();
          };
          document.addEventListener('click', dismiss);
          document.addEventListener('contextmenu', dismiss);
          document.addEventListener('keydown', escDismiss);
        }, 10);
      });

      grid.appendChild(card);
    });
    revealGrid(grid);
    // Wire the load gate on this render path too — Live Ads grid uses the
    // same archive-card-thumb class as the regular archive list.
    wireArchiveThumbLoadGate(grid);
    return;
  }

  try {
    const items = await merlin.getArchiveItems({
      type: typeFilter === 'all' ? '' : typeFilter,
      search,
      brand: activeBrandRaw,
    });
    if (isStale()) return;
    loading.style.display = 'none';

    if (!items || items.length === 0) {
      // Reconcile path skipped the up-front wipe, so clear the stale cards now
      // that we know the filtered set is empty (e.g. the last item was deleted).
      if (canReconcile) grid.innerHTML = '';
      const p = empty.querySelector('p');
      const sub = empty.querySelector('.archive-empty-sub');
      if (search) {
        if (p) p.textContent = 'Nothing matches that search';
        if (sub) sub.textContent = 'Try a different product, brand, or model name';
      } else if (brandLabel) {
        if (p) p.textContent = `No ${typeFilter === 'all' ? 'creatives' : typeFilter + 's'} for ${brandLabel} yet`;
        if (sub) sub.textContent = `Generate an image or video for ${brandLabel} to see it here`;
      } else {
        if (p) p.textContent = 'Nothing here yet';
        if (sub) sub.textContent = 'Generated images and videos will appear here';
      }
      empty.style.display = 'block';
      return;
    }

    // Populate the visible-items list so the shared viewer can swipe/arrow
    // through the entire filtered set, not just one card at a time. Order
    // matches what the user sees on screen, top-to-bottom.
    window._archiveVisibleItems = items.slice();
    let lastDate = '';
    const orderedKeys = [];

    // RSI-archive-perf iter 1, fix 1-4: chunked render via DocumentFragment +
    // requestIdleCallback. Pre-fix, items.forEach(... grid.appendChild ...)
    // synchronously appended every card before returning control to the
    // event loop. On a 5000-asset brand that's a 200-500ms blocked frame
    // and a textbook first-paint stall. The chunked shape:
    //   1. First INITIAL_VISIBLE_ARCHIVE_CARDS land synchronously into a
    //      DocumentFragment (one reflow on parent append, not N).
    //   2. Remaining items render in ARCHIVE_CHUNK_SIZE batches scheduled
    //      via requestIdleCallback (fallback: 16ms setTimeout) so each
    //      chunk fits in a single frame budget.
    //   3. The existing isStale() race guard short-circuits idle callbacks
    //      that belong to a stale loadArchive (user switched brand mid-
    //      render) — no orphaned cards land in the new grid.
    // Behavior unchanged: every item still renders, every key still tracked,
    // the viewer can still swipe across the full filtered set. The user
    // just sees the first 300 instantly instead of waiting for all 5000.
    //
    // REGRESSION GUARD (2026-05-13, rsi-archive-perf iter 1):
    //   • _archiveVisibleItems still holds the COMPLETE list above so the
    //     viewer's prev/next logic doesn't truncate at 300.
    //   • observeLazyVideos + wireArchiveThumbLoadGate fire after EACH
    //     chunk so newly-appended cards get observers wired (videos that
    //     come into view during scroll mid-build must still lazy-load).
    //   • syncOrder also fires per chunk so the archive-selection model
    //     stays consistent with the DOM order at every point.
    const INITIAL_VISIBLE_ARCHIVE_CARDS = 300;
    const ARCHIVE_CHUNK_SIZE = 200;
    const appendItem = (item, container) => {
      const d = new Date(item.timestamp);
      const dateStr = formatArchiveDate(d);
      if (dateStr !== lastDate) {
        const header = document.createElement('div');
        header.className = 'archive-date-header';
        header.textContent = dateStr;
        container.appendChild(header);
        lastDate = dateStr;
      }
      // Reuse the existing DOM node when this exact item is already on screen
      // (invisible-refresh reconcile). Re-attaching its already-loaded <img>
      // keeps the thumbnail painted, no shimmer, no flicker. prevArchiveCards
      // is empty on deliberate loads, so this transparently falls back to a
      // fresh card there. reuseKey uses the item-only key (folder/path/id) to
      // match the data-archive-key stamped on the prior render; loose items
      // (no such key) simply always rebuild.
      const reuseKey = __archiveCardKey(item, null);
      let card = reuseKey ? prevArchiveCards.get(reuseKey) : null;
      if (card) {
        prevArchiveCards.delete(reuseKey);
        // Strip any prior entrance animation: CSS animations restart when a
        // node is re-inserted into the document, so a leftover reveal-item
        // would replay fadeUp on the reused card and re-introduce the flicker.
        card.classList.remove('reveal-item');
        card.style.removeProperty('animation-delay');
      } else {
        card = createArchiveCard(item);
        // On a reconcile, only genuinely new cards animate in (a gentle fade,
        // no stagger) so new images "push in" while existing tiles hold still.
        if (canReconcile) card.classList.add('reveal-item');
      }
      container.appendChild(card);
      const key = __archiveCardKey(item, card);
      if (key) {
        card.dataset.archiveKey = key; // stamp so the next reconcile can reuse
        window._archiveItemsByKey.set(key, { card, item });
        orderedKeys.push(key);
      }
    };

    // Synchronous first chunk.
    const firstChunkEnd = Math.min(items.length, INITIAL_VISIBLE_ARCHIVE_CARDS);
    const initialFrag = document.createDocumentFragment();
    for (let i = 0; i < firstChunkEnd; i++) appendItem(items[i], initialFrag);
    if (canReconcile) {
      // Atomic swap: reused nodes move grid→frag→grid within one synchronous
      // op, so they never leave the render tree for a paint (no empty frame,
      // no flicker). No revealGrid stagger: reused cards must not re-animate;
      // new cards already carry their own reveal-item from appendItem. Preserve
      // the exact scroll position across the swap.
      const keepScroll = scrollContainer ? scrollContainer.scrollTop : 0;
      grid.replaceChildren(initialFrag);
      if (scrollContainer) scrollContainer.scrollTop = keepScroll;
    } else {
      // Staggered arrival for the first batch only (tail chunks append silently
      // so already-visible cards never re-animate). reveal-item is a pure add-on
      // (class + inline animation-delay); it doesn't touch card structure or the
      // lazy-load / selection wiring below.
      revealGrid(initialFrag);
      grid.appendChild(initialFrag);
    }
    if (__archiveModel) __archiveModel.syncOrder(orderedKeys);
    observeLazyVideos(grid);
    wireArchiveThumbLoadGate(grid);

    // Idle-time tail. If everything fit in the first chunk we're done.
    if (firstChunkEnd < items.length) {
      let cursor = firstChunkEnd;
      const scheduleNext = (fn) => {
        if (typeof requestIdleCallback === 'function') {
          requestIdleCallback(fn, { timeout: 500 });
        } else {
          setTimeout(fn, 16);
        }
      };
      const renderNextChunk = () => {
        if (isStale()) return; // stale load — drop the rest, don't append into the wrong grid
        const chunkEnd = Math.min(items.length, cursor + ARCHIVE_CHUNK_SIZE);
        const frag = document.createDocumentFragment();
        for (let i = cursor; i < chunkEnd; i++) appendItem(items[i], frag);
        grid.appendChild(frag);
        cursor = chunkEnd;
        if (__archiveModel) __archiveModel.syncOrder(orderedKeys);
        observeLazyVideos(grid);
        wireArchiveThumbLoadGate(grid);
        if (cursor < items.length) scheduleNext(renderNextChunk);
      };
      scheduleNext(renderNextChunk);
    }
  } catch (err) {
    console.warn('[archive]', err);
    if (isStale()) return;
    loading.style.display = 'none';
    empty.style.display = 'block';
  }
}

function formatArchiveDate(d) {
  const now = new Date();
  const todayStart = new Date(now); todayStart.setHours(0, 0, 0, 0);
  const yesterdayStart = new Date(todayStart); yesterdayStart.setDate(yesterdayStart.getDate() - 1);
  const weekAgo = new Date(todayStart); weekAgo.setDate(weekAgo.getDate() - 6);

  if (d >= todayStart) return 'Today';
  if (d >= yesterdayStart) return 'Yesterday';
  if (d >= weekAgo) return d.toLocaleDateString('en-US', { weekday: 'long' });
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

// Human-readable model label for the Archive card subtitle.
// Examples: "fal/banana-pro-edit" → "Banana Pro Edit",
// "fal/seedance-2 (image-to-video)" → "Seedance 2",
// "heygen/video-agent" → "Video Agent", "arcads" → "Arcads".
// Takes the segment after the last '/' (model name, vendor-implicit), strips
// the trailing `(qualifier)` that the Go binary appends, humanizes hyphens,
// and preserves version tokens (v2, v4.5) + pure-digit tokens as-is.
function prettyModelName(model) {
  if (!model || typeof model !== 'string') return '';
  let s = model.replace(/\s*\([^)]*\)\s*$/, '').trim();
  if (!s) return '';
  const slash = s.lastIndexOf('/');
  if (slash >= 0) s = s.slice(slash + 1);
  s = s.replace(/[-_]+/g, ' ').trim();
  if (!s) return '';
  return s.split(/\s+/).map(w => {
    if (/^v\d+(\.\d+)*$/i.test(w)) return w.toLowerCase();
    if (/^\d+$/.test(w)) return w;
    if (/^(ii|iii|iv|vi|vii|viii|ix|xi|xii)$/i.test(w)) return w.toUpperCase();
    if (/^(hd|4k|8k|uhd|ai|hq|api|sdk|xl)$/i.test(w)) return w.toUpperCase();
    return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  }).join(' ');
}

function createArchiveCard(item) {
  const card = document.createElement('div');
  card.className = 'archive-card';
  card.dataset.folder = item.folder || '';
  card.dataset.type = item.type || 'image';
  card.dataset.source = item.source || '';
  if (item.source === 'loose' && Array.isArray(item.files) && item.files.length) {
    try { card.dataset.files = JSON.stringify(item.files.filter(f => typeof f === 'string')); } catch {}
  }
  card._archiveItem = item;

  const isVideo = item.type === 'video';
  const badgeClass = isVideo ? 'badge-video' : 'badge-image';
  const badgeText = isVideo ? 'Video' : 'Image';
  // Human-readable title: prefer product > brand > model > friendly type
  let title = '';
  let titleFromModel = false;
  if (item.product) title = item.product.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  else if (item.brand) title = item.brand.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  else if (item.model) { title = item.model.split('/').pop().split('(')[0].trim(); titleFromModel = true; }
  else title = isVideo ? 'Video Ad' : 'Ad Image';
  const modelLabel = (!titleFromModel && item.model) ? prettyModelName(item.model) : '';
  const time = new Date(item.timestamp).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

  card.setAttribute('tabindex', '0');
  card.setAttribute('role', 'button');
  card.setAttribute('aria-label', `${title}, ${badgeText}, ${time}`);

  if (item.thumbnail) {
    // REGRESSION GUARD (2026-05-15, story-thumb-broken-archive): when the
    // archive-scanner flagged this run as tall (9:16 story / vertical /
    // reel), apply `archive-card-thumb-tall` so the CSS swaps from
    // object-fit:cover to object-fit:contain. Without this class, a 9:16
    // image gets center-banded by the 1:1 card aspect ratio, hiding the
    // headline + persona layers and making the story ad visually
    // indistinguishable from a generic product hero shot.
    const thumbClass = item.tallThumb ? 'archive-card-thumb archive-card-thumb-tall' : 'archive-card-thumb';
    card.innerHTML = `<img class="${thumbClass}" src="${escapeHtml(merlinUrl(item.thumbnail))}" alt="" loading="lazy" decoding="async">`;
  } else if (isVideo) {
    // No sibling _thumbnail.{jpg,png,webp} exists — fall back to the video
    // file itself with preload="metadata" so Chromium paints the first frame.
    // Lazy-loaded via IntersectionObserver (observeLazyVideos) to keep
    // scroll/first-paint cheap when dozens of videos are on screen.
    const files = item.files || [];
    const best =
      files.find(f => f === 'captioned.mp4') ||
      files.find(f => f === 'final.mp4') ||
      files.find(f => /\.(mp4|mov|webm|m4v)$/i.test(f));
    if (best) {
      const videoPath = merlinUrl((item.folder ? item.folder + '/' : '') + best);
      card.innerHTML = `<video class="archive-card-thumb archive-card-thumb-lazy" data-lazy-src="${escapeHtml(videoPath)}" muted preload="none" playsinline></video>`;
    } else {
      card.innerHTML = `<div class="archive-card-thumb" style="display:flex;align-items:center;justify-content:center;font-size:24px;color:var(--text-dim)">▶</div>`;
    }
  } else {
    card.innerHTML = `<div class="archive-card-thumb" style="display:flex;align-items:center;justify-content:center;font-size:24px;color:var(--text-dim)">✦</div>`;
  }

  // Extra badges: QA status (when explicitly known) and "loose" marker for
  // orphan files that weren't produced by the standard pipeline. The loose
  // marker is subtle — it just signals that metadata.json wasn't found, so
  // fields like model/product are inferred from the filename.
  let extraBadges = '';
  if (item.qaPassed === false) extraBadges += `<span class="archive-card-badge badge-qa-fail" title="Quality gate failed">✗ QA</span>`;
  else if (item.qaPassed === true) extraBadges += `<span class="archive-card-badge badge-qa-pass" title="Quality gate passed">✓ QA</span>`;
  if (item.source === 'loose') extraBadges += `<span class="archive-card-badge badge-source-loose" title="Loose file — no metadata">legacy</span>`;

  // RSI iter 4 (2026-05-13): when this run was matrix-driven, surface the
  // persona + landing-page binding on the card so the user can see
  // "→ <persona> → <LP path>" at a glance. Both fields are optional —
  // pre-iter-4 runs have neither (just renders no extra line) so the
  // archive UI stays backward-compatible.
  let personaLpLine = '';
  if (item.personaLabel || item.personaSlug || item.landingPageUrl) {
    const personaShown = escapeHtml(item.personaLabel || item.personaSlug || '');
    let lpShown = '';
    if (item.landingPageUrl) {
      // Show just the path portion for brevity (host + scheme reads as noise
      // on a 200px-wide card). Falls back to the full string if URL parse fails.
      try {
        const u = new URL(item.landingPageUrl);
        lpShown = escapeHtml(u.pathname + (u.search || ''));
      } catch { lpShown = escapeHtml(item.landingPageUrl); }
    }
    const sep = personaShown && lpShown ? ' <span style="opacity:0.6">→</span> ' : '';
    personaLpLine = `<div class="archive-card-persona-lp" title="${escapeHtml((item.personaLabel || item.personaSlug || '') + (item.landingPageUrl ? ' → ' + item.landingPageUrl : ''))}" style="font-size:11px;color:var(--text-dim);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${personaShown}${sep}${lpShown}</div>`;
  }

  card.innerHTML += `
    <div class="archive-card-info">
      <div class="archive-card-title">${escapeHtml(title)}</div>
      ${modelLabel ? `<div class="archive-card-model" title="${escapeHtml(item.model)}">${escapeHtml(modelLabel)}</div>` : ''}
      ${personaLpLine}
      <div class="archive-card-meta">
        <span class="archive-card-badge ${badgeClass}">${badgeText}</span>
        <span>${time}</span>
      </div>
      ${extraBadges ? `<div class="archive-card-meta" style="margin-top:2px;gap:4px">${extraBadges}</div>` : ''}
    </div>
    <button class="archive-card-delete" type="button" aria-label="Delete ${escapeHtml(title)}" data-tip="Delete" data-tip-pos="bottom">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polyline points="3 6 5 6 21 6"/>
        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
        <path d="M10 11v6"/>
        <path d="M14 11v6"/>
        <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
      </svg>
    </button>`;

  const deleteBtn = card.querySelector('.archive-card-delete');
  if (deleteBtn) {
    deleteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      requestArchiveCardDelete(card, item, title);
    });
    deleteBtn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); }
    });
  }

  const activate = (e) => {
    const ctrl = !!(e && (e.ctrlKey || e.metaKey));
    const shift = !!(e && e.shiftKey);
    // Pairing mode: if a swipe-card (competitor) is already selected,
    // clicks on archive cards toggle multi-select instead of opening viewer.
    const sel = window._archiveSelected || [];
    const inPairingMode = sel.some(s => s.item && s.item.brand);
    if (inPairingMode || ctrl || shift) {
      if (e) { e.stopPropagation(); e.preventDefault(); }
      const key = __archiveCardKey(item, card);
      if (__archiveModel && key) {
        __archiveModel.click(key, { ctrlKey: ctrl, shiftKey: shift, metaKey: e && e.metaKey });
      } else {
        toggleArchiveSelect(card, item);
      }
      return;
    }
    // Modifier-free click on a card while items are selected: clear and open
    // the viewer at this card. The "click anywhere to clear" pattern matches
    // file managers + photo apps and avoids accidental preview blocking.
    if (__archiveModel && __archiveModel.size() > 0) {
      __archiveModel.clear();
    }
    __openArchiveViewerAt(item, card);
  };
  card.addEventListener('click', activate);
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activate(e);
    }
  });
  return card;
}

// Resolve delete targets for an archive card using the same source-aware logic
// as the right-click context menu (see REGRESSION GUARD in the contextmenu
// handler): loose items delete their own file list, run items delete the run
// folder. Never widens to the brand folder.
function resolveArchiveDeleteTargets(card) {
  const source = card?.dataset?.source || '';
  if (source === 'loose' && card?.dataset?.files) {
    try {
      const parsed = JSON.parse(card.dataset.files);
      if (Array.isArray(parsed)) {
        const files = parsed.filter(p => typeof p === 'string' && p);
        if (files.length) return files;
      }
    } catch {}
  }
  if (source === 'run' && card?.dataset?.folder) return [card.dataset.folder];
  if (card?.dataset?.folder) return [card.dataset.folder];
  return [];
}

async function requestArchiveCardDelete(card, item, title) {
  const targets = resolveArchiveDeleteTargets(card);
  if (targets.length === 0) { showCopyToast('Nothing to delete'); return; }
  const isVideo = item?.type === 'video';
  const label = isVideo ? 'video' : 'image';
  const safeTitle = title || (isVideo ? 'Video Ad' : 'Ad Image');
  showModal({
    title: 'Delete this ' + label + '?',
    body: '"' + safeTitle + '" will be permanently removed from disk. This cannot be undone.',
    confirmLabel: 'Delete',
    cancelLabel: 'Cancel',
    onConfirm: async () => {
      const target = targets.length > 1 ? targets : targets[0];
      // archiveDeleteFile suppresses the watcher's reload while this
      // promise is in flight + 800ms grace, so the card-fade animation
      // below runs cleanly without the grid getting nuked mid-animation.
      const result = await archiveDeleteFile(target);
      if (result?.success) {
        showCopyToast('Deleted');
        card.style.opacity = '0';
        setTimeout(() => card.remove(), 300);
      } else {
        showCopyToast('Delete failed');
      }
    }
  });
}

// Lazy-load video <source>s inside an archive grid. Hydrates `data-lazy-src`
// onto `src` only when the card scrolls near the viewport, which keeps the
// first paint cheap even with hundreds of video cards. IntersectionObserver
// disconnects once every card has hydrated — and any prior observer attached
// to the same root is disconnected first so rebuilds don't leak observers.
const lazyVideoObservers = new WeakMap();
function observeLazyVideos(root) {
  if (!root) return;
  const prior = lazyVideoObservers.get(root);
  if (prior) { prior.disconnect(); lazyVideoObservers.delete(root); }
  const videos = root.querySelectorAll('video.archive-card-thumb-lazy[data-lazy-src]');
  if (!videos.length) return;
  if (typeof IntersectionObserver === 'undefined') {
    videos.forEach(v => {
      const src = v.getAttribute('data-lazy-src');
      if (src) { v.src = src; v.preload = 'metadata'; v.removeAttribute('data-lazy-src'); v.classList.remove('archive-card-thumb-lazy'); }
    });
    return;
  }
  let remaining = videos.length;
  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const v = entry.target;
      const src = v.getAttribute('data-lazy-src');
      if (src) {
        v.src = src;
        v.preload = 'metadata';
        v.removeAttribute('data-lazy-src');
        v.classList.remove('archive-card-thumb-lazy');
      }
      io.unobserve(v);
      remaining -= 1;
      if (remaining <= 0) {
        io.disconnect();
        lazyVideoObservers.delete(root);
      }
    }
  }, { root: root.closest('.archive-content') || null, rootMargin: '200px 0px', threshold: 0.01 });
  lazyVideoObservers.set(root, io);
  videos.forEach(v => io.observe(v));
}

// REGRESSION GUARD (2026-05-04, fal-image-chopped-in-half-while-
// downloading incident): wire load + error listeners on every
// .archive-card-thumb IMG so CSS can flip from opacity:0 → opacity:1
// only AFTER the bitmap is decoded in the browser. The binary's
// atomic-rename fix on downloadFile/downloadFileWithKey is the root
// cause closure (the renderer never sees a partial file anymore),
// but this gate is defense-in-depth: any future code path that
// bypasses .tmp+rename still won't paint scanlines as bytes arrive.
//
// Mirrors the chat-gallery hook at __transformChatGalleries
// (renderer.js:7742+) — same load/error/img.complete-fast-path
// pattern — but scoped to archive thumbs (a different render path
// that v1.21.16's chat-gallery fix never touched).
//
// Idempotent: only wires IMGs that don't already carry data-loaded,
// so calling this on a re-rendered grid (which can happen on filter
// flip / refresh) doesn't double-attach listeners on cached IMGs
// that already passed the gate.
function wireArchiveThumbLoadGate(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  try {
    const imgs = root.querySelectorAll('img.archive-card-thumb:not([data-loaded])');
    for (const img of imgs) {
      if (img.complete && img.naturalWidth > 0) {
        // Cached / synchronously-loaded — flip immediately so the
        // shimmer doesn't blink on revisits.
        img.dataset.loaded = 'true';
        continue;
      }
      const onDone = () => { img.dataset.loaded = 'true'; };
      img.addEventListener('load', onDone, { once: true });
      // On error, also flip — the alt + Chromium's broken-image
      // glyph carries the surface; users get the placeholder
      // through the existing .archive-card-placeholder pattern
      // when the thumbnail is missing (the binary emits a
      // placeholder div in that case, not an IMG).
      img.addEventListener('error', onDone, { once: true });
    }
  } catch (err) {
    try { console.warn('[archive-thumb-gate] wire failed', err); } catch {}
  }
}

// ── Multi-select + Bulk-cull + Merge for creative pairing ──
//
// REGRESSION GUARD (2026-04-26, batch-cull-at-scale rollout): selection is
// no longer capped at 2. The legacy cap existed only for the "Merge two
// creatives" feature (which is preserved — it surfaces the Merge button
// when exactly 2 items are selected and at least one is a competitor
// swipe). Bulk operations (trash to OS recycle bin, keep/reject flags) now
// run over the full multi-select. Do NOT reintroduce the cap — paying
// users on autonomous spell loops generate hundreds of creatives at a time
// and need Lightroom-grade culling.
//
// The pure state machine lives in app/archive-multiselect.js. The renderer
// owns DOM updates: every onChange tick re-syncs the .archive-selected
// class on each card and rebuilds the selection toolbar.
const __archiveModel = (window.MerlinArchiveSelection
  ? window.MerlinArchiveSelection.createSelection() : null);
window._archiveSelectionModel = __archiveModel;

function __archiveCardKey(item, card) {
  // Stable key per item — folder for run items, JSON-stringified file list
  // for loose items (the same identifier the trash IPC accepts), or the
  // card's path attribute for swipes.
  if (!item) return '';
  if (item.path) return 'path:' + item.path;
  if (item.id) return 'id:' + item.id;
  if (card && card.dataset && card.dataset.source === 'loose' && card.dataset.files) {
    return 'loose:' + card.dataset.files;
  }
  if (item.folder) return 'folder:' + item.folder;
  return card && card.dataset ? 'card:' + (card.dataset.folder || card.dataset.id || '') : '';
}

// Lookup table: key → { card, item } for the currently-rendered grid.
// Rebuilt on every loadArchive() so the selection model can resolve keys
// back to live DOM elements + items (for trash, keep/reject, merge).
window._archiveItemsByKey = new Map();

function __syncSelectionUI() {
  if (!__archiveModel) return;
  const selectedKeys = new Set(__archiveModel.toArray());
  for (const [key, ref] of window._archiveItemsByKey) {
    const has = selectedKeys.has(key);
    if (ref && ref.card) ref.card.classList.toggle('archive-selected', has);
  }
  // Mirror to the legacy `_archiveSelected` array so the existing Merge
  // flow (which expects [{card, item}, …]) keeps working.
  window._archiveSelected = __archiveModel.toDocumentOrder()
    .map(k => window._archiveItemsByKey.get(k))
    .filter(Boolean);
  __renderSelectionToolbar();
  updateMergeButton();
}

if (__archiveModel) {
  __archiveModel.onChange(() => __syncSelectionUI());
}

function __archiveSelectionToolbarEl() {
  let bar = document.getElementById('archive-selection-toolbar');
  if (bar) return bar;
  bar = document.createElement('div');
  bar.id = 'archive-selection-toolbar';
  bar.className = 'archive-selection-toolbar hidden';
  bar.innerHTML = '<span class="asb-count">0 selected</span>'
    + '<button class="asb-btn" data-action="keep" title="Mark as Keep (Space in viewer)">★ Keep</button>'
    + '<button class="asb-btn" data-action="reject" title="Mark as Reject (R in viewer)">✗ Reject</button>'
    + '<button class="asb-btn asb-trash" data-action="trash" title="Move to Recycle Bin (Delete)">🗑 Trash</button>'
    + '<button class="asb-btn" data-action="clear" title="Clear selection (Esc)">Clear</button>';
  // Insert above the grid.
  const grid = document.getElementById('archive-grid');
  if (grid && grid.parentNode) grid.parentNode.insertBefore(bar, grid);
  bar.addEventListener('click', (e) => {
    const btn = e.target.closest('.asb-btn');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const action = btn.getAttribute('data-action');
    if (action === 'keep') __bulkSetFlag('keep');
    else if (action === 'reject') __bulkSetFlag('reject');
    else if (action === 'trash') __bulkTrashSelected();
    else if (action === 'clear') __archiveModel && __archiveModel.clear();
  });
  return bar;
}

function __renderSelectionToolbar() {
  const bar = __archiveSelectionToolbarEl();
  if (!bar || !__archiveModel) return;
  const n = __archiveModel.size();
  const countEl = bar.querySelector('.asb-count');
  if (countEl) countEl.textContent = n + ' selected';
  bar.classList.toggle('hidden', n === 0);
}

async function __bulkSetFlag(flag) {
  if (!__archiveModel || __archiveModel.size() === 0) return;
  const keys = __archiveModel.toDocumentOrder();
  const updates = [];
  for (const k of keys) {
    const ref = window._archiveItemsByKey.get(k);
    if (!ref || !ref.item || !ref.item.folder) continue;
    updates.push({ key: ref.item.folder, flag });
  }
  if (updates.length === 0) return;
  try {
    await merlin.setArchiveFlagsBulk(updates);
    showCopyToast(`Marked ${updates.length} as ${flag}`);
  } catch {
    showCopyToast('Flag update failed');
  }
  loadArchive();
}

async function __bulkTrashSelected() {
  if (!__archiveModel || __archiveModel.size() === 0) return;
  const keys = __archiveModel.toDocumentOrder();
  const targets = [];
  const cards = [];
  for (const k of keys) {
    const ref = window._archiveItemsByKey.get(k);
    if (!ref || !ref.card) continue;
    cards.push(ref.card);
    const t = resolveArchiveDeleteTargets(ref.card);
    for (const p of t) targets.push(p);
  }
  if (targets.length === 0) { showCopyToast('Nothing to trash'); return; }
  const noun = cards.length === 1 ? 'item' : `${cards.length} items`;
  showModal({
    title: `Move ${noun} to Trash?`,
    body: `${cards.length === 1 ? 'This' : 'These'} will go to your OS Recycle Bin (Windows) or Trash (macOS) — recover anytime from there.`,
    confirmLabel: 'Move to Trash',
    cancelLabel: 'Cancel',
    onConfirm: async () => {
      // archiveDeleteFile suppresses the watcher reload during + after this
      // multi-target trash so the per-card fade animations don't get
      // interrupted by a grid rebuild.
      const result = await archiveDeleteFile(targets);
      if (result && result.success) {
        showCopyToast(result.partial ? `Trashed ${result.trashedCount} (some failed)` : `Trashed ${cards.length}`);
        for (const c of cards) {
          try { c.style.opacity = '0'; setTimeout(() => c.remove(), 250); } catch {}
        }
        __archiveModel.clear();
      } else {
        showCopyToast('Trash failed');
      }
    },
  });
}

// Open the shared full-screen viewer over the currently-visible archive
// items, starting at the clicked card. Used in place of the legacy
// openArchivePreview overlay so the user can swipe / arrow through every
// generated creative without close-and-reopen.
async function __openArchiveViewerAt(item, card) {
  const items = Array.isArray(window._archiveVisibleItems) ? window._archiveVisibleItems : [];
  if (items.length === 0) { openArchivePreview(item); return; }
  let flags = {};
  try {
    const r = await merlin.getArchiveFlags();
    if (r && r.flags) flags = r.flags;
  } catch {}
  const startKey = (item && item.folder) || (item && item.path)
    || (card && card.dataset && card.dataset.folder) || '';
  const viewerItems = items.map(it => {
    let kind = it.type === 'video' ? 'video' : 'image';
    let src = '';
    if (it.thumbnail) src = merlinUrl(it.thumbnail);
    else if (it.type === 'video' && it.files && it.files.length) {
      const best = it.files.find(f => f === 'captioned.mp4')
        || it.files.find(f => f === 'final.mp4')
        || it.files.find(f => /\.(mp4|mov|webm|m4v)$/i.test(f));
      if (best) src = merlinUrl((it.folder ? it.folder + '/' : '') + best);
    }
    return {
      key: it.folder || it.path || '',
      src,
      kind,
      label: it.product || it.brand || '',
      meta: it.model ? prettyModelName(it.model) : '',
      qa: it.qaPassed === false ? { pass: false, reason: 'QA flagged' } : null,
    };
  }).filter(v => v.src);
  // REGRESSION GUARD (2026-04-26, viewer-startIndex-misalign): the
  // startIndex is computed AFTER the .filter() so a card whose item was
  // dropped (no src) doesn't shift every subsequent item by one. Doing
  // the findIndex on the pre-filter list and using it on the filtered
  // list opened the viewer at the wrong card whenever any item ahead
  // of the click target had no thumbnail.
  let startIndex = viewerItems.findIndex(v => v.key === startKey);
  if (startIndex < 0) startIndex = 0;
  const viewer = __getSharedViewer();
  if (!viewer || viewerItems.length === 0) { openArchivePreview(item); return; }
  const inMemFlags = { ...flags };
  viewer.open({
    items: viewerItems,
    startIndex: Math.max(0, Math.min(startIndex, viewerItems.length - 1)),
    mode: 'archive',
    getFlag: (k) => (inMemFlags[k] && inMemFlags[k].flag) || null,
    onSetFlag: async (k, flag) => {
      if (flag == null) delete inMemFlags[k];
      else inMemFlags[k] = { flag, ts: Date.now() };
      try { await merlin.setArchiveFlag(k, flag); }
      catch {}
    },
    onTrash: async (k, vItem) => {
      const ref = window._archiveItemsByKey.get('folder:' + k)
        || window._archiveItemsByKey.get('path:' + k);
      const targets = ref && ref.card
        ? resolveArchiveDeleteTargets(ref.card)
        : (k ? [k] : []);
      if (targets.length === 0) return { success: false };
      // archiveDeleteFile suppresses the watcher reload so the viewer's
      // own swipe-to-trash interaction doesn't fight a grid rebuild.
      const result = await archiveDeleteFile(targets.length > 1 ? targets : targets[0]);
      if (result && result.success) {
        showCopyToast('Moved to Trash');
        if (ref && ref.card) { try { ref.card.style.opacity = '0'; setTimeout(() => ref.card.remove(), 250); } catch {} }
      } else {
        showCopyToast('Trash failed');
      }
      return result || { success: false };
    },
  });
}

// REGRESSION GUARD (2026-05-04, archive-grid-flicker-on-delete incident):
// Two paths were racing to mutate the archive grid: (a) the user-initiated
// delete handler optimistically faded out the deleted card over 250-300ms,
// (b) the main-process file watcher detected the on-disk delete and called
// `loadArchive()` which executed `grid.innerHTML = ''` to rebuild the grid
// from scratch. Path B fired during Path A's fade, blowing the entire grid
// away mid-animation and re-painting from disk — visible flicker on every
// delete operation. Fix: track in-flight user deletes via
// `_archiveDeletePromise` and SKIP the watcher's reload while a user
// delete is in flight or within an 800ms grace window after it settles.
// The optimistic DOM removal has already converged the grid; the watcher's
// post-event reload would only undo that work and re-do it. New external
// changes (a generation completing during the grace window) get caught by
// the NEXT watcher event after grace expires — worst case 800ms latency,
// which is acceptable vs. flicker on every delete.
//
// Plus debounce: rapid sibling watcher events (Windows fires multiple
// events per directory change — IN_DELETE + IN_DELETE_SELF + IN_MODIFY on
// the parent dir) now collapse into a single reload via
// `_archiveWatcherDebounce`. 500ms window catches a typical Windows event
// burst (~100-300ms tail).
let _archiveDeletePromise = null;
let _archiveWatcherDebounce = null;
const ARCHIVE_WATCHER_DEBOUNCE_MS = 500;
const ARCHIVE_DELETE_GRACE_MS = 800;
// Wall-clock fallback for hung delete IPC promises. If the binary
// crashes mid-delete or the IPC channel disconnects, the .finally()
// chain never fires, _archiveDeletePromise stays set forever, and the
// watcher is silently suppressed for the rest of the session. 30s
// covers worst-case OS Recycle Bin latency (slow disks, network drives)
// while ensuring no permanent suppression. See noteArchiveDelete.
const ARCHIVE_DELETE_HARD_TIMEOUT_MS = 30000;

function noteArchiveDelete(promise) {
  _archiveDeletePromise = promise;
  // Keep the suppression alive for ARCHIVE_DELETE_GRACE_MS after the
  // promise settles (covers the 250-300ms card fade + safety margin
  // against the file watcher firing slightly after the delete-IPC
  // promise resolves).
  promise.finally(() => setTimeout(() => {
    if (_archiveDeletePromise === promise) _archiveDeletePromise = null;
  }, ARCHIVE_DELETE_GRACE_MS));
  // REGRESSION GUARD (2026-05-04, audit followup — promise-never-settles):
  // The .finally() above only runs if the promise SETTLES. If the IPC
  // channel disconnects mid-call (binary crash, main-process panic,
  // window close + relaunch), the promise hangs forever and
  // _archiveDeletePromise stays non-null for the rest of the session —
  // every subsequent watcher event would be silently swallowed. New
  // generations don't appear in the grid until panel close/reopen,
  // looking like Merlin lost data.
  //
  // Hard wall-clock fallback: 30s after this delete starts, force-clear
  // the suppression slot regardless of promise state. 30s >> any
  // reasonable delete-IPC roundtrip (typical: 50-200ms; pathological:
  // 5s for OS Recycle Bin on slow disk). If a real delete is still in
  // flight at 30s, the watcher reload at that point is a worse outcome
  // than the alternative (silent grid-state divergence forever).
  setTimeout(() => {
    if (_archiveDeletePromise === promise) {
      try { console.warn('[archive] delete promise hung 30s — clearing suppression to unblock watcher'); } catch {}
      _archiveDeletePromise = null;
    }
  }, ARCHIVE_DELETE_HARD_TIMEOUT_MS);
  return promise;
}

// archiveDeleteFile — wrapper used by every archive-context call to
// merlin.deleteFile. Notes the in-flight promise so the watcher
// callback can skip the post-delete reload that causes the flicker.
// Non-archive callers (preview-mode delete, pwa) keep using
// merlin.deleteFile directly — they don't render to the archive grid.
function archiveDeleteFile(target) {
  return noteArchiveDelete(merlin.deleteFile(target));
}

// Live archive invalidation: when the watcher in the main process detects
// a fresh run folder, an external file drop, or a bulk trash, refresh the
// panel without losing focus or scroll position. Scroll-position
// preservation is implemented inside loadArchive() itself via the
// MutationObserver pattern documented under REGRESSION GUARD
// (2026-05-11, archive-scroll-jumps-on-alt-tab) — every reload path
// (this watcher, brand-switch, filter change, search) automatically
// inherits the same restore.
if (typeof merlin.onArchiveChanged === 'function') {
  merlin.onArchiveChanged(() => {
    const panel = document.getElementById('archive-panel');
    if (!panel || panel.classList.contains('hidden')) return;
    if (_archiveDeletePromise) {
      // User-initiated delete in flight or just finished. The optimistic
      // DOM removal in the delete handler has already updated the grid;
      // nuking innerHTML + rebuilding from disk would flicker the panel
      // and undo work that's already correct.
      return;
    }
    if (_archiveWatcherDebounce) clearTimeout(_archiveWatcherDebounce);
    _archiveWatcherDebounce = setTimeout(() => {
      _archiveWatcherDebounce = null;
      // Re-check the suppression in case a delete started between the
      // initial fire and the debounced execution.
      if (_archiveDeletePromise) return;
      loadArchive();
    }, ARCHIVE_WATCHER_DEBOUNCE_MS);
  });
}

// Legacy entry point — used by the swipe-pairing flow and by archive cards
// in pairing mode. Emulates "click to toggle" semantics by routing through
// the model with ctrlKey, which preserves the existing selection so the
// user can still pick a competitor + their own creative for the Merge
// flow. The model's onChange listener updates `.archive-selected` classes
// + window._archiveSelected + the Merge button — no manual bookkeeping.
function toggleArchiveSelect(card, item) {
  if (!__archiveModel) return;
  const key = __archiveCardKey(item, card);
  if (!key) return;
  if (!window._archiveItemsByKey.has(key)) {
    window._archiveItemsByKey.set(key, { card, item });
    const order = Array.from(window._archiveItemsByKey.keys());
    __archiveModel.syncOrder(order);
  }
  __archiveModel.click(key, { ctrlKey: true });
}

function updateMergeButton() {
  let btn = document.getElementById('merge-btn');
  const sel = window._archiveSelected || [];
  if (sel.length === 2) {
    if (!btn) {
      btn = document.createElement('button');
      btn.id = 'merge-btn';
      btn.className = 'btn-primary merge-btn';
      btn.addEventListener('click', mergeCreatives);
      const grid = document.getElementById('archive-grid');
      grid.parentNode.insertBefore(btn, grid);
    }
    btn.textContent = '✦ Generate in my style';
    btn.style.display = '';
  } else if (btn) {
    btn.style.display = 'none';
  }
}

function mergeCreatives() {
  const sel = window._archiveSelected || [];
  if (sel.length !== 2) return;

  const [a, b] = sel.map(s => s.item);
  // Determine which is competitor vs own (swipe-card = competitor)
  const competitor = a.brand ? a : b;
  const own = a.brand ? b : a;

  // Clear selection
  sel.forEach(s => s.card.classList.remove('archive-selected'));
  window._archiveSelected = [];
  updateMergeButton();

  // Close archive and send to chat
  hideSidebarPanel('archive');

  const competitorDesc = competitor.hook ? `${competitor.brand} (${competitor.hook} hook, ${competitor.platform})` : (competitor.brand || 'competitor ad');
  const ownDesc = own.product || own.title || 'my creative';
  const competitorPath = competitor.thumbnail || competitor.path || '';
  const ownPath = own.thumbnail || own.folder || '';

  addUserBubble(`Merge: ${competitorDesc} + ${ownDesc}`);
  beginAgentTurn('archive-merge');

  merlin.sendMessage(
    `I want to create a new ad inspired by a competitor's creative but in MY brand's style.\n\n` +
    `COMPETITOR REFERENCE: ${competitorPath ? competitorPath : competitorDesc}\n` +
    `- What to capture: their composition, hook style, layout, and what makes it work\n\n` +
    `MY BRAND REFERENCE: ${ownPath ? ownPath : ownDesc}\n` +
    `- Use MY brand colors, MY product, MY brand voice from brand.md\n\n` +
    `Generate a new ad creative that captures the competitor's winning pattern but looks 100% like our brand. ` +
    `Show the result inline. Score it against Wisdom data before suggesting we publish.`
  );
}

function openArchivePreview(item) {
  // Don't close the sidebar — just overlay on top

  const overlay = document.createElement('div');
  overlay.className = 'archive-preview';

  const isVideo = item.type === 'video';
  let mediaPath = '';

  if (isVideo) {
    const files = item.files || [];
    // Prefer the canonical pipeline outputs, then fall back to ANY video file
    // in the folder so loose files (seedance_xxx.mp4, veo3_xxx.mp4, etc.) can
    // still be previewed — before this fallback, loose videos showed "No
    // preview available" in the overlay.
    const best =
      files.find(f => f === 'captioned.mp4') ||
      files.find(f => f === 'final.mp4') ||
      files.find(f => /\.(mp4|mov|webm|m4v)$/i.test(f));
    if (best) mediaPath = merlinUrl((item.folder ? item.folder + '/' : '') + best);
  } else if (item.thumbnail) {
    // Use the same file as the thumbnail — single source of truth
    mediaPath = merlinUrl(item.thumbnail);
  }

  // Build performance stats panel from metadata tags
  const tags = item.tags || {};
  let statsHtml = '';
  if (tags.verdict || tags.roas || tags.hook) {
    const verdictColor = tags.verdict === 'winner' ? '#22c55e' : tags.verdict === 'kill' ? '#ef4444' : 'var(--text-dim)';
    statsHtml = `<div class="preview-stats">
      ${tags.verdict ? `<div class="preview-stat"><span class="preview-stat-label">Verdict</span><span style="color:${verdictColor};font-weight:700;text-transform:uppercase">${escapeHtml(tags.verdict)}</span></div>` : ''}
      ${tags.roas ? `<div class="preview-stat"><span class="preview-stat-label">ROAS</span><span style="color:#22c55e;font-weight:700">${escapeHtml(String(tags.roas))}x</span></div>` : ''}
      ${tags.hook ? `<div class="preview-stat"><span class="preview-stat-label">Hook</span><span>${escapeHtml(tags.hook)}</span></div>` : ''}
      ${tags.scene ? `<div class="preview-stat"><span class="preview-stat-label">Style</span><span>${escapeHtml(tags.scene)}</span></div>` : ''}
      ${tags.platform ? `<div class="preview-stat"><span class="preview-stat-label">Platform</span><span>${escapeHtml(tags.platform)}</span></div>` : ''}
      ${tags.daysRunning ? `<div class="preview-stat"><span class="preview-stat-label">Running</span><span>${escapeHtml(String(tags.daysRunning))} days</span></div>` : ''}
    </div>`;
  }

  // Build a metrics panel from the live-ad object when available. The tags
  // path above covers locally-pushed creatives (verdict + ROAS + hook from
  // file metadata); the live-ad path here covers externally-running ads
  // surfaced via meta-insights / tiktok-insights / etc., where the ad
  // object carries adName + impressions + spend + ctr + lastRoas + status.
  // Both panels coexist — they show different facets of the same creative.
  const liveAd = item.ad || null;
  let liveAdHtml = '';
  if (liveAd) {
    const fmtMoney = (n) => `$${Number(n || 0).toFixed(2)}`;
    const fmtPct = (n) => `${Number(n || 0).toFixed(2)}%`;
    const fmtNum = (n) => Number(n || 0).toLocaleString();
    const adName = liveAd.adName || liveAd.name || '';
    const status = (liveAd.status || '').toLowerCase();
    const statusBadge = status === 'live'
      ? '<span style="color:#22c55e;font-weight:700">● Live</span>'
      : status === 'paused'
        ? '<span style="color:#f59e0b;font-weight:700">○ Paused</span>'
        : status
          ? `<span style="color:var(--text-dim);font-weight:700">○ ${escapeHtml(status)}</span>`
          : '';
    const rows = [];
    if (statusBadge) rows.push(`<div class="preview-stat"><span class="preview-stat-label">Status</span>${statusBadge}</div>`);
    if (liveAd.platform) rows.push(`<div class="preview-stat"><span class="preview-stat-label">Platform</span><span>${escapeHtml(String(liveAd.platform))}</span></div>`);
    if (typeof liveAd.spend === 'number' && liveAd.spend > 0) rows.push(`<div class="preview-stat"><span class="preview-stat-label">Spend</span><span>${fmtMoney(liveAd.spend)}</span></div>`);
    if (typeof liveAd.impressions === 'number' && liveAd.impressions > 0) rows.push(`<div class="preview-stat"><span class="preview-stat-label">Impressions</span><span>${fmtNum(liveAd.impressions)}</span></div>`);
    if (typeof liveAd.ctr === 'number' && liveAd.ctr > 0) rows.push(`<div class="preview-stat"><span class="preview-stat-label">CTR</span><span>${fmtPct(liveAd.ctr)}</span></div>`);
    if (typeof liveAd.lastRoas === 'number' && liveAd.lastRoas > 0) rows.push(`<div class="preview-stat"><span class="preview-stat-label">ROAS</span><span style="color:#22c55e;font-weight:700">${liveAd.lastRoas.toFixed(2)}x</span></div>`);
    if (typeof liveAd.purchases === 'number' && liveAd.purchases > 0) rows.push(`<div class="preview-stat"><span class="preview-stat-label">Purchases</span><span>${fmtNum(liveAd.purchases)}</span></div>`);
    if (rows.length) {
      const title = adName ? `<div class="preview-stat-title">${escapeHtml(adName)}</div>` : '';
      liveAdHtml = `<div class="preview-stats preview-stats-livead">${title}${rows.join('')}</div>`;
    }
  }

  // Fallback panel shown when the src fails to load (expired Meta CDN URL,
  // missing local file). Without this, a failed <img> paints the browser's
  // default broken-image glyph as a tiny floating tile — confusing and ugly.
  const previewFallbackHtml = `<div class="preview-fallback">
      <div class="preview-fallback-mark" aria-hidden="true">✦</div>
      <div class="preview-fallback-text">Preview unavailable</div>
      <div class="preview-fallback-sub">The creative's thumbnail URL has expired or the file is no longer on disk.</div>
    </div>`;

  // No-thumbnail panel — shown when click came from a sparkle-placeholder
  // tile (creativePath + creativeUrl both absent). Surfaces a refresh action
  // that re-fetches the creative URL from Meta. REGRESSION GUARD
  // (2026-05-03, archive-tiles-not-clickable incident): previously the
  // click handler short-circuited on isStaticCard so the user had no way
  // to refresh; now we always open the preview and offer the refresh path.
  const noThumbHtml = `<div class="preview-fallback">
      <div class="preview-fallback-mark" aria-hidden="true">✦</div>
      <div class="preview-fallback-text">No thumbnail cached</div>
      <div class="preview-fallback-sub">Meta's signed creative URL expires after ~24h. Refresh below to fetch the current thumbnail.</div>
      <button class="preview-refresh-btn" type="button">↻ Refresh thumbnail from Meta</button>
    </div>`;

  if (isVideo && mediaPath) {
    overlay.innerHTML = `<div class="preview-layout"><video src="${escapeHtml(mediaPath)}" controls autoplay playsinline></video>${statsHtml}${liveAdHtml}</div>`;
  } else if (item.noThumbnail) {
    overlay.innerHTML = `<div class="preview-layout">${noThumbHtml}${statsHtml}${liveAdHtml}</div>`;
    const refreshBtn = overlay.querySelector('.preview-refresh-btn');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', async () => {
        refreshBtn.disabled = true;
        refreshBtn.textContent = 'Refreshing…';
        try {
          const brand = (liveAd && liveAd.brand) || (item.ad && item.ad.brand) || '';
          await merlin.refreshLiveAds(brand || null);
          // Reload the archive grid so freshly-fetched creativeUrls take
          // effect, then close this preview. loadArchive is the real grid
          // renderer (the same call the live-ads-changed listener makes);
          // the user can re-click the tile if they want to re-inspect.
          try { await loadArchive(); } catch {}
          closePreview();
        } catch (e) {
          refreshBtn.disabled = false;
          refreshBtn.textContent = '↻ Try again';
        }
      }, { once: false });
    }
  } else if (mediaPath) {
    overlay.innerHTML = `<div class="preview-layout"><img src="${escapeHtml(mediaPath)}" alt="" data-folder="${escapeHtml(item.folder || '')}" data-file="${escapeHtml(decodeURIComponent(mediaPath.replace('merlin://', '')))}">${statsHtml}${liveAdHtml}</div>`;
    const previewImg = overlay.querySelector('img');
    if (previewImg) {
      const swap = () => {
        const layout = overlay.querySelector('.preview-layout');
        if (layout) layout.innerHTML = previewFallbackHtml + statsHtml + liveAdHtml;
      };
      previewImg.addEventListener('error', swap, { once: true });
      previewImg.addEventListener('load', () => {
        if (previewImg.naturalWidth > 0 && previewImg.naturalWidth < 80) swap();
      }, { once: true });
    }
  } else {
    overlay.innerHTML = `<div style="color:var(--text-muted);font-size:14px">No preview available</div>`;
  }

  function closePreview() {
    overlay.remove();
    document.removeEventListener('keydown', escHandler);
  }

  // Close button
  const closeBtn = document.createElement('button');
  closeBtn.className = 'archive-preview-close';
  closeBtn.innerHTML = '&times;';
  closeBtn.addEventListener('click', closePreview);
  overlay.appendChild(closeBtn);

  overlay.addEventListener('click', (e) => { if (e.target === overlay) closePreview(); });
  const escHandler = (e) => { if (e.key === 'Escape') closePreview(); };
  document.addEventListener('keydown', escHandler);
  document.body.appendChild(overlay);
}

// (Removed 2026-07-03) The click-into-chat dismissal + its pinned-archive
// guard are gone with the sidebar: the Archive is a full-page takeover now,
// so the chat is fully covered while it is open and no click can land there.
// Close paths are the X button and Escape, same as every other takeover.

// Archive keyboard shortcuts:
//   - Esc with selection > 0 → clear selection (don't close the panel — the
//     selection is the foreground state).
//   - Esc with no selection   → close the panel (legacy behavior).
//   - Delete / Backspace      → trash the current selection (with confirm).
//   - Ctrl-A / Cmd-A          → select every visible card.
// Each shortcut bails when a modal / preview / context menu / overlay is
// open or when typing in an input outside the archive panel.
document.addEventListener('keydown', (e) => {
  const panel = document.getElementById('archive-panel');
  if (!panel || panel.classList.contains('hidden')) return;
  if (document.querySelector('.gv-viewer')) return; // viewer owns its own keys
  if (document.querySelector('.archive-preview')) return;
  if (document.querySelector('.merlin-context-menu')) return;
  if (document.querySelector('.overlay:not(.hidden)')) return;
  const active = document.activeElement;
  const typingOutsidePanel = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') && !panel.contains(active);
  if (typingOutsidePanel) return;
  // Allow typing inside the archive search box without consuming shortcuts.
  const typingInSearch = active && active.id === 'archive-search';

  if (e.key === 'Escape') {
    if (__archiveModel && __archiveModel.size() > 0) {
      e.preventDefault();
      e.stopPropagation();
      __archiveModel.clear();
      return;
    }
    // closeTakeover (not a raw .hidden flip) keeps the exit animation and
    // .open state consistent; focus returns to the opener (mirrors Truesight).
    closeTakeover(panel);
    document.getElementById('archive-btn')?.focus();
    return;
  }
  if (typingInSearch) return;
  if ((e.key === 'Delete' || e.key === 'Backspace') && __archiveModel && __archiveModel.size() > 0) {
    e.preventDefault();
    e.stopPropagation();
    __bulkTrashSelected();
    return;
  }
  if ((e.key === 'a' || e.key === 'A') && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    e.stopPropagation();
    if (__archiveModel) __archiveModel.selectAll();
    return;
  }
});

// ── Trial Expired ──────────────────────────────────────────
merlin.onTrialExpired(() => {
  _trialExpired = true;
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.id = 'trial-overlay';
  overlay.innerHTML = `
    <div class="setup-card">
      <div class="setup-mascot">✦</div>
      <h1>Your Free Trial Has Ended</h1>
      <p class="setup-sub">Everything you've built is saved and waiting</p>
      <p class="setup-explain">Your brands, products, ad creatives, and performance learnings are all intact. Subscribe to unlock Merlin and keep scaling, or enter a license key if you have one.</p>
      <button class="btn-primary" id="trial-subscribe-btn">Subscribe to Merlin Pro</button>
      <button class="btn-secondary" id="trial-key-btn">I have a license key</button>
      <p style="font-size:11px;color:var(--text-dim);margin-top:12px">Invite 3 friends with your referral link for up to 21 extra free days.</p>
    </div>
  `;
  document.body.appendChild(overlay);
  document.getElementById('trial-subscribe-btn').addEventListener('click', () => merlin.openSubscribe());
  document.getElementById('trial-key-btn').addEventListener('click', () => {
    // Show the license-key input modal directly. Previously this removed
    // the overlay and called merlin.sendMessage(), which delegates to the
    // Claude SDK — on Mac the SDK isn't always ready right after trial
    // expiry, so the screen just went blank with no input field. The
    // modal flow below mirrors the gate in sendMessage() (line ~3324) so
    // the experience is identical whether the user clicks the button or
    // tries to type into the chat.
    showModal({
      title: 'Activate License Key',
      body: 'Enter your license key to unlock Merlin Pro.',
      inputPlaceholder: 'License key (e.g. XXXX-XXXX)',
      confirmLabel: 'Activate',
      cancelLabel: 'Cancel',
      onConfirm: (key) => {
        if (!key || key.length === 0) return;
        merlin.activateKey(key).then((result) => {
          if (result.success) {
            const btn = document.getElementById('subscribe-btn');
            btn.classList.remove('hidden-sub');
            btn.classList.add('subscribed');
            btn.style.borderColor = '';
            btn.style.animation = '';
            document.getElementById('trial-text').textContent = '✦ Pro';
            document.querySelector('.subscribe-cta').textContent = 'Manage';
            _trialExpired = false;
            overlay.remove();
            const bubble = addClaudeBubble();
            textBuffer = '✦ Welcome to Merlin Pro — all features unlocked.';
            finalizeBubble();
          } else {
            showModal({ title: 'Invalid Key', body: result.error || 'That key didn\'t work. Check for typos and try again.', confirmLabel: 'OK', onConfirm: () => {} });
          }
        });
      },
      onCancel: () => {},
    });
  });
});

// ── Onboarding Progress Bar ──────────────────────────────────
async function updateProgressBar() {
  const bar = document.getElementById('progress-bar');
  if (!bar) return;
  try {
    const state = await merlin.loadState().catch(() => ({}));
    if (state.progressDismissed) { bar.classList.add('hidden'); return; }

    const brands = await merlin.getBrands().catch(() => null);
    const connected = await merlin.getConnectedPlatforms().catch(() => null);
    const spells = await merlin.listSpells().catch(() => null);

    // If data hasn't loaded yet, don't hide — wait for next call
    if (brands === null) return;

    const salesPlatforms = ['shopify']; // expand later: custom API, game platforms, etc.
    const hasSales = connected && connected.some(c => salesPlatforms.includes(c.platform));
    const hasAds = connected && connected.some(c => !salesPlatforms.includes(c.platform) && !['fal','elevenlabs','heygen','slack','discord'].includes(c.platform));

    // REGRESSION GUARD (2026-04-23, §3.14): 'goal' step sits between products
    // and sales because the goal picker runs AFTER first-brand/first-product
    // setup (personalizing the next chip) but BEFORE any ad-platform
    // connection — dropping it later in the sequence leaves returning users
    // stuck at "Next: sales" with no visible cue that their goal was never
    // captured. Read the checkpoint safely; falling back to {} means legacy
    // installs without a checkpoint show goal as not-yet-done (correct).
    const checkpoint = await _readOnboardingCheckpointSafe();
    const steps = [
      { key: 'brand', done: brands && brands.length > 0 },
      { key: 'products', done: brands && brands.some(b => b.productCount > 0) },
      { key: 'goal', done: !!(checkpoint && checkpoint.goal) },
      { key: 'sales', done: hasSales },
      { key: 'platform', done: hasAds },
      { key: 'automation', done: spells && spells.length > 0 },
    ];
    const doneCount = steps.filter(s => s.done).length;
    const totalSteps = steps.length;

    // Hide only when ALL done
    if (doneCount === totalSteps) { bar.classList.add('hidden'); return; }
    // Show for any partial progress (including 0 — guides new users)
    bar.classList.remove('hidden');
    document.getElementById('progress-fill').style.width = `${(doneCount / totalSteps) * 100}%`;

    steps.forEach(s => {
      const el = bar.querySelector(`.progress-step[data-step="${s.key}"]`);
      if (el) el.className = `progress-step ${s.done ? 'done' : 'active'}`;
    });

    const nextStep = steps.find(s => !s.done)?.key;
    const nextLabels = {
      brand: 'Next: Set up a brand with Merlin before connecting your store.',
      products: 'Next: add at least one product so Merlin can create creative.',
      goal: 'Next: tell Merlin what to tee up first.',
      sales: 'Next: connect your sales platform so Merlin can see store performance.',
      platform: 'Next: connect an ad platform like Meta, Google, or TikTok.',
      automation: 'Next: turn on your first spell.',
    };
    document.getElementById('progress-next').textContent = nextLabels[nextStep] || '';
  } catch {}
}

document.getElementById('progress-close')?.addEventListener('click', () => {
  document.getElementById('progress-bar').classList.add('hidden');
  merlin.saveState({ progressDismissed: true });
});

// ── Init (after ToS check) ─────────────────────────────────
//
// REGRESSION GUARD (2026-04-23, §3.13+§3.14, Cluster-O DOM + Cluster-M wiring):
// the first-run onboarding is a THREE-SCREEN flow — ToS (+ email opt-in) →
// referral capture → goal picker. Previously all three signals were
// crammed onto the ToS overlay, which (a) buried the referral field
// below the long ToS text and (b) left no "what do you want to do first"
// step to personalize the starter chips. The referral DOM moved out of
// `#tos-overlay` into `#referral-capture-overlay` (Cluster-O commit
// 23418b3); the preserved element IDs (`tos-has-referral`,
// `tos-referral-input`, `tos-referral-wrap`, `tos-referral-status`) mean
// the referral-apply logic below is bit-identical to what used to run
// on tos-accept-btn click. The goal overlay's chip click persists the
// chosen goal to the onboarding checkpoint (Cluster-L schema v1 key
// `goal`) so the starter-chip rubric in init() reads the right preset.
// Do NOT fold referral-apply back into the ToS click — doing so reverts
// the UX regression and orphans the goal-picker step.
(async function checkToS() {
  const accepted = await merlin.checkTosAccepted();
  // REGRESSION GUARD (2026-04-29, Codex audit finding #7): the first-run
  // overlay flow used to key solely on `tosAccepted`, so a user who
  // accepted ToS and then closed the app before reaching referral or goal
  // resumed straight at init() — silently skipping both later screens. Now
  // we read the onboarding checkpoint's `setup_step` and route to the
  // matching overlay so a mid-flow exit resumes where it left off:
  //   absent / 'tos'      → ToS overlay (also covers !accepted fall-through)
  //   'referral'          → ToS hidden, referral overlay
  //   'goal'              → ToS + referral hidden, goal overlay
  //   'done' / anything → → init() (already onboarded)
  // Each transition handler writes the NEXT step before showing the next
  // overlay, so a crash mid-flow always lands on the right resume target.
  // Do NOT collapse this back to a single `if (accepted) init()` — that
  // re-introduces the silent-skip bug. See main.js:7634 for the schema.
  // Shared helpers used by both cold-start and resume paths. Fade-out one
  // overlay → show the next; goal chip click → init(). Each transition
  // also writes the NEXT setup_step to the onboarding checkpoint BEFORE
  // showing the next overlay, so a crash mid-flow always lands on the
  // right resume target on next launch.
  function _fadeHideOverlay(overlay, onDone) {
    if (!overlay) { if (onDone) onDone(); return; }
    overlay.style.animation = 'fadeOut .3s ease forwards';
    setTimeout(() => {
      overlay.classList.add('hidden');
      overlay.style.animation = '';
      if (onDone) onDone();
    }, 300);
  }
  function _showOverlay(id) {
    const ov = document.getElementById(id);
    if (!ov) return;
    // Fade-in mirror of _fadeHideOverlay so the 3-step onboarding flow
    // (ToS -> referral -> goal) crossfades instead of the next card popping in
    // at full opacity the frame the previous one finished fading out.
    ov.classList.remove('hidden');
    ov.style.animation = 'fadeIn .3s ease';
    setTimeout(() => { if (ov) ov.style.animation = ''; }, 300);
  }

  // Wire the referral + goal overlay handlers. Idempotent across cold-start
  // and resume callers because each handler writes to the checkpoint and
  // re-reads the DOM by ID. ToS-specific wiring stays in the cold-start
  // branch since the resume path skips ToS by definition.
  let _onboardingHandlersWired = false;
  function _wireOnboardingOverlayHandlers() {
    if (_onboardingHandlersWired) return;
    _onboardingHandlersWired = true;

    const refCheckbox = document.getElementById('tos-has-referral');
    const refWrap = document.getElementById('tos-referral-wrap');
    const refInput = document.getElementById('tos-referral-input');
    const refStatus = document.getElementById('tos-referral-status');
    if (refCheckbox && refWrap && refInput) {
      refCheckbox.addEventListener('change', () => {
        refWrap.classList.toggle('hidden', !refCheckbox.checked);
        if (refCheckbox.checked) setTimeout(() => refInput.focus(), 50);
      });
      refInput.addEventListener('input', () => {
        const cleaned = refInput.value.toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 8);
        if (cleaned !== refInput.value) refInput.value = cleaned;
      });
    }

    async function _finishOnboardingWithGoal(goal) {
      // Await the checkpoint write so a force-quit during the 300ms
      // fadeOut can't drop the user back at the goal step on relaunch.
      // _writeOnboardingCheckpointSafe is internally try/catch-wrapped
      // (renderer.js:770) so the await cannot throw — failures resolve
      // to false, never reject. Gitar review on PR #160 caught the
      // earlier fire-and-forget shape: comment promised "BEFORE showing
      // the next overlay" but the code returned a pending promise and
      // raced the IPC against a quit. Do NOT revert this to fire-and-
      // forget without also rewriting the regression-guard comment.
      const partial = { setup_step: 'done' };
      if (typeof goal === 'string' && goal) partial.goal = goal;
      await _writeOnboardingCheckpointSafe(partial);
      _fadeHideOverlay(document.getElementById('goal-overlay'), () => init());
    }

    async function _applyReferralIfProvided() {
      if (!(refCheckbox && refCheckbox.checked && refInput)) return;
      const code = (refInput.value || '').trim().toLowerCase();
      if (/^[0-9a-f]{8}$/.test(code)) {
        try {
          const result = await merlin.applyReferralCode(code);
          if (result && result.success && refStatus) {
            refStatus.textContent = `✦ Applied — your friend gets the bonus when you subscribe`;
            refStatus.className = 'referral-apply-status success';
          } else if (refStatus) {
            refStatus.textContent = (result && result.error) ? friendlyErrorPlain(result.error, 'referral') : 'Could not apply that code. You can retry in the Share Merlin panel.';
            refStatus.className = 'referral-apply-status error';
            await new Promise(r => setTimeout(r, 800));
          }
        } catch {
          if (refStatus) {
            refStatus.textContent = 'Network error — retry later from the Share Merlin panel';
            refStatus.className = 'referral-apply-status error';
          }
        }
      } else if (refStatus && code) {
        refStatus.textContent = 'Invalid format — retry later from the Share Merlin panel';
        refStatus.className = 'referral-apply-status error';
        await new Promise(r => setTimeout(r, 600));
      }
    }

    const refContinueBtn = document.getElementById('referral-capture-continue');
    if (refContinueBtn) {
      refContinueBtn.addEventListener('click', async () => {
        await _applyReferralIfProvided();
        // Awaited — see _finishOnboardingWithGoal for the rationale.
        await _writeOnboardingCheckpointSafe({ setup_step: 'goal' });
        _fadeHideOverlay(document.getElementById('referral-capture-overlay'), () => {
          _showOverlay('goal-overlay');
        });
      });
    }

    const refSkipBtn = document.getElementById('referral-capture-skip');
    if (refSkipBtn) {
      refSkipBtn.addEventListener('click', async () => {
        // Awaited — see _finishOnboardingWithGoal for the rationale.
        await _writeOnboardingCheckpointSafe({ setup_step: 'goal' });
        _fadeHideOverlay(document.getElementById('referral-capture-overlay'), () => {
          _showOverlay('goal-overlay');
        });
      });
    }

    document.querySelectorAll('.goal-chip[data-goal]').forEach((chip) => {
      chip.addEventListener('click', () => {
        const goal = chip.getAttribute('data-goal') || '';
        _finishOnboardingWithGoal(goal);
      });
    });

    const goalSkipBtn = document.getElementById('goal-skip');
    if (goalSkipBtn) {
      goalSkipBtn.addEventListener('click', () => {
        _finishOnboardingWithGoal('');
      });
    }
  }

  if (accepted) {
    const ck = await _readOnboardingCheckpointSafe();
    const step = (ck && typeof ck.setup_step === 'string') ? ck.setup_step : '';
    if (step === 'referral' || step === 'goal') {
      document.getElementById('tos-overlay').classList.add('hidden');
      _wireOnboardingOverlayHandlers();
      if (step === 'referral') _showOverlay('referral-capture-overlay');
      else _showOverlay('goal-overlay');
      return;
    }
    document.getElementById('tos-overlay').classList.add('hidden');
    init();
  } else {
    document.getElementById('tos-overlay').classList.remove('hidden');
    const cb = document.getElementById('tos-checkbox');
    const btn = document.getElementById('tos-accept-btn');
    cb.addEventListener('change', () => { btn.disabled = !cb.checked; });

    _wireOnboardingOverlayHandlers();

    // ToS accept → mark next-step + open referral overlay (NOT init()).
    btn.addEventListener('click', async () => {
      const emailOptIn = document.getElementById('email-optin-checkbox').checked;
      await merlin.acceptTos({ emailOptIn });
      // Awaited — see _finishOnboardingWithGoal for the rationale.
      await _writeOnboardingCheckpointSafe({ setup_step: 'referral' });
      _fadeHideOverlay(document.getElementById('tos-overlay'), () => {
        _showOverlay('referral-capture-overlay');
      });
    });
  }
})();
