/**
 * The invariants every guest (anonymous) `User` must be created with, shared by
 * the desktop `csk_` mint (`guest-auth-service.ts`) and the browser Better Auth
 * anonymous mint (`auth.ts` -> `auth-user-create-hook.ts`).
 *
 * Two mint paths restating these separately is exactly how a browser guest ends
 * up `PENDING` — parked behind the invite gate on `/pending` with no invite and
 * nobody to approve it — while a desktop guest is `ACTIVE`.
 */

/**
 * Synthetic-email domain for guest users (`User.email` is `@unique` non-null).
 * Guest suppression in marketing sync and signup notifications keys off this
 * domain, so the browser mint has to land in it too: it is handed to the
 * Better Auth anonymous plugin as `emailDomainName`, which generates
 * `temp-<id>@<domain>`.
 */
export const GUEST_EMAIL_DOMAIN = 'guest.canopy.invalid';

/** Display name — a guest has no profile to draw one from. */
export const GUEST_USER_NAME = 'Guest';

/**
 * Guests get the ordinary product role. Guardrails come from the capability
 * trim (`GUEST_EXCLUDED_CAPABILITIES`) and the surface gating, not from a
 * weaker role that every role check would then have to learn about.
 */
export const GUEST_USER_ROLE = 'DEVELOPER';

/** See the `PENDING` note above. */
export const GUEST_USER_STATUS = 'ACTIVE';
