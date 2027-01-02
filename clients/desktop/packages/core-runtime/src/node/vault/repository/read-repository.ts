import { CopilotAuthorityJournalError } from '../copilot-grant-contracts';
import {
  COPILOT_MIGRATION_SLOT,
  MIGRATION_IMPORT_PREFIX,
} from './migration-codec';
import {
  createCopilotPilotComposition,
  type CopilotPilotInitialization,
  type CopilotPilotState,
  type CopilotPilotComposition,
} from './copilot-pilot-state';
import {
  toVaultEntryMetadata,
  type VaultEntryState,
  type VaultStatusGetResult,
} from '@canopy/protocol/canopy-core';

import type {
  PlatformKeySlotBlocked,
  PlatformSecretProtectionServices,
} from '../../../platform/secret-protection';
import type {
  VaultAdmission,
  VaultBlockReason,
  VaultEntryMetadata,
  VaultFamilyRecoveryWriter,
  VaultReadOutcome,
  VaultRepository,
  VaultSecretRef,
} from '../../../vault/contracts';
import type { VaultBeforeWrite, VaultDeleteHooks } from './delete-path';
import { createVaultKeyHolder, type VaultKeyHolder } from './key-holder';
import { createVaultWritePath, type VaultPutHooks } from './put-path';
import {
  replayVaultStore,
  sealedFields,
  type VaultReadView,
  type VaultViewEntry,
} from './read-view';
import { pruneExpiredTombstones } from './reconciliation';
import { openVaultSecret, verifyVaultSecret } from './sealed-secret';
import {
  createMigrationStorage,
  type MigrationStorage,
} from './migration-storage';
import {
  createVaultFamilyJournal,
  type VaultFamilyJournal,
} from './family-custody';
import type { VaultMigrationUpdate, VaultStore } from './store';
import { initializeVault, type VaultInitStep } from './store-init';
import type { VaultIntentDraft, VaultStoredEntry } from './store-records';
import type { VaultSubkeys } from './vault-keys';
import { zeroBytes } from './zero-bytes';

export interface VaultReplacedDocuments {
  replaced(
    family: string,
    old: Uint8Array | undefined,
    next: Uint8Array | undefined,
  ): void;
}

export interface VaultReadRepositoryOptions
  extends VaultPutHooks, VaultDeleteHooks {
  readonly store: VaultStore;
  readonly slots: PlatformSecretProtectionServices;
  readonly documents?: VaultReplacedDocuments;
  readonly signal: AbortSignal;
  readonly clock?: () => Date;
  readonly probeTimeoutMs?: number;
  readonly minProbeIntervalMs?: number;
}

export interface VaultReadRepository {
  readonly vaultId: string;
  readonly repository: VaultRepository;
  refresh(): Promise<void>;
  probeKeyIfDue(): Promise<void>;
  reconcile(): Promise<void>;
  writer(family: string): VaultFamilyRecoveryWriter;
  openCopilotPilotState(mode: CopilotPilotInitialization): CopilotPilotState;
  openMigrationSlot(slot: string): MigrationStorage | null;
  openFamilyJournal(family: string): VaultFamilyJournal | null;
  openLegacyDeletionJournal(slot: string): LegacyDeletionJournal | null;
  dispose(): void;
}

export interface LegacyDeletionJournal {
  readonly slot: string;
  readStored(): string | null;
  write(expected: string | null, next: string): boolean;
}

export type VaultReadOpenStep = 'store' | 'init' | 'header' | 'replay';

export interface VaultReadUnavailable {
  readonly kind: 'vault_unavailable';
  readonly step: VaultReadOpenStep;
  readonly slotBlock?: PlatformKeySlotBlocked;
}

export type VaultReadOpenResult =
  | { readonly kind: 'opened'; readonly vault: VaultReadRepository }
  | VaultReadUnavailable;

const PROBE_TIMEOUT_MS = 5_000;
const MIN_PROBE_INTERVAL_MS = 2_000;

