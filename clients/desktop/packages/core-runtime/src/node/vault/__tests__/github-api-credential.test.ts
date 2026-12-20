import { createGitHubCredentialLeasePort } from '../../git/github-credential-lease';
// CAN-4109: the daemon's pull request reads lease the stored GitHub token
// under the `github-api` purpose, one dispatch and one operation at a time;
// the Git purposes and Git operations never cross over (CAN-9912).
import { mkdtemp, rename, rm } from 'node:fs/promises';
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
import { GITHUB_PAT_OWNED_FAMILY_ROW } from '../families';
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
import { readdirSync, readFileSync } from 'node:fs';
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
  createCopilotMigrationUse,
  type CopilotUseCompletion,
} from '../copilot-use';
import type { MigrationLineageContext } from '../migration-ports';
import type { CopilotPilotState } from '../repository/copilot-pilot-state';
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
});
