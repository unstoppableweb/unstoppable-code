import { randomUUID } from 'node:crypto';
import {
  copyFile,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  PIPELINE_PACKAGE_MAX_INVOCATION_DISMISSALS,
  isDismissibleInvocationToken,
} from '@canopy/protocol/pipelines';
import type {
  PIPELINE_PACKAGE_DISMISSAL_STORE_STATUSES,
  PipelinePackageDismissalListResult,
  PipelinePackageDismissalSetParams,
} from '@canopy/protocol/canopy-core';
import { damagedCopyPath, pruneDamagedCopies } from '../../damaged-copies';

/*
 * Daemon-owned store for `<data>/pipeline-package-dismissals.json` (CAN-9910 S6).
 * Core-daemon is the sole production writer of this namespace. Writes are
 * serialized per store path, copy aside damaged files before replacing them,
 * preserve unknown rows verbatim, and refuse to overwrite newer or unreadable
 * files.
 */

export const PIPELINE_PACKAGE_DISMISSALS_FILE_NAME =
  'pipeline-package-dismissals.json';

export type PipelinePackageDismissalStoreStatus =
  (typeof PIPELINE_PACKAGE_DISMISSAL_STORE_STATUSES)[number];

export interface PipelinePackageDismissalRecord {
  scopeKey: string;
  provider: 'claude' | 'codex';
  token: string;
  dismissedAt: string;
}

interface DismissalStoreRead {
  status: PipelinePackageDismissalStoreStatus;
  records: PipelinePackageDismissalRecord[];
  /** Rows this build cannot read, carried verbatim through replacements. */
  unknown: unknown[];
}

const mutationQueues = new Map<string, Promise<void>>();
const refusalsWarned = new Set<string>();

/** The store file under a data root. */
export function pipelinePackageDismissalStorePath(dataRoot: string): string {
  return join(dataRoot, PIPELINE_PACKAGE_DISMISSALS_FILE_NAME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDismissalRecord(
  value: unknown,
): value is PipelinePackageDismissalRecord {
  return (
    isRecord(value) &&
    typeof value.scopeKey === 'string' &&
    value.scopeKey.length > 0 &&
    (value.provider === 'claude' || value.provider === 'codex') &&
    typeof value.token === 'string' &&
    value.token.length <= 128 &&
    /^[/$][A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)*$/.test(value.token) &&
    typeof value.dismissedAt === 'string' &&
    !Number.isNaN(Date.parse(value.dismissedAt))
  );
}

async function readStore(storePath: string): Promise<DismissalStoreRead> {
  let raw: string;
  try {
    raw = await readFile(storePath, 'utf8');
  } catch (error) {
    const missing =
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT';
    return {
      status: missing ? 'missing' : 'unreadable',
      records: [],
      unknown: [],
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { status: 'damaged', records: [], unknown: [] };
  }
  if (
    isRecord(value) &&
    typeof value.version === 'number' &&
    value.version > 1
  ) {
    return { status: 'newer', records: [], unknown: [] };
  }
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !Array.isArray(value.records)
  ) {
    return { status: 'damaged', records: [], unknown: [] };
  }
  const records: PipelinePackageDismissalRecord[] = [];
  const unknown: unknown[] = [];
  for (const record of value.records) {
    if (isDismissalRecord(record)) records.push(record);
    else unknown.push(record);
  }
  return { status: 'ok', records, unknown };
}

const RENAME_RETRY_DELAYS_MS = [50, 100, 150, 200, 250] as const;
const RETRIED_RENAME_CODES: readonly string[] = ['EPERM', 'EACCES', 'EBUSY'];

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === 'object'
    ? Reflect.get(error, 'code')
    : undefined;
}

async function renameWithRetry(source: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      const wait = RENAME_RETRY_DELAYS_MS[attempt];
      if (
        wait === undefined ||
        !RETRIED_RENAME_CODES.includes(String(errorCode(error)))
      ) {
        throw error;
      }
      await delay(wait);
    }
  }
}

