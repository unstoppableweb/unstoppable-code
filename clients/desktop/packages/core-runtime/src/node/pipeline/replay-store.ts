import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  PipelineDefinitionReplayEntry,
  PipelineDefinitionReplayLedger,
  PipelineDefinitionReplayReceipt,
  PipelineDefinitionReplaySaveOptions,
  PipelineDefinitionReplayStore,
  PipelineDefinitionWriteOperation,
} from './core-pipeline-definitions';

/** The replay receipts file under a data root. */
export function pipelineDefinitionReplaysPath(dataRoot: string): string {
  return join(dataRoot, 'pipeline-definition-replays.json');
}

/** Installs `contents` at `file` atomically and durably. */
export type PipelineDefinitionReplayFileWriter = (
  file: string,
  contents: string,
) => Promise<void>;

/**
 * Authenticated verification metadata persisted beside the plaintext replay
 * ledger so an older build rewriting `pipeline-definition-replays.json` cannot
 * strip `checksum` or `pinnedUntilPromoted`, and plaintext edits cannot forge
 * them.
 */
export interface PipelineDefinitionReplaySidecarEntry {
  readonly operation: PipelineDefinitionWriteOperation;
  readonly key: string;
  readonly fingerprint: string;
  readonly receiptKind: 'definition' | 'enablement';
  readonly definitionId: string;
  readonly revision: number;
  readonly checksum: string;
  readonly enabled?: boolean;
  readonly sourceDefinitionId?: string;
  readonly remoteVersion?: string;
  readonly pinnedUntilPromoted?: boolean;
}

/** Identifies one expired `(operation, key)` pair in the replay ledger. */
export interface PipelineDefinitionReplayKeyRef {
  readonly operation: PipelineDefinitionWriteOperation;
  readonly key: string;
}

/** One sidecar snapshot, optionally bound to a JSON ledger commit token. */
export interface PipelineDefinitionReplaySidecarSnapshot {
  readonly commitToken?: string;
  readonly entries: readonly PipelineDefinitionReplaySidecarEntry[];
  /**
   * Newly staged keys that already existed in `expired` prior to this save, so
   * downgrade recovery never mistakes a pre-existing expiry marker for an
   * older-build eviction after a failed JSON write.
   */
  readonly previouslyExpired?: readonly PipelineDefinitionReplayKeyRef[];
  /**
   * Newly staged keys that already existed in the pre-save JSON ledger entries
   * (regardless of receipt identity), so an older build evicting the original
   * receipt into `expired` cannot be mistaken for commit evidence.
   */
  readonly previouslyPresent?: readonly PipelineDefinitionReplayKeyRef[];
  /**
   * Newly staged keys whose version-1 identity already existed in the pre-save
   * JSON ledger (e.g. a legacy checksum-less receipt being upgraded alongside a
   * new receipt), so fallback recovery never mistakes unchanged pre-save JSON
   * for a committed rewrite.
   */
  readonly previouslySameIdentity?: readonly PipelineDefinitionReplayKeyRef[];
}

/**
 * Two-phase sidecar state: `committed` holds the last JSON-committed snapshot,
 * while `pending` stages the next snapshot before `pipeline-definition-replays.json`
 * is replaced so a failed or crashed JSON write never alters committed state.
 */
export interface PipelineDefinitionReplaySidecarState {
  readonly committed: PipelineDefinitionReplaySidecarSnapshot;
  readonly pending?: PipelineDefinitionReplaySidecarSnapshot;
}

/** Host-provided persistence for authenticated replay verification metadata. */
export interface PipelineDefinitionReplaySidecar {
  load(): Promise<PipelineDefinitionReplaySidecarState>;
  save(state: PipelineDefinitionReplaySidecarState): Promise<void>;
  /**
   * Optional pre-write readiness check (e.g. verifying metadata-key
   * availability) run before a workflow write commits.
   */
  prepareWrite?(): Promise<void>;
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
      )
        throw error;
      await delay(wait);
    }
  }
}

/**
 * A portable atomic durable write: a synced sibling file renamed over the
 * target, then its folder flushed through the host's platform flush.
 */
export function createDurableReplayFileWriter(
  flushDirectory: (directoryPath: string) => Promise<unknown>,
): PipelineDefinitionReplayFileWriter {
  return async (file, contents) => {
    const tempPath = join(
      dirname(file),
      `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`,
    );
    let installed = false;
    try {
      const handle = await open(tempPath, 'wx');
      try {
        await handle.writeFile(contents, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await renameWithRetry(tempPath, file);
      installed = true;
    } finally {
      if (!installed) await unlink(tempPath).catch(() => undefined);
    }
    await flushDirectory(dirname(file));
  };
}

const DIGEST = /^[a-f0-9]{64}$/;

class UnreadableLedger extends Error {}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new UnreadableLedger();
  return Object.fromEntries(Object.entries(value));
}

function operationOf(value: unknown): PipelineDefinitionWriteOperation {
  switch (value) {
    case 'core.pipeline.definition.upsert':
    case 'core.pipeline.definition.delete':
    case 'core.pipeline.definition.duplicate':
    case 'core.pipeline.definition.setEnabled':
    case 'core.pipeline.definition.import':
    case 'core.pipeline.definition.remote.set':
    case 'core.pipeline.definition.remote.clear':
      return value;
    default:
      throw new UnreadableLedger();
  }
}

function digest(value: unknown): string {
  if (typeof value !== 'string' || !DIGEST.test(value))
    throw new UnreadableLedger();
  return value;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 512)
    throw new UnreadableLedger();
  return value;
}