function unavailable(
  step: VaultReadOpenStep,
  slotBlock?: PlatformKeySlotBlocked,
): VaultReadUnavailable {
  return Object.freeze({
    kind: 'vault_unavailable',
    step,
    ...(slotBlock && { slotBlock }),
  });
}

function initFailureStep(step: VaultInitStep): VaultReadOpenStep {
  switch (step) {
    case 'store':
      return 'store';
    case 'slot_conflict':
    case 'slot_failed':
    case 'slot_rejected':
    case 'slot_uncertain':
      return 'init';
    case 'header':
    case 'header_uncertain':
      return 'header';
  }
}

type Usability =
  | {
      readonly kind: 'available';
      readonly keys: VaultSubkeys;
      readonly record: VaultStoredEntry;
    }
  | { readonly kind: 'blocked'; readonly reason: VaultBlockReason };

function blocked(reason: VaultBlockReason): Usability {
  return { kind: 'blocked', reason };
}

function createReadRepository(
  view: VaultReadView,
  holder: VaultKeyHolder,
  store: VaultStore,
  options: VaultReadRepositoryOptions & { readonly clock: () => Date },
): VaultReadRepository {
  const { clock } = options;
  const { vaultId, entries, deleted } = view;

  function find(ref: VaultSecretRef): VaultViewEntry | VaultReadOutcome {
    if (ref.vaultId !== vaultId)
      return { kind: 'not_found', reason: 'foreign_vault' };
    const entry = entries.get(ref.entryId);
    if (entry) return entry;
    return {
      kind: 'not_found',
      reason: deleted.has(ref.entryId) ? 'deleted' : 'absent',
    };
  }

  function closedRead(entry: VaultViewEntry): VaultReadOutcome | null {
    if (entry.closure === 'put_pending')
      return { kind: 'unconfirmed', state: 'unconfirmed' };
    if (entry.closure === 'delete_pending')
      return { kind: 'unconfirmed', state: 'delete_unconfirmed' };
    return null;
  }

  function isExpired(entry: VaultViewEntry): boolean {
    return (
      entry.expiresAt !== null &&
      Date.parse(entry.expiresAt) <= clock().getTime()
    );
  }

  function verified(
    entry: VaultViewEntry,
    record: VaultStoredEntry,
    keys: VaultSubkeys,
  ): boolean {
    if (entry.verification === null) {
      const result = verifyVaultSecret(
        keys,
        sealedFields(vaultId, record),
        record.sealed,
      );
      entry.verification = result.kind === 'verified' ? 'verified' : 'corrupt';
    }
    return entry.verification === 'verified';
  }

  function usability(entry: VaultViewEntry): Usability {
    const keys = holder.keys();
    if (keys === null)
      return blocked(
        isExpired(entry) ? 'expired' : (holder.entryBlock() ?? 'unavailable'),
      );
    if (entry.record === null || !verified(entry, entry.record, keys))
      return blocked('corrupt');
    if (isExpired(entry)) return blocked('expired');
    return { kind: 'available', keys, record: entry.record };
  }

  function state(entry: VaultViewEntry): VaultEntryState {
    if (entry.closure === 'put_pending') return 'unconfirmed';
    if (entry.closure === 'delete_pending') return 'delete_unconfirmed';
    const usable = usability(entry);
    return usable.kind === 'available' ? 'available' : usable.reason;
  }

  function verifyAll(): void {
    const keys = holder.keys();
    if (keys === null) return;
    entries.forEach((entry) => {
      if (entry.record) verified(entry, entry.record, keys);
    });
  }

  function lookup(ref: VaultSecretRef): VaultViewEntry | VaultReadOutcome {
    const found = find(ref);
    if (!('closure' in found)) return found;
    return closedRead(found) ?? found;
  }

  function read(entry: VaultViewEntry): VaultReadOutcome {
    const usable = usability(entry);
    if (usable.kind !== 'available') return usable;
    const { keys, record } = usable;
    const opened = openVaultSecret(
      keys,
      sealedFields(vaultId, record),
      record.sealed,
    );
    if (opened.kind !== 'opened') {
      entry.verification = 'corrupt';
      return { kind: 'blocked', reason: 'corrupt' };
    }
    return {
      kind: 'available',
      pin: {
        ref: { vaultId, entryId: entry.entryId },
        revision: entry.revision,
      },
      material: opened.material,
    };
  }

  async function refreshed(probe: Promise<void>): Promise<void> {
    await probe;
    verifyAll();
  }

  const repository: VaultRepository = {
    async get(ref): Promise<VaultReadOutcome> {
      const before = lookup(ref);
      if (!('closure' in before)) return before;
      if (holder.keys() === null) await refreshed(holder.probeIfDue());
      const after = lookup(ref);
      return 'closure' in after ? read(after) : after;
    },
    list(): Promise<readonly VaultEntryMetadata[]> {
      return Promise.resolve(
        Array.from(entries.values())
          .filter((entry) => entry.listed)
          .map((entry) =>
            toVaultEntryMetadata({
              ref: { vaultId, entryId: entry.entryId },
              family: entry.family,
              label: entry.label,
              revision: entry.revision,
              state: state(entry),
              expiresAt: entry.expiresAt,
              createdAt: entry.createdAt,
              updatedAt: entry.updatedAt,
            }),
          ),
      );
    },
    admit(pin): VaultAdmission {
      const found = find(pin.ref);
      if (!('closure' in found) || found.closure === 'delete_pending')
        return { kind: 'revoked' };
      if (found.closure === 'put_pending') return { kind: 'unconfirmed' };
      if (pin.revision !== found.revision) return { kind: 'stale' };
      const usable = usability(found);
      return usable.kind === 'available' ? { kind: 'admitted' } : usable;
    },
    status(): VaultStatusGetResult {
      return holder.status();
    },
  };

  let pilot: CopilotPilotComposition | undefined;
  const copySlots: MigrationStorage[] = [];
  const journals: VaultFamilyJournal[] = [];
  const copySlotIds = new Set<string>();
  const journalFamilies = new Set<string>();
  const deletionSlots = new Set<string>();
  const custodyIntent = (
    draft: VaultIntentDraft,
  ): VaultMigrationUpdate | undefined =>
    journals.reduce<VaultMigrationUpdate | undefined>(
      (bound, journal) => bound ?? journal.bindIntent(draft),
      undefined,
    );
  const { documents } = options;
  const beforeWrite: VaultBeforeWrite | undefined =
    documents &&
    ((entryId, next): void => {
      const entry = entries.get(entryId);
      if (!entry?.record) return;
      const { family, record } = entry;
      let old: Uint8Array | undefined;
      try {
        const keys = holder.keys();
        const fields = sealedFields(vaultId, record);
        const opened = keys && openVaultSecret(keys, fields, record.sealed);
        if (opened?.kind === 'opened') old = opened.material;
        documents.replaced(family, old, next);
      } catch {
        process.emitWarning(`A replaced ${family} document was not reported.`);
      } finally {
        if (old) zeroBytes(old);
      }
    });
  const writes = createVaultWritePath({
    beforeWrite,
    view,
    holder,
    store,
    clock,
    isCorrupt: (entry, keys) =>
      entry.record !== null && !verified(entry, entry.record, keys),
    readCommitted: async (entry) => {
      if (holder.keys() === null) await refreshed(holder.probeIfDue());
      return read(entry);
    },
    holdPut: options.holdPut,
    migrationIntent: (draft) =>
      pilot?.bindIntent(draft) ??
      copySlots.reduce<VaultMigrationUpdate | undefined>(
        (bound, copy) => bound ?? copy.bindIntent(draft),
        undefined,
      ) ??
      custodyIntent(draft) ??
      options.migrationIntent?.(draft),
    migrationAdmission: (family, key) => {
      if (
        !pilot &&
        family === 'copilot-account' &&
        key.startsWith(MIGRATION_IMPORT_PREFIX)
      )
        throw new CopilotAuthorityJournalError('unavailable');
      pilot?.admitKey(family, key);
    },
    onPutRefused: options.onPutRefused,
    holdDelete: options.holdDelete,
    custodyIntent,
    custodyCommit: (intent, revision) =>
      journals.every((journal) => journal.admitsCommit(intent, revision)),
    onDeleteRefused: options.onDeleteRefused,
  });

  return {
    vaultId,
    repository,
    openCopilotPilotState: (mode) => {
      pilot ??= createCopilotPilotComposition({
        store,
        keys: () => holder.keys(),
        writer: () => writes.writer('copilot-account'),
        reconcile: () => writes.reconcile(),
      });
      return pilot.open(mode);
    },
    openMigrationSlot: (slot) => {
      const keys = holder.keys();
      if (
        !keys ||
        keys.vaultId !== store.header?.vaultId ||
        journalFamilies.has(slot) ||
        deletionSlots.has(slot)
      )
        return null;
      copySlotIds.add(slot);
      const copy = createMigrationStorage(store, keys, {
        id: slot,
        copy: true,
        forgetImport: (family, key) => writes.forgetRetiredImport(family, key),
      });
      copySlots.push(copy);
      return copy;
    },
    openFamilyJournal: (family) => {
      if (
        family === 'copilot-account' ||
        copySlotIds.has(family) ||
        journalFamilies.has(family) ||
        deletionSlots.has(family)
      )
        return null;
      journalFamilies.add(family);
      const journal = createVaultFamilyJournal(store, family, () =>
        holder.keys(),
      );
      journals.push(journal);
      return journal;
    },
    openLegacyDeletionJournal: (slot) => {
      if (
        slot === COPILOT_MIGRATION_SLOT ||
        copySlotIds.has(slot) ||
        journalFamilies.has(slot) ||
        deletionSlots.has(slot)
      )
        return null;
      const reopened = (): void => {
        if (store.state === 'faulted') store.reopen();
      };
      const read = (): string | null => {
        reopened();
        return store.readMigrationJournal(slot);
      };
      try {
        read();
      } catch {
        return null;
      }
      deletionSlots.add(slot);
      return {
        slot,
        readStored: read,
        write: (expected, next) => {
          reopened();
          return (
            store.writeMigrationJournal({ expected, next, slot }).kind ===
            'written'
          );
        },
      };
    },
    refresh: () => refreshed(holder.refresh()),
    probeKeyIfDue: () => refreshed(holder.probeIfDue()),
    reconcile(): Promise<void> {
      try {
        writes.reconcile();
      } catch {}
      return Promise.resolve();
    },
    writer: (family) => writes.writer(family),
    dispose: () => holder.dispose(),
  };
}

