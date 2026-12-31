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

export type ModelGatewayFamilyPutResult =
  | { readonly kind: 'committed' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'outcomeUnknown' };

export interface ModelGatewayFamilyPut {
  put(material: Uint8Array): Promise<ModelGatewayFamilyPutResult>;
}

export interface ModelGatewayCustodyFamily extends IntegrationCredentialFamily {
  readonly put: ModelGatewayFamilyPut;
  unseeded(): Promise<boolean>;
  awaitsSeed(): Promise<boolean>;
  importedFrom(generation: string): Promise<boolean>;
}

export interface ModelGatewayCustodyFamilyOptions {
  readonly row: DaemonVaultFamilyRow;
  readonly identity: GitHubCredentialIdentity;
  readonly repository: () => Promise<VaultRepository>;
  readonly probeKeyIfDue: () => Promise<void>;
  readonly writer: () => Promise<VaultFamilyWriter>;
  readonly journal: () => Promise<VaultFamilyJournal>;
  readonly legacyGeneration: (
    source: GitHubCredentialIdentity,
  ) => Promise<string | null>;
}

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
    const read = await storedRecord(custody);
    if (read.kind === 'locked') return UNAVAILABLE;
    const entries: readonly VaultEntryMetadata[] = (
      await repository.list()
    ).filter((candidate) => candidate.family === row.family);
    if (entries.length > 1) return FAILED;
    const [entry] = entries;
    if (repository.status().protection.state !== 'available')
      await options.probeKeyIfDue();
    const puts = await writer();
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
        return OUTCOME_UNKNOWN;
      }
      switch (result.kind) {
        case 'committed':
          return { kind: 'committed' };
        case 'outcome_unknown':
          return OUTCOME_UNKNOWN;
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

  async function unseeded(): Promise<boolean> {
    if ((await journal()).readStored() !== null) return false;
    const repository = await options.repository();
    return !(await repository.list()).some(
      (candidate) => candidate.family === row.family,
    );
  }

  let seen = false;
  async function awaitsSeed(): Promise<boolean> {
    if (seen) return false;
    if (
      (await unseeded()) &&
      (await options.legacyGeneration(identity)) !== null
    )
      return true;
    seen = true;
    return false;
  }

  return {
    row,
    authority,
    legacyGeneration: options.legacyGeneration,
    put: {
      put: (material) => put(material).catch(() => UNAVAILABLE),
    },
    unseeded,
    awaitsSeed,
    importedFrom: (generation) => authority.importedFrom(generation),
  };
}
