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
import { parseChatRoutePathname } from '@/lib/chat-route';
import { isSignedOutComposerEnabledForAnonymous } from '@/lib/feature-flags/signed-out-composer';
import { isPublicMarketplacePath } from '@/lib/routes/public-routes';

/**
 * `/login`, returning to `currentPath` once signed in. Exported so a page that
 * must re-check its session after the gate lands on the exact same URL.
 */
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

/**
 * Where an ACTIVE user sitting on `/pending` is sent.
 *
 * The protected layout runs before `pending/page.tsx`, so the callbackURL has
 * to be read here too — otherwise the page's identical handling is unreachable
 * and an activation drops whatever the visitor was parked mid-flow for (the
 * blueprint one-click install routes a not-yet-active account to
 * `/pending?callbackURL=<resume route>` for exactly this reason).
 *
 * The rule itself lives in `resolveActivatedPendingTarget` so this and the page
 * cannot drift; all this does is get from `x-canopy-pathname` to the raw
 * parameter, collapsing a repeated `callbackURL` to the same "no single intent"
 * shape the page's `searchParams` produces for one.
 */
function activatedPendingRedirectPath(currentPath: string | null): string {
  const query = currentPath?.split('?')[1];
  if (!query) return CHAT_PAGE;
  const values = new URLSearchParams(query).getAll(CALLBACK_URL_PARAM);
  return resolveActivatedPendingTarget(
    values.length === 1 ? values[0] : values,
  );
}

/**
 * The guest-entry path: exactly `/chat`, the only surface a visitor with no
 * session may reach. `x-canopy-pathname` carries the query string, so compare
 * the path half only.
 */
function isChatPath(currentPath: string | null): boolean {
  return currentPath?.split('?')[0] === CHAT_PAGE;
}

/**
 * The surface a signed-in browser guest is scoped to: `/chat` and its own
 * chats' `/chat/<chatId>` URLs (REG-3030). The chat page, not this gate,
 * refuses a chat the guest does not own.
 */
function isGuestChatSurface(currentPath: string | null): boolean {
  return parseChatRoutePathname(currentPath) !== null;
}

/**
 * The public Marketplace (CAN-2989): its list and detail routes, by the one
 * predicate the proxy and the client shell also use. Template install resume
 * and every account-only detail are outside it.
 */
function isPublicMarketplace(currentPath: string | null): boolean {
  return currentPath !== null && isPublicMarketplacePath(currentPath);
}

export interface ProtectedRouteGateInput {
  readonly requestHeaders: Headers;
  /** The path and query being rendered, used for every callback URL. */
  readonly currentPath: string | null;
}

export type ProtectedRouteAccess =
  /** No session, on `/chat` with browser guests on: render the guest entry. */
  | { readonly kind: 'guest-entry' }
  /**
   * No session, on the public Marketplace. Admission only: it carries no user,
   * so nothing account-scoped can be resolved from it.
   */
  | { readonly kind: 'public-marketplace' }
  /**
   * The access-checked account. ACTIVE (2FA satisfied) on every path except
   * `/pending`, where a non-ACTIVE account is let through to that page.
   */
  | { readonly kind: 'user'; readonly user: CurrentSessionUser };

/**
 * The per-request access gate every protected route renders behind: session,
 * fresh account row, guest scoping, account status, and the 2FA step-up.
 * Either returns the access-checked user or redirects.
 *
 * The protected layout calls it, but Next.js reuses a layout across
 * client-side navigation without re-running it, so a page that puts private
 * data into its RSC payload must call it too (through
 * {@link requireProtectedRouteUser}) rather than re-implementing any one check.
 * `getCurrentSessionUser` is the API-route counterpart of the same rules, with
 * JSON errors in place of redirects.
 */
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
    // Guest entry (REG-2784). `proxy.ts` lets an anonymous visitor through to
    // `/chat` without a session cookie because it cannot evaluate LaunchDarkly;
    // this is where that carve-out is actually gated. Flag off (including "no
    // SDK key" and "LaunchDarkly unreachable") reproduces the proxy's redirect
    // exactly — the same `/login?callbackURL=<path>` URL — so flag-off behavior
    // is unchanged for every visitor. Flag on renders the signed-out entry,
    // whose send saves the prompt and signs in; it mints no guest (CAN-4769).
    if (
      isChatPath(currentPath) &&
      (await isSignedOutComposerEnabledForAnonymous())
    ) {
      return { kind: 'guest-entry' };
    }
    // The Marketplace is public (CAN-2989). Deliberately independent of the
    // signed-out composer flag above and of every account portal flag: no flag is read and no
    // session is minted for this visitor.
    if (isPublicMarketplace(currentPath)) {
      return { kind: 'public-marketplace' };
    }
    redirect(protectedRouteLoginPath(currentPath));
  }

  // A guest that wandered off the chat surface is sent to sign in rather than
  // shown a surface whose APIs will all reject it (`allowAnonymous` defaults to
  // false). `protectedRouteLoginPath` supplies a `callbackURL`, which is also
  // what stops the proxy's "already signed in -> /" bounce from swallowing the
  // redirect: that bounce is cookie-only and cannot tell a guest cookie from a
  // real one.
  if (
    user.isAnonymous &&
    !isGuestChatSurface(currentPath) &&
    !isPublicMarketplace(currentPath)
  ) {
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

/**
 * {@link gateProtectedRoute} for a page that needs a signed-in account. Off
 * `/pending` the returned user is ACTIVE with its 2FA step-up satisfied. Only
 * bare `/chat` and the public Marketplace admit a visitor with no session; a
 * page that asks for a user sends such a visitor to sign in, as on any other
 * path.
 */
export async function requireProtectedRouteUser(
  input: ProtectedRouteGateInput,
): Promise<CurrentSessionUser> {
  const access = await gateProtectedRoute(input);
  if (access.kind !== 'user') {
    redirect(protectedRouteLoginPath(input.currentPath));
  }
  return access.user;
}
