'use strict';

// meta-discover-persist.js: the ONE rule for turning a `meta-discover` engine
// result into a brand-config patch. Shared by all three save paths:
//   - main.js `discover-meta-ids` IPC (manual-token connection card)
//   - mcp-tools.js legacy `meta_ads` action:"discover"
//   - mcp-meta-intent.js `meta_setup_account`
//
// REGRESSION GUARD (2026-11-27 lalaandleo / nourishkings, 2026-12 motion,
// wrong-ad-account-bound): with no brand-name match the engine used to pick
// the FIRST ACTIVE ad account on the token ("Revive", act_13116403) and the
// pixel/page ranked against it. It only printed a WARN, and every save path
// persisted the guess, so brand `motion` held Revive's account and "Revive
// Pixel" in its own config exactly like brand `revive`. The engine now fails
// closed (needsAccountChoice, nothing selected), and this planner refuses to
// persist anything that is not a real selection:
//   - needsAccountChoice, or no adAccountId: persist nothing, return the list;
//   - adAccountMatched !== true AND adAccountOnlyVisible !== true: an
//     unmatched guess (for example from an older engine): persist nothing.
// Never "fix" a refusal by persisting the id anyway. The caller asks the user
// and re-runs discovery with an explicit adAccountId.
//
// Phase 2 (2026-12): the engine also reports WHY (adAccountSource: pinned,
// stored, name-exact, name-token, single-account) and, on a refusal, a reason
// (accountChoiceReason: no-match, multiple-matches, stored-not-visible,
// stored-shared, single-account-unconfirmed). Every persisted binding records
// metaAdAccountSource + metaAdAccountSelectedAt so a wrong binding is
// auditable, and a pinned id is recorded by WHO pinned it: "user-choice" only
// for the app's own picker, "assistant-explicit-id" for an MCP caller (the
// engine and the next login treat only "user-choice" as user-confirmed).
// A refusal sets metaAccountChoicePending so the connection card shows
// "choose an ad account" instead of a plain green tile.
//
// Display names travel with their ids (REGRESSION GUARD 2026-08-07, see
// meta-discover-name-persist.test.js): `|| ''` so a stale name from a previous
// account can never outlive the id it describes.

const DISCOVER_JSON_RE = /\{[\s\S]*"adAccountId"[\s\S]*\}/;

