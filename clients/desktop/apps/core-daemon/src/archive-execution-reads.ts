import type { BigIntStats, Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join, sep } from 'node:path';
import {
  CONFINED_LIST_MAX_ENTRIES,
  type WindowsConfinedFs,
} from '@canopy/core-platform/windows-confined-fs';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyDispatcherHandlerMap,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  type BoundedWindow,
  type ConfinedWindow,
  readBoundedWindow,
  safePath,
  validRelativePath,
} from '@canopy/core-runtime/node/bounded-file-reader';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { isTrackedPlanData } from '@canopy/core-runtime/plans';
import { readWorktreeRowIdentity } from '@canopy/core-runtime/node/w5/worktree-identity';
import { isArchivedContainerExpired } from '@canopy/desktop-shared/lib/archive-retention';
import { isArchivedContainerManifest } from '@canopy/desktop-shared/lib/archived-container-contracts';
import {
  parseExecutionStateText,
  summarizeExecutionStates,
} from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import {
  ARCHIVE_EXECUTION_MAX_FILE_BYTES,
  ARCHIVE_EXECUTION_MAX_LIST_BYTES,
  ARCHIVE_EXECUTION_MAX_LOG_LINES,
  ARCHIVE_EXECUTION_MAX_MANIFEST_BYTES,
  CORE_ARCHIVE_EXECUTION_QUERY_DEFINITIONS,
  CORE_ARCHIVE_EXECUTION_SCHEMA_REVISIONS,
  ArchiveExecutionStateSchema,
  archiveRelativeOutputPath,
  isArchiveAppManagedProjectId,
  isArchiveAttachmentFilename,
  mapArchiveExecutionArtifactPaths,
  mapArchiveExecutionOutputDirEnv,
  restoreArchiveExecutionOrigin,
  splitArchiveExecutionOrigin,
  type ArchiveAttachmentEntry,
  type ArchiveExecutionErrorCode,
  type ArchiveExecutionLogLocator,
  type ArchiveExecutionState,
  type ArchiveLayout,
} from '@canopy/protocol/canopy-core';

/*
 * CAN-9910 s20v2: `core.archive.execution.*`, the pipeline executions an
 * archived container captured, read-only over the archive Electron main
 * writes under this daemon's data root. A request names the container by
 * ids and a layout; the folder is derived here, never taken from the wire.
 * Every file is read through the bounded reader: no link at any component
 * from the data root down, contained by real path, opened without following
 * a link, refused with a second hard link, checked to be the file it
 * resolved to, and sized before any byte is buffered. Replies name files
 * relative to their execution's folder only; a run's cwd and target, plan
 * and task paths travel apart in `origin`, for display.
 */

type Kind = 'invalid_argument' | 'not_found' | 'resource_exhausted';

function refusal(
  kind: Kind,
  code: ArchiveExecutionErrorCode,
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    code,
    message,
    retry: { kind: 'never' },
  });
}

function errnoCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function isMissing(error: unknown): boolean {
  const code = errnoCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** The bounded reader's own refusals, without a path. */
function readerRefusal(error: unknown): CanopyOperationError | null {
  if (!(error instanceof Error) || error instanceof CanopyOperationError)
    return null;
  if (error.message === 'reader-unavailable') return archiveUnavailable();
  if (error.message === 'too-large') return tooLarge();
  if (error.message === 'unsafe-path' || error.message === 'changed')
    return invalidPath();
  // A link where a folder or file should be (O_NOFOLLOW).
  if (errnoCode(error) === 'ELOOP') return invalidPath();
  return null;
}

function tooLarge(): CanopyOperationError {
  return refusal(
    'resource_exhausted',
    'core.archive.execution.tooLarge',
    'The archived execution file is too large to read.',
  );
}

function invalidPath(): CanopyOperationError {
  return refusal(
    'invalid_argument',
    'core.archive.execution.invalidPath',
    'Invalid archived output path',
  );
}

function containerNotFound(archiveId: string): CanopyOperationError {
  return refusal(
    'not_found',
    'core.archive.container.notFound',
    `Archived container ${archiveId} was not found`,
  );
}

function executionNotFound(executionId: string): CanopyOperationError {
  return refusal(
    'not_found',
    'core.archive.execution.notFound',
    `Execution ${executionId} was not found`,
  );
}

function reportNotFound(): CanopyOperationError {
  return refusal(
    'not_found',
    'core.archive.execution.reportNotFound',
    'Execution report was not found',
  );
}

function archiveUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'Archived execution reads are unavailable.',
    retry: { kind: 'same_request' },
  });
}

