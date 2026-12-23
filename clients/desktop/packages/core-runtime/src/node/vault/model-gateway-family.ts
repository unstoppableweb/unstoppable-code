import { randomUUID } from 'node:crypto';
import type {
  VaultEntryMetadata,
  VaultFamilyWriter,
  VaultRepository,
} from '../../vault/contracts';
import type { IntegrationCredentialFamily } from './credential-module';
import type { DaemonVaultFamilyRow } from './families';
import {
  createVaultFamilyAuthority,
  type GitHubCredentialIdentity,
} from './github-credential-authority';
import {
  VAULT_FAMILY_OWNED_PUT_GENERATION,
  VaultFamilyCustodyError,
  type VaultFamilyJournal,
} from './repository/family-custody';

/*
 * CAN-10597 (G-1): the gateway custody's own whole-document put. The custody
 * rewrites its document under its own queue, so its write needs no legacy
 * generation: it binds the custody record itself, CAS on the record it read,
 * exactly as a journaled set does, under the shared owned-put sentinel
 * (`VAULT_FAMILY_OWNED_PUT_GENERATION`). The family authority keeps resolve,
 * presence, clear and the create-only seed; both share the one writer and
 * journal the vault issues.
 */

export type ModelGatewayFamilyPutResult =
  | { readonly kind: 'committed' }
  /** Nothing was written: the vault is locked, unreadable or refused it. */
  | { readonly kind: 'unavailable' }
  /** The family's state can't take a put (damaged, or the put was refused). */
  | { readonly kind: 'failed' }
  /**
   * The put may have committed. The vault keeps the entry unconfirmed until
   * its reconciliation; nothing here retries or reconciles it.
   */
  | { readonly kind: 'outcomeUnknown' };

export interface ModelGatewayFamilyPut {
  /**
   * Replace the family's one copy with `material`. Called only under the
   * custody's queue; the caller keeps (and zeroes) its buffer.
   */
  put(material: Uint8Array): Promise<ModelGatewayFamilyPutResult>;
}

export interface ModelGatewayCustodyFamily extends IntegrationCredentialFamily {
  readonly put: ModelGatewayFamilyPut;
  /**
   * CAN-10598 (G-2a): true while the vault has never held this family (no
   * entry and no custody record, not even a cleared one) and main's legacy
   * file exists, so an empty read would hide keys main still holds. The
   * file's version is never read: a newer writer's file keeps the guard on
   * until main seeds it or repairs it. A throw (an unreadable file or
   * record) is the caller's storage failure. Once false it stays false for
   * this process: with the custody served nothing writes the legacy file.
   */
  unseeded(): Promise<boolean>;
}

export interface ModelGatewayCustodyFamilyOptions {
  readonly row: DaemonVaultFamilyRow;
  readonly identity: GitHubCredentialIdentity;
  readonly repository: () => Promise<VaultRepository>;
  readonly probeKeyIfDue: () => Promise<void>;
  /** Issued once by the vault: shared with the family authority here. */
  readonly writer: () => Promise<VaultFamilyWriter>;
  readonly journal: () => Promise<VaultFamilyJournal>;
  /** The seed's legacy file generation. */
  readonly legacyGeneration: (
    source: GitHubCredentialIdentity,
  ) => Promise<string | null>;
}

/** One issue per family; a failed issue is retried by the next call. */
function issuedOnce<T>(issue: () => Promise<T>): () => Promise<T> {
  let issued: Promise<T> | undefined;
  return () => {
    issued ??= issue().catch((error: unknown) => {
      issued = undefined;
      throw error;
    });
    return issued;
  };
}

const UNAVAILABLE = Object.freeze({ kind: 'unavailable' } as const);
const FAILED = Object.freeze({ kind: 'failed' } as const);
const OUTCOME_UNKNOWN = Object.freeze({ kind: 'outcomeUnknown' } as const);

function labelOf(row: DaemonVaultFamilyRow): string {
  if (row.label === null) throw new TypeError('A gateway family has a label.');
  return row.label;
}