/** What an intent names: a kind and an id, such as `definition:<id>`. */
function target(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 1_024)
    throw new UnreadableLedger();
  return value;
}

function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new UnreadableLedger();
  return value;
}

function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new UnreadableLedger();
  return value;
}

function remoteVersionOf(value: unknown): string {
  if (typeof value !== 'string' || value.length > 256)
    throw new UnreadableLedger();
  return value;
}

function optional<T>(
  value: unknown,
  parse: (value: unknown) => T,
): T | undefined {
  return value === undefined ? undefined : parse(value);
}

/**
 * Parses verification metadata separately from receipt identity so a malformed
 * `checksum` never quarantines the entire ledger and allows a committed write
 * to run a second time.
 */
function parseOptionalChecksum(value: unknown): {
  readonly checksum?: string;
  readonly malformed: boolean;
} {
  if (value === undefined) return { malformed: false };
  if (typeof value === 'string' && value.length >= 1 && value.length <= 512)
    return { checksum: value, malformed: false };
  return { malformed: true };
}

function parseOptionalCommitToken(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length >= 1 && value.length <= 128)
    return value;
  return undefined;
}

function receiptOf(value: unknown): {
  readonly receipt: PipelineDefinitionReplayReceipt;
  readonly malformedChecksum: boolean;
} {
  const receipt = record(value);
  switch (receipt.kind) {
    case 'definition': {
      const { checksum, malformed } = parseOptionalChecksum(receipt.checksum);
      const enabled = optional(receipt.enabled, boolean);
      const sourceDefinitionId = optional(receipt.sourceDefinitionId, id);
      const remoteVersion = optional(receipt.remoteVersion, remoteVersionOf);
      return {
        receipt: {
          kind: 'definition',
          definitionId: id(receipt.definitionId),
          revision: revision(receipt.revision),
          ...(checksum === undefined ? {} : { checksum }),
          ...(enabled === undefined ? {} : { enabled }),
          ...(sourceDefinitionId === undefined ? {} : { sourceDefinitionId }),
          ...(remoteVersion === undefined ? {} : { remoteVersion }),
        },
        malformedChecksum: malformed,
      };
    }
    case 'enablement': {
      const { checksum, malformed } = parseOptionalChecksum(receipt.checksum);
      const sourceDefinitionId = optional(receipt.sourceDefinitionId, id);
      const remoteVersion = optional(receipt.remoteVersion, remoteVersionOf);
      return {
        receipt: {
          kind: 'enablement',
          definitionId: id(receipt.definitionId),
          revision: revision(receipt.revision),
          enabled: boolean(receipt.enabled),
          ...(checksum === undefined ? {} : { checksum }),
          ...(sourceDefinitionId === undefined ? {} : { sourceDefinitionId }),
          ...(remoteVersion === undefined ? {} : { remoteVersion }),
        },
        malformedChecksum: malformed,
      };
    }
    case 'result':
      return {
        receipt: { kind: 'result', result: record(receipt.result) },
        malformedChecksum: false,
      };
    case 'intent': {
      if (!Array.isArray(receipt.targets)) throw new UnreadableLedger();
      return {
        receipt: {
          kind: 'intent',
          targets: receipt.targets.map(target),
          before: record(receipt.before),
        },
        malformedChecksum: false,
      };
    }
    case 'superseded':
      return { receipt: { kind: 'superseded' }, malformedChecksum: false };
    default:
      throw new UnreadableLedger();
  }
}

function sidecarMapKey(
  operation: PipelineDefinitionWriteOperation,
  key: string,
): string {
  return `${operation}\0${key}`;
}

function entriesOf(value: unknown): {
  readonly entries: PipelineDefinitionReplayEntry[];
  readonly malformedChecksumKeys: Set<string>;
} {
  if (!Array.isArray(value)) throw new UnreadableLedger();
  const malformedChecksumKeys = new Set<string>();
  const entries = value.map((item: unknown): PipelineDefinitionReplayEntry => {
    const entry = record(item);
    const operation = operationOf(entry.operation);
    const key = digest(entry.key);
    const fingerprint = digest(entry.fingerprint);
    const parsedReceipt = receiptOf(entry.receipt);
    if (parsedReceipt.malformedChecksum)
      malformedChecksumKeys.add(sidecarMapKey(operation, key));
    return {
      operation,
      key,
      fingerprint,
      receipt: parsedReceipt.receipt,
      ...(entry.pinnedUntilPromoted === true
        ? { pinnedUntilPromoted: true }
        : {}),
    };
  });
  return { entries, malformedChecksumKeys };
}

