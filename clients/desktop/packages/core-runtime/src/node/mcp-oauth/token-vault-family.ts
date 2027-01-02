import { randomBytes, randomUUID } from 'node:crypto';
import type {
  VaultEntryMetadata,
  VaultFamilyRecoveryWriter,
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

export class McpOAuthTokenDocumentTooLargeError extends Error {
  constructor() {
    super('The MCP sign-in document is too large to store.');
    this.name = 'McpOAuthTokenDocumentTooLargeError';
  }
}

export interface McpOAuthTokenVaultFamilyOptions {
  readonly row?: DaemonVaultFamilyRow;
  readonly identity: GitHubCredentialIdentity;
  readonly repository: () => Promise<VaultRepository>;
  readonly probeKeyIfDue: () => Promise<void>;
  readonly writer: () => Promise<VaultFamilyRecoveryWriter>;
  readonly journal: () => Promise<VaultFamilyJournal>;
  readonly legacyGeneration: (
    source: GitHubCredentialIdentity,
  ) => Promise<string | null>;
  readonly mintRevision?: () => string;
}

export interface McpOAuthTokenVaultFamily extends IntegrationCredentialFamily {
  readonly document: McpOAuthTokenDocumentPort;
  readonly mergeSeed: (
    input: GitHubCredentialWrite,
  ) => Promise<VaultFamilyMergeSeedResult>;
}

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

function documentRevision(pin: VaultSecretPin): string {
  return `${pin.ref.entryId}@${String(pin.revision)}`;
}

function unavailable(): never {
  throw new McpOAuthTokenStoreUnavailableError();
}

interface FamilyState {
  readonly stored: string | null;
  readonly entry: VaultEntryMetadata | undefined;
  readonly pending?: { readonly intent: string; readonly empty: boolean };
}

type PutResult =
  | { readonly kind: 'committed'; readonly revision: string }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'tooLarge' }
  | { readonly kind: 'unavailable' }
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
  const served = (): boolean =>
    row.state === 'active' &&
    Boolean(identity.brandId.trim() && identity.build.trim());

  let tail: Promise<unknown> = Promise.resolve();
  function exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = tail.then(run);
    tail = next.catch(() => undefined);
    return next;
  }

  async function familyState(): Promise<FamilyState> {
    const custody = await journal();
    const repository = await options.repository();
    for (const probed of [false, true]) {
      const stored = custody.readStored();
      const entries = (await repository.list()).filter(
        (candidate) => candidate.family === row.family,
      );
      if (entries.length > 1) return unavailable();
      const [entry] = entries;
      if (!entry) {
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
      if (record === null || record.custody !== 'owned') return unavailable();
      if (entry.state === 'unconfirmed') {
        const pending = await recoverable(entry, record.intent);
        const { pin } = record.fence;
        const successor =
          pending !== null &&
          pin.ref.vaultId === entry.ref.vaultId &&
          pin.ref.entryId === entry.ref.entryId &&
          (pin.revision === entry.revision + 1 ||
            (pending.empty && pin.revision === entry.revision));
        if (!successor) return unavailable();
        return { stored, entry, pending };
      }
      if (
        !samePin(record.fence.pin, pinOf(entry)) ||
        entry.state !== 'available'
      )
        return unavailable();
      return { stored, entry };
    }
    return unavailable();
  }

  async function recoverable(
    entry: VaultEntryMetadata,
    intent: string,
  ): Promise<{ readonly intent: string; readonly empty: boolean } | null> {
    const read = await (await writer()).readLastCommitted(entry.ref);
    switch (read.kind) {
      case 'available':
        read.material.fill(0);
        return read.pendingIntent === intent && samePin(read.pin, pinOf(entry))
          ? { intent, empty: false }
          : null;
      case 'empty':
        return read.pendingIntent === intent && entry.revision === 0
          ? { intent, empty: true }
          : null;
      default:
        return null;
    }
  }

  async function lastCommitted(
    state: FamilyState & { readonly entry: VaultEntryMetadata },
  ): Promise<Uint8Array | 'moved' | null> {
    const read = await (await writer()).readLastCommitted(state.entry.ref);
    if (read.kind !== 'available') return read.kind === 'open' ? 'moved' : null;
    if (
      read.pendingIntent === state.pending?.intent &&
      samePin(read.pin, pinOf(state.entry))
    )
      return read.material;
    read.material.fill(0);
    return 'moved';
  }

  async function readDocument(): Promise<{
    readonly read: McpOAuthTokenDocumentRead;
    readonly state: FamilyState;
  }> {
    if (!served()) return unavailable();
    for (let attempt = 0; attempt < WRITE_CONFLICT_RETRIES; attempt += 1) {
      const state = await familyState();
      const { entry } = state;
      if (!entry || state.pending?.empty)
        return { read: { document: null, revision: null }, state };
      let material: Uint8Array;
      if (state.pending) {
        const last = await lastCommitted({ ...state, entry });
        if (last === 'moved') continue;
        if (last === null) return unavailable();
        material = last;
      } else {
        const got = await (await options.repository()).get(entry.ref);
        if (got.kind !== 'available') {
          if (got.kind === 'not_found') continue;
          return unavailable();
        }
        if (!samePin(got.pin, pinOf(entry))) {
          got.material.fill(0);
          continue;
        }
        material = got.material;
      }
      try {
        let document: McpOAuthTokenDocument;
        try {
          document = parseMcpOAuthTokenDocument(
            JSON.parse(Buffer.from(material).toString('utf8')),
          );
        } catch {
          return unavailable();
        }
        return {
          read: { document, revision: documentRevision(pinOf(entry)) },
          state,
        };
      } finally {
        material.fill(0);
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
      const current =
        state.entry && !state.pending?.empty
          ? documentRevision(pinOf(state.entry))
          : null;
      if (current !== expectedRevision) return CONFLICT;
      const repository = await options.repository();
      if (repository.status().protection.state !== 'available')
        await options.probeKeyIfDue();
      const puts = await writer();
      const custody = await journal();
      if (binding.current && !(await binding.current()))
        return { kind: 'stale' };
      const idempotencyKey = randomUUID();
      const { entry } = state;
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
        return { kind: 'unknown' };
      }
      switch (result.kind) {
        case 'committed':
          return { kind: 'committed', revision: documentRevision(result.pin) };
        case 'revision_conflict':
        case 'not_found':
          return CONFLICT;
        case 'refused':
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
