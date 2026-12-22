import {
  CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
  CORE_SHARED_MULTI_REPO_QUERIES,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { SharedMultiRepoCreationStatus } from '@canopy/protocol/org-projects';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { SharedMultiRepoJournalStore } from './org-shared-multi-repo';

export const CORE_SHARED_MULTI_REPO_CREATIONS_READ_OPERATIONS: readonly string[] =
  [
    'core.workspace.sharedMultiRepo.getCreation',
    'core.workspace.sharedMultiRepo.listCreations',
  ];

export interface SharedMultiRepoCreationIdentity {
  readonly accountId: string;
  readonly deviceId: string;
  readonly organizationIds: readonly string[];
}

export interface CoreSharedMultiRepoCreationsReadOptions {
  /**
   * Resolves the authenticated Cloud account, its organization memberships,
   * and this desktop's install device id. Returns `null` when signed out.
   */
  readonly readIdentity: (
    caller: CanopyCallerDescriptor,
    signal?: AbortSignal,
  ) => Promise<SharedMultiRepoCreationIdentity | null>;
  /** Read-only journal store over `<dataRoot>/org-shared-multi-repo-creations`. */
  readonly journal: Pick<SharedMultiRepoJournalStore, 'read' | 'list'>;
  /**
   * Optional daemon authority id whose leased local desktop/portal callers
   * (`CANOPY_DAEMON_LEASED_PRINCIPAL_ID`) are admitted alongside Electron
   * main's in-process `'local-desktop'` caller.
   */
  readonly trustedAuthorityId?: string;
}

const DEFAULT_LIST_LIMIT = 50;

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw new CanopyOperationError({
    kind: 'cancelled',
    message: 'Shared multi-repo creation read was cancelled.',
    retry: { kind: 'never' },
  });
}

function assertDesktopOrPairedCaller(
  caller: CanopyCallerDescriptor,
  trustedAuthorityId?: string,
): void {
  const isLocalDesktopInProcess =
    caller.authorityId === 'local-desktop' &&
    caller.principalId === 'local-desktop-user';
  const isTrustedDaemonPeer =
    trustedAuthorityId !== undefined &&
    caller.authorityId === trustedAuthorityId &&
    caller.principalId === CANOPY_DAEMON_LEASED_PRINCIPAL_ID;
  if (
    (!isLocalDesktopInProcess && !isTrustedDaemonPeer) ||
    (caller.interfaceKind !== 'desktop' && caller.interfaceKind !== 'portal')
  ) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      code: 'core.workspace.sharedMultiRepo.accessBlocked',
      message: 'A local or paired desktop session is required',
      retry: { kind: 'never' },
    });
  }
  if (
    caller.interfaceKind === 'portal' &&
    !caller.clientInstanceId.startsWith('portal-session:')
  ) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      code: 'core.workspace.sharedMultiRepo.accessBlocked',
      message: 'A paired session is required',
      retry: { kind: 'never' },
    });
  }
}

/**
 * Read-only core-runtime module serving
 * `core.workspace.sharedMultiRepo.getCreation` and
 * `core.workspace.sharedMultiRepo.listCreations` (CAN-9912).
 *
 * Reads the atomically written per-account creation journal directory without
 * writing any state. Enforces caller identity, desktop device ownership, and
 * organization membership parity with `createSharedMultiRepoCoordinator`.
 */
export function createCoreSharedMultiRepoCreationsReadModule(
  options: CoreSharedMultiRepoCreationsReadOptions,
): RuntimeModule {
  async function requireIdentity(
    caller: CanopyCallerDescriptor,
    signal: AbortSignal | undefined,
  ): Promise<SharedMultiRepoCreationIdentity> {
    throwIfAborted(signal);
    assertDesktopOrPairedCaller(caller, options.trustedAuthorityId);
    const identity = await options.readIdentity(caller, signal);
    throwIfAborted(signal);
    if (!identity) {
      throw new CanopyOperationError({
        kind: 'unauthenticated',
        message: 'Sign in to access shared projects',
        retry: { kind: 'never' },
      });
    }
    return identity;
  }

  return defineRuntimeModule({
    name: 'core.workspace.sharedMultiRepo.creationsRead',
    plane: 'core',
    services: [],
    definitions: {
      queries: {
        'core.workspace.sharedMultiRepo.getCreation':
          CORE_SHARED_MULTI_REPO_QUERIES[
            'core.workspace.sharedMultiRepo.getCreation'
          ],
        'core.workspace.sharedMultiRepo.listCreations':
          CORE_SHARED_MULTI_REPO_QUERIES[
            'core.workspace.sharedMultiRepo.listCreations'
          ],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.workspace.sharedMultiRepo.getCreation': async (
          params,
          context,
        ): Promise<SharedMultiRepoCreationStatus | null> => {
          const identity = await requireIdentity(
            context.caller,
            context.signal,
          );
          let journal;
          try {
            journal = await options.journal.read(
              identity.accountId,
              params.creationKey,
            );
          } catch (error) {
            throw new CanopyOperationError({
              kind: 'internal',
              message:
                error instanceof Error
                  ? error.message
                  : 'Shared creation journal is unreadable',
              retry: { kind: 'never' },
            });
          }
          throwIfAborted(context.signal);
          if (!journal) return null;
          if (journal.deviceId !== identity.deviceId) {
            throw new CanopyOperationError({
              kind: 'conflict',
              code: 'core.workspace.sharedMultiRepo.conflict',
              message: 'This attempt belongs to another desktop',
              retry: { kind: 'never' },
            });
          }
          if (
            !identity.organizationIds.includes(journal.status.organizationId)
          ) {
            throw new CanopyOperationError({
              kind: 'permission_denied',
              code: 'core.workspace.sharedMultiRepo.accessBlocked',
              message: 'Organization access is unavailable',
              retry: { kind: 'never' },
            });
          }
          return { ...journal.status };
        },
        'core.workspace.sharedMultiRepo.listCreations': async (
          params,
          context,
        ): Promise<SharedMultiRepoCreationStatus[]> => {
          const limit = params.limit ?? DEFAULT_LIST_LIMIT;
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
            throw new CanopyOperationError({
              kind: 'conflict',
              code: 'core.workspace.sharedMultiRepo.conflict',
              message: 'Invalid creation list limit',
              retry: { kind: 'never' },
            });
          }
          const identity = await requireIdentity(
            context.caller,
            context.signal,
          );
          let entries;
          try {
            entries = await options.journal.list(identity.accountId);
          } catch (error) {
            throw new CanopyOperationError({
              kind: 'internal',
              message:
                error instanceof Error
                  ? error.message
                  : 'Shared creation journal is unreadable',
              retry: { kind: 'never' },
            });
          }
          throwIfAborted(context.signal);
          const allowedOrgs = new Set(identity.organizationIds);
          const visible: SharedMultiRepoCreationStatus[] = [];
          for (const entry of entries) {
            if (entry.deviceId !== identity.deviceId) continue;
            if (!allowedOrgs.has(entry.status.organizationId)) continue;
            visible.push({ ...entry.status });
          }
          return visible
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .slice(0, limit);
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