function cancelled(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'cancelled',
    message: 'The read was cancelled.',
    retry: { kind: 'never' },
  });
}

/** `task`, with the bounded reader's refusals typed and nothing else changed. */
async function typed<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (error) {
    throw readerRefusal(error) ?? error;
  }
}

/** The executor's log name for a step (`getStepLogFilePath` in step-runner). */
function sanitizePathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '_');
}

/** A step locator's log, relative to its execution's folder. */
export function archivedStepLogRelativePath(
  locator: Extract<ArchiveExecutionLogLocator, { kind: 'step' }>,
  physicalJobId: string,
  childId: string | undefined,
): string {
  const attempt = locator.attempt ?? 0;
  const iteration = locator.iteration ?? 1;
  const recovery = locator.recovery ?? 0;
  const attemptSuffix = attempt > 0 ? `--attempt${attempt}` : '';
  const iterationSuffix = iteration > 1 ? `--iter${iteration}` : '';
  const recoverySuffix = recovery > 0 ? `--recovery${recovery}` : '';
  const childSegment = childId ? `--${sanitizePathSegment(childId)}` : '';
  return `logs/${sanitizePathSegment(physicalJobId)}${childSegment}--${sanitizePathSegment(locator.stepId)}${attemptSuffix}${iterationSuffix}${recoverySuffix}.log`;
}

type ExecutionState = ReturnType<typeof parseExecutionStateText>;

const SEPARATOR: '/' | '\\' = sep === '\\' ? '\\' : '/';

/** The state as served: artifact paths archive-relative, origin apart. */
export function toArchiveExecutionState(
  state: ExecutionState,
): ArchiveExecutionState {
  const record: Record<string, unknown> = Object.fromEntries(
    Object.entries(state),
  );
  // The origin first: its paths are where the run happened, not artifacts.
  const { state: rest, origin } = splitArchiveExecutionOrigin(record);
  // The executor's output-dir env names the run's own folder: empty on the wire.
  const portable = mapArchiveExecutionOutputDirEnv(
    mapArchiveExecutionArtifactPaths(
      rest,
      (path) =>
        archiveRelativeOutputPath(path, state.id, SEPARATOR) ?? undefined,
    ),
    () => '',
  );
  return {
    ...portable,
    id: state.id,
    pipeline_id: state.pipeline_id,
    status: state.status,
    pipeline_snapshot: Object.fromEntries(
      Object.entries(state.pipeline_snapshot),
    ),
    version: state.version,
    jobs: Object.fromEntries(
      Object.entries(
        typeof portable.jobs === 'object' && portable.jobs !== null
          ? portable.jobs
          : {},
      ),
    ),
    job_definitions: Object.fromEntries(
      Object.entries(state.job_definitions).map(([id, definition]) => [
        id,
        Object.fromEntries(Object.entries(definition)),
      ]),
    ),
    job_groups: Object.fromEntries(
      Object.entries(state.job_groups).map(([id, group]) => [
        id,
        Object.fromEntries(Object.entries(group)),
      ]),
    ),
    started_at: state.started_at,
    pathForm: 'archiveRelative',
    origin,
  };
}

/**
 * At most `limit` tasks at once, the rest in arrival order. A waiting task
 * whose request ends (deadline, connection or lease closed) leaves the line
 * without running, so the caps bound the daemon's memory at `limit` reads.
 */
