import { join } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon';
import type { GitRepositoryReader } from '@canopy/core-runtime/node/git/repository-reads';
import type { OrgProjectCatalogService } from '@canopy/core-runtime/node/org-projects/catalog-service';
import { readStrictOriginUrl } from '@canopy/core-runtime/node/org-projects/links-service';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { readW5ManifestView } from '@canopy/core-runtime/node/w5/workspace-metadata/manifest-edit';
import { normalizeCoreWorkspaceActivitySectionOrder } from '@canopy/core-runtime/node/workspace/core-workspace-projection';
import { w5CoreWorkspaceManifestRead } from '@canopy/core-runtime/node/workspace/core-workspace-w5-reads';
import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  prepareSharedMultiRepo,
  sharedMultiRepoPrepareWireError,
  SharedMultiRepoPrepareRefusal,
  SharedMultiRepoUnreadableError,
  type SharedMultiRepoPrepareAccount,
  type SharedMultiRepoPreparePorts,
  type SharedMultiRepoPrepareWorkspace,
} from '@canopy/core-runtime/node/workspace/shared-multi-repo-prepare';
import {
  CORE_ORG_PROJECT_CATALOG_GRANTS,
  CORE_SHARED_MULTI_REPO_QUERIES,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';

/*
 * CAN-9912 L6: `core.workspace.sharedMultiRepo.prepare` on core-daemon, the
 * Create shared project dialog's preview. It reads the daemon's own Cloud
 * account record, the W5 workspace records, the workspace context, the
 * organization catalog (a forced fetch, as main's did) and each personal
 * checkout's origin through the daemon's Git reader. It writes nothing.
 *
 * Create, getCreation and listCreations stay in Electron main with the
 * creation journal and the setup materializer.
 */

const PREPARE = 'core.workspace.sharedMultiRepo.prepare';

const PREPARE_DEFINITIONS = {
  [PREPARE]: CORE_SHARED_MULTI_REPO_QUERIES[PREPARE],
};

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function organizationsOf(
  value: unknown,
): SharedMultiRepoPrepareAccount['organizations'] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const id: unknown = Reflect.get(entry, 'id');
    const role: unknown = Reflect.get(entry, 'role');
    if (typeof id !== 'string' || id.length === 0) return [];
    return [{ id, ...(typeof role === 'string' && { role }) }];
  });
}

/**
 * The preview reads the daemon's Cloud account and forces a catalog fetch, so
 * only a caller holding the peer-only org catalog read grant (the launching
 * desktop's proven peer) reaches it; core.workspace.read alone does not.
 * Refused before anything is read.
 */
function requireCatalogPeer(caller: CanopyCallerDescriptor): void {
  if (caller.grants.includes(CORE_ORG_PROJECT_CATALOG_GRANTS.read)) return;
  throw new CanopyOperationError({
    kind: 'permission_denied',
    message: 'The shared project preview is available only to the desktop app',
    retry: { kind: 'never' },
  });
}

/** Main's caller rule: a local desktop window, or a paired portal session. */
function requireDesktopCaller(caller: CanopyCallerDescriptor): void {
  if (caller.interfaceKind === 'desktop') return;
  if (
    caller.interfaceKind === 'portal' &&
    caller.clientInstanceId.startsWith('portal-session:')
  )
    return;
  throw new SharedMultiRepoPrepareRefusal(
    'permission_denied',
    'A local or paired desktop session is required',
  );
}

export function createDaemonSharedMultiRepoPrepareModule(options: {
  readonly cloudAccount: Pick<DaemonCloudAccountServices, 'authority'>;
  readonly catalog: Pick<OrgProjectCatalogService, 'refresh'>;
  readonly workspaceContext: Pick<
    DaemonWorkspaceContextStore,
    'get' | 'organizationProjectsAvailable'
  >;
  readonly dataRoot: string;
  /** The bundled composition's Git reader; split mode has none. */
  readonly git: () => GitRepositoryReader | undefined;
  readonly gitTimeoutMs: number;
}): RuntimeModule {
  const readers = createW5RecordImageReaders({
    root: () => join(options.dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  });
  const index = readers.index(normalizeCoreWorkspaceActivitySectionOrder);
  const manifests = readers.manifest();

  const ports: SharedMultiRepoPreparePorts = {
    account: async () => {
      const read = await options.cloudAccount.authority.read();
      if (read.kind !== 'ok')
        throw new SharedMultiRepoPrepareRefusal(
          'unavailable',
          'The account could not be read. Try again in a moment.',
        );
      const record = read.record;
      if (record === null)
        return { accountId: undefined, organizations: [], capabilities: [] };
      return {
        accountId: record.accountId ?? undefined,
        organizations: organizationsOf(record.entry['organizations']),
        capabilities: stringList(record.entry['capabilities']),
      };
    },
    workspaces: async () => {
      const snapshot = await index.readStored();
      if (snapshot.authority === 'unreadable')
        throw new SharedMultiRepoUnreadableError();
      return Promise.all(
        snapshot.entries.map(
          async (entry): Promise<SharedMultiRepoPrepareWorkspace> => {
            const read = await manifests.read(entry.id).catch(() => null);
            if (read === null || read.authority === 'unreadable')
              throw new SharedMultiRepoUnreadableError();
            const manifest = w5CoreWorkspaceManifestRead(read);
            const owner =
              read.authority === 'ok'
                ? classifyPersistedWorkspaceOwner(read.document.owner)
                : ({ kind: 'personal' } as const);
            return {
              id: entry.id,
              type: entry.type,
              repoPaths:
                entry.type === 'single-repo'
                  ? manifest.repoPath
                    ? [manifest.repoPath]
                    : []
                  : entry.type === 'multi-repo' && read.authority === 'ok'
                    ? readW5ManifestView(read.document).view.repos.map(
                        (repo) => repo.repoPath,
                      )
                    : [],
              ...(entry.type === 'multi-repo' &&
                manifest.sourceRepoPath && {
                  sourceRepoPath: manifest.sourceRepoPath,
                }),
              ...(owner.kind === 'organization' && {
                owner: {
                  type: 'organization',
                  organizationId: owner.owner.organizationId,
                  projectId: owner.owner.projectId,
                },
              }),
            };
          },
        ),
      );
    },
    selectedOrganizationId: async () => {
      const { context } = await options.workspaceContext.get();
      return context.kind === 'organization'
        ? context.organizationId
        : undefined;
    },
    refreshCatalog: (organizationId) =>
      options.catalog.refresh(
        { kind: 'organization', organizationId },
        { force: true },
      ),
    remoteUrl: (repoPath) => {
      const reader = options.git();
      if (reader === undefined)
        return Promise.reject(
          new SharedMultiRepoPrepareRefusal(
            'unavailable',
            'Repository checks are unavailable. Try again in a moment.',
          ),
        );
      return readStrictOriginUrl(reader, repoPath, options.gitTimeoutMs);
    },
    organizationProjectsAvailable: () =>
      options.workspaceContext.organizationProjectsAvailable(),
  };

  return defineRuntimeModule({
    name: 'core.workspace.sharedMultiRepo.prepare',
    plane: 'core',
    definitions: {
      queries: PREPARE_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        [PREPARE]: async (params, context) => {
          requireCatalogPeer(context.caller);
          try {
            requireDesktopCaller(context.caller);
            const result = await prepareSharedMultiRepo(ports, params);
            return {
              ...result,
              sourceProjects: [...result.sourceProjects],
              repositories: [...result.repositories],
              lockedProjectIds: [...result.lockedProjectIds],
            };
          } catch (error) {
            throw sharedMultiRepoPrepareWireError(error);
          }
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
