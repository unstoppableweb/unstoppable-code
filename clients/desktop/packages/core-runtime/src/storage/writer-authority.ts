import type { PlatformOperatingSystem } from '../platform/platform-services';

export const LEGACY_STORAGE_WRITERS = [
  'electron_main',
  'desktop_cli',
  'renderer',
  'utility_process',
  'provider_native',
] as const;
export const STORAGE_WRITER_PRINCIPALS = [
  ...LEGACY_STORAGE_WRITERS,
  'daemon',
] as const;

export type LegacyStorageWriter = (typeof LEGACY_STORAGE_WRITERS)[number];
export type StorageWriterPrincipal = (typeof STORAGE_WRITER_PRINCIPALS)[number];
export type StorageTransitionOwner =
  | 'legacy'
  | 'daemon'
  | 'offline'
  | 'interface-local';
export type StorageBackupPolicy = 'none' | 'required_before_flip';
export type StorageBackupShape = 'namespace_backup' | 'owner_flip';
export type StorageSchemaVersion = number | 'none';
export const STORAGE_PLATFORMS = ['darwin', 'linux', 'win32'] as const;
export type StoragePlatform = (typeof STORAGE_PLATFORMS)[number];
/**
 * The evaluating host's own OS, from its PlatformServices or core-platform's
 * `hostOperatingSystem()`, never a caller's claim; `null` when unsupported
 * (CAN-7524). Only a row with `legacyPlatforms` reads it.
 */
export type StorageHostPlatform = PlatformOperatingSystem | null;

export interface StorageOwnershipRow<Id extends string = string> {
  readonly id: Id;
  readonly transitionOwner: StorageTransitionOwner;
  readonly currentWriters: readonly StorageWriterPrincipal[];
  readonly schemaVersion: StorageSchemaVersion;
  readonly backupPolicy: StorageBackupPolicy;
  readonly workPackage?: string;
  readonly backupShape?: StorageBackupShape;
  readonly plane?: 'core' | 'worker';
  /**
   * The only source modules that may write the row (abbreviated as in the
   * manifest). Enforced by the ownership census, the admitted-writers lint
   * and, for writes through the shared writer, `evaluateAdmittedWriter`.
   */
  readonly admittedWriters?: readonly string[];
  /**
   * Platforms where a daemon-owned row is still written as a legacy one, by
   * its `currentWriters` and never the daemon, so each platform has one
   * writer (CAN-7524).
   */
  readonly legacyPlatforms?: readonly StoragePlatform[];
  /**
   * On `legacyPlatforms`, the only source modules that may write the row, in
   * place of `admittedWriters`, so each platform admits one writer
   * (CAN-7524).
   */
  readonly legacyWriters?: readonly string[];
  /**
   * TRANSITIONAL (CAN-9910 O3a, Ruling 23:11): legacy principals that still
   * write a daemon-owned row beside the daemon, under the row's shared
   * writer lock. The daemon stays the row's one owner. Honored only for
   * {@link TRANSITIONAL_WRITER_NAMESPACES}; O3b removes the entry before
   * 2026-12-24, and this field with it when no row uses it.
   */
  readonly transitionalWriters?: readonly LegacyStorageWriter[];
  /** CAN-9910 opt-in: the listed daemon writes this legacy row as an admitted writer. */
  readonly daemonAdmitted?: true;
}

/**
 * TRANSITIONAL: the only rows whose `transitionalWriters` are honored (the
 * census refuses the key on any other row), the rows of the census's
 * TRANSITIONAL_WRITER_TABLE (ownership-validate.mjs), each removed by its
 * follow-up before its deadline: O3b (CAN-9910) for pipeline_local_metadata,
 * before 2026-12-24. chat_history_legacy left the table with Path 2
 * (CAN-6995): the row stays Electron main's, so main writes it as a current
 * writer, not a transitional one.
 */
export const TRANSITIONAL_WRITER_NAMESPACES: readonly string[] = [
  'pipeline_local_metadata',
];

/** The only rows whose `daemonAdmitted` is honored (Ruling 08:09 C). */
export const DAEMON_ADMITTED_NAMESPACES: readonly string[] = Object.freeze([
  'pipeline_plugin_preferences',
  'bot_memory',
]);