export function createArchiveReadGate(
  limit: number,
): <T>(task: () => Promise<T>, signal: AbortSignal) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (task, signal) => {
    if (signal.aborted) throw cancelled();
    if (active >= limit) {
      await new Promise<void>((resolve, reject) => {
        const admit = (): void => {
          signal.removeEventListener('abort', leave);
          resolve();
        };
        const leave = (): void => {
          const index = waiting.indexOf(admit);
          if (index >= 0) waiting.splice(index, 1);
          reject(cancelled());
        };
        waiting.push(admit);
        signal.addEventListener('abort', leave, { once: true });
      });
    } else active += 1;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

export interface DaemonArchiveExecutionReadsOptions {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
  /** On Windows every access goes through the host's confined handles. */
  readonly windowsFs?: () => WindowsConfinedFs;
  /** The clock the expiry check reads; `Date.now` by default. */
  readonly now?: () => number;
  /** Per-file cap; 16 MiB by default. */
  readonly maxFileBytes?: number;
  /** Execution list cap; 64 MiB by default. */
  readonly maxListBytes?: number;
  /** Step log line cap; 200,000 by default. */
  readonly maxLogLines?: number;
}

/** Only a complete, top-level started_at counts. The prefix can end inside
 * a large snapshot, a quoted string or a nested step with its own start. */
function startTimeInHead(head: Buffer): number {
  const text = head.toString('utf8');
  let depth = 0;
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
    const value = token[0];
    if (value === '{' || value === '[') depth++;
    else if (value === '}' || value === ']') depth--;
    else if (depth === 1 && value === '"started_at"') {
      const match = /^\s*:\s*"([^"\\]{1,64})"/.exec(
        text.slice(token.index + value.length),
      );
      if (match) {
        const time = Date.parse(match[1]);
        if (Number.isFinite(time)) return time;
      }
    }
  }
  return Number.NEGATIVE_INFINITY;
}

