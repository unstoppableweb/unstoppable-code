import { createGitHubCredentialLeasePort } from '../../git/github-credential-lease';
// CAN-4109: the daemon's pull request reads lease the stored GitHub token
// under the `github-api` purpose, one dispatch and one operation at a time;
// the Git purposes and Git operations never cross over (CAN-9912).
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import {
  deriveVaultSeedKey,
  openVaultFamilySeed,
  sealVaultFamilySeed,
} from '@canopy/core-transport';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type GitHubCredentialLeasePort,
  type GitHubCredentialLeaseRequest,
  type GitHubCredentialPurpose,
} from '../../git/github-credential-lease';
import { createFakeSecretProtection } from '../../../platform/testing/fake-secret-protection';
import { createDaemonVault, type DaemonVault } from '../daemon-vault';
import {
  createGitHubCredentialAuthority,
  createVaultFamilyAuthority,
  type GitHubCredentialAuthority,
} from '../github-credential-authority';
import { createGitHubCredentialFenceStore } from '../github-credential-fence-store';
import {
  DAEMON_VAULT_FAMILY_ROWS,
  GITHUB_PAT_OWNED_FAMILY_ROW,
  type DaemonVaultFamily,
  type DaemonVaultFamilyRow,
} from '../families';
import {
  openVaultReadRepository,
  type VaultReadRepository,
} from '../repository/read-repository';
import {
  recordingSecureFiles,
  storeFixtureClock,
  storeFolder,
  type StoreFolder,
} from '../repository/__tests__/store-fixtures';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import {
  CORE_VAULT_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_QUERY_DEFINITIONS,
  VaultEntryMetadataSchema,
} from '@canopy/protocol/canopy-core';
import type {
  VaultFamilyWriter,
  VaultPutOutcome,
  VaultRepository,
} from '../../../vault/contracts';
import { createMemoryVaultRepository } from '../../../vault/testing/memory-repository';
import { createCopilotVaultGrantAuthority } from '../copilot-grant-authority';
import type {
  CopilotVaultGrantAuthority,
  CopilotAuthorityJournal,
  CopilotAuthorityRecord,
  CopilotGrantAuthorityOptions,
  CopilotGrantHead,
  CopilotGrantResult,
  CopilotVaultGrant,
} from '../copilot-grant-contracts';
import { createCopilotImportControls } from '../copilot-import';
import {
  COPILOT_LEGACY_CREDENTIAL_FILE,
  createCopilotLegacyGenerationReader,
  createCopilotSealedImport,
  type CopilotSealedImport,
  type CopilotSealedImportEpoch,
  type CopilotSealedImportSelection,
  type CopilotSealedImportRequest,
  type CopilotSealedImportResult,
} from '../copilot-sealed-import';
import {
  COPILOT_SEALED_IMPORT_FAMILY,
  createCopilotSealedImportModule,
} from '../copilot-sealed-import-module';
import type { RuntimeModule } from '../../../kernel/runtime-profile-graph';
import {
  createCopilotMigrationUse,
  type CopilotUseCompletion,
} from '../copilot-use';
import type { MigrationLineageContext } from '../migration-ports';
import type { CopilotPilotState } from '../repository/copilot-pilot-state';
import type { CopilotHostSelection } from '@canopy/protocol/copilot-selection';
import type { VaultStore } from '../repository/store';

const identity = { brandId: 'canopy', build: 'development' };
const READS = [
  'core.pullRequest.get',
  'core.pullRequest.list',
  'core.pullRequest.mergeQueue.get',
] as const;

let root: string;
let vault: DaemonVault;
let authority: GitHubCredentialAuthority;
let leases: GitHubCredentialLeasePort;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'github-api-lease-'));
  const secureFiles = {
    ...recordingSecureFiles(),
    rename: async (move: {
      from: string;
      to: string;
    }): Promise<{ kind: 'renamed'; sourceState: 'removed' }> => {
      await rename(move.from, move.to);
      return { kind: 'renamed', sourceState: 'removed' };
    },
  };
  vault = createDaemonVault({
    secureDataRoot: root,
    platform: { os: 'darwin', secureFiles },
    slots: createFakeSecretProtection({ backend: 'macos_keychain' }).port,
  });
  const repository = await vault.repository();
  const writer = await vault.writer('github-pat');
  authority = createGitHubCredentialAuthority({
    identity,
    repository: () => Promise.resolve(repository),
    probeKeyIfDue: () => vault.probeKeyIfDue(),
    writer: () => Promise.resolve(writer),
    fences: createGitHubCredentialFenceStore({
      secureDataRoot: root,
      secureFiles,
    }),
    legacyGeneration: () => Promise.resolve('one'),
  });
  leases = createGitHubCredentialLeasePort({ source: authority });
  expect(
    await authority.set({
      source: identity,
      legacyGeneration: 'one',
      material: Buffer.from('test-only-pat'),
    }),
  ).toEqual({ kind: 'committed' });
});

afterEach(async () => {
  await vault.dispose();
  await rm(root, { recursive: true, force: true });
});

function readRequest(
  operation: (typeof READS)[number],
  key = 'dispatch-one',
): GitHubCredentialLeaseRequest {
  return {
    purpose: 'github-api',
    audience: { operation, key },
    expiresAt: performance.now() + 30_000,
  };
}

describe('the github-api credential purpose (CAN-4109)', () => {
  it.each(READS)(
    'leases the stored token once for %s, then refuses a second delivery',
    async (operation) => {
      const request = readRequest(operation);
      const minted = await leases.mint(request);
      if (minted.kind !== 'minted') throw new Error(minted.reason);
      expect(minted.lease.audience).toEqual(request.audience);
      const seen: string[] = [];
      expect(
        await minted.lease.deliver(request, (material) => {
          seen.push(Buffer.from(material).toString());
          return 'sent';
        }),
      ).toEqual({ kind: 'delivered', value: 'sent' });
      expect(seen).toEqual(['test-only-pat']);
      expect(await minted.lease.deliver(request, () => 'again')).toEqual({
        kind: 'refused',
        reason: 'consumed',
      });
    },
  );

  it('refuses github-api for a Git operation and the Git purposes for a read', async () => {
    for (const operation of [
      'worker.git.push',
      'worker.git.fetch',
      'worker.git.pull',
    ] as const)
      expect(
        await leases.mint({
          ...readRequest('core.pullRequest.get'),
          audience: { operation, key: 'dispatch-one' },
        }),
      ).toEqual({ kind: 'refused', reason: 'purpose' });
    for (const purpose of ['git-push', 'git-fetch'] as const)
      for (const operation of READS)
        expect(
          await leases.mint({ ...readRequest(operation), purpose }),
        ).toEqual({ kind: 'refused', reason: 'purpose' });
  });

  it('delivers only to the dispatch and operation it was minted for', async () => {
    const request = readRequest('core.pullRequest.get');
    for (const recipient of [
      readRequest('core.pullRequest.list'),
      readRequest('core.pullRequest.get', 'dispatch-two'),
    ]) {
      const minted = await leases.mint(request);
      if (minted.kind !== 'minted') throw new Error(minted.reason);
      const spawn = jest.fn();
      expect(await minted.lease.deliver(recipient, spawn)).toEqual({
        kind: 'refused',
        reason: 'audience',
      });
      expect(spawn).not.toHaveBeenCalled();
    }
  });

  it('refuses a read lease without a dispatch key', async () => {
    expect(await leases.mint(readRequest('core.pullRequest.get', ' '))).toEqual(
      { kind: 'refused', reason: 'audience' },
    );
  });
});

const WRITES = [
  'core.pullRequest.create',
  'core.pullRequest.update',
  'core.pullRequest.merge',
  // CAN-9912 (Ruling 13:12 Dec 15): every pull request write leases the same
  // way, so the gh fallback serves these as it serves create and update.
  'core.pullRequest.close',
  'core.pullRequest.reopen',
  'core.pullRequest.labels.replace',
  'core.pullRequest.reviewers.request',
] as const;

function writeRequest(
  operation: (typeof WRITES)[number],
): GitHubCredentialLeaseRequest {
  return {
    purpose: 'github-api-write',
    audience: { operation, key: 'dispatch-one' },
    expiresAt: performance.now() + 30_000,
  };
}

describe('the github-api-write credential purpose (CAN-9259)', () => {
  it.each(WRITES)('leases the stored token once for %s', async (operation) => {
    const request = writeRequest(operation);
    const minted = await leases.mint(request);
    if (minted.kind !== 'minted') throw new Error(minted.reason);
    const seen: string[] = [];
    expect(
      await minted.lease.deliver(request, (material) => {
        seen.push(Buffer.from(material).toString());
        return 'sent';
      }),
    ).toEqual({ kind: 'delivered', value: 'sent' });
    expect(seen).toEqual(['test-only-pat']);
  });

  // CAN-9912 (Ruling 13:12 Dec 15): no per-operation list for the GitHub
  // API purposes; only the Git operations stay apart.
  it('leases github-api-write for any GitHub operation, never a Git one', async () => {
    for (const operation of READS) {
      const minted = await leases.mint({
        ...writeRequest('core.pullRequest.merge'),
        audience: { operation, key: 'dispatch-one' },
      });
      expect(minted.kind).toBe('minted');
      if (minted.kind === 'minted') minted.lease.revoke();
    }
    for (const operation of [
      'worker.git.push',
      'worker.git.fetch',
      'worker.git.pull',
    ] as const)
      expect(
        await leases.mint({
          ...writeRequest('core.pullRequest.merge'),
          audience: { operation, key: 'dispatch-one' },
        }),
      ).toEqual({ kind: 'refused', reason: 'purpose' });
  });

  it('leases a write operation under github-api, never under a Git purpose', async () => {
    for (const operation of WRITES) {
      const minted = await leases.mint({
        ...writeRequest(operation),
        purpose: 'github-api',
      });
      expect(minted.kind).toBe('minted');
      if (minted.kind === 'minted') minted.lease.revoke();
    }
    for (const purpose of ['git-push', 'git-fetch'] as const)
      for (const operation of WRITES)
        expect(
          await leases.mint({ ...writeRequest(operation), purpose }),
        ).toEqual({ kind: 'refused', reason: 'purpose' });
  });
});

// CAN-10265 CF-0b: the owned PAT row serves the same purposes from the vault
// and its custody journal, with no sidecar fence; reserved until CAN-4736.
describe('the owned PAT row (CF-0b)', () => {
  it('leases github-api from the vault-owned copy and keeps the Git purposes apart', async () => {
    const dir = storeFolder();
    const store = await dir.opened();
    const read = await openVaultReadRepository({
      store,
      slots: createFakeSecretProtection({ backend: 'macos_keychain' }).port,
      signal: new AbortController().signal,
      clock: storeFixtureClock,
    });
    if (read.kind !== 'opened') throw new Error('Vault did not open');
    const reader = read.vault;
    try {
      const journal = reader.openFamilyJournal('github-pat.owned');
      if (!journal) throw new Error('No custody journal');
      const writer = reader.writer('github-pat.owned');
      let generation: string | null = 'one';
      const owned = createVaultFamilyAuthority<GitHubCredentialPurpose>({
        row: { ...GITHUB_PAT_OWNED_FAMILY_ROW, state: 'active' },
        identity,
        repository: () => Promise.resolve(reader.repository),
        probeKeyIfDue: () => reader.probeKeyIfDue(),
        writer: () => Promise.resolve(writer),
        journal: () => Promise.resolve(journal),
        legacyGeneration: () => Promise.resolve(generation),
      });
      expect(
        await owned.set({
          source: identity,
          legacyGeneration: 'one',
          material: Buffer.from('owned-pat'),
        }),
      ).toEqual({ kind: 'committed' });
      // Owned: the legacy file going away does not drop the vault copy.
      generation = null;
      const ownedLeases = createGitHubCredentialLeasePort({ source: owned });
      const request = readRequest('core.pullRequest.get');
      const minted = await ownedLeases.mint(request);
      if (minted.kind !== 'minted') throw new Error(minted.reason);
      const seen: string[] = [];
      expect(
        await minted.lease.deliver(request, (material) => {
          seen.push(Buffer.from(material).toString());
          return 'sent';
        }),
      ).toEqual({ kind: 'delivered', value: 'sent' });
      expect(seen).toEqual(['owned-pat']);
      for (const purpose of ['git-push', 'git-fetch'] as const)
        expect(await ownedLeases.mint({ ...request, purpose })).toEqual({
          kind: 'refused',
          reason: 'purpose',
        });
      // The mirror PAT beside it is untouched: its own family and sidecar.
      const mirrored = await leases.mint(readRequest('core.pullRequest.list'));
      if (mirrored.kind !== 'minted') throw new Error(mirrored.reason);
      expect(
        await mirrored.lease.deliver(
          readRequest('core.pullRequest.list'),
          (material) => Buffer.from(material).toString(),
        ),
      ).toEqual({ kind: 'delivered', value: 'test-only-pat' });
    } finally {
      reader.dispose();
      store.close();
      dir.remove();
    }
  });
});

