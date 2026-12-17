// OAuth persistence helpers. Pure functions extracted from main.js so they
// can be unit-tested without booting the Electron runtime. Imported by main.js
// at module load; the actual vaultPut side-effect is injected from the caller.

const VAULT_SENSITIVE_KEYS = [
  'metaAccessToken',
  // Opt-in "Connect Instagram creators" token (2026-12-08,
  // meta_instagram_creators.go). A Meta user token: vaulted, never plaintext.
  'metaInstagramCreatorsToken',
  'tiktokAccessToken',
  'tiktokRefreshToken',
  'googleAccessToken',
  'googleRefreshToken',
  // Google Ads developer token — a Google-console-issued secret, not an
  // OAuth token. Previously missing from this list: save-config-field
  // (which accepted it via CONFIG_FIELD_ALLOWLIST) wrote it as plaintext
  // to merlin-config.json / .merlin-config-<brand>.json. REGRESSION GUARD
  // (2026-04-23, codex review): covered by the allowlist cross-check
  // test below — do not remove without also removing it from the allowlist.
  'googleAdsDeveloperToken',
  'shopifyAccessToken',
  'klaviyoAccessToken',
  'klaviyoRefreshToken',
  'klaviyoApiKey',
  // Mailchimp Marketing API key (shipped v1.22.x via API_KEY_PLATFORMS).
  // Same sensitivity profile as klaviyoApiKey — read/write access to
  // audiences and campaigns; format `<32-hex>-<datacenter>`. Per-brand
  // vault scope so each brand can connect a different Mailchimp account.
  'mailchimpApiKey',
  'amazonAccessToken',
  'amazonRefreshToken',
  'pinterestAccessToken',
  'pinterestRefreshToken',
  'snapchatAccessToken',
  'snapchatRefreshToken',
  'linkedinAccessToken',
  'linkedinRefreshToken',
  'threadsAccessToken',
  'twitterAccessToken',
  'twitterRefreshToken',
  // X Ads API (OAuth 1.0a, binary twitter-login path): the token secret
  // signs every request alongside the token, and the selected ad account
  // and X user id are vaulted brand-scoped by the Go side, so a disconnect
  // must vaultDelete them or the entries are orphaned.
  'twitterAccessTokenSecret',
  'twitterAdAccountId',
  'twitterUserId',
  'etsyAccessToken',
  'etsyRefreshToken',
  'redditAccessToken',
  'redditRefreshToken',
  // Stripe Connect read-only token — a live API key even in read-only mode.
  // REGRESSION GUARD (2026-04-17, v1.4 Stripe review Cipher #1):
  //   runStripeLogin used to write stripeAccessToken in plaintext to
  //   merlin-config.json. Do NOT remove this from the list.
  'stripeAccessToken',
  // API keys that were previously left in plaintext — adversarial review
  // found these are just as sensitive as OAuth tokens.
  'falApiKey',
  'elevenLabsApiKey',
  'heygenApiKey',
  'arcadsApiKey',
  // Foreplay ad-library API key. Same story as googleAdsDeveloperToken —
  // in CONFIG_FIELD_ALLOWLIST but previously missing here, so every paste
  // landed on disk in plaintext.
  'foreplayApiKey',
  // TrendTrack ecommerce-intelligence API key (Bearer token, shipped
  // v1.18.11). Same sensitivity profile as Foreplay — workspace-scope
  // key with a monthly credit budget; if the key leaks the attacker
  // can drain credits or scrape data on the user's dime. Universal
  // scope (one key per user, applies to every brand). Stored under
  // _global/trendtrackApiKey in the vault.
  'trendtrackApiKey',
  // Postscript SMS marketing API key (BYOK tile, shipped v1.18.0).
  // REGRESSION GUARD (2026-04-27, postscript-save-broken incident): the
  // initial v1.18.0 ship added 'postscript' to renderer.js
  // API_KEY_PLATFORMS but forgot BOTH this list and CONFIG_FIELD_ALLOWLIST,
  // so every Save click in the Magic-panel modal hit a silent
  // "Unknown config field" rejection in main.js's save-config-field
  // handler. Paid users saw "I clicked Save and nothing happened." The
  // allowlist cross-check test below was scoped to "every allowlisted
  // sensitive-shape key is vaulted" — the inverse direction ("every
  // BYOK tile in API_KEY_PLATFORMS reaches the allowlist") was added
  // in this same release as a stronger guard so the next BYOK tile
  // can't ship with the same omission.
  'postscriptApiKey',
  // AppLovin reporting keys (BYOK tile, shipped v1.18.0). Two
  // independent keys — MAX (publisher report) and AppDiscovery
  // (advertiser report). Same incident class as Postscript above:
  // the tile was wired in renderer.js but the allowlist + vault lists
  // were never updated, so saving either key silently failed. The
  // right-click "Use my API key" override modal collected both keys
  // in one shot but the per-key save call still hit the rejection.
  'applovinMaxReportKey',
  'applovinAdReportKey',
  // Microsoft Clarity Data Export API token (brand-scoped JWT). The Go
  // binary persists it via VaultPut on clarity-verify, but it is listed
  // here so the disconnect-platform handler's vaultDelete fires for it
  // and isSensitiveConfigKey treats it as a never-plaintext credential.
  'clarityApiToken',
  // PostHog Personal API Key (brand-scoped Bearer token). The Go binary
  // persists it via VaultPut on posthog-verify; listed here so the
  // disconnect-platform handler's vaultDelete fires for it. The companion
  // posthogProjectId / posthogHost fields are non-secret identifiers and
  // are NOT listed here (same treatment as shopifyStore).
  'posthogApiKey',
  // Alia public API key (brand-scoped, aggregate read-only analytics).
  'aliaApiKey',
  // Triple Whale — both credential paths are live Bearer tokens. The Go
  // binary persists them via VaultPut on triplewhale-login / -verify-key, but
  // they are listed here so isSensitiveConfigKey treats them as never-plaintext
  // and the disconnect handler's vaultDelete fires. triplewhaleShopDomain is a
  // non-secret identifier (same treatment as shopifyStore / posthogProjectId)
  // and is intentionally NOT listed.
  'triplewhaleAccessToken',
  'triplewhaleRefreshToken',
  'triplewhaleApiKey',
  // OpenAI / ChatGPT Ads API key — authorizes real ad spend; never plaintext.
  'openaiAdsApiKey',
  // Unity Ads service account (authorizes real ad spend) plus the org and
  // default app it is bound to. The engine vaults all four brand-scoped
  // (unity_ads.go unityAdsVaultPersist); the tile saves them only after
  // unity-ads-verify succeeds, never through save-config-field.
  'unityAdsKeyId',
  'unityAdsSecretKey',
  'unityAdsOrgId',
  'unityAdsApplicationId',
  // Rokt BYOK reporting credentials — the brand's own Rokt App ID/Secret +
  // account id, vaulted brand-scoped (the App Secret signs the token exchange).
  'roktAppId',
  'roktAppSecret',
  'roktAccountId',
  // Rakuten Advertising Reporting API connection, saved by the Rakuten
  // connect modal (renderer.js showRakutenConnectModal), which splits the
  // report's "Get API" link. The token is the secret; the report keys,
  // locale and network are vaulted with it (same treatment as roktAccountId)
  // so a brand's whole connection lives brand-scoped in one place.
  'rakutenReportToken',
  'rakutenReportKey',
  'rakutenTransactionsReportKey',
  'rakutenReportLocale',
  'rakutenNetwork',
  // impact.com Brand API connection, saved by the impact.com connect modal
  // (renderer.js showImpactConnectModal). The Auth Token is the secret; the
  // Account SID and default program are vaulted with it (same treatment as
  // roktAccountId) so a brand's whole connection lives brand-scoped.
  'impactAccountSid',
  'impactAuthToken',
  'impactProgramId',
  // Yotpo BYOK reporting credentials (App Key + Secret Key), saved by the
  // 2-step Yotpo connect modal (renderer.js showYotpoConnectModal).
  'yotpoAppKey',
  'yotpoSecretKey',
  // Sesami BYOK booking credentials (Personal Access Token + Client ID +
  // Shop ID), saved by the 3-step Sesami connect modal.
  'sesamiApiKey',
  'sesamiClientId',
  'sesamiShopId',
  // Faire wholesale API token (X-FAIRE-ACCESS-TOKEN), saved by the masked
  // API_KEY_PLATFORMS tile.
  'faireApiToken',
  // QuickBooks OAuth tokens (binary quickbooks-login path). realmId is
  // vaulted brand-scoped by the Go side (same treatment as shopifyStore) —
  // it MUST be listed here or disconnect-platform's vaultDelete skips it
  // and the entry is orphaned forever. tokenExpiresAt is a non-secret
  // plaintext field — allowlist only, below.
  'quickbooksAccessToken',
  'quickbooksRefreshToken',
  'quickbooksRealmId',
  // Snapchat Marketing API (binary snapchat-login path). The ad account and
  // organization ids are vaulted brand-scoped by the Go side (same treatment
  // as quickbooksRealmId), so they are listed here for the same reason: a
  // disconnect must vaultDelete them or the entries are orphaned.
  'snapchatAdAccountId',
  'snapchatOrganizationId',
  // ShipStation BYOK credentials (API Key + API Secret — HTTP Basic pair),
  // saved by the 2-step ShipStation connect modal.
  'shipStationApiKey',
  'shipStationApiSecret',
  // Loop Returns API key, saved by the masked API_KEY_PLATFORMS tile.
  'loopApiKey',
  // Cin7 BYOK credentials (Account ID + Application Key), saved by the
  // 2-step Cin7 connect modal.
  'cin7AccountId',
  'cin7ApplicationKey',
  // Gorgias BYOK credentials (subdomain + account email + REST API key,
  // an HTTP Basic pair), saved by the 3-step Gorgias connect modal. The
  // email is personal data, so all three are vaulted, not plaintext.
  'gorgiasDomain',
  'gorgiasEmail',
  'gorgiasApiKey',
  'googleApiKey',
  'slackBotToken',
  'slackWebhookUrl',
];