export type StorageWriteRefusalReason =
  | 'invalid_writer'
  | 'unknown_namespace'
  | 'ambiguous_namespace'
  | 'daemon_owned'
  | 'offline'
  | 'unlisted_writer'
  | 'unadmitted_writer'
  | 'platform_required'
  | 'invalid_row';

export type StorageWriteDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: StorageWriteRefusalReason };

export class StorageWriteRefusedError extends Error {
  public readonly namespaceId: string;
  public readonly writer: string;
  public readonly reason: StorageWriteRefusalReason;

  public constructor(
    namespaceId: string,
    writer: string,
    reason: StorageWriteRefusalReason,
  ) {
    super(`Storage write to ${namespaceId} by ${writer} refused: ${reason}`);
    this.name = 'StorageWriteRefusedError';
    this.namespaceId = namespaceId;
    this.writer = writer;
    this.reason = reason;
  }
}

const PRINCIPALS: ReadonlySet<string> = new Set(STORAGE_WRITER_PRINCIPALS);
const ALLOWED: StorageWriteDecision = Object.freeze({ allowed: true });

function refuse(reason: StorageWriteRefusalReason): StorageWriteDecision {
  return { allowed: false, reason };
}

/**
 * Who owns the row on `platform`. A row with `legacyPlatforms` is decided
 * only with the host's platform: without one it is `platform_required`, so
 * nothing guesses; `null` decides it as written, for the daemon.
 */
function decidedOwner(
  row: StorageOwnershipRow,
  platform: StorageHostPlatform | undefined,
): StorageTransitionOwner | 'platform_required' {
  if (row.transitionOwner !== 'daemon' || !row.legacyPlatforms)
    return row.transitionOwner;
  if (platform === undefined) return 'platform_required';
  return platform !== null && row.legacyPlatforms.includes(platform)
    ? 'legacy'
    : 'daemon';
}

const reportedPlatformSites = new Set<string>();

/** Reports a call site that left out the platform, once per site. */
function reportPlatformRequired(namespaceId: string): void {
  const frames = (new Error().stack ?? '').split('\n').slice(1);
  const site =
    frames.find((frame) => !frame.includes('writer-authority'))?.trim() ??
    'unknown';
  if (reportedPlatformSites.has(site)) return;
  reportedPlatformSites.add(site);
  if (typeof process !== 'undefined')
    process.emitWarning(
      `Storage write to ${namespaceId} refused: platform_required (${site})`,
      { code: 'CANOPY_STORAGE_PLATFORM_REQUIRED' },
    );
}

/**
 * Decides a write from the supplied ownership rows alone; the caller names
 * its principal explicitly. Unknown namespaces and principals fail closed.
 * `offline` refuses every writer, the daemon included, until a maintenance
 * lock principal exists; revisit when that authority lands. A daemon row is
 * decided as a legacy one on its `legacyPlatforms`, by the host `platform`
 * the caller passes; without one it is refused as `platform_required`.
 */
export function evaluateStorageWrite<Id extends string>(
  namespaceId: NoInfer<Id>,
  writer: StorageWriterPrincipal,
  rows: readonly StorageOwnershipRow<Id>[],
  platform?: StorageHostPlatform,
): StorageWriteDecision {
  if (!PRINCIPALS.has(writer)) return refuse('invalid_writer');
  const matches = rows.filter((row) => row.id === namespaceId);
  const row = matches[0];
  if (row === undefined) return refuse('unknown_namespace');
  if (matches.length > 1) return refuse('ambiguous_namespace');
  switch (decidedOwner(row, platform)) {
    case 'platform_required':
      reportPlatformRequired(namespaceId);
      return refuse('platform_required');
    case 'daemon':
      return writer === 'daemon' ||
        (TRANSITIONAL_WRITER_NAMESPACES.includes(row.id) &&
          row.transitionalWriters?.includes(writer) === true)
        ? ALLOWED
        : refuse('daemon_owned');
    case 'offline':
      return refuse('offline');
    case 'legacy':
    case 'interface-local':
      return writer !== 'daemon' && row.currentWriters.includes(writer)
        ? ALLOWED
        : refuse('unlisted_writer');
    default:
      return refuse('invalid_row');
  }
}

