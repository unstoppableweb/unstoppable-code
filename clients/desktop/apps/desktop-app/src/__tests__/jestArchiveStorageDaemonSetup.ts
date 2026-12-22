import type * as Crypto from 'node:crypto';
import type * as Fs from 'node:fs';
import type * as Platform from '@canopy/core-platform';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type * as Dispatch from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import type * as Protocol from '@canopy/protocol/canopy-core';
import type * as Storage from '../../../core-daemon/src/archive-storage';
import type * as Route from '../main/lib/daemon-archive-storage-route';
import type * as Paths from '../main/lib/paths';

// Main's goldens have no daemon process. Keep target preparation and the real
// storage handlers on the fixture's root, replacing just the transport. The
// daemon socket suite covers peer proof and lease admission.
jest.mock('../main/lib/daemon-archive-storage-route', (): typeof Route => {
  const actual = jest.requireActual<typeof Route>(
    '../main/lib/daemon-archive-storage-route',
  );
  const {
    ARCHIVE_STORAGE_GRANT,
    ARCHIVE_GRANTS,
    CORE_ARCHIVE_STORAGE_INSTRUCTION_DEFINITIONS,
  } = jest.requireActual<typeof Protocol>('@canopy/protocol/canopy-core');
  const { DESKTOP_DISPATCH_TAG_PRINCIPAL } = jest.requireActual<
    typeof Dispatch
  >('@canopy/core-runtime/runtime/dispatch-tag-scope');
  const { randomUUID } = jest.requireActual<typeof Crypto>('node:crypto');
  const authorityId = 'test-archive-storage';
  type Handlers = ReturnType<typeof Storage.createArchiveStorageHandlers>;
  const roots = new Map<string, Handlers>();

  function handlers(): Handlers {
    // Suites change data roots between cases, including inside isolateModules.
    const { getDataDir } =
      jest.requireActual<typeof Paths>('../main/lib/paths');
    const dataRoot = jest
      .requireActual<typeof Fs>('node:fs')
      .realpathSync(getDataDir());
    let current = roots.get(dataRoot);
    if (!current) {
      const { createArchiveStorageHandlers } = jest.requireActual<
        typeof Storage
      >('../../../core-daemon/src/archive-storage');
      current = createArchiveStorageHandlers({
        dataRoot,
        authorityId,
        platform: jest
          .requireActual<typeof Platform>('@canopy/core-platform')
          .hostPlatformOperatingSystem(),
      });
      roots.set(dataRoot, current);
    }
    return current;
  }

  function context(idempotencyKey: string): CanopyHandlerContext {
    return {
      requestId: randomUUID(),
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:archive-storage',
        authorityId,
        interfaceKind: 'desktop',
        grants: [
          ARCHIVE_STORAGE_GRANT,
          ARCHIVE_GRANTS.write,
          'core.worktree.write',
        ],
        dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
      },
      metadata: { idempotencyKey },
      signal: new AbortController().signal,
    };
  }

  return {
    ...actual,
    requireArchivePublicationDaemon: () => Promise.resolve(),
    async publishArchiveInDaemon({
      operation,
      workspaceId,
      worktreeId,
      publication,
    }) {
      const keyed = {
        idempotencyKey: publication.stageId,
        archivePublication: publication,
      };
      const call = context(publication.stageId);
      call.metadata =
        operation === 'core.worktree.archive'
          ? { archivePublication: publication }
          : keyed;
      if (operation === 'core.archive.container.restore') {
        await handlers()[operation](
          {
            destinationScope: { workspaceId },
            archiveId: publication.archiveId,
            conflictPolicy: 'fail',
            expectedRevision: 0,
            _meta: keyed,
          },
          call,
        );
        return;
      }
      if (!worktreeId) throw new Error('Missing archived worktree.');
      const target = {
        scope: { workspaceId },
        worktreeId,
        expectedRevision: 0,
        expectedCreatedAt: publication.createdAt,
      };
      if (operation === 'core.worktree.archive')
        await handlers()[operation]({ ...target, archived: true }, call);
      else await handlers()[operation]({ ...target, _meta: keyed }, call);
    },
    requireArchivePurgeDaemon: () => Promise.resolve(),
    async setArchivedContainerLockedInDaemon(target, locked) {
      if (!target.appManaged) {
        const { workspaceId, archiveId, ...prepared } = target;
        const idempotencyKey = randomUUID();
        await handlers()['core.archive.container.update'](
          {
            workspaceId,
            archiveId,
            prepared,
            locked,
            _meta: { idempotencyKey },
          },
          context(idempotencyKey),
        );
        return { changed: true };
      }
      const op = 'core.archive.container.setLocked';
      const { params, result } =
        CORE_ARCHIVE_STORAGE_INSTRUCTION_DEFINITIONS[op];
      const idempotencyKey = randomUUID();
      return result.parse(
        await handlers()[op](
          params.parse({ ...target, locked, _meta: { idempotencyKey } }),
          context(idempotencyKey),
        ),
      );
    },
    async purgeArchivedContainerInDaemon(target, onlyIfDeleted, operation) {
      if (operation === 'core.archive.container.delete') {
        const { workspaceId, archiveId, ...prepared } = target;
        const idempotencyKey = randomUUID();
        await handlers()[operation](
          {
            workspaceId,
            archiveId,
            prepared: { ...prepared, onlyIfDeleted },
            expectedRevision: 0,
            _meta: { idempotencyKey },
          },
          context(idempotencyKey),
        );
        return;
      }
      const op = 'core.archive.container.purge';
      const { params, result } =
        CORE_ARCHIVE_STORAGE_INSTRUCTION_DEFINITIONS[op];
      const idempotencyKey = randomUUID();
      result.parse(
        await handlers()[op](
          params.parse({ ...target, onlyIfDeleted, _meta: { idempotencyKey } }),
          context(idempotencyKey),
        ),
      );
    },
  };
});
