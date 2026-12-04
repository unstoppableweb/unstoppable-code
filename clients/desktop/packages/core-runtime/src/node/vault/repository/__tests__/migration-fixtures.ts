import { createHash, generateKeyPairSync } from 'node:crypto';
import type { VaultKeyHolder } from '../key-holder';
import type {
  VaultFamilyWriter,
  VaultPutRequest,
  VaultRepository,
  VaultSecretRef,
} from '../../../../vault/contracts';
import { openVaultSecret } from '../sealed-secret';
import {
  createMigrationStorage,
  type MigrationStorage,
} from '../migration-storage';
import { createVaultWritePath, type VaultPutHooks } from '../put-path';
import type { VaultDeleteHooks } from '../delete-path';
import { replayVaultStore, type VaultReadView } from '../read-view';
import type { VaultStore } from '../store';
import { deriveVaultSubkeys, type VaultSubkeys } from '../vault-keys';
import { STORE_VAULT_ID } from './store-fixtures';

export const migrationIdentity = {
  brand: 'canopy',
  build: 'internal',
  sourceFlavor: 'canopy-internal',
  sourceMode: 'development',
  slot: 'copilot-account',
  generation: 'ciphertext-generation-1',
} as const;

export interface MigrationFixture {
  readonly keys: VaultSubkeys;
  readonly migration: MigrationStorage;
  readonly writer: VaultFamilyWriter;
  readonly github: VaultFamilyWriter;
}

export function migrationFixture(
  store: VaultStore,
  hooks: VaultPutHooks & VaultDeleteHooks = {},
): MigrationFixture {
  const keys = deriveVaultSubkeys(new Uint8Array(32).fill(53), STORE_VAULT_ID);
  const migration = createMigrationStorage(store, keys);
  const holder: VaultKeyHolder = {
    keys: () => keys,
    entryBlock: () => null,
    status: () => ({
      protection: { state: 'available', backend: 'macos_keychain' },
      observedAt: null,
    }),
    probeIfDue: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
    adopt: () => undefined,
    dispose: () => undefined,
  };
  const writes = createVaultWritePath({
    store,
    holder,
    view: replayVaultStore(store, STORE_VAULT_ID),
    clock: () => new Date('2026-11-06T12:00:00Z'),
    isCorrupt: () => false,
    migrationIntent: migration.bindIntent,
    ...hooks,
  });
  return {
    keys,
    migration,
    writer: writes.writer('copilot-account'),
    github: writes.writer('github-pat'),
  };
}
/** A fake ADR 7 copy slot; storage never consults the slot catalog. */
export const COPY_SLOT = { id: 'test-copy-slot', copy: true } as const;
export const copyIdentity = {
  ...migrationIdentity,
  slot: COPY_SLOT.id,
  generation: 'device-id-1',
} as const;

export interface CopySlotFixture {
  readonly keys: VaultSubkeys;
  /** The write path's live view, as this process's readers see it. */
  readonly view: VaultReadView;
  readonly copilot: MigrationStorage;
  readonly copy: MigrationStorage;
  readonly copilotWriter: VaultFamilyWriter;
  readonly copyWriter: VaultFamilyWriter;
  /** Reads the store's entries with material, as a trusted reader would. */
  readonly repository: Pick<VaultRepository, 'list' | 'get'>;
  /** The write path's trusted reconcile, as a reopen-and-reconcile runs it. */
  reconcile(): void;
}

/** Copilot and a copy slot on one store, each with its own journal. */
export function copySlotFixture(
  store: VaultStore,
  hooks: VaultPutHooks = {},
  slot: { readonly id: string; readonly copy: true } = COPY_SLOT,
): CopySlotFixture {
  const keys = deriveVaultSubkeys(new Uint8Array(32).fill(53), STORE_VAULT_ID);
  const view = replayVaultStore(store, STORE_VAULT_ID);
  const copilot = createMigrationStorage(store, keys);
  const copy = createMigrationStorage(store, keys, {
    ...slot,
    // Runs only from prepare, after the write path below exists.
    forgetImport: (family, key) => writes.forgetRetiredImport(family, key),
  });
  const writes = createVaultWritePath({
    store,
    holder: {
      keys: () => keys,
      entryBlock: () => null,
      status: () => ({
        protection: { state: 'available', backend: 'macos_keychain' },
        observedAt: null,
      }),
      probeIfDue: () => Promise.resolve(),
      refresh: () => Promise.resolve(),
      adopt: () => undefined,
      dispose: () => undefined,
    },
    view,
    clock: () => new Date('2026-11-06T12:00:00Z'),
    isCorrupt: () => false,
    migrationIntent: (draft) =>
      copilot.bindIntent(draft) ?? copy.bindIntent(draft),
    ...hooks,
  });
  return {
    keys,
    view,
    copilot,
    copy,
    copilotWriter: writes.writer('copilot-account'),
    copyWriter: writes.writer(slot.id),
    repository: storeRepository(store, keys),
    reconcile: () => writes.reconcile(),
  };
}

function storeRepository(
  store: VaultStore,
  keys: VaultSubkeys,
): Pick<VaultRepository, 'list' | 'get'> {
  return {
    list: () =>
      Promise.resolve(
        store.listEntries().map((entry) => ({
          ref: { vaultId: keys.vaultId, entryId: entry.entryId },
          family: entry.family,
          label: entry.label,
          revision: entry.revision,
          state: 'available' as const,
          expiresAt: entry.expiresAt,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        })),
      ),
    get: (ref) => {
      const entry = store.readEntry(ref.entryId);
      if (!entry)
        return Promise.resolve({ kind: 'not_found', reason: 'absent' });
      const opened = openVaultSecret(
        keys,
        { ...entry, vaultId: keys.vaultId },
        entry.sealed,
      );
      return Promise.resolve(
        opened.kind === 'opened'
          ? {
              kind: 'available',
              pin: { ref, revision: entry.revision },
              material: opened.material,
            }
          : { kind: 'blocked', reason: 'corrupt' },
      );
    },
  };
}

/** A copy-slot import: a create, or a generation-checked replace. */
export function copyImportRequest(
  key: string,
  bytes: string,
  replace?: { readonly ref: VaultSecretRef; readonly expectedRevision: number },
): VaultPutRequest {
  const common = {
    idempotencyKey: key,
    label: 'Remote Control device key',
    expiresAt: null,
    material: new TextEncoder().encode(bytes),
  } as const;
  return replace
    ? { ...common, ...replace }
    : {
        ...common,
        family: COPY_SLOT.id,
        entryId: null,
        expectedRevision: null,
      };
}

export function importRequest(
  key: string,
): Extract<VaultPutRequest, { readonly entryId: null }> {
  return {
    entryId: null,
    family: 'copilot-account',
    expectedRevision: null,
    idempotencyKey: key,
    label: 'Copilot',
    expiresAt: null,
    material: new TextEncoder().encode('credential-sentinel'),
  } as const;
}

/** A fresh device key, and its device ID by Electron's rule over the SPKI form. */
export function deviceKey(): { pkcs8: Buffer; id: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return {
    pkcs8: privateKey.export({ format: 'der', type: 'pkcs8' }),
    publicKey: raw.toString('base64url'),
    id: createHash('sha256')
      .update(raw)
      .digest()
      .subarray(0, 16)
      .toString('base64url'),
  };
}
