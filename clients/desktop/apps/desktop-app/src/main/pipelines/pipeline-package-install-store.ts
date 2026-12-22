import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  parsePipelinePackageInstallRow,
  readCapabilityPackageInstalls,
  pipelinePackageInstallOwnerKey,
  wireInstalledAt,
} from '@canopy/core-runtime/node/pipeline/package-installs/read';
import type {
  CapabilityPackageInstallOwner,
  CapabilityPackageInstallRecordV1,
  PipelinePackageInstallRecordV1,
} from '@canopy/execution-engine/types/pipeline';
import { syncDirectory } from '../lib/atomic-file';
import { writeStoreFileDurably } from '../lib/durable-store-write';
import { logMainProcessWarn } from '../lib/main-process-logging';
// Read-only desktop projection. Ledger mutations go through core-daemon.

// A committed edit immediately retires its previous package, even when
// the YAML did not change. Keep retiring rows out of resolution in memory
// and in a durable pending-detach marker under electron-main's package cache
// directory so a desktop restart during a daemon outage cannot reactivate a
// retired pin, and startup reconcile finishes removing it. A later reinstall
// with a new row remains visible and cannot be detached.
const retiring = new Map<
  string,
  Set<Promise<CapabilityPackageInstallRecordV1 | null>>
>();
const pendingDetachQueues = new Map<string, Promise<void>>();
const retirementBindingQueues = new Map<string, Promise<void>>();
/**
 * Moves whenever a retirement starts or settles (CAN-9910). A ledger read
 * that saw it move may hold a row whose retirement began and ended between
 * its two snapshots, so it reads again.
 */
let retirementGeneration = 0;
/** Reads that keep seeing retirements move fail closed after this many. */
const MAX_RETIREMENT_READ_ATTEMPTS = 8;
/**
 * CAN-9910: how long a pre-commit retirement binding keeps its row out of
 * package resolution on its own, far beyond any write's delivery deadline.
 * Once the write commits, its durable pending-detach marker holds the row; a
 * binding left by a write refused after its owner effect stops blocking then.
 */
const RETIREMENT_BINDING_BLOCK_MS = 60 * 60 * 1000;

export interface PendingPipelineDetach {
  readonly idempotencyKey: string;
  readonly record: CapabilityPackageInstallRecordV1;
}

/** Operation whose keyed write retires a workflow's package install (CAN-9910). */
export type PipelinePackageRetirementOp = 'upsert' | 'delete';

/** Full replay identity for a keyed edit or delete retirement (CAN-9910). */
export interface PipelinePackageRetirementReplay {
  readonly op: PipelinePackageRetirementOp;
  readonly ownerKey: string;
}

/** Pre-commit ledger row bound to a keyed edit or delete replay (CAN-9910). */
export type BoundPipelineRetirement =
  | {
      readonly found: true;
      readonly record: CapabilityPackageInstallRecordV1 | null;
    }
  | {
      readonly found: false;
    };

function retirementKey(root: string, id: string): string {
  return JSON.stringify([root, id]);
}

function pendingDetachesDir(dataRoot: string): string {
  return path.join(dataRoot, 'pipeline-packages', 'v1', 'pending-detaches');
}

function retirementBindingsDir(dataRoot: string): string {
  return path.join(dataRoot, 'pipeline-packages', 'v1', 'retirement-bindings');
}

function retirementBindingFilePath(
  dataRoot: string,
  replay: PipelinePackageRetirementReplay,
): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([replay.op, replay.ownerKey]))
    .digest('hex');
  return path.join(retirementBindingsDir(dataRoot), `${hash}.json`);
}

function retirementBindingQueueKey(
  dataRoot: string,
  replay: PipelinePackageRetirementReplay,
): string {
  return JSON.stringify([dataRoot, replay.op, replay.ownerKey]);
}

async function inRetirementBindingQueue<T>(
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = retirementBindingQueues.get(key) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(run);
  const settled = operation.then(
    () => undefined,
    () => undefined,
  );
  retirementBindingQueues.set(key, settled);
  try {
    return await operation;
  } finally {
    if (retirementBindingQueues.get(key) === settled)
      retirementBindingQueues.delete(key);
  }
}

