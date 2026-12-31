import {
  appendFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CORE_OBSERVABILITY_INSTRUCTIONS,
  type ObservabilityDiagnosticStream,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import {
  getRetentionCutoffTime,
  retainedDayStartTime,
  toIsoDay,
} from '../../observability/audit-days';
import { readString, safeJsonParse } from '../../observability/record-readers';
import { contentFreeSessionDiagnosticLine } from '../../observability/session-diagnostic-projection';
import { isSavedWorktreeReference } from '../w5/worktree-storage-keys';

/*
 * CAN-9905: core-daemon is the one writer of the diagnostics log,
 * `<data>/agent-observability/diagnostics/{app-events,session-events}/<UTC day>.jsonl`.
 * Electron main's producers still sanitize each record and send it
 * (`core.observability.diagnostics.append`); this writer appends it as one
 * JSONL line to the day file of its `timestamp`, in the order sent, prunes
 * days past the audit retention, and removes a worktree's session records
 * when the worktree's data is purged. App events carry no worktree and are
 * never purged per worktree.
 */

/** One append request's records are written in batches of about this size. */
const APPEND_BATCH_MAX_BYTES = 256 * 1024;
/** How often appends also prune old day files, at most. */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const NEWLINE = 0x0a;

export interface DiagnosticsLogRecord {
  readonly stream: ObservabilityDiagnosticStream;
  readonly record: Record<string, unknown>;
}

/** The diagnostics log directories under one data root. */
export function diagnosticsLogDirectories(
  dataRoot: string,
): Readonly<Record<ObservabilityDiagnosticStream, string>> {
  const diagnostics = join(dataRoot, 'agent-observability', 'diagnostics');
  return {
    app: join(diagnostics, 'app-events'),
    session: join(diagnostics, 'session-events'),
  };
}

/**
 * Whether the file ends inside a line, as an append cut short by a crash
 * leaves it. A file that is missing or cannot be checked is treated as clean.
 */
async function endsInsideLine(filePath: string): Promise<boolean> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, 'r');
    const { size } = await handle.stat();
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    const { bytesRead } = await handle.read(last, 0, 1, size - 1);
    return bytesRead === 1 && last[0] !== NEWLINE;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** A torn last line is ended first, so it never swallows the first new record. */
async function appendJsonlLines(
  filePath: string,
  lines: string,
): Promise<void> {
  const separator = (await endsInsideLine(filePath)) ? '\n' : '';
  await appendFile(filePath, `${separator}${lines}`);
}

async function rewriteJsonlFile(
  filePath: string,
  contents: string,
): Promise<void> {
  const tempPath = `${filePath}.tmp`;
  await mkdir(dirname(filePath), { recursive: true });
  let completed = false;
  try {
    await writeFile(tempPath, contents, 'utf8');
    await rename(tempPath, filePath);
    completed = true;
  } finally {
    if (!completed) {
      await rm(tempPath, { force: true }).catch(() => {});
    }
  }
}

function entryMatchesWorktree(
  entry: { projectId?: string; worktreeId?: string },
  projectId: string,
  worktreeId: string,
): boolean {
  // A record saved under the worktree's older ID is the worktree's too.
  return (
    entry.projectId === projectId &&
    entry.worktreeId !== undefined &&
    isSavedWorktreeReference(projectId, worktreeId, entry.worktreeId)
  );
}

function normalizeSessionDiagnosticRecord(
  value: Record<string, unknown>,
): { projectId: string; worktreeId: string } | null {
  const projectId = readString(value, 'projectId');
  const worktreeId = readString(value, 'worktreeId');

  if (!projectId || !worktreeId) {
    return null;
  }

  return { projectId, worktreeId };
}

export interface DiagnosticsLog {
  /** Appends the records in order; resolves with how many were written. */
  append(records: readonly DiagnosticsLogRecord[]): Promise<number>;
  /** Removes both logs' day files older than `retentionDays`. */
  prune(retentionDays: number): Promise<void>;
  /** Removes one worktree's session records; resolves with the files changed. */
  purgeWorktree(projectId: string, worktreeId: string): Promise<number>;
}