// CONFIG_FIELD_ALLOWLIST — every key `save-config-field` will accept from the
// renderer. Kept here (rather than main.js) so the allowlist cross-check
// test below can run without booting Electron. Drift between this list and
// VAULT_SENSITIVE_KEYS silently leaks plaintext on every API-key paste;
// the regression test at the bottom of oauth-persist.test.js catches it.
const CONFIG_FIELD_ALLOWLIST = new Set([
  'metaAccessToken', 'metaAdAccountId', 'metaPageId', 'metaPixelId', 'metaConfigId',
  'tiktokAccessToken', 'tiktokAdvertiserId', 'tiktokPixelId',
  'shopifyStore', 'shopifyAccessToken',
  'googleAccessToken', 'googleRefreshToken', 'googleAdsCustomerId', 'googleAdsDeveloperToken', 'googleApiKey',
  'amazonAccessToken', 'amazonRefreshToken', 'amazonProfileId', 'amazonSellerId',
  'klaviyoAccessToken', 'klaviyoApiKey',
  'mailchimpApiKey',
  'pinterestAccessToken', 'pinterestRefreshToken',
  'falApiKey', 'elevenLabsApiKey', 'heygenApiKey', 'arcadsApiKey', 'foreplayApiKey', 'trendtrackApiKey',
  // Postscript + AppLovin BYOK API keys. Shipped in v1.18.0 but the
  // allowlist update was missed — see VAULT_SENSITIVE_KEYS comment block
  // above for the full incident writeup. Without these entries the
  // save-config-field handler returns 'Unknown config field' and the
  // Magic-panel modal save click silently fails.
  'postscriptApiKey', 'applovinMaxReportKey', 'applovinAdReportKey',
  'openaiAdsApiKey',
  // Triple Whale BYOK personal API key (Settings → API Keys). The brand can
  // also connect via OAuth; this is the paste-a-key path used by the masked
  // tile. Mirrored in VAULT_SENSITIVE_KEYS so the key is vaulted, never
  // written to merlin-config.json in plaintext.
  'triplewhaleApiKey',
  // Microsoft Clarity Data Export API token (brand-scoped). Saved by the masked
  // API_KEY_PLATFORMS tile (renderer.js). Already in VAULT_SENSITIVE_KEYS so it
  // is vaulted, never plaintext; it was previously absent HERE because Clarity
  // only connected via the agent (clarity-verify); adding the tile requires it
  // in this allowlist or save-config-field rejects the paste with "Unknown
  // config field" (the postscript-save-broken incident class above).
  'clarityApiToken',
  // PostHog BYOK product-analytics creds, saved by the 3-step PostHog connect
  // modal (renderer.js showPosthogConnectModal). posthogApiKey is the secret
  // (also in VAULT_SENSITIVE_KEYS, vaulted); posthogProjectId + posthogHost are
  // non-secret identifiers (NOT in VAULT_SENSITIVE_KEYS, same as shopifyStore).
  // All three must be HERE or save-config-field rejects the paste with "Unknown
  // config field" (the postscript-save-broken incident class above).
  'posthogApiKey', 'posthogProjectId', 'posthogHost',
  'aliaApiKey',
  // Rokt BYOK reporting credentials (App ID / App Secret / Account ID), saved
  // by the 3-step Rokt connect modal. All three mirrored in VAULT_SENSITIVE_KEYS.
  'roktAppId', 'roktAppSecret', 'roktAccountId',
  // Rakuten Advertising Reporting API connection (token + report keys +
  // locale + network), saved by the Rakuten connect modal. All five mirrored
  // in VAULT_SENSITIVE_KEYS.
  'rakutenReportToken', 'rakutenReportKey', 'rakutenTransactionsReportKey', 'rakutenReportLocale', 'rakutenNetwork',
  // impact.com Brand API connection (Account SID + Auth Token + optional
  // default program), saved by the impact.com connect modal. All three
  // mirrored in VAULT_SENSITIVE_KEYS.
  'impactAccountSid', 'impactAuthToken', 'impactProgramId',
  // Yotpo / Sesami / Faire / ShipStation / Loop Returns / Cin7 BYOK
  // credentials, saved by the custom multi-step connect modals and the
  // masked API_KEY_PLATFORMS tiles (renderer.js). All mirrored in
  // VAULT_SENSITIVE_KEYS above.
  'yotpoAppKey', 'yotpoSecretKey',
  'sesamiApiKey', 'sesamiClientId', 'sesamiShopId',
  'faireApiToken',
  'shipStationApiKey', 'shipStationApiSecret',
  'loopApiKey',
  'cin7AccountId', 'cin7ApplicationKey', 'cin7Product',
  'gorgiasDomain', 'gorgiasEmail', 'gorgiasApiKey',
  // QuickBooks OAuth tokens + non-secret identifiers. The tokens are
  // vaulted (VAULT_SENSITIVE_KEYS); realmId / tokenExpiresAt / useSandbox
  // are non-secret identifiers (same treatment as shopifyStore) — they
  // must still be allowlisted so save-config-field and the OAuth persist
  // path accept them.
  'quickbooksAccessToken', 'quickbooksRefreshToken',
  'quickbooksRealmId', 'quickbooksTokenExpiresAt', 'quickbooksUseSandbox',
  // Snapchat Marketing API: tokens + ids are vaulted (VAULT_SENSITIVE_KEYS);
  // tokenExpiresAt is a non-secret plaintext field that drives the proactive
  // refresh of Snap's 1-hour access tokens.
  'snapchatAccessToken', 'snapchatRefreshToken',
  'snapchatAdAccountId', 'snapchatOrganizationId', 'snapchatTokenExpiresAt',
  // X Ads API: OAuth 1.0a token pair + selected ad account + user id, all
  // vaulted (VAULT_SENSITIVE_KEYS).
  'twitterAccessToken', 'twitterAccessTokenSecret', 'twitterAdAccountId', 'twitterUserId',
  'slackBotToken', 'slackWebhookUrl', 'slackChannel',
  'discordGuildId', 'discordChannelId',
  'productName', 'productUrl', 'productDescription', 'vertical', 'outputDir',
  'maxDailyAdBudget', 'maxMonthlyAdSpend', 'autoPublishAds', 'blogPublishMode',
  'qualityGate', 'falModel', 'imageModel', 'startAtLogin', 'dailyAdBudget',
]);

