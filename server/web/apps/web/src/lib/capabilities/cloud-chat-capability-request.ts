import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { requireBrandForRequest } from '@/lib/brand';
import {
  getCanopyApiUserById,
  getCanopyApiUserForWebSession,
} from '@/lib/plans/plan-web-session';
import type {
  CapabilityCallerContext,
  CapabilityBundleProducerContext,
  ChatCapabilityCaller,
} from '@/lib/capabilities/capability-bundle-producer';
import {
  adoptChatCatalogBrand,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';

/**
 * Request-scoped side of the cloud-chat capability plumbing (REG-2782): the
 * glue between the cloud chat routes (browser-session authenticated, not
 * brand-scoped in the path) and the capability bundle producer (which wants a
 * `CurrentCanopyApiUser` + brand key). Kept separate from the pure
 * parsing/projection helpers in `cloud-chat-capabilities.ts` so that module
 * stays importable without brand/auth/Prisma machinery.
 *
 * Persistence deliberately does NOT live here: `resolveCapabilityBundle` is
 * read-only, and the `capability_bundles` row is written by the cloud chat
 * saga atomically with the unique chat-row claim
 * (`getOrCreateCapabilityBundle` inside `provisionChat`), so a create that
 * never claims a row never persists a bundle either.
 */

/**
 * The brand key a request's host names, or null when it names none. Used
 * only where the request is the chat owner's and the brand becomes the
 * chat's own (REG-3042): at create, and to backfill a chat without one.
 */
export async function requestCatalogBrand(
  request: Request,
): Promise<string | null> {
  const brand = await requireBrandForRequest(request);
  return brand instanceof Response ? null : brand.id;
}

/**
 * Give a chat without a catalog brand its owner's request brand (REG-3042).
 * Call only from the owner's own turn or capability save: the chat is
 * answered as it is when it already has a brand or the host names none.
 */
export async function adoptOwnerRequestCatalogBrand(
  chat: OwnedChat,
  request: Request,
): Promise<OwnedChat> {
  if ((chat.catalogBrand ?? null) !== null) return chat;
  const brand = await requestCatalogBrand(request);
  return brand === null ? chat : adoptChatCatalogBrand(chat, brand);
}

/**
 * Resolve the producer context for a browser-session cloud request: the brand
 * from the request host (cloud routes are not brand-scoped in the path) and
 * the session user bridged into the `CurrentCanopyApiUser` shape the catalog
 * reads operate on. A host that maps to no brand propagates
 * `requireBrandForRequest`'s own `Response` (a 404 — "not found", not
 * "unauthorized"); `null` = the session evaporated between the route's auth
 * gate and this bridge, which callers answer with 401.
 */
export async function resolveCapabilityProducerContext(
  request: Request,
  sessionUser?: CurrentAccountUser,
): Promise<CapabilityCallerContext | Response | null> {
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  // The one bridge caller that admits browser guests: `/api/cloud/capabilities/
  // catalog` is on the cloud surface guests are scoped to, and it is the route
  // that opts into `allowAnonymous` at the session gate too. `buildCapabilityCatalog`
  // trims the catalog for them via `isGuestPrincipal`.
  const user = await getCanopyApiUserForWebSession(request, {
    allowAnonymous: true,
    ...(sessionUser === undefined ? {} : { sessionUser }),
  });
  if (!user) return null;
  return { user, brandExternalId: brand.id };
}

/**
 * The producer context for the chat owner's own turn or capability save
 * (REG-3042). The bundle is built against the chat's catalog brand, so a chat
 * that has one never asks the request host for a brand: only the session
 * user is bridged, and a host that names no brand cannot refuse the turn.
 * Only a chat without a brand needs the request's, as
 * {@link resolveCapabilityProducerContext} resolves it (a `Response` when the
 * host names none). `null` = the session could not be bridged.
 */
export async function resolveOwnChatCapabilityProducerContext(
  chat: Pick<OwnedChat, 'catalogBrand'>,
  request: Request,
  sessionUser: CurrentAccountUser,
): Promise<CapabilityCallerContext | Response | null> {
  const catalogBrand = chat.catalogBrand ?? null;
  if (catalogBrand === null)
    return resolveCapabilityProducerContext(request, sessionUser);
  const user = await getCanopyApiUserForWebSession(request, {
    allowAnonymous: true,
    sessionUser,
  });
  return user ? { user, brandExternalId: catalogBrand } : null;
}

/**
 * Resolve the producer context for a shared cloud chat's turn as its OWNER
 * (REG-3015). A recipient's send still rebuilds the owner's bundle, so the
 * catalog visibility, account MCP connections, and feature flags it resolves
 * against must be the owner's, never the requester's: the session is not
 * read at all. Neither is the request's brand, which the recipient can
 * choose: the brand is the chat's own (REG-3042), and null while the chat
 * has none, which the pre-turn reconcile answers without rebuilding.
 * `null` = the owner is no longer an active user; the reconciliation then
 * leaves the bundle as it is.
 */
export async function resolveChatOwnerCapabilityProducerContext(
  chat: Pick<
    OwnedChat,
    'userId' | 'workspaceOwnerOrganizationId' | 'catalogBrand'
  >,
): Promise<
  | (ChatCapabilityCaller &
      Pick<
        CapabilityBundleProducerContext,
        'ownerOrganizationId' | 'ownerUserId'
      >)
  | null
> {
  const user = await getCanopyApiUserById(chat.userId);
  if (!user) return null;
  return {
    user,
    brandExternalId: chat.catalogBrand ?? null,
    ownerOrganizationId: chat.workspaceOwnerOrganizationId ?? null,
    ownerUserId: chat.userId,
  };
}
