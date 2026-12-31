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

export async function requestCatalogBrand(
  request: Request,
): Promise<string | null> {
  const brand = await requireBrandForRequest(request);
  return brand instanceof Response ? null : brand.id;
}

export async function adoptOwnerRequestCatalogBrand(
  chat: OwnedChat,
  request: Request,
): Promise<OwnedChat> {
  if ((chat.catalogBrand ?? null) !== null) return chat;
  const brand = await requestCatalogBrand(request);
  return brand === null ? chat : adoptChatCatalogBrand(chat, brand);
}

export async function resolveCapabilityProducerContext(
  request: Request,
  sessionUser?: CurrentAccountUser,
): Promise<CapabilityCallerContext | Response | null> {
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  const user = await getCanopyApiUserForWebSession(request, {
    ...(sessionUser === undefined ? {} : { sessionUser }),
  });
  if (!user) return null;
  return { user, brandExternalId: brand.id };
}

export async function resolveOwnChatCapabilityProducerContext(
  chat: Pick<OwnedChat, 'catalogBrand'>,
  request: Request,
  sessionUser: CurrentAccountUser,
): Promise<CapabilityCallerContext | Response | null> {
  const catalogBrand = chat.catalogBrand ?? null;
  if (catalogBrand === null)
    return resolveCapabilityProducerContext(request, sessionUser);
  const user = await getCanopyApiUserForWebSession(request, {
    sessionUser,
  });
  return user ? { user, brandExternalId: catalogBrand } : null;
}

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
