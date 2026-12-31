import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { CapabilityCallerContext } from '@/lib/capabilities/capability-bundle-producer';
import {
  adoptOwnerRequestCatalogBrand,
  requestCatalogBrand,
  resolveCapabilityProducerContext,
  resolveOwnChatCapabilityProducerContext,
} from '@/lib/capabilities/cloud-chat-capability-request';
import {
  adoptChatCatalogBrand,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import {
  isModelLibraryRequiresPurchaseForApiUser,
  isModelLibraryRequiresPurchaseForBrowserUser,
} from '@/lib/feature-flags/model-library';
import type { CloudRequestClient } from '@/lib/product-activity/client-surface';

export type CloudChatActor =
  | {
      readonly kind: 'session';
      readonly user: CurrentAccountUser;
      readonly request: Request;
      readonly personAuthenticated?: boolean;
      readonly client: CloudRequestClient;
    }
  | {
      readonly kind: 'api';
      readonly user: CurrentCanopyApiUser;
      readonly catalogBrand: string;
      readonly client: CloudRequestClient;
    };

export type CloudChatAfterResponse = (work: () => Promise<void>) => void;

export interface CloudChatActorServiceOptions {
  readonly after?: CloudChatAfterResponse;
  readonly onEffect?: () => void;
  readonly signal?: AbortSignal;
  readonly keepChatSettings?: boolean;
}

export async function runCloudChatAfterResponse(
  after: CloudChatAfterResponse | undefined,
  work: () => Promise<void>,
): Promise<void> {
  if (after === undefined) await work();
  else after(work);
}

export class CloudChatActorInputError extends Error {
  constructor(
    readonly status: 400 | 401 | 404,
    message: string,
  ) {
    super(message);
    this.name = 'CloudChatActorInputError';
  }
}

export function cloudChatActorRequest(
  actor: CloudChatActor,
): Request | undefined {
  return actor.kind === 'session' ? actor.request : undefined;
}

export function cloudChatActorCatalogBrand(
  actor: CloudChatActor,
): Promise<string | null> {
  return actor.kind === 'session'
    ? requestCatalogBrand(actor.request)
    : Promise.resolve(actor.catalogBrand);
}

export function cloudChatActorModelLibraryRequiresPurchase(
  actor: CloudChatActor,
): Promise<boolean> {
  return actor.kind === 'session'
    ? isModelLibraryRequiresPurchaseForBrowserUser(actor.user)
    : isModelLibraryRequiresPurchaseForApiUser(actor.user);
}

export function resolveCloudChatActorProducerContext(
  actor: CloudChatActor,
): Promise<CapabilityCallerContext | Response | null> {
  return actor.kind === 'session'
    ? resolveCapabilityProducerContext(actor.request, actor.user)
    : Promise.resolve({
        user: actor.user,
        brandExternalId: actor.catalogBrand,
      });
}

export function adoptCloudChatActorCatalogBrand(
  chat: OwnedChat,
  actor: CloudChatActor,
): Promise<OwnedChat> {
  return actor.kind === 'session'
    ? adoptOwnerRequestCatalogBrand(chat, actor.request)
    : adoptChatCatalogBrand(chat, actor.catalogBrand);
}

export function resolveCloudChatActorOwnChatProducerContext(
  chat: OwnedChat,
  actor: CloudChatActor,
): Promise<CapabilityCallerContext | Response | null> {
  return actor.kind === 'session'
    ? resolveOwnChatCapabilityProducerContext(chat, actor.request, actor.user)
    : Promise.resolve({
        user: actor.user,
        brandExternalId: chat.catalogBrand ?? actor.catalogBrand,
      });
}
