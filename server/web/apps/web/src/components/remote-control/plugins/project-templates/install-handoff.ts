'use client';

/**
 * Evidence that THIS browser pressed Install on the lander.
 *
 * The resume route runs an install with no further gesture, which is the whole
 * point of the one-click flow — and also its one sharp edge. The route's URL
 * carries nothing private: a share id that is public by definition and the
 * content hash the lander renders. So anyone who publishes a Blueprint can hand
 * out `/share/project-templates/<id>/install?h=<hash>` directly, and without this
 * marker a signed-in visitor who merely OPENS that link has the Blueprint
 * installed and is dropped into `/chat` with it selected and a composer armed —
 * their next message then runs against the author's instructions, skills, and
 * plugin selections, having never seen the lander's disclosure that
 * "skills and plugins come along".
 *
 * The content hash does not substitute for this. It proves what the LINK AUTHOR
 * pinned, not what this visitor read.
 *
 * `sessionStorage`, specifically:
 *
 * - It is per-tab and per-origin, so an attacker's page cannot write it, and a
 *   marker left in one tab cannot arm a link opened in another.
 * - It survives the `/login` → identity provider → `/auth-complete` round trip,
 *   which is the entire journey this has to outlive. `localStorage` would too,
 *   but it would also outlive the tab, turning a months-old install into
 *   standing consent.
 *
 * A missing marker is NOT an error. The resume screen sends those visitors to
 * the lander, where the Blueprint is described and Install is one press away —
 * the ordinary path, not a dead end.
 */

/** Keyed by share AND hash: consent covers the exact content that was read. */
function handoffKey(shareId: string, contentHash: string): string {
  return `canopy.blueprint-install-handoff.${shareId}.${contentHash}`;
}

/**
 * How long a press stays good for.
 *
 * Long enough to cover a sign-up that stays in this tab (an OAuth round trip,
 * setting a password, clearing 2FA), short enough that an abandoned tab is not
 * a standing authorization.
 *
 * Two journeys this deliberately does not stretch to cover, because no TTL
 * could:
 *
 * - **Email-link sign-up**, where the continuation usually opens in a NEW tab.
 *   `sessionStorage` does not follow, so the marker is absent rather than
 *   expired. This is the more common of the two.
 * - **Waitlist activation** (`account-not-active` → `/pending`), which is a
 *   manual, day-scale decision. The tab is gone long before it lands.
 *
 * Both degrade the same way and it is an acceptable one: the visitor arrives at
 * the lander, reads what the Blueprint brings, and presses Install once.
 */
const HANDOFF_TTL_MS = 30 * 60 * 1000;

/**
 * Every entry point that navigates to the resume route calls this first.
 *
 * Storage can be unavailable or full (Safari private mode, a quota'd origin).
 * Failing to record intent must not block the navigation: the cost is one extra
 * press on the lander, and throwing here would break Install outright.
 */
export function markWorkspaceTemplateInstallHandoff(
  shareId: string,
  contentHash: string,
): void {
  try {
    window.sessionStorage.setItem(
      handoffKey(shareId, contentHash),
      String(Date.now()),
    );
  } catch {
    // Intentionally ignored — see above.
  }
}

/**
 * Whether the resume route may install without asking again.
 *
 * Deliberately does NOT clear the marker. The resume route can bounce back
 * through `/login` (an expired cookie) or `/pending` (an account mid-activation)
 * and return here, and a read that consumed the marker would strand the visitor
 * one step short of the install they already asked for. The TTL is what bounds
 * it; `clearWorkspaceTemplateInstallHandoff` retires it once the attempt
 * reaches an outcome.
 */
export function hasWorkspaceTemplateInstallHandoff(
  shareId: string,
  contentHash: string,
): boolean {
  try {
    const raw = window.sessionStorage.getItem(handoffKey(shareId, contentHash));
    if (!raw) return false;
    const markedAt = Number(raw);
    // A non-numeric or future-dated value is not something this module wrote.
    // Treat it as absent rather than trusting it.
    if (!Number.isFinite(markedAt) || markedAt > Date.now()) return false;
    return Date.now() - markedAt < HANDOFF_TTL_MS;
  } catch {
    return false;
  }
}

/** Retire the marker once the install has reached an outcome. */
export function clearWorkspaceTemplateInstallHandoff(
  shareId: string,
  contentHash: string,
): void {
  try {
    window.sessionStorage.removeItem(handoffKey(shareId, contentHash));
  } catch {
    // Intentionally ignored — see above.
  }
}