export async function openVaultReadRepository(
  options: VaultReadRepositoryOptions,
): Promise<VaultReadOpenResult> {
  const { store, slots, signal } = options;
  const clock = options.clock ?? ((): Date => new Date());
  if (store.state !== 'open') return unavailable('store');
  let dataKey: Uint8Array | null = null;
  let header = store.header;
  if (header === null) {
    const initialized = await initializeVault(store, slots, signal);
    if (initialized.kind === 'blocked') return unavailable('init', initialized);
    if (initialized.kind !== 'initialized')
      return unavailable(initFailureStep(initialized.step));
    ({ header, dataKey } = initialized);
  }
  let view: VaultReadView;
  try {
    pruneExpiredTombstones(store, clock());
    if (!store.reopen()) throw new Error('The vault store is unavailable.');
    view = replayVaultStore(store, header.vaultId);
  } catch {
    if (dataKey) zeroBytes(dataKey);
    return unavailable('replay');
  }
  const holder = createVaultKeyHolder({
    slots,
    header,
    clock,
    probeTimeoutMs: options.probeTimeoutMs ?? PROBE_TIMEOUT_MS,
    minProbeIntervalMs: options.minProbeIntervalMs ?? MIN_PROBE_INTERVAL_MS,
  });
  const vault = createReadRepository(view, holder, store, {
    ...options,
    clock,
  });
  if (dataKey) holder.adopt(dataKey);
  else await vault.refresh();
  return { kind: 'opened', vault };
}