export function assertStorageWriteAllowed<Id extends string>(
  namespaceId: NoInfer<Id>,
  writer: StorageWriterPrincipal,
  rows: readonly StorageOwnershipRow<Id>[],
  platform?: StorageHostPlatform,
): void {
  const decision = evaluateStorageWrite(namespaceId, writer, rows, platform);
  if (!decision.allowed)
    throw new StorageWriteRefusedError(namespaceId, writer, decision.reason);
}

/**
 * The daemon's check of its own write, including to a shared row (CAN-8965).
 * It admits what `evaluateStorageWrite` admits for `daemon`, plus a `legacy`
 * row that lists `daemon` in `currentWriters`, which that function refuses so
 * its daemon answer stays "is the row handed to the daemon yet". A daemon row
 * still legacy on this host's `legacyPlatforms` stays refused: those
 * platforms are written by their current writers, never the daemon.
 */
export function evaluateDaemonStorageWrite<Id extends string>(
  namespaceId: NoInfer<Id>,
  rows: readonly StorageOwnershipRow<Id>[],
  platform?: StorageHostPlatform,
): StorageWriteDecision {
  const decision = evaluateStorageWrite(namespaceId, 'daemon', rows, platform);
  if (decision.allowed || decision.reason !== 'unlisted_writer')
    return decision;
  const row = rows.find((candidate) => candidate.id === namespaceId);
  return row?.transitionOwner === 'legacy' &&
    row.currentWriters.includes('daemon')
    ? ALLOWED
    : decision;
}

/** Throws `StorageWriteRefusedError` unless `evaluateDaemonStorageWrite` admits the write. */
export function assertDaemonStorageWriteAllowed<Id extends string>(
  namespaceId: NoInfer<Id>,
  rows: readonly StorageOwnershipRow<Id>[],
  platform?: StorageHostPlatform,
): void {
  const decision = evaluateDaemonStorageWrite(namespaceId, rows, platform);
  if (!decision.allowed)
    throw new StorageWriteRefusedError(namespaceId, 'daemon', decision.reason);
}

/**
 * The principal decision plus, for a row that names `admittedWriters`, the
 * writer module. `module` is self-declared, like the principal: it refuses
 * an accidental writer, not code that forges another module's name.
 */
export function evaluateAdmittedWriter<Id extends string>(
  namespaceId: NoInfer<Id>,
  writer: StorageWriterPrincipal,
  module: string | undefined,
  rows: readonly StorageOwnershipRow<Id>[],
  platform?: StorageHostPlatform,
): StorageWriteDecision {
  const decision = evaluateStorageWrite(namespaceId, writer, rows, platform);
  const row = rows.find((candidate) => candidate.id === namespaceId);
  // A listed daemon on an opted-in legacy row; its module is checked below.
  const daemonAdmitted =
    writer === 'daemon' &&
    !decision.allowed &&
    decision.reason === 'unlisted_writer' &&
    row?.daemonAdmitted === true &&
    DAEMON_ADMITTED_NAMESPACES.includes(row.id) &&
    row.transitionOwner === 'legacy' &&
    row.currentWriters.includes('daemon') &&
    (row.admittedWriters?.length ?? 0) > 0;
  if (!decision.allowed && !daemonAdmitted) return decision;
  // Only a daemon row still legacy on this platform swaps in its legacy
  // writers; every other row keeps its admitted writers.
  const admitted =
    row !== undefined &&
    row.transitionOwner === 'daemon' &&
    decidedOwner(row, platform) === 'legacy'
      ? (row.legacyWriters ?? [])
      : row?.admittedWriters;
  if (admitted === undefined) return ALLOWED;
  return module !== undefined && admitted.includes(module)
    ? ALLOWED
    : refuse('unadmitted_writer');
}

export function assertAdmittedWriter<Id extends string>(
  namespaceId: NoInfer<Id>,
  writer: StorageWriterPrincipal,
  module: string | undefined,
  rows: readonly StorageOwnershipRow<Id>[],
  platform?: StorageHostPlatform,
): void {
  const decision = evaluateAdmittedWriter(
    namespaceId,
    writer,
    module,
    rows,
    platform,
  );
  if (!decision.allowed)
    throw new StorageWriteRefusedError(
      namespaceId,
      module === undefined ? writer : `${writer} (${module})`,
      decision.reason,
    );
}
