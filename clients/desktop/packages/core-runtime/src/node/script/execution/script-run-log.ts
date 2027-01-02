import {
  isScriptRunChildProven,
  type ScriptRunChildStop,
  type ScriptRunChildStopMode,
  type ScriptRunGroupListing,
  type ScriptRunGroupStop,
} from './script-run-stop';
import { randomUUID } from 'node:crypto';
import {
  access,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import {
  CoreScriptCommandShellSchema,
  WorkerScriptDescriptorSchema,
  type WorkerScriptDescriptor,
  type WorkerScriptExecution,
} from '@canopy/protocol/canopy-core';
import {
  MAX_SCRIPT_DEV_SERVER_LABEL_LENGTH,
  MAX_SCRIPT_DEV_SERVER_PATTERN_LENGTH,
  MAX_SCRIPT_DEV_SERVER_PATTERNS,
} from '@canopy/protocol/scripts';

import {
  appendRunLogLines,
  completeRunLogFiles,
  createRunLogCoordinator,
  readRunLogTailLines,
  startRunLogFiles,
  writeRunLogMeta,
  type RunLogAccess,
  type RunLogFiles,
} from './run-log-files';

export type ScriptRunInvocation = WorkerScriptExecution['invocation'];

export interface PersistedScriptRunFile {
  version: 1;
  runId: string;
  script: WorkerScriptDescriptor;
  invocation: ScriptRunInvocation;
  status: 'running' | 'success' | 'failed' | 'cancelled';
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  instanceId?: string;
  writer?: ScriptRunWriter;
  spawner?: string;
  outcome?: 'lost';
  child?: ScriptRunChild;
  orphaned?: true;
}

export interface ScriptRunChild {
  readonly pid: number;
  readonly processGroupId?: number;
  readonly startIdentity?: string;
  readonly executablePath?: string;
}

export type ScriptRunChildReap = 'reaped' | 'gone' | 'unproven';

export interface ScriptRunWriter {
  readonly pid: number;
  readonly startIdentity: string;
}

export type ScriptRunSpawner = 'daemon' | 'electron';

export interface ScriptRunChildReapOptions {
  readonly signal: boolean;
}

export interface ScriptRunReapPass {
  readonly checked: number;
  readonly failed: readonly string[];
}

export type ScriptRunStopOwnership = 'own' | 'own-or-legacy';

export type ScriptRunWriterState = 'running' | 'gone' | 'unverifiable';

export interface ScriptRunWriterFence {
  readonly spawner?: ScriptRunSpawner;
  readonly signalOnlySpawner?: ScriptRunSpawner;
  self(): Promise<ScriptRunWriter | null>;
  inspect(writer: ScriptRunWriter): Promise<ScriptRunWriterState>;
  identifyChild?(pid: number): Promise<ScriptRunChild | null>;
  reapChild?(
    child: ScriptRunChild,
    options?: ScriptRunChildReapOptions,
  ): Promise<ScriptRunChildReap>;
  stopChild?(
    child: ScriptRunChild,
    mode: ScriptRunChildStopMode,
  ): Promise<ScriptRunChildStop>;
  readonly refusesUnidentifiedStop?: true;
  readonly stopOwnership?: ScriptRunStopOwnership;
  listGroup?(
    child: ScriptRunChild,
    runStartedAtMs: number,
    runId: string,
  ): Promise<ScriptRunGroupListing>;
  stopGroup?(
    child: ScriptRunChild,
    runStartedAtMs: number,
    runId: string,
    members: readonly {
      readonly pid: number;
      readonly startIdentity: string;
    }[],
  ): Promise<ScriptRunGroupStop>;
}

export interface ScriptRunLogRef {
  projectId: string;
  worktreeId: string;
  script: WorkerScriptDescriptor;
  runId: string;
}

export interface ScriptRunCompletion {
  success: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
}

export type ScriptRunLogSnapshotResult =
  | { status: 'copied' }
  | { status: 'superseded' }
  | { status: 'missing' }
  | { status: 'error'; message: string };

export interface ScriptRunLogPaths {
  runDir(projectId: string, worktreeId: string): string;
  fileStem(scriptKey: string): string;
}

export interface RunLogProcessLock {
  run<T>(
    runDir: string,
    work: () => Promise<T>,
    access: RunLogAccess,
  ): Promise<T>;
}

export interface ScriptRunLogStoreOptions {
  paths: ScriptRunLogPaths;
  files: RunLogFiles;
  warn?: (message: string, details: Record<string, unknown>) => void;
  clock?: () => number;
  writerFence?: ScriptRunWriterFence;
  processLock?: RunLogProcessLock;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseScriptRunWriter(value: unknown): ScriptRunWriter | null {
  if (
    !isRecord(value) ||
    typeof value.pid !== 'number' ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0 ||
    typeof value.startIdentity !== 'string' ||
    value.startIdentity.length === 0 ||
    value.startIdentity.length > 512
  )
    return null;
  return { pid: value.pid, startIdentity: value.startIdentity };
}

function stopsRunOf(
  fence: ScriptRunWriterFence | undefined,
  spawner: string | undefined,
): boolean {
  const ownership = fence?.stopOwnership;
  if (ownership === undefined) return true;
  if (spawner === undefined) return ownership === 'own-or-legacy';
  return spawner === fence?.spawner;
}

function parseScriptRunSpawner(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    ? value
    : 'unreadable';
}

function boundedText(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    ? value
    : undefined;
}

function parseScriptRunChild(value: unknown): ScriptRunChild | null {
  if (
    !isRecord(value) ||
    typeof value.pid !== 'number' ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 1
  )
    return null;
  const group = value.processGroupId;
  const startIdentity = boundedText(value.startIdentity, 512);
  const executablePath = boundedText(value.executablePath, 4096);
  return {
    pid: value.pid,
    ...(typeof group === 'number' && Number.isSafeInteger(group) && group > 1
      ? { processGroupId: group }
      : {}),
    ...(startIdentity ? { startIdentity } : {}),
    ...(executablePath ? { executablePath } : {}),
  };
}

function isScriptInvocation(value: unknown): value is ScriptRunInvocation {
  return (
    value === 'automatic-setup' ||
    value === 'manual-run' ||
    value === 'manual-lifecycle' ||
    value === 'workspace-lifecycle'
  );
}

const SCRIPT_LIFECYCLES: ReadonlySet<unknown> = new Set([
  'custom',
  'setup',
  'launch',
  'teardown',
  'before-setup',
  'after-setup',
  'before-launch',
  'after-launch',
  'before-teardown',
  'after-teardown',
]);

function isDevServerPatternSource(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const pattern = value.trim();
  if (
    pattern.length === 0 ||
    pattern.length > MAX_SCRIPT_DEV_SERVER_PATTERN_LENGTH
  )
    return false;
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

function isDevServerPatternEntry(value: unknown): boolean {
  if (typeof value === 'string') return isDevServerPatternSource(value);
  if (!isRecord(value)) return false;
  for (const key of Object.keys(value))
    if (
      key !== 'pattern' &&
      key !== 'label' &&
      key !== 'openTarget' &&
      key !== 'autoOpen'
    )
      return false;
  if (!isDevServerPatternSource(value.pattern)) return false;
  if (value.label !== undefined) {
    if (typeof value.label !== 'string') return false;
    const label = value.label.trim();
    if (label.length === 0 || label.length > MAX_SCRIPT_DEV_SERVER_LABEL_LENGTH)
      return false;
  }
  if (
    value.openTarget !== undefined &&
    value.openTarget !== 'in-app' &&
    value.openTarget !== 'external'
  )
    return false;
  return value.autoOpen === undefined || typeof value.autoOpen === 'boolean';
}

function isDevServerPattern(value: unknown): boolean {
  if (Array.isArray(value))
    return (
      value.length > 0 &&
      value.length <= MAX_SCRIPT_DEV_SERVER_PATTERNS &&
      value.every(isDevServerPatternEntry)
    );
  return isDevServerPatternEntry(value);
}

function parseScriptDescriptor(value: unknown): WorkerScriptDescriptor | null {
  if (
    !isRecord(value) ||
    typeof value.scriptKey !== 'string' ||
    typeof value.scriptName !== 'string' ||
    typeof value.label !== 'string' ||
    typeof value.command !== 'string' ||
    !SCRIPT_LIFECYCLES.has(value.lifecycle) ||
    !(
      value.target === 'project' ||
      value.target === 'workspace-root' ||
      value.target === 'workspace-repo'
    ) ||
    (value.repoId !== undefined && typeof value.repoId !== 'string') ||
    (value.repoName !== undefined && typeof value.repoName !== 'string') ||
    (value.devServerPattern !== undefined &&
      !isDevServerPattern(value.devServerPattern))
  )
    return null;
  const parsed = WorkerScriptDescriptorSchema.safeParse({
    scriptKey: value.scriptKey,
    scriptName: value.scriptName,
    label: value.label,
    command: value.command,
    lifecycle: value.lifecycle,
    target: value.target,
    ...(value.repoId !== undefined ? { repoId: value.repoId } : {}),
    ...(value.repoName !== undefined ? { repoName: value.repoName } : {}),
    ...(value.devServerPattern !== undefined
      ? { devServerPattern: value.devServerPattern }
      : {}),
    ...(CoreScriptCommandShellSchema.safeParse(value.shell).success
      ? { shell: value.shell }
      : {}),
    ...(value.interactive === true ? { interactive: true } : {}),
  });
  return parsed.success ? parsed.data : null;
}

function parsePersistedScriptRunFile(
  value: unknown,
): PersistedScriptRunFile | null {
  if (!isRecord(value)) return null;
  const script = parseScriptDescriptor(value.script);
  if (
    value.version !== 1 ||
    typeof value.runId !== 'string' ||
    script === null ||
    !isScriptInvocation(value.invocation) ||
    !(
      value.status === 'running' ||
      value.status === 'success' ||
      value.status === 'failed' ||
      value.status === 'cancelled'
    ) ||
    typeof value.startedAt !== 'string' ||
    typeof value.updatedAt !== 'string' ||
    (value.completedAt !== undefined &&
      typeof value.completedAt !== 'string') ||
    !(value.exitCode === null || typeof value.exitCode === 'number') ||
    typeof value.timedOut !== 'boolean' ||
    typeof value.durationMs !== 'number' ||
    (value.instanceId !== undefined && typeof value.instanceId !== 'string') ||
    (value.outcome !== undefined && value.outcome !== 'lost')
  )
    return null;
  const writer = parseScriptRunWriter(value.writer);
  const spawner = parseScriptRunSpawner(value.spawner);
  const child = parseScriptRunChild(value.child);
  return {
    version: 1,
    runId: value.runId,
    script,
    invocation: value.invocation,
    status: value.status,
    startedAt: value.startedAt,
    updatedAt: value.updatedAt,
    ...(typeof value.completedAt === 'string'
      ? { completedAt: value.completedAt }
      : {}),
    exitCode: value.exitCode,
    timedOut: value.timedOut,
    durationMs: value.durationMs,
    ...(typeof value.instanceId === 'string'
      ? { instanceId: value.instanceId }
      : {}),
    ...(writer ? { writer } : {}),
    ...(spawner ? { spawner } : {}),
    ...(value.outcome === 'lost' ? { outcome: value.outcome } : {}),
    ...(child ? { child } : {}),
    ...(value.orphaned === true && child ? { orphaned: true as const } : {}),
  };
}

function isMissingFileError(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

function describeFileError(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string') {
    return error.code;
  }
  return error instanceof Error ? error.name : 'unknown error';
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function completionStatus(
  completion: ScriptRunCompletion,
): PersistedScriptRunFile['status'] {
  if (completion.success) return 'success';
  return completion.exitCode === null && !completion.timedOut
    ? 'cancelled'
    : 'failed';
}

export function toWorkerScriptExecution(
  meta: PersistedScriptRunFile,
): WorkerScriptExecution {
  return {
    executionId: meta.runId,
    script: meta.script,
    invocation: meta.invocation,
    status:
      meta.outcome === 'lost'
        ? 'lost'
        : meta.orphaned
          ? 'orphaned'
          : meta.status,
    ...(meta.orphaned && meta.child && meta.outcome !== 'lost'
      ? { pid: meta.child.pid }
      : {}),
    ...(meta.outcome === 'lost' && meta.child === undefined
      ? { lostFrom: 'unrecorded' as const }
      : {}),
    ...(meta.orphaned && meta.child && meta.outcome !== 'lost'
      ? {
          orphanIdentity: isScriptRunChildProven(meta.child)
            ? ('recorded' as const)
            : ('unverifiable' as const),
        }
      : {}),
    startedAt: meta.startedAt,
    completedAt: meta.completedAt ?? null,
    exitCode: meta.exitCode,
    timedOut: meta.timedOut,
    durationMs: Math.max(0, Math.round(meta.durationMs)),
  };
}

export class ScriptRunLogStore {
  private instance: string | undefined;
  private selfWriter: Promise<ScriptRunWriter | null> | undefined;
  private readonly runLogs;
  private readonly clock: () => number;

  get instanceId(): string {
    this.instance ??= randomUUID();
    return this.instance;
  }

  constructor(private readonly options: ScriptRunLogStoreOptions) {
    const lock = options.processLock;
    this.runLogs = createRunLogCoordinator(
      options.files,
      lock
        ? {
            exclusive: <T>(
              projectId: string,
              worktreeId: string,
              work: () => Promise<T>,
              access: RunLogAccess,
            ): Promise<T> =>
              lock.run(
                options.paths.runDir(projectId, worktreeId),
                work,
                access,
              ),
          }
        : {},
    );
    this.clock = options.clock ?? Date.now;
  }

  private paths(
    projectId: string,
    worktreeId: string,
    scriptKey: string,
  ): { dirPath: string; metaPath: string; logPath: string } {
    const dirPath = this.options.paths.runDir(projectId, worktreeId);
    const stem = this.options.paths.fileStem(scriptKey);
    return {
      dirPath,
      metaPath: join(dirPath, `${stem}.json`),
      logPath: join(dirPath, `${stem}.log`),
    };
  }

  private async readMeta(
    metaPath: string,
  ): Promise<PersistedScriptRunFile | null> {
    try {
      const raw = await readFile(metaPath, 'utf8');
      return parsePersistedScriptRunFile(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  private async setAsideUnreadable(paths: {
    dirPath: string;
    metaPath: string;
    logPath: string;
  }): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(paths.metaPath, 'utf8');
    } catch {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    if (parsed !== undefined && parsePersistedScriptRunFile(parsed) !== null)
      return;

    const metaAsidePrefix = `${basename(paths.metaPath)}.unreadable-`;
    const logAsidePrefix = `${basename(paths.logPath)}.unreadable-`;
    const names = await readdir(paths.dirPath);
    await Promise.all(
      names
        .filter(
          (name) =>
            name.startsWith(metaAsidePrefix) || name.startsWith(logAsidePrefix),
        )
        .map((name) => rm(join(paths.dirPath, name), { force: true })),
    );

    const suffix = `.unreadable-${this.clock()}`;
    await rename(paths.metaPath, `${paths.metaPath}${suffix}`);
    try {
      await rename(paths.logPath, `${paths.logPath}${suffix}`);
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
  }

  private async reconcile(
    projectId: string,
    worktreeId: string,
    meta: PersistedScriptRunFile,
    access: 'read' | 'reap' = 'reap',
  ): Promise<PersistedScriptRunFile> {
    if (meta.status !== 'running' || meta.instanceId === this.instanceId)
      return meta;
    if (meta.writer !== undefined && this.options.writerFence !== undefined) {
      const state = await this.options.writerFence
        .inspect(meta.writer)
        .catch((): ScriptRunWriterState => 'unverifiable');
      if (state !== 'gone') return meta;
    }
    const { metaPath } = this.paths(
      projectId,
      worktreeId,
      meta.script.scriptKey,
    );
    const now = new Date(this.clock()).toISOString();
    const interrupted: PersistedScriptRunFile = { ...meta };
    delete interrupted.orphaned;
    let next: PersistedScriptRunFile = {
      ...interrupted,
      status: 'failed',
      outcome: 'lost',
      updatedAt: now,
      completedAt: now,
      exitCode: null,
    };
    if (meta.child !== undefined) {
      const { writerFence } = this.options;
      const only = writerFence?.signalOnlySpawner;
      const signal =
        access === 'reap' &&
        (only !== undefined
          ? meta.spawner === only
          : meta.spawner === undefined ||
            meta.spawner === writerFence?.spawner);
      const reaped = writerFence?.reapChild
        ? await writerFence
            .reapChild(meta.child, { signal })
            .catch((): ScriptRunChildReap => 'unproven')
        : 'unproven';
      if (reaped === 'unproven') {
        if (meta.orphaned) return meta;
        next = { ...meta, orphaned: true, updatedAt: now };
      }
    }
    const lost = next;
    if (this.runLogs.isDeletingWorktreeLogs(projectId, worktreeId)) return lost;
    return this.runLogs.withWriteChain(
      this.runLogs.getWriteKey(projectId, worktreeId, meta.script.scriptKey),
      async (): Promise<PersistedScriptRunFile> => {
        const current = await this.readMeta(metaPath);
        if (
          !current ||
          current.runId !== meta.runId ||
          current.status !== 'running'
        )
          return current ?? lost;
        await writeRunLogMeta(this.options.files, metaPath, lost).catch(
          (error: unknown) => {
            this.options.warn?.(
              '[script-run-log] Failed to record an interrupted script run',
              { error: describeFileError(error) },
            );
          },
        );
        return lost;
      },
    );
  }

  async start(args: {
    projectId: string;
    worktreeId: string;
    script: WorkerScriptDescriptor;
    invocation: ScriptRunInvocation;
    runId?: string;
  }): Promise<ScriptRunLogRef> {
    const runId = args.runId ?? randomUUID();
    this.selfWriter ??=
      this.options.writerFence?.self().catch(() => null) ??
      Promise.resolve(null);
    const writer = await this.selfWriter;
    const { dirPath, metaPath, logPath } = this.paths(
      args.projectId,
      args.worktreeId,
      args.script.scriptKey,
    );
    const now = new Date(this.clock()).toISOString();
    const payload: PersistedScriptRunFile = {
      version: 1,
      runId,
      script: args.script,
      invocation: args.invocation,
      status: 'running',
      startedAt: now,
      updatedAt: now,
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      instanceId: this.instanceId,
      ...(writer ? { writer } : {}),
      ...(this.options.writerFence?.spawner
        ? { spawner: this.options.writerFence.spawner }
        : {}),
    };

    await startRunLogFiles({
      coordinator: this.runLogs,
      projectId: args.projectId,
      worktreeId: args.worktreeId,
      runKey: args.script.scriptKey,
      runId,
      paths: { dirPath, metaPath, logPath },
      meta: payload,
      beforeStart: async () => {
        await this.setAsideUnreadable({ dirPath, metaPath, logPath }).catch(
          (error: unknown) => {
            this.options.warn?.(
              '[script-log-store] Failed to set aside unreadable script run metadata',
              { error: error instanceof Error ? error.message : String(error) },
            );
          },
        );
      },
    });

    return {
      projectId: args.projectId,
      worktreeId: args.worktreeId,
      script: args.script,
      runId,
    };
  }

  async recordChild(args: {
    ref: ScriptRunLogRef;
    pid: number;
    refresh?: boolean;
  }): Promise<void> {
    const child = await this.options.writerFence
      ?.identifyChild?.(args.pid)
      .catch(() => null);
    if (!child) return;
    const { projectId, worktreeId, script, runId } = args.ref;
    if (this.runLogs.isDeletingWorktreeLogs(projectId, worktreeId)) return;
    const { metaPath } = this.paths(projectId, worktreeId, script.scriptKey);
    await this.runLogs.withWriteChain(
      this.runLogs.getWriteKey(projectId, worktreeId, script.scriptKey),
      async (): Promise<void> => {
        const current = await this.readMeta(metaPath);
        if (!current || current.runId !== runId || current.status !== 'running')
          return;
        const recorded = current.child;
        if (args.refresh === true && !recorded) return;
        if (
          recorded &&
          (recorded.pid !== child.pid ||
            recorded.startIdentity === undefined ||
            recorded.startIdentity !== child.startIdentity)
        )
          return;
        await writeRunLogMeta(this.options.files, metaPath, {
          ...current,
          child,
        }).catch((error: unknown) => {
          this.options.warn?.(
            '[script-run-log] Failed to record a script process',
            { error: describeFileError(error) },
          );
        });
      },
    );
  }

  async append(args: { ref: ScriptRunLogRef; lines: string[] }): Promise<void> {
    const { metaPath, logPath } = this.paths(
      args.ref.projectId,
      args.ref.worktreeId,
      args.ref.script.scriptKey,
    );
    await appendRunLogLines({
      coordinator: this.runLogs,
      projectId: args.ref.projectId,
      worktreeId: args.ref.worktreeId,
      runKey: args.ref.script.scriptKey,
      runId: args.ref.runId,
      logPath,
      lines: args.lines,
      isCurrentRun: async () => {
        const meta = await this.readMeta(metaPath);
        return Boolean(meta && meta.runId === args.ref.runId);
      },
    });
  }

  async complete(args: {
    ref: ScriptRunLogRef;
    response: ScriptRunCompletion;
  }): Promise<void> {
    const { metaPath, logPath } = this.paths(
      args.ref.projectId,
      args.ref.worktreeId,
      args.ref.script.scriptKey,
    );
    await completeRunLogFiles({
      coordinator: this.runLogs,
      projectId: args.ref.projectId,
      worktreeId: args.ref.worktreeId,
      runKey: args.ref.script.scriptKey,
      runId: args.ref.runId,
      paths: { metaPath, logPath },
      readMeta: () => this.readMeta(metaPath),
      buildNextMeta: (meta, now): PersistedScriptRunFile => ({
        ...meta,
        status: completionStatus(args.response),
        updatedAt: now,
        completedAt: now,
        exitCode: args.response.exitCode,
        timedOut: args.response.timedOut,
        durationMs: args.response.durationMs,
      }),
    });
  }

  async readTail(args: {
    projectId: string;
    worktreeId: string;
    scriptKey: string;
    maxLines: number;
  }): Promise<{ meta: PersistedScriptRunFile | null; lines: string[] }> {
    await this.runLogs.awaitPendingWrite(
      args.projectId,
      args.worktreeId,
      args.scriptKey,
    );
    const { metaPath, logPath } = this.paths(
      args.projectId,
      args.worktreeId,
      args.scriptKey,
    );
    const meta = await this.readMeta(metaPath);
    if (!meta) {
      return { meta: null, lines: [] };
    }
    return {
      meta: await this.reconcile(args.projectId, args.worktreeId, meta, 'read'),
      lines: await readRunLogTailLines(logPath, args.maxLines),
    };
  }

  async listTails(args: {
    projectId: string;
    worktreeId: string;
    maxLines: number;
  }): Promise<Array<{ meta: PersistedScriptRunFile; lines: string[] }>> {
    const dirPath = this.options.paths.runDir(args.projectId, args.worktreeId);
    const entries = await readdir(dirPath, { withFileTypes: true }).catch(
      () => [],
    );

    const runs = await Promise.all(
      entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
        .map(async (entry) => {
          const metaPath = join(dirPath, entry.name);
          const listed = await this.readMeta(metaPath);
          if (!listed) {
            return null;
          }

          await this.runLogs.awaitPendingWrite(
            args.projectId,
            args.worktreeId,
            listed.script.scriptKey,
          );
          const meta = await this.readMeta(metaPath);
          if (!meta) {
            return null;
          }

          const logPath = join(
            dirPath,
            `${entry.name.slice(0, -'.json'.length)}.log`,
          );
          return {
            meta: await this.reconcile(
              args.projectId,
              args.worktreeId,
              meta,
              'read',
            ),
            lines: await readRunLogTailLines(logPath, args.maxLines),
          };
        }),
    );

    return runs.flatMap((run) => (run ? [run] : []));
  }

  async reapRuns(args: {
    projectId: string;
    worktreeId: string;
  }): Promise<ScriptRunReapPass> {
    const dirPath = this.options.paths.runDir(args.projectId, args.worktreeId);
    const entries = await readdir(dirPath, { withFileTypes: true }).catch(
      () => [],
    );
    const pass: { checked: number; failed: string[] } = {
      checked: 0,
      failed: [],
    };
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      pass.checked += 1;
      try {
        const listed = await this.readMeta(join(dirPath, entry.name));
        if (listed?.status !== 'running') continue;
        await this.runLogs.awaitPendingWrite(
          args.projectId,
          args.worktreeId,
          listed.script.scriptKey,
        );
        const meta = await this.readMeta(join(dirPath, entry.name));
        if (meta?.status === 'running')
          await this.reconcile(args.projectId, args.worktreeId, meta, 'reap');
      } catch {
        pass.failed.push(entry.name);
      }
    }
    return pass;
  }

  async clear(args: {
    projectId: string;
    worktreeId: string;
    scriptKey: string;
    runId: string;
  }): Promise<'cleared' | 'absent' | 'active'> {
    const { projectId, worktreeId, scriptKey, runId } = args;
    if (this.runLogs.isDeletingWorktreeLogs(projectId, worktreeId))
      return 'absent';
    const { metaPath, logPath } = this.paths(projectId, worktreeId, scriptKey);
    return this.runLogs.withWriteChain(
      this.runLogs.getWriteKey(projectId, worktreeId, scriptKey),
      async (): Promise<'cleared' | 'absent' | 'active'> => {
        const current = await this.readMeta(metaPath);
        if (!current || current.runId !== runId) return 'absent';
        if (current.status === 'running') return 'active';
        await rm(logPath, { force: true });
        await rm(metaPath, { force: true });
        return 'cleared';
      },
    );
  }

  async stopOrphan(args: {
    projectId: string;
    worktreeId: string;
    scriptKey: string;
    runId: string;
    mode: ScriptRunChildStopMode;
    confirmed: boolean;
  }): Promise<
    | ScriptRunChildStop
    | 'absent'
    | 'not_orphaned'
    | 'not_owner'
    | 'unconfirmed'
    | 'unsupported'
  > {
    const { projectId, worktreeId, scriptKey, runId } = args;
    const found = await this.orphanedChild(
      projectId,
      worktreeId,
      scriptKey,
      runId,
    );
    if (typeof found === 'string') return found;
    const { child } = found;
    const identified = isScriptRunChildProven(child);
    const fence = this.options.writerFence;
    if (!stopsRunOf(fence, found.spawner)) return 'not_owner';
    if (!identified && fence?.refusesUnidentifiedStop) return 'unverifiable';
    if ((args.mode === 'force' || !identified) && !args.confirmed)
      return 'unconfirmed';
    if (!fence?.stopChild) return 'unsupported';
    const outcome = await fence.stopChild(
      child,
      identified ? 'stop' : args.mode,
    );
    if (outcome === 'stopped' || outcome === 'gone' || outcome === 'not_same')
      await this.recordStopped(projectId, worktreeId, scriptKey, runId);
    return outcome;
  }

  private async orphanedChild(
    projectId: string,
    worktreeId: string,
    scriptKey: string,
    runId: string,
  ): Promise<
    | { child: ScriptRunChild; startedAtMs: number; spawner?: string }
    | 'absent'
    | 'not_orphaned'
  > {
    await this.runLogs.awaitPendingWrite(projectId, worktreeId, scriptKey);
    const meta = await this.readMeta(
      this.paths(projectId, worktreeId, scriptKey).metaPath,
    );
    if (!meta || meta.runId !== runId) return 'absent';
    const child = meta.child;
    if (
      meta.status !== 'running' ||
      meta.orphaned !== true ||
      child === undefined
    )
      return 'not_orphaned';
    return {
      child,
      startedAtMs: Date.parse(meta.startedAt),
      ...(meta.spawner !== undefined ? { spawner: meta.spawner } : {}),
    };
  }

  async orphanSpawner(args: {
    projectId: string;
    worktreeId: string;
    scriptKey: string;
    runId: string;
  }): Promise<{ spawner: string | undefined } | 'absent' | 'not_orphaned'> {
    const found = await this.orphanedChild(
      args.projectId,
      args.worktreeId,
      args.scriptKey,
      args.runId,
    );
    return typeof found === 'string' ? found : { spawner: found.spawner };
  }

  async groupMembers(args: {
    projectId: string;
    worktreeId: string;
    scriptKey: string;
    runId: string;
  }): Promise<ScriptRunGroupListing | 'absent' | 'not_orphaned'> {
    const found = await this.orphanedChild(
      args.projectId,
      args.worktreeId,
      args.scriptKey,
      args.runId,
    );
    if (typeof found === 'string') return found;
    const fence = this.options.writerFence;
    if (!fence?.listGroup) return { kind: 'unsupported' };
    if (!Number.isFinite(found.startedAtMs)) return { kind: 'unverifiable' };
    return fence.listGroup(found.child, found.startedAtMs, args.runId);
  }

  async stopOrphanGroup(args: {
    projectId: string;
    worktreeId: string;
    scriptKey: string;
    runId: string;
    confirmed: boolean;
    members: readonly {
      readonly pid: number;
      readonly startIdentity: string;
    }[];
  }): Promise<
    ScriptRunGroupStop | 'absent' | 'not_orphaned' | 'not_owner' | 'unconfirmed'
  > {
    const { projectId, worktreeId, scriptKey, runId } = args;
    if (!args.confirmed || args.members.length === 0) return 'unconfirmed';
    const found = await this.orphanedChild(
      projectId,
      worktreeId,
      scriptKey,
      runId,
    );
    if (typeof found === 'string') return found;
    const fence = this.options.writerFence;
    if (!stopsRunOf(fence, found.spawner)) return 'not_owner';
    if (!fence?.stopGroup) return { kind: 'unsupported' };
    if (!Number.isFinite(found.startedAtMs)) return { kind: 'unverifiable' };
    const outcome = await fence.stopGroup(
      found.child,
      found.startedAtMs,
      runId,
      args.members,
    );
    if (outcome.kind === 'done' && outcome.outcome === 'stopped')
      await this.recordStopped(projectId, worktreeId, scriptKey, runId);
    return outcome;
  }

  private async recordStopped(
    projectId: string,
    worktreeId: string,
    scriptKey: string,
    runId: string,
  ): Promise<void> {
    if (this.runLogs.isDeletingWorktreeLogs(projectId, worktreeId)) return;
    const { metaPath } = this.paths(projectId, worktreeId, scriptKey);
    await this.runLogs.withWriteChain(
      this.runLogs.getWriteKey(projectId, worktreeId, scriptKey),
      async (): Promise<void> => {
        const current = await this.readMeta(metaPath);
        if (
          !current ||
          current.runId !== runId ||
          current.status !== 'running' ||
          current.orphaned !== true
        )
          return;
        const now = new Date(this.clock()).toISOString();
        const lost: PersistedScriptRunFile = {
          ...current,
          status: 'failed',
          outcome: 'lost',
          updatedAt: now,
          completedAt: now,
          exitCode: null,
        };
        delete lost.orphaned;
        await writeRunLogMeta(this.options.files, metaPath, lost).catch(
          (error: unknown) => {
            this.options.warn?.(
              '[script-run-log] Failed to record a stopped script run',
              { error: describeFileError(error) },
            );
          },
        );
      },
    );
  }

  async deleteWorktree(projectId: string, worktreeId: string): Promise<void> {
    await this.runLogs.deleteWorktreeLogs(projectId, worktreeId, async () => {
      await rm(this.options.paths.runDir(projectId, worktreeId), {
        recursive: true,
        force: true,
      });
    });
  }

  async snapshot(args: {
    ref: ScriptRunLogRef;
    targetPath: string;
  }): Promise<ScriptRunLogSnapshotResult> {
    const { projectId, worktreeId, script, runId } = args.ref;
    const { metaPath, logPath } = this.paths(
      projectId,
      worktreeId,
      script.scriptKey,
    );
    const tempPath = join(
      dirname(args.targetPath),
      `.${basename(args.targetPath)}.${randomUUID()}.tmp`,
    );
    try {
      if (this.runLogs.isDeletingWorktreeLogs(projectId, worktreeId)) {
        return { status: 'missing' };
      }
      return await this.runLogs.withWriteChain(
        this.runLogs.getWriteKey(projectId, worktreeId, script.scriptKey),
        async (): Promise<ScriptRunLogSnapshotResult> => {
          if (this.runLogs.isDeletingWorktreeLogs(projectId, worktreeId)) {
            return { status: 'missing' };
          }
          const meta = await this.readMeta(metaPath);
          if (!meta) {
            return { status: 'missing' };
          }
          if (meta.runId !== runId) {
            return { status: 'superseded' };
          }
          if (!(await pathExists(logPath))) {
            return { status: 'missing' };
          }
          if (await pathExists(args.targetPath)) {
            return {
              status: 'error',
              message: 'script log copy target already exists',
            };
          }
          await mkdir(dirname(args.targetPath), { recursive: true });
          await copyFile(logPath, tempPath);
          await rename(tempPath, args.targetPath);
          return { status: 'copied' };
        },
        'read',
      );
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      return {
        status: 'error',
        message: `script log copy failed: ${describeFileError(error)}`,
      };
    }
  }
}
