import { CanopyOperationError, type RuntimeModule } from '@canopy/core-runtime';
import { createCoreSharedMultiRepoCreationsReadModule } from '@canopy/core-runtime/node/workspace/shared-multi-repo-creations-read';
import {
  createSharedMultiRepoJournalStore,
  getOrgSharedMultiRepoCreationsDir,
} from '@canopy/core-runtime/node/workspace/shared-multi-repo-journal';
import { CORE_ORG_PROJECT_CATALOG_GRANTS } from '@canopy/protocol/canopy-core';

export interface DaemonSharedMultiRepoCreationsCloudAuthority {
  readonly read: () => Promise<
    | {
        readonly kind: 'ok';
        readonly record: {
          readonly accountId: string | null;
          readonly organizationIds: readonly string[];
        } | null;
        readonly sessionExpired: boolean;
      }
    | { readonly kind: 'inactive' }
    | { readonly kind: 'unavailable' }
  >;
}

export interface DaemonSharedMultiRepoCreationsModuleOptions {
  readonly dataRoot: string;
  readonly cloudAccount: {
    readonly authority: DaemonSharedMultiRepoCreationsCloudAuthority;
  };
  /**
   * Returns this desktop's install id (passed by Electron main via
   * `core.orgProject.catalog.events`), or `null` when unavailable.
   */
  readonly readDeviceId: () => string | null;
  readonly trustedAuthorityId?: string;
}

/**
 * Composes `core.workspace.sharedMultiRepo.getCreation` and
 * `core.workspace.sharedMultiRepo.listCreations` on `core-daemon` (CAN-9912).
 *
 * Strictly read-only over `<dataRoot>/org-shared-multi-repo-creations`: never
 * writes or creates files while Electron main owns the create coordinator.
 */
export function createDaemonSharedMultiRepoCreationsModule(
  options: DaemonSharedMultiRepoCreationsModuleOptions,
): RuntimeModule {
  const journal = createSharedMultiRepoJournalStore({
    rootDir: () => getOrgSharedMultiRepoCreationsDir(options.dataRoot),
    writeAtomic: () =>
      Promise.reject(
        new Error('Shared multi-repo creations read module cannot write.'),
      ),
  });

  return createCoreSharedMultiRepoCreationsReadModule({
    ...(options.trustedAuthorityId !== undefined
      ? { trustedAuthorityId: options.trustedAuthorityId }
      : {}),
    journal: {
      read: (accountId, creationKey) => journal.read(accountId, creationKey),
      list: (accountId) => journal.list(accountId),
    },
    readIdentity: async (caller) => {
      if (!caller.grants.includes(CORE_ORG_PROJECT_CATALOG_GRANTS.read)) {
        throw new CanopyOperationError({
          kind: 'permission_denied',
          code: 'core.workspace.sharedMultiRepo.accessBlocked',
          message:
            'Shared project creation reads are available only to the desktop app',
          retry: { kind: 'never' },
        });
      }
      const auth = await options.cloudAccount.authority.read();
      if (auth.kind === 'unavailable') {
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: 'Cloud account custody is unavailable.',
          retry: { kind: 'same_request' },
        });
      }
      if (
        auth.kind !== 'ok' ||
        !auth.record?.accountId ||
        auth.sessionExpired
      ) {
        return null;
      }
      const deviceId = options.readDeviceId();
      if (!deviceId) {
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: 'The desktop install identity is unavailable.',
          retry: { kind: 'same_request' },
        });
      }
      return {
        accountId: auth.record.accountId,
        deviceId,
        organizationIds: auth.record.organizationIds,
      };
    },
  });
}