export function createDiagnosticsLog(options: {
  readonly dataRoot: string;
  readonly warn?: (message: string, detail: string) => void;
}): DiagnosticsLog {
  const directories = diagnosticsLogDirectories(options.dataRoot);
  const warn =
    options.warn ??
    ((message: string, detail: string): void => {
      process.stderr.write(`${message}\n${detail}\n`);
    });
  // Appends, prunes and purges run one at a time, in the order requested.
  let tail: Promise<unknown> = Promise.resolve();
  const serialized = <T>(run: () => Promise<T>): Promise<T> => {
    const next = tail.then(run, run);
    tail = next.catch(() => undefined);
    return next;
  };
  const dayFilePath = (
    stream: ObservabilityDiagnosticStream,
    day: string,
  ): string => join(directories[stream], `${day}.jsonl`);

  async function append(
    records: readonly DiagnosticsLogRecord[],
  ): Promise<number> {
    // Lines grouped by day file, each file's lines in the order sent.
    const byFile = new Map<string, string[]>();
    for (const { stream, record } of records) {
      const serializedRecord = JSON.stringify(record);
      if (serializedRecord === undefined) continue;
      const path = dayFilePath(
        stream,
        toIsoDay(String(Reflect.get(record, 'timestamp'))),
      );
      const lines = byFile.get(path) ?? [];
      lines.push(`${serializedRecord}\n`);
      byFile.set(path, lines);
    }
    let written = 0;
    for (const [path, lines] of byFile) {
      await mkdir(dirname(path), { recursive: true });
      let batch: string[] = [];
      let batchBytes = 0;
      for (const line of lines) {
        const bytes = Buffer.byteLength(line, 'utf8');
        if (batch.length > 0 && batchBytes + bytes > APPEND_BATCH_MAX_BYTES) {
          await appendJsonlLines(path, batch.join(''));
          written += batch.length;
          batch = [];
          batchBytes = 0;
        }
        // A single oversized record gets its own append.
        batch.push(line);
        batchBytes += bytes;
      }
      if (batch.length > 0) {
        await appendJsonlLines(path, batch.join(''));
        written += batch.length;
      }
    }
    return written;
  }

  async function prune(retentionDays: number): Promise<void> {
    const cutoffTime = getRetentionCutoffTime(retentionDays);
    for (const stream of ['app', 'session'] as const) {
      let days: string[] = [];
      try {
        days = await readdir(directories[stream]);
      } catch {
        days = [];
      }
      await Promise.all(
        days
          .filter((name) => name.endsWith('.jsonl'))
          .map(async (filename) => {
            const day = filename.replace(/\.jsonl$/, '');
            const fileDayTime = retainedDayStartTime(day);
            if (fileDayTime === null || fileDayTime >= cutoffTime) {
              return;
            }
            await rm(dayFilePath(stream, day), { force: true });
          }),
      ).catch(() => {});
    }
  }

  async function purgeWorktree(
    projectId: string,
    worktreeId: string,
  ): Promise<number> {
    let changedFiles = 0;
    let sessionEventFilenames: string[] = [];
    try {
      sessionEventFilenames = await readdir(directories.session);
    } catch {
      sessionEventFilenames = [];
    }

    for (const filename of sessionEventFilenames.filter((name) =>
      name.endsWith('.jsonl'),
    )) {
      const day = filename.replace(/\.jsonl$/, '');
      const filePath = dayFilePath('session', day);
      let contents = '';
      try {
        contents = await readFile(filePath, 'utf8');
      } catch {
        continue;
      }

      const keptLines: string[] = [];
      let removedEntries = false;
      let loggedMalformedLine = false;
      for (const line of contents.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.length === 0) {
          continue;
        }

        const parsed = safeJsonParse(trimmed);
        if (!parsed) {
          if (!loggedMalformedLine) {
            loggedMalformedLine = true;
            warn(
              '[observability] dropping malformed session diagnostic line during worktree purge',
              filePath,
            );
          }
          removedEntries = true;
          continue;
        }

        const entry = normalizeSessionDiagnosticRecord(parsed);
        if (!entry) {
          keptLines.push(trimmed);
          continue;
        }

        if (!entryMatchesWorktree(entry, projectId, worktreeId)) {
          // A carried-forward workflow record is written content-free.
          keptLines.push(contentFreeSessionDiagnosticLine(trimmed, parsed));
          continue;
        }

        removedEntries = true;
      }

      if (!removedEntries) {
        continue;
      }

      changedFiles += 1;
      if (keptLines.length === 0) {
        await rm(filePath, { force: true }).catch(() => {});
        continue;
      }

      await rewriteJsonlFile(filePath, `${keptLines.join('\n')}\n`);
    }
    return changedFiles;
  }

  return {
    append: (records) => serialized(() => append(records)),
    prune: (retentionDays) => serialized(() => prune(retentionDays)),
    purgeWorktree: (projectId, worktreeId) =>
      serialized(() => purgeWorktree(projectId, worktreeId)),
  };
}

function writeFailed(error: unknown): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.observability.unavailable',
    message:
      error instanceof Error
        ? `The diagnostics log could not be written: ${error.message}`
        : 'The diagnostics log could not be written.',
    retry: { kind: 'never' },
  });
}

/**
 * `core.observability.diagnostics.append` and `.worktree.purge` over one
 * data root's diagnostics log. An append also prunes old day files, at most
 * hourly or whenever the retention read from the host changed; an empty
 * append prunes now.
 */
export function createCoreObservabilityDiagnosticsModule(options: {
  readonly log: DiagnosticsLog;
  /** The audit retention in days, read fresh from the host's preferences. */
  readonly readRetentionDays: () => Promise<number>;
  readonly now?: () => number;
}): RuntimeModule {
  const now = options.now ?? Date.now;
  let lastPrune: { at: number; retentionDays: number } | null = null;
  async function pruneIfDue(force: boolean): Promise<void> {
    const retentionDays = await options.readRetentionDays();
    const at = now();
    if (
      !force &&
      lastPrune !== null &&
      lastPrune.retentionDays === retentionDays &&
      at - lastPrune.at < PRUNE_INTERVAL_MS
    )
      return;
    lastPrune = { at, retentionDays };
    await options.log.prune(retentionDays);
  }
  return defineRuntimeModule({
    name: 'core.observability.diagnostics',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_OBSERVABILITY_INSTRUCTIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.observability.diagnostics.append': async ({ records }) => {
          let appended: number;
          try {
            appended = await options.log.append(records);
          } catch (error) {
            throw writeFailed(error);
          }
          await pruneIfDue(records.length === 0).catch(() => undefined);
          return { appended };
        },
        'core.observability.diagnostics.worktree.purge': async ({
          projectId,
          worktreeId,
        }) => {
          try {
            return {
              rewrittenFiles: await options.log.purgeWorktree(
                projectId,
                worktreeId,
              ),
            };
          } catch (error) {
            throw writeFailed(error);
          }
        },
      },
      streams: {},
    },
  });
}
