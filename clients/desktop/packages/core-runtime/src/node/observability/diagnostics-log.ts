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

const APPEND_BATCH_MAX_BYTES = 256 * 1024;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const NEWLINE = 0x0a;

export interface DiagnosticsLogRecord {
  readonly stream: ObservabilityDiagnosticStream;
  readonly record: Record<string, unknown>;
}

export function diagnosticsLogDirectories(
  dataRoot: string,
): Readonly<Record<ObservabilityDiagnosticStream, string>> {
  const diagnostics = join(dataRoot, 'agent-observability', 'diagnostics');
  return {
    app: join(diagnostics, 'app-events'),
    session: join(diagnostics, 'session-events'),
  };
}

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
  append(records: readonly DiagnosticsLogRecord[]): Promise<number>;
  prune(retentionDays: number): Promise<void>;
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

export function createCoreObservabilityDiagnosticsModule(options: {
  readonly log: DiagnosticsLog;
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
