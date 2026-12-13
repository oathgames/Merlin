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

/**
 * Decide what (if anything) to persist.
 * @returns {{persist: true, updates: object} |
 *           {persist: false, reason: 'needs-account-choice'|'unmatched'|'no-account', accounts: Array}}
 */
function planMetaDiscoverPersist(d) {
  if (!d || typeof d !== 'object') return { persist: false, reason: 'no-account', accounts: [] };
  const accounts = sanitizeAccounts(d.accounts);
  if (d.needsAccountChoice === true) return { persist: false, reason: 'needs-account-choice', accounts };
  if (!d.adAccountId) return { persist: false, reason: 'no-account', accounts };
  if (d.adAccountMatched !== true && d.adAccountOnlyVisible !== true) {
    return { persist: false, reason: 'unmatched', accounts };
  }
  const updates = { metaAdAccountId: d.adAccountId, adAccountName: d.adAccountName || '' };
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
function mcpAccountChoiceMessage(brand, plan) {
  const who = brand ? `brand "${brand}"` : 'this brand';
  const head = plan.reason === 'unmatched'
    ? `Meta discovery could not confirm which ad account belongs to ${who}, so nothing was saved.`
    : plan.reason === 'no-account'
      ? `Meta discovery found no ad account for ${who}, so nothing was saved.`
      : `More than one Meta ad account is visible and none matches ${who} by name, so none was selected and nothing was saved.`;
  const list = plan.accounts.length ? `\n\nAd accounts this Meta login can see:\n${accountLines(plan.accounts)}` : '';
  const next = `\n\nAsk the user which account is ${who}'s, then call meta_setup_account({ brand: "${brand || '<brand>'}", adAccountId: "act_XXXXXXXXX" }) with that id. The adAccountId parameter is required here; never guess one.`;
  return head + list + next;
}

module.exports = {
  parseMetaDiscoverOutput,
  planMetaDiscoverPersist,
  mcpAccountChoiceMessage,
  sanitizeAccounts,
};