/** A gateway family: its owned authority, seed generation and custody put. */
export function createModelGatewayCustodyFamily(
  options: ModelGatewayCustodyFamilyOptions,
): ModelGatewayCustodyFamily {
  const { row } = options;
  if (row.custody !== 'owned' || row.journalSlot !== row.family)
    throw new TypeError('A gateway family is owned and journaled.');
  const label = labelOf(row);
  const identity = Object.freeze({
    brandId: options.identity.brandId,
    build: options.identity.build,
  });
  const writer = issuedOnce(options.writer);
  const journal = issuedOnce(options.journal);
  const authority = createVaultFamilyAuthority({
    row,
    identity,
    repository: options.repository,
    probeKeyIfDue: options.probeKeyIfDue,
    writer,
    journal,
    legacyGeneration: options.legacyGeneration,
  });

  /** The raw record to CAS on, after a probe for a record it can't verify. */
  async function storedRecord(
    custody: VaultFamilyJournal,
  ): Promise<
    | { readonly kind: 'stored'; readonly stored: string | null }
    | { readonly kind: 'locked' }
  > {
    for (const probed of [false, true]) {
      const stored = custody.readStored();
      try {
        if (custody.decode(stored).kind === 'read')
          return { kind: 'stored', stored };
      } catch (error) {
        // A record this row can't read is replaced on its raw bytes, as a
        // journaled set replaces it; the CAS still fences the put.
        if (error instanceof VaultFamilyCustodyError)
          return { kind: 'stored', stored };
        throw error;
      }
      if (!probed) await options.probeKeyIfDue();
    }
    return { kind: 'locked' };
  }

  async function put(
    material: Uint8Array,
  ): Promise<ModelGatewayFamilyPutResult> {
    if (
      !identity.brandId.trim() ||
      !identity.build.trim() ||
      !material.length ||
      material.length > row.maxBytes
    )
      return FAILED;
    const repository = await options.repository();
    const custody = await journal();
    // The record first, then the entries: a write between them moves the
    // record, and the bound put's CAS refuses.
    const read = await storedRecord(custody);
    if (read.kind === 'locked') return UNAVAILABLE;
    const entries: readonly VaultEntryMetadata[] = (
      await repository.list()
    ).filter((candidate) => candidate.family === row.family);
    // Never pick a winner from a damaged family singleton.
    if (entries.length > 1) return FAILED;
    const [entry] = entries;
    if (repository.status().protection.state !== 'available')
      await options.probeKeyIfDue();
    const puts = await writer();
    // Each put is its own read-modify-write and never retried here.
    const idempotencyKey = randomUUID();
    const copy = Uint8Array.from(material);
    try {
      let result: Awaited<ReturnType<typeof puts.put>>;
      try {
        result = await custody.bind(
          idempotencyKey,
          {
            kind: 'put',
            expected: read.stored,
            custody: 'owned',
            source: identity,
            legacyGeneration: VAULT_FAMILY_OWNED_PUT_GENERATION,
            by: 'set',
          },
          () =>
            puts.put({
              ...(entry
                ? { ref: entry.ref, expectedRevision: entry.revision }
                : {
                    entryId: null,
                    expectedRevision: null,
                    family: row.family,
                  }),
              label,
              material: copy,
              expiresAt: null,
              idempotencyKey,
            }),
        );
      } catch {
        // A throw once the bound put started may follow its commit.
        return OUTCOME_UNKNOWN;
      }
      switch (result.kind) {
        case 'committed':
          return { kind: 'committed' };
        case 'outcome_unknown':
          return OUTCOME_UNKNOWN;
        // Not accepted, or the commit never reached the store.
        case 'blocked':
        case 'unavailable':
          return UNAVAILABLE;
        default:
          return FAILED;
      }
    } finally {
      copy.fill(0);
    }
  }

  /** Set once the family is seen held, cleared or without a legacy file. */
  let seen = false;
  async function unseeded(): Promise<boolean> {
    if (seen) return false;
    // Any record counts, the cleared marker included: a cleared family is
    // the owner's choice, never an unseeded one.
    if ((await journal()).readStored() !== null) {
      seen = true;
      return false;
    }
    const repository = await options.repository();
    if (
      (await repository.list()).some(
        (candidate) => candidate.family === row.family,
      ) ||
      (await options.legacyGeneration(identity)) === null
    ) {
      seen = true;
      return false;
    }
    return true;
  }

  return {
    row,
    authority,
    legacyGeneration: options.legacyGeneration,
    put: {
      put: (material) => put(material).catch(() => UNAVAILABLE),
    },
    unseeded,
  };
}
