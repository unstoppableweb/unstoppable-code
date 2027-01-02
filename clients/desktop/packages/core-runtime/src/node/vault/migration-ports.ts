import type { CopilotVaultAccount } from './copilot-grant-contracts';
import type { MigrationProcessIdentity } from './migration-platform';
import type { VaultSecretPin, VaultSecretRef } from '../../vault/contracts';
import type { MigrationUseReceipt } from './repository/migration-codec';

export type MigrationHostOs = 'darwin' | 'win32' | 'linux';

export const MIGRATION_SLOT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface MigrationSlotDefinition {
  readonly id: string;
  readonly platforms: readonly MigrationHostOs[];
  readonly copy?: true;
}

const ALL_HOSTS: readonly MigrationHostOs[] = Object.freeze([
  'darwin',
  'win32',
  'linux',
]);

export const MIGRATION_SLOTS_AT_PIN: readonly MigrationSlotDefinition[] =
  Object.freeze(
    [
      { id: 'github-pat', platforms: ALL_HOSTS },
      { id: 'linear-token', platforms: ALL_HOSTS },
      { id: 'mcp-oauth-tokens', platforms: ALL_HOSTS },
      { id: 'cloud-account', platforms: ALL_HOSTS },
      { id: 'user-environment-secrets', platforms: ALL_HOSTS },
      {
        id: 'copilot-account',
        platforms: Object.freeze<MigrationHostOs[]>(['darwin', 'win32']),
      },
      {
        id: 'remote-control-device-key',
        platforms: ALL_HOSTS,
        copy: true as const,
      },
    ].map((slot) => Object.freeze(slot)),
  );

export const REMOTE_CONTROL_DEVICE_KEY_SLOT: MigrationSlotDefinition =
  Object.freeze({
    id: 'remote-control-device-key',
    platforms: Object.freeze<MigrationHostOs[]>(['darwin']),
    copy: true as const,
  });

export const MIGRATION_ENABLED_SLOTS: readonly MigrationSlotDefinition[] =
  Object.freeze([
    ...MIGRATION_SLOTS_AT_PIN.filter((slot) => slot.id === 'copilot-account'),
    REMOTE_CONTROL_DEVICE_KEY_SLOT,
  ]);

export const MIGRATION_RELEASE_FLAVORS: readonly string[] = Object.freeze([
  'internal',
]);

export interface MigrationSourceIdentity {
  readonly flavorId: string;
  readonly secureMode: string;
}

export function sameMigrationSource(
  a: MigrationSourceIdentity,
  b: MigrationSourceIdentity,
): boolean {
  return a.flavorId === b.flavorId && a.secureMode === b.secureMode;
}

export function migrationSlotKey(
  source: MigrationSourceIdentity,
  slot: string,
): string {
  return JSON.stringify(['v1', source.flavorId, source.secureMode, slot]);
}

export type MigrationSlotState =
  | 'not_started'
  | 'imported_unverified'
  | 'verified'
  | 'legacy_deleted';

export type MigrationSlotProgress =
  | { readonly state: 'not_started' }
  | {
      readonly state: Exclude<MigrationSlotState, 'not_started'>;
      readonly source: MigrationSourceIdentity;
    };

export interface MigrationHostFacts {
  readonly authorityId: string;
  readonly coreAuthority: string;
  readonly coreIncarnation: string;
  readonly coreDigest: string;
  readonly buildId: string;
  readonly packageDigest: string;
  readonly updateEpoch: string;
}

export const MIGRATION_HOST_FIELDS = Object.freeze([
  'authorityId',
  'coreAuthority',
  'coreIncarnation',
  'coreDigest',
  'buildId',
  'packageDigest',
  'updateEpoch',
] as const satisfies readonly (keyof MigrationHostFacts)[]);

export const MIGRATION_LAUNCHER_TRANSPORT = 'launcher-channel';

export interface MigrationChannelFacts {
  readonly transport: string;
  readonly channelId: string;
  readonly launcher: MigrationProcessIdentity;
  readonly launcherDigest: string;
  readonly source: MigrationSourceIdentity;
  readonly admittedHost: MigrationHostFacts;
}