/** Extract the engine's trailing discover JSON from stdout. null if absent. */
function parseMetaDiscoverOutput(text) {
  if (typeof text !== 'string' || !text) return null;
  const m = text.match(DISCOVER_JSON_RE);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

/** Only id / name / status, as strings, whatever the engine sent. */
function sanitizeAccounts(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((a) => a && typeof a === 'object' && typeof a.id === 'string' && a.id)
    .map((a) => ({
      id: String(a.id),
      name: typeof a.name === 'string' ? a.name : '',
      status: typeof a.status === 'string' ? a.status : '',
    }));
}

const CHOICE_REASONS = new Set([
  'no-match', 'multiple-matches', 'stored-not-visible', 'stored-shared', 'single-account-unconfirmed',
]);
const ENGINE_SOURCES = new Set(['pinned', 'stored', 'name-exact', 'name-token', 'single-account']);

function choiceReason(d) {
  const r = d && typeof d.accountChoiceReason === 'string' ? d.accountChoiceReason : '';
  return CHOICE_REASONS.has(r) ? r : 'no-match';
}

/** Audit source for a persisted binding. via: 'app-picker' | 'mcp' | other. */
function auditSource(engineSource, via) {
  if (engineSource === 'pinned') return via === 'app-picker' ? 'user-choice' : 'assistant-explicit-id';
  return ENGINE_SOURCES.has(engineSource) ? engineSource : 'legacy-match';
}

/**
 * Decide what (if anything) to persist.
 * @param {object} d   engine discover JSON
 * @param {{via?: string, now?: Date}} [opts]  via: 'app-picker' when the id
 *        came from the user's click in the app picker, 'mcp' for MCP callers.
 * @returns {{persist: true, updates: object} |
 *           {persist: false, reason: string, accounts: Array, pendingUpdates: object|null}}
 *   reason is one of CHOICE_REASONS, 'unmatched' or 'no-account'.
 *   pendingUpdates (when non-null) is the marker to write so the card shows
 *   that an account still needs choosing. It never touches the stored id.
 */
function planMetaDiscoverPersist(d, opts = {}) {
  if (!d || typeof d !== 'object') return { persist: false, reason: 'no-account', accounts: [], pendingUpdates: null };
  const accounts = sanitizeAccounts(d.accounts);
  const refuse = (reason) => ({
    persist: false,
    reason,
    accounts,
    pendingUpdates: accounts.length ? { metaAccountChoicePending: reason } : null,
  });
  if (d.needsAccountChoice === true) return refuse(choiceReason(d));
  if (!d.adAccountId) return refuse('no-account');
  if (d.adAccountMatched !== true && d.adAccountOnlyVisible !== true) return refuse('unmatched');
  const now = opts.now instanceof Date ? opts.now : new Date();
  const updates = { metaAdAccountId: d.adAccountId, adAccountName: d.adAccountName || '' };
  updates.metaAdAccountSource = auditSource(d.adAccountSource || (d.adAccountPinned === true ? 'pinned' : ''), opts.via);
  updates.metaAdAccountSelectedAt = now.toISOString();
  updates.metaAccountChoicePending = '';
  if (d.pageId) { updates.metaPageId = d.pageId; updates.pageName = d.pageName || ''; }
  if (d.pixelId) { updates.metaPixelId = d.pixelId; updates.pixelName = d.pixelName || ''; }
  return { persist: true, updates };
}

function accountLines(accounts) {
  return accounts.map((a) => `- ${a.name || '(unnamed)'} (${a.id})${a.status ? `, ${a.status}` : ''}`).join('\n');
}

/**
 * Plain-English refusal for an MCP caller: what happened, the accounts, and
 * the exact call to make next. No stack traces, no raw engine output.
 */
function choiceHeadline(reason, who) {
  switch (reason) {
    case 'unmatched': return `Meta discovery could not confirm which ad account belongs to ${who}, so nothing was saved.`;
    case 'no-account': return `Meta discovery found no ad account for ${who}, so nothing was saved.`;
    case 'multiple-matches': return `More than one Meta ad account is named like ${who}, so none was selected and nothing was saved.`;
    case 'stored-not-visible': return `The ad account ${who} was previously connected to is not visible to this Meta login. Nothing was changed: the previous account is still saved.`;
    case 'stored-shared': return `The ad account saved for ${who} is also connected to another brand and was never confirmed for ${who}, so it was not re-confirmed automatically.`;
    default: return `No Meta ad account is named like ${who}, so none was selected and nothing was saved.`;
  }
}

function mcpAccountChoiceMessage(brand, plan) {
  const who = brand ? `brand "${brand}"` : 'this brand';
  const head = choiceHeadline(plan.reason, who);
  const list = plan.accounts.length ? `\n\nAd accounts this Meta login can see:\n${accountLines(plan.accounts)}` : '';
  // REGRESSION GUARD (2026-12, motion, phase 2): the assistant must not pick.
  // Any id passed back is persisted as an explicit pin, so a model "helpfully"
  // choosing the most likely account would recreate the wrong-account
  // binding with a confident label. The binding is recorded as
  // metaAdAccountSource "assistant-explicit-id" either way.
  const next = `\n\nThe USER must choose which ad account is ${who}'s. Do not pick, guess or suggest an account on the user's behalf. ` +
    `Show the user this list and ask. Only after the user names the account in this conversation, call ` +
    `meta_setup_account({ brand: "${brand || '<brand>'}", adAccountId: "act_XXXXXXXXX" }) with exactly that id. ` +
    `The user can also choose it in the Merlin app: Magic panel, Meta tile.`;
  return head + list + next;
}

/**
 * OAuth login result -> app-side choice info. Strips the transient choice
 * fields (needsAccountChoice, accountChoiceReason, accounts, adAccountSource)
 * OUT of the result before applyExchangeResult persists it, and adds the
 * audit / pending-marker fields instead. Mutates `parsed`.
 * @returns {{needsAccountChoice: boolean, accountChoiceReason?: string, accounts?: Array}}
 */
function takeMetaAccountChoice(parsed, opts = {}) {
  if (!parsed || typeof parsed !== 'object') return { needsAccountChoice: false };
  const needs = parsed.needsAccountChoice === true;
  const reason = choiceReason(parsed);
  const accounts = sanitizeAccounts(parsed.accounts);
  const source = typeof parsed.adAccountSource === 'string' ? parsed.adAccountSource : '';
  delete parsed.needsAccountChoice;
  delete parsed.accountChoiceReason;
  delete parsed.accounts;
  delete parsed.adAccountSource;
  if (needs) {
    // Never let a needs-choice result carry an account id into the config.
    delete parsed.metaAdAccountId;
    delete parsed.adAccountName;
    delete parsed.metaPageId;
    delete parsed.pageName;
    delete parsed.metaPixelId;
    delete parsed.pixelName;
    parsed.metaAccountChoicePending = reason;
    return { needsAccountChoice: true, accountChoiceReason: reason, accounts };
  }
  if (parsed.metaAdAccountId) {
    const now = opts.now instanceof Date ? opts.now : new Date();
    parsed.metaAdAccountSource = auditSource(source, 'oauth');
    parsed.metaAdAccountSelectedAt = now.toISOString();
    parsed.metaAccountChoicePending = '';
  }
  return { needsAccountChoice: false };
}

// Brand-config keys that describe HOW and WHEN the brand's ad account was
// bound. Brand-scoped (BRAND_KEYS, Go brandScopedKeys) and cleared on Meta
// disconnect; never written to the global config.
const META_ACCOUNT_AUDIT_KEYS = ['metaAdAccountSource', 'metaAdAccountSelectedAt', 'metaAccountChoicePending'];

/** A copy of updates without the audit keys (brandless / global writes). */
function withoutMetaAccountAudit(updates) {
  const out = { ...(updates || {}) };
  for (const k of META_ACCOUNT_AUDIT_KEYS) delete out[k];
  return out;
}

// Confirmation strength of a recorded source. Only an explicit choice ranks.
const CONFIRMED_RANK = { 'user-choice': 2, 'assistant-explicit-id': 1 };

function normAccountId(id) {
  const s = typeof id === 'string' ? id.trim() : '';
  if (!s || s.startsWith('@@')) return '';
  return s.startsWith('act_') ? s.slice(4) : s;
}

/**
 * REGRESSION GUARD (2026-12, motion, phase 3: stored-shared prompt was not
 * one-time). Called by writeBrandTokens (main.js), the single brand-config
 * write every Meta save path goes through, with the brand's config as it is
 * on disk. When the incoming binding names the SAME ad account id that is
 * already stored, an existing metaAdAccountSource and metaAdAccountSelectedAt
 * are kept; only a different id, or an explicit choice at least as strong as
 * the recorded one ("user-choice" over anything, "assistant-explicit-id" over
 * anything but "user-choice"), changes them. Before this, a reconnect after
 * the user picked an account came back as engine source "stored", the write
 * replaced "user-choice" with "stored", and the engine's stored-shared rule
 * (meta_account_select.go, which treats only "user-choice" as confirmed)
 * asked again on the reconnect after that, forever.
 * Pure: returns a new updates object; never touches the id, page or pixel.
 */
function stickyMetaAccountAudit(existing, updates) {
  if (!updates || typeof updates !== 'object' || typeof updates.metaAdAccountSource !== 'string') return updates;
  if (!existing || typeof existing !== 'object') return updates;
  const prevSource = typeof existing.metaAdAccountSource === 'string' ? existing.metaAdAccountSource : '';
  const prevId = normAccountId(existing.metaAdAccountId);
  const nextId = normAccountId(updates.metaAdAccountId);
  if (!prevSource || !prevId || !nextId || prevId !== nextId) return updates;
  const nextRank = CONFIRMED_RANK[updates.metaAdAccountSource] || 0;
  const prevRank = CONFIRMED_RANK[prevSource] || 0;
  if (nextRank > 0 && nextRank >= prevRank) return updates;
  const out = { ...updates, metaAdAccountSource: prevSource };
  if (typeof existing.metaAdAccountSelectedAt === 'string' && existing.metaAdAccountSelectedAt) {
    out.metaAdAccountSelectedAt = existing.metaAdAccountSelectedAt;
  }
  return out;
}

module.exports = {
  META_ACCOUNT_AUDIT_KEYS,
  stickyMetaAccountAudit,
  withoutMetaAccountAudit,
  parseMetaDiscoverOutput,
  planMetaDiscoverPersist,
  mcpAccountChoiceMessage,
  sanitizeAccounts,
  takeMetaAccountChoice,
  CHOICE_REASONS,
};
