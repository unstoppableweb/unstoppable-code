/**
 * Color-mode persistence keys for the web app's `next-themes` provider.
 *
 * The provider used to persist every brand under the single `next-themes`
 * default key (`theme`). It is now brand-scoped so two brands served from one
 * origin -- which happens in local development via `CANOPY_WEB_DEFAULT_BRAND`,
 * since production brands resolve by hostname -- cannot clobber each other's
 * choice.
 *
 * Renaming the key on its own would silently discard the persisted color mode
 * of every existing user exactly once. {@link buildThemeStorageMigrationScript}
 * carries the legacy value forward instead.
 *
 * The legacy key is deliberately LEFT IN PLACE rather than deleted. That single
 * decision buys three properties:
 *
 *   - **Rollback safety.** The previous release reads only `theme`. Deleting it
 *     would mean a deployment rollback silently drops every user's persisted
 *     mode, which makes the rollout effectively one-way.
 *   - **Order independence.** Each brand seeds itself from the surviving legacy
 *     value the first time it loads, so the outcome does not depend on which
 *     brand a user happens to visit first on a shared origin. Nothing needs to
 *     know the full brand list.
 *   - **No orphan fan-out.** Only the brand actually being served gets a key,
 *     rather than writing one dead key per brand on every origin.
 *
 * Known bounded limitation: if a user is rolled back, changes their mode (which
 * writes the legacy key), and is then rolled forward again, the brand-scoped
 * value already written by the first rollout wins and the rollback-window change
 * is lost. Reconciling that would need versioned migration state, which is not
 * worth it for a color-mode preference.
 *
 * RETIREMENT: this migration exists only to carry pre-brand-scoped values
 * forward. Once the rename has been live long enough that no meaningful
 * population still holds a legacy `theme` value (roughly one full session
 * lifetime; revisit after 2027-03-01), delete this module and the
 * `brand-theme-storage-migration` script in `app/layout.tsx`. That cleanup is
 * also the point at which the surviving legacy key should be removed.
 *
 * The same cleanup must also touch the CAPTURE side, which depends on this
 * shim: `apps/desktop-app/tests/electron/captureMode.mjs` seeds the legacy
 * `theme` key so before-stage capture specs (`can-2527-digest-anchors-on-demand`
 * via `CAN2527_BEFORE_REPO_ROOT`, `can-1939-landing-hero` via
 * `CAN1939_WEB_APP_DIR`) can drive a pre-change tree. Removing this shim
 * without removing that seed leaves those specs silently rendering the brand
 * default while still labelling the artifact with the requested mode.
 */
import { BRAND_COLOR_MODES } from '@canopy/protocol/brand';

export const LEGACY_THEME_STORAGE_KEY = 'theme';

/** The brand-scoped `localStorage` key `next-themes` persists the mode under. */
export function brandThemeStorageKey(brandId: string): string {
  return `${brandId}-theme`;
}

/**
 * Serializes a string for embedding in an inline `<script>` body.
 *
 * `JSON.stringify` escapes quotes and backslashes but NOT `<`, so a value
 * containing `</script>` would terminate the element during HTML parsing. Brand
 * ids are repo-owned and validated lower-kebab, so this is defense in depth for
 * a `dangerouslySetInnerHTML` payload rather than a reachable hole today.
 */
function encodeForInlineScript(value: string): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/**
 * Builds the one-time migration executed before `next-themes` reads storage.
 *
 * This must run *synchronously* and *before* the `next-themes` inline script,
 * so it is injected as a blocking `<script>` earlier in `<body>` rather than
 * from an effect -- effects run after hydration, by which point the provider
 * has already resolved (and applied) the wrong mode.
 *
 * Idempotent by construction: it only writes when the brand-scoped key is
 * absent, so a mode the user picked after migrating is never overwritten. Every
 * access is wrapped because `localStorage` throws in some privacy modes.
 *
 * The carried-forward value is validated against {@link BRAND_COLOR_MODES}.
 * `theme` is the most generic key in `localStorage` and `brands/canopy` claims
 * `localhost`, so an unrelated app on the same dev port can leave an arbitrary
 * string there -- and `next-themes` hands its stored value straight to
 * `classList.add()` without validating it.
 *
 * NOTE on that constant: `BRAND_COLOR_MODES` is strictly the contract for a
 * brand's *default* mode, whereas this whitelist governs a *persisted
 * next-themes value*. The two coincide because `components/theme-provider.tsx`
 * mounts the provider WITHOUT a `themes` prop, so next-themes' own set is
 * exactly `light | dark | system`. If the provider ever gains a `themes` list,
 * this whitelist must be widened to match it or the migration will start
 * silently discarding legitimate persisted values.
 */
export function buildThemeStorageMigrationScript(brandId: string): string {
  const nextKey = encodeForInlineScript(brandThemeStorageKey(brandId));
  const legacyKey = encodeForInlineScript(LEGACY_THEME_STORAGE_KEY);
  const allowedModes = BRAND_COLOR_MODES.map(encodeForInlineScript).join(',');
  // Note the legacy key is READ but never removed -- see the module comment.
  return `(function(){try{var n=${nextKey};if(localStorage.getItem(n)!==null)return;var v=localStorage.getItem(${legacyKey});if([${allowedModes}].indexOf(v)===-1)return;localStorage.setItem(n,v);}catch(e){}})();`;
}