export interface MigrationAdmissionPort {
  channel(handle: object): MigrationChannelFacts | null;
  host(): MigrationHostFacts;
}

export interface MigrationSourcePort {
  currentGeneration(key: string): string;
  isFenced(key: string, generation: string): boolean;
  fence(key: string, generation: string): void;
  slotProgress(slot: string): MigrationSlotProgress;
}

export interface MigrationImportRequest {
  readonly slot: string;
  readonly source: MigrationSourceIdentity;
  readonly generation: string;
  readonly value: Uint8Array;
}

export type MigrationImportResult =
  | { readonly kind: 'created'; readonly receipt: string }
  | { readonly kind: 'exists' };

export interface MigrationImportPort {
  createIfAbsent(
    request: MigrationImportRequest,
  ): PromiseLike<MigrationImportResult>;
}

export const MIGRATION_RECEIPT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;

export function readMigrationImportResult(
  value: unknown,
): MigrationImportResult | null {
  if (typeof value !== 'object' || value === null || !('kind' in value))
    return null;
  const kind = value.kind;
  if (kind === 'exists') return Object.freeze({ kind });
  if (kind !== 'created' || !('receipt' in value)) return null;
  const receipt = value.receipt;
  return typeof receipt === 'string' && MIGRATION_RECEIPT_PATTERN.test(receipt)
    ? Object.freeze({ kind, receipt })
    : null;
}

export function isMigrationImportResult(
  value: unknown,
): value is MigrationImportResult {
  return readMigrationImportResult(value) !== null;
}

export type MigrationObservation =
  | { readonly kind: 'present'; readonly generation: string }
  | {
      readonly kind: 'absent' | 'malformed' | 'unreadable' | 'outcome_unknown';
    };

export interface MigrationSnapshotPort {
  observe(source: MigrationSourceIdentity): Promise<MigrationObservation>;
  withGeneration<T>(
    source: MigrationSourceIdentity,
    run: (observation: MigrationObservation) => Promise<T>,
  ): Promise<T>;
}

export interface MigrationAttemptContext {
  readonly attemptId: string;
  readonly epoch: number;
  readonly source: MigrationSourceIdentity;
  readonly generation: string;
}

export interface MigrationLineageContext extends MigrationAttemptContext {
  readonly pin: VaultSecretPin;
  readonly successorKeys: readonly string[];
}

export interface MigrationFamilyPorts {
  readonly slot: string;
  readonly snapshot?: MigrationSnapshotPort;
  readonly importer?: {
    begin?(
      context: MigrationAttemptContext & {
        readonly idempotencyKey: string;
        readonly account: CopilotVaultAccount;
        readonly predecessorGeneration: string | null;
      },
    ): Promise<void>;
    finalize?(
      context: MigrationAttemptContext,
      isCurrent: () => boolean,
    ): Promise<void>;
    import(
      context: MigrationAttemptContext & {
        readonly idempotencyKey: string;
        readonly value: Uint8Array;
        readonly isCurrent?: () => boolean;
        readonly replace?: {
          readonly ref: VaultSecretRef;
          readonly expectedRevision: number;
        } | null;
      },
    ): Promise<void>;
  };
  readonly use?: {
    use(context: MigrationLineageContext): Promise<
      | {
          readonly kind: 'used';
          readonly receipt: MigrationUseReceipt;
        }
      | { readonly kind: 'unavailable' }
    >;
  };
  readonly deletion?: {
    remove(
      context: MigrationAttemptContext & { readonly operationId: string },
    ): Promise<MigrationDeletionResult>;
    reconcile(
      context: MigrationAttemptContext & { readonly operationId: string },
    ): Promise<MigrationDeletionResult>;
  };
}

export type MigrationDeletionResult =
  | {
      readonly kind: 'completed';
      readonly operationId: string;
      readonly generation: string;
      readonly completionId: string;
    }
  | {
      readonly kind:
        | 'absent'
        | 'changed'
        | 'unreadable'
        | 'unavailable'
        | 'outcome_unknown';
    };
