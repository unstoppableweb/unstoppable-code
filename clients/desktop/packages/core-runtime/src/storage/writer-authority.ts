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
  readonly admittedWriters?: readonly string[];
  readonly legacyPlatforms?: readonly StoragePlatform[];
  readonly legacyWriters?: readonly string[];
  readonly transitionalWriters?: readonly LegacyStorageWriter[];
  readonly daemonAdmitted?: true;
}

export const TRANSITIONAL_WRITER_NAMESPACES: readonly string[] = [
  'pipeline_local_metadata',
];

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

export function assertDaemonStorageWriteAllowed<Id extends string>(
  namespaceId: NoInfer<Id>,
  rows: readonly StorageOwnershipRow<Id>[],
  platform?: StorageHostPlatform,
): void {
  const decision = evaluateDaemonStorageWrite(namespaceId, rows, platform);
  if (!decision.allowed)
    throw new StorageWriteRefusedError(namespaceId, 'daemon', decision.reason);
}

export function evaluateAdmittedWriter<Id extends string>(
  namespaceId: NoInfer<Id>,
  writer: StorageWriterPrincipal,
  module: string | undefined,
  rows: readonly StorageOwnershipRow<Id>[],
  platform?: StorageHostPlatform,
): StorageWriteDecision {
  const decision = evaluateStorageWrite(namespaceId, writer, rows, platform);
  const row = rows.find((candidate) => candidate.id === namespaceId);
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
