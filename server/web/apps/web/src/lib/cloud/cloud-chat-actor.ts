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

/**
 * The already-authenticated principal a cloud chat create or send runs as.
 *
 * A browser session acts through its own request: the request host names the
 * catalog brand, and the session is bridged into the capability producer's
 * API-user shape. A server-side caller (an agent action, a watcher delivery)
 * has no browser request; it acts as the API user its credential resolved to
 * and names the catalog brand itself, typically the parent chat's.
 */
export type CloudChatActor =
  | {
      readonly kind: 'session';
      readonly user: CurrentAccountUser;
      readonly request: Request;
      /** Set only by a person-authenticated entrypoint, never an in-process agent. */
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
  /**
   * Called once the write has taken effect: the chat's Core session exists,
   * or Core accepted the turn. Whatever fails after it, the write happened,
   * so a caller that retries treats that failure as an unknown outcome.
   */
  readonly onEffect?: () => void;
  /** Aborts a send's Core post; an aborted post may still have landed. */
  readonly signal?: AbortSignal;
  /**
   * The send's model, thinking and fast mode apply to its turn only and are
   * never saved as the chat's settings: a cloud run's message (CAN-6857),
   * as desktop applies a pipeline's per-message settings.
   */
  readonly keepChatSettings?: boolean;
}

export async function runCloudChatAfterResponse(
  after: CloudChatAfterResponse | undefined,
  work: () => Promise<void>,
): Promise<void> {
  if (after === undefined) await work();
  else after(work);
}

/** A create or send input the actor may not submit, with its HTTP status. */
export class CloudChatActorInputError extends Error {
  constructor(
    readonly status: 400 | 401 | 404,
    message: string,
  ) {
    super(message);
    this.name = 'CloudChatActorInputError';
  }
}

/** The request whose per-request read caches the service may share. */
export function cloudChatActorRequest(
  actor: CloudChatActor,
): Request | undefined {
  return actor.kind === 'session' ? actor.request : undefined;
}

/** The brand a chat this actor creates records as its catalog brand. */
export function cloudChatActorCatalogBrand(
  actor: CloudChatActor,
): Promise<string | null> {
  return actor.kind === 'session'
    ? requestCatalogBrand(actor.request)
    : Promise.resolve(actor.catalogBrand);
}

/**
 * Whether the actor's model library rollout gates advanced models behind a
 * first AI Credit purchase (CAN-4028): the browser cohort for a session, the
 * request's client cohort for an API user.
 */
export function cloudChatActorModelLibraryRequiresPurchase(
  actor: CloudChatActor,
): Promise<boolean> {
  return actor.kind === 'session'
    ? isModelLibraryRequiresPurchaseForBrowserUser(actor.user)
    : isModelLibraryRequiresPurchaseForApiUser(actor.user);
}

/** Producer context for a bundle built at create, before any chat exists. */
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

/** Give the owner's chat without a catalog brand the actor's (REG-3042). */
export function adoptCloudChatActorCatalogBrand(
  chat: OwnedChat,
  actor: CloudChatActor,
): Promise<OwnedChat> {
  return actor.kind === 'session'
    ? adoptOwnerRequestCatalogBrand(chat, actor.request)
    : adoptChatCatalogBrand(chat, actor.catalogBrand);
}

/** Producer context for the owner's own turn on an existing chat. */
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
