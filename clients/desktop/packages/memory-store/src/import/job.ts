import { readFile } from 'node:fs/promises';
import type {
  LocalMemoryImportHomes,
  LocalMemoryImportPorts,
  LocalMemoryImportScope,
} from './destination';
import { readImportState, scopeHasPendingStagedImports } from './ledger';
import { routeClaudeMemoryContent } from './routing';
import {
  runClaudeMemoryImport,
  runCodexMemoryImport,
  type ClaudeMemoryImportResult,
} from './runner';
import { discoverLocalMemoryImportFiles } from './sources';

/*
 * CAN-9905: external memory import jobs (moved from Electron main's
 * memory/local/import/import-job.ts). One instance per data root is the one
 * writer: every job, automatic or confirmed, runs on its queue, one target
 * at a time, so two jobs never stage the same source at once; the second
 * finds it in the ledger.
 */

const MEMORY_IMPORT_MIN_INTERVAL_MS = 24 * 60 * 60 * 1_000;

/** One folder an import reads, and the memory it imports into. */
export type LocalMemoryImportJobTarget =
  | {
      sourceTool: 'claude-code';
      scope: 'user';
      repoPath: string;
      repoId?: string;
      /** The project it is imported from, kept on its ledger entry. */
      workspaceId?: string;
    }
  | {
      sourceTool: 'claude-code';
      scope: 'workspace';
      repoPath: string;
      repoId?: string;
      workspaceId: string;
    }
  | { sourceTool: 'codex'; scope: 'user' };

export interface LocalMemoryImportBatchResult {
  disabled: boolean;
  staged: number;
  skipped: number;
  deferred: number;
  /** As the importer reports them: they name host paths. */
  errors: string[];
  /** Each scope the batch staged into, once. */
  changed: LocalMemoryImportScope[];
  /** Each scope that holds staged imports no consolidation has taken yet. */
  rearm: LocalMemoryImportScope[];
}

export interface LocalMemoryImportJobsOptions {
  readonly ports: LocalMemoryImportPorts;
  /** The tool homes a job reads, resolved when it starts. */
  readonly homes: () => LocalMemoryImportHomes;
  /** The local memory preference: off, a job imports nothing. */
  readonly enabled: () => Promise<boolean>;
  readonly now?: () => number;
}

export interface LocalMemoryImportJobs {
  /**
   * Imports `targets`. Unforced, a source checked within the last day is
   * left alone. `confirmedSourcePaths`, when given, are the only files the
   * batch may read: a file discovered since a person confirmed the list is
   * left alone.
   */
  run(
    targets: readonly LocalMemoryImportJobTarget[],
    options: {
      force: boolean;
      confirmedSourcePaths?: ReadonlySet<string>;
    },
  ): Promise<LocalMemoryImportBatchResult>;
}

type JobStatus = 'completed' | 'disabled' | 'min-interval';
type JobResult = ClaudeMemoryImportResult & { status: JobStatus };

function emptyJobResult(status: JobStatus): JobResult {
  return {
    status,
    staged: 0,
    skippedUnchanged: 0,
    skippedOversize: 0,
    oversizePaths: [],
    skippedUndrainable: 0,
    deferred: 0,
    errors: [],
  };
}

function targetScope(
  target: LocalMemoryImportJobTarget,
): LocalMemoryImportScope {
  return target.scope === 'user'
    ? { scope: 'user' }
    : { scope: 'workspace', workspaceId: target.workspaceId };
}

function scopeKey(scope: LocalMemoryImportScope): string {
  return scope.scope === 'user' ? 'user' : `workspace:${scope.workspaceId}`;
}

function checkedWithinInterval(
  checkedAt: string | undefined,
  nowMs: number,
): boolean {
  if (checkedAt === undefined) return false;
  const checkedMs = Date.parse(checkedAt);
  return (
    Number.isFinite(checkedMs) &&
    nowMs - checkedMs < MEMORY_IMPORT_MIN_INTERVAL_MS
  );
}

