import {
  DEFAULT_LAYOUT_TIER,
  type LayoutTier,
} from '@canopy/ui-shared/lib/layout-tier';

/**
 * Server-safe UA gate for surfaces that only make sense on desktop browsers
 * (CAN-2361: the share pages skip the desktop deep-link CTA island on
 * phones/tablets — the mobile app has no share handler and /download carries
 * the store badges). Plain module by design: server components cannot call
 * functions exported from a `'use client'` file.
 *
 * iPadOS 13+ Safari in its default desktop mode is INTENTIONALLY treated as
 * desktop: its UA is byte-identical to macOS Safari (no `iPad`/`Mobile`
 * token), so no server-side UA test can separate them. Those users see the
 * Install CTA; the scheme click no-ops and the fallback lands on /download,
 * which carries the store badges — the correct destination for a tablet.
 */
export function isMobileUserAgent(userAgent: string | null): boolean {
  return userAgent !== null && /android|iphone|ipad|ipod/i.test(userAgent);
}

/**
 * Seeds {@link LayoutTier} from the request User Agent, for the first painted
 * frame only.
 *
 * `useMediaQuery` has no width during server render, so it answers `false`
 * ("not mobile") for its server snapshot and for the first client snapshot.
 * The consequence on a phone is a visible snap: SSR paints the desktop shell
 * with no mobile top bar and inline composer chips, then the `matchMedia`
 * subscription resolves and the whole surface swaps. The server already knows
 * the answer well enough to avoid that, and has been throwing it away.
 *
 * This is a FIRST-PAINT SEED, not a source of truth. The client's `matchMedia`
 * subscription takes over as soon as it resolves and wins any disagreement —
 * a UA string cannot know a viewport width, only its most likely order of
 * magnitude.
 *
 * Tier assignment, and why each one:
 *
 * - `phone` for iPhone / iPod, and for Android UAs carrying the `Mobile`
 *   token. Android puts `Mobile` in phone UAs and omits it on tablets, which
 *   is the only signal the string offers.
 * - `tablet` for iPad and for Android without `Mobile`. Tablets land inside the
 *   historical `useIsMobile()` band, so POST-HYDRATION they keep exactly the
 *   treatment they have today. The first frame is a different matter — see the
 *   tablet-band caveat below, which is a real regression for landscape.
 * - `desktop` for everything else, including iPadOS Safari in its default
 *   desktop mode. That UA is byte-identical to macOS Safari (see the note on
 *   {@link isMobileUserAgent}), so no server-side test can separate them; the
 *   client subscription corrects it on the first frame after hydration.
 *
 * THE KNOWN IMPERFECT CASE IS THE WHOLE TABLET BAND, in both directions.
 *
 * A UA identifies a device class; it cannot report a viewport width. A tablet
 * therefore seeds `tablet` regardless of how wide it actually is, and the
 * tablet band ends at 1023px:
 *
 * - **Landscape iPad** (1180–1366 CSS px), and a 12.9" iPad in portrait
 *   (1024px), are in the DESKTOP band. They now hydrate the mobile shell and
 *   then snap to desktop. Before this seed they painted desktop from the server
 *   and already matched, so this is a NEW snap in the opposite direction from
 *   the one the seed removes.
 * - **Token-less Android** has the same shape: many Android tablets are 1280
 *   CSS px in landscape.
 * - Smaller tablets in portrait (iPad mini 744px, iPad 10.9" 820px) are the
 *   cases the seed gets right.
 *
 * So the tablet seed is a net improvement in portrait and a net regression in
 * landscape, and it is accepted rather than fixed because every available fix
 * is worse:
 *
 * - Seeding `desktop` for tablets would put this function into open
 *   disagreement with {@link isMobileUserAgent}, which classifies every
 *   `android`/`ipad` UA as mobile for the CAN-2361 share-page gate. Since
 *   `useIsMobile()` is re-expressed on this tier, the two gates would answer
 *   differently about the same request. A test pins them in agreement precisely
 *   so that trade cannot be made by accident.
 * - The seed is only ever ONE frame and `matchMedia` corrects it immediately; a
 *   boundary violation between the two gates would be permanent.
 *
 * The real fix is to stop guessing: seed from an actual viewport width (a
 * client-set cookie, or a pre-hydration inline script) rather than from the UA.
 * That is a larger change than this module, and until it lands the phone case —
 * which is both the most common and the one the UA can actually determine — is
 * the one worth getting right.
 */
export function layoutTierForUserAgent(userAgent: string | null): LayoutTier {
  if (userAgent === null) {
    return DEFAULT_LAYOUT_TIER;
  }
  if (/iphone|ipod/i.test(userAgent)) {
    return 'phone';
  }
  if (/ipad/i.test(userAgent)) {
    return 'tablet';
  }
  if (/android/i.test(userAgent)) {
    return /mobile/i.test(userAgent) ? 'phone' : 'tablet';
  }
  return DEFAULT_LAYOUT_TIER;
}
