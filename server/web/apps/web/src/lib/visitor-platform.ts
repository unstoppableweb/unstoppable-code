/**
 * Visitor platform detection shared by the `/download` server component and the
 * landing hero client component.
 *
 * Deliberately pure and DOM-free: every function that inspects a user agent
 * takes the string as an argument, so the same rules apply on the server (from
 * the `user-agent` request header) and in the browser.
 */

/** Mobile platforms that can have an app-store listing. */
export type MobileVisitorPlatform = 'ios' | 'android';

/** Every platform we can tell apart from a user-agent string. */
export type VisitorPlatform =
  | MobileVisitorPlatform
  | 'windows'
  | 'mac'
  | 'linux';

/**
 * Classify a user-agent string.
 *
 * Match mobile platforms before desktop Linux: Android user agents contain
 * `Linux; Android …`. iPadOS in desktop mode sends a Macintosh user agent,
 * so `mac` stays the catch-all.
 */
export function detectVisitorPlatform(userAgent: string): VisitorPlatform {
  if (/android/i.test(userAgent)) {
    return 'android';
  }
  if (/iphone|ipad|ipod/i.test(userAgent)) {
    return 'ios';
  }
  if (/windows/i.test(userAgent)) {
    return 'windows';
  }
  if (/linux/i.test(userAgent)) {
    return 'linux';
  }
  return 'mac';
}

/** Narrow a `VisitorPlatform` to the two that have store listings. */
export function isMobileVisitorPlatform(
  platform: VisitorPlatform,
): platform is MobileVisitorPlatform {
  return platform === 'ios' || platform === 'android';
}

/**
 * Browser-only refinement of {@link detectVisitorPlatform}.
 *
 * An iPad in desktop mode sends a Macintosh user agent and Safari sends no
 * Client Hints, so there is no server-side signal at all. `navigator
 * .maxTouchPoints` is the one available tiebreaker: a Mac reports `0`, an iPad
 * in desktop mode reports `5`.
 *
 * Consequence: an iPad gets desktop-first ordering on `/download` (server) but
 * the App Store CTA in the hero (client). That is correct — an iPad cannot run
 * the desktop app.
 *
 * The refinement is scoped to user agents that actually claim Macintosh, not to
 * the whole `'mac'` bucket. `'mac'` is the *catch-all* for anything
 * unrecognized, so Chrome OS (`X11; CrOS …`) lands there too —
 * and a touchscreen Chromebook reports `maxTouchPoints: 5`. Without the
 * `macintosh` check it would be handed an App Store CTA for a device that
 * cannot install from it, which is the same wrong-platform handoff this module
 * exists to fix.
 */
export function detectBrowserVisitorPlatform(): VisitorPlatform {
  if (typeof navigator === 'undefined') {
    return 'mac';
  }
  const platform = detectVisitorPlatform(navigator.userAgent);
  if (
    platform === 'mac' &&
    /macintosh/i.test(navigator.userAgent) &&
    (navigator.maxTouchPoints ?? 0) > 1
  ) {
    return 'ios';
  }
  return platform;
}