function pendingDetachFilePath(
  dataRoot: string,
  localPipelineId: string,
): string {
  const hash = createHash('sha256').update(localPipelineId).digest('hex');
  return path.join(pendingDetachesDir(dataRoot), `${hash}.json`);
}

function isMissingError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function normalizeRowForCompare(
  record: CapabilityPackageInstallRecordV1 | null | undefined,
): CapabilityPackageInstallRecordV1 | null {
  if (!record) return null;
  const parsed = parsePipelinePackageInstallRow(record);
  if (!parsed) return null;
  return {
    ...parsed,
    installedAt: wireInstalledAt(parsed.installedAt),
  };
}

function sameInstallRow(
  left: CapabilityPackageInstallRecordV1 | null | undefined,
  right: CapabilityPackageInstallRecordV1 | null | undefined,
): boolean {
  const a = normalizeRowForCompare(left);
  const b = normalizeRowForCompare(right);
  return a !== null && b !== null && isDeepStrictEqual(a, b);
}

async function assertRegularIfPresent(
  targetPath: string,
  kind: 'directory' | 'file',
): Promise<boolean> {
  const stat = await lstat(targetPath).catch((error: unknown) => {
    if (isMissingError(error)) return null;
    throw error;
  });
  if (stat === null) return false;
  if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) {
    throw new Error(`Unsafe pending detach ${kind} path`);
  }
  return true;
}

async function inPendingDetachQueue<T>(
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = pendingDetachQueues.get(key) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(run);
  const settled = operation.then(
    () => undefined,
    () => undefined,
  );
  pendingDetachQueues.set(key, settled);
  try {
    return await operation;
  } finally {
    if (pendingDetachQueues.get(key) === settled)
      pendingDetachQueues.delete(key);
  }
}

async function readPendingDetachEntriesFile(
  filePath: string,
): Promise<PendingPipelineDetach[]> {
  if (!(await assertRegularIfPresent(filePath, 'file'))) return [];
  const raw = await readFile(filePath, 'utf8').catch((error: unknown) => {
    if (isMissingError(error)) return null;
    throw error;
  });
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('version' in parsed) ||
    parsed.version !== 1 ||
    !('entries' in parsed) ||
    !Array.isArray(parsed.entries)
  ) {
    return [];
  }
  const entries: PendingPipelineDetach[] = [];
  const rawEntries: unknown[] = parsed.entries;
  for (const item of rawEntries) {
    if (
      typeof item !== 'object' ||
      item === null ||
      !('idempotencyKey' in item) ||
      typeof item.idempotencyKey !== 'string' ||
      item.idempotencyKey.length === 0 ||
      !('record' in item)
    )
      continue;
    const record = parsePipelinePackageInstallRow(item.record);
    if (!record || record.owner.kind !== 'pipeline') continue;
    entries.push({ idempotencyKey: item.idempotencyKey, record });
  }
  return entries;
}

/**
 * Durably records that `record` for `localPipelineId` has been retired by an
 * edit or delete and awaits daemon removal under `idempotencyKey`. Returns the
 * key to use (reusing an existing key if the exact same row was already recorded).
 */
export async function recordPendingPipelineDetach(
  dataRoot: string,
  localPipelineId: string,
  idempotencyKey: string,
  record: CapabilityPackageInstallRecordV1,
): Promise<string> {
  const normalized = normalizeRowForCompare(record);
  if (!normalized || normalized.owner.kind !== 'pipeline')
    return idempotencyKey;
  const key = retirementKey(dataRoot, localPipelineId);
  return inPendingDetachQueue(key, async () => {
    const dir = pendingDetachesDir(dataRoot);
    await mkdir(dir, { recursive: true });
    await assertRegularIfPresent(dir, 'directory');
    const filePath = pendingDetachFilePath(dataRoot, localPipelineId);
    const existing = await readPendingDetachEntriesFile(filePath);
    const match = existing.find((entry) =>
      sameInstallRow(entry.record, normalized),
    );
    if (match) return match.idempotencyKey;
    const next: PendingPipelineDetach[] = [
      ...existing,
      { idempotencyKey, record: normalized },
    ];
    await writeStoreFileDurably(
      filePath,
      `${JSON.stringify({ version: 1, entries: next }, null, 2)}\n`,
    );
    return idempotencyKey;
  });
}