// CAN-10601: the Copilot vault pilot's P4–P8 lifecycle, cited by the
// CAN-5851, CAN-5913, CAN-6836 and CAN-6837 inventories. The authority and
// the pilot state are core-runtime; the local recipient host is covered in
// packages/copilot-recipient/src/__tests__/recipient-boundary.test.ts.
const COPILOT_ACCESS = 'copilot-access-sentinel';
const COPILOT_REFRESH = 'copilot-refresh-sentinel';
const COPILOT_NOW = Date.parse('2026-11-06T10:00:00Z');
const COPILOT_SOURCE = {
  brand: 'canopy',
  build: 'internal',
  sourceFlavor: 'canopy-internal',
  sourceMode: 'development',
  slot: 'copilot-account',
  generation: 'ciphertext-generation-1',
} as const;

function copilotGrant(suffix = '', expiresIn = 7_200_000): CopilotVaultGrant {
  return {
    version: 1,
    clientId: 'client',
    host: 'github.com',
    login: 'pilot',
    id: '123',
    accessToken: COPILOT_ACCESS + suffix,
    refreshToken: COPILOT_REFRESH + suffix,
    accessTokenExpiresAt: new Date(COPILOT_NOW + expiresIn).toISOString(),
    refreshTokenExpiresAt: new Date(
      COPILOT_NOW + 30 * 86_400_000,
    ).toISOString(),
  };
}
function readyHead(result: CopilotGrantResult): CopilotGrantHead {
  if (result.kind !== 'ready')
    throw new Error(`Expected ready, got ${result.kind}`);
  return result.head;
}
function pendingOperation(result: CopilotGrantResult): string {
  if (result.kind !== 'pending')
    throw new Error(`Expected pending, got ${result.kind}`);
  return result.operationId;
}
function settles<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve: (value: T) => void = () => {
    throw new Error('Not initialized');
  };
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function expectNoCopilotSecrets(value: unknown): void {
  const encoded = JSON.stringify(value);
  expect(encoded).not.toContain(COPILOT_ACCESS);
  expect(encoded).not.toContain(COPILOT_REFRESH);
}
/** JSON renders a Uint8Array as numeric keys, so stored bytes are searched as bytes. */
function expectNoCopilotSecretBytes(bytes: Uint8Array): void {
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(raw.includes(Buffer.from(COPILOT_ACCESS))).toBe(false);
  expect(raw.includes(Buffer.from(COPILOT_REFRESH))).toBe(false);
}
type RefreshOutcome = Awaited<
  ReturnType<CopilotGrantAuthorityOptions['refresh']>
>;

interface CopilotHarness {
  readonly memory: ReturnType<typeof createMemoryVaultRepository>;
  readonly repository: VaultRepository;
  readonly options: CopilotGrantAuthorityOptions;
  readonly confirm: jest.MockedFunction<
    CopilotGrantAuthorityOptions['selection']['confirm']
  >;
  readonly deliver: jest.MockedFunction<
    CopilotGrantAuthorityOptions['recipient']['deliver']
  >;
  readonly probe: jest.MockedFunction<CopilotGrantAuthorityOptions['probe']>;
  readonly refresh: jest.MockedFunction<
    CopilotGrantAuthorityOptions['refresh']
  >;
  readonly put: jest.MockedFunction<VaultFamilyWriter['put']>;
  readonly deletion: jest.MockedFunction<VaultFamilyWriter['delete']>;
  readonly writerFactory: jest.Mock<Promise<VaultFamilyWriter>, []>;
  create(): CopilotVaultGrantAuthority;
  state(): CopilotAuthorityRecord;
  block(reason?: 'locked' | 'corrupt' | 'unavailable'): void;
  failCAS(): void;
  losePut(): void;
  writesSettled(): Promise<PromiseSettledResult<unknown>[]>;
}

/** A P4 authority over a memory (or real) repository and an in-memory journal. */
function copilotHarness(base?: {
  repository: VaultRepository;
  writer: VaultFamilyWriter;
  probeKeyIfDue(): Promise<void>;
}): CopilotHarness {
  const memory = createMemoryVaultRepository();
  const raw = base?.writer ?? memory.writer('copilot-account');
  let state: CopilotAuthorityRecord = {
    version: 1,
    sequence: 0,
    head: null,
    mutation: null,
    removal: null,
    completed: null,
  };
  let block: 'locked' | 'corrupt' | 'unavailable' | undefined;
  let failCAS = false;
  let losePut = false;
  const resolutions = new Map<
    string,
    Awaited<ReturnType<CopilotAuthorityJournal['reconcile']>>
  >();
  const writes: Promise<unknown>[] = [];
  const source = base?.repository ?? memory.repository;
  const repository: VaultRepository = {
    ...source,
    get: async (ref) =>
      block ? { kind: 'blocked', reason: block } : source.get(ref),
  };
  const put = jest.fn(
    async (
      request: Parameters<VaultFamilyWriter['put']>[0],
    ): Promise<VaultPutOutcome> => {
      resolutions.set(request.idempotencyKey, { kind: 'unconfirmed' });
      const result = await raw.put(request);
      if (result.kind === 'committed') {
        resolutions.set(request.idempotencyKey, {
          kind: 'committed',
          pin: result.pin,
        });
        if (losePut) {
          losePut = false;
          return { kind: 'outcome_unknown', ref: result.pin.ref };
        }
      } else if (result.kind === 'unavailable')
        resolutions.set(request.idempotencyKey, { kind: 'retryable' });
      else if (result.kind !== 'outcome_unknown')
        resolutions.set(request.idempotencyKey, { kind: 'not_accepted' });
      return result;
    },
  );
  const deletion = jest.fn(
    (request: Parameters<VaultFamilyWriter['delete']>[0]) =>
      raw.delete(request),
  );
  const writer: VaultFamilyWriter = {
    family: 'copilot-account',
    put(request) {
      const task = put(request);
      writes.push(task);
      return task;
    },
    delete: deletion,
  };
  const journal: CopilotAuthorityJournal = {
    lifetime: { isExclusive: () => true },
    read: () => Promise.resolve(structuredClone(state)),
    compareExchange: (sequence, next) => {
      if (failCAS) {
        failCAS = false;
        return Promise.reject(new Error(COPILOT_REFRESH));
      }
      if (sequence !== state.sequence) return Promise.resolve(false);
      state = structuredClone(next);
      return Promise.resolve(true);
    },
    reconcile: (id) =>
      Promise.resolve(resolutions.get(id) ?? { kind: 'not_accepted' }),
  };
  const confirm = jest.fn<
    ReturnType<CopilotGrantAuthorityOptions['selection']['confirm']>,
    Parameters<CopilotGrantAuthorityOptions['selection']['confirm']>
  >((request) =>
    Promise.resolve({
      kind: 'confirmed',
      receipt: {
        ...structuredClone(request),
        pinGeneration: `pin-${request.operationId}`,
      },
    }),
  );
  const disable = jest
    .fn<
      ReturnType<CopilotGrantAuthorityOptions['selection']['disable']>,
      Parameters<CopilotGrantAuthorityOptions['selection']['disable']>
    >()
    .mockResolvedValue({ kind: 'disabled' });
  const deliver = jest.fn<
    ReturnType<CopilotGrantAuthorityOptions['recipient']['deliver']>,
    Parameters<CopilotGrantAuthorityOptions['recipient']['deliver']>
  >();
  const probe = jest
    .fn<
      ReturnType<CopilotGrantAuthorityOptions['probe']>,
      Parameters<CopilotGrantAuthorityOptions['probe']>
    >()
    .mockResolvedValue(undefined);
  const refresh = jest
    .fn<
      ReturnType<CopilotGrantAuthorityOptions['refresh']>,
      Parameters<CopilotGrantAuthorityOptions['refresh']>
    >()
    .mockResolvedValue({ kind: 'success', grant: copilotGrant('-next') });
  const writerFactory = jest.fn<Promise<VaultFamilyWriter>, []>(() =>
    Promise.resolve(writer),
  );
  const options: CopilotGrantAuthorityOptions = {
    repository: () => Promise.resolve(repository),
    writer: writerFactory,
    probeKeyIfDue: () => (base ? base.probeKeyIfDue() : Promise.resolve()),
    journal,
    selection: { confirm, disable },
    probe,
    refresh,
    recipient: { deliver, admitted: () => true, revoke: jest.fn() },
    now: () => COPILOT_NOW,
  };
  return {
    memory,
    repository,
    options,
    confirm,
    deliver,
    probe,
    refresh,
    put,
    deletion,
    writerFactory,
    create: (): CopilotVaultGrantAuthority =>
      createCopilotVaultGrantAuthority(options),
    state: (): CopilotAuthorityRecord => structuredClone(state),
    block(reason?: 'locked' | 'corrupt' | 'unavailable'): void {
      block = reason;
    },
    failCAS(): void {
      failCAS = true;
    },
    losePut(): void {
      losePut = true;
    },
    writesSettled: (): Promise<PromiseSettledResult<unknown>[]> =>
      Promise.allSettled(writes),
  };
}

const COPILOT_ACCOUNT = { host: 'github.com', login: 'pilot', id: '123' };
const RETIRED_SETUP = { operationId: 'retire', epoch: 'retired-epoch' };
/** The disabled receipt a lineage composition retired with a disconnect. */
function retiredPredecessor(vaultId: string): CopilotHostSelection {
  return {
    version: 1,
    identity: {
      operationId: 'retired-setup',
      epoch: RETIRED_SETUP.epoch,
      account: COPILOT_ACCOUNT,
      origin: 'setup',
    },
    pinGeneration: 'predecessor-nonce',
    pin: { ref: { vaultId, entryId: 'retired-entry' }, revision: 1 },
    state: 'disabled',
  };
}
/** The v2 record that disconnect leaves: the completed delete and its retired witness. */
function retiredRecord(vaultId: string): CopilotAuthorityRecord {
  return {
    version: 2,
    sequence: 1,
    head: null,
    mutation: null,
    removal: null,
    completed: { ...RETIRED_SETUP, kind: 'delete' },
    setupLineage: {
      version: 1,
      predecessor: retiredPredecessor(vaultId),
      successor: RETIRED_SETUP,
      phase: 'retired',
      successorGeneration: null,
    },
  };
}
/** The setup successor's own disabled receipt, as the host reports it after a cancellation. */
function successorReceipt(
  successor: { operationId: string; epoch: string },
  pinGeneration: string,
): CopilotHostSelection {
  return {
    version: 1,
    identity: { ...successor, account: COPILOT_ACCOUNT, origin: 'setup' },
    pinGeneration,
    pin: null,
    state: 'disabled',
  };
}

