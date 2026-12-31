import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { createDaemonLocalMemoryPolicy } from '@canopy/core-runtime/node/memory';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations';
import {
  createDaemonMemoryImportTargets,
  MemoryImportTargetsUnavailableError,
  type DaemonMemoryImportTargets,
} from '@canopy/core-runtime/node/workspace/daemon-memory-import-targets';
import { runWithMemoryDataDir } from '@canopy/memory-store/bot-memory-paths';
import type {
  LocalMemoryImportHomes,
  LocalMemoryImportPorts,
  LocalMemoryImportScope,
} from '@canopy/memory-store/import/destination';
import {
  createLocalMemoryImportJobs,
  type LocalMemoryImportBatchResult,
  type LocalMemoryImportJobTarget,
} from '@canopy/memory-store/import/job';
import {
  claudeCodeProjectsDirFor,
  codexHomeFor,
  listLocalMemoryImportSources,
  localMemoryImportSourcesDigest,
  NON_DEFAULT_MEMORY_IMPORT_HOMES_MESSAGE,
  usesDefaultMemoryImportHomes,
  type LocalMemoryImportSourceFile,
  type LocalMemoryImportSourceTarget,
} from '@canopy/memory-store/import/sources';
import { MemoryPathNotContainedError } from '@canopy/memory-store/memory-files';
import {
  CORE_MEMORY_IMPORT_AUTOMATIC_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS,
  MEMORY_GRANTS,
  MEMORY_IMPORT_AUTOMATIC_GRANT,
  type MemoryImportAutomaticResult,
  type MemoryImportExternalResult,
  type MemoryTarget,
} from '@canopy/protocol/canopy-core';
import type { DaemonMemoryImportSourceReads } from './memory-maintenance-reads';

/*
 * CAN-9905: core-daemon is the one writer of external memory imports. A
 * confirmed import (`core.memory.import.external`) stages exactly the files
 * its digest names; Electron main's startup run, a project opening and the
 * Settings button come in on their own trusted trigger
 * (`core.memory.import.automatic`). Both run on one job queue over this data
 * root's device-local memory, reading the default tool homes only, and no
 * host path is ever answered.
 */

/** The trusted trigger's grant, held only by the launching desktop's peer. */
export const CORE_MEMORY_IMPORT_AUTOMATIC_GRANT = MEMORY_IMPORT_AUTOMATIC_GRANT;

/** What the launching desktop's proven peer holds for these imports. */
export const CORE_MEMORY_IMPORT_CALLER_GRANTS = [
  MEMORY_GRANTS.write,
  MEMORY_IMPORT_AUTOMATIC_GRANT,
] as const;

export const CORE_MEMORY_IMPORT_OPERATIONS = [
  'core.memory.import.external',
  'core.memory.import.automatic',
] as const;

export interface DaemonMemoryImportOptions {
  /** The data root Electron main keeps its device-local memory under. */
  readonly dataRoot: string;
  /** How the projects are read, as the import source list reads them. */
  readonly importSources: Pick<
    DaemonMemoryImportSourceReads,
    | 'normalizer'
    | 'checkout'
    | 'workspaceIds'
    | 'environment'
    | 'cwd'
    | 'repoRootTimeoutMs'
  >;
  /** Whether the daemon's own workspace list names the project. */
  readonly workspaceKnown?: (
    workspaceId: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  /** Called once per memory an import staged into. */
  readonly notifyChanged?: (target: MemoryTarget) => void;
  /** Arms background consolidation for each memory an import re-arms (O6). */
  readonly rearm?: (target: MemoryTarget) => void;
}

function stopping(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service is stopping and no longer imports memory.',
    retry: { kind: 'never' },
  });
}

function homesUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: NON_DEFAULT_MEMORY_IMPORT_HOMES_MESSAGE,
    retry: { kind: 'never' },
  });
}

/** A project's folders couldn't be read: named so a person can act on it. */
function projectsUnreadable(workspaceId?: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      workspaceId === undefined
        ? "One of your projects' settings or folders could not be read, so memory can't be imported from every project at once. Import from one project at a time, or check that project's settings and folders, then try again."
        : "This project's settings or folders could not be read, so its memory can't be imported. Check the project's settings and folders, then try again.",
    retry: { kind: 'never' },
  });
}

function importUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service could not import memory from these folders.',
    retry: { kind: 'never' },
  });
}

function workspaceNotFound(workspaceId: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: `Project ${workspaceId} was not found.`,
    code: 'core.memory.workspace.notFound',
    retry: { kind: 'never' },
  });
}

function sourcesChanged(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    message:
      'The memory files to import changed since they were listed. List them again first.',
    code: 'core.memory.import.sourcesChanged',
    retry: {
      kind: 'after_refresh',
      resource: 'core.memory.import.sources.list',
    },
  });
}

function triggerDenied(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message: 'Only the desktop app starts an import nobody confirmed.',
    retry: { kind: 'never' },
  });
}

function keyReused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  });
}

/** The device-local folder of a user or project memory under `dataRoot`. */
function scopeDirUnder(
  dataRoot: string,
  scope: LocalMemoryImportScope,
): string {
  if (scope.scope === 'user') return join(dataRoot, 'memory');
  const workspacesRoot = resolve(dataRoot, 'workspaces');
  const candidate = resolve(workspacesRoot, scope.workspaceId, 'memory');
  const rel = relative(workspacesRoot, candidate);
  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel) ||
    rel.includes('\0')
  )
    throw new MemoryPathNotContainedError(
      'Workspace memory path escapes workspaces root.',
    );
  return candidate;
}

/**
 * Runs an import so that only typed refusals leave it: an unexpected
 * failure (a folder that can't be read, a ledger write) is answered as the
 * import being unavailable, with no message, stack or host path.
 */
async function pathFree<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    throw importUnavailable();
  }
}

function asTarget(scope: LocalMemoryImportScope): MemoryTarget {
  return scope.scope === 'user'
    ? { scope: 'user' }
    : { scope: 'workspace', workspaceId: scope.workspaceId };
}

/**
 * The importer's failures without host paths: a listed file by its label,
 * anything else as one step, each with only its system error code.
 */
function portableImportErrors(
  errors: readonly string[],
  sources: readonly LocalMemoryImportSourceFile[],
): string[] {
  const portable = errors.map((error) => {
    const source = sources.find((entry) =>
      error.startsWith(`${entry.sourcePath}:`),
    );
    const code = /\b(E[A-Z]{2,})\b/.exec(error)?.[1];
    const reason = code === undefined ? '' : ` (${code})`;
    return source
      ? `${source.label} could not be imported${reason}.`
      : `A step of the import could not finish${reason}.`;
  });
  return [...new Set(portable)];
}

/** The folders a job's targets read, each once, in order. */
function sourceTargets(
  targets: readonly LocalMemoryImportJobTarget[],
): LocalMemoryImportSourceTarget[] {
  const seen = new Set<string>();
  const folders: LocalMemoryImportSourceTarget[] = [];
  let codex = false;
  for (const target of targets) {
    if (target.sourceTool === 'codex') {
      codex = true;
      continue;
    }
    if (seen.has(target.repoPath)) continue;
    seen.add(target.repoPath);
    folders.push({ tool: 'claude-code', repoPath: target.repoPath });
  }
  return codex ? [...folders, { tool: 'codex' }] : folders;
}

