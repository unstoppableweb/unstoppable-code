import { sanitizeCallbackURL } from '@/lib/callback-url';
import { marketplaceLoginPath } from '@/lib/marketplace/marketplace-params';

/**
 * The page a guest is on right now, as a sign-in return path. Read when the
 * guest acts, not at render, so it carries the live query. Browser only.
 */
export function currentGuestReturnPath(): string {
  return sanitizeCallbackURL(
    `${window.location.pathname}${window.location.search}`,
  );
}

/**
 * Where a guest's Sign in goes: back to the page they are on, query included.
 * `marketplaceLoginPath` applies the shared callback rule, so anything that is
 * not a same-origin path falls back to `/chat`.
 */
export function guestSignInHref(
  pathname: string | null,
  search: string,
): string {
  return marketplaceLoginPath(`${pathname ?? ''}${search}`);
}
