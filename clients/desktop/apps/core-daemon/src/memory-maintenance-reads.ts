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

/** What a leased caller needs for the memory lists this module serves. */
export const CORE_MEMORY_MAINTENANCE_READ_CALLER_GRANTS = [
  MEMORY_GRANTS.read,
] as const;

export interface DaemonMemoryMaintenanceReadOptions {
  /** The data root Electron main keeps its device-local memory under. */
  readonly dataRoot: string;
  /**
   * Whether the project is one the daemon's own read-only workspace reads
   * list. Absent, workspace memory is not served here.
   */
  readonly workspaceKnown?: (
    workspaceId: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  /**
   * What the import source list reads the projects with (CAN-9123). Absent,
   * the list is not served here.
   */
  readonly importSources?: DaemonMemoryImportSourceReads;
  /**
   * The live Bots Labs gate for Bot-scope snapshot lists. Absent, the daemon
   * reads `labs-experiments/bots-effective.json` (fail closed).
   */
  readonly isBotsEnabled?: BotsEnabledCheck;
  /**
   * The signed-in account's replicas (CAN-9910 PR1): a user or project scope
   * it keeps lists the replica's snapshots and revision.
   */
  readonly replicas?: DaemonMemoryReplicas;
}

export interface DaemonMemoryImportSourceReads {
  /** The manifest normalizer Electron main reads with. */
  readonly normalizer: WorkspaceConfigNormalizer;
  /** The checkout reads the source overlay needs, with its `repoRoot`. */
  readonly checkout?: WorkspaceCheckoutReads;
  /** Every project the daemon's own workspace list names. */
  readonly workspaceIds: (
    context: CanopyHandlerContext,
  ) => Promise<readonly string[]>;
  /** The environment Electron main launched the daemon with. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: () => string;
  /** How long a source checkout's repository root read may take. */
  readonly repoRootTimeoutMs?: number;
}

type WorkspaceKnown = NonNullable<
  DaemonMemoryMaintenanceReadOptions['workspaceKnown']
>;

const WORKSPACE_PAGE_SIZE = 500;
/** 32,000 projects: a list longer than that is refused, never walked forever. */
const MAX_WORKSPACE_PAGES = 64;

/**
 * Whether the daemon's own read-only workspace list names the project. That
 * list is the sidebar projection Electron main checks a project against, so a
 * project whose settings can't be read is left out on both sides and the read
 * is refused as not found.
 */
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

/** Every project id the daemon's own workspace list names, in its order. */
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

/** The import source reads over the daemon's own workspace reads. */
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

/** The list main answers in process; never names a path or the reason's details. */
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

/**
 * `core.memory.snapshot.list` for Electron main's own windows (CAN-9056):
 * the same snapshots and revision main's dispatcher answers, read from the
 * same device-local folders under the same data root. It only reads; the
 * workspace check goes through the daemon's own read-only workspace reads.
 *
 * `core.memory.import.sources.list` (CAN-9123): the files a manual import
 * reads and the digest main's import checks, found as main finds them. It
 * only stats files, never reads one, and answers labels, never a path.
 */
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
  const scopeDir = async (
    target: ExplorerMemoryTarget,
    context: CanopyHandlerContext,
  ): Promise<string> => {
    if (target.scope === 'user')
      return (
        options.replicas?.resolveScope(target)?.dir ??
        join(options.dataRoot, 'memory')
      );
    // A Bot never falls through to user or project memory (CAN-9910 M-Bot).
    if (target.scope === 'bot')
      return admission.admit(options.dataRoot, target.botId, context, {
        entryNotFoundCode: false,
      });
    if (options.workspaceKnown === undefined)
      throw workspaceMemoryUnavailable();
    if (!(await options.workspaceKnown(target.workspaceId, context)))
      throw workspaceNotFound(target.workspaceId);
    return (
      options.replicas?.resolveScope(target)?.dir ??
      join(options.dataRoot, 'workspaces', target.workspaceId, 'memory')
    );
  };
  return defineRuntimeModule({
    name: 'core.memory.maintenance.read',
    plane: 'core',
    services: [
      {
        name: 'core.memory.maintenance.read',
        plane: 'core',
        // Before the shared workspace reads stop (phase 4): a read that comes
        // later is refused, so it never loads them again.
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
          const dir = await scopeDir(target, context);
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
            revision: memoryReplacementRevision(files),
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
          // Default homes only: main starts the daemon without either
          // variable, so a set one can't be proven to name main's folders.
          // Refused before the project check or any read.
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
              // The list check comes first: no path is built from an id it
              // doesn't name.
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
              // As homedir() reads it for this process.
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