function expiredOf(value: unknown): PipelineDefinitionReplayLedger['expired'] {
  if (!Array.isArray(value)) throw new UnreadableLedger();
  return value.map((item: unknown) => {
    const entry = record(item);
    return { operation: operationOf(entry.operation), key: digest(entry.key) };
  });
}

interface ParsedLedgerFile {
  readonly ledger: PipelineDefinitionReplayLedger;
  readonly sidecarCommitToken?: string;
  readonly malformedChecksumKeys: ReadonlySet<string>;
}

/** Version 1 of the receipts file; anything else is unreadable. */
function parseLedger(text: string): ParsedLedgerFile {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new UnreadableLedger();
  }
  const ledger = record(value);
  if (ledger.version !== 1) throw new UnreadableLedger();
  const { entries, malformedChecksumKeys } = entriesOf(ledger.entries);
  const sidecarCommitToken = parseOptionalCommitToken(
    ledger.sidecarCommitToken,
  );
  return {
    ledger: {
      entries,
      expired: expiredOf(ledger.expired),
    },
    ...(sidecarCommitToken === undefined ? {} : { sidecarCommitToken }),
    malformedChecksumKeys,
  };
}

function extractSidecarEntries(
  ledger: PipelineDefinitionReplayLedger,
): PipelineDefinitionReplaySidecarEntry[] {
  const result: PipelineDefinitionReplaySidecarEntry[] = [];
  for (const entry of ledger.entries) {
    if (
      (entry.receipt.kind !== 'definition' &&
        entry.receipt.kind !== 'enablement') ||
      entry.receipt.checksum === undefined
    )
      continue;
    result.push({
      operation: entry.operation,
      key: entry.key,
      fingerprint: entry.fingerprint,
      receiptKind: entry.receipt.kind,
      definitionId: entry.receipt.definitionId,
      revision: entry.receipt.revision,
      checksum: entry.receipt.checksum,
      ...(entry.receipt.enabled === undefined
        ? {}
        : { enabled: entry.receipt.enabled }),
      ...(entry.receipt.sourceDefinitionId === undefined
        ? {}
        : { sourceDefinitionId: entry.receipt.sourceDefinitionId }),
      ...(entry.receipt.remoteVersion === undefined
        ? {}
        : { remoteVersion: entry.receipt.remoteVersion }),
      ...(entry.pinnedUntilPromoted === true
        ? { pinnedUntilPromoted: true }
        : {}),
    });
  }
  return result;
}

function stripVerification(
  entry: PipelineDefinitionReplayEntry,
): PipelineDefinitionReplayEntry {
  const receipt = entry.receipt;
  if (receipt.kind === 'definition') {
    const stripped: PipelineDefinitionReplayReceipt = {
      kind: 'definition',
      definitionId: receipt.definitionId,
      revision: receipt.revision,
      ...(receipt.enabled === undefined ? {} : { enabled: receipt.enabled }),
      ...(receipt.sourceDefinitionId === undefined
        ? {}
        : { sourceDefinitionId: receipt.sourceDefinitionId }),
      ...(receipt.remoteVersion === undefined
        ? {}
        : { remoteVersion: receipt.remoteVersion }),
    };
    return {
      operation: entry.operation,
      key: entry.key,
      fingerprint: entry.fingerprint,
      receipt: stripped,
    };
  }
  if (receipt.kind === 'enablement') {
    const stripped: PipelineDefinitionReplayReceipt = {
      kind: 'enablement',
      definitionId: receipt.definitionId,
      revision: receipt.revision,
      enabled: receipt.enabled,
      ...(receipt.sourceDefinitionId === undefined
        ? {}
        : { sourceDefinitionId: receipt.sourceDefinitionId }),
      ...(receipt.remoteVersion === undefined
        ? {}
        : { remoteVersion: receipt.remoteVersion }),
    };
    return {
      operation: entry.operation,
      key: entry.key,
      fingerprint: entry.fingerprint,
      receipt: stripped,
    };
  }
  return entry;
}

function entryFromPinnedSidecar(
  sidecar: PipelineDefinitionReplaySidecarEntry,
): PipelineDefinitionReplayEntry | undefined {
  let receipt: PipelineDefinitionReplayReceipt;
  if (sidecar.receiptKind === 'definition') {
    receipt = {
      kind: 'definition',
      definitionId: sidecar.definitionId,
      revision: sidecar.revision,
      checksum: sidecar.checksum,
      ...(sidecar.enabled === undefined ? {} : { enabled: sidecar.enabled }),
      ...(sidecar.sourceDefinitionId === undefined
        ? {}
        : { sourceDefinitionId: sidecar.sourceDefinitionId }),
      ...(sidecar.remoteVersion === undefined
        ? {}
        : { remoteVersion: sidecar.remoteVersion }),
    };
  } else {
    const enabled = sidecar.enabled;
    if (enabled === undefined) return undefined;
    receipt = {
      kind: 'enablement',
      definitionId: sidecar.definitionId,
      revision: sidecar.revision,
      enabled,
      checksum: sidecar.checksum,
      ...(sidecar.sourceDefinitionId === undefined
        ? {}
        : { sourceDefinitionId: sidecar.sourceDefinitionId }),
      ...(sidecar.remoteVersion === undefined
        ? {}
        : { remoteVersion: sidecar.remoteVersion }),
    };
  }
  return {
    operation: sidecar.operation,
    key: sidecar.key,
    fingerprint: sidecar.fingerprint,
    receipt,
    pinnedUntilPromoted: true,
  };
}

