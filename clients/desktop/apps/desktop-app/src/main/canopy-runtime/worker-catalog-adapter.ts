import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  CanopySchemaInput,
  WORKER_CATALOG_INSTRUCTION_DEFINITIONS,
  WORKER_CATALOG_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  loadCanopyCloudAccountPublicState,
  peekCanopyCloudAccountId,
} from '../lib/canopy-cloud-account-store';
import type { DesktopDomainAdapter } from './desktop-runtime';
import {
  getDaemonPipelineOwnerClient,
  type ElectronDaemonOwnerClient,
} from './electron-daemon-owner';

export const DAEMON_WORKER_CATALOG_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({
  darwin: true,
  linux: true,
  win32: true,
});

type WorkerCatalogDaemonClient = Pick<
  ElectronDaemonOwnerClient,
  'query' | 'instruction'
>;

type WorkerCatalogCloudAccountState =
  | { readonly kind: 'ok'; readonly accountId: string }
  | { readonly kind: 'signed_out' }
  | { readonly kind: 'unavailable' };

type MaterializeParams = CanopySchemaInput<
  (typeof WORKER_CATALOG_INSTRUCTION_DEFINITIONS)['worker.catalog.materialize']['params']
>;
type MaterializationReleaseParams = CanopySchemaInput<
  (typeof WORKER_CATALOG_INSTRUCTION_DEFINITIONS)['worker.catalog.materialization.release']['params']
>;
type MaterializationGetParams = CanopySchemaInput<
  (typeof WORKER_CATALOG_QUERY_DEFINITIONS)['worker.catalog.materialization.get']['params']
>;

const DAEMON_UNAVAILABLE_MESSAGE =
  'Catalog materialization requires the background service, which is unavailable right now.';

function unavailableError(
  retry:
    | { readonly kind: 'same_request' }
    | { readonly kind: 'same_idempotency_key' },
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: DAEMON_UNAVAILABLE_MESSAGE,
    retry,
  });
}

interface BoundCloudAccount {
  readonly metadata: CanopyHandlerContext['metadata'];
  readonly account: WorkerCatalogCloudAccountState;
}

function accountChangedError(
  retry:
    | { readonly kind: 'same_request' }
    | { readonly kind: 'same_idempotency_key' },
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The active cloud account changed while this request was sent.',
    retry,
  });
}

const ACCOUNT_CONFLICT_MESSAGE =
  'This request names a cloud account other than the active one.';

function accountConflictError(
  kind: 'materialize' | 'record',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code:
      kind === 'materialize'
        ? 'worker.catalog.invalidState'
        : 'worker.catalog.materialization.invalidState',
    message: ACCOUNT_CONFLICT_MESSAGE,
    retry: { kind: 'never' },
  });
}

function signedOutError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.catalog.invalidState',
    message: 'Account MCP servers need a signed-in cloud account.',
    retry: { kind: 'never' },
  });
}

function toOperationError(
  error: unknown,
  retry:
    | { readonly kind: 'same_request' }
    | { readonly kind: 'same_idempotency_key' },
): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof CanopyClientError) {
    return new CanopyOperationError(error.payload);
  }
  return unavailableError(retry);
}

function toAcquisitionError(
  error: unknown,
  retry:
    | { readonly kind: 'same_request' }
    | { readonly kind: 'same_idempotency_key' },
): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof CanopyClientError) {
    if (
      error.payload.kind === 'unauthenticated' ||
      error.payload.kind === 'permission_denied'
    ) {
      return new CanopyOperationError(error.payload);
    }
    return unavailableError(retry);
  }
  return unavailableError(retry);
}

function peekCloudAccount(): WorkerCatalogCloudAccountState | undefined {
  const peeked = peekCanopyCloudAccountId();
  if (peeked === undefined) return undefined;
  return peeked === null
    ? { kind: 'signed_out' }
    : { kind: 'ok', accountId: peeked };
}

async function resolveCloudAccount(): Promise<WorkerCatalogCloudAccountState> {
  const peeked = peekCloudAccount();
  if (peeked !== undefined) return peeked;
  try {
    const state = await loadCanopyCloudAccountPublicState();
    if (state.read && state.read !== 'ok') {
      return { kind: 'unavailable' };
    }
    return state.account?.id
      ? { kind: 'ok', accountId: state.account.id }
      : { kind: 'signed_out' };
  } catch {
    return { kind: 'unavailable' };
  }
}