// isSensitiveConfigKey — single source of truth for "does this key need
// the vault?" Shared between save-config-field and any future config-ingest
// IPC so a new secret path can't skip the vault by accident.
function isSensitiveConfigKey(key) {
  return typeof key === 'string' && VAULT_SENSITIVE_KEYS.includes(key);
}

function isVaultRedactionMarker(value) {
  return typeof value === 'string' && value.trim().toLowerCase() === '[stored securely]';
}

// Split the binary's login JSON into (a) non-sensitive public fields for the
// brand config file and (b) vault placeholders for sensitive tokens.
//
// Binary-redacted values (`[stored securely]`) mean the Go binary already
// persisted the real token to the vault. We MUST still emit a placeholder
// for the brand config so getConnections resolves via readBrandConfig's
// vault fallback on the first read after OAuth — without it, brand config
// has no entry for the key and tile greenness silently depends on global
// config inheritance, which breaks across disconnect/reconnect cycles.
//
// REGRESSION GUARD (2026-04-17, v1.4 Google Ads tile-not-green fix):
// Previously this function `continue`d on redaction markers, emitting NO
// placeholder for sensitive keys. The brand config ended up with only
// discovery-derived public fields (googleAdsCustomerId, metaAdAccountId)
// and no token reference. Greenness depended on
// `readBrandConfig -> vaultGet(brand,...) || vaultGet('_global',...)`
// inheriting the placeholder from the global config file — works on first
// connect, fails the moment disconnect-platform clears the global
// placeholder (brand vault is untouched but the reference is gone, so the
// tile flips gray even while the token is live in _global vault). Always
// emitting the placeholder makes the brand config self-sufficient.
function splitOAuthPersistFields(vaultBrand, result, vaultPut) {
  const publicFields = {};
  const placeholders = {};
  for (const [k, v] of Object.entries(result || {})) {
    if (VAULT_SENSITIVE_KEYS.includes(k)) {
      if (isVaultRedactionMarker(v)) {
        placeholders[k] = `@@VAULT:${k}@@`;
        continue;
      }
      if (typeof vaultPut === 'function') vaultPut(vaultBrand, k, v);
      placeholders[k] = `@@VAULT:${k}@@`;
    } else {
      publicFields[k] = v;
    }
  }
  return { publicFields, placeholders };
}

module.exports = {
  VAULT_SENSITIVE_KEYS,
  CONFIG_FIELD_ALLOWLIST,
  isSensitiveConfigKey,
  isVaultRedactionMarker,
  splitOAuthPersistFields,
};