function compatibleReceiptKind(
  sidecarKind: 'definition' | 'enablement',
  ledgerKind: 'definition' | 'enablement',
): boolean {
  return (
    sidecarKind === ledgerKind ||
    (sidecarKind === 'enablement' && ledgerKind === 'definition')
  );
}

function sameVersion1Identity(
  entry: PipelineDefinitionReplayEntry,
  sidecar: PipelineDefinitionReplaySidecarEntry,
): boolean {
  const receipt = entry.receipt;
  if (receipt.kind !== 'definition' && receipt.kind !== 'enablement')
    return false;
  return (
    entry.operation === sidecar.operation &&
    entry.key === sidecar.key &&
    entry.fingerprint === sidecar.fingerprint &&
    compatibleReceiptKind(sidecar.receiptKind, receipt.kind) &&
    receipt.definitionId === sidecar.definitionId &&
    receipt.revision === sidecar.revision &&
    receipt.enabled === sidecar.enabled
  );
}

function sameSidecarIdentity(
  left: PipelineDefinitionReplaySidecarEntry,
  right: PipelineDefinitionReplaySidecarEntry,
): boolean {
  return (
    left.operation === right.operation &&
    left.key === right.key &&
    left.fingerprint === right.fingerprint &&
    left.receiptKind === right.receiptKind &&
    left.definitionId === right.definitionId &&
    left.revision === right.revision &&
    left.enabled === right.enabled
  );
}

function version1ReceiptEqual(
  left: PipelineDefinitionReplayReceipt,
  right: PipelineDefinitionReplayReceipt,
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'result' && right.kind === 'result')
    return JSON.stringify(left.result) === JSON.stringify(right.result);
  if (left.kind === 'definition' && right.kind === 'definition')
    return (
      left.definitionId === right.definitionId &&
      left.revision === right.revision &&
      left.enabled === right.enabled &&
      left.sourceDefinitionId === right.sourceDefinitionId &&
      left.remoteVersion === right.remoteVersion
    );
  if (left.kind === 'enablement' && right.kind === 'enablement')
    return (
      left.definitionId === right.definitionId &&
      left.revision === right.revision &&
      left.enabled === right.enabled &&
      left.sourceDefinitionId === right.sourceDefinitionId &&
      left.remoteVersion === right.remoteVersion
    );
  return false;
}

/**
 * Whether two ledgers have the same version-1 projection (same set of entry
 * identities and expired keys). When true, a save changes only sidecar
 * verification metadata (such as promotion pins) and can commit the sidecar
 * directly after the JSON write with no pending snapshot.
 */
function version1ProjectionEqual(
  left: PipelineDefinitionReplayLedger,
  right: PipelineDefinitionReplayLedger,
): boolean {
  if (
    left.entries.length !== right.entries.length ||
    left.expired.length !== right.expired.length
  )
    return false;
  const leftEntries = new Map<string, PipelineDefinitionReplayEntry>();
  for (const entry of left.entries)
    leftEntries.set(sidecarMapKey(entry.operation, entry.key), entry);
  for (const entry of right.entries) {
    const prior = leftEntries.get(sidecarMapKey(entry.operation, entry.key));
    if (
      !prior ||
      prior.fingerprint !== entry.fingerprint ||
      !version1ReceiptEqual(prior.receipt, entry.receipt)
    )
      return false;
  }
  const leftExpired = new Set<string>();
  for (const item of left.expired)
    leftExpired.add(sidecarMapKey(item.operation, item.key));
  for (const item of right.expired) {
    if (!leftExpired.has(sidecarMapKey(item.operation, item.key))) return false;
  }
  return true;
}

function isRemovalOrMetadataOnly(
  committed: readonly PipelineDefinitionReplaySidecarEntry[],
  next: readonly PipelineDefinitionReplaySidecarEntry[],
): boolean {
  const committedByKey = new Map<
    string,
    PipelineDefinitionReplaySidecarEntry
  >();
  for (const entry of committed)
    committedByKey.set(sidecarMapKey(entry.operation, entry.key), entry);
  for (const entry of next) {
    const prior = committedByKey.get(sidecarMapKey(entry.operation, entry.key));
    if (
      prior === undefined ||
      !sameSidecarIdentity(prior, entry) ||
      prior.checksum !== entry.checksum
    )
      return false;
  }
  return true;
}

