import {
  CORE_CATALOG_BLUEPRINT_QUERY_DEFINITIONS,
  type CanopyErrorKind,
  type CORE_CATALOG_BLUEPRINT_INSTRUCTION_DEFINITIONS,
  type CatalogBlueprintListParams,
  type CatalogBlueprintListResult,
} from '@canopy/protocol/canopy-core';
import type {
  CloudAccountRequestPort,
  CloudAccountRequestRefusal,
} from '../cloud-account/request-port';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
} from '../../runtime/types';

export interface CoreCatalogBlueprintHost {
  readonly shared?: { requests: CloudAccountRequestPort; apiNamespace: string };
  listBlueprints(
    params: Pick<CatalogBlueprintListParams, 'allowStaleCache'>,
  ): Promise<CatalogBlueprintListResult>;
  refreshBlueprints(): Promise<CatalogBlueprintListResult>;
}

const SHARED_LIST = 'core.catalog.blueprint.shared.list';

function refused(kind: CanopyErrorKind): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message: 'Shared project templates could not be loaded.',
    retry:
      kind === 'unavailable' ? { kind: 'same_request' } : { kind: 'never' },
  });
}

function accountFailure({
  reason,
}: CloudAccountRequestRefusal): CanopyOperationError {
  switch (reason) {
    case 'signed_out':
    case 'session_expired':
    case 'rejected':
      return refused('unauthenticated');
    case 'stale':
    case 'account_mismatch':
      return refused('failed_precondition');
    case 'path':
      return refused('invalid_argument');
    case 'audience':
    case 'invalid_request':
    case 'invalid_response':
      return refused('internal');
    default:
      return refused('unavailable');
  }
}

function sharedList(
  host: CoreCatalogBlueprintHost,
): CanopyDispatcherHandlerMap<
  typeof CORE_CATALOG_BLUEPRINT_QUERY_DEFINITIONS
>[typeof SHARED_LIST] {
  return async (
    { createdBy, query, custodyOnly },
    { metadata, signal, requestId },
  ) => {
    if (!host.shared) throw refused('capability_unavailable');
    const { requests, apiNamespace } = host.shared;
    const expectedAccountId = metadata.expectedCloudAccountId;
    if (!expectedAccountId) throw refused('failed_precondition');
    const start = await requests.current();
    if (start.kind === 'refused') throw accountFailure(start);
    if (start.accountId !== expectedAccountId)
      throw refused('failed_precondition');
    // Custody alone answered nothing definite: never call Cloud for it.
    if (custodyOnly) throw refused('unavailable');
    const params = new URLSearchParams();
    if (createdBy) params.set('createdBy', createdBy);
    if (query) params.set('q', query);
    const base = `/api/v1/${apiNamespace}/workspace-template-shares`;
    const path = params.size ? `${base}?${params}` : base;
    // Custody leaving this account or generation (a sign-out or switch the
    // desktop reconciled) ends the fetch at once.
    const moved = new AbortController();
    const stop = requests.onAccountChanged(() => {
      void requests.current().then(
        (now) => {
          if (
            now.kind !== 'ready' ||
            now.accountId !== expectedAccountId ||
            now.credentialGeneration !== start.credentialGeneration
          )
            moved.abort();
        },
        () => moved.abort(),
      );
    });
    const live = AbortSignal.any([signal, moved.signal]);
    try {
      // One attempt: main retries transient outages, admitting each again.
      const reply = await requests.request({
        audience: { operation: SHARED_LIST, key: requestId },
        path,
        signal: live,
        expectedAccountId,
        expectedCredentialGeneration: start.credentialGeneration,
        timeoutMs: 15000,
        requireValidated401: true,
      });
      if (reply.kind === 'refused') {
        // A 401 on the original generation while a newer same-account
        // credential took its place expires nothing the caller now holds.
        const now = reply.reason === 'rejected' && (await requests.current());
        if (
          now &&
          now.kind === 'ready' &&
          now.accountId === expectedAccountId &&
          now.credentialGeneration !== start.credentialGeneration
        )
          throw refused('unavailable');
        throw accountFailure(reply);
      }
      if (reply.status === 403) throw refused('permission_denied');
      if (reply.status === 400) throw refused('invalid_argument');
      if (reply.status === 429 || [502, 503, 504].includes(reply.status)) {
        const limited = reply.status === 429;
        throw new CanopyOperationError({
          kind: limited ? 'resource_exhausted' : 'unavailable',
          message: limited
            ? 'Too many requests for shared project templates.'
            : 'Shared project templates could not be loaded.',
          retry: {
            kind: 'same_request',
            ...(reply.retryAfterMs !== undefined && {
              delayMs: Math.min(reply.retryAfterMs, limited ? 86400000 : 5000),
            }),
          },
        });
      }
      // Another status is an outage main does not retry on its own.
      if (reply.status !== 200)
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: 'Shared project templates could not be loaded.',
          retry: { kind: 'never' },
        });
      const parsed = CORE_CATALOG_BLUEPRINT_QUERY_DEFINITIONS[
        SHARED_LIST
      ].result.safeParse(reply.body);
      if (!parsed.success) throw refused('internal');
      const end = await requests.current();
      if (end.kind === 'refused') throw accountFailure(end);
      if (
        end.accountId !== expectedAccountId ||
        end.credentialGeneration !== start.credentialGeneration
      )
        throw refused('failed_precondition');
      return parsed.data;
    } catch (error) {
      if (
        error instanceof CanopyOperationError ||
        !moved.signal.aborted ||
        signal.aborted
      )
        throw error;
      // Ended by custody moving: an expiry or sign-out still asks for sign-in.
      const now = await requests.current();
      throw now.kind === 'refused'
        ? accountFailure(now)
        : refused('unavailable');
    } finally {
      stop();
    }
  };
}

export function createCoreCatalogBlueprintHandlers(
  host: CoreCatalogBlueprintHost,
): {
  queries: CanopyDispatcherHandlerMap<
    typeof CORE_CATALOG_BLUEPRINT_QUERY_DEFINITIONS
  >;
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_CATALOG_BLUEPRINT_INSTRUCTION_DEFINITIONS
  >;
} {
  return {
    queries: {
      [SHARED_LIST]: sharedList(host),
      'core.catalog.blueprint.list': async (params) => {
        try {
          return await host.listBlueprints({
            ...(params.allowStaleCache !== undefined
              ? { allowStaleCache: params.allowStaleCache }
              : {}),
          });
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          throw new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.catalog.blueprint.unavailable',
            message: 'Blueprint catalog could not be loaded.',
            retry: { kind: 'same_request' },
          });
        }
      },
    },
    instructions: {
      'core.catalog.blueprint.refresh': async () => {
        try {
          return await host.refreshBlueprints();
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          throw new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.catalog.blueprint.unavailable',
            message: 'Blueprint catalog refresh failed.',
            retry: { kind: 'same_request' },
          });
        }
      },
    },
  };
}