/** Removes a confirmed pending-detach marker for `record` once daemon removal settled. */
export async function clearPendingPipelineDetach(
  dataRoot: string,
  localPipelineId: string,
  record: CapabilityPackageInstallRecordV1,
): Promise<void> {
  const key = retirementKey(dataRoot, localPipelineId);
  await inPendingDetachQueue(key, async () => {
    const filePath = pendingDetachFilePath(dataRoot, localPipelineId);
    const existing = await readPendingDetachEntriesFile(filePath).catch(
      () => [],
    );
    if (existing.length === 0) return;
    const remaining = existing.filter(
      (entry) => !sameInstallRow(entry.record, record),
    );
    if (remaining.length === existing.length) return;
    if (remaining.length === 0) {
      await unlink(filePath).catch((error: unknown) => {
        if (!isMissingError(error)) throw error;
      });
      await syncDirectory(pendingDetachesDir(dataRoot)).catch(() => undefined);
      return;
    }
    await writeStoreFileDurably(
      filePath,
      `${JSON.stringify({ version: 1, entries: remaining }, null, 2)}\n`,
    );
  });
}

/** Lists every durable pending-detach entry under `dataRoot` for startup reconcile. */
export async function listPendingPipelineDetaches(
  dataRoot: string,
): Promise<PendingPipelineDetach[]> {
  const dir = pendingDetachesDir(dataRoot);
  const exists = await assertRegularIfPresent(dir, 'directory').catch(
    () => false,
  );
  if (!exists) return [];
  const names = await readdir(dir).catch((error: unknown) => {
    if (isMissingError(error)) return [];
    throw error;
  });
  const results: PendingPipelineDetach[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const filePath = path.join(dir, name);
    try {
      results.push(...(await readPendingDetachEntriesFile(filePath)));
    } catch (error) {
      logMainProcessWarn(
        '[pipelines] Could not read pending package detach marker',
        error,
      );
    }
  }
  return results;
}

/**
 * Durably binds the ledger row observed before commit to a keyed edit or
 * delete replay under its full `(op, ownerKey)` identity, so same-key retries
 * retire only that row and never a pin a reinstall wrote meanwhile (CAN-9910).
 */
export async function recordBoundPipelineRetirement(
  dataRoot: string,
  localPipelineId: string,
  replay: PipelinePackageRetirementReplay,
  record: CapabilityPackageInstallRecordV1 | null,
): Promise<void> {
  let normalized: CapabilityPackageInstallRecordV1 | null = null;
  if (record !== null) {
    normalized = normalizeRowForCompare(record);
    if (
      !normalized ||
      normalized.owner.kind !== 'pipeline' ||
      normalized.owner.localPipelineId !== localPipelineId
    ) {
      throw new Error(
        `Invalid package install row for retirement binding: ${localPipelineId}`,
      );
    }
  }
  const queueKey = retirementBindingQueueKey(dataRoot, replay);
  await inRetirementBindingQueue(queueKey, async () => {
    const dir = retirementBindingsDir(dataRoot);
    await mkdir(dir, { recursive: true });
    await assertRegularIfPresent(dir, 'directory');
    const filePath = retirementBindingFilePath(dataRoot, replay);
    await assertRegularIfPresent(filePath, 'file');
    await writeStoreFileDurably(
      filePath,
      `${JSON.stringify(
        {
          version: 1,
          op: replay.op,
          ownerKey: replay.ownerKey,
          localPipelineId,
          record: normalized,
          boundAt: Date.now(),
        },
        null,
        2,
      )}\n`,
    );
    retirementGeneration += 1;
  });
}

/**
 * The rows fresh pre-commit retirement bindings name (CAN-9910): from the
 * owner effect before an edit or delete commits, package resolution leaves
 * them out, so a run never selects a pin that write retires. An unreadable
 * binding fails the read closed.
 */
