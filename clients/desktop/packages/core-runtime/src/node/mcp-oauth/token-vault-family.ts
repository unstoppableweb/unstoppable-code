import { randomBytes, randomUUID } from 'node:crypto';
import type {
  VaultEntryMetadata,
  VaultFamilyWriter,
  VaultPutOutcome,
  VaultRepository,
  VaultSecretPin,
} from '../../vault/contracts';
import { resolveLegacyDataRootFilePaths } from '../secure-data-dir';
import type {
  IntegrationCredentialFamily,
  VaultFamilyMergeSeedResult,
  VaultFamilySeedSkipReason,
} from '../vault/credential-module';
import {
  MCP_OAUTH_TOKEN_AUTHORITY_PURPOSE,
  MCP_OAUTH_TOKENS_FAMILY_ROW,
  MCP_OAUTH_TOKENS_FILE,
  type DaemonVaultFamilyRow,
} from '../vault/families';
import {
  createVaultFamilyAuthority,
  type GitHubCredentialIdentity,
  type GitHubCredentialWrite,
} from '../vault/github-credential-authority';
import { createLegacyPatGenerationReader } from '../vault/legacy-pat-generation';
import {
  VAULT_FAMILY_OWNED_PUT_GENERATION,
  type VaultFamilyCustodyWriter,
  type VaultFamilyJournal,
  type VaultFamilyJournalRead,
} from '../vault/repository/family-custody';
import { McpOAuthTokenStoreUnavailableError } from './errors';
import type {
  McpOAuthTokenDocumentPort,
  McpOAuthTokenDocumentRead,
} from './token-authority';
import {
  isMcpOAuthTokenTombstone,
  mergeMcpOAuthTokenSeed,
  parseMcpOAuthTokenDocument,
  parseMcpOAuthTokenSeed,
  type McpOAuthTokenDocument,
  type McpOAuthTokenSeedEntry,
} from './token-document';

/*
 * CAN-10812 (CAN-10239 slice 2, S2-1): the `mcp-oauth-tokens` vault family.
 * Inert: only tests compose it, over an active copy of the reserved row; S2-3
 * composes the token authority over its document port in the daemon. Every
 * write puts the whole document through the family's one writer, bound to
 * its custody record (CAS on the record and the entry revision). The port's
 * write is the authority's own save (`by: 'set'`, the owned-put sentinel);
 * the seed's merge writes `by: 'seed'`, bound to the legacy generation it
 * imported. No error, result or log carries a token.
 */

/** The document doesn't fit the row's `maxBytes`; nothing was written. */
export class McpOAuthTokenDocumentTooLargeError extends Error {
  constructor() {
    super('The MCP sign-in document is too large to store.');
    this.name = 'McpOAuthTokenDocumentTooLargeError';
  }
}

export interface McpOAuthTokenVaultFamilyOptions {
  /** Default: the compiled row. Tests pass an active copy. */
  readonly row?: DaemonVaultFamilyRow;
  readonly identity: GitHubCredentialIdentity;
  readonly repository: () => Promise<VaultRepository>;
  readonly probeKeyIfDue: () => Promise<void>;
  /** Issued once by the vault: shared with the family authority here. */
  readonly writer: () => Promise<VaultFamilyWriter>;
  readonly journal: () => Promise<VaultFamilyJournal>;
  /** The legacy token file's generation ({@link createMcpOAuthTokenLegacyGeneration}). */
  readonly legacyGeneration: (
    source: GitHubCredentialIdentity,
  ) => Promise<string | null>;
  /** A seeded record's revision. Default: 16 random bytes, base64url. */
  readonly mintRevision?: () => string;
}

export interface McpOAuthTokenVaultFamily extends IntegrationCredentialFamily {
  /** The token authority's document (`McpOAuthTokenAuthority`'s `document`). */
  readonly document: McpOAuthTokenDocumentPort;
  readonly mergeSeed: (
    input: GitHubCredentialWrite,
  ) => Promise<VaultFamilyMergeSeedResult>;
}

/**
 * The files Electron main's token store reads, in its order
 * (`oauth-token-store.ts` `readStoredFile`): its secure folder's file, then,
 * only when that is missing, the data root's. Main never reads the internal
 * shared file it names: `migrateSecureStorageFile` ignores another build's
 * ciphertext (V-4), and the folder is null in every build. The first that
 * exists fences a seed.
 */