function logLines(bytes: Buffer): string[] {
  const lines = bytes.toString('utf8').replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Reads in flight at once; later ones wait. */
const READS_IN_FLIGHT = 2;

interface ContainerParams {
  readonly workspaceId: string;
  readonly archiveId: string;
  readonly layout: ArchiveLayout;
}

/** `core.archive.execution.*`, read-only over the archive Electron main writes. */
export function createDaemonArchiveExecutionReadsModule(
  options: DaemonArchiveExecutionReadsOptions,
): RuntimeModule {
  const now = options.now ?? Date.now;
  const maxFileBytes = options.maxFileBytes ?? ARCHIVE_EXECUTION_MAX_FILE_BYTES;
  const maxListBytes = options.maxListBytes ?? ARCHIVE_EXECUTION_MAX_LIST_BYTES;
  const maxLogLines = options.maxLogLines ?? ARCHIVE_EXECUTION_MAX_LOG_LINES;
  const gate = createArchiveReadGate(READS_IN_FLIGHT);
  const root = options.dataRoot;
  const windowsFs = options.windowsFs;
  type Folder = { readonly abs: string; readonly rel: string };
  type OpenedContainer = Folder & { readonly archivedAt: string };
  // On Windows the absolute path is only for rehydrating persisted state.
  // The addon walks from the root handle on every read and enumeration.
  const folder = async (rel: string): Promise<Folder> => ({
    abs: windowsFs ? join(root, rel) : await typed(() => safePath(root, rel)),
    rel,
  });
  const read = (
    rel: string,
    limit: number,
    signal: AbortSignal,
    mode: ConfinedWindow,
    budget?: { remaining: number },
  ): Promise<BoundedWindow> =>
    readBoundedWindow(root, rel, limit, mode, signal, {
      windowsFs,
      singleLink: true,
      budget,
    });

  const listFiles = async (
    dir: Folder,
  ): Promise<{ name: string; size?: number }[]> => {
    if (!windowsFs)
      return (await readdir(dir.abs, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
        .map(({ name }) => ({ name }));
    const listing = await windowsFs().listDirectory(
      root,
      dir.rel.split('/'),
      CONFINED_LIST_MAX_ENTRIES,
    );
    if (listing.state === 'absent') return [];
    if (
      listing.state === 'root-changed' ||
      (listing.state === 'unreadable' && listing.reason !== 'io')
    )
      throw invalidPath();
    if (listing.state !== 'listed') throw archiveUnavailable();
    if (listing.truncated) throw tooLarge();
    return listing.entries.filter(
      (entry) => entry.kind === 'file' && entry.name.endsWith('.json'),
    );
  };

  /** The container's folder, by ids and layout only, once its manifest says it is live. */
  const openContainer = async (
    params: ContainerParams,
    signal: AbortSignal,
    budget?: { remaining: number },
  ): Promise<OpenedContainer> => {
    const { workspaceId, archiveId, layout } = params;
    if (
      !isValidId(workspaceId) ||
      (layout === 'appManaged' && !isArchiveAppManagedProjectId(workspaceId))
    ) {
      throw refusal(
        'invalid_argument',
        'core.archive.workspace.invalid',
        'Not a valid project id.',
      );
    }
    if (!isValidId(archiveId)) throw containerNotFound(archiveId);
    const base = layout === 'appManaged' ? 'app-workspaces' : 'workspaces';
    let dir: Folder;
    let bytes: Buffer;
    try {
      // No link anywhere from the data root to the container.
      dir = await folder(
        `${base}/${workspaceId}/archived-containers/${archiveId}`,
      );
      const manifestBytes = (): ReturnType<typeof read> =>
        read(
          `${dir.rel}/container.json`,
          ARCHIVE_EXECUTION_MAX_MANIFEST_BYTES,
          signal,
          'full',
          budget,
        );
      // Lock and unlock replace the manifest atomically. Retry an identity
      // change once, with a fresh confined walk and the original deadline.
      bytes = (
        await typed(async () => {
          try {
            return await manifestBytes();
          } catch (error) {
            if (!(error instanceof Error) || error.message !== 'changed')
              throw error;
            return manifestBytes();
          }
        })
      ).bytes;
    } catch (error) {
      if (isMissing(error)) throw containerNotFound(archiveId);
      // A manifest too large to be one is no live container.
      if (
        error instanceof CanopyOperationError &&
        error.payload.code === 'core.archive.execution.tooLarge'
      )
        throw containerNotFound(archiveId);
      throw error;
    }
    let manifest: unknown;
    try {
      manifest = JSON.parse(bytes.toString('utf8'));
    } catch {
      throw containerNotFound(archiveId);
    }
    if (
      !isArchivedContainerManifest(manifest) ||
      manifest.projectId !== workspaceId ||
      manifest.id !== archiveId ||
      !hasValidOriginalWorktree(workspaceId, manifest.originalWorktree) ||
      isArchivedContainerExpired(manifest, now())
    ) {
      throw containerNotFound(archiveId);
    }
    return { ...dir, archivedAt: manifest.archivedAt };
  };

  /** The executions folder, or null when the container keeps none. */
  const openExecutions = async (dir: Folder): Promise<Folder | null> => {
    try {
      return await folder(`${dir.rel}/pipeline-executions`);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  };

  const validExecutionId = (executionId: string): string => {
    if (!isValidId(executionId)) throw executionNotFound(executionId);
    return executionId;
  };

  /** One state's bytes, sized before they are read; null when none is stored. */
  const readStateBytes = async (
    executions: Folder,
    executionId: string,
    signal: AbortSignal,
    budget?: { remaining: number },
  ): Promise<Buffer | null> => {
    try {
      return (
        await typed(() =>
          read(
            `${executions.rel}/${executionId}.json`,
            maxFileBytes,
            signal,
            'full',
            budget,
          ),
        )
      ).bytes;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  };

  /**
   * The state, parsed by the executor's own parser after every recorded
   * artifact path is first re-rooted under this execution's archived folder,
   * so the parser's path checks never look outside the archive.
   */
  const parseState = (
    bytes: Buffer,
    executions: Folder,
    executionId: string,
  ): ExecutionState => {
    try {
      const document: unknown = JSON.parse(bytes.toString('utf8'));
      if (typeof document !== 'object' || document === null)
        throw new Error('not a state');
      // The origin is where the run happened, not an artifact: it is kept
      // as recorded; host-only paths are left out, as on the wire.
      const { state: rest, origin } = splitArchiveExecutionOrigin(
        Object.fromEntries(Object.entries(document)),
      );
      const artifacts = mapArchiveExecutionArtifactPaths(rest, (path) => {
        const relative = archiveRelativeOutputPath(
          path,
          executionId,
          SEPARATOR,
        );
        return relative === null
          ? undefined
          : join(executions.abs, executionId, ...relative.split('/'));
      });
      const rebased = restoreArchiveExecutionOrigin(artifacts, origin);
      return parseExecutionStateText(
        JSON.stringify(rebased),
        executionId,
        executions.abs,
      );
    } catch {
      throw refusal(
        'not_found',
        'core.archive.execution.notFound',
        `Execution ${executionId} could not be read`,
      );
    }
  };

  /** One state, sized before it is read; null when none is stored. */
  const readState = async (
    executions: Folder,
    executionId: string,
    signal: AbortSignal,
  ): Promise<ExecutionState | null> => {
    const bytes = await readStateBytes(executions, executionId, signal);
    signal.throwIfAborted();
    return bytes === null ? null : parseState(bytes, executions, executionId);
  };

  const requireState = async (
    params: ContainerParams & { readonly executionId: string },
    signal: AbortSignal,
  ): Promise<{ state: ExecutionState; executions: Folder }> => {
    const executionId = validExecutionId(params.executionId);
    const executions = await openExecutions(
      await openContainer(params, signal),
    );
    const state =
      executions === null
        ? null
        : await readState(executions, executionId, signal);
    if (!state || executions === null) throw executionNotFound(executionId);
    return { state, executions };
  };

  /** The execution's own output folder, or null when there is none. */
  const openOutput = async (
    executions: Folder,
    executionId: string,
  ): Promise<Folder | null> => {
    try {
      return await folder(`${executions.rel}/${executionId}`);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  };

  const queries: CanopyDispatcherHandlerMap<
    typeof CORE_ARCHIVE_EXECUTION_QUERY_DEFINITIONS
  > = {
    // CAN-9908: regular non-dotfile attachments inside <container>/attachments/,
    // newest first, without exposing host paths on the wire.
    'core.archive.attachment.list': async (params, { signal }) => {
      const container = await openContainer(params, signal);
      signal.throwIfAborted();
      const attachmentsRel = `${container.rel}/attachments`;
      const compare = (
        left: ArchiveAttachmentEntry,
        right: ArchiveAttachmentEntry,
      ): number =>
        right.createdAt.localeCompare(left.createdAt) ||
        left.filename.localeCompare(right.filename);

      if (windowsFs) {
        const listing = await windowsFs().listDirectory(
          root,
          attachmentsRel.split('/'),
          CONFINED_LIST_MAX_ENTRIES,
        );
        signal.throwIfAborted();
        if (
          listing.state === 'absent' ||
          (listing.state === 'unreadable' && listing.reason === 'not-directory')
        )
          return { attachments: [] };
        if (
          listing.state === 'root-changed' ||
          (listing.state === 'unreadable' && listing.reason === 'unsafe-path')
        )
          throw invalidPath();
        if (listing.state !== 'listed') throw archiveUnavailable();
        if (listing.truncated) throw tooLarge();
        const attachments: ArchiveAttachmentEntry[] = [];
        for (const entry of listing.entries) {
          signal.throwIfAborted();
          if (
            entry.kind !== 'file' ||
            !isArchiveAttachmentFilename(entry.name) ||
            !Number.isSafeInteger(entry.size) ||
            entry.size < 0
          )
            continue;
          attachments.push({
            filename: entry.name,
            sizeBytes: entry.size,
            createdAt: container.archivedAt,
          });
        }
        attachments.sort(compare);
        return { attachments };
      }

      let attachmentsDir: Folder;
      try {
        attachmentsDir = await folder(attachmentsRel);
      } catch (error) {
        if (isMissing(error)) return { attachments: [] };
        throw error;
      }
      signal.throwIfAborted();

      let dirBefore: BigIntStats;
      try {
        dirBefore = await lstat(attachmentsDir.abs, { bigint: true });
      } catch (error) {
        if (isMissing(error)) return { attachments: [] };
        throw error;
      }
      if (dirBefore.isSymbolicLink()) throw invalidPath();
      if (!dirBefore.isDirectory()) return { attachments: [] };

      let entries: Dirent[];
      try {
        entries = await readdir(attachmentsDir.abs, { withFileTypes: true });
      } catch (error) {
        if (isMissing(error)) return { attachments: [] };
        throw error;
      }
      if (entries.length > CONFINED_LIST_MAX_ENTRIES) throw tooLarge();

      const attachments: ArchiveAttachmentEntry[] = [];
      for (const entry of entries) {
        signal.throwIfAborted();
        if (!entry.isFile() || !isArchiveAttachmentFilename(entry.name))
          continue;
        let info: BigIntStats;
        try {
          info = await lstat(join(attachmentsDir.abs, entry.name), {
            bigint: true,
          });
        } catch {
          continue;
        }
        if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1n)
          continue;
        const sizeBytes = Number(info.size);
        if (info.size < 0n || !Number.isSafeInteger(sizeBytes)) continue;
        const birthMs = info.birthtime.getTime();
        const mtimeMs = info.mtime.getTime();
        const createdAt =
          Number.isFinite(birthMs) && birthMs > 0
            ? info.birthtime.toISOString()
            : Number.isFinite(mtimeMs)
              ? info.mtime.toISOString()
              : container.archivedAt;
        attachments.push({
          filename: entry.name,
          sizeBytes,
          createdAt,
        });
      }

      // Verify the attachments folder was not swapped or unlinked mid-listing.
      let rechecked: string;
      try {
        rechecked = await typed(() => safePath(root, attachmentsDir.rel));
      } catch (error) {
        if (isMissing(error)) return { attachments: [] };
        throw error;
      }
      let dirAfter: BigIntStats;
      try {
        dirAfter = await lstat(rechecked, { bigint: true });
      } catch (error) {
        if (isMissing(error)) return { attachments: [] };
        throw error;
      }
      if (
        dirAfter.isSymbolicLink() ||
        !dirAfter.isDirectory() ||
        dirAfter.dev !== dirBefore.dev ||
        dirAfter.ino !== dirBefore.ino
      )
        throw invalidPath();

      attachments.sort(compare);
      return { attachments };
    },
    'core.archive.execution.list': async (params, { signal }) => {
      const budget = { remaining: maxListBytes };
      const executions = await openExecutions(
        await openContainer(params, signal, budget),
      );
      if (executions === null)
        return {
          pathForm: 'archiveRelative',
          states: [],
          omitted: [],
        };
      let files;
      try {
        files = await listFiles(executions);
      } catch (error) {
        if (isMissing(error))
          return {
            pathForm: 'archiveRelative',
            states: [],
            omitted: [],
          };
        throw error;
      }
      const candidates: { executionId: string; size: number }[] = [];
      const omitted: { executionId: string; reason: 'tooLarge' | 'invalid' }[] =
        [];
      for (const { name, size: listedSize } of files) {
        signal.throwIfAborted();
        const executionId = name.slice(0, -'.json'.length);
        if (!isValidId(executionId)) {
          omitted.push({ executionId: name.slice(0, 512), reason: 'invalid' });
          continue;
        }
        let size: number;
        try {
          size = listedSize ?? (await lstat(join(executions.abs, name))).size;
        } catch (error) {
          if (isMissing(error)) continue;
          throw error;
        }
        // One huge run never hides the others: it is left out alone.
        if (size > maxFileBytes)
          omitted.push({ executionId, reason: 'tooLarge' });
        else candidates.push({ executionId, size });
      }
      // The ordering pass can spend at most 1/16 of this same budget.
      // An unknown start (outside the prefix) sorts last, by id.
      const prefixes = new Map<string, BoundedWindow>();
      const order = new Map<string, number>();
      if (
        candidates.reduce((sum, entry) => sum + entry.size, 0) >
        budget.remaining
      ) {
        const headBytes = Math.min(
          64 * 1024,
          Math.floor(budget.remaining / (16 * candidates.length)),
        );
        for (const { executionId } of candidates) {
          if (!headBytes) break;
          signal.throwIfAborted();
          try {
            const prefix = await read(
              `${executions.rel}/${executionId}.json`,
              headBytes,
              signal,
              'head',
              budget,
            );
            prefixes.set(executionId, prefix);
            order.set(executionId, startTimeInHead(prefix.bytes));
          } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof Error)) throw error;
          }
        }
      }
      const time = (id: string): number =>
        order.get(id) ?? Number.NEGATIVE_INFINITY;
      candidates.sort(
        (left, right) =>
          time(right.executionId) - time(left.executionId) ||
          right.executionId.localeCompare(left.executionId),
      );
      const states: ExecutionState[] = [];
      for (const { executionId, size } of candidates) {
        signal.throwIfAborted();
        const prefix = prefixes.get(executionId);
        prefixes.delete(executionId);
        const remaining = prefix ? prefix.fileSize - prefix.bytes.length : size;
        if (
          (prefix?.fileSize ?? size) > maxFileBytes ||
          remaining > budget.remaining
        ) {
          omitted.push({ executionId, reason: 'tooLarge' });
          continue;
        }
        let bytes: Buffer | null;
        try {
          // Capped at what the list has left, so a state that grew since it
          // was sized can't take the list past its cap.
          if (prefix) {
            // Reopen through confinement, including for a zero-byte suffix,
            // so replacement or mutation never splices two different states.
            const suffix = await read(
              `${executions.rel}/${executionId}.json`,
              remaining,
              signal,
              'tail',
              budget,
            );
            if (
              suffix.revision !== prefix.revision ||
              suffix.bytes.length !== remaining
            )
              throw new Error('changed');
            bytes = Buffer.concat([prefix.bytes, suffix.bytes]);
          } else {
            bytes = await readStateBytes(
              executions,
              executionId,
              signal,
              budget,
            );
          }
        } catch (error) {
          signal.throwIfAborted();
          const code =
            error instanceof CanopyOperationError
              ? error.payload.code
              : undefined;
          omitted.push({
            executionId,
            reason:
              code === 'core.archive.execution.tooLarge'
                ? 'tooLarge'
                : 'invalid',
          });
          continue;
        }
        if (bytes === null) continue;
        try {
          const state = parseState(bytes, executions, executionId);
          // A state the summary or the wire can't carry is left out alone.
          summarizeExecutionStates([state]);
          if (
            !ArchiveExecutionStateSchema.safeParse(
              toArchiveExecutionState(state),
            ).success
          )
            throw new Error('not servable');
          states.push(state);
        } catch {
          omitted.push({ executionId, reason: 'invalid' });
        }
      }
      const entries = summarizeExecutionStates(states);
      return {
        pathForm: 'archiveRelative',
        // Newest first, as the executor orders its summaries.
        states: entries.map((entry) => toArchiveExecutionState(entry.state)),
        omitted,
      };
    },

    'core.archive.execution.get': async (params, { signal }) => {
      const { state } = await requireState(params, signal);
      return { execution: toArchiveExecutionState(state) };
    },

    'core.archive.execution.report.read': async (params, { signal }) => {
      const { state, executions } = await requireState(params, signal);
      const persisted =
        params.kind === 'text'
          ? state.report_outputs?.report_file
          : state.report_outputs?.report_json_file;
      if (!persisted) throw reportNotFound();
      const relativePath = archiveRelativeOutputPath(
        persisted,
        state.id,
        SEPARATOR,
      );
      if (relativePath === null) throw invalidPath();
      const output = await openOutput(executions, state.id);
      if (output === null) throw reportNotFound();
      try {
        if (params.kind === 'json') {
          // Structured: refused over the cap, never cut.
          const { bytes } = await typed(() =>
            read(`${output.rel}/${relativePath}`, maxFileBytes, signal, 'full'),
          );
          return {
            content: bytes.toString('utf8'),
            relativePath,
            truncated: false,
          };
        }
        const { bytes, truncated } = await typed(() =>
          read(`${output.rel}/${relativePath}`, maxFileBytes, signal, 'tail'),
        );
        // A tail starts at a character, never inside one.
        let start = 0;
        if (truncated)
          while (start < bytes.length && (bytes[start] & 0xc0) === 0x80)
            start += 1;
        return {
          content: bytes.subarray(start).toString('utf8'),
          relativePath,
          truncated,
        };
      } catch (error) {
        if (isMissing(error)) throw reportNotFound();
        throw error;
      }
    },

    'core.archive.execution.log.read': async (params, { signal }) => {
      const executionId = validExecutionId(params.executionId);
      const executions = await openExecutions(
        await openContainer(params, signal),
      );
      if (executions === null) return { lines: [], truncated: false };
      const { locator } = params;
      let relativePath: string;
      // The state names the logs a run wrote. One that is gone, too large or
      // unreadable names none: only logs/ is read, as by the step's name.
      let state: ExecutionState | undefined;
      try {
        state = (await readState(executions, executionId, signal)) ?? undefined;
      } catch (error) {
        if (!(error instanceof CanopyOperationError) || signal.aborted)
          throw error;
        const code = error.payload.code;
        if (
          code !== 'core.archive.execution.tooLarge' &&
          code !== 'core.archive.execution.notFound'
        )
          throw error;
      }
      if (locator.kind === 'relativePath') {
        if (!validRelativePath(locator.relativePath)) throw invalidPath();
        // Only a log or transcript the run recorded, or one under logs/:
        // never another file of the execution's folder.
        const recorded = new Set<string>();
        if (state)
          mapArchiveExecutionArtifactPaths(
            toArchiveExecutionState(state),
            (path, key) => {
              if (
                key === 'log_file' ||
                key === 'transcript_file' ||
                key === 'agent_failure_transcript_file'
              )
                recorded.add(path);
              return path;
            },
          );
        if (
          !recorded.has(locator.relativePath) &&
          !locator.relativePath.startsWith('logs/')
        )
          throw invalidPath();
        relativePath = locator.relativePath;
      } else {
        // Where a migrated job's artifacts were written, as main read it.
        const artifact =
          state?.job_definitions[locator.jobId]?.artifact_locator;
        relativePath = archivedStepLogRelativePath(
          locator,
          artifact?.job_id ?? locator.jobId,
          artifact?.matrix_child_id,
        );
      }
      const output = await openOutput(executions, executionId);
      if (output === null) return { lines: [], truncated: false };
      try {
        const { bytes: head } = await typed(() =>
          read(
            `${output.rel}/${relativePath}`,
            maxFileBytes + 1,
            signal,
            'head',
          ),
        );
        // Keep the first complete UTF-8 characters, including a partial
        // final line. Count original bytes before normalizing CRLF.
        let end = Math.min(head.length, maxFileBytes);
        while (end > 0 && end < head.length && (head[end] & 0xc0) === 0x80)
          end--;
        let breaks = 0;
        for (let i = 0; i < end; i++) {
          if (head[i] === 0x0a && ++breaks === maxLogLines) {
            end = i + 1;
            break;
          }
        }
        if (end < head.length && head[end - 1] === 0x0d && head[end] === 0x0a)
          end--;
        const lines = logLines(head.subarray(0, end));
        return end < head.length
          ? { lines, truncated: true, prefixBytes: end }
          : { lines, truncated: false };
      } catch (error) {
        if (isMissing(error)) return { lines: [], truncated: false };
        throw error;
      }
    },
    // CAN-9910 S-AP: the container's captured plans, as main always read
    // them: a missing or damaged capture (any plan unreadable) has none.
    'core.archive.plan.list': async (params, { signal }) => {
      const dir = await openContainer(params, signal);
      let bytes: Buffer;
      try {
        bytes = (
          await typed(() =>
            read(`${dir.rel}/tracked-plans.json`, maxFileBytes, signal, 'full'),
          )
        ).bytes;
      } catch (error) {
        if (isMissing(error)) return { plans: [] };
        throw error;
      }
      let file: unknown;
      try {
        file = JSON.parse(bytes.toString('utf8'));
      } catch {
        return { plans: [] };
      }
      const stored: unknown =
        typeof file === 'object' &&
        file !== null &&
        Reflect.get(file, 'version') === 1
          ? Reflect.get(file, 'plans')
          : undefined;
      if (!Array.isArray(stored)) return { plans: [] };
      const plans: unknown[] = stored;
      if (!plans.every(isTrackedPlanData)) return { plans: [] };
      return {
        plans: [...plans]
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
          .map((plan) => Object.fromEntries(Object.entries(plan))),
      };
    },
  };

  const run = <P, R>(
    handler: (params: P, context: CanopyHandlerContext) => R | Promise<R>,
  ): ((params: P, context: CanopyHandlerContext) => Promise<R>) => {
    return (params, context) =>
      gate(async () => {
        try {
          return await handler(params, context);
        } catch (error) {
          // Typed refusals and the request's own end pass as they are; any
          // other failure is one fixed error with no host detail.
          if (error instanceof CanopyOperationError || context.signal.aborted)
            throw error;
          throw new CanopyOperationError({
            kind: 'internal',
            message: 'The archived execution could not be read.',
            retry: { kind: 'never' },
          });
        }
      }, context.signal);
  };

  return defineRuntimeModule({
    name: 'core.archive.executions',
    plane: 'core',
    definitions: {
      queries: CORE_ARCHIVE_EXECUTION_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.archive.attachment.list': run(
          queries['core.archive.attachment.list'],
        ),
        'core.archive.execution.list': run(
          queries['core.archive.execution.list'],
        ),
        'core.archive.execution.get': run(
          queries['core.archive.execution.get'],
        ),
        'core.archive.execution.report.read': run(
          queries['core.archive.execution.report.read'],
        ),
        'core.archive.execution.log.read': run(
          queries['core.archive.execution.log.read'],
        ),
        'core.archive.plan.list': run(queries['core.archive.plan.list']),
      },
      instructions: {},
      streams: {},
    },
    schemaRevisions: CORE_ARCHIVE_EXECUTION_SCHEMA_REVISIONS,
  });
}

/** The manifest's recorded worktree reads as main's reader accepts it. */
function hasValidOriginalWorktree(
  workspaceId: string,
  originalWorktree: unknown,
): boolean {
  if (originalWorktree === undefined) return true;
  if (typeof originalWorktree !== 'object' || originalWorktree === null)
    return false;
  const row: Record<string, unknown> = Object.fromEntries(
    Object.entries(originalWorktree),
  );
  const version =
    'id' in row ? 1 : 'uuid' in row && 'displayName' in row ? 2 : null;
  return (
    version !== null &&
    readWorktreeRowIdentity(workspaceId, version, row) !== null
  );
}