async function listBoundRetirementRows(
  dataRoot: string,
): Promise<CapabilityPackageInstallRecordV1[]> {
  const dir = retirementBindingsDir(dataRoot);
  if (!(await assertRegularIfPresent(dir, 'directory'))) return [];
  const names = await readdir(dir).catch((error: unknown) => {
    if (isMissingError(error)) return [];
    throw error;
  });
  const rows: CapabilityPackageInstallRecordV1[] = [];
  const now = Date.now();
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const filePath = path.join(dir, name);
    const raw = await readFile(filePath, 'utf8').catch((error: unknown) => {
      if (isMissingError(error)) return null;
      throw error;
    });
    if (raw === null) continue;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null)
      throw new Error('Unreadable package retirement binding');
    const boundAt: unknown = Reflect.get(parsed, 'boundAt');
    if (
      typeof boundAt === 'number' &&
      now - boundAt > RETIREMENT_BINDING_BLOCK_MS
    )
      continue;
    const rawRecord: unknown = Reflect.get(parsed, 'record');
    if (rawRecord === null) continue;
    const normalized = normalizeRowForCompare(
      parsePipelinePackageInstallRow(rawRecord),
    );
    if (!normalized) throw new Error('Unreadable package retirement binding');
    rows.push(normalized);
  }
  return rows;
}

/**
 * Reads the current package install row for `localPipelineId` and durably
 * binds it to `replay` before the edit or delete commits (CAN-9910).
 */
export async function bindPipelinePackageRetirementInStore(
  dataRoot: string,
  localPipelineId: string,
  replay: PipelinePackageRetirementReplay,
): Promise<void> {
  const observed = await findCapabilityPackageInstallByOwner(dataRoot, {
    kind: 'pipeline',
    localPipelineId,
  });
  await recordBoundPipelineRetirement(
    dataRoot,
    localPipelineId,
    replay,
    observed,
  );
}

/**
 * Reads the pre-commit package retirement binding for `(op, ownerKey, localPipelineId)`.
 * Returns `{ found: false }` when missing or mismatched so retries fail closed
 * instead of reading the live ledger (CAN-9910).
 */
export async function readBoundPipelineRetirement(
  dataRoot: string,
  localPipelineId: string,
  replay: PipelinePackageRetirementReplay,
): Promise<BoundPipelineRetirement> {
  const queueKey = retirementBindingQueueKey(dataRoot, replay);
  return inRetirementBindingQueue(queueKey, async () => {
    const filePath = retirementBindingFilePath(dataRoot, replay);
    if (!(await assertRegularIfPresent(filePath, 'file')))
      return { found: false };
    const raw = await readFile(filePath, 'utf8').catch((error: unknown) => {
      if (isMissingError(error)) return null;
      throw error;
    });
    if (raw === null) return { found: false };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { found: false };
    }
    if (typeof parsed !== 'object' || parsed === null) return { found: false };
    if (
      Reflect.get(parsed, 'version') !== 1 ||
      Reflect.get(parsed, 'op') !== replay.op ||
      Reflect.get(parsed, 'ownerKey') !== replay.ownerKey ||
      Reflect.get(parsed, 'localPipelineId') !== localPipelineId
    )
      return { found: false };
    const rawRecord: unknown = Reflect.get(parsed, 'record');
    if (rawRecord === null) return { found: true, record: null };
    const parsedRecord = parsePipelinePackageInstallRow(rawRecord);
    const normalized = normalizeRowForCompare(parsedRecord);
    if (
      !normalized ||
      normalized.owner.kind !== 'pipeline' ||
      normalized.owner.localPipelineId !== localPipelineId
    )
      return { found: false };
    return { found: true, record: normalized };
  });
}

/**
 * Whether a pre-commit binding exists for `replay` (CAN-9910). A binding found
 * before a same-key resend is sent belongs to an earlier attempt, which may
 * have committed and still owe its retirement.
 */
