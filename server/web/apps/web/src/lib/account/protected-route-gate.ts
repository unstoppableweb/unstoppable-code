import { redirect } from 'next/navigation';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import {
  getFreshSessionUser,
  hasSatisfiedTwoFactorGate,
  type CurrentSessionUser,
} from '@/lib/account/auth-gate-service';
import {
  CALLBACK_URL_PARAM,
  resolveActivatedPendingTarget,
} from '@/lib/callback-url';
import { isSignedOutComposerEnabledForAnonymous } from '@/lib/feature-flags/signed-out-composer';
import { isPublicMarketplacePath } from '@/lib/routes/public-routes';

export function protectedRouteLoginPath(currentPath: string | null): string {
  if (!currentPath) {
    return '/login';
  }
  const params = new URLSearchParams({ callbackURL: currentPath });
  return `/login?${params.toString()}`;
}

function twoFactorRedirectPath(currentPath: string | null): string {
  const params = new URLSearchParams({ callbackURL: currentPath ?? '/' });
  return `/two-factor?${params.toString()}`;
}

function isPendingPath(currentPath: string | null): boolean {
  return currentPath?.split('?')[0] === '/pending';
}

function activatedPendingRedirectPath(currentPath: string | null): string {
  const query = currentPath?.split('?')[1];
  if (!query) return CHAT_PAGE;
  const values = new URLSearchParams(query).getAll(CALLBACK_URL_PARAM);
  return resolveActivatedPendingTarget(
    values.length === 1 ? values[0] : values,
  );
}

function isChatPath(currentPath: string | null): boolean {
  return currentPath?.split('?')[0] === CHAT_PAGE;
}

function isPublicMarketplace(currentPath: string | null): boolean {
  return currentPath !== null && isPublicMarketplacePath(currentPath);
}

export interface ProtectedRouteGateInput {
  readonly requestHeaders: Headers;
  readonly currentPath: string | null;
}

export type ProtectedRouteAccess =
  | { readonly kind: 'guest-entry' }
  | { readonly kind: 'public-marketplace' }
  | { readonly kind: 'user'; readonly user: CurrentSessionUser };

export async function gateProtectedRoute({
  requestHeaders,
  currentPath,
}: ProtectedRouteGateInput): Promise<ProtectedRouteAccess> {
  const cachedUser = await getFreshSessionUser(requestHeaders);
  const needsLiveSession =
    isPendingPath(currentPath) || cachedUser?.status !== 'ACTIVE';
  const user = needsLiveSession
    ? await getFreshSessionUser(requestHeaders, { disableCookieCache: true })
    : cachedUser;

  if (!user) {
    if (
      isChatPath(currentPath) &&
      (await isSignedOutComposerEnabledForAnonymous())
    ) {
      return { kind: 'guest-entry' };
    }
    if (isPublicMarketplace(currentPath)) {
      return { kind: 'public-marketplace' };
    }
    redirect(protectedRouteLoginPath(currentPath));
  }

  if (user.isAnonymous && !isPublicMarketplace(currentPath)) {
    redirect(protectedRouteLoginPath(currentPath));
  }

  if (user.status === 'INACTIVE') {
    redirect(protectedRouteLoginPath(currentPath));
  }

  if (user.status === 'PENDING' && !isPendingPath(currentPath)) {
    redirect('/pending');
  }

  if (user.status === 'ACTIVE' && isPendingPath(currentPath)) {
    redirect(activatedPendingRedirectPath(currentPath));
  }

  if (
    user.status === 'ACTIVE' &&
    !hasSatisfiedTwoFactorGate({ requestOrHeaders: requestHeaders, user })
  ) {
    redirect(twoFactorRedirectPath(currentPath));
  }

  return { kind: 'user', user };
}

export async function requireProtectedRouteUser(
  input: ProtectedRouteGateInput,
): Promise<CurrentSessionUser> {
  const access = await gateProtectedRoute(input);
  if (access.kind !== 'user') {
    redirect(protectedRouteLoginPath(input.currentPath));
  }
  return access.user;
}
