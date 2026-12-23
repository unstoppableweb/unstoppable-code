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
import type { VaultRepository, VaultFamilyWriter } from '../../vault/contracts';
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
  /** Trusted composition lifetime; aborts synchronously at disposal. */
  readonly signal: AbortSignal;
  readonly service: RuntimeService;
  status(): VaultStatusGetResult;
  /** Why the last open failed; null once it opens or before any failure. */
  openFailure(): CoreRuntimeSetupVaultOpenFailure | null;
  list(): Promise<readonly VaultEntryMetadata[]>;
  get(ref: VaultSecretRef): Promise<VaultEntryMetadata | null>;
  /** Trusted composition only; never exposed by core.vault. */
  writer(family: DaemonVaultFamily): Promise<VaultFamilyWriter>;
  /** Trusted composition only; includes material and synchronous admission. */
  repository(): Promise<VaultRepository>;
  /**
   * Trusted composition only (CAN-8407): a copy slot's journal, writer and
   * repository, for a family the composition selected; issued once.
   */
  migrationSlot(
    family: DaemonVaultMigrationFamily,
  ): Promise<DaemonVaultMigrationSlot>;
  /**
   * Trusted composition only (CF-0b): an active row's custody journal, its
   * `journalSlot`, issued once and before the family's writer is used.
   */
  familyJournal(family: DaemonVaultFamily): Promise<VaultFamilyJournal>;
  /**
   * Trusted composition only (CAN-10610): the journal of an active owned
   * row's legacy-file deletion, in its own slot; issued once.
   */
  legacyDeletionJournal(
    family: DaemonVaultFamily,
  ): Promise<LegacyDeletionJournal>;
  /**
   * Trusted composition only (CAN-4513 P9-S1b): the Copilot pilot's
   * authenticated state, for a composition that selected the sealed import;
   * issued once. A failed open is not an issue, so it may be retried.
   */
  copilotPilotState(
    mode: CopilotPilotInitialization,
  ): Promise<CopilotPilotState>;
  /** Trusted composition only; throttled, prompt-free probe when no key is held. */
  probeKeyIfDue(): Promise<void>;
  dispose(): Promise<void>;
}

/** The reserved families a composition may open as copy slots. */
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
  /** Why shipped protection did not load; only meaningful without slots. */
  readonly loadFailure?: VaultProtectionLoadFailure | null;
  /** Trusted composition only; never an RPC grant or environment switch. */
  readonly cloudAccountSelected?: boolean;
  /** Trusted composition only; never an RPC grant or environment switch. */
  readonly migrationSlots?: readonly DaemonVaultMigrationFamily[];
  /**
   * Trusted composition only; never an RPC grant or environment switch. The
   * active `selection: 'composition'` rows whose writer and journal it mints
   * (CAN-5865: the Windows device-key mirror). The Cloud account keeps its
   * own flag.
   */
  readonly selectedFamilies?: readonly DaemonVaultFamily[];
  /** Tests only; production reads within 5 s. */
  readonly readTimeoutMs?: number;
  /**
   * Trusted composition only: the family table writers and journals are
   * minted from; defaults to the compiled one. Tests compose a reserved
   * custody successor as active with it (CAN-10593).
   */
  readonly rows?: readonly DaemonVaultFamilyRow[];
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

  function refused(): Error {
    return canopyUnavailableError();
  }

  /** A composition-selected row is minted only when trusted composition selected it. */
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
    try {
      const folder = resolveDaemonVaultFolder(options.secureDataRoot);
      // Existing roots also hold Electron secrets: they are verified, and only
      // a root whose sole failure is its mode is narrowed (below). Their owner
      // and ACL are never changed.
      let createdRoot = false;
      try {
        await mkdir(options.secureDataRoot, { mode: 0o700 });
        createdRoot = true;
      } catch (error) {
        if (
          !(
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            error.code === 'EEXIST'
          )
        )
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
          // `secure-storage/` itself only; the vault's own folders stay strict (CAN-7915).
          foreignTrustees: 'accept',
        });
      let permissions = await checkRoot(createdRoot ? 'restrict' : 'verify');
      // Electron main creates the root with the default mode when it saves a
      // sign-in before the vault first opens. Owner, kind and ACL are checked
      // before the mode, so only the mode is narrowed, as for a created root;
      // otherwise the vault, and the account custody in it, never opens.
      if (permissions.state !== 'private' && permissions.cause === 'broad_mode')
        permissions = await checkRoot('restrict');
      if (permissions.state !== 'private') {
        // An inspection that threw proves nothing about privacy.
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
        signal: AbortSignal.any([
          lifetime.signal,
          AbortSignal.timeout(options.readTimeoutMs ?? 5_000),
        ]),
      });
      if (read.kind !== 'opened') {
        slotBlock = read.slotBlock;
        // Diagnosis only: of a refused open, only a key slot call is the key's fault.
        if (read.step !== 'init') failure = 'storage_failed';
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
      return reader;
    } catch {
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
      }
      throw refused();
    }
  }

  function repository(): Promise<VaultReadRepository> {
    if (!slots || lifetime.signal.aborted) return Promise.reject(refused());
    if (vault) return Promise.resolve(vault);
    // Failed startup opens retry on entry access; status stays observation-only.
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
      // A failed open is recorded in `status()` and `openFailure()`; the
      // daemon still starts, and entry access retries the open.
      start: async (): Promise<void> => {
        if (slots) await repository().catch(() => undefined);
      },
      stop: { 7: dispose },
    },
    status: () => vault?.repository.status() ?? last,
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
    writer: async (family): Promise<VaultFamilyWriter> => {
      // The closed family table (families.ts): an active row, or the Cloud
      // account's row once trusted CAN-6997 composition selects it. The
      // selection flag names that one family, never another composition row;
      // an active composition row needs its own selection. ADR 7 custody
      // (`migration`, `copy-slot`) writes only through its own state.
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
      // A reserved row's journal waits for its custody switch (CAN-4736).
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
        row.custody !== 'owned' ||
        row.legacy === null ||
        !composed(row) ||
        // Never a family's own slot, in the compiled table or the composed one.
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
      // The `copilot-account` row mints no writer through `writer()`; only
      // the pilot state's own combined transaction writes it, once the active
      // row is selected by composition (CAN-10637).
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