function sidecarEntriesEqual(
  left: readonly PipelineDefinitionReplaySidecarEntry[],
  right: readonly PipelineDefinitionReplaySidecarEntry[],
): boolean {
  if (left.length !== right.length) return false;
  const leftByKey = new Map<string, PipelineDefinitionReplaySidecarEntry>();
  for (const entry of left)
    leftByKey.set(sidecarMapKey(entry.operation, entry.key), entry);
  for (const entry of right) {
    const prior = leftByKey.get(sidecarMapKey(entry.operation, entry.key));
    if (
      prior === undefined ||
      !sameSidecarIdentity(prior, entry) ||
      prior.checksum !== entry.checksum ||
      prior.sourceDefinitionId !== entry.sourceDefinitionId ||
      prior.remoteVersion !== entry.remoteVersion ||
      prior.pinnedUntilPromoted !== entry.pinnedUntilPromoted
    )
      return false;
  }
  return true;
}

/**
 * When a crash happens after the JSON commit and an older build rewrites
 * `pipeline-definition-replays.json` in version-1 format before this build
 * reloads, `sidecarCommitToken` is stripped, but every newly added or updated
 * receipt's version-1 identity (or its freshly added key in `expired`) survives
 * in the rewritten ledger and proves `pending` committed.
 */
function pendingCommittedInVersion1Ledger(
  ledger: PipelineDefinitionReplayLedger,
  committed: PipelineDefinitionReplaySidecarSnapshot,
  pending: PipelineDefinitionReplaySidecarSnapshot,
): boolean {
  const committedByKey = new Map<
    string,
    PipelineDefinitionReplaySidecarEntry
  >();
  for (const entry of committed.entries)
    committedByKey.set(sidecarMapKey(entry.operation, entry.key), entry);

  const ledgerByKey = new Map<string, PipelineDefinitionReplayEntry>();
  for (const entry of ledger.entries)
    ledgerByKey.set(sidecarMapKey(entry.operation, entry.key), entry);

  const expiredKeys = new Set<string>();
  for (const item of ledger.expired)
    expiredKeys.add(sidecarMapKey(item.operation, item.key));

  const previouslyExpiredKeys = new Set<string>();
  for (const item of pending.previouslyExpired ?? [])
    previouslyExpiredKeys.add(sidecarMapKey(item.operation, item.key));

  const previouslyPresentKeys = new Set<string>();
  for (const item of pending.previouslyPresent ?? [])
    previouslyPresentKeys.add(sidecarMapKey(item.operation, item.key));

  const previouslySameIdentityKeys = new Set<string>();
  for (const item of pending.previouslySameIdentity ?? [])
    previouslySameIdentityKeys.add(sidecarMapKey(item.operation, item.key));

  for (const candidate of pending.entries) {
    const mapKey = sidecarMapKey(candidate.operation, candidate.key);
    const prior = committedByKey.get(mapKey);
    if (prior !== undefined && sameSidecarIdentity(prior, candidate)) continue;
    const ledgerEntry = ledgerByKey.get(mapKey);
    if (
      ledgerEntry !== undefined &&
      !previouslySameIdentityKeys.has(mapKey) &&
      sameVersion1Identity(ledgerEntry, candidate)
    )
      return true;
    if (
      prior === undefined &&
      !previouslyExpiredKeys.has(mapKey) &&
      !previouslyPresentKeys.has(mapKey) &&
      expiredKeys.has(mapKey)
    )
      return true;
  }
  return false;
}

function resolveActiveSidecarSnapshot(
  state: PipelineDefinitionReplaySidecarState,
  ledgerCommitToken: string | undefined,
  ledger: PipelineDefinitionReplayLedger | undefined,
): PipelineDefinitionReplaySidecarSnapshot {
  if (state.pending === undefined) return state.committed;
  if (ledgerCommitToken !== undefined) {
    return state.pending.commitToken === ledgerCommitToken
      ? state.pending
      : state.committed;
  }
  if (
    ledger !== undefined &&
    pendingCommittedInVersion1Ledger(ledger, state.committed, state.pending)
  )
    return state.pending;
  return state.committed;
}

function stripPendingMetadata(
  snapshot: PipelineDefinitionReplaySidecarSnapshot,
): PipelineDefinitionReplaySidecarSnapshot {
  return {
    ...(snapshot.commitToken === undefined
      ? {}
      : { commitToken: snapshot.commitToken }),
    entries: snapshot.entries,
  };
}