export function mcpOAuthTokenLegacyPaths(options: {
  readonly dataRoot: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
}): readonly string[] {
  return resolveLegacyDataRootFilePaths({
    dataRoot: options.dataRoot,
    environment: options.environment,
    fileName: MCP_OAUTH_TOKENS_FILE,
  });
}

/** The seed's fence: the SHA-256 of the first of main's token files that exists. */
export function createMcpOAuthTokenLegacyGeneration(options: {
  readonly identity: GitHubCredentialIdentity;
  readonly paths: readonly string[];
}): (source: GitHubCredentialIdentity) => Promise<string | null> {
  return createLegacyPatGenerationReader(options);
}

const WRITE_CONFLICT_RETRIES = 3;

function mintRevision(): string {
  return randomBytes(16).toString('base64url');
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

function pinOf(entry: VaultEntryMetadata): VaultSecretPin {
  return { ref: entry.ref, revision: entry.revision };
}

function samePin(a: VaultSecretPin, b: VaultSecretPin): boolean {
  return (
    a.ref.vaultId === b.ref.vaultId &&
    a.ref.entryId === b.ref.entryId &&
    a.revision === b.revision
  );
}

/** The port's opaque, non-secret revision: the entry's pin. */
function documentRevision(pin: VaultSecretPin): string {
  return `${pin.ref.entryId}@${String(pin.revision)}`;
}

function unavailable(): never {
  throw new McpOAuthTokenStoreUnavailableError();
}

/** The custody record to CAS on and the one entry it pins, if any. */
interface FamilyState {
  readonly stored: string | null;
  readonly entry: VaultEntryMetadata | undefined;
}

type PutResult =
  | { readonly kind: 'committed'; readonly revision: string }
  /** Not accepted: the record or entry moved since the read. */
  | { readonly kind: 'conflict' }
  /** `admit` answered false; nothing was written. */
  | { readonly kind: 'refused' }
  /** The legacy file moved before the put; nothing was written. */
  | { readonly kind: 'stale' }
  | { readonly kind: 'tooLarge' }
  /** Not accepted: the vault is locked or refused it. */
  | { readonly kind: 'unavailable' }
  /** The put may have committed. */
  | { readonly kind: 'unknown' };

const CONFLICT = Object.freeze({ kind: 'conflict' } as const);

export function createMcpOAuthTokenVaultFamily(
  options: McpOAuthTokenVaultFamilyOptions,
): McpOAuthTokenVaultFamily {
  const row = options.row ?? MCP_OAUTH_TOKENS_FAMILY_ROW;
  if (
    row.family !== MCP_OAUTH_TOKENS_FAMILY_ROW.family ||
    row.custody !== 'owned' ||
    row.seed !== 'newest-wins' ||
    row.journalSlot !== row.family ||
    row.label === null ||
    !row.readPurposes.includes(MCP_OAUTH_TOKEN_AUTHORITY_PURPOSE)
  )
    throw new TypeError('The MCP sign-in family is its own owned row.');
  const label = row.label;
  const identity = Object.freeze({
    brandId: options.identity.brandId,
    build: options.identity.build,
  });
  const mint = options.mintRevision ?? mintRevision;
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
  // Inert while reserved: S2-3 activates the row with its composition.
  const served = (): boolean =>
    row.state === 'active' &&
    Boolean(identity.brandId.trim() && identity.build.trim());

  // One read or put at a time: a put in flight holds its entry closed, so a
  // read or write beside it would see an outage instead of the new revision.
  let tail: Promise<unknown> = Promise.resolve();
  function exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = tail.then(run);
    tail = next.catch(() => undefined);
    return next;
  }

  /**
   * The record first, then the entries, as every journaled write reads them:
   * a write between the two moves the record, and the bound put's CAS
   * refuses. An entry its record doesn't pin, or can't be verified against,
   * is never read or replaced.
   */
  async function familyState(): Promise<FamilyState> {
    const custody = await journal();
    const repository = await options.repository();
    for (const probed of [false, true]) {
      const stored = custody.readStored();
      const entries = (await repository.list()).filter(
        (candidate) => candidate.family === row.family,
      );
      // Never pick a winner from a damaged family singleton.
      if (entries.length > 1) return unavailable();
      const [entry] = entries;
      if (!entry) {
        // A locked vault is an outage, never a signed-out family.
        if (repository.status().protection.state === 'available')
          return { stored, entry: undefined };
        if (!probed) await options.probeKeyIfDue();
        continue;
      }
      let read: VaultFamilyJournalRead;
      try {
        read = custody.decode(stored);
      } catch {
        return unavailable();
      }
      if (read.kind === 'locked') {
        if (!probed) await options.probeKeyIfDue();
        continue;
      }
      const { record } = read;
      if (
        record === null ||
        record.custody !== 'owned' ||
        !samePin(record.fence.pin, pinOf(entry)) ||
        entry.state !== 'available'
      )
        return unavailable();
      return { stored, entry };
    }
    return unavailable();
  }

  async function readDocument(): Promise<{
    readonly read: McpOAuthTokenDocumentRead;
    readonly state: FamilyState;
  }> {
    if (!served()) return unavailable();
    // A write landing between the list and the get moves the pin: read again.
    for (let attempt = 0; attempt < WRITE_CONFLICT_RETRIES; attempt += 1) {
      const state = await familyState();
      if (!state.entry)
        return { read: { document: null, revision: null }, state };
      const repository = await options.repository();
      const got = await repository.get(state.entry.ref);
      if (got.kind !== 'available') {
        if (got.kind === 'not_found') continue;
        return unavailable();
      }
      try {
        if (!samePin(got.pin, pinOf(state.entry))) continue;
        let document: McpOAuthTokenDocument;
        try {
          document = parseMcpOAuthTokenDocument(
            JSON.parse(Buffer.from(got.material).toString('utf8')),
          );
        } catch {
          // A document this build can't read is never replaced by a write.
          return unavailable();
        }
        return {
          read: { document, revision: documentRevision(got.pin) },
          state,
        };
      } finally {
        got.material.fill(0);
      }
    }
    return unavailable();
  }

  async function putDocument(
    document: McpOAuthTokenDocument,
    expectedRevision: string | null,
    binding: {
      readonly by: VaultFamilyCustodyWriter;
      readonly legacyGeneration: string;
      /** False when the legacy file moved: checked after every other wait. */
      readonly current?: () => Promise<boolean>;
    },
    admit?: () => boolean,
  ): Promise<PutResult> {
    if (!served()) return { kind: 'unavailable' };
    const material = Buffer.from(JSON.stringify(document), 'utf8');
    try {
      if (material.length > row.maxBytes) return { kind: 'tooLarge' };
      let state: FamilyState;
      try {
        state = await familyState();
      } catch {
        return { kind: 'unavailable' };
      }
      const current = state.entry ? documentRevision(pinOf(state.entry)) : null;
      if (current !== expectedRevision) return CONFLICT;
      const repository = await options.repository();
      if (repository.status().protection.state !== 'available')
        await options.probeKeyIfDue();
      const puts = await writer();
      const custody = await journal();
      // A clear main saved during the waits above must not be overwritten.
      if (binding.current && !(await binding.current()))
        return { kind: 'stale' };
      const idempotencyKey = randomUUID();
      const { entry } = state;
      // The admission instant: nothing awaits between it and the put, whose
      // acceptance is synchronous (the custody binding calls it in place).
      if (admit && !admit()) return { kind: 'refused' };
      let result: VaultPutOutcome;
      try {
        result = await custody.bind(
          idempotencyKey,
          {
            kind: 'put',
            expected: state.stored,
            custody: 'owned',
            source: identity,
            legacyGeneration: binding.legacyGeneration,
            by: binding.by,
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
              material,
              expiresAt: null,
              idempotencyKey,
            }),
        );
      } catch {
        // A throw once the bound put started may follow its commit.
        return { kind: 'unknown' };
      }
      switch (result.kind) {
        case 'committed':
          return { kind: 'committed', revision: documentRevision(result.pin) };
        case 'revision_conflict':
        case 'not_found':
          return CONFLICT;
        case 'refused':
          // The custody CAS refuses before acceptance when another write
          // moved the record; any other refusal is the vault's.
          if (
            result.reason === 'closure_unrecorded' &&
            custody.readStored() !== state.stored
          )
            return CONFLICT;
          return { kind: 'unavailable' };
        case 'blocked':
        case 'unavailable':
          return { kind: 'unavailable' };
        default:
          return { kind: 'unknown' };
      }
    } finally {
      material.fill(0);
    }
  }

  const document: McpOAuthTokenDocumentPort = {
    read: async () => (await exclusive(readDocument)).read,
    write: async (next, expectedRevision, admit) => {
      const put = await exclusive(() =>
        putDocument(
          next,
          expectedRevision,
          { by: 'set', legacyGeneration: VAULT_FAMILY_OWNED_PUT_GENERATION },
          admit,
        ),
      );
      switch (put.kind) {
        case 'committed':
          return { kind: 'committed', revision: put.revision };
        case 'conflict':
          return { kind: 'revision_conflict' };
        case 'refused':
          return { kind: 'refused' };
        case 'tooLarge':
          throw new McpOAuthTokenDocumentTooLargeError();
        default:
          // An outage throws: the authority reports unavailable, never signed out.
          return unavailable();
      }
    },
  };

  function skipReason(
    current: McpOAuthTokenDocument | null,
    key: string,
  ): VaultFamilySeedSkipReason {
    return isMcpOAuthTokenTombstone(current?.records[key])
      ? 'cleared'
      : 'notNewer';
  }

  async function mergeSeed(
    input: GitHubCredentialWrite,
  ): Promise<VaultFamilyMergeSeedResult> {
    const material = Uint8Array.from(input.material);
    const generation = input.legacyGeneration;
    const stillCurrent = async (): Promise<boolean> =>
      (await options.legacyGeneration(identity)) === generation;
    try {
      if (
        !served() ||
        input.source.brandId !== identity.brandId ||
        input.source.build !== identity.build ||
        !generation ||
        !material.length ||
        material.length > row.maxBytes
      )
        return { kind: 'blocked', reason: 'denied' };
      let seed: Readonly<Record<string, McpOAuthTokenSeedEntry>>;
      try {
        seed = parseMcpOAuthTokenSeed(
          JSON.parse(Buffer.from(material).toString('utf8')),
        );
      } catch {
        return { kind: 'blocked', reason: 'denied' };
      }
      for (let attempt = 0; attempt < WRITE_CONFLICT_RETRIES; attempt += 1) {
        let current: McpOAuthTokenDocumentRead;
        try {
          current = (await exclusive(readDocument)).read;
        } catch {
          return { kind: 'blocked', reason: 'unavailable' };
        }
        let fresh: boolean;
        try {
          fresh = await stillCurrent();
        } catch {
          return { kind: 'blocked', reason: 'unavailable' };
        }
        // The file changed since the module checked it: a newer seed follows.
        if (!fresh) return { kind: 'staleGeneration' };
        const merged = mergeMcpOAuthTokenSeed(current.document, seed, mint);
        const adopted = new Set(merged.adopted);
        const skipped = Object.keys(seed)
          .filter((key) => !adopted.has(key))
          .map((key) => ({ key, reason: skipReason(current.document, key) }));
        if (merged.adopted.length === 0)
          return {
            kind: 'merged',
            outcome: 'unchanged',
            imported: [],
            skipped,
          };
        let put: PutResult;
        try {
          put = await exclusive(() =>
            putDocument(merged.document, current.revision, {
              by: 'seed',
              legacyGeneration: generation,
              current: stillCurrent,
            }),
          );
        } catch {
          // Thrown before the bound put: its writer or journal wasn't
          // issued, or the legacy file couldn't be read.
          return { kind: 'blocked', reason: 'unavailable' };
        }
        switch (put.kind) {
          case 'committed':
            return {
              kind: 'merged',
              outcome: 'committed',
              imported: merged.adopted,
              skipped,
            };
          case 'conflict':
            continue;
          case 'stale':
            return { kind: 'staleGeneration' };
          case 'tooLarge':
          case 'refused':
            return { kind: 'blocked', reason: 'denied' };
          case 'unavailable':
            return { kind: 'blocked', reason: 'unavailable' };
          default:
            return { kind: 'blocked', reason: 'unconfirmed' };
        }
      }
      return { kind: 'blocked', reason: 'unconfirmed' };
    } finally {
      material.fill(0);
    }
  }

  return {
    row,
    authority,
    legacyGeneration: options.legacyGeneration,
    document,
    mergeSeed,
  };
}