describe('Copilot authority demand, renewal and rejection clear (CAN-10601)', () => {
  it('probes before its durable create, publishes one pin, and demand admits it without provider contact', async () => {
    const h = copilotHarness();
    const authority = h.create();
    const putsAtProbe: number[] = [];
    h.probe.mockImplementation(() => {
      putsAtProbe.push(h.put.mock.calls.length);
      return Promise.resolve();
    });
    const head = readyHead(await authority.create(copilotGrant(), 'setup'));
    expect(putsAtProbe).toEqual([0]);
    expect(h.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ pin: head.pin, operationId: head.operationId }),
    );
    expect(await authority.demand()).toEqual({ kind: 'ready', head });
    expect(await authority.present('recipient', head.epoch)).toEqual(
      expect.objectContaining({ kind: 'delivered', committedPin: head.pin }),
    );
    expect(h.deliver).toHaveBeenLastCalledWith(
      'recipient',
      COPILOT_ACCESS,
      COPILOT_NOW + 7_200_000,
    );
    expect(h.refresh).not.toHaveBeenCalled();
    expect(h.writerFactory).toHaveBeenCalledTimes(1);
  });

  it('renews at the one-hour boundary with one refresh for concurrent demand and commits the successor revision', async () => {
    const h = copilotHarness();
    const authority = h.create();
    const head = readyHead(
      await authority.create(copilotGrant('', 3_600_000), 'setup'),
    );
    const started = settles<void>();
    const response = settles<RefreshOutcome>();
    h.refresh.mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });
    const calls = Array.from({ length: 8 }, () =>
      authority.present('recipient', head.epoch),
    );
    await started.promise;
    response.resolve({ kind: 'success', grant: copilotGrant('-next') });
    const results = await Promise.all(calls);
    expect(results.every((result) => result.kind === 'delivered')).toBe(true);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(h.deliver).toHaveBeenLastCalledWith(
      'recipient',
      COPILOT_ACCESS + '-next',
      COPILOT_NOW + 7_200_000,
    );
    await h.writesSettled();
    const renewed = readyHead(
      await authority.resume(pendingOperation(await authority.status())),
    );
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(renewed.epoch).toBe(head.epoch);
    expect(renewed.pin).toEqual({
      ref: head.pin.ref,
      revision: head.pin.revision + 1,
    });
  });

  it('delivers the retained successor while its put is held, then resumes the same operation', async () => {
    const h = copilotHarness();
    const authority = h.create();
    const head = readyHead(
      await authority.create(copilotGrant('', 1), 'setup'),
    );
    const hold = h.memory.holdNextCommit();
    expect(await authority.present('recipient', head.epoch)).toEqual({
      kind: 'delivered',
      expiresAt: COPILOT_NOW + 7_200_000,
      committedPin: null,
    });
    expect((await authority.present('recipient', head.epoch)).kind).toBe(
      'delivered',
    );
    expect(h.refresh).toHaveBeenCalledTimes(1);
    const operationId = pendingOperation(await authority.status());
    hold.release({ kind: 'committed' });
    await h.writesSettled();
    const successor = readyHead(await authority.resume(operationId));
    expect(successor.pin.revision).toBe(head.pin.revision + 1);
  });

  it('a rejected refresh clears the account with a revision-bound delete; a lost response retries only on the next demand', async () => {
    const h = copilotHarness();
    const authority = h.create();
    const head = readyHead(
      await authority.create(copilotGrant('', -1), 'setup'),
    );
    h.refresh.mockResolvedValueOnce({ kind: 'lost' });
    expect(await authority.present('recipient', head.epoch)).toEqual({
      kind: 'blocked',
      reason: 'network',
    });
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(h.deletion).not.toHaveBeenCalled();
    h.refresh.mockResolvedValueOnce({ kind: 'rejected' });
    expect(await authority.present('recipient', head.epoch)).toEqual({
      kind: 'blocked',
      reason: 'expired',
    });
    expect(h.refresh).toHaveBeenCalledTimes(2);
    expect(h.refresh.mock.calls[1]?.[0].refreshToken).toBe(COPILOT_REFRESH);
    const anyKey: unknown = expect.any(String);
    expect(h.deletion).toHaveBeenCalledWith({
      ref: head.pin.ref,
      expectedRevision: head.pin.revision,
      idempotencyKey: anyKey,
    });
    expect(h.state().head).toBeNull();
    expect(await h.repository.list()).toEqual([]);
    expect(h.deliver).not.toHaveBeenCalled();
  });

  it('keeps a genuine rejection across a failed journal write instead of replaying the refresh', async () => {
    const h = copilotHarness();
    const authority = h.create();
    const head = readyHead(
      await authority.create(copilotGrant('', -1), 'setup'),
    );
    h.refresh.mockImplementationOnce(() => {
      h.failCAS();
      return Promise.resolve({ kind: 'rejected' });
    });
    expect(await authority.present('recipient', head.epoch)).toEqual({
      kind: 'blocked',
      reason: 'unavailable',
    });
    expect(await authority.present('recipient', head.epoch)).toEqual({
      kind: 'blocked',
      reason: 'expired',
    });
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(h.deletion).toHaveBeenCalledTimes(1);
  });

  it('never returns grants in authority results, journal records, pin requests or any core.vault.* result', async () => {
    const h = copilotHarness();
    const authority = h.create();
    const result = await authority.create(copilotGrant(), 'setup');
    const head = readyHead(result);
    const delivered = await authority.present('recipient', head.epoch);
    const row = (await h.repository.list())[0];
    if (!row) throw new Error('Missing metadata');
    const planted = {
      accessToken: COPILOT_ACCESS,
      refreshToken: COPILOT_REFRESH,
      grant: copilotGrant(),
    };
    const queries = CORE_VAULT_QUERY_DEFINITIONS;
    const instructions = CORE_VAULT_INSTRUCTION_DEFINITIONS;
    for (const output of [
      result,
      delivered,
      h.state(),
      h.confirm.mock.calls,
      VaultEntryMetadataSchema.parse({ ...row, ...planted }),
      queries['core.vault.status.get'].result.parse({
        ...h.repository.status(),
        ...planted,
      }),
      queries['core.vault.entry.get'].result.parse({ ...row, ...planted }),
      queries['core.vault.entry.list'].result.parse({
        items: [{ ...row, ...planted }],
        nextCursor: null,
        ...planted,
      }),
      instructions['core.vault.entry.put'].result.parse({ ...row, ...planted }),
      instructions['core.vault.entry.delete'].result.parse({
        ref: head.pin.ref,
        tombstoneRevision: head.pin.revision + 1,
        revokedGrantCount: 0,
        ...planted,
      }),
    ])
      expectNoCopilotSecrets(output);
  });
});

describe('Copilot setup and pin recovery after restart (CAN-10601)', () => {
  it('reconciles a lost create result after restart before publishing any pin', async () => {
    const h = copilotHarness();
    h.losePut();
    const operationId = pendingOperation(
      await h.create().create(copilotGrant(), 'setup'),
    );
    expect(h.confirm).not.toHaveBeenCalled();
    const head = readyHead(await h.create().resume(operationId));
    expect(head.operationId).toBe(operationId);
    expect(h.put).toHaveBeenCalledTimes(1);
    expect(h.confirm).toHaveBeenCalledTimes(1);
    expect(await h.repository.list()).toHaveLength(1);
  });

  it('a lost pin acknowledgement resumes the same operation without a second probe, create or compensation', async () => {
    const h = copilotHarness();
    h.confirm.mockResolvedValueOnce({ kind: 'unconfirmed' });
    const authority = h.create();
    expect(await authority.create(copilotGrant(), 'setup')).toEqual({
      kind: 'blocked',
      reason: 'unconfirmed',
    });
    const operationId = pendingOperation(await authority.status());
    expect(
      await authority.present('recipient', h.state().mutation?.epoch ?? ''),
    ).toEqual({ kind: 'blocked', reason: 'changed' });
    const head = readyHead(await h.create().resume(operationId));
    expect(head.operationId).toBe(operationId);
    expect(h.probe).toHaveBeenCalledTimes(1);
    expect(h.put).toHaveBeenCalledTimes(1);
    expect(h.deletion).not.toHaveBeenCalled();
    expect(h.confirm.mock.calls[0]).toEqual(h.confirm.mock.calls[1]);
  });

  it('never saves an unprobed setup after restart, and cancels only a proven unaccepted operation', async () => {
    const h = copilotHarness();
    const probing = settles<void>();
    const started = settles<void>();
    h.probe.mockImplementationOnce(() => {
      started.resolve();
      return probing.promise;
    });
    const creating = h.create().create(copilotGrant(), 'setup');
    await started.promise;
    const operationId = pendingOperation(await h.create().status());
    expect(await h.create().resume(operationId)).toEqual({
      kind: 'blocked',
      reason: 'unconfirmed',
    });
    expect(await h.create().cancel(operationId)).toEqual({ kind: 'removed' });
    probing.resolve();
    expect((await creating).kind).toBe('blocked');
    expect(h.put).not.toHaveBeenCalled();
  });

  // CAN-7141: the setup intent mints its successor's nonce, and a cancellation
  // after restart records the successor's own receipt only with that nonce.
  it('binds a cancelled setup to the nonce minted with its intent, so a nonce-only survivor keeps the predecessor', async () => {
    async function cancelAfterRestart(
      survivorNonce: (minted: string) => string,
    ): Promise<{
      h: CopilotHarness;
      predecessor: CopilotHostSelection;
      survivor: CopilotHostSelection;
      minted: string;
    }> {
      const h = copilotHarness();
      const predecessor = retiredPredecessor('vault');
      expect(
        await h.options.journal.compareExchange(0, retiredRecord('vault')),
      ).toBe(true);
      let hostReceipt = predecessor;
      h.options.selection.setupPredecessor =
        (): Promise<CopilotHostSelection> => Promise.resolve(hostReceipt);
      const atProbe: CopilotAuthorityRecord[] = [];
      const probing = settles<void>();
      const started = settles<void>();
      h.probe.mockImplementationOnce(() => {
        atProbe.push(h.state());
        started.resolve();
        return probing.promise;
      });
      const creating = h.create().create(copilotGrant(), 'setup');
      await started.promise;
      const witness = atProbe[0]?.setupLineage;
      if (witness?.phase !== 'creating' || !witness.successorGeneration)
        throw new Error('The setup intent minted no nonce');
      const survivor = successorReceipt(
        witness.successor,
        survivorNonce(witness.successorGeneration),
      );
      h.options.selection.cancelledReceipt =
        (): Promise<CopilotHostSelection> => Promise.resolve(survivor);
      // The restarted process cancels the setup it finds pending.
      const operationId = pendingOperation(await h.create().status());
      expect(await h.create().cancel(operationId)).toEqual({ kind: 'removed' });
      probing.resolve();
      expect((await creating).kind).toBe('blocked');
      hostReceipt = survivor;
      return { h, predecessor, survivor, minted: witness.successorGeneration };
    }

    const valid = await cancelAfterRestart((minted) => minted);
    expect(valid.h.state().setupLineage).toEqual({
      version: 1,
      predecessor: valid.survivor,
      successor: {
        operationId: valid.survivor.identity.operationId,
        epoch: valid.survivor.identity.epoch,
      },
      phase: 'cancelled',
      successorGeneration: valid.minted,
    });
    // The user's next setup proceeds from the recorded survivor.
    const head = readyHead(
      await valid.h.create().create(copilotGrant(), 'setup'),
    );
    expect(head.origin).toBe('setup');
    expect(valid.h.state().setupLineage).toBeNull();

    const forged = await cancelAfterRestart(() => 'forged-nonce');
    expect(forged.h.state().setupLineage).toMatchObject({
      predecessor: forged.predecessor,
      phase: 'cancelled',
      successorGeneration: forged.minted,
    });
    const before = forged.h.state();
    expect(await forged.h.create().create(copilotGrant(), 'setup')).toEqual({
      kind: 'blocked',
      reason: 'changed',
    });
    expect(forged.h.state()).toEqual(before);
  });

  it('an import skips the setup probe and stays unselected until its handoff acknowledgement', async () => {
    const h = copilotHarness();
    h.confirm.mockResolvedValueOnce({ kind: 'unconfirmed' });
    const authority = h.create();
    await authority.create(copilotGrant(), 'import');
    expect(h.probe).not.toHaveBeenCalled();
    const operationId = pendingOperation(await authority.status());
    const head = readyHead(await authority.resume(operationId));
    expect(head.origin).toBe('import');
    expect((await authority.present('recipient', head.epoch)).kind).toBe(
      'delivered',
    );
    expect(h.deletion).not.toHaveBeenCalled();
  });
});