function reconcileWithSidecar(
  ledger: PipelineDefinitionReplayLedger,
  sidecarEntries: readonly PipelineDefinitionReplaySidecarEntry[],
  malformedChecksumKeys: ReadonlySet<string>,
): PipelineDefinitionReplayLedger {
  const byKey = new Map<string, PipelineDefinitionReplaySidecarEntry>();
  for (const sidecar of sidecarEntries)
    byKey.set(sidecarMapKey(sidecar.operation, sidecar.key), sidecar);

  const seenInLedger = new Set<string>();
  const livePinnedKeys = new Set<string>();

  const entries = ledger.entries.map((entry): PipelineDefinitionReplayEntry => {
    const mapKey = sidecarMapKey(entry.operation, entry.key);
    seenInLedger.add(mapKey);
    const receipt = entry.receipt;
    if (receipt.kind !== 'definition' && receipt.kind !== 'enablement')
      return entry;
    if (malformedChecksumKeys.has(mapKey)) return stripVerification(entry);
    const sidecar = byKey.get(mapKey);
    if (
      !sidecar ||
      sidecar.fingerprint !== entry.fingerprint ||
      !compatibleReceiptKind(sidecar.receiptKind, receipt.kind) ||
      sidecar.definitionId !== receipt.definitionId ||
      sidecar.revision !== receipt.revision ||
      sidecar.enabled !== receipt.enabled ||
      (receipt.checksum !== undefined &&
        receipt.checksum !== sidecar.checksum) ||
      (sidecar.sourceDefinitionId !== undefined &&
        receipt.sourceDefinitionId !== undefined &&
        receipt.sourceDefinitionId !== sidecar.sourceDefinitionId) ||
      (sidecar.remoteVersion !== undefined &&
        receipt.remoteVersion !== undefined &&
        receipt.remoteVersion !== sidecar.remoteVersion)
    )
      return stripVerification(entry);

    const sourceDefinitionId =
      receipt.sourceDefinitionId ?? sidecar.sourceDefinitionId;
    const remoteVersion = receipt.remoteVersion ?? sidecar.remoteVersion;
    const reconciledReceipt: PipelineDefinitionReplayReceipt =
      receipt.kind === 'definition'
        ? {
            kind: 'definition',
            definitionId: receipt.definitionId,
            revision: receipt.revision,
            checksum: sidecar.checksum,
            ...(receipt.enabled === undefined
              ? {}
              : { enabled: receipt.enabled }),
            ...(sourceDefinitionId === undefined ? {} : { sourceDefinitionId }),
            ...(remoteVersion === undefined ? {} : { remoteVersion }),
          }
        : {
            kind: 'enablement',
            definitionId: receipt.definitionId,
            revision: receipt.revision,
            enabled: receipt.enabled,
            checksum: sidecar.checksum,
            ...(sourceDefinitionId === undefined ? {} : { sourceDefinitionId }),
            ...(remoteVersion === undefined ? {} : { remoteVersion }),
          };
    if (sidecar.pinnedUntilPromoted === true) livePinnedKeys.add(mapKey);
    return {
      operation: entry.operation,
      key: entry.key,
      fingerprint: entry.fingerprint,
      receipt: reconciledReceipt,
      ...(sidecar.pinnedUntilPromoted === true
        ? { pinnedUntilPromoted: true }
        : {}),
    };
  });

  // Restore authenticated pinned receipts evicted from the plaintext ledger by
  // an older build and clear their matching expiry markers.
  for (const sidecar of sidecarEntries) {
    if (sidecar.pinnedUntilPromoted !== true) continue;
    const mapKey = sidecarMapKey(sidecar.operation, sidecar.key);
    if (seenInLedger.has(mapKey)) continue;
    const restored = entryFromPinnedSidecar(sidecar);
    if (!restored) continue;
    entries.push(restored);
    livePinnedKeys.add(mapKey);
  }

  const expired =
    livePinnedKeys.size === 0
      ? ledger.expired
      : ledger.expired.filter(
          (item) =>
            !livePinnedKeys.has(sidecarMapKey(item.operation, item.key)),
        );

  return { entries, expired };
}

export interface PipelineDefinitionReplayStoreOptions {
  /** The receipts file, read at each load and save. */
  readonly filePath: () => string;
  /** The host's atomic durable write. */
  readonly write: PipelineDefinitionReplayFileWriter;
  /**
   * Rejects before any byte is written when this host may not write the
   * receipts (CAN-7690): their row's owner record names another owner.
   */
  readonly assertWritable?: () => Promise<void>;
  /**
   * Optional authenticated sidecar storing verification metadata (`checksum`,
   * `pinnedUntilPromoted`) across older-build plaintext rewrites.
   */
  readonly sidecar?: PipelineDefinitionReplaySidecar;
}

