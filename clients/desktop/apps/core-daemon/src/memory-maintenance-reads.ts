import { homedir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceCheckoutReads } from '@canopy/core-runtime/node/workspace/workspace-checkout-reads';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import {
  createDaemonMemoryImportTargets,
  MemoryImportTargetsUnavailableError,
  type DaemonMemoryImportTargets,
} from '@canopy/core-runtime/node/workspace/daemon-memory-import-targets';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { CoreWorkspaceReadsLoader } from '@canopy/core-runtime/node/workspace/core-workspace-read-module';
import {
  listMemoryReplacementFiles,
  memoryReplacementRevision,
} from '@canopy/memory-store/memory-replacement-files';
import { listLocalMemorySnapshots } from '@canopy/memory-store/memory-snapshots';
import {
  claudeCodeProjectsDirFor,
  codexHomeFor,
  listLocalMemoryImportSources,
  localMemoryImportSourcesDigest,
} from '@canopy/memory-store/import/sources';
import {
  CORE_MEMORY_MAINTENANCE_QUERY_DEFINITIONS,
  MEMORY_GRANTS,
  type ExplorerMemoryTarget,
} from '@canopy/protocol/canopy-core';
import {
  botMemoryUnavailable,
  createDaemonBotMemoryAdmission,
  type BotsEnabledCheck,
  type DaemonMemoryReplicas,
} from './memory-explorer-module';

export const CORE_MEMORY_MAINTENANCE_READ_CALLER_GRANTS = [
  MEMORY_GRANTS.read,
] as const;

interface SnapshotScope {
  readonly dir: string;
  readonly accountId: string | null;
}

export interface DaemonMemoryMaintenanceReadOptions {
  readonly dataRoot: string;
  readonly workspaceKnown?: (
    workspaceId: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  readonly importSources?: DaemonMemoryImportSourceReads;
  readonly isBotsEnabled?: BotsEnabledCheck;
  readonly replicas?: DaemonMemoryReplicas;
}

export interface DaemonMemoryImportSourceReads {
  readonly normalizer: WorkspaceConfigNormalizer;
  readonly checkout?: WorkspaceCheckoutReads;
  readonly workspaceIds: (
    context: CanopyHandlerContext,
  ) => Promise<readonly string[]>;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: () => string;
  readonly repoRootTimeoutMs?: number;
}

type WorkspaceKnown = NonNullable<
  DaemonMemoryMaintenanceReadOptions['workspaceKnown']
>;

const WORKSPACE_PAGE_SIZE = 500;
const MAX_WORKSPACE_PAGES = 64;

export function workspaceListedBy(
  loader: CoreWorkspaceReadsLoader,
): WorkspaceKnown {
  return async (workspaceId, context) => {
    const list = (await loader.load()).handlers['core.workspace.list'];
    let cursor: string | undefined;
    for (let pages = 0; pages < MAX_WORKSPACE_PAGES; pages += 1) {
      const page = await list(
        {
          pageSize: WORKSPACE_PAGE_SIZE,
          ...(cursor !== undefined && { cursor }),
        },
        context,
      );
      if (page.items.some((item) => item.workspaceId === workspaceId))
        return true;
      if (page.nextCursor === null) return false;
      cursor = page.nextCursor;
    }
    throw workspaceListTooLong();
  };
}

export function workspacesListedBy(
  loader: CoreWorkspaceReadsLoader,
): DaemonMemoryImportSourceReads['workspaceIds'] {
  return async (context) => {
    const list = (await loader.load()).handlers['core.workspace.list'];
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < MAX_WORKSPACE_PAGES; pages += 1) {
      const page = await list(
        {
          pageSize: WORKSPACE_PAGE_SIZE,
          ...(cursor !== undefined && { cursor }),
        },
        context,
      );
      ids.push(...page.items.map((item) => item.workspaceId));
      if (page.nextCursor === null) return ids;
      cursor = page.nextCursor;
    }
    throw workspaceListTooLong();
  };
}

export function daemonMemoryImportSourceReads(workspaceReads: {
  readonly options: {
    readonly normalizer: WorkspaceConfigNormalizer;
    readonly checkout?: WorkspaceCheckoutReads;
  };
  readonly loader: CoreWorkspaceReadsLoader;
}): DaemonMemoryImportSourceReads {
  return {
    normalizer: workspaceReads.options.normalizer,
    ...(workspaceReads.options.checkout && {
      checkout: workspaceReads.options.checkout,
    }),
    workspaceIds: workspacesListedBy(workspaceReads.loader),
  };
}

function workspaceNotFound(workspaceId: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: `Project ${workspaceId} was not found.`,
    code: 'core.memory.workspace.notFound',
    retry: { kind: 'never' },
  });
}

function workspaceListTooLong(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service could not check the project in its project list.',
    retry: { kind: 'never' },
  });
}

function memoryReadsStopped(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service is stopping and no longer reads memory.',
    retry: { kind: 'never' },
  });
}

function importSourcesUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service could not list the memory files to import.',
    retry: { kind: 'never' },
  });
}

function workspaceMemoryUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service does not read project memory.',
    retry: { kind: 'never' },
  });
}

export function createDaemonMemoryMaintenanceReadModule(
  options: DaemonMemoryMaintenanceReadOptions,
): RuntimeModule {
  let stopped = false;
  const importSources = options.importSources;
  const importTargets =
    importSources &&
    ((context: CanopyHandlerContext): DaemonMemoryImportTargets =>
      createDaemonMemoryImportTargets({
        dataRoot: options.dataRoot,
        normalizer: importSources.normalizer,
        ...(importSources.checkout && { checkout: importSources.checkout }),
        ...(importSources.repoRootTimeoutMs !== undefined && {
          repoRootTimeoutMs: importSources.repoRootTimeoutMs,
        }),
        workspaceIds: () => importSources.workspaceIds(context),
      }));
  const admission = createDaemonBotMemoryAdmission(
    options.isBotsEnabled !== undefined
      ? { isBotsEnabled: options.isBotsEnabled }
      : {},
  );
  const local = (dir: string): SnapshotScope => ({ dir, accountId: null });
  const snapshotScope = async (
    target: ExplorerMemoryTarget,
    context: CanopyHandlerContext,
  ): Promise<SnapshotScope> => {
    if (target.scope === 'user')
      return (
        options.replicas?.resolveScope(target) ??
        local(join(options.dataRoot, 'memory'))
      );
    if (target.scope === 'bot')
      return local(
        await admission.admit(options.dataRoot, target.botId, context, {
          entryNotFoundCode: false,
        }),
      );
    if (options.workspaceKnown === undefined)
      throw workspaceMemoryUnavailable();
    if (!(await options.workspaceKnown(target.workspaceId, context)))
      throw workspaceNotFound(target.workspaceId);
    return (
      options.replicas?.resolveScope(target) ??
      local(join(options.dataRoot, 'workspaces', target.workspaceId, 'memory'))
    );
  };
  return defineRuntimeModule({
    name: 'core.memory.maintenance.read',
    plane: 'core',
    services: [
      {
        name: 'core.memory.maintenance.read',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
          },
        },
      },
    ],
    definitions: {
      queries: {
        'core.memory.snapshot.list':
          CORE_MEMORY_MAINTENANCE_QUERY_DEFINITIONS[
            'core.memory.snapshot.list'
          ],
        'core.memory.import.sources.list':
          CORE_MEMORY_MAINTENANCE_QUERY_DEFINITIONS[
            'core.memory.import.sources.list'
          ],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.memory.snapshot.list': async ({ target }, context) => {
          if (stopped) throw memoryReadsStopped();
          const { dir, accountId } = await snapshotScope(target, context);
          const [files, snapshots] = await Promise.all([
            listMemoryReplacementFiles(dir, options.dataRoot),
            listLocalMemorySnapshots(dir, options.dataRoot),
          ]);
          if (
            target.scope === 'bot' &&
            !(await admission.isAdmitted(options.dataRoot, target.botId))
          )
            throw botMemoryUnavailable();
          return {
            revision: memoryReplacementRevision(files, accountId),
            snapshots: snapshots.map((snapshot) => ({
              snapshotId: snapshot.id,
              createdAt: snapshot.createdAt,
              reason: snapshot.reason,
              topicCount: snapshot.topicCount,
            })),
          };
        },
        'core.memory.import.sources.list': async ({ workspaceId }, context) => {
          if (stopped) throw memoryReadsStopped();
          if (!importSources || !importTargets)
            throw importSourcesUnavailable();
          const environment = importSources.environment ?? process.env;
          if (
            environment.CLAUDE_CONFIG_DIR !== undefined ||
            environment.CODEX_HOME?.trim()
          )
            throw importSourcesUnavailable();
          const targets = importTargets(context);
          let folders;
          try {
            if (workspaceId === undefined) folders = await targets.all();
            else {
              if (options.workspaceKnown === undefined)
                throw importSourcesUnavailable();
              if (!(await options.workspaceKnown(workspaceId, context)))
                throw workspaceNotFound(workspaceId);
              folders = await targets.project(workspaceId);
            }
          } catch (error) {
            if (error instanceof MemoryImportTargetsUnavailableError)
              throw importSourcesUnavailable();
            throw error;
          }
          const sources = await listLocalMemoryImportSources({
            targets: [...folders, { tool: 'codex' }],
            claudeProjectsDir: claudeCodeProjectsDirFor(
              environment,
              importSources.cwd ? importSources.cwd() : process.cwd(),
              environment.HOME || homedir(),
            ),
            codexHome: codexHomeFor(environment),
          });
          return {
            digest: localMemoryImportSourcesDigest(
              sources.map((source) => source.sourcePath),
            ),
            sources: sources.map(({ tool, label }) => ({ tool, label })),
          };
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