async function writeFileDurably(
  targetPath: string,
  content: string,
): Promise<void> {
  const dir = dirname(targetPath);
  const tempPath = join(
    dir,
    `.pipeline-package-dismissals-${process.pid}-${randomUUID()}.tmp`,
  );
  let installed = false;
  try {
    const handle = await open(tempPath, 'wx', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(tempPath, targetPath);
    installed = true;
    // Best-effort folder flush; file is already atomically installed.
    try {
      const dirHandle = await open(dir, 'r');
      try {
        await dirHandle.sync();
      } finally {
        await dirHandle.close();
      }
    } catch {
      // Directory fsync is unsupported on some platforms (e.g. Windows).
    }
  } finally {
    if (!installed) {
      await unlink(tempPath).catch(() => undefined);
    }
  }
}

async function writeStore(
  storePath: string,
  current: DismissalStoreRead,
  records: PipelinePackageDismissalRecord[],
): Promise<void> {
  await mkdir(dirname(storePath), { recursive: true });
  // Copied, not moved: if the replacement fails, the damaged file stays put.
  if (current.status === 'damaged') {
    await copyFile(storePath, damagedCopyPath(storePath));
    await pruneDamagedCopies(storePath);
  }
  await writeFileDurably(
    storePath,
    `${JSON.stringify({ version: 1, records: [...records, ...current.unknown] }, null, 2)}\n`,
  );
}

async function mutateStore<T>(
  storePath: string,
  mutation: () => Promise<T>,
): Promise<T> {
  const previous = mutationQueues.get(storePath) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(mutation);
  const settled = operation.then(
    () => undefined,
    () => undefined,
  );
  mutationQueues.set(storePath, settled);
  try {
    return await operation;
  } finally {
    if (mutationQueues.get(storePath) === settled) {
      mutationQueues.delete(storePath);
    }
  }
}

/**
 * One scope's dismissals and the file's status. A missing file reads as
 * none; a file this build cannot parse (`damaged`), from a later version
 * (`newer`) or that cannot be read (`unreadable`) reads as none too, with
 * its status, and is left as it is.
 */
export async function readPipelinePackageDismissals(
  dataRoot: string,
  scopeKey: string,
): Promise<PipelinePackageDismissalListResult> {
  const store = await readStore(pipelinePackageDismissalStorePath(dataRoot));
  return {
    status: store.status,
    dismissals: store.records
      .filter((record) => record.scopeKey === scopeKey)
      .map(({ provider, token, dismissedAt }) => ({
        provider,
        token,
        dismissedAt,
      })),
  };
}

/**
 * Replaces one scope's dismissals durably in `<dataRoot>/pipeline-package-dismissals.json`.
 * Preserves existing timestamps for unchanged tokens and carries unknown rows verbatim.
 */
export async function writePipelinePackageDismissals(
  dataRoot: string,
  scopeKey: string,
  dismissals: PipelinePackageDismissalSetParams['dismissals'],
  options: { readonly warn?: (message: string) => void } = {},
): Promise<'replaced' | 'refused'> {
  if (!scopeKey) throw new Error('Invalid pipeline package dismissal scope');
  const unique = new Map(
    dismissals.map((dismissal) => [
      `${dismissal.provider}\0${dismissal.token}`,
      dismissal,
    ]),
  );
  if (unique.size > PIPELINE_PACKAGE_MAX_INVOCATION_DISMISSALS) {
    throw new Error('Too many pipeline package dismissal records');
  }
  if (
    Array.from(unique.values()).some(
      ({ provider, token }) =>
        (provider !== 'claude' && provider !== 'codex') ||
        !isDismissibleInvocationToken(token),
    )
  ) {
    throw new Error('Invalid pipeline package dismissal record');
  }
  const storePath = pipelinePackageDismissalStorePath(dataRoot);
  return mutateStore(storePath, async () => {
    const store = await readStore(storePath);
    if (store.status === 'newer' || store.status === 'unreadable') {
      if (!refusalsWarned.has(storePath)) {
        refusalsWarned.add(storePath);
        options.warn?.(
          `[pipelines] Package dismissals are not saved: the store is ${
            store.status === 'newer' ? 'from a newer version' : 'unreadable'
          }`,
        );
      }
      return 'refused';
    }
    const existing = new Map(
      store.records
        .filter((record) => record.scopeKey === scopeKey)
        .map((record) => [`${record.provider}\0${record.token}`, record]),
    );
    const dismissedAt = new Date().toISOString();
    const scopedRecords = Array.from(unique.entries()).map(
      ([key, dismissal]): PipelinePackageDismissalRecord =>
        existing.get(key) ?? { scopeKey, ...dismissal, dismissedAt },
    );
    await writeStore(storePath, store, [
      ...store.records.filter((record) => record.scopeKey !== scopeKey),
      ...scopedRecords,
    ]);
    return 'replaced';
  });
}