export function createWorkerCatalogAdapter(): DesktopDomainAdapter {
  const requireDaemonClient = async (
    retry:
      | { readonly kind: 'same_request' }
      | { readonly kind: 'same_idempotency_key' },
  ): Promise<WorkerCatalogDaemonClient> => {
    if (!DAEMON_WORKER_CATALOG_PLATFORMS[hostPlatformOperatingSystem()]) {
      throw unavailableError(retry);
    }
    try {
      return await getDaemonPipelineOwnerClient();
    } catch (error) {
      throw toAcquisitionError(error, retry);
    }
  };

  const bindCloudAccount = async (
    baseMetadata: CanopyHandlerContext['metadata'] | undefined,
    mode:
      | { readonly kind: 'materialize'; readonly accountBacked: boolean }
      | { readonly kind: 'record' },
  ): Promise<BoundCloudAccount> => {
    const retry =
      mode.kind === 'materialize'
        ? ({ kind: 'same_idempotency_key' } as const)
        : ({ kind: 'same_request' } as const);
    const { expectedCloudAccountId: claimedRaw, ...rest } = baseMetadata ?? {};
    const claimed =
      typeof claimedRaw === 'string' && claimedRaw.trim().length > 0
        ? claimedRaw.trim()
        : undefined;
    const account = await resolveCloudAccount();
    if (account.kind === 'unavailable') {
      if (
        claimed !== undefined ||
        (mode.kind === 'materialize' && mode.accountBacked)
      ) {
        throw unavailableError(retry);
      }
      return { metadata: rest, account };
    }
    if (account.kind === 'signed_out') {
      if (claimed !== undefined) throw accountConflictError(mode.kind);
      if (mode.kind === 'materialize' && mode.accountBacked) {
        throw signedOutError();
      }
      return { metadata: rest, account };
    }
    if (claimed !== undefined && claimed !== account.accountId) {
      throw accountConflictError(mode.kind);
    }
    return {
      metadata: { ...rest, expectedCloudAccountId: account.accountId },
      account,
    };
  };

  const confirmCloudAccount = (
    bound: BoundCloudAccount,
    awaited: WorkerCatalogCloudAccountState,
    retry:
      | { readonly kind: 'same_request' }
      | { readonly kind: 'same_idempotency_key' },
  ): void => {
    const now = peekCloudAccount() ?? awaited;
    const same =
      now.kind === bound.account.kind &&
      (now.kind !== 'ok' ||
        (bound.account.kind === 'ok' &&
          now.accountId === bound.account.accountId));
    if (!same) throw accountChangedError(retry);
  };

  return {
    queries: {
      'worker.catalog.materialization.get': async (
        params: MaterializationGetParams,
        context: CanopyHandlerContext,
      ) => {
        const bound = await bindCloudAccount(context.metadata, {
          kind: 'record',
        });
        const client = await requireDaemonClient({ kind: 'same_request' });
        const nowAccount = await resolveCloudAccount();
        try {
          confirmCloudAccount(bound, nowAccount, { kind: 'same_request' });
          return await client.query(
            'worker.catalog.materialization.get',
            params,
            {
              signal: context.signal,
              metadata: bound.metadata,
            },
          );
        } catch (error) {
          throw toOperationError(error, { kind: 'same_request' });
        }
      },
    },
    instructions: {
      'worker.catalog.materialize': async (
        params: MaterializeParams,
        context: CanopyHandlerContext,
      ) => {
        const hasAccountMcp = params.itemDescriptors.some(
          (item) => item.kind === 'mcp_server' && item.binding === 'account',
        );
        const mergedMetadata = {
          ...context.metadata,
          ...params._meta,
        };
        const bound = await bindCloudAccount(mergedMetadata, {
          kind: 'materialize',
          accountBacked: hasAccountMcp,
        });
        const client = await requireDaemonClient({
          kind: 'same_idempotency_key',
        });
        const nowAccount = await resolveCloudAccount();
        try {
          confirmCloudAccount(bound, nowAccount, {
            kind: 'same_idempotency_key',
          });
          return await client.instruction(
            'worker.catalog.materialize',
            params,
            {
              signal: context.signal,
              metadata: bound.metadata,
            },
          );
        } catch (error) {
          throw toOperationError(error, { kind: 'same_idempotency_key' });
        }
      },
      'worker.catalog.materialization.release': async (
        params: MaterializationReleaseParams,
        context: CanopyHandlerContext,
      ) => {
        const bound = await bindCloudAccount(context.metadata, {
          kind: 'record',
        });
        const client = await requireDaemonClient({ kind: 'same_request' });
        const nowAccount = await resolveCloudAccount();
        try {
          confirmCloudAccount(bound, nowAccount, { kind: 'same_request' });
          return await client.instruction(
            'worker.catalog.materialization.release',
            params,
            {
              signal: context.signal,
              metadata: bound.metadata,
            },
          );
        } catch (error) {
          throw toOperationError(error, { kind: 'same_request' });
        }
      },
    },
  };
}
