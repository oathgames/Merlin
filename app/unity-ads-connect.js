// Unity Ads tile: verify the pasted service account with the engine, then save
// it. Pure over injected dependencies so the success and failure paths are
// unit-tested without Electron (mcp-unity-ads-reachability.test.js); main.js
// wires the real execFile, temp-file and persistConfigField in.
//
// REGRESSION GUARD (2026-12-17, unity-ads): mirror of verify-openai-ads-key.
// The three pasted values (Key ID, Secret Key, Organization core ID) are saved
// only after the engine's unity-ads-verify accepts them, so a typo or a
// service account without roles never turns the tile green. The engine runs
// against a throwaway temp config (deleted right after) so none of its own
// writes land on a real config; the authoritative save is persist() (vault +
// @@VAULT placeholder, brand-scoped). The secret reaches the engine only in
// the --cmd argument and is never logged or returned. A failure returns only
// the engine's friendly [ERROR] line, which the renderer still passes through
// friendlyErrorPlain (Rule 6). The default app id and the detected API
// generation come from the verify result; a reconnect without a single
// default app clears the old one so another organization's app is never used.

'use strict';

const UNITY_GENERATIONS = new Set(['unified', 'legacy', 'unknown']);

// Keys saved on success, in order. The first four are vaulted
// (VAULT_SENSITIVE_KEYS); unityAdsApiGeneration is plain config.
const UNITY_SAVED_KEYS = Object.freeze(['unityAdsKeyId', 'unityAdsSecretKey', 'unityAdsOrgId', 'unityAdsApplicationId', 'unityAdsApiGeneration']);

function parseUnityVerifyResult(stdout) {
  const text = String(stdout || '');
  const at = text.indexOf('Connected!');
  const start = text.indexOf('{', at >= 0 ? at : 0);
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(text.slice(start, end + 1));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

function validateUnityInputs(keyIdRaw, secretRaw, orgIdRaw) {
  const keyId = typeof keyIdRaw === 'string' ? keyIdRaw.trim() : '';
  const secret = typeof secretRaw === 'string' ? secretRaw.trim() : '';
  const orgId = typeof orgIdRaw === 'string' ? orgIdRaw.trim() : '';
  if (!keyId || !secret || !orgId) return { error: 'Unity Ads needs all three: Key ID, Secret Key and Organization core ID.' };
  if (keyId.length > 512 || secret.length > 2048) return { error: 'That Unity key looks too long. Paste the Key ID and Secret Key exactly as Unity shows them.' };
  if (!/^[0-9]{1,32}$/.test(orgId)) return { error: 'The Organization core ID is a number. Find it in the Unity dashboard under Settings, then Organization.' };
  return { keyId, secret, orgId };
}

// deps: {
//   runEngine(cmdJson) -> Promise<{ err, stdout, stderr }>  (temp config handled by caller)
//   persist(key, value, brandName)                           (throws on failure)
//   log(...args)                                             (console.error)
// }
async function verifyAndSaveUnityAds(keyIdRaw, secretRaw, orgIdRaw, brandName, deps) {
  const v = validateUnityInputs(keyIdRaw, secretRaw, orgIdRaw);
  if (v.error) return { success: false, error: v.error };
  const log = (deps && deps.log) || (() => {});
  const cmd = JSON.stringify({ action: 'unity-ads-verify', brand: brandName || '', unityAdsKeyId: v.keyId, unityAdsSecretKey: v.secret, unityAdsOrgId: v.orgId });
  let outcome;
  try {
    outcome = await deps.runEngine(cmd);
  } catch (e) {
    log('[unity-ads-verify] engine run failed:', e && e.message);
    return { success: false, error: 'Could not check those details. Please try again.' };
  }
  if (!outcome || outcome.err) {
    // The engine's fatal line is "[ERROR] <friendly reason>". Surface only that
    // line; the sanitized "[unity_ads] HTTP <status>" detail stays in the log.
    const lines = String((outcome && outcome.stderr) || '').split(/\r?\n/);
    const errLine = lines.map((l) => l.replace(/^.*\[ERROR\]\s*/, '')).filter((l, i) => /\[ERROR\]/.test(lines[i])).pop();
    log('[unity-ads-verify] verify failed:', lines.filter((l) => /\[unity_ads\]/.test(l)).join(' | ') || 'no HTTP detail');
    return { success: false, error: errLine || 'Unity did not accept those details. Check the Key ID, Secret Key and Organization core ID.' };
  }
  const result = parseUnityVerifyResult(outcome.stdout);
  if (!result) return { success: false, error: 'Unity accepted the key, but Merlin could not read the result. Please try again.' };
  const generation = UNITY_GENERATIONS.has(result.unityAdsApiGeneration) ? result.unityAdsApiGeneration : 'unknown';
  const appId = typeof result.unityAdsApplicationId === 'string' && /^[0-9a-fA-F-]{8,64}$/.test(result.unityAdsApplicationId)
    ? result.unityAdsApplicationId : '';
  const values = { unityAdsKeyId: v.keyId, unityAdsSecretKey: v.secret, unityAdsOrgId: v.orgId, unityAdsApplicationId: appId, unityAdsApiGeneration: generation };
  try {
    for (const k of UNITY_SAVED_KEYS) deps.persist(k, values[k], brandName);
  } catch (e) {
    log('[unity-ads-verify] save failed:', e && e.message);
    return { success: false, error: 'Could not save that. Please try again.' };
  }
  const apps = Array.isArray(result.apps) ? result.apps : [];
  const warnings = (Array.isArray(result.warnings) ? result.warnings : [])
    .filter((w) => typeof w === 'string').map((w) => w.slice(0, 400)).slice(0, 5);
  return { success: true, generation, appCount: apps.length, defaultApp: !!appId, reporting: result.statsAccess === true, warnings };
}

module.exports = { verifyAndSaveUnityAds, parseUnityVerifyResult, validateUnityInputs, UNITY_SAVED_KEYS };
