import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { vaultError } from '@canopy/protocol/canopy-core';
import type {
  CoreRuntimeSetupVaultOpenFailure,
  VaultEntryMetadata,
  VaultProtectionLoadFailure,
  VaultSecretRef,
  VaultStatusGetResult,
} from '@canopy/protocol/canopy-core';
import type { RuntimeService } from '../../kernel/service-container';
import type { PlatformServices } from '../../platform/platform-services';
import type {
  PlatformKeySlotBlocked,
  PlatformSecretProtectionServices,
  PlatformSecretProtectionState,
} from '../../platform/secret-protection';
import {
  CanopyOperationError,
  canopyUnavailableError,
} from '../../runtime/errors';
import type {
  VaultFamilyRecoveryWriter,
  VaultFamilyWriter,
  VaultRepository,
} from '../../vault/contracts';
import {
  DAEMON_VAULT_FAMILY_ROWS,
  daemonVaultFamilyRow,
  type DaemonVaultFamily,
  type DaemonVaultFamilyRow,
} from './families';
import { legacyCredentialDeletionSlot } from './legacy-credential-deletion';
import { resolveDaemonVaultFolder } from './paths';
import { mapVaultKeySlotOutcome } from './repository/key-slot-outcome';
import {
  openVaultReadRepository,
  type LegacyDeletionJournal,
  type VaultReadRepository,
  type VaultReplacedDocuments,
} from './repository/read-repository';
import { openVaultStore, type VaultStore } from './repository/store';
import type { MigrationStorage } from './repository/migration-storage';
import { COPILOT_MIGRATION_SLOT } from './repository/migration-codec';
import type { VaultFamilyJournal } from './repository/family-custody';
import type {
  CopilotPilotInitialization,
  CopilotPilotState,
} from './repository/copilot-pilot-state';

export interface DaemonVault {
  readonly signal: AbortSignal;
  readonly service: RuntimeService;
  status(): VaultStatusGetResult;
  openFailure(): CoreRuntimeSetupVaultOpenFailure | null;
  list(): Promise<readonly VaultEntryMetadata[]>;
  get(ref: VaultSecretRef): Promise<VaultEntryMetadata | null>;
  writer(family: DaemonVaultFamily): Promise<VaultFamilyRecoveryWriter>;
  repository(): Promise<VaultRepository>;
  migrationSlot(
    family: DaemonVaultMigrationFamily,
  ): Promise<DaemonVaultMigrationSlot>;
  familyJournal(family: DaemonVaultFamily): Promise<VaultFamilyJournal>;
  legacyDeletionJournal(
    family: DaemonVaultFamily,
  ): Promise<LegacyDeletionJournal>;
  copilotPilotState(
    mode: CopilotPilotInitialization,
  ): Promise<CopilotPilotState>;
  probeKeyIfDue(): Promise<void>;
  dispose(): Promise<void>;
}

export type DaemonVaultMigrationFamily = 'remote-control-device-key';

export interface DaemonVaultMigrationSlot {
  readonly storage: MigrationStorage;
  readonly writer: VaultFamilyWriter;
  readonly repository: VaultRepository;
}

export interface DaemonVaultOptions {
  readonly secureDataRoot: string;
  readonly platform: Pick<PlatformServices, 'os' | 'secureFiles'>;
  readonly slots: PlatformSecretProtectionServices | null;
  readonly loadFailure?: VaultProtectionLoadFailure | null;
  readonly cloudAccountSelected?: boolean;
  readonly migrationSlots?: readonly DaemonVaultMigrationFamily[];
  readonly selectedFamilies?: readonly DaemonVaultFamily[];
  readonly readTimeoutMs?: number;
  readonly rows?: readonly DaemonVaultFamilyRow[];
  readonly documents?: VaultReplacedDocuments;
}