export function createDaemonMemoryImportModule(
  options: DaemonMemoryImportOptions,
): RuntimeModule {
  let stopped = false;
  const { dataRoot, importSources } = options;
  const policy = createDaemonLocalMemoryPolicy({ dataRoot });
  const ports: LocalMemoryImportPorts = {
    policy: (location) => policy.policy(location),
    scopeDir: (scope) => scopeDirUnder(dataRoot, scope),
  };

  /**
   * The default tool homes, which are all the daemon is launched with; a set
   * Claude config folder or Codex home can't be proven to be main's.
   */
  function homes(): LocalMemoryImportHomes {
    const environment = importSources.environment ?? process.env;
    if (!usesDefaultMemoryImportHomes(environment)) throw homesUnavailable();
    return {
      claudeProjectsDir: claudeCodeProjectsDirFor(
        environment,
        importSources.cwd ? importSources.cwd() : process.cwd(),
        environment.HOME || homedir(),
      ),
      codexHome: codexHomeFor(environment),
    };
  }

  const jobs = createLocalMemoryImportJobs({
    ports,
    // Checked before each run starts; a refusal is answered first.
    homes,
    enabled: () => policy.enabled(),
  });

  const importTargets = (
    context: CanopyHandlerContext,
  ): DaemonMemoryImportTargets =>
    createDaemonMemoryImportTargets({
      dataRoot,
      normalizer: importSources.normalizer,
      ...(importSources.checkout && { checkout: importSources.checkout }),
      ...(importSources.repoRootTimeoutMs !== undefined && {
        repoRootTimeoutMs: importSources.repoRootTimeoutMs,
      }),
      workspaceIds: () => importSources.workspaceIds(context),
    });

  async function knownWorkspace(
    workspaceId: string,
    context: CanopyHandlerContext,
  ): Promise<void> {
    if (options.workspaceKnown === undefined) throw importUnavailable();
    if (!(await options.workspaceKnown(workspaceId, context)))
      throw workspaceNotFound(workspaceId);
  }

  /**
   * What a job reads, as Electron main's import job chose it: every
   * project's folders into user memory (startup, and a manual import without
   * a project), or one project's into its own memory (a project opening),
   * or both (a manual import of one project); Codex's into user memory.
   */
  async function jobTargets(
    context: CanopyHandlerContext,
    kind: 'all-user' | 'project' | 'project-both',
    workspaceId?: string,
    skip?: (workspaceId: string) => void,
  ): Promise<LocalMemoryImportJobTarget[]> {
    const targets = importTargets(context);
    try {
      if (kind === 'all-user') {
        const projects = await targets.allProjects(skip && { skip });
        return [
          ...projects.flatMap((project) =>
            project.repos.map(
              (repo): LocalMemoryImportJobTarget => ({
                sourceTool: 'claude-code',
                scope: 'user',
                workspaceId: project.workspaceId,
                repoPath: repo.repoPath,
                ...(repo.repoId !== undefined && { repoId: repo.repoId }),
              }),
            ),
          ),
          { sourceTool: 'codex', scope: 'user' },
        ];
      }
      if (workspaceId === undefined) throw importUnavailable();
      const repos = await targets.projectRepos(workspaceId);
      const scopes: Array<'user' | 'workspace'> =
        kind === 'project' ? ['workspace'] : ['user', 'workspace'];
      const own = repos.flatMap((repo) =>
        scopes.map(
          (scope): LocalMemoryImportJobTarget => ({
            sourceTool: 'claude-code',
            scope,
            workspaceId,
            repoPath: repo.repoPath,
            ...(repo.repoId !== undefined && { repoId: repo.repoId }),
          }),
        ),
      );
      return kind === 'project'
        ? own
        : [...own, { sourceTool: 'codex', scope: 'user' }];
    } catch (error) {
      if (error instanceof MemoryImportTargetsUnavailableError)
        throw projectsUnreadable(kind === 'all-user' ? undefined : workspaceId);
      throw error;
    }
  }

  async function listSources(
    targets: readonly LocalMemoryImportJobTarget[],
    jobHomes: LocalMemoryImportHomes,
  ): Promise<LocalMemoryImportSourceFile[]> {
    return listLocalMemoryImportSources({
      targets: sourceTargets(targets),
      claudeProjectsDir: jobHomes.claudeProjectsDir,
      codexHome: jobHomes.codexHome,
    });
  }

  function announce(result: LocalMemoryImportBatchResult): void {
    for (const scope of result.changed)
      options.notifyChanged?.(asTarget(scope));
    if (!result.disabled)
      for (const scope of result.rearm) options.rearm?.(asTarget(scope));
  }

  const externals = new KeyedOutcomes<MemoryImportExternalResult>({
    reusedError: keyReused,
  });
  const automatics = new KeyedOutcomes<MemoryImportAutomaticResult>({
    reusedError: keyReused,
  });

  return defineRuntimeModule({
    name: 'core.memory.import',
    plane: 'core',
    services: [
      {
        name: 'core.memory.import',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
          },
        },
      },
    ],
    definitions: {
      queries: {},
      instructions: {
        'core.memory.import.external':
          CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS[
            'core.memory.import.external'
          ],
        'core.memory.import.automatic':
          CORE_MEMORY_IMPORT_AUTOMATIC_INSTRUCTION_DEFINITIONS[
            'core.memory.import.automatic'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.memory.import.external': (params, context) =>
          externals.run(context, params, () =>
            runWithMemoryDataDir(dataRoot, () =>
              pathFree(async () => {
                if (stopped) throw stopping();
                const { workspaceId } = params;
                if (workspaceId !== undefined)
                  await knownWorkspace(workspaceId, context);
                const jobHomes = homes();
                // The projects the daemon's own list reads: where it can't
                // read one, the list is main's and this import is refused
                // plainly (unavailable), never as changed files.
                const targets = await jobTargets(
                  context,
                  workspaceId === undefined ? 'all-user' : 'project-both',
                  workspaceId,
                );
                // Listed again here, as the job will read them: only the files
                // the person confirmed are imported, or none.
                const sources = await listSources(targets, jobHomes);
                if (
                  localMemoryImportSourcesDigest(
                    sources.map((source) => source.sourcePath),
                  ) !== params.expectedSourcesDigest
                )
                  throw sourcesChanged();
                const result = await jobs.run(targets, {
                  force: true,
                  confirmedSourcePaths: new Set(
                    sources.map((source) => source.sourcePath),
                  ),
                });
                announce(result);
                return {
                  disabled: result.disabled,
                  staged: result.staged,
                  skipped: result.skipped,
                  deferred: result.deferred,
                  errors: portableImportErrors(result.errors, sources),
                };
              }),
            ),
          ),
        'core.memory.import.automatic': (params, context) => {
          // The grant is checked here as well as at admission: holding
          // core.memory.write (an agent action) confirms an import, it never
          // starts one nobody confirmed.
          if (!context.caller.grants.includes(MEMORY_IMPORT_AUTOMATIC_GRANT))
            return Promise.reject(triggerDenied());
          return automatics.run(context, params, () =>
            runWithMemoryDataDir(dataRoot, () =>
              pathFree(async () => {
                if (stopped) throw stopping();
                const workspaceId =
                  'workspaceId' in params ? params.workspaceId : undefined;
                if (workspaceId !== undefined)
                  await knownWorkspace(workspaceId, context);
                const jobHomes = homes();
                // A project whose folders can't be read is left out, as the
                // sidebar leaves it out, rather than stopping every import.
                let skippedProjects = 0;
                const targets = await jobTargets(
                  context,
                  params.trigger === 'startup' ||
                    (params.trigger === 'settings' && workspaceId === undefined)
                    ? 'all-user'
                    : params.trigger === 'workspace'
                      ? 'project'
                      : 'project-both',
                  workspaceId,
                  () => {
                    skippedProjects += 1;
                  },
                );
                const result = await jobs.run(targets, {
                  // Settings imports now; the others once a day per source.
                  force: params.trigger === 'settings',
                });
                announce(result);
                // Labels only name the failures; a list that can't be read
                // now never loses the import's own result.
                const sources =
                  result.errors.length > 0
                    ? await listSources(targets, jobHomes).catch(() => [])
                    : [];
                return {
                  disabled: result.disabled,
                  staged: result.staged,
                  skipped: result.skipped,
                  deferred: result.deferred,
                  errors: [
                    ...portableImportErrors(result.errors, sources),
                    ...(skippedProjects > 0
                      ? [
                          `${skippedProjects} project${skippedProjects === 1 ? '' : 's'} could not be read, so ${skippedProjects === 1 ? 'its' : 'their'} memory was not imported.`,
                        ]
                      : []),
                  ],
                  changed: result.changed.map(asTarget),
                  rearm: result.rearm.map(asTarget),
                };
              }),
            ),
          );
        },
      },
      streams: {},
    },
  });
}
