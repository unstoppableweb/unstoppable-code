import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deriveVaultSeedKey,
  openVaultFamilySeed,
  sealVaultFamilySeed,
} from '@canopy/core-transport';
import {
  CORE_VAULT_COPILOT_CONNECTION_GRANT,
  CORE_VAULT_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_QUERY_DEFINITIONS,
  VaultEntryMetadataSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { CopilotHostSelection } from '@canopy/protocol/copilot-selection';
import { createFakeSecretProtection } from '../../../platform/testing/fake-secret-protection';
import { createCanopyDispatcher } from '../../../runtime/dispatcher';
import type { VaultPutOutcome } from '../../../vault/contracts';
import {
  createGitHubCredentialLeasePort,
  type GitHubCredentialLeasePort,
  type GitHubCredentialLeaseRequest,
  type GitHubCredentialPurpose,
} from '../../git/github-credential-lease';
import { createCopilotVaultGrantAuthority } from '../copilot-grant-authority';
import type {
  CopilotAuthorityRecord,
  CopilotGrantAuthorityOptions,
  CopilotGrantHead,
  CopilotGrantResult,
  CopilotVaultGrant,
  CopilotVaultGrantAuthority,
} from '../copilot-grant-contracts';
import {
  createCopilotImportControls,
  type CopilotImportControls,
} from '../copilot-import';
import {
  COPILOT_LEGACY_CREDENTIAL_FILE,
  createCopilotLegacyGenerationReader,
  createCopilotSealedImport,
  type CopilotSealedImport,
  type CopilotSealedImportResult,
  type CopilotSealedImportSelection,
} from '../copilot-sealed-import';
import { createCopilotSealedImportModule } from '../copilot-sealed-import-module';
import {
  createCopilotMigrationUse,
  type CopilotUseCompletion,
} from '../copilot-use';
import { createDaemonVault, type DaemonVaultOptions } from '../daemon-vault';
import {
  DAEMON_VAULT_FAMILY_ROWS,
  GITHUB_PAT_OWNED_FAMILY_ROW,
} from '../families';
import {
  createGitHubCredentialAuthority,
  createVaultFamilyAuthority,
  type GitHubCredentialAuthority,
} from '../github-credential-authority';
import { createGitHubCredentialFenceStore } from '../github-credential-fence-store';
import type { MigrationLineageContext } from '../migration-ports';
import {
  recordingSecureFiles,
  storeFixtureClock,
  storeFolder,
  type StoreFolder,
} from '../repository/__tests__/store-fixtures';
import type { CopilotPilotState } from '../repository/copilot-pilot-state';
import {
  openVaultReadRepository,
  type VaultReadRepository,
} from '../repository/read-repository';
import type { VaultStore } from '../repository/store';
import type {
  VaultBlockReason,
  VaultMutationFailure,
} from '../../../vault/contracts';

const FAMILY = 'copilot-account';
let folder: StoreFolder;
let protection: ReturnType<typeof createFakeSecretProtection>;
let store: VaultStore;
let vault: VaultReadRepository;

const keychain = (): typeof protection =>
  createFakeSecretProtection({ backend: 'macos_keychain' });
const yields = (work: Promise<unknown>, expected: unknown): Promise<void> =>
  expect(work).resolves.toEqual(expected);
async function open(): Promise<void> {
  store = await folder.opened();
  const opened = await openVaultReadRepository({
    store,
    slots: protection.port,
    signal: new AbortController().signal,
    minProbeIntervalMs: 0,
    clock: storeFixtureClock,
  });
  if (opened.kind !== 'opened') throw new Error('Vault failed to open');
  vault = opened.vault;
}
const close = (): void => {
  vault.dispose();
  store.close();
};
beforeEach(async () => {
  folder = storeFolder();
  protection = keychain();
  await open();
});
afterEach(() => {
  close();
  folder.remove();
});

describe('stored GitHub token', () => {
  const identity = { brandId: 'canopy', build: 'development' };
  const READS = [
    'core.pullRequest.get',
    'core.pullRequest.list',
    'core.pullRequest.mergeQueue.get',
  ] as const;
  const WRITES = [
    'core.pullRequest.create',
    'core.pullRequest.update',
    'core.pullRequest.merge',
    'core.pullRequest.close',
    'core.pullRequest.reopen',
    'core.pullRequest.labels.replace',
    'core.pullRequest.reviewers.request',
  ] as const;
  const GIT = [
    'worker.git.push',
    'worker.git.fetch',
    'worker.git.pull',
  ] as const;
  type Operation = GitHubCredentialLeaseRequest['audience']['operation'];
  const ask = (
    purpose: GitHubCredentialPurpose,
    operation: Operation,
    key = 'dispatch-one',
  ): GitHubCredentialLeaseRequest => ({
    purpose,
    audience: { operation, key },
    expiresAt: performance.now() + 30_000,
  });
  const refused = (reason: string): object => ({ kind: 'refused', reason });
  const save = (
    authority: Pick<GitHubCredentialAuthority, 'set'>,
    token: string,
  ): Promise<void> =>
    yields(
      authority.set({
        source: identity,
        legacyGeneration: 'one',
        material: Buffer.from(token),
      }),
      { kind: 'committed' },
    );
  async function lease(
    leases: GitHubCredentialLeasePort,
    request: GitHubCredentialLeaseRequest,
    recipient = request,
  ): Promise<unknown[]> {
    const minted = await leases.mint(request);
    if (minted.kind !== 'minted') throw new Error(minted.reason);
    const send = (): Promise<unknown> =>
      minted.lease.deliver(recipient, (token) => Buffer.from(token).toString());
    return [await send(), await send()];
  }
  let leases: GitHubCredentialLeasePort;

  beforeEach(async () => {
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
    const writer = vault.writer('github-pat');
    const authority = createGitHubCredentialAuthority({
      identity,
      repository: () => Promise.resolve(vault.repository),
      probeKeyIfDue: () => vault.probeKeyIfDue(),
      writer: () => Promise.resolve(writer),
      fences: createGitHubCredentialFenceStore({
        secureDataRoot: folder.root,
        secureFiles,
      }),
      legacyGeneration: () => Promise.resolve('one'),
    });
    await save(authority, 'test-only-pat');
    leases = createGitHubCredentialLeasePort({ source: authority });
  });

  it('is sent once, only by the request it was leased for', async () => {
    for (const [purpose, operations] of [
      ['github-api', READS],
      ['github-api-write', WRITES],
    ] as const)
      for (const operation of operations) {
        const request = ask(purpose, operation);
        await yields(lease(leases, request), [
          { kind: 'delivered', value: 'test-only-pat' },
          refused('consumed'),
        ]);
        for (const recipient of [
          ask(purpose, operation, 'dispatch-two'),
          ask(purpose, READS[operation === READS[0] ? 1 : 0]),
        ])
          expect((await lease(leases, request, recipient))[0]).toEqual(
            refused('audience'),
          );
      }
    await yields(
      leases.mint(ask('github-api', READS[0], ' ')),
      refused('audience'),
    );
  });

  it('is never leased to Git for a GitHub request, nor to GitHub for a Git one', async () => {
    for (const purpose of ['github-api', 'github-api-write'] as const) {
      for (const operation of [...READS, ...WRITES])
        expect(await leases.mint(ask(purpose, operation))).toMatchObject({
          kind: 'minted',
        });
      for (const operation of GIT)
        await yields(leases.mint(ask(purpose, operation)), refused('purpose'));
    }
    for (const purpose of ['git-push', 'git-fetch'] as const)
      for (const operation of [...READS, ...WRITES])
        await yields(leases.mint(ask(purpose, operation)), refused('purpose'));
  });

  it('is leased from the vault once its old file is gone', async () => {
    const row = GITHUB_PAT_OWNED_FAMILY_ROW;
    const journal = vault.openFamilyJournal(row.family);
    if (!journal) throw new Error('No custody journal');
    const writer = vault.writer(row.family);
    let generation: string | null = 'one';
    const owned = createVaultFamilyAuthority<GitHubCredentialPurpose>({
      row: { ...row, state: 'active' },
      identity,
      repository: () => Promise.resolve(vault.repository),
      probeKeyIfDue: () => vault.probeKeyIfDue(),
      writer: () => Promise.resolve(writer),
      journal: () => Promise.resolve(journal),
      legacyGeneration: () => Promise.resolve(generation),
    });
    await save(owned, 'owned-pat');
    generation = null;
    const [sent] = await lease(
      createGitHubCredentialLeasePort({ source: owned }),
      ask('github-api', READS[0]),
    );
    expect(sent).toEqual({ kind: 'delivered', value: 'owned-pat' });
  });
});

describe('Copilot account', () => {
  const ACCESS = 'copilot-access-sentinel';
  const REFRESH = 'copilot-refresh-sentinel';
  const NOW = Date.parse('2026-11-06T10:00:00Z');
  const ACCOUNT = { host: 'github.com', login: 'pilot', id: '123' };
  const removed = { kind: 'removed' };
  const blocked = (reason: string): object => ({ kind: 'blocked', reason });
  const grant = (suffix = '', expiresIn = 7_200_000): CopilotVaultGrant => ({
    version: 1,
    clientId: 'client',
    ...ACCOUNT,
    accessToken: ACCESS + suffix,
    refreshToken: REFRESH + suffix,
    accessTokenExpiresAt: new Date(NOW + expiresIn).toISOString(),
    refreshTokenExpiresAt: new Date(NOW + 30 * 86_400_000).toISOString(),
  });
  const bytes = (value: unknown): Uint8Array =>
    new TextEncoder().encode(
      typeof value === 'string' ? value : JSON.stringify(value),
    );
  const headOf = (result: CopilotGrantResult): CopilotGrantHead => {
    if (result.kind !== 'ready') throw new Error(`Not ready: ${result.kind}`);
    return result.head;
  };
  const pendingOf = (result: CopilotGrantResult): string => {
    if (result.kind !== 'pending')
      throw new Error(`Not pending: ${result.kind}`);
    return result.operationId;
  };
  const expectNoTokens = (content: string | Buffer): void => {
    expect(content.includes(ACCESS)).toBe(false);
    expect(content.includes(REFRESH)).toBe(false);
  };
  const stored = (): ReturnType<typeof vault.repository.list> =>
    vault.repository.list();

  let state: CopilotPilotState;
  beforeEach(() => {
    state = vault.openCopilotPilotState({
      kind: 'initialize-unused',
      hostFence: 'absent',
    });
  });
  async function restart(): Promise<void> {
    close();
    await open();
    state = vault.openCopilotPilotState({ kind: 'existing' });
  }

  type Options = CopilotGrantAuthorityOptions;
  type Mock<F extends (...args: never[]) => unknown> = jest.Mock<
    ReturnType<F>,
    Parameters<F>
  >;
  const mock = <F extends (...args: never[]) => unknown>(
    run: (...args: Parameters<F>) => ReturnType<F>,
  ): Mock<F> => jest.fn(run);
  type Put = (run: () => Promise<VaultPutOutcome>) => Promise<VaultPutOutcome>;
  interface Provider {
    readonly probe: Mock<Options['probe']>;
    readonly refresh: Mock<Options['refresh']>;
    readonly confirm: Mock<Options['selection']['confirm']>;
    readonly deliver: Mock<Options['recipient']['deliver']>;
    readonly materials: Uint8Array[];
    readonly writes: Promise<unknown>[];
    readonly deletes: unknown[];
    readonly connect: (
      selection?: Partial<Options['selection']>,
    ) => CopilotVaultGrantAuthority;
    onPut: Put;
    unreadable: 'locked' | 'corrupt' | 'unavailable' | null;
    failRecord: boolean;
  }
  function provider(): Provider {
    const made: Provider = {
      probe: mock<Options['probe']>(() => Promise.resolve()),
      refresh: mock<Options['refresh']>(() =>
        Promise.resolve({ kind: 'success', grant: grant('-next') }),
      ),
      confirm: jest.fn((request) =>
        Promise.resolve({
          kind: 'confirmed',
          receipt: {
            ...structuredClone(request),
            pinGeneration: `pin-${request.operationId}`,
          },
        }),
      ),
      deliver: jest.fn(),
      materials: [],
      writes: [],
      deletes: [],
      onPut: (run) => run(),
      unreadable: null,
      failRecord: false,
      connect: (selection) => {
        const { writer, journal } = state;
        const { repository } = vault;
        return createCopilotVaultGrantAuthority({
          repository: () =>
            Promise.resolve({
              list: () => repository.list(),
              admit: (pin) => repository.admit(pin),
              status: () => repository.status(),
              get: (ref) =>
                made.unreadable
                  ? Promise.resolve({
                      kind: 'blocked',
                      reason: made.unreadable,
                    })
                  : repository.get(ref),
            }),
          writer: () =>
            Promise.resolve({
              family: writer.family,
              put: (request) => {
                made.materials.push(request.material);
                const putting = made.onPut(() => writer.put(request));
                made.writes.push(putting);
                return putting;
              },
              delete: (request) => {
                made.deletes.push(request);
                return writer.delete(request);
              },
            }),
          probeKeyIfDue: () => vault.probeKeyIfDue(),
          journal: {
            lifetime: journal.lifetime,
            read: () => journal.read(),
            reconcile: (id) => journal.reconcile(id),
            compareExchange: (sequence, next) => {
              if (!made.failRecord)
                return journal.compareExchange(sequence, next);
              made.failRecord = false;
              return Promise.reject(new Error(REFRESH));
            },
          },
          probe: made.probe,
          refresh: made.refresh,
          selection: {
            confirm: made.confirm,
            disable: () => Promise.resolve({ kind: 'disabled' }),
            ...selection,
          },
          recipient: {
            admitted: () => true,
            deliver: made.deliver,
            revoke: () => undefined,
          },
          now: () => NOW,
        });
      },
    };
    return made;
  }
  type Refreshed = Awaited<ReturnType<Options['refresh']>>;
  const held = (
    github: Provider,
  ): { started: Promise<void>; answer: (value: Refreshed) => void } => {
    const started = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<Refreshed>();
    github.refresh.mockImplementationOnce(() => {
      started.resolve();
      return answer.promise;
    });
    return { started: started.promise, answer: answer.resolve };
  };
  const renewed: Refreshed = { kind: 'success', grant: grant('-next') };
  const setUp = async (
    authority: CopilotVaultGrantAuthority,
    expiresIn?: number,
  ): Promise<CopilotGrantHead> =>
    headOf(await authority.create(grant('', expiresIn), 'setup'));

  it('is checked with GitHub, then stored only encrypted, and works after a restart', async () => {
    const github = provider();
    const authority = github.connect();
    github.probe.mockImplementation(() => {
      expect(github.materials).toEqual([]);
      return Promise.resolve();
    });
    const head = await setUp(authority);
    expect(github.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ pin: head.pin, operationId: head.operationId }),
    );
    const files = readdirSync(folder.root, {
      recursive: true,
      withFileTypes: true,
    }).filter((entry) => entry.isFile());
    expect(files.length).toBeGreaterThan(0);
    for (const { parentPath, name } of files)
      expectNoTokens(readFileSync(join(parentPath, name)));
    expect(github.materials[0].every((byte) => byte === 0)).toBe(true);
    await restart();
    const restarted = github.connect();
    await yields(restarted.status(), { kind: 'ready', head });
    await yields(restarted.demand(), { kind: 'ready', head });
    expect(await restarted.present('recipient', head.epoch)).toMatchObject({
      kind: 'delivered',
      committedPin: head.pin,
    });
    expect(github.deliver.mock.calls).toEqual([
      ['recipient', ACCESS, NOW + 7_200_000],
    ]);
    expect(github.refresh).not.toHaveBeenCalled();
  });

  it('is renewed once in its last hour, however many ask', async () => {
    const github = provider();
    const authority = github.connect();
    const head = await setUp(authority, 3_600_000);
    const refresh = held(github);
    const asking = Array.from({ length: 8 }, () =>
      authority.present('recipient', head.epoch),
    );
    await refresh.started;
    refresh.answer(renewed);
    for (const answer of await Promise.all(asking))
      expect(answer.kind).toBe('delivered');
    expect(github.deliver).toHaveBeenLastCalledWith(
      'recipient',
      `${ACCESS}-next`,
      NOW + 7_200_000,
    );
    await Promise.all(github.writes);
    const next = headOf(
      await authority.resume(pendingOf(await authority.status())),
    );
    expect(github.refresh).toHaveBeenCalledTimes(1);
    expect(next).toMatchObject({
      epoch: head.epoch,
      pin: { ref: head.pin.ref, revision: head.pin.revision + 1 },
    });
  });

  it('serves a renewed token while it is still being saved', async () => {
    const github = provider();
    const authority = github.connect();
    const head = await setUp(authority, 1);
    const saving = Promise.withResolvers<void>();
    github.onPut = async (run): Promise<VaultPutOutcome> => {
      await saving.promise;
      return run();
    };
    for (let count = 0; count < 2; count++)
      await yields(authority.present('recipient', head.epoch), {
        kind: 'delivered',
        expiresAt: NOW + 7_200_000,
        committedPin: null,
      });
    expect(github.refresh).toHaveBeenCalledTimes(1);
    const operationId = pendingOf(await authority.status());
    saving.resolve();
    await Promise.all(github.writes);
    expect(headOf(await authority.resume(operationId)).pin.revision).toBe(
      head.pin.revision + 1,
    );
  });

  it.each([false, true])(
    'is removed when GitHub rejects it, but not when its answer is lost (record write fails: %s)',
    async (failRecord) => {
      const github = provider();
      const authority = github.connect();
      const head = await setUp(authority, -1);
      const present = (): ReturnType<typeof authority.present> =>
        authority.present('recipient', head.epoch);
      github.refresh.mockResolvedValueOnce({ kind: 'lost' });
      await yields(present(), blocked('network'));
      expect(github.deletes).toEqual([]);
      github.refresh.mockImplementationOnce(({ refreshToken }) => {
        expect(refreshToken).toBe(REFRESH);
        github.failRecord = failRecord;
        return Promise.resolve({ kind: 'rejected' });
      });
      if (failRecord) await yields(present(), blocked('unavailable'));
      await yields(present(), blocked('expired'));
      expect(github.refresh).toHaveBeenCalledTimes(2);
      expect(github.deletes).toMatchObject([
        { ref: head.pin.ref, expectedRevision: head.pin.revision },
      ]);
      expect(state.read().authority.head).toBeNull();
      await yields(stored(), []);
      expect(github.deliver).not.toHaveBeenCalled();
    },
  );

  it('never shows its tokens in a result', async () => {
    const github = provider();
    const authority = github.connect();
    const created = await authority.create(grant(), 'setup');
    const { epoch, pin } = headOf(created);
    const [row] = await stored();
    const planted = { ...grant(), grant: grant() };
    const queries = CORE_VAULT_QUERY_DEFINITIONS;
    const instructions = CORE_VAULT_INSTRUCTION_DEFINITIONS;
    for (const output of [
      created,
      await authority.present('recipient', epoch),
      state.read(),
      store.readCopilotAuthority(),
      github.confirm.mock.calls,
      ...[
        VaultEntryMetadataSchema,
        queries['core.vault.entry.get'].result,
        instructions['core.vault.entry.put'].result,
      ].map((schema) => schema.parse({ ...row, ...planted })),
      queries['core.vault.status.get'].result.parse({
        ...vault.repository.status(),
        ...planted,
      }),
      queries['core.vault.entry.list'].result.parse({
        items: [{ ...row, ...planted }],
        nextCursor: null,
        ...planted,
      }),
      instructions['core.vault.entry.delete'].result.parse({
        ref: pin.ref,
        tombstoneRevision: pin.revision + 1,
        revokedGrantCount: 0,
        ...planted,
      }),
    ])
      expectNoTokens(JSON.stringify(output));
  });

  it.each(['save', 'selection'])(
    'finishes setting up after a restart when the answer to its %s was lost',
    async (lost) => {
      const github = provider();
      if (lost === 'save')
        github.onPut = async (
          run,
        ): Promise<
          | {
              readonly kind: 'blocked';
              readonly reason: Exclude<VaultBlockReason, 'expired'>;
            }
          | VaultMutationFailure
        > => {
          const result = await run();
          return result.kind === 'committed'
            ? { kind: 'outcome_unknown', ref: result.pin.ref }
            : result;
        };
      else github.confirm.mockResolvedValueOnce({ kind: 'unconfirmed' });
      const authority = github.connect();
      await authority.create(grant(), 'setup');
      const operationId = pendingOf(await authority.status());
      const { mutation } = state.read().authority;
      await yields(
        authority.present('recipient', mutation?.epoch ?? ''),
        blocked('changed'),
      );
      expect(github.confirm).toHaveBeenCalledTimes(lost === 'save' ? 0 : 1);
      await restart();
      const restarted = github.connect();
      expect(headOf(await restarted.resume(operationId)).operationId).toBe(
        operationId,
      );
      expect(github.probe).toHaveBeenCalledTimes(1);
      expect(github.materials).toHaveLength(1);
      expect(github.deletes).toEqual([]);
      const [first, again = first] = github.confirm.mock.calls;
      expect(again).toEqual(first);
      expect(await stored()).toHaveLength(1);
    },
  );

  const RETIRED = { operationId: 'retire', epoch: 'retired-epoch' };
  const receiptFor = (
    successor: { operationId: string; epoch: string },
    pinGeneration: string,
    pin: CopilotHostSelection['pin'] = null,
  ): CopilotHostSelection => ({
    version: 1,
    identity: { ...successor, account: ACCOUNT, origin: 'setup' },
    pinGeneration,
    pin,
    state: 'disabled',
  });
  const retired = (): CopilotAuthorityRecord & {
    setupLineage: { predecessor: CopilotHostSelection };
  } => ({
    version: 2,
    sequence: 1,
    head: null,
    mutation: null,
    removal: null,
    completed: { ...RETIRED, kind: 'delete' },
    setupLineage: {
      version: 1,
      predecessor: receiptFor(
        { ...RETIRED, operationId: 'retired-setup' },
        'predecessor-nonce',
        {
          ref: {
            vaultId: store.header?.vaultId ?? '',
            entryId: 'retired-entry',
          },
          revision: 1,
        },
      ),
      successor: RETIRED,
      phase: 'retired',
      successorGeneration: null,
    },
  });

  it.each([false, true])(
    'can be cancelled before GitHub answers, and set up again only from the cancelled one (forged: %s)',
    async (forged) => {
      const github = provider();
      const record = retired();
      await yields(state.journal.compareExchange(0, record), true);
      let receipt = record.setupLineage.predecessor;
      const probing = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      github.probe.mockImplementationOnce(() => {
        started.resolve();
        return probing.promise;
      });
      const selection: Partial<Options['selection']> = {
        setupPredecessor: () => Promise.resolve(receipt),
        cancelledReceipt: () => Promise.resolve(survivor),
      };
      const creating = github.connect(selection).create(grant(), 'setup');
      await started.promise;
      const witness = state.read().authority.setupLineage;
      const minted = witness?.successorGeneration;
      if (!minted) throw new Error('The setup minted no nonce');
      const survivor = receiptFor(
        witness.successor,
        forged ? 'forged-nonce' : minted,
      );
      const restarted = github.connect(selection);
      const operationId = pendingOf(await restarted.status());
      await yields(restarted.resume(operationId), blocked('unconfirmed'));
      await yields(github.connect(selection).cancel(operationId), removed);
      probing.resolve();
      expect((await creating).kind).toBe('blocked');
      expect(github.materials).toEqual([]);
      const cancelled = state.read().authority;
      expect(cancelled.setupLineage).toMatchObject({
        predecessor: forged ? receipt : survivor,
        phase: 'cancelled',
        successorGeneration: minted,
      });
      receipt = survivor;
      const again = await github.connect(selection).create(grant(), 'setup');
      if (forged) {
        expect(again).toEqual(blocked('changed'));
        expect(state.read().authority).toEqual(cancelled);
      } else expect(headOf(again).origin).toBe('setup');
    },
  );

  it('refuses a setup record that was altered or misplaces its nonce', async () => {
    const { journal } = state;
    const nonce = 'minted-nonce';
    const base = retired();
    await yields(journal.compareExchange(0, base), true);
    const successor = { operationId: 'setup', epoch: 'setup-epoch' };
    const creating = (
      witness: object = {},
      sequence = 2,
    ): CopilotAuthorityRecord => {
      const record: CopilotAuthorityRecord = {
        ...base,
        sequence,
        mutation: {
          ...successor,
          account: ACCOUNT,
          origin: 'setup',
          kind: 'create',
          from: null,
          committed: null,
          probeConfirmed: false,
          cancelling: false,
        },
        setupLineage: {
          version: 1,
          predecessor: base.setupLineage.predecessor,
          successor,
          phase: 'creating',
          successorGeneration: nonce,
        },
      };
      Object.assign(record.setupLineage ?? {}, witness);
      return record;
    };
    const before = store.readCopilotAuthority();
    const misplaced = { ...retired(), sequence: 2 };
    Object.assign(misplaced.setupLineage, { successorGeneration: nonce });
    for (const record of [
      misplaced,
      ...[
        { successorGeneration: undefined },
        { successorGeneration: null },
        { successorGeneration: '' },
        { successorGeneration: 'n'.repeat(513) },
        { extra: nonce },
      ].map((witness) => creating(witness)),
    ])
      await expect(journal.compareExchange(1, record)).rejects.toThrow();
    expect(store.readCopilotAuthority()).toBe(before);
    const longest = creating({ successorGeneration: 'n'.repeat(512) });
    await yields(journal.compareExchange(1, longest), true);
    await yields(journal.compareExchange(2, creating({}, 3)), true);
    const cancelled = (pinGeneration: string): CopilotAuthorityRecord => ({
      ...base,
      sequence: 4,
      completed: {
        operationId: 'setup:cancel',
        epoch: successor.epoch,
        kind: 'delete',
      },
      setupLineage: {
        version: 1,
        predecessor: receiptFor(successor, pinGeneration),
        successor,
        phase: 'cancelled',
        successorGeneration: nonce,
      },
    });
    await expect(
      journal.compareExchange(3, cancelled('forged-nonce')),
    ).rejects.toThrow();
    await yields(journal.compareExchange(3, cancelled(nonce)), true);
    await restart();
    await yields(state.journal.read(), cancelled(nonce));
    const sealed = store.readCopilotAuthority() ?? '';
    expect(sealed).toContain(nonce);
    store.writeCopilotAuthority({
      expected: sealed,
      next: sealed.replaceAll(nonce, 'forged-nonce'),
    });
    await expect(state.journal.read()).rejects.toMatchObject({
      reason: 'corrupt',
    });
  });

  it('is never sent to someone cut off while it was renewing', async () => {
    const github = provider();
    const authority = github.connect();
    const head = await setUp(authority, -1);
    const refresh = held(github);
    const presenting = authority.present('recipient', head.epoch);
    await refresh.started;
    authority.revoke();
    refresh.answer(renewed);
    expect((await presenting).kind).toBe('blocked');
    await Promise.all(github.writes);
    expect(github.deliver).not.toHaveBeenCalled();
    authority.reopen();
    expect((await authority.present('recipient', head.epoch)).kind).toBe(
      'delivered',
    );
    expect(github.refresh).toHaveBeenCalledTimes(1);
  });

  it.each(['locked', 'corrupt', 'unavailable'] as const)(
    'can be disconnected while it is %s, without touching the next account',
    async (reason) => {
      const github = provider();
      const authority = github.connect();
      const head = await setUp(authority);
      github.unreadable = reason;
      await yields(authority.present('recipient', head.epoch), blocked(reason));
      await yields(authority.remove(head.epoch), removed);
      expect(github.deletes).toMatchObject([
        { expectedRevision: head.pin.revision },
      ]);
      await yields(stored(), []);
      github.unreadable = null;
      const next = await setUp(authority);
      await yields(authority.remove(head.epoch), blocked('changed'));
      expect((await authority.present('recipient', next.epoch)).kind).toBe(
        'delivered',
      );
    },
  );

  it('stays disconnected when a renewal answers late', async () => {
    jest.useFakeTimers({ now: NOW });
    try {
      const github = provider();
      const authority = github.connect();
      const head = await setUp(authority, 1);
      const refresh = held(github);
      const presenting = authority.present('old', head.epoch);
      await refresh.started;
      const { mutation } = state.read().authority;
      const removing = authority.removePending(mutation?.operationId ?? '');
      await jest.advanceTimersByTimeAsync(2_000);
      await yields(removing, removed);
      refresh.answer(renewed);
      expect((await presenting).kind).toBe('blocked');
      await Promise.all(github.writes);
      expect(state.read().authority).toMatchObject({
        head: null,
        mutation: null,
      });
      await yields(stored(), []);
      expect(github.deliver).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('cannot be set up or reopened once the app is quitting', async () => {
    const github = provider();
    const authority = github.connect();
    const drained = authority.quiesce();
    for (const each of [authority, github.connect()]) {
      each.reopen();
      expect(each.recipientGeneration()).toBeUndefined();
      expect((await each.create(grant(), 'setup')).kind).toBe('blocked');
    }
    expect(github.probe).not.toHaveBeenCalled();
    expect(github.materials).toEqual([]);
    await drained;
  });

  describe('import', () => {
    const SOURCE = {
      brand: 'canopy',
      build: 'internal',
      sourceFlavor: 'canopy-internal',
      sourceMode: 'development',
      slot: 'copilot-account',
      generation: 'ciphertext-generation-1',
    } as const;
    interface Importing {
      readonly controls: CopilotImportControls;
      readonly attempt: Omit<MigrationLineageContext, 'pin' | 'successorKeys'>;
      readonly published: CopilotGrantHead[];
      readonly send: (value: unknown) => Promise<unknown>;
      readonly select: () => Promise<unknown>;
    }
    async function begin(revisionOffset = 0): Promise<Importing> {
      const { id: attemptId } = state.migration.prepare(SOURCE, 1);
      const idempotencyKey = state.migration.importKey(attemptId);
      const attempt = {
        attemptId,
        epoch: 1,
        source: { flavorId: 'canopy-internal', secureMode: 'development' },
        generation: SOURCE.generation,
      };
      const published: CopilotGrantHead[] = [];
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
                pin: {
                  ...request.pin,
                  revision: request.pin.revision + revisionOffset,
                },
                pinGeneration: 'import',
              },
            }),
          disable: () => Promise.resolve({ kind: 'disabled' }),
        },
        closeAdmission: () => undefined,
        published: (head) => published.push(head),
      });
      await controls.begin({
        ...attempt,
        idempotencyKey,
        account: ACCOUNT,
        predecessorGeneration: null,
      });
      return {
        controls,
        attempt,
        published,
        send: (value) =>
          controls.import({ ...attempt, idempotencyKey, value: bytes(value) }),
        select: () => {
          state.migration.reconcile(attemptId, 1);
          state.migration.select(attemptId, 1);
          return controls.finalize(attempt);
        },
      };
    }
    async function publish(): Promise<{
      head: CopilotGrantHead;
      context: MigrationLineageContext;
    }> {
      const importing = await begin();
      await importing.send(grant());
      await importing.select();
      const resolved = state.migration.resolve(importing.attempt.attemptId);
      const { head } = state.read().authority;
      if (resolved.kind !== 'committed' || !head)
        throw new Error('Import not published');
      const { pin, successorKeys } = resolved;
      return { head, context: { ...importing.attempt, pin, successorKeys } };
    }

    it('takes only the account it was started for, and is used once the app selected it', async () => {
      const importing = await begin();
      for (const wrong of ['not a grant', { ...grant(), id: '999' }])
        await expect(importing.send(wrong)).rejects.toThrow();
      await yields(stored(), []);
      await importing.send(grant());
      expect(state.read().authority.head).toBeNull();
      await importing.select();
      expect(importing.controls.current()).toBe(true);
      const { head } = state.read().authority;
      expect(head).toMatchObject({ origin: 'import', account: ACCOUNT });
      expect(importing.published).toEqual([head]);
      expectNoTokens(JSON.stringify(state.read()));
      const github = provider();
      for (let run = 0; run < 2; run++) {
        const authority = github.connect();
        await yields(authority.status(), { kind: 'ready', head });
        await yields(authority.present('recipient', head?.epoch ?? ''), {
          kind: 'delivered',
          expiresAt: NOW + 7_200_000,
          committedPin: head?.pin,
        });
        expect(github.deliver.mock.lastCall?.[1]).toBe(ACCESS);
        await restart();
      }
      expect(github.probe).not.toHaveBeenCalled();
    });

    it('is not used when the app selected another one', async () => {
      const importing = await begin(1);
      await importing.send(grant());
      await expect(importing.select()).rejects.toThrow(
        'Host receipt unconfirmed.',
      );
      expect(importing.controls.current()).toBe(false);
      expect(importing.published).toEqual([]);
      expect(state.read()).toMatchObject({
        authority: { head: null },
        binding: { phase: 'committed' },
      });
    });

    it('counts as used only after GitHub answered one request made with it', async () => {
      const { head, context } = await publish();
      const { pin } = context;
      const completion = (
        operationId: string,
        used = pin,
        committedPin: typeof pin | null = pin,
      ): CopilotUseCompletion => {
        const binding = {
          head: {
            epoch: head.epoch,
            account: { host: ACCOUNT.host, id: ACCOUNT.id },
            pin: used,
          },
          authorityGeneration: 0,
          publicationGeneration: 0,
          purpose: 'models',
          audience: { kind: 'create', operationId },
        };
        const handle = 'handle';
        const expiresAt = Date.now() + 60_000;
        return {
          handle,
          binding,
          presentations: [
            { id: 'presentation', handle, binding, committedPin, expiresAt },
          ],
          providerSuccess: true,
          admittedCompletion: true,
        };
      };
      const use = (
        report: (operationId: string) => CopilotUseCompletion[],
        generation = context.generation,
      ): Promise<{ kind: string }> =>
        createCopilotMigrationUse({
          state,
          current: () => true,
          discoverModels: (operationId, completed) => {
            report(operationId).forEach(completed);
            return Promise.resolve();
          },
        }).use({ ...context, generation });
      for (const report of [
        (): never[] => [],
        (id): CopilotUseCompletion[] => [completion(id, pin, null)],
        (id): CopilotUseCompletion[] => [completion(id), completion(id)],
        (): CopilotUseCompletion[] => [completion('another-operation')],
        (id): CopilotUseCompletion[] => [
          completion(id, { ...pin, revision: 99 }),
        ],
      ] satisfies Parameters<typeof use>[0][])
        await yields(use(report), { kind: 'unavailable' });
      expect((await use((id) => [completion(id)])).kind).toBe('used');
      const report = jest.fn(() => []);
      await yields(use(report, 'ciphertext-generation-2'), {
        kind: 'unavailable',
      });
      expect(report).not.toHaveBeenCalled();
    });

    describe('from the desktop, sealed', () => {
      const PUBLISHED = { kind: 'published' };
      const UNRESOLVED = { kind: 'unresolved' };
      const refused = (reason: string): object => ({ kind: 'refused', reason });
      const DATA_ROOT_HASH = 'ab'.repeat(32);
      const seedKey = (family = FAMILY): Promise<Buffer> =>
        deriveVaultSeedKey(randomBytes(32), DATA_ROOT_HASH, family);
      let legacyRoot: string;
      let legacyPath: string;
      let key: Buffer;
      let epochOpen: boolean;
      let host: Host;
      beforeEach(async () => {
        legacyRoot = await mkdtemp(join(tmpdir(), 'copilot-legacy-'));
        legacyPath = join(legacyRoot, COPILOT_LEGACY_CREDENTIAL_FILE);
        key = await seedKey();
        epochOpen = true;
        host = desktopHost();
      });
      afterEach(() => rm(legacyRoot, { recursive: true, force: true }));

      const hash = (content: string): string =>
        createHash('sha256').update(content).digest('hex');
      const signedIn = async (account: string): Promise<string> => {
        await writeFile(legacyPath, account);
        return hash(account);
      };
      const seal = (
        generation: string,
        value: unknown = grant(),
        sealKey = key,
        family = FAMILY,
      ): Uint8Array =>
        Buffer.from(
          sealVaultFamilySeed({
            key: sealKey,
            family,
            generation,
            material: bytes(value),
          }),
        );

      type Identity = Pick<
        CopilotHostSelection['identity'],
        'operationId' | 'epoch' | 'account' | 'origin'
      >;
      interface Receipt {
        readonly identity: string;
        readonly pinGeneration: string;
        readonly pin: string | null;
        readonly state: 'prepared' | 'selected' | 'disabled';
      }
      interface Host {
        readonly port: CopilotSealedImportSelection;
        readonly calls: { prepare: number; confirm: number; abandon: number };
        receipt: Receipt | null;
        refuses: boolean;
        silent: boolean;
        onPrepare: () => void;
        onAbandon: () => Promise<void>;
      }
      function desktopHost(): Host {
        const named = ({
          operationId,
          epoch,
          account,
          origin,
        }: Identity): string =>
          JSON.stringify([operationId, epoch, account, origin]);
        const disabled = (): Receipt | null =>
          made.receipt && { ...made.receipt, state: 'disabled' };
        const made: Host = {
          calls: { prepare: 0, confirm: 0, abandon: 0 },
          receipt: null,
          refuses: false,
          silent: false,
          onPrepare: () => undefined,
          onAbandon: () => Promise.resolve(),
          port: {
            prepare: (identity, expected) => {
              made.calls.prepare += 1;
              made.onPrepare();
              const { receipt } = made;
              if (made.refuses) return Promise.resolve(false);
              if (receipt?.identity === named(identity))
                return Promise.resolve(receipt.state === 'prepared');
              if (
                (receipt?.pinGeneration ?? null) !== expected ||
                (receipt && receipt.state !== 'disabled')
              )
                return Promise.resolve(false);
              made.receipt = {
                identity: named(identity),
                pinGeneration: `nonce-${made.calls.prepare}`,
                pin: null,
                state: 'prepared',
              };
              return Promise.resolve(true);
            },
            confirm: (input) => {
              made.calls.confirm += 1;
              const pin = JSON.stringify(input.pin);
              const mine =
                !made.silent && made.receipt?.identity === named(input);
              if (mine && made.receipt?.state === 'prepared')
                made.receipt = { ...made.receipt, pin, state: 'selected' };
              const { receipt } = made;
              return Promise.resolve(
                mine && receipt?.state === 'selected' && receipt.pin === pin
                  ? {
                      kind: 'confirmed',
                      receipt: {
                        ...structuredClone(input),
                        pinGeneration: receipt.pinGeneration,
                      },
                    }
                  : { kind: 'unconfirmed' },
              );
            },
            disable: () => {
              made.receipt = disabled();
              return Promise.resolve({ kind: 'disabled' });
            },
            abandon: async (identity) => {
              made.calls.abandon += 1;
              await made.onAbandon();
              if (
                made.receipt?.identity === named(identity) &&
                made.receipt.state === 'prepared'
              )
                made.receipt = disabled();
            },
          },
        };
        return made;
      }

      interface Desktop {
        readonly importer: CopilotSealedImport;
        readonly unseal: jest.Mock;
        readonly published: CopilotGrantHead[];
        readonly send: (
          generation: string,
          envelope?: Uint8Array,
        ) => Promise<CopilotSealedImportResult>;
      }
      function desktop(
        source: Partial<
          Record<'brand' | 'build' | 'sourceFlavor' | 'sourceMode', string>
        > = {},
      ): Desktop {
        const { brand, sourceFlavor, sourceMode } = SOURCE;
        const unseal = jest.fn(
          (family: string, generation: string, envelope: Uint8Array) =>
            openVaultFamilySeed({ key, family, generation, envelope }),
        );
        const published: CopilotGrantHead[] = [];
        const importer = createCopilotSealedImport({
          state,
          identity: {
            brand,
            build: 'seed-build',
            sourceFlavor,
            sourceMode,
            ...source,
          },
          legacyGeneration: createCopilotLegacyGenerationReader({
            path: legacyPath,
          }),
          epoch: { state: () => (epochOpen ? 'open' : 'closed'), unseal },
          selection: host.port,
          published: (head) => published.push(head),
          closeAdmission: () => undefined,
        });
        return {
          importer,
          unseal,
          published,
          send: (generation, envelope = seal(generation)) =>
            importer.importSealed({
              generation,
              envelope,
              predecessorGeneration: host.receipt?.pinGeneration ?? null,
            }),
        };
      }
      const binding = (): NonNullable<
        ReturnType<CopilotPilotState['read']>['binding']
      > => {
        const found = state.read().binding;
        if (!found) throw new Error('Not bound');
        return found;
      };
      const snapshot = async (): Promise<unknown> =>
        structuredClone([
          state.read(),
          state.migration.read(),
          store.listIntents(),
          await stored(),
          host.calls,
          host.receipt,
        ]);
      const changesNothing = async (
        run: () => Promise<unknown>,
        expected: unknown,
      ): Promise<void> => {
        const before = await snapshot();
        await yields(run(), expected);
        expect(await snapshot()).toEqual(before);
      };
      const strand = async (generation: string): Promise<string> => {
        host.refuses = true;
        await yields(desktop().send(generation), UNRESOLVED);
        host.refuses = false;
        expect(binding().phase).toBe('ingress_accepted');
        return binding().operationId;
      };
      const cancelling = (): CopilotImportControls =>
        createCopilotImportControls({
          state,
          admitted: () => true,
          selection: host.port,
          closeAdmission: () => undefined,
          published: () => undefined,
        });

      it('takes nothing once the old sign-in changed, moved or is only a link', async () => {
        const { send, unseal } = desktop();
        const current = await signedIn('one');
        const stale = (generation = current): Promise<void> =>
          changesNothing(() => send(generation), refused('stale'));
        await stale(hash('zero'));
        const target = join(legacyRoot, 'target');
        await rename(legacyPath, target);
        await stale();
        await symlink(target, legacyPath);
        await stale();
        await rm(legacyPath);
        await writeFile(legacyPath, '');
        await stale();
        expect(unseal).not.toHaveBeenCalled();
        expect(state.unused()).toBe(true);
        await signedIn('one');
        await yields(send(current), PUBLISHED);
      });

      it('opens only an envelope sealed for this account, sign-in and start of the app', async () => {
        const { send, unseal } = desktop();
        const generation = await signedIn('one');
        epochOpen = false;
        await changesNothing(() => send(generation), refused('denied'));
        expect(unseal).not.toHaveBeenCalled();
        epochOpen = true;
        const other = 'remote-control-device-key.mirror';
        for (const envelope of [
          seal(hash('another')),
          seal(generation, grant(), await seedKey()),
          seal(generation, grant(), await seedKey(other), other),
          Buffer.from('cvs1.forged'),
          seal(generation, 'not a grant'),
          seal(generation, { ...grant(), extra: true }),
        ])
          await changesNothing(
            () => send(generation, envelope),
            refused('denied'),
          );
        expect(state.unused()).toBe(true);
      });

      it('happens once, even when asked again or after a restart', async () => {
        const { importer, send, published } = desktop();
        const generation = await signedIn('one');
        const first = send(generation);
        await yields(send(generation), refused('busy'));
        await yields(first, PUBLISHED);
        const { head } = state.read().authority;
        expect(head).toMatchObject({
          origin: 'import',
          account: ACCOUNT,
          pinGeneration: host.receipt?.pinGeneration,
        });
        expect(host.receipt?.state).toBe('selected');
        expect(published).toEqual([head]);
        expect(importer.current()).toBe(true);
        await changesNothing(() => send(generation), PUBLISHED);
        await restart();
        const again = desktop();
        expect(again.importer.current()).toBe(false);
        const { confirm } = host.calls;
        await yields(again.send(generation), PUBLISHED);
        expect(host.calls).toMatchObject({ prepare: 1 });
        expect(host.calls.confirm).toBeGreaterThanOrEqual(confirm);
        expect(state.read().authority.head).toEqual(head);
        expect(state.migration.read().attempts).toHaveLength(1);
        expect(again.importer.current()).toBe(true);
      });

      it.each(['while the app was answering', 'while it was being saved'])(
        'is sent again and finished once after stopping %s',
        async (when) => {
          await yields(desktop().importer.recover(), 'resupply');
          const generation = await signedIn('one');
          if (when === 'while the app was answering')
            host.onPrepare = (): void => {
              epochOpen = false;
            };
          else
            jest.spyOn(store, 'commitEntry').mockImplementationOnce(() => {
              throw new Error('Stopped before commit.');
            });
          await yields(desktop().send(generation), UNRESOLVED);
          expect((await stored()).map((entry) => entry.state)).not.toContain(
            'available',
          );
          const prepared = host.receipt?.pinGeneration;
          expect(prepared).toBeDefined();
          await restart();
          const later = desktop({ build: 'later-build' });
          await yields(later.importer.recover(), 'resupply');
          host.onPrepare = (): undefined => undefined;
          epochOpen = true;
          await yields(later.send(generation), PUBLISHED);
          expect(host.receipt).toMatchObject({
            pinGeneration: prepared,
            state: 'selected',
          });
          expect(state.migration.read().attempts).toHaveLength(1);
          expect(binding().identity.build).toBe('seed-build');
          const intents = store
            .listIntents()
            .filter(({ family }) => family === FAMILY);
          expect(intents).toMatchObject([{ state: 'committed' }]);
          expect(later.importer.current()).toBe(true);
        },
      );

      it('waits for the app to confirm it, even after a restart', async () => {
        host.silent = true;
        await yields(desktop().send(await signedIn('one')), UNRESOLVED);
        expect(binding().phase).toBe('committed');
        await restart();
        epochOpen = false;
        const { importer, published, unseal } = desktop();
        await yields(importer.recover(), 'unresolved');
        expect(published).toEqual([]);
        host.silent = false;
        await yields(importer.recover(), 'published');
        expect(importer.current()).toBe(true);
        expect(published).toEqual([state.read().authority.head]);
        expect(host.calls.prepare).toBe(1);
        expect(unseal).not.toHaveBeenCalled();
      });

      it.each(['before the app took it', 'while the app took it'])(
        'moves to the new sign-in when the user signed in again %s',
        async (when) => {
          const { importer, send, published } = desktop();
          const first = await signedIn('one');
          if (when === 'before the app took it') await strand(first);
          else {
            host.onPrepare = (): void => writeFileSync(legacyPath, 'two');
            await yields(send(first), UNRESOLVED);
            host.onPrepare = (): undefined => undefined;
          }
          const { operationId } = binding();
          await yields(stored(), []);
          const second = await signedIn('two');
          await yields(send(first), refused('stale'));
          await yields(send(second), UNRESOLVED);
          expect(binding()).toMatchObject({ phase: 'retired', operationId });
          await yields(importer.recover(), 'resupply');
          await yields(send(second), PUBLISHED);
          expect(binding().identity.generation).toBe(second);
          expect(state.read().controls).toMatchObject([
            { kind: 'retirement', operationId, phase: 'retired' },
          ]);
          expect(
            state.migration.read().attempts.map((each) => each.disposition),
          ).toEqual(['cancelled', 'committed']);
          expect(host.calls.abandon).toBe(1);
          expect(published).toEqual([state.read().authority.head]);
        },
      );

      it('never replaces an unfinished import of another app or build type', async () => {
        const first = await signedIn('one');
        const othersRefused = async (): Promise<void> => {
          const second = await signedIn('two');
          for (const source of [
            { brand: 'other-brand' },
            { sourceFlavor: 'other-flavor' },
            { sourceMode: 'production' },
          ])
            await changesNothing(
              () => desktop(source).send(second),
              refused('occupied'),
            );
          await signedIn('one');
        };
        const { id } = state.migration.prepare(
          { ...SOURCE, build: 'seed-build', generation: first },
          Math.max(
            state.migration.read().head.epoch,
            state.read().migrationEpoch,
          ),
        );
        await othersRefused();
        await strand(first);
        const { operationId, attemptId } = binding();
        expect(attemptId).toBe(id);
        await othersRefused();
        await yields(desktop().send(first), PUBLISHED);
        expect(binding()).toMatchObject({ phase: 'published', operationId });
        expect(host.calls.abandon).toBe(0);
      });

      it('starts no replacement once stopped', async () => {
        await strand(await signedIn('one'));
        const second = await signedIn('two');
        const { importer, send } = desktop();
        const reached = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        host.onAbandon = (): Promise<void> => {
          reached.resolve();
          return release.promise;
        };
        const replacing = send(second);
        await reached.promise;
        importer.stop();
        release.resolve();
        await yields(replacing, UNRESOLVED);
        expect(binding().phase).toBe('retired');
        expect(state.migration.read()).toMatchObject({
          attempts: [{ identity: { generation: hash('one') } }],
          head: { attemptId: null },
        });
        await restart();
        const restarted = desktop();
        await yields(restarted.importer.recover(), 'resupply');
        await yields(restarted.send(second), PUBLISHED);
      });

      it('finishes giving up the old sign-in before it takes the new one', async () => {
        const first = await signedIn('one');
        cancelling().beginCancellation(await strand(first));
        expect(binding().phase).toBe('cancelling');
        await restart();
        const { importer, send } = desktop();
        await changesNothing(() => send(first), refused('occupied'));
        const second = await signedIn('two');
        await changesNothing(() => send(second), UNRESOLVED);
        await yields(importer.recover(), 'resupply');
        expect(binding().phase).toBe('retired');
        expect(host.calls.abandon).toBe(1);
        await yields(send(second), PUBLISHED);
        expect(binding().identity.generation).toBe(second);
      });

      it('never takes a sign-in it already gave up, not even in a later build', async () => {
        const first = await signedIn('one');
        await cancelling().cancel(await strand(first));
        expect(binding().phase).toBe('retired');
        const later = desktop({ build: 'later-build' });
        await changesNothing(() => later.send(first), refused('occupied'));
        const second = await signedIn('two');
        host.silent = true;
        await yields(later.send(second), UNRESOLVED);
        host.silent = false;
        await signedIn('one');
        await changesNothing(() => later.send(first), refused('occupied'));
        const third = await signedIn('three');
        await changesNothing(() => later.send(third), UNRESOLVED);
        await yields(later.importer.recover(), 'published');
        expect(binding().identity.generation).toBe(second);
        expect(later.published).toEqual([state.read().authority.head]);
      });

      it('keeps the import it can finish when an older unfinished sign-in returns', async () => {
        const first = await signedIn('one');
        const prepare = state.migration.prepare.bind(state.migration);
        const stop = jest
          .spyOn(state.migration, 'prepare')
          .mockImplementationOnce((identity, epoch) => {
            prepare(identity, epoch);
            throw new Error('Stopped before begin.');
          });
        await yields(desktop().send(first), UNRESOLVED);
        stop.mockRestore();
        expect(state.read().binding).toBeNull();
        const second = await signedIn('two');
        const operationId = await strand(second);
        await signedIn('one');
        for (const build of ['seed-build', 'later-build'])
          await changesNothing(
            () => desktop({ build }).send(first),
            refused('occupied'),
          );
        await signedIn('two');
        await yields(desktop().send(second), PUBLISHED);
        expect(binding()).toMatchObject({ phase: 'published', operationId });
      });

      it.each([false, true])(
        'never replaces an account the user set up (finished: %s)',
        async (finished) => {
          const github = provider();
          if (!finished)
            github.confirm.mockResolvedValue({ kind: 'unconfirmed' });
          await github.connect().create(grant(), 'setup');
          const { send, published } = desktop();
          const generation = await signedIn('one');
          await changesNothing(() => send(generation), refused('occupied'));
          expect(state.migration.read().attempts).toEqual([]);
          expect(published).toEqual([]);
        },
      );

      it('never brings back an account the user removed', async () => {
        const { send, published } = desktop();
        const first = await signedIn('one');
        await yields(send(first, seal(first, grant('', 600_000))), PUBLISHED);
        const { head } = state.read().authority;
        if (!head) throw new Error('Not published');
        const authority = provider().connect(host.port);
        expect((await authority.present('recipient', head.epoch)).kind).toBe(
          'delivered',
        );
        await yields(authority.remove(head.epoch), removed);
        expect(binding()).toMatchObject({
          phase: 'retired',
          destination: head.pin,
        });
        await changesNothing(() => send(first), refused('occupied'));
        const second = await signedIn('two');
        await changesNothing(() => send(second), refused('occupied'));
        await yields(stored(), []);
        expect(published).toEqual([head]);
      });
    });

    describe('request', () => {
      const generation = 'a'.repeat(64);
      const writerRefused = {
        payload: { code: 'core.vault.entry.writerRefused' },
      };
      interface Fake extends CopilotSealedImport {
        readonly envelopes: Uint8Array[];
        readonly seen: unknown[];
        stopped: number;
      }
      const fakeImport = (
        result: CopilotSealedImportResult = { kind: 'published' },
      ): Fake => {
        const fake: Fake = {
          envelopes: [],
          seen: [],
          stopped: 0,
          importSealed: ({ envelope, ...rest }) => {
            fake.envelopes.push(envelope);
            fake.seen.push([rest, Buffer.from(envelope).toString()]);
            return Promise.resolve(result);
          },
          recover: () => Promise.resolve('published'),
          current: () => true,
          stop: () => {
            fake.stopped += 1;
          },
        };
        return fake;
      };
      const serve = (
        importer: () => Promise<CopilotSealedImport>,
      ): {
        stop: () => void;
        send: Send;
        recover: Send;
      } => {
        const served = createCopilotSealedImportModule({
          open: importer,
        });
        const dispatcher = createCanopyDispatcher({
          profile: 'core',
          ...served.module,
        });
        const call =
          (name: `core.${string}`, params: object): Send =>
          (grants = [CORE_VAULT_COPILOT_CONNECTION_GRANT]) =>
            dispatcher.instruction(name, params, {
              caller: {
                principalId: 'local-user',
                clientInstanceId: 'desktop-peer',
                authorityId: 'local',
                interfaceKind: 'desktop',
                grants,
              },
            });
        return {
          stop: () => served.stop(),
          send: call('core.vault.copilot.import', {
            generation,
            predecessorGeneration: 'nonce-1',
            envelope: 'v1.sealed-envelope',
          }),
          recover: call('core.vault.copilot.import.recover', {}),
        };
      };
      type Send = (
        grants?: CanopyCallerDescriptor['grants'],
      ) => Promise<unknown>;

      it('is served only where the Copilot account was chosen, and to one owner', async () => {
        const mode = {
          kind: 'initialize-unused',
          hostFence: 'absent',
        } as const;
        let count = 0;
        const make = (
          options: Partial<DaemonVaultOptions> = {},
        ): ReturnType<typeof createDaemonVault> =>
          createDaemonVault({
            secureDataRoot: join(folder.root, `daemon-${++count}`),
            platform: { os: 'darwin', secureFiles: recordingSecureFiles() },
            slots: keychain().port,
            ...options,
          });
        const rows = DAEMON_VAULT_FAMILY_ROWS.map((row) =>
          row.family === FAMILY ? { ...row, state: 'reserved' as const } : row,
        );
        for (const unselected of [
          make(),
          make({ selectedFamilies: ['workflow-vault-keys'] }),
          make({ selectedFamilies: [FAMILY], rows }),
        ]) {
          for (const refusal of [
            (): Promise<unknown> => unselected.copilotPilotState(mode),
            (): Promise<unknown> => unselected.writer(FAMILY),
          ])
            await expect(refusal()).rejects.toMatchObject(writerRefused);
          await unselected.dispose();
        }
        const selected = make({ selectedFamilies: [FAMILY] });
        expect((await selected.copilotPilotState(mode)).unused()).toBe(true);
        await expect(selected.copilotPilotState(mode)).rejects.toThrow();
        await expect(selected.writer(FAMILY)).rejects.toMatchObject(
          writerRefused,
        );
        await selected.dispose();
      });

      it('needs the Copilot connection grant, and wipes the envelope after use', async () => {
        for (const result of [
          { kind: 'published' },
          { kind: 'refused', reason: 'occupied' },
          { kind: 'unresolved' },
        ] as const) {
          const fake = fakeImport(result);
          const { send, recover } = serve(() => Promise.resolve(fake));
          for (const grants of [['core.vault.seed'], []] as const)
            for (const call of [send, recover])
              await expect(call([...grants])).rejects.toMatchObject({
                payload: { kind: 'permission_denied' },
              });
          expect(fake.seen).toEqual([]);
          await yields(send(), result);
          await yields(recover(), { outcome: 'published' });
          expect(fake.seen).toEqual([
            [
              { generation, predecessorGeneration: 'nonce-1' },
              'v1.sealed-envelope',
            ],
          ]);
          expect(fake.envelopes[0].every((byte) => byte === 0)).toBe(true);
        }
      });

      it('can be repeated after the vault could not be opened, and hides why', async () => {
        const opening = jest
          .fn(() => Promise.resolve<CopilotSealedImport>(fakeImport()))
          .mockRejectedValueOnce(new Error('locked /secret/path'));
        const { send } = serve(opening);
        const refusal: unknown = await send().catch((error: unknown) => error);
        expect(refusal).toMatchObject({
          payload: { code: 'core.vault.family.storageUnavailable' },
        });
        expect(JSON.stringify(refusal)).not.toMatch(/secret\/path|v1\.sealed/);
        for (let count = 0; count < 2; count++)
          await yields(send(), { kind: 'published' });
        expect(opening).toHaveBeenCalledTimes(2);
      });

      it.each([false, true])(
        'is refused once the app is stopping (while opening: %s)',
        async (opening) => {
          const fake = fakeImport();
          const ready = Promise.withResolvers<CopilotSealedImport>();
          const { send, recover, stop } = serve(() => ready.promise);
          const busy = { kind: 'refused', reason: 'busy' };
          const pending = send();
          if (!opening) {
            ready.resolve(fake);
            await yields(pending, { kind: 'published' });
          } else await new Promise((resolve) => setImmediate(resolve));
          stop();
          ready.resolve(fake);
          if (opening) {
            await yields(pending, busy);
            expect(fake.seen).toEqual([]);
          }
          expect(fake.stopped).toBe(1);
          await yields(send(), busy);
          await yields(recover(), { outcome: 'unresolved' });
        },
      );
    });
  });
});