describe('Copilot revoke, disconnect and quit teardown (CAN-10601)', () => {
  it('never delivers to a revoked recipient when a refresh finishes late; reopen admits the retained successor', async () => {
    const h = copilotHarness();
    const started = settles<void>();
    const response = settles<RefreshOutcome>();
    h.refresh.mockImplementation(() => {
      started.resolve();
      return response.promise;
    });
    const authority = h.create();
    const head = readyHead(
      await authority.create(copilotGrant('', -1), 'setup'),
    );
    const presenting = authority.present('recipient', head.epoch);
    await started.promise;
    authority.revoke();
    response.resolve({ kind: 'success', grant: copilotGrant('-next') });
    expect((await presenting).kind).toBe('blocked');
    await h.writesSettled();
    expect(h.deliver).not.toHaveBeenCalled();
    authority.reopen();
    expect((await authority.present('recipient', head.epoch)).kind).toBe(
      'delivered',
    );
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });

  it('Disconnect removes by revision even when the material is unreadable, and a stale removal cannot touch a replacement', async () => {
    for (const reason of ['locked', 'corrupt', 'unavailable'] as const) {
      const h = copilotHarness();
      const authority = h.create();
      const head = readyHead(await authority.create(copilotGrant(), 'setup'));
      h.block(reason);
      expect(await authority.present('recipient', head.epoch)).toEqual({
        kind: 'blocked',
        reason,
      });
      expect(await authority.remove(head.epoch)).toEqual({ kind: 'removed' });
      expect(h.deletion.mock.calls[0]?.[0].expectedRevision).toBe(
        head.pin.revision,
      );
      h.block(undefined);
      const next = readyHead(
        await authority.create(copilotGrant('-new'), 'setup'),
      );
      expect(await authority.remove(head.epoch)).toEqual({
        kind: 'blocked',
        reason: 'changed',
      });
      expect((await authority.present('recipient', next.epoch)).kind).toBe(
        'delivered',
      );
      expect(h.deletion).toHaveBeenCalledTimes(1);
    }
  });

  it('removing a pending operation fences its live provider so a late successor cannot resurrect or deliver', async () => {
    jest.useFakeTimers({ now: COPILOT_NOW });
    try {
      const h = copilotHarness();
      const authority = h.create();
      const head = readyHead(
        await authority.create(copilotGrant('', 1), 'setup'),
      );
      const started = settles<void>();
      const response = settles<RefreshOutcome>();
      h.refresh.mockImplementationOnce(() => {
        started.resolve();
        return response.promise;
      });
      const presenting = authority.present('old', head.epoch);
      await started.promise;
      const operationId = h.state().mutation?.operationId;
      if (!operationId) throw new Error('Missing live operation');
      const removing = authority.removePending(operationId);
      await jest.advanceTimersByTimeAsync(2_000);
      expect(await removing).toEqual({ kind: 'removed' });
      response.resolve({ kind: 'success', grant: copilotGrant('-late') });
      expect((await presenting).kind).toBe('blocked');
      await h.writesSettled();
      expect(h.state().head).toBeNull();
      expect(h.state().mutation).toBeNull();
      expect(await h.repository.list()).toEqual([]);
      expect(h.deliver).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('quit quiesces the family for good: setup, reopen and a later factory sharing the owner stay fenced', async () => {
    const h = copilotHarness();
    const authority = h.create();
    const drained = authority.quiesce();
    expect(authority.quiesce()).toBe(drained);
    authority.reopen();
    expect(authority.recipientGeneration()).toBeUndefined();
    expect((await authority.create(copilotGrant(), 'setup')).kind).toBe(
      'blocked',
    );
    const later = h.create();
    later.reopen();
    expect(later.recipientGeneration()).toBeUndefined();
    expect((await later.create(copilotGrant(), 'setup')).kind).toBe('blocked');
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.put).not.toHaveBeenCalled();
    await drained;
  });
});

describe('Copilot import, actual use and source cleanup on the encrypted vault (CAN-10601)', () => {
  let folder: StoreFolder;
  let store: VaultStore;
  let encrypted: VaultReadRepository;
  let protection: ReturnType<typeof createFakeSecretProtection>;
  async function reopen(): Promise<void> {
    encrypted?.dispose();
    store?.close();
    store = await folder.opened();
    const opened = await openVaultReadRepository({
      store,
      slots: protection.port,
      signal: new AbortController().signal,
      minProbeIntervalMs: 0,
      clock: storeFixtureClock,
    });
    if (opened.kind !== 'opened')
      throw new Error(`Vault failed to open: ${opened.step}`);
    encrypted = opened.vault;
  }
  beforeEach(async () => {
    folder = storeFolder();
    protection = createFakeSecretProtection({ backend: 'macos_keychain' });
    await reopen();
  });
  afterEach(() => {
    encrypted.dispose();
    store.close();
    folder.remove();
  });

  function pilotState(): CopilotPilotState {
    return encrypted.openCopilotPilotState({
      kind: 'initialize-unused',
      hostFence: 'absent',
    });
  }
  const IMPORT_SOURCE = {
    flavorId: 'canopy-internal',
    secureMode: 'development',
  };
  const IMPORT_ACCOUNT = { host: 'github.com', login: 'pilot', id: '123' };
  function serialized(value: unknown): Uint8Array {
    return new TextEncoder().encode(
      typeof value === 'string' ? value : JSON.stringify(value),
    );
  }
  interface PublishedImport {
    readonly attemptId: string;
    readonly accountEpoch: string;
    readonly head: CopilotGrantHead;
    readonly context: MigrationLineageContext;
    readonly prepared: number;
  }
  /**
   * P2 ingress through the production importer: begin binds the attempt,
   * import parses and commits the serialized grant, and finalize publishes
   * only after the host receipt matches the committed pin.
   */
  async function publishImport(
    state: CopilotPilotState,
  ): Promise<PublishedImport> {
    const attempt = state.migration.prepare(COPILOT_SOURCE, 1);
    const key = state.migration.importKey(attempt.id);
    const attemptContext = {
      attemptId: attempt.id,
      epoch: 1,
      source: IMPORT_SOURCE,
      generation: COPILOT_SOURCE.generation,
    };
    let prepared = 0;
    const published: CopilotGrantHead[] = [];
    const controls = createCopilotImportControls({
      state,
      admitted: () => true,
      epoch: () => 1,
      selection: {
        prepare: () => {
          prepared += 1;
          return Promise.resolve(true);
        },
        confirm: (request) =>
          Promise.resolve({
            kind: 'confirmed',
            receipt: { ...structuredClone(request), pinGeneration: 'import' },
          }),
        disable: () => Promise.resolve({ kind: 'disabled' }),
      },
      closeAdmission: () => undefined,
      published: (head) => published.push(head),
    });
    await controls.begin({
      ...attemptContext,
      idempotencyKey: key,
      account: IMPORT_ACCOUNT,
      predecessorGeneration: null,
    });
    const ingress = { ...attemptContext, idempotencyKey: key };
    // A value that is not a grant, or a grant for another account, is
    // refused before the host is prepared or anything is written.
    await expect(
      controls.import({ ...ingress, value: serialized('credential-sentinel') }),
    ).rejects.toThrow();
    await expect(
      controls.import({
        ...ingress,
        value: serialized({ ...copilotGrant(), id: '999' }),
      }),
    ).rejects.toThrow('Import account changed.');
    expect(prepared).toBe(0);
    expect(await encrypted.repository.list()).toEqual([]);
    await controls.import({ ...ingress, value: serialized(copilotGrant()) });
    expect(prepared).toBe(1);
    expect(state.read().binding?.phase).toBe('committed');
    // Supply commits; only finalize publishes, once P1 selects the attempt.
    expect(state.read().authority.head).toBeNull();
    state.migration.reconcile(attempt.id, 1);
    state.migration.select(attempt.id, 1);
    await controls.finalize(attemptContext);
    expect(controls.current()).toBe(true);
    const b = state.read().binding;
    const head = state.read().authority.head;
    if (b?.phase !== 'published' || !head) throw new Error('Not published');
    expect(published).toEqual([head]);
    expect(head).toMatchObject({
      operationId: key,
      origin: 'import',
      account: IMPORT_ACCOUNT,
      pin: b.destination,
    });
    const resolved = state.migration.resolve(attempt.id);
    if (resolved.kind !== 'committed') throw new Error('Import not resolved');
    return {
      attemptId: attempt.id,
      accountEpoch: b.accountEpoch,
      head,
      prepared,
      context: {
        ...attemptContext,
        pin: resolved.pin,
        successorKeys: resolved.successorKeys,
      },
    };
  }
  /** Presents through the P4 authority over the pilot state's journal and writer. */
  function stateAuthority(
    state: CopilotPilotState,
    delivered: string[],
  ): CopilotVaultGrantAuthority {
    return createCopilotVaultGrantAuthority({
      repository: () => Promise.resolve(encrypted.repository),
      writer: () => Promise.resolve(state.writer),
      probeKeyIfDue: () => encrypted.probeKeyIfDue(),
      journal: state.journal,
      probe: () => Promise.reject(new Error('An import is never probed')),
      refresh: () => Promise.reject(new Error('No refresh is due')),
      selection: {
        confirm: () => Promise.reject(new Error('Already published')),
        disable: () => Promise.resolve({ kind: 'disabled' }),
      },
      recipient: {
        admitted: () => true,
        deliver: (_handle, access) => {
          delivered.push(access);
        },
        revoke: (): void => undefined,
      },
      now: () => COPILOT_NOW,
    });
  }
  /** Evidence shaped as the local host reports an admitted model discovery. */
  function modelsCompletion(
    published: PublishedImport,
    operationId: string,
    pin: CopilotUseCompletion['binding']['head']['pin'],
    committedPin: typeof pin | null = pin,
  ): CopilotUseCompletion {
    const binding = {
      head: {
        epoch: published.accountEpoch,
        account: { host: IMPORT_ACCOUNT.host, id: IMPORT_ACCOUNT.id },
        pin,
      },
      authorityGeneration: 0,
      publicationGeneration: 0,
      purpose: 'models',
      audience: { kind: 'create', operationId },
    };
    return {
      handle: 'handle',
      binding,
      presentations: [
        {
          id: 'presentation',
          handle: 'handle',
          binding,
          committedPin,
          expiresAt: Date.now() + 60_000,
        },
      ],
      providerSuccess: true,
      admittedCompletion: true,
    };
  }

  it('imports a serialized grant through the production importer, publishes on the matching host receipt, and presents it', async () => {
    const state = pilotState();
    const published = await publishImport(state);
    const stored = store.readEntry(published.head.pin.ref.entryId);
    if (!stored) throw new Error('Missing imported entry');
    expectNoCopilotSecretBytes(stored.sealed.ciphertext);
    expectNoCopilotSecrets(state.read());
    const delivered: string[] = [];
    const authority = stateAuthority(state, delivered);
    expect(await authority.status()).toEqual({
      kind: 'ready',
      head: published.head,
    });
    expect(
      await authority.present('recipient', published.accountEpoch),
    ).toEqual({
      kind: 'delivered',
      expiresAt: COPILOT_NOW + 7_200_000,
      committedPin: published.head.pin,
    });
    expect(delivered).toEqual([COPILOT_ACCESS]);
    // The published import survives a restart and still presents.
    await reopen();
    const reopened = encrypted.openCopilotPilotState({ kind: 'existing' });
    expect(reopened.migration.resolve(published.attemptId)).toMatchObject({
      kind: 'committed',
      pin: published.context.pin,
    });
    expect(
      (
        await stateAuthority(reopened, delivered).present(
          'recipient',
          published.accountEpoch,
        )
      ).kind,
    ).toBe('delivered');
    expect(delivered).toEqual([COPILOT_ACCESS, COPILOT_ACCESS]);
  });

  it('finalize refuses a host receipt for another pin and leaves the import unpublished', async () => {
    const state = pilotState();
    const attempt = state.migration.prepare(COPILOT_SOURCE, 1);
    const key = state.migration.importKey(attempt.id);
    const attemptContext = {
      attemptId: attempt.id,
      epoch: 1,
      source: IMPORT_SOURCE,
      generation: COPILOT_SOURCE.generation,
    };
    const controls = createCopilotImportControls({
      state,
      admitted: () => true,
      epoch: () => 1,
      selection: {
        prepare: () => Promise.resolve(true),
        confirm: (request) =>
          Promise.resolve({
            kind: 'confirmed',
            receipt: {
              ...structuredClone(request),
              pin: { ...request.pin, revision: request.pin.revision + 1 },
              pinGeneration: 'import',
            },
          }),
        disable: () => Promise.resolve({ kind: 'disabled' }),
      },
      closeAdmission: () => undefined,
      published: () => {
        throw new Error('Never published');
      },
    });
    await controls.begin({
      ...attemptContext,
      idempotencyKey: key,
      account: IMPORT_ACCOUNT,
      predecessorGeneration: null,
    });
    await controls.import({
      ...attemptContext,
      idempotencyKey: key,
      value: serialized(copilotGrant()),
    });
    state.migration.reconcile(attempt.id, 1);
    state.migration.select(attempt.id, 1);
    await expect(controls.finalize(attemptContext)).rejects.toThrow(
      'Host receipt unconfirmed.',
    );
    expect(controls.current()).toBe(false);
    expect(state.read().authority.head).toBeNull();
    expect(state.read().binding?.phase).toBe('committed');
  });

  it('actual use refuses provisional, repeated, foreign-audience and changed-lineage evidence', async () => {
    const state = pilotState();
    const published = await publishImport(state);
    const { context } = published;
    const reports: ((
      operationId: string,
      completed: (evidence: CopilotUseCompletion) => void,
    ) => void)[] = [
      (id, completed) =>
        completed(modelsCompletion(published, id, context.pin, null)),
      (id, completed) => {
        completed(modelsCompletion(published, id, context.pin));
        completed(modelsCompletion(published, id, context.pin));
      },
      (_id, completed) =>
        completed(
          modelsCompletion(published, 'another-operation', context.pin),
        ),
      (id, completed) =>
        completed(
          modelsCompletion(
            published,
            id,
            { ...context.pin, revision: 99 },
            context.pin,
          ),
        ),
      () => undefined,
    ];
    for (const report of reports) {
      const use = createCopilotMigrationUse({
        state,
        current: () => true,
        discoverModels: (operationId, completed) => {
          report(operationId, completed);
          return Promise.resolve();
        },
      });
      expect(await use.use(context)).toEqual({ kind: 'unavailable' });
    }
    // The same evidence for this operation is accepted: the refusals above
    // are each one fault, not a use port that refuses everything. The real
    // recipient path is covered in model-harness-overrides-golden.test.ts.
    const accepted = createCopilotMigrationUse({
      state,
      current: () => true,
      discoverModels: (operationId, completed) => {
        completed(modelsCompletion(published, operationId, context.pin));
        return Promise.resolve();
      },
    });
    expect((await accepted.use(context)).kind).toBe('used');
    const discoverModels = jest.fn(() => Promise.resolve());
    const stale = createCopilotMigrationUse({
      state,
      current: () => true,
      discoverModels,
    });
    expect(
      await stale.use({ ...context, generation: 'ciphertext-generation-2' }),
    ).toEqual({ kind: 'unavailable' });
    expect(discoverModels).not.toHaveBeenCalled();
  });

  it('setup survives reopening the store: only encrypted grant bytes are stored and the restarted authority reads the same head', async () => {
    const h = copilotHarness({
      repository: encrypted.repository,
      writer: encrypted.writer('copilot-account'),
      probeKeyIfDue: () => encrypted.probeKeyIfDue(),
    });
    const head = readyHead(await h.create().create(copilotGrant(), 'setup'));
    const stored = store.readEntry(head.pin.ref.entryId);
    if (!stored) throw new Error('Missing stored entry');
    expectNoCopilotSecrets(stored);
    expectNoCopilotSecretBytes(stored.sealed.ciphertext);
    // Every store file, WAL included, as raw bytes.
    for (const entry of readdirSync(folder.root, {
      recursive: true,
      withFileTypes: true,
    }))
      if (entry.isFile())
        expectNoCopilotSecretBytes(
          readFileSync(join(entry.parentPath, entry.name)),
        );
    expectNoCopilotSecrets(await encrypted.repository.list());
    expect(h.put.mock.calls[0]?.[0].material.every((byte) => byte === 0)).toBe(
      true,
    );
    await reopen();
    const restarted = createCopilotVaultGrantAuthority({
      ...h.options,
      repository: () => Promise.resolve(encrypted.repository),
      writer: () => Promise.resolve(encrypted.writer('copilot-account')),
      probeKeyIfDue: () => encrypted.probeKeyIfDue(),
    });
    expect(await restarted.status()).toEqual({ kind: 'ready', head });
    expect((await restarted.present('recipient', head.epoch)).kind).toBe(
      'delivered',
    );
    expect(h.deliver).toHaveBeenLastCalledWith(
      'recipient',
      COPILOT_ACCESS,
      COPILOT_NOW + 7_200_000,
    );
  });

  it('the pilot state is the sole journal and writer across reconstruction, and holds no grant', async () => {
    const effects: string[] = [];
    const confirms: unknown[] = [];
    let acknowledge = false;
    function authority(state: CopilotPilotState): CopilotVaultGrantAuthority {
      return createCopilotVaultGrantAuthority({
        repository: () => Promise.resolve(encrypted.repository),
        writer: () =>
          Promise.resolve({
            family: state.writer.family,
            put: (request) => {
              effects.push('put');
              return state.writer.put(request);
            },
            delete: (request) => {
              effects.push('delete');
              return state.writer.delete(request);
            },
          }),
        probeKeyIfDue: () => encrypted.probeKeyIfDue(),
        journal: state.journal,
        probe: () => {
          effects.push('probe');
          return Promise.resolve();
        },
        refresh: () => Promise.resolve({ kind: 'rejected' }),
        selection: {
          confirm: (request) => {
            confirms.push(structuredClone(request));
            return Promise.resolve(
              acknowledge
                ? {
                    kind: 'confirmed',
                    receipt: { ...request, pinGeneration: 'generation' },
                  }
                : { kind: 'unconfirmed' },
            );
          },
          disable: () => {
            effects.push('disable');
            return Promise.resolve({ kind: 'disabled' });
          },
        },
        recipient: {
          admitted: () => true,
          deliver: (): void => undefined,
          revoke: (): void => undefined,
        },
        now: () => COPILOT_NOW,
      });
    }
    expect(store.readCopilotAuthority()).toBeNull();
    const state = pilotState();
    // The pin's acknowledgement is lost; the process stops with it pending.
    expect(await authority(state).create(copilotGrant(), 'setup')).toEqual({
      kind: 'blocked',
      reason: 'unconfirmed',
    });
    const operationId = pendingOperation(await authority(state).status());
    expectNoCopilotSecrets(store.readCopilotAuthority());
    await reopen();
    // The restarted process resumes the original operation from the store.
    acknowledge = true;
    const reopened = encrypted.openCopilotPilotState({ kind: 'existing' });
    expect(pendingOperation(await authority(reopened).status())).toBe(
      operationId,
    );
    const head = readyHead(await authority(reopened).resume(operationId));
    expect(head.operationId).toBe(operationId);
    expect(effects).toEqual(['probe', 'put']);
    expect(confirms).toHaveLength(2);
    expect(confirms[1]).toEqual(confirms[0]);
    expect(await reopened.journal.reconcile(operationId)).toEqual({
      kind: 'committed',
      pin: head.pin,
    });
    expect(await encrypted.repository.list()).toHaveLength(1);
    expectNoCopilotSecrets(store.readCopilotAuthority());
    await reopen();
    expect(
      await authority(
        encrypted.openCopilotPilotState({ kind: 'existing' }),
      ).status(),
    ).toEqual({ kind: 'ready', head });
  });

  // CAN-7141: the successor nonce is authenticated v2 state; the store
  // refuses a witness that omits, misplaces or misbinds it.
  it('stores the setup successor nonce under the authority MAC and refuses a witness that misplaces it', async () => {
    const state = pilotState();
    const vaultId = store.header?.vaultId;
    if (!vaultId) throw new Error('Vault has no header');
    expect(await state.journal.compareExchange(0, retiredRecord(vaultId))).toBe(
      true,
    );
    const successor = { operationId: 'setup', epoch: 'setup-epoch' };
    const minted = 'minted-nonce';
    const creating: CopilotAuthorityRecord = {
      ...retiredRecord(vaultId),
      sequence: 2,
      mutation: {
        ...successor,
        account: COPILOT_ACCOUNT,
        origin: 'setup',
        kind: 'create',
        from: null,
        committed: null,
        probeConfirmed: false,
        cancelling: false,
      },
      setupLineage: {
        version: 1,
        predecessor: retiredPredecessor(vaultId),
        successor,
        phase: 'creating',
        successorGeneration: minted,
      },
    };
    function variant(
      record: CopilotAuthorityRecord,
      change: (witness: object) => void,
    ): CopilotAuthorityRecord {
      const next = structuredClone(record);
      if (next.setupLineage) change(next.setupLineage);
      return next;
    }
    const stored = store.readCopilotAuthority();
    const refused = [
      variant(creating, (w) =>
        Reflect.deleteProperty(w, 'successorGeneration'),
      ),
      variant(creating, (w) => Object.assign(w, { successorGeneration: null })),
      variant(creating, (w) => Object.assign(w, { successorGeneration: '' })),
      variant(creating, (w) =>
        Object.assign(w, { successorGeneration: 'n'.repeat(513) }),
      ),
      variant(creating, (w) => Object.assign(w, { extra: minted })),
      variant({ ...retiredRecord(vaultId), sequence: 2 }, (w) =>
        Object.assign(w, { successorGeneration: minted }),
      ),
    ];
    for (const record of refused)
      await expect(state.journal.compareExchange(1, record)).rejects.toThrow();
    expect(store.readCopilotAuthority()).toBe(stored);
    expect(
      await state.journal.compareExchange(
        1,
        variant(creating, (w) =>
          Object.assign(w, { successorGeneration: 'n'.repeat(512) }),
        ),
      ),
    ).toBe(true);
    expect(
      await state.journal.compareExchange(2, { ...creating, sequence: 3 }),
    ).toBe(true);

    // Only the successor's own receipt with the minted nonce may survive it.
    const cancelled = (pinGeneration: string): CopilotAuthorityRecord => ({
      ...creating,
      sequence: 4,
      mutation: null,
      completed: {
        operationId: `${successor.operationId}:cancel`,
        epoch: successor.epoch,
        kind: 'delete',
      },
      setupLineage: {
        version: 1,
        predecessor: successorReceipt(successor, pinGeneration),
        successor,
        phase: 'cancelled',
        successorGeneration: minted,
      },
    });
    await expect(
      state.journal.compareExchange(3, cancelled('forged-nonce')),
    ).rejects.toThrow();
    expect(await state.journal.compareExchange(3, cancelled(minted))).toBe(
      true,
    );
    await reopen();
    const reopened = encrypted.openCopilotPilotState({ kind: 'existing' });
    expect(await reopened.journal.read()).toEqual(cancelled(minted));

    // The nonce is under the MAC: rewriting it in place reads as corrupt.
    const sealed = store.readCopilotAuthority();
    if (!sealed?.includes(minted)) throw new Error('Nonce not stored');
    expect(
      store.writeCopilotAuthority({
        expected: sealed,
        next: sealed.replaceAll(minted, 'forged-nonce'),
      }).kind,
    ).toBe('written');
    await expect(reopened.journal.read()).rejects.toMatchObject({
      reason: 'corrupt',
    });
  });

  // CAN-10636: the one sealed Copilot import. Main seals the legacy grant to
  // the daemon's spawn epoch; the daemon imports it under a seed attempt in
  // this journal, with no qualification channel.
  describe('the sealed seed import (CAN-10636)', () => {
    const FAMILY = 'copilot-account';
    const DATA_ROOT_HASH = 'ab'.repeat(32);
    let legacyRoot: string;
    let legacyPath: string;
    let key: Buffer;
    let epochOpen: boolean;
    beforeEach(async () => {
      legacyRoot = await mkdtemp(join(tmpdir(), 'copilot-legacy-'));
      legacyPath = join(legacyRoot, COPILOT_LEGACY_CREDENTIAL_FILE);
      key = await deriveVaultSeedKey(randomBytes(32), DATA_ROOT_HASH, FAMILY);
      epochOpen = true;
    });
    afterEach(async () => {
      key.fill(0);
      await rm(legacyRoot, { recursive: true, force: true });
    });

    function hash(content: string): string {
      return createHash('sha256').update(Buffer.from(content)).digest('hex');
    }
    async function writeLegacy(content: string): Promise<string> {
      await writeFile(legacyPath, content);
      return hash(content);
    }
    function seal(
      generation: string,
      material: Uint8Array = serialized(copilotGrant()),
      sealKey: Uint8Array = key,
      family = FAMILY,
    ): Uint8Array {
      return Buffer.from(
        sealVaultFamilySeed({ key: sealKey, family, generation, material }),
      );
    }
    function request(
      generation: string,
      envelope: Uint8Array = seal(generation),
      predecessorGeneration: string | null = null,
    ): Parameters<CopilotSealedImport['importSealed']>[0] {
      return { generation, predecessorGeneration, envelope };
    }

    interface HostReceipt {
      readonly identity: string;
      readonly pinGeneration: string;
      readonly pin: string | null;
      readonly state: 'prepared' | 'selected' | 'disabled';
    }
    interface Host {
      readonly port: CopilotSealedImportSelection;
      readonly calls: { prepare: number; confirm: number; abandon: number };
      receipt(): HostReceipt | undefined;
      refusePrepare: boolean;
      unconfirmed: boolean;
      onPrepare: (() => void) | undefined;
      onAbandon: (() => Promise<void>) | undefined;
    }
    function identityKey(value: {
      operationId: string;
      epoch: string;
      account: { host: string; login: string; id: string };
      origin: string;
    }): string {
      const { operationId, epoch, account, origin } = value;
      return JSON.stringify([operationId, epoch, account, origin]);
    }
    /** Main's selection receipt as selection-receipt.ts keeps it: each new prepare mints a nonce. */
    function hostSelection(): Host {
      let record: HostReceipt | undefined;
      let minted = 0;
      const host: Host = {
        calls: { prepare: 0, confirm: 0, abandon: 0 },
        receipt: () => record && { ...record },
        refusePrepare: false,
        unconfirmed: false,
        onPrepare: undefined,
        onAbandon: undefined,
        port: {
          prepare: (identity, expected) => {
            host.calls.prepare += 1;
            host.onPrepare?.();
            if (host.refusePrepare) return Promise.resolve(false);
            const id = identityKey(identity);
            if (record?.identity === id)
              return Promise.resolve(record.state === 'prepared');
            if (
              (record?.pinGeneration ?? null) !== expected ||
              (record && record.state !== 'disabled')
            )
              return Promise.resolve(false);
            minted += 1;
            record = {
              identity: id,
              pinGeneration: `nonce-${minted}`,
              pin: null,
              state: 'prepared',
            };
            return Promise.resolve(true);
          },
          confirm: (input) => {
            host.calls.confirm += 1;
            if (host.unconfirmed)
              return Promise.resolve({ kind: 'unconfirmed' });
            const id = identityKey(input);
            if (record?.identity === id && record.state === 'prepared')
              record = {
                ...record,
                pin: JSON.stringify(input.pin),
                state: 'selected',
              };
            return Promise.resolve(
              record?.identity === id &&
                record.state === 'selected' &&
                record.pin === JSON.stringify(input.pin)
                ? {
                    kind: 'confirmed',
                    receipt: {
                      ...structuredClone(input),
                      pinGeneration: record.pinGeneration,
                    },
                  }
                : { kind: 'unconfirmed' },
            );
          },
          disable: () => {
            if (record) record = { ...record, state: 'disabled' };
            return Promise.resolve({ kind: 'disabled' });
          },
          abandon: async (identity) => {
            host.calls.abandon += 1;
            await host.onAbandon?.();
            if (
              record?.identity === identityKey(identity) &&
              record.state === 'prepared'
            )
              record = { ...record, state: 'disabled' };
          },
        },
      };
      return host;
    }

    interface Harness {
      readonly importer: CopilotSealedImport;
      readonly unseal: jest.Mock<Uint8Array, [string, string, Uint8Array]>;
      readonly read: jest.Mock<Promise<string | null>, []>;
      readonly published: CopilotGrantHead[];
    }
    function sealedImport(
      state: CopilotPilotState,
      host: Host,
      build = 'seed-build',
      source: Partial<
        Record<'brand' | 'sourceFlavor' | 'sourceMode', string>
      > = {},
    ): Harness {
      const unseal = jest.fn(
        (family: string, generation: string, envelope: Uint8Array) =>
          openVaultFamilySeed({ key, family, generation, envelope }),
      );
      const epoch: CopilotSealedImportEpoch = {
        state: () => (epochOpen ? 'open' : 'closed'),
        unseal,
      };
      const read = jest.fn(
        createCopilotLegacyGenerationReader({ path: legacyPath }),
      );
      const published: CopilotGrantHead[] = [];
      const importer = createCopilotSealedImport({
        state,
        // A later build than COPILOT_SOURCE's: admission never compares it.
        identity: {
          brand: COPILOT_SOURCE.brand,
          build,
          sourceFlavor: COPILOT_SOURCE.sourceFlavor,
          sourceMode: COPILOT_SOURCE.sourceMode,
          ...source,
        },
        legacyGeneration: read,
        epoch,
        selection: host.port,
        published: (head) => published.push(head),
        closeAdmission: () => undefined,
      });
      return { importer, unseal, read, published };
    }
    const PUBLISHED = { kind: 'published' };
    const UNRESOLVED = { kind: 'unresolved' };
    const refused = (reason: string): object => ({ kind: 'refused', reason });

    it('refuses a stale, missing or linked legacy generation before it unseals or writes anything', async () => {
      const state = pilotState();
      const host = hostSelection();
      const h = sealedImport(state, host);
      const current = await writeLegacy('legacy-ciphertext-1');
      const older = hash('legacy-ciphertext-0');
      // Sealed for a generation the file no longer has.
      expect(await h.importer.importSealed(request(older))).toEqual(
        refused('stale'),
      );
      // A link to the same bytes is not main's file.
      const target = join(legacyRoot, 'target');
      await rename(legacyPath, target);
      await symlink(target, legacyPath);
      expect(await h.importer.importSealed(request(current))).toEqual(
        refused('stale'),
      );
      await rm(legacyPath);
      expect(await h.importer.importSealed(request(current))).toEqual(
        refused('stale'),
      );
      await writeFile(legacyPath, '');
      expect(await h.importer.importSealed(request(current))).toEqual(
        refused('stale'),
      );
      expect(h.read).toHaveBeenCalledTimes(4);
      expect(h.unseal).not.toHaveBeenCalled();
      expect(host.calls).toEqual({ prepare: 0, confirm: 0, abandon: 0 });
      expect(state.unused()).toBe(true);
      expect(await encrypted.repository.list()).toEqual([]);
      // The same request over main's file as it stands imports.
      await rm(legacyPath);
      await writeLegacy('legacy-ciphertext-1');
      expect(await h.importer.importSealed(request(current))).toEqual(
        PUBLISHED,
      );
    });

    it('gives a closed or unproven epoch nothing, and opens only a seal for this family and generation', async () => {
      const state = pilotState();
      const host = hostSelection();
      const h = sealedImport(state, host);
      const generation = await writeLegacy('legacy-ciphertext-1');
      epochOpen = false;
      expect(await h.importer.importSealed(request(generation))).toEqual(
        refused('denied'),
      );
      expect(h.read).not.toHaveBeenCalled();
      expect(h.unseal).not.toHaveBeenCalled();
      epochOpen = true;
      const MIRROR = 'remote-control-device-key.mirror';
      const otherKey = await deriveVaultSeedKey(
        randomBytes(32),
        DATA_ROOT_HASH,
        FAMILY,
      );
      const mirrorKey = await deriveVaultSeedKey(
        randomBytes(32),
        DATA_ROOT_HASH,
        MIRROR,
      );
      const grant = serialized(copilotGrant());
      const envelopes = [
        seal(hash('another-generation')),
        seal(generation, grant, otherKey),
        seal(generation, grant, mirrorKey, MIRROR),
        Buffer.from('cvs1.forged'),
        seal(generation, serialized('credential-sentinel')),
        seal(generation, serialized({ ...copilotGrant(), extra: true })),
      ];
      otherKey.fill(0);
      mirrorKey.fill(0);
      for (const envelope of envelopes)
        expect(
          await h.importer.importSealed(request(generation, envelope)),
        ).toEqual(refused('denied'));
      expect(h.unseal).toHaveBeenCalledTimes(envelopes.length);
      expect(host.calls).toEqual({ prepare: 0, confirm: 0, abandon: 0 });
      expect(state.unused()).toBe(true);
      expect(await encrypted.repository.list()).toEqual([]);
    });

    it('does nothing on a second import after selection, in this process or after a restart', async () => {
      const state = pilotState();
      const host = hostSelection();
      const h = sealedImport(state, host);
      const generation = await writeLegacy('legacy-ciphertext-1');
      const first = h.importer.importSealed(request(generation));
      expect(await h.importer.importSealed(request(generation))).toEqual(
        refused('busy'),
      );
      expect(await first).toEqual(PUBLISHED);
      expect(h.importer.current()).toBe(true);
      const head = state.read().authority.head;
      expect(h.published).toEqual([head]);
      expect(head).toMatchObject({
        origin: 'import',
        account: IMPORT_ACCOUNT,
        pinGeneration: 'nonce-1',
      });
      const receipt = host.receipt();
      expect(receipt?.state).toBe('selected');
      const calls = { ...host.calls };
      const sequence = state.read().authority.sequence;
      const revision = state.migration.read().revision;
      const intents = store.listIntents().length;
      expect(await h.importer.importSealed(request(generation))).toEqual(
        PUBLISHED,
      );
      expect(host.calls).toEqual(calls);
      expect(state.read().authority.sequence).toBe(sequence);
      expect(state.migration.read().revision).toBe(revision);
      expect(store.listIntents()).toHaveLength(intents);
      // After a restart main's confirm answers again; nothing is prepared or put.
      await reopen();
      const reopened = encrypted.openCopilotPilotState({ kind: 'existing' });
      const restarted = sealedImport(reopened, host);
      expect(restarted.importer.current()).toBe(false);
      expect(
        await restarted.importer.importSealed(
          request(generation, seal(generation), receipt?.pinGeneration),
        ),
      ).toEqual(PUBLISHED);
      expect(host.calls.prepare).toBe(calls.prepare);
      expect(host.receipt()).toEqual(receipt);
      expect(reopened.read().authority.sequence).toBe(sequence);
      expect(reopened.migration.read().revision).toBe(revision);
      expect(reopened.migration.read().attempts).toHaveLength(1);
      expect(store.listIntents()).toHaveLength(intents);
      expect(restarted.importer.current()).toBe(true);
    });

    it('recovers after a restart as resupply, and a resupply keeps the predecessor it bound', async () => {
      let state = pilotState();
      const host = hostSelection();
      let h = sealedImport(state, host);
      expect(await h.importer.recover()).toBe('resupply');
      const generation = await writeLegacy('legacy-ciphertext-1');
      // Main prepares (and re-mints its nonce), then the epoch closes before the put.
      host.onPrepare = (): void => {
        epochOpen = false;
      };
      expect(await h.importer.importSealed(request(generation))).toEqual(
        UNRESOLVED,
      );
      host.onPrepare = undefined;
      expect(state.read().binding?.phase).toBe('ingress_accepted');
      expect(await encrypted.repository.list()).toEqual([]);
      const prepared = host.receipt();
      expect(prepared?.state).toBe('prepared');
      await reopen();
      state = encrypted.openCopilotPilotState({ kind: 'existing' });
      // An app update in between: the binding's build is provenance only.
      h = sealedImport(state, host, 'later-build');
      // Recovery needs no epoch: a daemon started before main still asks for it.
      expect(await h.importer.recover()).toBe('resupply');
      epochOpen = true;
      // Main now reports its prepared nonce; the binding still holds null.
      expect(
        await h.importer.importSealed(
          request(generation, seal(generation), prepared?.pinGeneration),
        ),
      ).toEqual(PUBLISHED);
      expect(host.receipt()).toMatchObject({
        pinGeneration: prepared?.pinGeneration,
        state: 'selected',
      });
      expect(state.migration.read().attempts).toHaveLength(1);
      expect(state.read().binding?.identity.build).toBe('seed-build');
      expect(h.importer.current()).toBe(true);
    });

    it('resupplies a put a stop left pending after restart, and commits it once', async () => {
      let state = pilotState();
      const host = hostSelection();
      const generation = await writeLegacy('legacy-ciphertext-1');
      // The put intent is durable; the process stops before the entry commits.
      const stop = jest
        .spyOn(store, 'commitEntry')
        .mockImplementationOnce(() => {
          throw new Error('Stopped before commit.');
        });
      expect(
        await sealedImport(state, host).importer.importSealed(
          request(generation),
        ),
      ).toEqual(UNRESOLVED);
      stop.mockRestore();
      const pending = store.listIntents().filter((i) => i.family === FAMILY);
      expect(pending.map((i) => i.state)).toEqual(['pending']);
      await reopen();
      state = encrypted.openCopilotPilotState({ kind: 'existing' });
      const h = sealedImport(state, host);
      expect(await h.importer.recover()).toBe('resupply');
      expect(
        await h.importer.importSealed(
          request(generation, seal(generation), host.receipt()?.pinGeneration),
        ),
      ).toEqual(PUBLISHED);
      expect(
        store
          .listIntents()
          .filter((i) => i.family === FAMILY)
          .map((i) => [i.sequence, i.state]),
      ).toEqual([[pending[0]?.sequence, 'committed']]);
      expect(state.migration.read().attempts).toHaveLength(1);
      expect(h.importer.current()).toBe(true);
    });

    it('recovers a committed import as unresolved until main confirms it, without the epoch', async () => {
      const state = pilotState();
      const host = hostSelection();
      host.unconfirmed = true;
      const h = sealedImport(state, host);
      const generation = await writeLegacy('legacy-ciphertext-1');
      expect(await h.importer.importSealed(request(generation))).toEqual(
        UNRESOLVED,
      );
      expect(state.read().binding?.phase).toBe('committed');
      expect(state.read().authority.head).toBeNull();
      await reopen();
      // A CLI-first daemon has no spawn epoch; recovery still finishes.
      epochOpen = false;
      const reopened = encrypted.openCopilotPilotState({ kind: 'existing' });
      const restarted = sealedImport(reopened, host);
      expect(await restarted.importer.recover()).toBe('unresolved');
      expect(restarted.published).toEqual([]);
      host.unconfirmed = false;
      expect(await restarted.importer.recover()).toBe('published');
      expect(restarted.importer.current()).toBe(true);
      expect(restarted.published).toEqual([reopened.read().authority.head]);
      expect(host.calls.prepare).toBe(1);
      expect(restarted.unseal).not.toHaveBeenCalled();
    });

    it('retires an unaccepted binding when the source refreshed, and imports the new generation', async () => {
      const state = pilotState();
      const host = hostSelection();
      const h = sealedImport(state, host);
      const first = await writeLegacy('legacy-ciphertext-1');
      host.refusePrepare = true;
      expect(await h.importer.importSealed(request(first))).toEqual(UNRESOLVED);
      host.refusePrepare = false;
      const old = state.read().binding;
      expect(old?.phase).toBe('ingress_accepted');
      const second = await writeLegacy('legacy-ciphertext-2');
      expect(await h.importer.importSealed(request(first))).toEqual(
        refused('stale'),
      );
      // The replacing call only retires; main's resend then imports.
      expect(await h.importer.importSealed(request(second))).toEqual(
        UNRESOLVED,
      );
      expect(state.read().binding).toMatchObject({
        phase: 'retired',
        operationId: old?.operationId,
      });
      expect(await h.importer.recover()).toBe('resupply');
      expect(await h.importer.importSealed(request(second))).toEqual(PUBLISHED);
      const b = state.read().binding;
      expect(b?.phase).toBe('published');
      expect(b?.identity.generation).toBe(second);
      expect(b?.operationId).not.toBe(old?.operationId);
      expect(state.read().controls).toEqual([
        expect.objectContaining({
          kind: 'retirement',
          operationId: old?.operationId,
          phase: 'retired',
        }),
      ]);
      expect(state.migration.read().attempts.map((a) => a.disposition)).toEqual(
        ['cancelled', 'committed'],
      );
      expect(host.calls.abandon).toBe(1);
      expect(h.importer.current()).toBe(true);
    });

    it("never retires or supersedes another source's unaccepted import for a refreshed generation", async () => {
      const state = pilotState();
      const host = hostSelection();
      const h = sealedImport(state, host);
      const first = await writeLegacy('legacy-ciphertext-1');
      /** Each other source leaves the vault, journal and main's receipt as they were. */
      async function othersRefused(generation: string): Promise<void> {
        const bundle = structuredClone(state.read());
        const journal = structuredClone(state.migration.read());
        const calls = { ...host.calls };
        const receipt = host.receipt();
        // Only the build is provenance; each other source field is a different source.
        for (const source of [
          { brand: 'other-brand' },
          { sourceFlavor: 'other-flavor' },
          { sourceMode: 'production' },
        ]) {
          const other = sealedImport(state, host, 'seed-build', source);
          expect(
            await other.importer.importSealed(request(generation)),
          ).toEqual(refused('occupied'));
          expect(state.read()).toEqual(bundle);
          expect(state.migration.read()).toEqual(journal);
          expect(host.calls).toEqual(calls);
          expect(host.receipt()).toEqual(receipt);
          expect(other.published).toEqual([]);
        }
      }
      // A stop between the seed attempt and begin leaves it unbound at the head.
      const held = state.migration.prepare(
        { ...COPILOT_SOURCE, build: 'seed-build', generation: first },
        Math.max(
          state.migration.read().head.epoch,
          state.read().migrationEpoch,
        ),
      );
      const second = await writeLegacy('legacy-ciphertext-2');
      await othersRefused(second);
      await writeLegacy('legacy-ciphertext-1');
      // Its own source resumes it; main prepares, then the epoch closes before the put.
      host.onPrepare = (): void => {
        epochOpen = false;
      };
      expect(await h.importer.importSealed(request(first))).toEqual(UNRESOLVED);
      host.onPrepare = undefined;
      epochOpen = true;
      const inFlight = state.read().binding;
      expect(inFlight).toMatchObject({
        phase: 'ingress_accepted',
        attemptId: held.id,
      });
      const prepared = host.receipt();
      expect(prepared?.state).toBe('prepared');
      await writeLegacy('legacy-ciphertext-2');
      await othersRefused(second);
      // The original generation's bytes return; its own source resumes and publishes it.
      await writeLegacy('legacy-ciphertext-1');
      expect(
        await h.importer.importSealed(
          request(first, seal(first), prepared?.pinGeneration),
        ),
      ).toEqual(PUBLISHED);
      expect(state.read().binding).toMatchObject({
        phase: 'published',
        operationId: inFlight?.operationId,
        identity: { generation: first },
      });
      expect(host.receipt()).toMatchObject({
        pinGeneration: prepared?.pinGeneration,
        state: 'selected',
      });
      expect(state.migration.read().attempts).toHaveLength(1);
      expect(host.calls.abandon).toBe(0);
      expect(h.published).toEqual([state.read().authority.head]);
    });

    it('seeds no replacement attempt when a stop lands while main abandons the old binding', async () => {
      let state = pilotState();
      const host = hostSelection();
      const h = sealedImport(state, host);
      const first = await writeLegacy('legacy-ciphertext-1');
      host.refusePrepare = true;
      expect(await h.importer.importSealed(request(first))).toEqual(UNRESOLVED);
      host.refusePrepare = false;
      const old = state.read().binding;
      const second = await writeLegacy('legacy-ciphertext-2');
      let release = (): void => undefined;
      let revision = -1;
      const abandoning = new Promise<void>((reached) => {
        host.onAbandon = (): Promise<void> =>
          new Promise<void>((resume) => {
            revision = state.migration.read().revision;
            release = resume;
            reached();
          });
      });
      const replacing = h.importer.importSealed(request(second));
      await abandoning;
      h.importer.stop();
      release();
      expect(await replacing).toEqual(UNRESOLVED);
      host.onAbandon = undefined;
      // The retirement finishes; no attempt for the replacement is journalled.
      expect(state.read().binding).toMatchObject({
        phase: 'retired',
        operationId: old?.operationId,
      });
      expect(state.migration.read().revision).toBe(revision);
      expect(
        state.migration.read().attempts.map((a) => a.identity.generation),
      ).toEqual([first]);
      expect(state.migration.read().head.attemptId).toBeNull();
      // After a restart the journal and authority agree, and the replacement imports.
      await reopen();
      state = encrypted.openCopilotPilotState({ kind: 'existing' });
      const restarted = sealedImport(state, host);
      expect(await restarted.importer.recover()).toBe('resupply');
      expect(await restarted.importer.importSealed(request(second))).toEqual(
        PUBLISHED,
      );
      expect(state.migration.read().attempts.map((a) => a.disposition)).toEqual(
        ['cancelled', 'committed'],
      );
    });

    it('finishes a retirement a stop interrupted before the refreshed generation imports', async () => {
      let state = pilotState();
      const host = hostSelection();
      const first = await writeLegacy('legacy-ciphertext-1');
      host.refusePrepare = true;
      expect(
        await sealedImport(state, host).importer.importSealed(request(first)),
      ).toEqual(UNRESOLVED);
      host.refusePrepare = false;
      const old = state.read().binding;
      if (!old) throw new Error('Not bound');
      // The fence commits; the process stops before the retirement does.
      createCopilotImportControls({
        state,
        admitted: () => true,
        selection: host.port,
        closeAdmission: () => undefined,
        published: () => undefined,
      }).beginCancellation(old.operationId);
      expect(state.read().binding?.phase).toBe('cancelling');
      await reopen();
      state = encrypted.openCopilotPilotState({ kind: 'existing' });
      const h = sealedImport(state, host);
      // The fenced generation is refused without finishing the retirement.
      const sequence = state.read().authority.sequence;
      const revision = state.migration.read().revision;
      expect(await h.importer.importSealed(request(first))).toEqual(
        refused('occupied'),
      );
      expect(state.read().authority.sequence).toBe(sequence);
      expect(state.migration.read().revision).toBe(revision);
      expect(state.read().binding?.phase).toBe('cancelling');
      expect(host.calls.abandon).toBe(0);
      // The refreshed generation leaves the cancellation to recover().
      const second = await writeLegacy('legacy-ciphertext-2');
      expect(await h.importer.importSealed(request(second))).toEqual(
        UNRESOLVED,
      );
      expect(state.read().authority.sequence).toBe(sequence);
      expect(state.migration.read().revision).toBe(revision);
      expect(host.calls.abandon).toBe(0);
      expect(await h.importer.recover()).toBe('resupply');
      expect(state.read().binding?.phase).toBe('retired');
      expect(host.calls.abandon).toBe(1);
      expect(await h.importer.importSealed(request(second))).toEqual(PUBLISHED);
      expect(state.read().binding?.identity.generation).toBe(second);
      expect(state.read().controls).toEqual([
        expect.objectContaining({
          operationId: old.operationId,
          phase: 'retired',
        }),
      ]);
    });

    it('never imports a retired generation again, even under a later build', async () => {
      const state = pilotState();
      const host = hostSelection();
      const first = await writeLegacy('legacy-ciphertext-1');
      host.refusePrepare = true;
      expect(
        await sealedImport(state, host).importer.importSealed(request(first)),
      ).toEqual(UNRESOLVED);
      host.refusePrepare = false;
      const old = state.read().binding;
      if (!old) throw new Error('Not bound');
      await createCopilotImportControls({
        state,
        admitted: () => true,
        selection: host.port,
        closeAdmission: () => undefined,
        published: () => undefined,
      }).cancel(old.operationId);
      expect(state.read().binding?.phase).toBe('retired');
      const sequence = state.read().authority.sequence;
      const revision = state.migration.read().revision;
      const prepared = host.calls.prepare;
      // The identity differs only by build; the legacy bytes are the same.
      const later = sealedImport(state, host, 'later-build');
      expect(await later.importer.importSealed(request(first))).toEqual(
        refused('occupied'),
      );
      expect(state.read().authority.sequence).toBe(sequence);
      expect(state.migration.read().revision).toBe(revision);
      expect(host.calls.prepare).toBe(prepared);
      expect(await encrypted.repository.list()).toEqual([]);
      const second = await writeLegacy('legacy-ciphertext-2');
      expect(await later.importer.importSealed(request(second))).toEqual(
        PUBLISHED,
      );
    });

    it('refuses a vault that already holds a setup account as occupied, without a migration write', async () => {
      const state = pilotState();
      const record = await state.journal.read();
      expect(
        await state.journal.compareExchange(0, {
          ...record,
          sequence: 1,
          mutation: {
            operationId: 'setup',
            epoch: 'setup-epoch',
            account: COPILOT_ACCOUNT,
            origin: 'setup',
            kind: 'create',
            from: null,
            committed: null,
            probeConfirmed: false,
            cancelling: false,
          },
        }),
      ).toBe(true);
      const host = hostSelection();
      const h = sealedImport(state, host);
      const generation = await writeLegacy('legacy-ciphertext-1');
      expect(await h.importer.importSealed(request(generation))).toEqual(
        refused('occupied'),
      );
      expect(state.migration.read()).toMatchObject({
        revision: 0,
        attempts: [],
      });
      expect(state.read().binding).toBeNull();
      expect(host.calls).toEqual({ prepare: 0, confirm: 0, abandon: 0 });
    });

    it('refuses a vault with a completed setup account as occupied, without a migration write', async () => {
      const state = pilotState();
      const setup = createCopilotVaultGrantAuthority({
        repository: () => Promise.resolve(encrypted.repository),
        writer: () => Promise.resolve(state.writer),
        probeKeyIfDue: () => encrypted.probeKeyIfDue(),
        journal: state.journal,
        probe: () => Promise.resolve(),
        refresh: () => Promise.reject(new Error('No refresh is due')),
        selection: {
          confirm: (input) =>
            Promise.resolve({
              kind: 'confirmed',
              receipt: {
                ...structuredClone(input),
                pinGeneration: 'setup-pin',
              },
            }),
          disable: () => Promise.resolve({ kind: 'disabled' }),
        },
        recipient: {
          admitted: () => true,
          deliver: (): void => undefined,
          revoke: (): void => undefined,
        },
        now: () => COPILOT_NOW,
      });
      const head = readyHead(await setup.create(copilotGrant(), 'setup'));
      expect(head.origin).toBe('setup');
      expect(state.read().authority.head).toEqual(head);
      expect(state.read().authority.mutation).toBeNull();
      const sequence = state.read().authority.sequence;
      const host = hostSelection();
      const h = sealedImport(state, host);
      const generation = await writeLegacy('legacy-ciphertext-1');
      expect(await h.importer.importSealed(request(generation))).toEqual(
        refused('occupied'),
      );
      expect(state.migration.read()).toMatchObject({
        revision: 0,
        attempts: [],
      });
      expect(state.read().binding).toBeNull();
      expect(state.read().authority.head).toEqual(head);
      expect(state.read().authority.sequence).toBe(sequence);
      expect(host.calls).toEqual({ prepare: 0, confirm: 0, abandon: 0 });
      expect(h.published).toEqual([]);
    });

    it('never imports again after an accepted import was removed, even a new generation', async () => {
      const state = pilotState();
      const host = hostSelection();
      const h = sealedImport(state, host);
      const first = await writeLegacy('legacy-ciphertext-1');
      // Due for refresh, so presenting rotates the entry before removal.
      expect(
        await h.importer.importSealed(
          request(first, seal(first, serialized(copilotGrant('', 600_000)))),
        ),
      ).toEqual(PUBLISHED);
      const head = state.read().authority.head;
      if (!head) throw new Error('Not published');
      const authority = createCopilotVaultGrantAuthority({
        repository: () => Promise.resolve(encrypted.repository),
        writer: () => Promise.resolve(state.writer),
        probeKeyIfDue: () => encrypted.probeKeyIfDue(),
        journal: state.journal,
        probe: () => Promise.reject(new Error('An import is never probed')),
        refresh: () =>
          Promise.resolve({ kind: 'success', grant: copilotGrant('-rotated') }),
        selection: {
          confirm: (input) => host.port.confirm(input),
          disable: (input) => host.port.disable(input),
        },
        recipient: {
          admitted: () => true,
          deliver: (): void => undefined,
          revoke: (): void => undefined,
        },
        now: () => COPILOT_NOW,
      });
      expect((await authority.present('recipient', head.epoch)).kind).toBe(
        'delivered',
      );
      expect(await authority.remove(head.epoch)).toEqual({ kind: 'removed' });
      // The binding keeps the import's pin; its retirement pins the deleted rotation.
      const old = state.read().binding;
      expect(old).toMatchObject({ phase: 'retired', destination: head.pin });
      expect(state.read().controls).toEqual([
        expect.objectContaining({
          kind: 'retirement',
          operationId: old?.operationId,
          destination: { ...head.pin, revision: head.pin.revision + 1 },
        }),
      ]);
      const sequence = state.read().authority.sequence;
      const revision = state.migration.read().revision;
      expect(await h.importer.importSealed(request(first))).toEqual(
        refused('occupied'),
      );
      expect(state.read().authority.sequence).toBe(sequence);
      expect(state.migration.read().revision).toBe(revision);
      // Reconnecting after Disconnect is a setup (P8), never a second import.
      const prepared = host.calls.prepare;
      const second = await writeLegacy('legacy-ciphertext-2');
      expect(
        await h.importer.importSealed(
          request(second, seal(second), host.receipt()?.pinGeneration),
        ),
      ).toEqual(refused('occupied'));
      expect(state.read().authority.sequence).toBe(sequence);
      expect(state.migration.read().revision).toBe(revision);
      expect(host.calls.prepare).toBe(prepared);
      expect(await encrypted.repository.list()).toEqual([]);
      expect(state.read().binding).toMatchObject({
        phase: 'retired',
        identity: { generation: first },
      });
      expect(h.published).toEqual([head]);
    });

    it('never commits a generation the source replaced while main prepared, and imports the replacement', async () => {
      const state = pilotState();
      const host = hostSelection();
      const h = sealedImport(state, host);
      const first = await writeLegacy('legacy-ciphertext-1');
      // The legacy writer replaces the file while main's prepare is in flight.
      host.onPrepare = (): void => {
        writeFileSync(legacyPath, 'legacy-ciphertext-2');
      };
      expect(await h.importer.importSealed(request(first))).toEqual(UNRESOLVED);
      host.onPrepare = undefined;
      expect(state.read().binding?.phase).toBe('ingress_accepted');
      expect(state.read().authority.head).toBeNull();
      expect(h.published).toEqual([]);
      expect(await encrypted.repository.list()).toEqual([]);
      expect(store.listIntents().filter((i) => i.family === FAMILY)).toEqual(
        [],
      );
      const prepared = host.receipt();
      expect(prepared?.state).toBe('prepared');
      const second = hash('legacy-ciphertext-2');
      // The replacing call only retires; main's resend then imports.
      expect(
        await h.importer.importSealed(
          request(second, seal(second), prepared?.pinGeneration),
        ),
      ).toEqual(UNRESOLVED);
      expect(state.read().binding).toMatchObject({
        phase: 'retired',
        identity: { generation: first },
      });
      expect(await h.importer.recover()).toBe('resupply');
      expect(
        await h.importer.importSealed(
          request(second, seal(second), prepared?.pinGeneration),
        ),
      ).toEqual(PUBLISHED);
      expect(state.read().binding?.identity.generation).toBe(second);
      expect(h.published).toEqual([state.read().authority.head]);
      expect(host.calls.abandon).toBe(1);
    });

    it('refuses a retired generation that returns while another awaits main, without recovering that import for it', async () => {
      const state = pilotState();
      const host = hostSelection();
      const h = sealedImport(state, host);
      const first = await writeLegacy('legacy-ciphertext-1');
      host.refusePrepare = true;
      expect(await h.importer.importSealed(request(first))).toEqual(UNRESOLVED);
      host.refusePrepare = false;
      // The source refreshes; the new generation commits, main doesn't confirm it.
      const second = await writeLegacy('legacy-ciphertext-2');
      host.unconfirmed = true;
      // The first call only retires the old binding; the resend commits.
      expect(await h.importer.importSealed(request(second))).toEqual(
        UNRESOLVED,
      );
      expect(state.read().binding).toMatchObject({
        phase: 'retired',
        identity: { generation: first },
      });
      expect(await h.importer.importSealed(request(second))).toEqual(
        UNRESOLVED,
      );
      host.unconfirmed = false;
      expect(state.read().binding).toMatchObject({
        phase: 'committed',
        identity: { generation: second },
      });
      // The retired generation's bytes come back as main's file, and a later
      // build's identity is not in the journal.
      await writeLegacy('legacy-ciphertext-1');
      const later = sealedImport(state, host, 'later-build');
      const sequence = state.read().authority.sequence;
      const revision = state.migration.read().revision;
      const calls = { ...host.calls };
      expect(await later.importer.importSealed(request(first))).toEqual(
        refused('occupied'),
      );
      expect(state.read().authority.sequence).toBe(sequence);
      expect(state.migration.read().revision).toBe(revision);
      expect(host.calls).toEqual(calls);
      expect(later.published).toEqual([]);
      // A newer generation neither retires nor recovers the accepted import.
      const third = await writeLegacy('legacy-ciphertext-3');
      expect(await later.importer.importSealed(request(third))).toEqual(
        UNRESOLVED,
      );
      expect(state.read().authority.sequence).toBe(sequence);
      expect(state.migration.read().revision).toBe(revision);
      expect(host.calls).toEqual(calls);
      expect(later.published).toEqual([]);
      expect(state.read().binding?.phase).toBe('committed');
      // The committed generation still publishes through its own recovery.
      expect(await later.importer.recover()).toBe('published');
      expect(state.read().binding).toMatchObject({
        phase: 'published',
        identity: { generation: second },
      });
      expect(later.published).toEqual([state.read().authority.head]);
    });

    it('refuses a journal-only generation without retiring another generation it could resupply', async () => {
      const state = pilotState();
      const host = hostSelection();
      const h = sealedImport(state, host);
      const first = await writeLegacy('legacy-ciphertext-1');
      // A stop between the seed prepare and begin leaves only a journal attempt.
      const prepare = state.migration.prepare.bind(state.migration);
      const stop = jest
        .spyOn(state.migration, 'prepare')
        .mockImplementationOnce((identity, epoch) => {
          prepare(identity, epoch);
          throw new Error('Stopped before begin.');
        });
      expect(await h.importer.importSealed(request(first))).toEqual(UNRESOLVED);
      stop.mockRestore();
      expect(state.read().binding).toBeNull();
      // The source refreshes; the new generation binds but main refuses to prepare.
      const second = await writeLegacy('legacy-ciphertext-2');
      host.refusePrepare = true;
      expect(await h.importer.importSealed(request(second))).toEqual(
        UNRESOLVED,
      );
      host.refusePrepare = false;
      const resuppliable = state.read().binding;
      expect(resuppliable).toMatchObject({
        phase: 'ingress_accepted',
        identity: { generation: second },
      });
      // The superseded generation's bytes come back as main's file.
      await writeLegacy('legacy-ciphertext-1');
      const sequence = state.read().authority.sequence;
      const revision = state.migration.read().revision;
      expect(await h.importer.importSealed(request(first))).toEqual(
        refused('occupied'),
      );
      expect(state.read().binding).toEqual(resuppliable);
      expect(state.read().controls).toEqual([]);
      expect(state.read().authority.sequence).toBe(sequence);
      expect(state.migration.read().revision).toBe(revision);
      expect(host.calls.abandon).toBe(0);
      // A later build's identity for it isn't journalled; the generation is.
      const calls = { ...host.calls };
      const later = sealedImport(state, host, 'later-build');
      expect(await later.importer.importSealed(request(first))).toEqual(
        refused('occupied'),
      );
      expect(state.read().binding).toEqual(resuppliable);
      expect(state.read().controls).toEqual([]);
      expect(state.read().authority.sequence).toBe(sequence);
      expect(state.migration.read().revision).toBe(revision);
      expect(host.calls).toEqual(calls);
      expect(later.published).toEqual([]);
      // The resuppliable generation still imports once its bytes return.
      await writeLegacy('legacy-ciphertext-2');
      expect(await h.importer.importSealed(request(second))).toEqual(PUBLISHED);
      expect(state.read().binding).toMatchObject({
        phase: 'published',
        operationId: resuppliable?.operationId,
      });
      expect(h.importer.current()).toBe(true);
    });
  });
});

// CAN-4513 P9-S1b: the daemon module over the sealed import, and the vault's
// gated pilot state it opens.
type Handler = (params: object) => Promise<unknown>;
function handler(module: RuntimeModule, name: string): Handler {
  const instructions = module.handlers.instructions as Record<string, Handler>;
  const found = instructions[name];
  if (!found) throw new Error(`Missing handler ${name}`);
  return found;
}

const GENERATION = 'a'.repeat(64);

function fakeImport(result: CopilotSealedImportResult): {
  readonly importer: CopilotSealedImport;
  readonly seen: { generation: string; predecessor: string | null }[];
  readonly envelopes: Uint8Array[];
  readonly copies: string[];
  stopped: number;
} {
  const fake = {
    seen: [] as { generation: string; predecessor: string | null }[],
    envelopes: [] as Uint8Array[],
    copies: [] as string[],
    stopped: 0,
    importer: undefined as unknown as CopilotSealedImport,
  };
  fake.importer = {
    importSealed: (
      request: CopilotSealedImportRequest,
    ): Promise<CopilotSealedImportResult> => {
      fake.seen.push({
        generation: request.generation,
        predecessor: request.predecessorGeneration,
      });
      fake.envelopes.push(request.envelope);
      fake.copies.push(Buffer.from(request.envelope).toString('utf8'));
      return Promise.resolve(result);
    },
    recover: (): Promise<'published'> => Promise.resolve('published'),
    current: (): boolean => true,
    stop: (): void => {
      fake.stopped += 1;
    },
  };
  return fake;
}

describe('the sealed Copilot import module (CAN-4513 P9-S1b)', () => {
  it('opens the Copilot pilot state only for a composition that selected the active copilot-account row, and issues it once', async () => {
    let made = 0;
    const make = (
      selectedFamilies?: readonly DaemonVaultFamily[],
      rows?: readonly DaemonVaultFamilyRow[],
    ): DaemonVault =>
      createDaemonVault({
        secureDataRoot: join(root, `copilot-${String((made += 1))}`),
        platform: { os: 'darwin', secureFiles: recordingSecureFiles() },
        slots: createFakeSecretProtection({ backend: 'macos_keychain' }).port,
        ...(selectedFamilies && { selectedFamilies }),
        ...(rows && { rows }),
      });
    const mode = { kind: 'initialize-unused', hostFence: 'absent' } as const;
    // CAN-10637: a reserved row is never opened, even when listed.
    const reserved = DAEMON_VAULT_FAMILY_ROWS.map((row) =>
      row.family === 'copilot-account'
        ? { ...row, state: 'reserved' as const }
        : row,
    );
    for (const unselected of [
      make(),
      make([]),
      make(['workflow-vault-keys']),
      make(['copilot-account'], reserved),
    ]) {
      try {
        await expect(unselected.copilotPilotState(mode)).rejects.toMatchObject({
          payload: { code: 'core.vault.entry.writerRefused' },
        });
        // ADR 7 custody mints no writer of its own.
        await expect(
          unselected.writer('copilot-account'),
        ).rejects.toMatchObject({
          payload: { code: 'core.vault.entry.writerRefused' },
        });
      } finally {
        await unselected.dispose();
      }
    }
    const selected = make(['copilot-account']);
    try {
      const state = await selected.copilotPilotState(mode);
      expect(state.unused()).toBe(true);
      await expect(selected.copilotPilotState(mode)).rejects.toThrow();
      await expect(selected.writer('copilot-account')).rejects.toMatchObject({
        payload: { code: 'core.vault.entry.writerRefused' },
      });
    } finally {
      await selected.dispose();
    }
  });

  it('binds the copilot-account family the spawn epoch seals', () => {
    expect(COPILOT_SEALED_IMPORT_FAMILY).toBe('copilot-account');
  });

  it('passes the sealed envelope through as its UTF-8 bytes, answers with the import result, and zero-fills the bytes afterwards', async () => {
    for (const result of [
      { kind: 'published' },
      { kind: 'refused', reason: 'stale' },
      { kind: 'refused', reason: 'denied' },
      { kind: 'refused', reason: 'busy' },
      { kind: 'refused', reason: 'occupied' },
      { kind: 'unresolved' },
    ] as const) {
      const fake = fakeImport(result);
      const { module } = createCopilotSealedImportModule({
        open: () => Promise.resolve(fake.importer),
      });
      await expect(
        handler(
          module,
          'core.vault.copilot.import',
        )({
          generation: GENERATION,
          predecessorGeneration: 'nonce-1',
          envelope: 'v1.sealed-envelope',
        }),
      ).resolves.toEqual(result);
      expect(fake.seen).toEqual([
        { generation: GENERATION, predecessor: 'nonce-1' },
      ]);
      expect(fake.copies).toEqual(['v1.sealed-envelope']);
      expect(fake.envelopes[0]?.every((byte) => byte === 0)).toBe(true);
    }
  });

  it('opens the import once, and a failed open answers storage unavailable without keeping the failure', async () => {
    const fake = fakeImport({ kind: 'published' });
    const open = jest
      .fn<Promise<CopilotSealedImport>, []>()
      .mockRejectedValueOnce(new Error('locked /secret/path'))
      .mockResolvedValue(fake.importer);
    const { module } = createCopilotSealedImportModule({ open });
    const params = {
      generation: GENERATION,
      predecessorGeneration: null,
      envelope: 'v1.sealed',
    };
    const run = handler(module, 'core.vault.copilot.import');
    const refusal = await run(params).catch((error: unknown) => error);
    expect(refusal).toMatchObject({
      payload: { code: 'core.vault.family.storageUnavailable' },
    });
    // The refusal carries a code, never the path or the envelope.
    expect(JSON.stringify(refusal)).not.toContain('/secret/path');
    expect(JSON.stringify(refusal)).not.toContain('v1.sealed');
    await expect(run(params)).resolves.toEqual({ kind: 'published' });
    await expect(run(params)).resolves.toEqual({ kind: 'published' });
    await expect(
      handler(module, 'core.vault.copilot.import.recover')({}),
    ).resolves.toEqual({ outcome: 'published' });
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('after stop opens nothing, answers busy and unresolved, and stops the opened import', async () => {
    const fake = fakeImport({ kind: 'published' });
    const open = jest.fn(() => Promise.resolve(fake.importer));
    const composed = createCopilotSealedImportModule({ open });
    const run = handler(composed.module, 'core.vault.copilot.import');
    const params = {
      generation: GENERATION,
      predecessorGeneration: null,
      envelope: 'v1.sealed',
    };
    await expect(run(params)).resolves.toEqual({ kind: 'published' });
    composed.stop();
    expect(fake.stopped).toBe(1);
    await expect(run(params)).resolves.toEqual({
      kind: 'refused',
      reason: 'busy',
    });
    await expect(
      handler(composed.module, 'core.vault.copilot.import.recover')({}),
    ).resolves.toEqual({ outcome: 'unresolved' });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('stops an import whose open settles after stop, and never hands it out', async () => {
    const fake = fakeImport({ kind: 'published' });
    let release: (value: CopilotSealedImport) => void = () => undefined;
    const composed = createCopilotSealedImportModule({
      open: () =>
        new Promise<CopilotSealedImport>((resolve) => {
          release = resolve;
        }),
    });
    const pending = handler(
      composed.module,
      'core.vault.copilot.import',
    )({
      generation: GENERATION,
      predecessorGeneration: null,
      envelope: 'v1.sealed',
    });
    composed.stop();
    release(fake.importer);
    await expect(pending).resolves.toEqual({ kind: 'refused', reason: 'busy' });
    expect(fake.stopped).toBe(1);
    expect(fake.seen).toEqual([]);
  });
});