export async function hasBoundPipelineRetirement(
  dataRoot: string,
  replay: PipelinePackageRetirementReplay,
): Promise<boolean> {
  const queueKey = retirementBindingQueueKey(dataRoot, replay);
  return inRetirementBindingQueue(queueKey, () =>
    assertRegularIfPresent(retirementBindingFilePath(dataRoot, replay), 'file'),
  );
}

/** Removes the pre-commit binding once a keyed write has definitively settled. */
export async function clearBoundPipelineRetirement(
  dataRoot: string,
  replay: PipelinePackageRetirementReplay,
): Promise<void> {
  const queueKey = retirementBindingQueueKey(dataRoot, replay);
  await inRetirementBindingQueue(queueKey, async () => {
    const filePath = retirementBindingFilePath(dataRoot, replay);
    if (!(await assertRegularIfPresent(filePath, 'file'))) return;
    await unlink(filePath).catch((error: unknown) => {
      if (!isMissingError(error)) throw error;
    });
    retirementGeneration += 1;
    await syncDirectory(retirementBindingsDir(dataRoot)).catch(() => undefined);
  });
}

/** Clears in-memory retiring markers (test helper to simulate desktop restart). */
export function resetRetiringPipelineDetachesForTests(): void {
  retiring.clear();
}

export function observePipelineDetach(
  root: string,
  localPipelineId: string,
  /**
   * CAN-9910: the row an earlier attempt of the same write observed, or the
   * pending read of it. It is registered before it settles, so readers that
   * resolve packages meanwhile wait for it, and fail closed if it fails.
   */
  known?:
    | CapabilityPackageInstallRecordV1
    | null
    | Promise<CapabilityPackageInstallRecordV1 | null>,
): {
  observed: Promise<CapabilityPackageInstallRecordV1 | null>;
  settled(): void;
} {
  const key = retirementKey(root, localPipelineId);
  const observed =
    known !== undefined
      ? Promise.resolve(known)
      : findCapabilityPackageInstallByOwner(root, {
          kind: 'pipeline',
          localPipelineId,
        });
  let set = retiring.get(key);
  if (!set) {
    set = new Set();
    retiring.set(key, set);
  }
  set.add(observed);
  retirementGeneration += 1;
  return {
    observed,
    settled(): void {
      retirementGeneration += 1;
      const current = retiring.get(key);
      if (!current) return;
      current.delete(observed);
      if (current.size === 0) retiring.delete(key);
    },
  };
}

export async function listPipelinePackageInstalls(
  dataRoot: string,
): Promise<PipelinePackageInstallRecordV1[]> {
  // Check the retirements (in memory and on disk) both before and after
  // reading the ledger. A marker is cleared only after the daemon removed its
  // row, so one taken before the read covers a marker cleared mid-read; one
  // taken after covers a retirement that started mid-read, while its row is
  // still in the ledger.
  const snapshot = async (): Promise<
    (record: CapabilityPackageInstallRecordV1) => Promise<boolean>
  > => {
    const inMemory = new Map<
      string,
      Promise<CapabilityPackageInstallRecordV1 | null>[]
    >();
    for (const [key, pendingSet] of retiring)
      inMemory.set(key, Array.from(pendingSet));
    const onDisk = await listPendingPipelineDetaches(dataRoot);
    const bound = await listBoundRetirementRows(dataRoot);
    return async (record) => {
      if (record.owner.kind !== 'pipeline') return false;
      const localPipelineId = record.owner.localPipelineId;
      if (bound.some((row) => sameInstallRow(row, record))) return true;
      if (
        onDisk.some(
          (entry) =>
            entry.record.owner.kind === 'pipeline' &&
            entry.record.owner.localPipelineId === localPipelineId &&
            sameInstallRow(entry.record, record),
        )
      )
        return true;
      for (const pending of inMemory.get(
        retirementKey(dataRoot, localPipelineId),
      ) ?? []) {
        if (sameInstallRow(await pending, record)) return true;
      }
      return false;
    };
  };
  // A retirement that starts and settles between the two snapshots leaves
  // neither holding it while the ledger read kept its row: read again until
  // no retirement moved across the whole read (CAN-9910).
  let read:
    | {
        retiredBefore: (
          record: CapabilityPackageInstallRecordV1,
        ) => Promise<boolean>;
        ledger: CapabilityPackageInstallRecordV1[];
        retiredAfter: (
          record: CapabilityPackageInstallRecordV1,
        ) => Promise<boolean>;
      }
    | undefined;
  for (
    let attempt = 0;
    read === undefined && attempt < MAX_RETIREMENT_READ_ATTEMPTS;
    attempt += 1
  ) {
    const generation = retirementGeneration;
    const before = await snapshot();
    const rows = await listCapabilityPackageInstalls(dataRoot);
    const after = await snapshot();
    if (generation === retirementGeneration)
      read = { retiredBefore: before, ledger: rows, retiredAfter: after };
  }
  if (read === undefined)
    throw new Error(
      'Package installs kept changing while they were read. Try again in a moment.',
    );
  const { retiredBefore, ledger, retiredAfter } = read;
  const pipelineRecords: PipelinePackageInstallRecordV1[] = [];
  for (const record of ledger) {
    if (record.owner.kind !== 'pipeline') continue;
    if ((await retiredBefore(record)) || (await retiredAfter(record))) continue;
    const common = {
      localPipelineId: record.owner.localPipelineId,
      ...(record.originExternalId !== undefined
        ? { originExternalId: record.originExternalId }
        : {}),
      pipelineContentHash: record.pipelineContentHash,
      installedAt: record.installedAt,
    };
    if (record.distributionMode === 'definition_only') {
      pipelineRecords.push({
        ...common,
        distributionMode: 'definition_only',
      });
    } else {
      pipelineRecords.push({
        ...common,
        ...(record.distributionMode === 'package'
          ? { distributionMode: 'package' as const }
          : {}),
        packageDigest: record.packageDigest,
      });
    }
  }
  return pipelineRecords;
}