export function createLocalMemoryImportJobs(
  options: LocalMemoryImportJobsOptions,
): LocalMemoryImportJobs {
  const { ports } = options;
  const now = options.now ?? Date.now;
  let queue: Promise<unknown> = Promise.resolve();

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  }

  async function targetDueSourcePaths(
    target: LocalMemoryImportJobTarget,
    homes: LocalMemoryImportHomes,
    nowMs: number,
  ): Promise<string[]> {
    const policy =
      target.sourceTool === 'claude-code' && target.workspaceId
        ? await ports.policy({
            projectId: target.workspaceId,
            worktreeId: target.workspaceId,
          })
        : null;
    if (policy && policy.kind !== 'scoped') return [];
    if (
      policy?.kind === 'scoped' &&
      policy.privateMemory &&
      target.scope === 'user'
    )
      return [];
    const privateWorkspace =
      policy?.kind === 'scoped' &&
      policy.privateMemory &&
      target.scope === 'workspace';
    const discovery = await discoverLocalMemoryImportFiles(
      target.sourceTool === 'codex'
        ? { tool: 'codex' }
        : { tool: 'claude-code', repoPath: target.repoPath },
      homes,
    );
    const dueSourcePaths: string[] = [];
    const state = await readImportState(ports.scopeDir(targetScope(target)));
    const lastChecked = (sourcePath: string): string | undefined => {
      const entry = state.sources[sourcePath];
      return entry && 'importedAt' in entry
        ? (entry.checkedAt ?? entry.importedAt)
        : entry?.checkedAt;
    };
    for (const sourcePath of discovery.oversizeFiles) {
      if (!checkedWithinInterval(lastChecked(sourcePath), nowMs))
        dueSourcePaths.push(sourcePath);
    }
    for (const source of discovery.files) {
      if (target.sourceTool === 'claude-code') {
        let content: string;
        try {
          content = await readFile(source.sourcePath, 'utf8');
        } catch {
          dueSourcePaths.push(source.sourcePath);
          continue;
        }
        if (
          !privateWorkspace &&
          routeClaudeMemoryContent(content, source.modifiedAt).scope !==
            target.scope
        ) {
          continue;
        }
      }
      if (!checkedWithinInterval(lastChecked(source.sourcePath), nowMs))
        dueSourcePaths.push(source.sourcePath);
    }
    return dueSourcePaths;
  }

  async function runJob(
    target: LocalMemoryImportJobTarget,
    force: boolean,
    confirmedSourcePaths: ReadonlySet<string> | undefined,
  ): Promise<JobResult> {
    if (!(await options.enabled())) return emptyJobResult('disabled');
    const homes = options.homes();
    const nowMs = now();
    const checkedAt = new Date(nowMs).toISOString();
    let dueSourcePaths: string[] | undefined = undefined;
    if (!force) {
      try {
        dueSourcePaths = await targetDueSourcePaths(target, homes, nowMs);
      } catch {
        dueSourcePaths = undefined;
      }
    }
    if (dueSourcePaths?.length === 0) return emptyJobResult('min-interval');
    const sourcePaths =
      confirmedSourcePaths === undefined
        ? dueSourcePaths
        : (dueSourcePaths ?? [...confirmedSourcePaths]).filter((sourcePath) =>
            confirmedSourcePaths.has(sourcePath),
          );
    const result =
      target.sourceTool === 'codex'
        ? await runCodexMemoryImport({
            ports,
            homes,
            userScope: true,
            checkedAt,
            ...(sourcePaths ? { sourcePaths } : {}),
          })
        : await runClaudeMemoryImport(
            target.scope === 'user'
              ? {
                  ports,
                  homes,
                  userScope: true,
                  ...(target.workspaceId
                    ? { workspaceId: target.workspaceId }
                    : {}),
                  repoPath: target.repoPath,
                  ...(target.repoId ? { repoId: target.repoId } : {}),
                  scopeFilter: 'user',
                  checkedAt,
                  ...(sourcePaths ? { sourcePaths } : {}),
                }
              : {
                  ports,
                  homes,
                  workspaceId: target.workspaceId,
                  repoPath: target.repoPath,
                  ...(target.repoId ? { repoId: target.repoId } : {}),
                  scopeFilter: 'workspace',
                  checkedAt,
                  ...(sourcePaths ? { sourcePaths } : {}),
                },
          );
    return { status: 'completed', ...result };
  }

  return {
    async run(targets, { force, confirmedSourcePaths }) {
      const results = await Promise.all(
        targets.map((target) =>
          enqueue(() => runJob(target, force, confirmedSourcePaths)),
        ),
      );
      const skippedOversize = new Set(
        results.flatMap((result) => result.oversizePaths),
      ).size;
      const disabled =
        results.length > 0 &&
        results.every((result) => result.status === 'disabled');
      const changed = new Map<string, LocalMemoryImportScope>();
      targets.forEach((target, index) => {
        if ((results[index]?.staged ?? 0) > 0) {
          const scope = targetScope(target);
          changed.set(scopeKey(scope), scope);
        }
      });
      const rearm: LocalMemoryImportScope[] = [];
      if (!disabled) {
        const involved = new Map<string, LocalMemoryImportScope>();
        for (const target of targets) {
          const scope = targetScope(target);
          involved.set(scopeKey(scope), scope);
        }
        for (const [key, scope] of involved) {
          if (
            changed.has(key) ||
            (await scopeHasPendingStagedImports(ports.scopeDir(scope)))
          )
            rearm.push(scope);
        }
      }
      return {
        disabled,
        staged: results.reduce((total, result) => total + result.staged, 0),
        skipped:
          skippedOversize +
          results.reduce(
            (total, result) =>
              total + result.skippedUnchanged + result.skippedUndrainable,
            0,
          ),
        deferred: results.reduce((total, result) => total + result.deferred, 0),
        errors: results.flatMap((result) => result.errors),
        changed: [...changed.values()],
        rearm,
      };
    },
  };
}
