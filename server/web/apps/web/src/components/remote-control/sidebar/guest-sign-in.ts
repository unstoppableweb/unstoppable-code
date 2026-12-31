import { sanitizeCallbackURL } from '@/lib/callback-url';
import { marketplaceLoginPath } from '@/lib/marketplace/marketplace-params';

export function currentGuestReturnPath(): string {
  return sanitizeCallbackURL(
    `${window.location.pathname}${window.location.search}`,
  );
}

export function guestSignInHref(
  pathname: string | null,
  search: string,
): string {
  return marketplaceLoginPath(`${pathname ?? ''}${search}`);
}
