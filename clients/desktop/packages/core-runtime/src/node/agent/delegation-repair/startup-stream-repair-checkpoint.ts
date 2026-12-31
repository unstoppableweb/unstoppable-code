import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '../../../storage';
import { validateId } from '../../identifiers';
import { startupStreamRepairHostPorts } from './host-ports';

// A full successful pass covers everything observed before it began. Keep a
// margin for filesystem timestamp granularity and writes concurrent with reads.
const CHECKPOINT_SAFETY_MARGIN_MS = 60_000;
// Version 2 keeps a bounded set of per-scope counts for the zero-count guard.
const CHECKPOINT_MAX_SCOPES = 4096;
const CHECKPOINT_MAX_KEY_LENGTH = 512;
const CHECKPOINT_MAX_BYTES = 1024 * 1024;

function checkpointPath(): string {
  return startupStreamRepairHostPorts().checkpointPath();
}

function writeFileAtomically(
  filePath: string,
  data: string,
  options: { encoding: 'utf8'; mode: number; durable: true },
): Promise<void> {
  return startupStreamRepairHostPorts().writeFileAtomically(
    filePath,
    data,
    options,
  );
}

/** One validated read of the checkpoint: the cutoff, and the v2 counts. */
export interface StartupStreamRepairCheckpointState {
  readonly cutoff: number;
  /**
   * Version 2 only: per `<projectId>/<worktreeId>`, the version 3 records
   * that the pass audited and covered. A missing scope needs a full audit.
   */
  readonly scopes?: Readonly<Record<string, number>>;
}

/**
 * A scope key is exactly `<projectId>/<worktreeId>`, each part a valid id
 * (the same validateId that discovery applies).
 */
function isValidScopeKey(key: string): boolean {
  const parts = key.split('/');
  if (parts.length !== 2) return false;
  try {
    for (const part of parts) validateId(part, 'checkpoint scope id');
    return true;
  } catch {
    return false;
  }
}

function validScopeCounts(
  value: unknown,
): Readonly<Record<string, number>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return undefined;
  const entries = Object.entries(value);
  if (entries.length > CHECKPOINT_MAX_SCOPES) return undefined;
  const scopes: Record<string, number> = {};
  for (const [key, records] of entries) {
    if (
      key.length === 0 ||
      key.length > CHECKPOINT_MAX_KEY_LENGTH ||
      !isValidScopeKey(key) ||
      typeof records !== 'number' ||
      !Number.isSafeInteger(records) ||
      records < 0
    )
      return undefined;
    scopes[key] = records;
  }
  return scopes;
}

/** Pick a stable prefix of audited scopes that fits both writer limits. */
export function boundStartupStreamRepairCheckpointScopes(
  covered: [string, number][],
): Readonly<Record<string, number>> {
  covered.sort(([left], [right]): number => {
    if (left === right) return 0;
    return left < right ? -1 : 1;
  });
  // Budget for the longest valid cutoff so the selected scopes fit either
  // when keeping the old cutoff or advancing it.
  let bytesLeft =
    CHECKPOINT_MAX_BYTES -
    JSON.stringify({ version: 2, cutoff: Number.MAX_SAFE_INTEGER, scopes: {} })
      .length;
  const scopes: Record<string, number> = {};
  for (const [key, count] of covered.slice(0, CHECKPOINT_MAX_SCOPES)) {
    // Valid scope keys contain only unescaped ASCII. Include both quotes,
    // the colon, and a comma (even for the first entry).
    bytesLeft -= key.length + String(count).length + 4;
    if (bytesLeft < 0) break;
    scopes[key] = count;
  }
  return scopes;
}

/**
 * One open, one bounded read and one parse: the job takes the cutoff and the
 * per-scope counts from this single result. Unusable
 * checkpoints force a full audit; observing never creates anything.
 */