export async function listCapabilityPackageInstalls(
  dataRoot: string,
): Promise<CapabilityPackageInstallRecordV1[]> {
  return readCapabilityPackageInstalls(dataRoot);
}

export async function findCapabilityPackageInstallByOwner(
  dataRoot: string,
  owner: CapabilityPackageInstallOwner,
): Promise<CapabilityPackageInstallRecordV1 | null> {
  const ownerKey = pipelinePackageInstallOwnerKey(owner);
  return (
    (await listCapabilityPackageInstalls(dataRoot)).find(
      (record) => pipelinePackageInstallOwnerKey(record.owner) === ownerKey,
    ) ?? null
  );
}

export async function findPipelinePackageInstall(
  dataRoot: string,
  identity: {
    pipelineContentHash: string;
    packageDigest: string;
    originExternalId?: string;
  },
): Promise<PipelinePackageInstallRecordV1 | null> {
  const records = await listPipelinePackageInstalls(dataRoot);
  return (
    records.find(
      (record) =>
        record.distributionMode !== 'definition_only' &&
        record.pipelineContentHash === identity.pipelineContentHash &&
        record.packageDigest === identity.packageDigest &&
        (identity.originExternalId === undefined ||
          record.originExternalId === identity.originExternalId),
    ) ?? null
  );
}

/** A pipeline-owned install row in the ledger's owner shape. */
export function pipelineInstallAsCapabilityRecord(
  record: PipelinePackageInstallRecordV1,
): CapabilityPackageInstallRecordV1 {
  return record.distributionMode === 'definition_only'
    ? {
        owner: {
          kind: 'pipeline',
          localPipelineId: record.localPipelineId,
        },
        ...(record.originExternalId !== undefined
          ? { originExternalId: record.originExternalId }
          : {}),
        pipelineContentHash: record.pipelineContentHash,
        distributionMode: 'definition_only',
        installedAt: record.installedAt,
      }
    : {
        owner: {
          kind: 'pipeline',
          localPipelineId: record.localPipelineId,
        },
        ...(record.originExternalId !== undefined
          ? { originExternalId: record.originExternalId }
          : {}),
        pipelineContentHash: record.pipelineContentHash,
        ...(record.distributionMode === 'package'
          ? { distributionMode: 'package' as const }
          : {}),
        packageDigest: record.packageDigest,
        installedAt: record.installedAt,
      };
}