async function readExistingLedgerFile(
  file: string,
): Promise<ParsedLedgerFile | undefined> {
  try {
    return parseLedger(await readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * The definition write receipts a host keeps so an idempotency key replays
 * after a restart (CAN-5368). A missing file is an empty ledger. One that
 * does not parse as version 1 is kept beside it as `.unreadable` and the
 * ledger starts empty, so saving never stops working; only keys sent before
 * then lose their replay. A read that fails for another reason, such as
 * EACCES, EISDIR or EMFILE, rejects the load and leaves the file in place.
 * It takes no lock: only one host may write the file at a time.
 */
export function createPipelineDefinitionReplayStore(
  options: PipelineDefinitionReplayStoreOptions,
): PipelineDefinitionReplayStore {
  let committedSidecar: PipelineDefinitionReplaySidecarSnapshot | undefined;
  let committedSidecarFile: string | undefined;
  let committedLedger: PipelineDefinitionReplayLedger | undefined;
  let knownExpiredKeys = new Set<string>();

  return {
    prepareWrite: async (
      operation: PipelineDefinitionWriteOperation,
    ): Promise<void> => {
      await options.assertWritable?.();
      if (
        operation === 'core.pipeline.definition.upsert' ||
        operation === 'core.pipeline.definition.duplicate' ||
        operation === 'core.pipeline.definition.import'
      ) {
        await options.sidecar?.prepareWrite?.();
      }
    },
    load: async (): Promise<PipelineDefinitionReplayLedger> => {
      try {
        const file = options.filePath();
        let parsed: ParsedLedgerFile | undefined;
        if (existsSync(file)) {
          try {
            parsed = parseLedger(readFileSync(file, 'utf8'));
          } catch (error) {
            if (!(error instanceof UnreadableLedger)) throw error;
            // Setting the file aside writes the row, so it is checked too.
            await options.assertWritable?.();
            renameSync(file, `${file}.unreadable`);
          }
        }
        const ledger = parsed?.ledger ?? { entries: [], expired: [] };
        if (!options.sidecar) return ledger;
        const sidecarState = await options.sidecar.load();
        const active = stripPendingMetadata(
          resolveActiveSidecarSnapshot(
            sidecarState,
            parsed?.sidecarCommitToken,
            parsed?.ledger,
          ),
        );
        committedSidecar = active;
        committedSidecarFile = file;
        committedLedger = parsed?.ledger;
        const reconciled = reconcileWithSidecar(
          ledger,
          active.entries,
          parsed?.malformedChecksumKeys ?? new Set(),
        );
        knownExpiredKeys = new Set(
          reconciled.expired.map((item) =>
            sidecarMapKey(item.operation, item.key),
          ),
        );
        if (sidecarState.pending !== undefined) {
          const writable = options.assertWritable
            ? await options.assertWritable().then(
                () => true,
                () => false,
              )
            : true;
          if (writable)
            await options.sidecar
              .save({ committed: active })
              .catch(() => undefined);
        }
        return reconciled;
      } catch (error) {
        throw error instanceof Error ? error : new Error(String(error));
      }
    },
    save: async (
      ledger,
      saveOptions?: PipelineDefinitionReplaySaveOptions,
    ): Promise<void> => {
      await options.assertWritable?.();
      const file = options.filePath();
      const directory = dirname(file);
      try {
        mkdirSync(directory, { recursive: true });
      } catch (error) {
        // Logged as the desktop's ensureDir did; the write then fails.
        // eslint-disable-next-line no-console
        console.error(
          `[pipelines] Failed to create directory ${directory}:`,
          error,
        );
      }
      if (!options.sidecar) {
        await options.write(
          file,
          `${JSON.stringify({ version: 1, ...ledger })}\n`,
        );
        return;
      }

      if (committedSidecar === undefined || committedSidecarFile !== file) {
        const existing = await readExistingLedgerFile(file);
        const loaded = await options.sidecar.load();
        committedSidecar = stripPendingMetadata(
          resolveActiveSidecarSnapshot(
            loaded,
            existing?.sidecarCommitToken,
            existing?.ledger,
          ),
        );
        committedSidecarFile = file;
        committedLedger = existing?.ledger;
        knownExpiredKeys = new Set(
          (existing?.ledger.expired ?? []).map((item) =>
            sidecarMapKey(item.operation, item.key),
          ),
        );
      }

      const nextEntries = extractSidecarEntries(ledger);
      if (
        nextEntries.length === 0 &&
        committedSidecar.entries.length === 0 &&
        committedSidecar.commitToken === undefined
      ) {
        await options.write(
          file,
          `${JSON.stringify({ version: 1, ...ledger })}\n`,
        );
        committedLedger = ledger;
        knownExpiredKeys = new Set(
          ledger.expired.map((item) => sidecarMapKey(item.operation, item.key)),
        );
        return;
      }

      const committedByKey = new Map<
        string,
        PipelineDefinitionReplaySidecarEntry
      >();
      for (const entry of committedSidecar.entries)
        committedByKey.set(sidecarMapKey(entry.operation, entry.key), entry);
      const preSaveEntriesByKey = new Map<
        string,
        PipelineDefinitionReplayEntry
      >();
      for (const entry of committedLedger?.entries ?? [])
        preSaveEntriesByKey.set(
          sidecarMapKey(entry.operation, entry.key),
          entry,
        );
      const hasPreexistingKeyUpdate = nextEntries.some((entry) => {
        const mapKey = sidecarMapKey(entry.operation, entry.key);
        const prior = committedByKey.get(mapKey);
        if (prior !== undefined && sameSidecarIdentity(prior, entry))
          return false;
        return knownExpiredKeys.has(mapKey) || preSaveEntriesByKey.has(mapKey);
      });

      if (
        committedLedger !== undefined &&
        (version1ProjectionEqual(committedLedger, ledger) ||
          isRemovalOrMetadataOnly(committedSidecar.entries, nextEntries) ||
          (!saveOptions?.persistFallbackMarkerOnSidecarFailure &&
            hasPreexistingKeyUpdate))
      ) {
        // Removal-only, metadata-only, or preexisting-key recovery updates
        // (e.g. unpinning, upgrading a legacy receipt, or reviving an expired
        // key with a recovered pin): never stage a pending sidecar snapshot
        // that an older build's eviction could make ambiguous. Write JSON
        // first while preserving the prior sidecarCommitToken, then replace
        // the committed sidecar atomically (rolling JSON back and throwing if
        // sidecar persistence fails). Once this save resolves, the committed
        // sidecar survives any older-build rewrite or re-eviction.
        const preservedToken = committedSidecar.commitToken;
        const previousLedger = committedLedger;
        await options.write(
          file,
          `${JSON.stringify({
            version: 1,
            ...(preservedToken === undefined
              ? {}
              : { sidecarCommitToken: preservedToken }),
            ...ledger,
          })}\n`,
        );
        if (!sidecarEntriesEqual(committedSidecar.entries, nextEntries)) {
          const nextCommitted: PipelineDefinitionReplaySidecarSnapshot = {
            ...(preservedToken === undefined
              ? {}
              : { commitToken: preservedToken }),
            entries: nextEntries,
          };
          try {
            await options.sidecar.save({ committed: nextCommitted });
          } catch (sidecarError) {
            await options
              .write(
                file,
                `${JSON.stringify({
                  version: 1,
                  ...(preservedToken === undefined
                    ? {}
                    : { sidecarCommitToken: preservedToken }),
                  ...previousLedger,
                })}\n`,
              )
              .catch((): void => undefined);
            throw sidecarError;
          }
          committedSidecar = nextCommitted;
        }
        committedLedger = ledger;
        knownExpiredKeys = new Set(
          ledger.expired.map((item) => sidecarMapKey(item.operation, item.key)),
        );
        return;
      }

      const commitToken = randomUUID();

      const previouslyExpired: PipelineDefinitionReplayKeyRef[] = [];
      const previouslyPresent: PipelineDefinitionReplayKeyRef[] = [];
      const previouslySameIdentity: PipelineDefinitionReplayKeyRef[] = [];
      for (const entry of nextEntries) {
        const mapKey = sidecarMapKey(entry.operation, entry.key);
        if (knownExpiredKeys.has(mapKey))
          previouslyExpired.push({
            operation: entry.operation,
            key: entry.key,
          });
        const preSave = preSaveEntriesByKey.get(mapKey);
        if (preSave !== undefined) {
          previouslyPresent.push({
            operation: entry.operation,
            key: entry.key,
          });
          if (sameVersion1Identity(preSave, entry))
            previouslySameIdentity.push({
              operation: entry.operation,
              key: entry.key,
            });
        }
      }

      const pending: PipelineDefinitionReplaySidecarSnapshot = {
        commitToken,
        entries: nextEntries,
        ...(previouslyExpired.length === 0 ? {} : { previouslyExpired }),
        ...(previouslyPresent.length === 0 ? {} : { previouslyPresent }),
        ...(previouslySameIdentity.length === 0
          ? {}
          : { previouslySameIdentity }),
      };
      try {
        await options.sidecar.save({
          committed: committedSidecar,
          pending,
        });
      } catch (sidecarError) {
        if (saveOptions?.persistFallbackMarkerOnSidecarFailure) {
          const fallbackLedger: PipelineDefinitionReplayLedger = {
            entries: ledger.entries.map((entry) => {
              const existing = committedByKey.get(
                sidecarMapKey(entry.operation, entry.key),
              );
              return existing && sameVersion1Identity(entry, existing)
                ? entry
                : stripVerification(entry);
            }),
            expired: ledger.expired,
          };
          await options
            .write(
              file,
              `${JSON.stringify({
                version: 1,
                ...(committedSidecar.commitToken === undefined
                  ? {}
                  : { sidecarCommitToken: committedSidecar.commitToken }),
                ...fallbackLedger,
              })}\n`,
            )
            .then((): void => {
              committedLedger = fallbackLedger;
              knownExpiredKeys = new Set(
                fallbackLedger.expired.map((item) =>
                  sidecarMapKey(item.operation, item.key),
                ),
              );
            })
            .catch((): void => undefined);
        }
        throw sidecarError;
      }
      try {
        await options.write(
          file,
          `${JSON.stringify({ version: 1, sidecarCommitToken: commitToken, ...ledger })}\n`,
        );
      } catch (error) {
        await options.sidecar
          .save({ committed: committedSidecar })
          .catch(() => undefined);
        throw error;
      }
      committedSidecar = stripPendingMetadata(pending);
      committedLedger = ledger;
      knownExpiredKeys = new Set(
        ledger.expired.map((item) => sidecarMapKey(item.operation, item.key)),
      );
      try {
        await options.sidecar.save({ committed: committedSidecar });
      } catch {
        await options.sidecar
          .save({ committed: committedSidecar })
          .catch(() => undefined);
      }
    },
  };
}