export async function readStartupStreamRepairState(
  now: number,
): Promise<StartupStreamRepairCheckpointState | undefined> {
  try {
    const file = await open(
      checkpointPath(),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const info = await file.stat();
      if (
        !info.isFile() ||
        info.size > CHECKPOINT_MAX_BYTES ||
        info.nlink !== 1
      )
        return undefined;
      // Read at most the checked size + 1 bytes (so at most 1 MiB + 1): a
      // file that grew after the size check is not read past the bound and
      // gives no checkpoint.
      const buffer = Buffer.alloc(info.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(
          buffer,
          length,
          buffer.length - length,
          length,
        );
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length !== info.size) return undefined;
      const value: unknown = JSON.parse(buffer.toString('utf8', 0, length));
      if (
        typeof value !== 'object' ||
        value === null ||
        !('version' in value) ||
        (value.version !== 1 && value.version !== 2) ||
        !('cutoff' in value) ||
        typeof value.cutoff !== 'number' ||
        !Number.isSafeInteger(value.cutoff) ||
        value.cutoff < 0 ||
        value.cutoff > now ||
        Object.keys(value).length !== (value.version === 1 ? 2 : 3)
      )
        return undefined;
      if (value.version === 1) return { cutoff: value.cutoff };
      const scopes =
        'scopes' in value ? validScopeCounts(value.scopes) : undefined;
      return scopes ? { cutoff: value.cutoff, scopes } : undefined;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

/** The principals that write the checkpoint (CAN-9909 S4 R1). */
export type StartupStreamRepairCheckpointWriter = 'daemon' | 'electron_main';

/**
 * The checkpoint writer for one principal: each write checks the row before
 * any file effect. With no compiled row Electron main writes and the daemon
 * is refused (`rows`: the compiled table; tests inject).
 */
export function startupStreamRepairCheckpointWriter(
  writer: StartupStreamRepairCheckpointWriter,
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): typeof writeStartupStreamRepairCheckpoint {
  return async (passStartedAt, details) => {
    const decision = evaluateStorageWrite(
      'delegation_startup_stream_repair_checkpoint',
      writer,
      rows,
    );
    if (
      !decision.allowed &&
      (decision.reason !== 'unknown_namespace' || writer !== 'electron_main')
    )
      throw new StorageWriteRefusedError(
        'delegation_startup_stream_repair_checkpoint',
        writer,
        decision.reason,
      );
    return writeStartupStreamRepairCheckpoint(passStartedAt, details);
  };
}

/**
 * Called only after every scope completed; failures must retain the old file.
 * With details it writes version 2: per scope, the version 3 records that
 * the pass audited and covered, and, when
 * `keepCutoff` is set (the zero-count guard), that earlier cutoff instead of
 * a new one. An older build reads version 2 as no checkpoint (a full audit).
 */
function writeStartupStreamRepairCheckpoint(
  passStartedAt: number,
  details?: {
    readonly scopes: Readonly<Record<string, number>>;
    readonly keepCutoff?: number;
  },
): Promise<void> {
  if (!Number.isSafeInteger(passStartedAt) || passStartedAt < 0)
    return Promise.reject(new Error('Invalid stream repair checkpoint time'));
  const cutoff =
    details?.keepCutoff ??
    Math.max(0, passStartedAt - CHECKPOINT_SAFETY_MARGIN_MS);
  if (!Number.isSafeInteger(cutoff) || cutoff < 0)
    return Promise.reject(new Error('Invalid stream repair checkpoint cutoff'));
  if (details && validScopeCounts(details.scopes) === undefined)
    return Promise.reject(new Error('Invalid stream repair checkpoint scopes'));
  const body = JSON.stringify(
    details
      ? { version: 2, cutoff, scopes: details.scopes }
      : { version: 1, cutoff },
  );
  // The reader refuses a file above this bound, so the writer never writes
  // one: the old file stays, and the job counts the pass as failed.
  if (Buffer.byteLength(body, 'utf8') > CHECKPOINT_MAX_BYTES)
    return Promise.reject(new Error('Invalid stream repair checkpoint size'));
  return writeFileAtomically(checkpointPath(), body, {
    encoding: 'utf8',
    mode: 0o600,
    durable: true,
  });
}

interface StreamRepairAuditRecord {
  readonly state: { readonly delegationId: string };
  readonly readMetadata: { readonly lastActivityAt: number };
}

/**
 * Record-local repair flags bypass this audit gate in the broker. A restored
 * or imported old record has a new file mtime even when its activity is old.
 */
export async function shouldAuditTerminalStreamRecord(
  record: StreamRepairAuditRecord,
  directory: string,
  cutoff: number | undefined,
): Promise<boolean> {
  if (cutoff === undefined || record.readMetadata.lastActivityAt >= cutoff)
    return true;
  try {
    const info = await stat(
      join(directory, `${record.state.delegationId}.json`),
    );
    return (
      !info.isFile() || !Number.isFinite(info.mtimeMs) || info.mtimeMs >= cutoff
    );
  } catch {
    // Missing/unreadable metadata is never evidence of convergence.
    return true;
  }
}