export function createDaemonVault(options: DaemonVaultOptions): DaemonVault {
  const { slots, loadFailure } = options;
  const lifetime = new AbortController();
  let store: VaultStore | undefined;
  let vault: VaultReadRepository | undefined;
  let opening: Promise<VaultReadRepository> | undefined;
  let disposal: Promise<void> | undefined;
  let refinement: Promise<PlatformSecretProtectionState | null> | undefined;
  const issuedWriters = new Set<string>();
  const issuedMigrationSlots = new Set<string>();
  const issuedJournals = new Set<string>();
  const issuedDeletionJournals = new Set<string>();
  let copilotPilotIssued = false;
  let openFailure: CoreRuntimeSetupVaultOpenFailure | null = null;
  let last: VaultStatusGetResult = {
    protection: slots
      ? { state: 'unknown', backend: slots.backend }
      : loadFailure
        ? {
            state: 'unavailable',
            backend: null,
            reason: 'backend_failed',
            loadFailure,
          }
        : { state: 'unavailable', backend: null, reason: 'no_backend' },
    observedAt: null,
  };
  let initialized: boolean | null = null;
  let reported: {
    readonly base: VaultStatusGetResult;
    readonly initialized: boolean | null;
    readonly status: VaultStatusGetResult;
  } | null = null;

  function status(): VaultStatusGetResult {
    const base = vault?.repository.status() ?? last;
    if (reported?.base !== base || reported.initialized !== initialized)
      reported = { base, initialized, status: { ...base, initialized } };
    return reported.status;
  }

  function refused(): Error {
    return canopyUnavailableError();
  }

  function composed(row: DaemonVaultFamilyRow): boolean {
    if (row.selection !== 'composition') return true;
    return row.family === 'cloud-account'
      ? options.cloudAccountSelected === true
      : options.selectedFamilies?.includes(row.family) === true;
  }

  async function refineInitialization(
    block: PlatformKeySlotBlocked | undefined,
  ): Promise<PlatformSecretProtectionState | null> {
    if (
      !slots ||
      lifetime.signal.aborted ||
      refinement ||
      block?.kind !== 'blocked' ||
      (block.reason !== 'locked' && block.reason !== 'unavailable')
    )
      return null;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 1_000);
    const signal = AbortSignal.any([lifetime.signal, deadline.signal]);
    const pending = Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return slots.status({ signal });
      })
      .catch(() => null);
    refinement = pending;
    void pending.finally(() => {
      if (refinement === pending) refinement = undefined;
    });
    let abort = (): void => undefined;
    try {
      const cancelled = new Promise<null>((resolve) => {
        abort = (): void => resolve(null);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
      const result = await Promise.race([pending, cancelled]);
      return signal.aborted ? null : result;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }

  async function open(): Promise<VaultReadRepository> {
    if (!slots || lifetime.signal.aborted) throw refused();
    let candidate: VaultStore | undefined;
    let reader: VaultReadRepository | undefined;
    let slotBlock: PlatformKeySlotBlocked | undefined;
    let failure: CoreRuntimeSetupVaultOpenFailure = 'storage_failed';
    let found: boolean | null = null;
    try {
      const folder = resolveDaemonVaultFolder(options.secureDataRoot);
      let createdRoot = false;
      try {
        await mkdir(options.secureDataRoot, { mode: 0o700 });
        createdRoot = true;
      } catch (error) {
        if (!(
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'EEXIST'
        ))
          throw error;
      }
      const checkRoot = (
        action: 'restrict' | 'verify',
      ): ReturnType<PlatformServices['secureFiles']['permissions']> =>
        options.platform.secureFiles.permissions({
          path: options.secureDataRoot,
          kind: 'directory',
          mode: 'owner-only',
          action,
          foreignTrustees: 'accept',
        });
      let permissions = await checkRoot(createdRoot ? 'restrict' : 'verify');
      if (permissions.state !== 'private' && permissions.cause === 'broad_mode')
        permissions = await checkRoot('restrict');
      if (permissions.state !== 'private') {
        if (permissions.state === 'insecure') failure = 'storage_not_private';
        throw refused();
      }
      lifetime.signal.throwIfAborted();
      await options.platform.secureFiles.syncDirectory(
        dirname(options.secureDataRoot),
      );
      lifetime.signal.throwIfAborted();
      const opened = await openVaultStore({
        folder,
        platform: options.platform,
      });
      if (opened.kind !== 'opened') throw refused();
      candidate = opened.store;
      lifetime.signal.throwIfAborted();
      failure = 'key_unavailable';
      const read = await openVaultReadRepository({
        store: candidate,
        slots,
        documents: options.documents,
        signal: AbortSignal.any([
          lifetime.signal,
          AbortSignal.timeout(options.readTimeoutMs ?? 5_000),
        ]),
      });
      if (read.kind !== 'opened') {
        slotBlock = read.slotBlock;
        if (read.step !== 'init') failure = 'storage_failed';
        else found = false;
        throw refused();
      }
      reader = read.vault;
      lifetime.signal.throwIfAborted();
      failure = 'storage_failed';
      await reader.reconcile();
      lifetime.signal.throwIfAborted();
      store = candidate;
      vault = reader;
      last = reader.repository.status();
      openFailure = null;
      initialized = true;
      return reader;
    } catch {
      if (candidate?.header) found = true;
      reader?.dispose();
      candidate?.close();
      const status = await refineInitialization(slotBlock);
      if (!lifetime.signal.aborted) {
        last = {
          protection: mapVaultKeySlotOutcome({
            backend: slots.backend,
            observation: slotBlock ?? { kind: 'rejected' },
            status,
          }).protection,
          observedAt: new Date().toISOString(),
        };
        openFailure = failure;
        initialized = found;
      }
      throw refused();
    }
  }

  function repository(): Promise<VaultReadRepository> {
    if (!slots || lifetime.signal.aborted) return Promise.reject(refused());
    if (vault) return Promise.resolve(vault);
    if (!opening)
      opening = open().finally(() => {
        opening = undefined;
      });
    return opening;
  }

  function dispose(): Promise<void> {
    if (!disposal) {
      lifetime.abort();
      disposal = (async (): Promise<void> => {
        await opening?.catch(() => undefined);
        vault?.dispose();
        store?.close();
        vault = undefined;
        store = undefined;
      })();
    }
    return disposal;
  }

  async function list(): Promise<readonly VaultEntryMetadata[]> {
    const reader = await repository();
    lifetime.signal.throwIfAborted();
    return reader.repository.list();
  }

  return {
    signal: lifetime.signal,
    service: {
      name: 'daemon.vault',
      plane: 'core',
      start: async (): Promise<void> => {
        if (slots) await repository().catch(() => undefined);
      },
      stop: { 7: dispose },
    },
    status,
    openFailure: () => openFailure,
    list,
    get: async (ref): Promise<VaultEntryMetadata | null> => {
      const reader = await repository();
      lifetime.signal.throwIfAborted();
      if (ref.vaultId !== reader.vaultId)
        throw new CanopyOperationError(
          vaultError('core.vault.entry.notFound', {
            ref,
            reason: 'foreign_vault',
          }),
        );
      if (store?.readTombstone(ref.entryId))
        throw new CanopyOperationError(
          vaultError('core.vault.entry.notFound', {
            ref,
            reason: 'deleted',
          }),
        );
      return (
        (await reader.repository.list()).find(
          (entry) => entry.ref.entryId === ref.entryId,
        ) ?? null
      );
    },
    writer: async (family): Promise<VaultFamilyRecoveryWriter> => {
      const row = daemonVaultFamilyRow(family, options.rows);
      if (
        !row ||
        row.custody === 'migration' ||
        row.custody === 'copy-slot' ||
        !composed(row) ||
        (row.state !== 'active' &&
          !(row.family === 'cloud-account' && row.selection === 'composition'))
      )
        throw new CanopyOperationError(
          vaultError('core.vault.entry.writerRefused', {
            reason: 'managed_family',
          }),
        );
      const reader = await repository();
      lifetime.signal.throwIfAborted();
      if (issuedWriters.has(family)) throw refused();
      const writer = reader.writer(family);
      issuedWriters.add(family);
      return writer;
    },
    repository: async (): Promise<VaultRepository> => {
      const reader = await repository();
      lifetime.signal.throwIfAborted();
      return reader.repository;
    },
    migrationSlot: async (family): Promise<DaemonVaultMigrationSlot> => {
      if (
        !options.migrationSlots?.includes(family) ||
        issuedMigrationSlots.has(family)
      )
        throw refused();
      const reader = await repository();
      lifetime.signal.throwIfAborted();
      if (issuedMigrationSlots.has(family)) throw refused();
      const storage = reader.openMigrationSlot(family);
      if (!storage) throw refused();
      issuedMigrationSlots.add(family);
      return {
        storage,
        writer: reader.writer(family),
        repository: reader.repository,
      };
    },
    familyJournal: async (family): Promise<VaultFamilyJournal> => {
      const row = daemonVaultFamilyRow(family, options.rows);
      if (
        row?.state !== 'active' ||
        !composed(row) ||
        row.journalSlot !== family ||
        issuedJournals.has(family)
      )
        throw new CanopyOperationError(
          vaultError('core.vault.entry.writerRefused', {
            reason: 'managed_family',
          }),
        );
      const reader = await repository();
      lifetime.signal.throwIfAborted();
      if (issuedJournals.has(family)) throw refused();
      const journal = reader.openFamilyJournal(family);
      if (!journal) throw refused();
      issuedJournals.add(family);
      return journal;
    },
    legacyDeletionJournal: async (family): Promise<LegacyDeletionJournal> => {
      const row = daemonVaultFamilyRow(family, options.rows);
      const slot = legacyCredentialDeletionSlot(family);
      if (
        row?.state !== 'active' ||
        (row.custody !== 'owned' &&
          !(
            row.family === COPILOT_MIGRATION_SLOT &&
            row.selection === 'composition'
          )) ||
        row.legacy === null ||
        !composed(row) ||
        daemonVaultFamilyRow(slot, DAEMON_VAULT_FAMILY_ROWS) !== null ||
        daemonVaultFamilyRow(slot, options.rows) !== null ||
        issuedDeletionJournals.has(family)
      )
        throw new CanopyOperationError(
          vaultError('core.vault.entry.writerRefused', {
            reason: 'managed_family',
          }),
        );
      const reader = await repository();
      lifetime.signal.throwIfAborted();
      if (issuedDeletionJournals.has(family)) throw refused();
      const journal = reader.openLegacyDeletionJournal(slot);
      if (!journal) throw refused();
      issuedDeletionJournals.add(family);
      return journal;
    },
    copilotPilotState: async (mode): Promise<CopilotPilotState> => {
      const row = daemonVaultFamilyRow(COPILOT_MIGRATION_SLOT, options.rows);
      if (
        row?.state !== 'active' ||
        row.selection !== 'composition' ||
        !composed(row) ||
        copilotPilotIssued
      )
        throw new CanopyOperationError(
          vaultError('core.vault.entry.writerRefused', {
            reason: 'managed_family',
          }),
        );
      const reader = await repository();
      lifetime.signal.throwIfAborted();
      if (copilotPilotIssued) throw refused();
      const state = reader.openCopilotPilotState(mode);
      copilotPilotIssued = true;
      return state;
    },
    probeKeyIfDue: async (): Promise<void> => {
      const reader = await repository();
      lifetime.signal.throwIfAborted();
      await reader.probeKeyIfDue();
      lifetime.signal.throwIfAborted();
    },
    dispose,
  };
}
