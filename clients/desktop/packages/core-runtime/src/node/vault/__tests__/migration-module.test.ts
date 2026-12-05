import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CORE_VAULT_QUERY_DEFINITIONS,
  VaultEntryListResultSchema,
  VaultEntryMetadataSchema,
} from '@canopy/protocol/canopy-core';
import type {
  VaultFamilyWriter,
  VaultRepository,
} from '../../../vault/contracts';
import { createMemoryVaultRepository } from '../../../vault/testing';
import { createFakeSecretProtection } from '../../../platform/testing/fake-secret-protection';
import { createDaemonVault } from '../daemon-vault';
import {
  createRemoteControlDeviceKeyPorts,
  deriveRemoteControlDeviceId,
  readRemoteControlDeviceKey,
  REMOTE_CONTROL_DEVICE_KEY_FAMILY,
  REMOTE_CONTROL_DEVICE_KEY_SLOT,
} from '../remote-control-device-key';
import {
  createRemoteControlDeviceKeySnapshot,
  formatRemoteControlDeviceIdRecord,
  REMOTE_CONTROL_DEVICE_ID_FILE,
  REMOTE_CONTROL_DEVICE_KEY_FILE,
} from '../remote-control-device-id-record';
import {
  createResumableMigrationModule,
  type MigrationModuleOptions,
  type ResumableMigrationModule,
} from '../migration-module';
import {
  createMigrationSessionRegistry,
  type MigrationSessionOffer,
  type MigrationPresentation,
  type MigrationSessionRegistry,
  type MigrationSessionOutcome,
} from '../migration-sessions';
import {
  MIGRATION_HOST_FIELDS,
  MIGRATION_SLOTS_AT_PIN,
  type MigrationChannelFacts,
  type MigrationFamilyPorts,
  type MigrationHostFacts,
  type MigrationObservation,
  type MigrationSnapshotPort,
  type MigrationImportResult,
  type MigrationDeletionResult,
} from '../migration-ports';
import {
  encodeMigrationFrame,
  parseMigrationLauncherFrame,
} from '../migration-protocol';
import {
  COPY_SLOT,
  copyImportRequest,
  copySlotFixture,
  type CopySlotFixture,
  deviceKey,
  migrationFixture,
  importRequest,
  migrationIdentity,
  type MigrationFixture,
} from '../repository/__tests__/migration-fixtures';
import {
  recordingSecureFiles,
  storeFolder,
  writeTestHeader,
  type StoreFolder,
} from '../repository/__tests__/store-fixtures';
import type { VaultStore } from '../repository/store';
import type { VaultPutHooks } from '../repository/put-path';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const host: MigrationHostFacts = {
  authorityId: 'authority',
  coreAuthority: 'core',
  coreIncarnation: 'incarnation',
  coreDigest: 'digest',
  buildId: 'internal',
  packageDigest: 'package',
  updateEpoch: 'update',
};
const source = { flavorId: 'canopy-internal', secureMode: 'development' };
const facts = {
  transport: 'launcher-channel',
  channelId: 'channel',
  launcher: { os: 'darwin', pid: 42, pidversion: 7 },
  launcherDigest: 'launcher-digest',
  source,
  admittedHost: host,
} satisfies MigrationChannelFacts;
function presentation(
  offer: MigrationSessionOffer,
  channel: object,
): MigrationPresentation {
  return {
    channel,
    challenge: offer.challenge,
    operation: offer.operation,
    purpose: offer.purpose,
  };
}
interface RegistryFixture {
  registry: MigrationSessionRegistry;
  channel: object;
  offer: MigrationSessionOffer;
  fenced: Set<string>;
  changeFacts(value: MigrationChannelFacts | null): void;
  changeHost(value: MigrationHostFacts): void;
  changeGeneration(): void;
  reenter(run: () => void): void;
  expire(): void;
  timeout(): void;
}
function registryFixture(): RegistryFixture {
  const channel = {};
  let currentFacts: MigrationChannelFacts | null = facts;
  let currentHost = host;
  let generation = 'generation';
  let onGeneration = (): void => {};
  let timer = (): void => {};
  let now = 0;
  const fenced = new Set<string>();
  const registry = createMigrationSessionRegistry(
    {
      admission: {
        channel: (value) => (value === channel ? currentFacts : null),
        host: () => currentHost,
      },
      source: {
        currentGeneration: () => {
          onGeneration();
          return generation;
        },
        isFenced: (_key, gen) => fenced.has(gen),
        fence: (_key, gen) => {
          fenced.add(gen);
        },
        slotProgress: () => ({ state: 'not_started' }),
      },
      importer: {
        createIfAbsent: () =>
          Promise.resolve({ kind: 'created', receipt: 'receipt' }),
      },
      clock: {
        now: () => now,
        setTimer: (callback) => {
          timer = callback;
          return { cancel: (): void => {} };
        },
      },
    },
    { os: 'darwin' },
  );
  const issued = registry.issue(channel, 'copilot-account');
  if (!issued.issued) throw new Error('No offer.');
  return {
    registry,
    channel,
    offer: issued.offer,
    fenced,
    changeFacts: (value: MigrationChannelFacts | null): void => {
      currentFacts = value;
    },
    changeHost: (value: MigrationHostFacts): void => {
      currentHost = value;
    },
    changeGeneration: (): void => {
      generation = 'replacement';
    },
    reenter: (run: () => void): void => {
      onGeneration = run;
    },
    expire: (): void => {
      now = 60_000;
    },
    timeout: (): void => timer(),
  };
}

describe('single-use migration challenge and release authority', () => {
  it.each(['challenge', 'operation', 'purpose'] as const)(
    'rejects wrong %s and burns the challenge',
    (field) => {
      const f = registryFixture();
      const input = { ...presentation(f.offer, f.channel), [field]: 'wrong' };
      const bytes = Buffer.from('sentinel');
      expect(
        f.registry.importSlot(f.offer.sessionId, input, bytes),
      ).toMatchObject({ accepted: false });
      expect(bytes.every((byte) => byte === 0)).toBe(true);
      expect(
        f.registry.importSlot(
          f.offer.sessionId,
          presentation(f.offer, f.channel),
          Buffer.from('sentinel'),
        ),
      ).toMatchObject({ accepted: false });
      expect(f.registry.get(f.offer.sessionId)?.terminalTransitions).toBe(1);
    },
  );
  it.each([
    { ...facts, transport: 'remote' },
    { ...facts, channelId: 'other' },
    { ...facts, launcher: { ...facts.launcher, pid: 43 } },
    { ...facts, launcher: { ...facts.launcher, pidversion: 8 } },
    { ...facts, launcherDigest: 'other' },
    { ...facts, source: { ...source, secureMode: 'other' } },
    null,
  ])('rejects changed channel/process/source evidence %#', (changed) => {
    const f = registryFixture();
    f.changeFacts(changed);
    expect(
      f.registry.importSlot(
        f.offer.sessionId,
        presentation(f.offer, f.channel),
        Buffer.from('value'),
      ),
    ).toMatchObject({ accepted: false });
  });
  it.each(MIGRATION_HOST_FIELDS)(
    'rechecks host %s at presentation',
    (field) => {
      const f = registryFixture();
      f.changeHost({ ...host, [field]: 'other' });
      expect(
        f.registry.importSlot(
          f.offer.sessionId,
          presentation(f.offer, f.channel),
          Buffer.from('value'),
        ),
      ).toMatchObject({ accepted: false, reason: `binding:host:${field}` });
    },
  );
  it('rejects payload-built handles, source replacement and expired sessions', () => {
    for (const mutate of [
      (f: RegistryFixture): void => f.changeGeneration(),
      (f: RegistryFixture): void => f.expire(),
    ]) {
      const f = registryFixture();
      mutate(f);
      expect(
        f.registry.importSlot(
          f.offer.sessionId,
          presentation(f.offer, f.channel),
          Buffer.from('value'),
        ),
      ).toMatchObject({ accepted: false });
    }
    const f = registryFixture();
    expect(
      f.registry.importSlot(
        f.offer.sessionId,
        presentation(f.offer, {}),
        Buffer.from('value'),
      ),
    ).toMatchObject({ accepted: false });
  });
  it('revalidates process identity again at release after an async wait', async () => {
    const f = registryFixture();
    const gate = deferred();
    let released = true;
    const result = f.registry.consume(
      f.offer.sessionId,
      presentation(f.offer, f.channel),
      async (context) => {
        await gate.promise;
        released = context.mayRelease();
        return 'done';
      },
      (value): value is string => value === 'done',
    );
    f.changeFacts({
      ...facts,
      launcher: { ...facts.launcher, pidversion: 999 },
    });
    gate.resolve();
    if (!result.accepted) throw new Error('Not admitted');
    expect(await result.outcome).toMatchObject({ state: 'revoked' });
    expect(released).toBe(false);
  });
  it.each([
    'close',
    'endChannel',
    'ambiguity',
    'timeout',
    'expiry',
    'reentrant',
  ] as const)(
    'never releases after %s while observation waits',
    async (action) => {
      const f = registryFixture();
      const gate = deferred();
      let released = true;
      const result = f.registry.consume(
        f.offer.sessionId,
        presentation(f.offer, f.channel),
        async (context) => {
          await gate.promise;
          released = context.mayRelease();
          return 'done';
        },
        (value): value is string => value === 'done',
      );
      if (action === 'close') f.registry.close();
      if (action === 'endChannel') f.registry.endChannel(f.channel, 'exit');
      if (action === 'ambiguity') f.registry.reportAmbiguity('ambiguous');
      if (action === 'timeout') f.timeout();
      if (action === 'expiry') f.expire();
      if (action === 'reentrant') f.reenter(() => f.registry.close());
      gate.resolve();
      if (!result.accepted) throw new Error('Not admitted');
      // Unsettled initiators are fenced on timeout even without a release.
      expect(await result.outcome).toMatchObject({
        state: action === 'timeout' ? 'uncertain' : 'revoked',
      });
      expect(released).toBe(false);
      expect(f.fenced.size).toBe(action === 'timeout' ? 1 : 0);
      expect(f.registry.get(f.offer.sessionId)?.terminalTransitions).toBe(1);
    },
  );
  it('releases once, fences uncertainty and ignores late fulfilment', async () => {
    const f = registryFixture();
    const gate = deferred();
    const result = f.registry.consume(
      f.offer.sessionId,
      presentation(f.offer, f.channel),
      async (context) => {
        expect(context.mayRelease()).toBe(true);
        expect(context.mayRelease()).toBe(false);
        await gate.promise;
        return 'done';
      },
      (value): value is string => value === 'done',
    );
    f.timeout();
    gate.resolve();
    if (!result.accepted) throw new Error('Not admitted');
    expect(await result.outcome).toMatchObject({ state: 'uncertain' });
    expect(f.fenced.has('generation')).toBe(true);
    expect(f.registry.get(f.offer.sessionId)?.terminalTransitions).toBe(1);
  });
});

let dir: StoreFolder;
let store: VaultStore;
beforeEach(async () => {
  dir = storeFolder();
  store = await dir.opened();
  writeTestHeader(store);
});
afterEach(() => {
  store.close();
  dir.remove();
});
type UseResult = Awaited<
  ReturnType<NonNullable<MigrationFamilyPorts['use']>['use']>
>;
interface ModuleFixture {
  channel: object;
  family: MigrationFamilyPorts;
  options: MigrationModuleOptions;
  importedKeys: string[];
  receipts: Map<
    string,
    Extract<MigrationDeletionResult, { kind: 'completed' }>
  >;
  readonly module: ResumableMigrationModule;
  readonly fixture: MigrationFixture;
  observe(value: MigrationObservation): void;
  supersede(): void;
  reopen(): Promise<void>;
  offer(): Promise<MigrationSessionOffer>;
  import(): Promise<MigrationSessionOutcome<MigrationImportResult>>;
}
function moduleFixture(
  overrides: Partial<MigrationModuleOptions> = {},
  hooks: VaultPutHooks = {},
): ModuleFixture {
  const channel = {};
  let epoch = 1;
  let observed: MigrationObservation = {
    kind: 'present',
    generation: migrationIdentity.generation,
  };
  let fixture = migrationFixture(store, hooks);
  const importedKeys: string[] = [];
  const receipts = new Map<
    string,
    {
      kind: 'completed';
      operationId: string;
      generation: string;
      completionId: string;
    }
  >();
  const snapshot: NonNullable<MigrationFamilyPorts['snapshot']> = {
    observe: jest.fn(() => Promise.resolve(observed)),
    withGeneration: jest.fn(async (_source, run) => run(observed)),
  };
  const family: MigrationFamilyPorts = {
    slot: 'copilot-account',
    snapshot,
    importer: {
      import: jest.fn(async (request) => {
        expect(fixture.migration.read().head.authority).toBe('fenced');
        importedKeys.push(request.idempotencyKey);
        const result = await fixture.writer.put({
          ...importRequest(request.idempotencyKey),
          material: request.value,
        });
        if (result.kind !== 'committed') throw new Error('Import failed');
      }),
    },
    use: {
      use: jest.fn((request) =>
        Promise.resolve({
          kind: 'used' as const,
          receipt: {
            id: 'use-receipt',
            pin: request.pin,
            successorKeys: request.successorKeys,
          },
        }),
      ),
    },
    deletion: {
      remove: jest.fn((request) => {
        const receipt = {
          kind: 'completed',
          operationId: request.operationId,
          generation: request.generation,
          completionId: 'delete-completion',
        } as const;
        receipts.set(request.operationId, receipt);
        observed = { kind: 'absent' };
        return Promise.resolve(receipt);
      }),
      reconcile: jest.fn((request) =>
        Promise.resolve(
          receipts.get(request.operationId) ?? { kind: 'absent' as const },
        ),
      ),
    },
  };
  const options: MigrationModuleOptions = {
    admission: {
      channel: (handle) => (handle === channel ? facts : null),
      host: () => host,
    },
    storage: fixture.migration,
    brand: 'canopy',
    build: 'internal',
    source,
    os: 'darwin',
    epoch: () => epoch,
    families: [family],
    ...overrides,
  };
  let module = createResumableMigrationModule(options);
  return {
    channel,
    family,
    options,
    importedKeys,
    receipts,
    get module(): ResumableMigrationModule {
      return module;
    },
    get fixture(): MigrationFixture {
      return fixture;
    },
    observe: (value: MigrationObservation): void => {
      observed = value;
    },
    supersede: (): void => {
      epoch += 1;
      fixture.migration.supersede(epoch, 'sign-out');
    },
    reopen: async (): Promise<void> => {
      module.close();
      store.close();
      store = await dir.opened();
      fixture = migrationFixture(store);
      module = createResumableMigrationModule({
        ...options,
        storage: fixture.migration,
      });
    },
    offer: async (): Promise<MigrationSessionOffer> => {
      const result = await module.issue(channel, 'copilot-account');
      if (!result.issued) throw new Error(`No offer: ${result.reason}`);
      return result.offer;
    },
    import: async (): Promise<
      MigrationSessionOutcome<MigrationImportResult>
    > => {
      const issued = await module.issue(channel, 'copilot-account');
      if (!issued.issued) throw new Error(`No offer: ${issued.reason}`);
      const value = Buffer.from('credential-sentinel');
      const result = module.importSlot(
        issued.offer.sessionId,
        presentation(issued.offer, channel),
        value,
      );
      if (!result.accepted) throw new Error('Not admitted');
      const outcome = await result.outcome;
      expect(value.every((byte) => byte === 0)).toBe(true);
      return outcome;
    },
  };
}

describe('P2 resumable protocol over P1 durable storage (inert)', () => {
  it.each([60_000, 61_000])(
    'selects an import committed at %s after presentation expiry but before settlement',
    async (committedAt) => {
      let now = 0;
      const f = moduleFixture({
        clock: {
          now: () => now,
          setTimer: () => ({ cancel: (): void => {} }),
        },
      });
      const importer = f.family.importer;
      if (!importer) throw new Error('Missing importer');
      const importValue = importer.import.bind(importer);
      const entered = deferred();
      const gate = deferred();
      importer.import = async (request): Promise<void> => {
        entered.resolve();
        await gate.promise;
        await importValue(request);
      };
      const offer = await f.offer();
      now = 45_000;
      const value = Buffer.from('credential-sentinel');
      const result = f.module.importSlot(
        offer.sessionId,
        presentation(offer, f.channel),
        value,
      );
      if (!result.accepted) throw new Error('Not admitted');
      await entered.promise;
      expect(f.fixture.migration.read().head.authority).toBe('fenced');
      now = committedAt;
      gate.resolve();
      expect(await result.outcome).toMatchObject({ state: 'completed' });
      expect(f.fixture.migration.read()).toMatchObject({
        head: { authority: 'vault' },
        attempts: [{ state: 'imported_unverified' }],
      });
      expect(f.module.get(offer.sessionId)).toMatchObject({
        state: 'completed',
        terminalTransitions: 1,
      });
      expect(f.importedKeys).toHaveLength(1);
      expect(store.listEntries()).toHaveLength(1);
      expect(value.every((byte) => byte === 0)).toBe(true);
      await f.reopen();
      expect(await f.module.reconcile()).toMatchObject({
        state: 'imported_unverified',
        authority: 'vault',
      });
    },
  );
  it('imports, selects, verifies actual use and closes exact-generation cleanup across reopen', async () => {
    const f = moduleFixture();
    expect(await f.import()).toMatchObject({ state: 'completed' });
    expect(await f.module.deleteLegacy()).toEqual({ kind: 'unresolved' });
    await f.reopen();
    expect(await f.module.reconcile()).toMatchObject({
      state: 'imported_unverified',
      authority: 'vault',
    });
    expect(await f.module.verify()).toMatchObject({ state: 'verified' });
    await f.reopen();
    expect(await f.module.deleteLegacy()).toMatchObject({
      state: 'legacy_deleted',
    });
    await f.reopen();
    expect(await f.module.reconcile()).toMatchObject({
      state: 'legacy_deleted',
      authority: 'vault',
    });
    f.supersede();
    expect(await f.module.reconcile()).toEqual({ kind: 'not_started' });
    expect(f.fixture.migration.read().attempts[0]?.state).toBe(
      'legacy_deleted',
    );
    expect(await f.module.issue(f.channel, 'copilot-account')).toMatchObject({
      issued: false,
    });
    expect(store.readMigrationJournal()).not.toContain('credential-sentinel');
  });
  it.each(['snapshot', 'importer', 'use', 'deletion'] as const)(
    'never offers a family missing %s',
    async (missing) => {
      const f = moduleFixture();
      const partial = { ...f.family, [missing]: undefined };
      const module = createResumableMigrationModule({
        ...f.options,
        families: [partial],
      });
      expect(await module.issue(f.channel, 'copilot-account')).toMatchObject({
        issued: false,
        reason: 'slot-unavailable',
      });
      expect(store.listEntries()).toHaveLength(0);
    },
  );
  it('refuses duplicate families, unsupported slots and Linux Copilot', async () => {
    const f = moduleFixture();
    expect(() =>
      createResumableMigrationModule({
        ...f.options,
        families: [f.family, f.family],
      }),
    ).toThrow('Duplicate');
    for (const slot of [
      'github-pat',
      'linear-token',
      'mcp-oauth-tokens',
      'cloud-account',
      'user-environment-secrets',
      '../copilot-account',
      '',
    ]) {
      expect(await f.module.issue(f.channel, slot)).toMatchObject({
        issued: false,
      });
    }
    const linux = createResumableMigrationModule({ ...f.options, os: 'linux' });
    expect(await linux.issue(f.channel, 'copilot-account')).toMatchObject({
      issued: false,
      reason: 'slot-unavailable',
    });
  });
  it('catalogs the Remote Control device key on every host and never offers it (CAN-8407)', async () => {
    expect(
      MIGRATION_SLOTS_AT_PIN.find(
        (slot) => slot.id === 'remote-control-device-key',
      ),
    ).toEqual({
      id: 'remote-control-device-key',
      platforms: ['darwin', 'win32', 'linux'],
      copy: true,
    });
    const f = moduleFixture();
    for (const os of ['darwin', 'win32', 'linux'] as const) {
      const module = createResumableMigrationModule({ ...f.options, os });
      expect(
        await module.issue(f.channel, 'remote-control-device-key'),
      ).toMatchObject({ issued: false });
    }
    expect(f.fixture.migration.read().attempts).toHaveLength(0);
  });
  it('never offers any allowlisted family on Linux', async () => {
    const f = moduleFixture();
    const linux = createResumableMigrationModule({ ...f.options, os: 'linux' });
    const results = await Promise.all(
      MIGRATION_SLOTS_AT_PIN.map((slot) => linux.issue(f.channel, slot.id)),
    );
    expect(results.filter((result) => result.issued)).toEqual([]);
    expect(f.family.snapshot).toHaveProperty('observe.mock.calls', []);
  });
  it.each(['absent', 'malformed', 'unreadable', 'outcome_unknown'] as const)(
    'preserves the %s observation disposition',
    async (kind) => {
      const f = moduleFixture();
      f.observe({ kind });
      expect(await f.module.issue(f.channel, 'copilot-account')).toMatchObject({
        issued: false,
        reason: `source:${kind}`,
      });
      expect(f.fixture.migration.read().attempts).toHaveLength(0);
    },
  );
  it('refuses Linux recovery, use and deletion of a supported-host attempt', async () => {
    const f = moduleFixture();
    await f.import();
    const linux = createResumableMigrationModule({ ...f.options, os: 'linux' });
    expect(await linux.reconcile()).toEqual({ kind: 'unavailable' });
    expect(await linux.verify()).toEqual({ kind: 'unavailable' });
    expect(f.family.use).toHaveProperty('use.mock.calls', []);
    await f.module.verify();
    expect(await linux.deleteLegacy()).toEqual({ kind: 'unavailable' });
    expect(f.family.deletion).toHaveProperty('remove.mock.calls', []);
    expect(f.fixture.migration.read().attempts[0]?.state).toBe('verified');
  });
  it('revalidates the source under the mutation queue before any import', async () => {
    const f = moduleFixture();
    const offer = await f.offer();
    f.observe({ kind: 'present', generation: 'replacement' });
    const value = Buffer.from('sentinel');
    const result = f.module.importSlot(
      offer.sessionId,
      presentation(offer, f.channel),
      value,
    );
    if (!result.accepted) throw new Error('Not admitted');
    expect(await result.outcome).toMatchObject({ state: 'revoked' });
    expect(value.every((byte) => byte === 0)).toBe(true);
    expect(f.importedKeys).toHaveLength(0);
    expect(f.fixture.migration.read().attempts).toHaveLength(0);
  });
  it('reconciles a committed import whose reply was lost without a second create', async () => {
    const f = moduleFixture();
    const original = f.family.importer;
    if (!original) throw new Error('Missing importer');
    const module = createResumableMigrationModule({
      ...f.options,
      families: [
        {
          ...f.family,
          importer: {
            import: async (request): Promise<void> => {
              await original.import(request);
              throw new Error('secret-sentinel-lost-reply');
            },
          },
        },
      ],
    });
    const issued = await module.issue(f.channel, 'copilot-account');
    if (!issued.issued) throw new Error('No offer');
    const result = module.importSlot(
      issued.offer.sessionId,
      presentation(issued.offer, f.channel),
      Buffer.from('sentinel'),
    );
    if (!result.accepted) throw new Error('Not admitted');
    expect(await result.outcome).toEqual({
      state: 'uncertain',
      reason: 'rejected',
    });
    expect(f.fixture.migration.read().attempts[0]?.state).toBe('not_started');
    await f.reopen();
    expect(await f.module.reconcile()).toMatchObject({
      state: 'imported_unverified',
      authority: 'vault',
    });
    expect(f.importedKeys).toHaveLength(1);
    expect(store.listEntries()).toHaveLength(1);
  });
  it('reuses the prepared attempt and stable key after interrupted pre-intent import', async () => {
    const f = moduleFixture();
    const attempt = f.fixture.migration.prepare(migrationIdentity, 1);
    await f.reopen();
    expect(await f.import()).toMatchObject({ state: 'completed' });
    expect(f.importedKeys).toEqual([f.fixture.migration.importKey(attempt.id)]);
    expect(f.fixture.migration.read().attempts).toHaveLength(1);
  });
  it('recovers submitted deletion by exact operation receipt, never by absence', async () => {
    const f = moduleFixture();
    await f.import();
    await f.module.verify();
    const attempt = f.fixture.migration.read().attempts[0];
    if (!attempt) throw new Error('No attempt');
    f.fixture.migration.authorizeDeletion(attempt.id, 1, 'delete-operation');
    f.fixture.migration.deletionReceipt(
      attempt.id,
      1,
      'delete-operation',
      migrationIdentity.generation,
      null,
    );
    f.observe({ kind: 'absent' });
    await f.reopen();
    expect(await f.module.deleteLegacy()).toEqual({ kind: 'unresolved' });
    expect(f.fixture.migration.read().attempts[0]?.state).toBe('verified');
    f.receipts.set('delete-operation', {
      kind: 'completed',
      operationId: 'delete-operation',
      generation: migrationIdentity.generation,
      completionId: 'completion',
    });
    expect(await f.module.deleteLegacy()).toMatchObject({
      state: 'legacy_deleted',
    });
  });
  it('preserves a source replacement before delete and rejects forged completion generations', async () => {
    const f = moduleFixture();
    await f.import();
    await f.module.verify();
    f.observe({ kind: 'present', generation: 'replacement' });
    expect(await f.module.deleteLegacy()).toEqual({ kind: 'stale' });
    expect(f.family.deletion).toHaveProperty('remove.mock.calls', []);
    const attempt = f.fixture.migration.read().attempts[0];
    const operation = attempt?.deletion;
    if (!attempt || !operation) throw new Error('No operation');
    f.fixture.migration.deletionReceipt(
      attempt.id,
      1,
      operation.id,
      operation.generation,
      null,
    );
    f.receipts.set(operation.id, {
      kind: 'completed',
      operationId: operation.id,
      generation: 'replacement',
      completionId: 'completion',
    });
    expect(await f.module.deleteLegacy()).toEqual({ kind: 'unavailable' });
    expect(f.fixture.migration.read().attempts[0]?.state).toBe('verified');
  });
  it('refuses import acknowledgements without actual intent provenance, then resumes the same attempt', async () => {
    const f = moduleFixture();
    const module = createResumableMigrationModule({
      ...f.options,
      families: [
        {
          ...f.family,
          importer: {
            import: (): Promise<void> => Promise.resolve(),
          },
        },
      ],
    });
    const issued = await module.issue(f.channel, 'copilot-account');
    if (!issued.issued) throw new Error('No offer');
    const result = module.importSlot(
      issued.offer.sessionId,
      presentation(issued.offer, f.channel),
      Buffer.from('sentinel'),
    );
    if (!result.accepted) throw new Error('Not admitted');
    expect(await result.outcome).toMatchObject({ state: 'uncertain' });
    expect(f.fixture.migration.read().attempts[0]?.state).toBe('not_started');
    expect(await f.module.verify()).toEqual({ kind: 'unresolved' });
    expect(await f.module.deleteLegacy()).toEqual({ kind: 'unresolved' });
  });
  it.each([0, 1_048_577])(
    'rejects bounded plaintext length %s without retaining bytes',
    async (length) => {
      const f = moduleFixture();
      const offer = await f.offer();
      const value = Buffer.alloc(length, 7);
      expect(
        f.module.importSlot(
          offer.sessionId,
          presentation(offer, f.channel),
          value,
        ),
      ).toMatchObject({ accepted: false });
      expect(value.every((byte) => byte === 0)).toBe(true);
      expect(f.importedKeys).toHaveLength(0);
    },
  );
  it.each([1, 1_000_000])(
    'imports supported plaintext boundary %s',
    async (length) => {
      const f = moduleFixture();
      const offer = await f.offer();
      const bytes = Buffer.alloc(length, 7);
      const result = f.module.importSlot(
        offer.sessionId,
        presentation(offer, f.channel),
        bytes,
      );
      if (!result.accepted) throw new Error('Not admitted');
      expect(await result.outcome).toMatchObject({ state: 'completed' });
      expect(bytes.every((byte) => byte === 0)).toBe(true);
      expect(store.listEntries()).toHaveLength(1);
    },
  );
  it('rejects a deletion completion arriving after durable sign-out', async () => {
    const f = moduleFixture();
    await f.import();
    await f.module.verify();
    const gate = deferred();
    const entered = deferred();
    const module = createResumableMigrationModule({
      ...f.options,
      families: [
        {
          ...f.family,
          deletion: {
            remove: async (request): Promise<MigrationDeletionResult> => {
              entered.resolve();
              await gate.promise;
              return {
                kind: 'completed',
                operationId: request.operationId,
                generation: request.generation,
                completionId: 'late-completion',
              };
            },
            reconcile: (): Promise<MigrationDeletionResult> =>
              Promise.resolve({ kind: 'outcome_unknown' }),
          },
        },
      ],
    });
    const pending = module.deleteLegacy();
    await entered.promise;
    f.supersede();
    gate.resolve();
    expect(await pending).toEqual({ kind: 'unavailable' });
    expect(f.fixture.migration.read().head.authority).toBe('cleared');
    expect(f.fixture.migration.read().attempts[0]?.state).toBe('verified');
  });
  it('does not select an import that completes after channel retirement', async () => {
    const f = moduleFixture();
    const gate = deferred();
    const entered = deferred();
    const original = f.family.importer;
    if (!original) throw new Error('No importer');
    const module = createResumableMigrationModule({
      ...f.options,
      families: [
        {
          ...f.family,
          importer: {
            import: async (request): Promise<void> => {
              await original.import(request);
              entered.resolve();
              await gate.promise;
            },
          },
        },
      ],
    });
    const offer = await module.issue(f.channel, 'copilot-account');
    if (!offer.issued) throw new Error('No offer');
    const result = module.importSlot(
      offer.offer.sessionId,
      presentation(offer.offer, f.channel),
      Buffer.from('sentinel'),
    );
    if (!result.accepted) throw new Error('Not admitted');
    await entered.promise;
    module.endChannel(f.channel, 'exit');
    gate.resolve();
    expect(await result.outcome).toMatchObject({ state: 'uncertain' });
    // Let the underlying importer settle; this is not a timer/poll.
    await gate.promise;
    await Promise.resolve();
    await Promise.resolve();
    expect(f.fixture.migration.read().head.authority).toBe('fenced');
    await f.reopen();
    expect(await f.module.reconcile()).toMatchObject({ authority: 'vault' });
  });
  it('rejects late use receipts after clear/reconnect and refuses reentrant operations', async () => {
    const f = moduleFixture();
    await f.import();
    const gate = deferred();
    const entered = deferred();
    const module = createResumableMigrationModule({
      ...f.options,
      families: [
        {
          ...f.family,
          use: {
            use: async (request): Promise<UseResult> => {
              entered.resolve();
              await gate.promise;
              return {
                kind: 'used',
                receipt: {
                  id: 'use',
                  pin: request.pin,
                  successorKeys: request.successorKeys,
                },
              };
            },
          },
        },
      ],
    });
    const pending = module.verify();
    await entered.promise;
    expect(await module.deleteLegacy()).toEqual({ kind: 'busy' });
    f.supersede();
    gate.resolve();
    expect(await pending).toEqual({ kind: 'unavailable' });
    expect(f.fixture.migration.read().attempts[0]?.state).toBe(
      'imported_unverified',
    );
  });
  it('wire permits no supplied source/path/use/deletion proof and retains distinct declines', () => {
    for (const type of ['verify', 'delete', 'reconcile']) {
      expect(
        parseMigrationLauncherFrame({
          protocol: 'canopy.vault.migration',
          version: 1,
          type,
        }).ok,
      ).toBe(false);
    }
    for (const reason of [
      'absent',
      'malformed',
      'unreadable',
      'outcome_unknown',
    ] as const) {
      const wire = encodeMigrationFrame({
        type: 'decline',
        sessionId: '0'.repeat(32),
        challenge: 'a'.repeat(43),
        operation: 'import',
        purpose: 'legacy-slot-import',
        reason,
      });
      expect(parseMigrationLauncherFrame(wire)).toMatchObject({
        ok: true,
        frame: { reason },
      });
      expect(
        parseMigrationLauncherFrame({
          ...wire,
          path: '/chosen',
          source: 'forged',
        }).ok,
      ).toBe(false);
    }
  });
  it('retries an interrupted durable intent with its original ref and key', async () => {
    const f = moduleFixture(
      {},
      {
        holdPut: () => Promise.reject(new Error('interrupted')),
      },
    );
    expect(await f.import()).toMatchObject({ state: 'uncertain' });
    const before = f.fixture.migration.read().attempts[0];
    if (!before?.destination) throw new Error('No intent');
    const key = f.fixture.migration.importKey(before.id);
    expect(f.fixture.migration.resolve(before.id).kind).toBe('not_committed');
    await f.reopen();
    expect(await f.import()).toMatchObject({ state: 'completed' });
    expect(f.importedKeys).toEqual([key, key]);
    expect(f.fixture.migration.read().attempts[0]?.destination?.entryId).toBe(
      before.destination.entryId,
    );
    expect(store.listEntries()).toHaveLength(1);
  });
  it('never mistakes a running import for a definite non-commit on another module', async () => {
    const entered = deferred();
    const gate = deferred();
    const f = moduleFixture(
      {},
      {
        holdPut: async () => {
          entered.resolve();
          await gate.promise;
        },
      },
    );
    const pending = f.import();
    await entered.promise;
    const fresh = createResumableMigrationModule(f.options);
    expect(await fresh.reconcile()).toEqual({ kind: 'unresolved' });
    expect(await fresh.issue(f.channel, 'copilot-account')).toMatchObject({
      issued: false,
    });
    gate.resolve();
    expect(await pending).toMatchObject({ state: 'completed' });
  });
  it.each(['before', 'after'] as const)(
    'recovers a %s-write use receipt failure without inferring verification',
    async (edge) => {
      const f = moduleFixture();
      await f.import();
      const module = createResumableMigrationModule({
        ...f.options,
        storage: {
          ...f.fixture.migration,
          recordUse: (...args) => {
            if (edge === 'after') f.fixture.migration.recordUse(...args);
            throw new Error('receipt write lost');
          },
        },
      });
      expect(await module.verify()).toEqual({ kind: 'unavailable' });
      expect(f.fixture.migration.read().attempts[0]?.state).toBe(
        edge === 'after' ? 'verified' : 'imported_unverified',
      );
      await f.reopen();
      expect(await f.module.verify()).toMatchObject({ state: 'verified' });
    },
  );
  it('recovers a delete applied before a lost response without unlinking again', async () => {
    const f = moduleFixture();
    await f.import();
    await f.module.verify();
    const adapter = f.family.deletion;
    if (!adapter) throw new Error('No deletion adapter');
    const module = createResumableMigrationModule({
      ...f.options,
      families: [
        {
          ...f.family,
          deletion: {
            ...adapter,
            remove: async (request): Promise<MigrationDeletionResult> => {
              await adapter.remove(request);
              throw new Error('lost response');
            },
          },
        },
      ],
    });
    expect(await module.deleteLegacy()).toEqual({ kind: 'unavailable' });
    expect(f.fixture.migration.read().attempts[0]?.deletion?.phase).toBe(
      'submitted',
    );
    await f.reopen();
    expect(await f.module.deleteLegacy()).toMatchObject({
      state: 'legacy_deleted',
    });
    expect(adapter).toHaveProperty('remove.mock.calls.length', 1);
  });
  it('cannot use a pre-signout offer to prepare in a later epoch', async () => {
    const f = moduleFixture();
    const offer = await f.offer();
    f.supersede();
    expect(
      f.module.importSlot(
        offer.sessionId,
        presentation(offer, f.channel),
        Buffer.from('sentinel'),
      ),
    ).toMatchObject({ accepted: false });
    expect(f.fixture.migration.read().attempts).toHaveLength(0);
  });
  it('fails closed on unavailable or invalid epochs without stranding issue or retaining plaintext', async () => {
    for (const invalid of [null, -1, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      const f = moduleFixture();
      let unavailable = true;
      const module = createResumableMigrationModule({
        ...f.options,
        epoch: () => {
          if (!unavailable) return 1;
          if (invalid === null) throw new Error('epoch-secret-sentinel');
          return invalid;
        },
      });
      expect(await module.issue(f.channel, 'copilot-account')).toMatchObject({
        issued: false,
      });
      unavailable = false;
      const issued = await module.issue(f.channel, 'copilot-account');
      if (!issued.issued) throw new Error('Issue stranded');
      unavailable = true;
      const bytes = Buffer.from('plaintext');
      expect(
        module.importSlot(
          issued.offer.sessionId,
          presentation(issued.offer, f.channel),
          bytes,
        ),
      ).toMatchObject({ accepted: false });
      expect(bytes.every((byte) => byte === 0)).toBe(true);
      expect(f.importedKeys).toHaveLength(0);
    }
  });
  it('refuses receipt pins not bound to the actually committed lineage', async () => {
    const f = moduleFixture();
    await f.import();
    const module = createResumableMigrationModule({
      ...f.options,
      families: [
        {
          ...f.family,
          use: {
            use: (request): Promise<UseResult> =>
              Promise.resolve({
                kind: 'used',
                receipt: {
                  id: 'forged',
                  pin: { ...request.pin, revision: request.pin.revision + 1 },
                  successorKeys: request.successorKeys,
                },
              }),
          },
        },
      ],
    });
    expect(await module.verify()).toEqual({ kind: 'unavailable' });
    expect(f.fixture.migration.read().attempts[0]?.state).toBe(
      'imported_unverified',
    );
  });
  it('does not issue across ambiguity or an account change during async observation', async () => {
    for (const action of ['ambiguity', 'epoch', 'close']) {
      const f = moduleFixture();
      const entered = deferred();
      const gate = deferred();
      const snapshot = f.family.snapshot;
      if (!snapshot) throw new Error('No snapshot');
      const module = createResumableMigrationModule({
        ...f.options,
        families: [
          {
            ...f.family,
            snapshot: {
              ...snapshot,
              observe: async (): Promise<MigrationObservation> => {
                entered.resolve();
                await gate.promise;
                return {
                  kind: 'present',
                  generation: migrationIdentity.generation,
                };
              },
            },
          },
        ],
      });
      const pending = module.issue(f.channel, 'copilot-account');
      await entered.promise;
      if (action === 'ambiguity') module.reportAmbiguity('ambiguity');
      if (action === 'epoch') f.supersede();
      if (action === 'close') module.close();
      gate.resolve();
      expect(await pending).toMatchObject({ issued: false });
    }
  });
  it('a stale offer on a second module cannot invoke import again', async () => {
    const f = moduleFixture();
    const other = createResumableMigrationModule(f.options);
    const offered = await other.issue(f.channel, 'copilot-account');
    if (!offered.issued) throw new Error('No offer');
    expect(await f.import()).toMatchObject({ state: 'completed' });
    const value = Buffer.from('second-value');
    const result = other.importSlot(
      offered.offer.sessionId,
      presentation(offered.offer, f.channel),
      value,
    );
    if (!result.accepted) throw new Error('Not admitted');
    expect(await result.outcome).toMatchObject({ state: 'revoked' });
    expect(other.get(offered.offer.sessionId)?.released).toBe(false);
    expect(f.family.importer).toHaveProperty('import.mock.calls.length', 1);
    expect(value.every((byte) => byte === 0)).toBe(true);
    other.close();
  });

  it('queued deletion never replays remove after another module submits it', async () => {
    const f = moduleFixture();
    await f.import();
    await f.module.verify();
    const remove = jest.fn(
      (): Promise<MigrationDeletionResult> =>
        Promise.resolve({
          kind: 'outcome_unknown',
        }),
    );
    const reconcile = jest.fn((): Promise<MigrationDeletionResult> => {
      expect(held).toBe(false);
      return Promise.resolve({ kind: 'outcome_unknown' });
    });
    let queue = Promise.resolve();
    let held = false;
    const snapshot: NonNullable<MigrationFamilyPorts['snapshot']> = {
      observe: () =>
        Promise.resolve({
          kind: 'present',
          generation: migrationIdentity.generation,
        }),
      withGeneration: (_source, run) => {
        const pending = queue.then(async () => {
          held = true;
          try {
            return await run({
              kind: 'present',
              generation: migrationIdentity.generation,
            });
          } finally {
            held = false;
          }
        });
        queue = pending.then(
          () => undefined,
          () => undefined,
        );
        return pending;
      },
    };
    const options = {
      ...f.options,
      families: [{ ...f.family, snapshot, deletion: { remove, reconcile } }],
    };
    const first = createResumableMigrationModule(options);
    const second = createResumableMigrationModule(options);
    const results = await Promise.all([
      first.deleteLegacy(),
      second.deleteLegacy(),
    ]);
    expect(results).toEqual([{ kind: 'unresolved' }, { kind: 'unresolved' }]);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledTimes(1);
    first.close();
    second.close();
  });

  it('epoch-provider retirement at final issue revalidation cannot issue', async () => {
    const f = moduleFixture();
    const snapshot = f.family.snapshot;
    if (!snapshot) throw new Error('No snapshot');
    let observed = false;
    let revalidated = false;
    const module = createResumableMigrationModule({
      ...f.options,
      admission: {
        ...f.options.admission,
        host: () => {
          if (observed) revalidated = true;
          return host;
        },
      },
      families: [
        {
          ...f.family,
          snapshot: {
            ...snapshot,
            observe: (identity): Promise<MigrationObservation> => {
              observed = true;
              return snapshot.observe(identity);
            },
          },
        },
      ],
      epoch: () => {
        if (revalidated) module.reportAmbiguity('retired-during-epoch-read');
        return 1;
      },
    });
    expect(await module.issue(f.channel, 'copilot-account')).toMatchObject({
      issued: false,
    });
    module.close();
  });

  it('epoch-provider retirement at receipt revalidation cannot verify', async () => {
    const f = moduleFixture();
    await f.import();
    let used = false;
    const original = f.family.use;
    if (!original) throw new Error('No use');
    const module = createResumableMigrationModule({
      ...f.options,
      epoch: () => {
        if (used) module.close();
        return 1;
      },
      families: [
        {
          ...f.family,
          use: {
            use: async (request): Promise<UseResult> => {
              const result = await original.use(request);
              used = true;
              return result;
            },
          },
        },
      ],
    });
    expect(await module.verify()).toEqual({ kind: 'unavailable' });
    expect(f.fixture.migration.read().attempts[0]?.state).toBe(
      'imported_unverified',
    );
  });

  it.each([
    ['authorization', 'before'],
    ['authorization', 'after'],
    ['submission', 'before'],
    ['submission', 'after'],
    ['completion', 'before'],
    ['completion', 'after'],
  ] as const)(
    'reopens across a %s %s-write crash without losing deletion identity',
    async (boundary, edge) => {
      const f = moduleFixture();
      await f.import();
      await f.module.verify();
      const durable = f.fixture.migration;
      const adapter = f.family.deletion;
      const snapshot = f.family.snapshot;
      if (!adapter || !snapshot) throw new Error('Incomplete family');
      const fault = (write: () => void): void => {
        if (edge === 'after') write();
        throw new Error('crash-at-durable-edge');
      };
      const interrupted = createResumableMigrationModule({
        ...f.options,
        storage: {
          ...durable,
          authorizeDeletion: (...args) => {
            if (boundary === 'authorization')
              fault(() => durable.authorizeDeletion(...args));
            else durable.authorizeDeletion(...args);
          },
          deletionReceipt: (...args) => {
            const phase = args[4] === null ? 'submission' : 'completion';
            if (boundary === phase)
              fault(() => durable.deletionReceipt(...args));
            else durable.deletionReceipt(...args);
          },
        },
      });
      expect(await interrupted.deleteLegacy()).toEqual({ kind: 'unavailable' });
      const before = durable.read().attempts[0]?.deletion;
      expect(adapter).toHaveProperty(
        'remove.mock.calls.length',
        boundary === 'completion' ? 1 : 0,
      );
      interrupted.close();
      await f.reopen();
      const recovered = createResumableMigrationModule({
        ...f.options,
        storage: f.fixture.migration,
        families: [
          {
            ...f.family,
            deletion: {
              ...adapter,
              reconcile: async (request): Promise<MigrationDeletionResult> => {
                const receipt = f.receipts.get(request.operationId);
                if (receipt) return receipt;
                // A trusted adapter may finish the same submitted operation after revalidation.
                return snapshot.withGeneration(source, async (observed) =>
                  observed.kind === 'present' &&
                  observed.generation === request.generation
                    ? adapter.remove(request)
                    : { kind: 'outcome_unknown' },
                );
              },
            },
          },
        ],
      });
      expect(await recovered.deleteLegacy()).toMatchObject({
        state: 'legacy_deleted',
      });
      const after = f.fixture.migration.read().attempts[0]?.deletion;
      if (before) expect(after?.id).toBe(before.id);
      expect(adapter).toHaveProperty('remove.mock.calls.length', 1);
      recovered.close();
    },
  );
  it('pins the Electron production role disabled and Copilot custody reserved', () => {
    expect(
      readFileSync(
        'apps/desktop-app/src/main/canopy-runtime/migration-channel.ts',
        'utf8',
      ),
    ).toMatch(
      /ELECTRON_MIGRATION_ROLE\s*=\s*Object.freeze\(\{\s*enabled: false/,
    );
    expect(
      readFileSync(
        'packages/core-runtime/src/node/vault/daemon-vault.ts',
        'utf8',
      ),
    ).toContain("'copilot-account'");
  });
});

it('P7 preflight shares presentation/expiry/reentrancy admission without consuming release', () => {
  const f = registryFixture();
  const p = presentation(f.offer, f.channel);
  expect(f.registry.preflight(f.offer.sessionId, p).accepted).toBe(true);
  expect(f.registry.preflight(f.offer.sessionId, p).accepted).toBe(true);
  expect(f.registry.get(f.offer.sessionId)).toMatchObject({
    state: 'issued',
    released: false,
  });
  f.reenter(() => f.registry.reportAmbiguity('preflight-reentrancy'));
  expect(f.registry.preflight(f.offer.sessionId, p).accepted).toBe(false);
  expect(f.registry.get(f.offer.sessionId)?.released).toBe(false);
});

const DEVICE_KEY = Buffer.from('test-only-remote-control-device-key-pkcs8');

async function seedDeviceKey(
  memory: ReturnType<typeof createMemoryVaultRepository>,
  family: string,
  key: string,
  material: Uint8Array = DEVICE_KEY,
): Promise<void> {
  const outcome = await memory.writer(family).put({
    entryId: null,
    expectedRevision: null,
    family,
    label: 'Remote Control device key',
    material,
    expiresAt: null,
    idempotencyKey: key,
  });
  expect(outcome).toMatchObject({ kind: 'committed' });
}

/** A repository whose reads report what a locked or uncertain vault would. */
function withGet(
  repository: VaultRepository,
  get: VaultRepository['get'],
): VaultRepository {
  return {
    get,
    list: () => repository.list(),
    admit: (pin) => repository.admit(pin),
    status: () => repository.status(),
  };
}

describe('Remote Control device key custody (CAN-8407)', () => {
  it('reads the one entry of its family, as a fresh copy', async () => {
    const memory = createMemoryVaultRepository();
    await seedDeviceKey(
      memory,
      'github-pat',
      'other-family',
      Buffer.from('not-it'),
    );
    await seedDeviceKey(memory, REMOTE_CONTROL_DEVICE_KEY_FAMILY, 'first');
    const read = await readRemoteControlDeviceKey(memory.repository);
    if (read.kind !== 'available') throw new Error(`read ${read.kind}`);
    expect(Buffer.from(read.key)).toEqual(DEVICE_KEY);
    const listed = (await memory.repository.list()).find(
      (entry) => entry.family === REMOTE_CONTROL_DEVICE_KEY_FAMILY,
    );
    expect(read.pin).toEqual({
      ref: listed?.ref,
      revision: listed?.revision,
    });
    read.key.fill(0);
    const again = await readRemoteControlDeviceKey(memory.repository);
    if (again.kind !== 'available') throw new Error(`read ${again.kind}`);
    expect(Buffer.from(again.key)).toEqual(DEVICE_KEY);
  });

  it('reports absence, and fails closed on two entries', async () => {
    const memory = createMemoryVaultRepository();
    await seedDeviceKey(memory, 'github-pat', 'other-family');
    expect(await readRemoteControlDeviceKey(memory.repository)).toEqual({
      kind: 'absent',
    });
    await seedDeviceKey(memory, REMOTE_CONTROL_DEVICE_KEY_FAMILY, 'first');
    await seedDeviceKey(memory, REMOTE_CONTROL_DEVICE_KEY_FAMILY, 'second');
    expect(await readRemoteControlDeviceKey(memory.repository)).toEqual({
      kind: 'ambiguous',
    });
  });

  it('passes a blocked read through and never treats an uncertain one as a key', async () => {
    const memory = createMemoryVaultRepository();
    await seedDeviceKey(memory, REMOTE_CONTROL_DEVICE_KEY_FAMILY, 'first');
    const blocked = withGet(memory.repository, () =>
      Promise.resolve({ kind: 'blocked', reason: 'locked' }),
    );
    expect(await readRemoteControlDeviceKey(blocked)).toEqual({
      kind: 'blocked',
      reason: 'locked',
    });
    const uncertain = withGet(memory.repository, () =>
      Promise.resolve({ kind: 'unconfirmed', state: 'unconfirmed' }),
    );
    expect(await readRemoteControlDeviceKey(uncertain)).toEqual({
      kind: 'unavailable',
    });
    const vanished = withGet(memory.repository, () =>
      Promise.resolve({ kind: 'not_found', reason: 'deleted' }),
    );
    expect(await readRemoteControlDeviceKey(vanished)).toEqual({
      kind: 'absent',
    });
  });

  it('returns only metadata from the core.vault reads, even for this family', async () => {
    const memory = createMemoryVaultRepository();
    await seedDeviceKey(memory, REMOTE_CONTROL_DEVICE_KEY_FAMILY, 'first');
    const [entry] = await memory.repository.list();
    if (!entry) throw new Error('entry missing');
    const read = await memory.repository.get(entry.ref);
    // What core.vault.entry.get and .list may carry: the dispatcher validates
    // their results against these schemas, which have no material field.
    expect(CORE_VAULT_QUERY_DEFINITIONS['core.vault.entry.get'].result).toBe(
      VaultEntryMetadataSchema,
    );
    expect(CORE_VAULT_QUERY_DEFINITIONS['core.vault.entry.list'].result).toBe(
      VaultEntryListResultSchema,
    );
    const wire = JSON.stringify([
      VaultEntryMetadataSchema.parse({ ...entry, ...read }),
      VaultEntryListResultSchema.parse({
        items: [{ ...entry, ...read }],
        nextCursor: null,
      }),
    ]);
    expect(wire).toContain(REMOTE_CONTROL_DEVICE_KEY_FAMILY);
    for (const encoding of ['utf8', 'base64', 'base64url', 'hex'] as const)
      expect(wire).not.toContain(DEVICE_KEY.toString(encoding));
    expect(wire).not.toContain('material');
  });

  it('keeps the family reserved: the daemon vault issues no writer for it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rc-device-key-'));
    const vault = createDaemonVault({
      secureDataRoot: root,
      platform: { os: 'darwin', secureFiles: recordingSecureFiles() },
      slots: createFakeSecretProtection({ backend: 'macos_keychain' }).port,
    });
    try {
      await expect(
        vault.writer(REMOTE_CONTROL_DEVICE_KEY_FAMILY),
      ).rejects.toMatchObject({
        payload: {
          code: 'core.vault.entry.writerRefused',
          details: { reason: 'managed_family' },
        },
      });
      expect(await vault.list()).toEqual([]);
    } finally {
      await vault.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("the device key's migration capability (CAN-8407-5w-2)", () => {
  it('opens the copy slot only for a composition that selected it, once, and the writer still refuses the family', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rc-device-key-slot-'));
    const slots = createFakeSecretProtection({
      backend: 'macos_keychain',
    }).port;
    const platform = {
      os: 'darwin',
      secureFiles: recordingSecureFiles(),
    } as const;
    const plain = createDaemonVault({ secureDataRoot: root, platform, slots });
    try {
      await expect(
        plain.migrationSlot('remote-control-device-key'),
      ).rejects.toBeDefined();
    } finally {
      await plain.dispose();
    }
    const vault = createDaemonVault({
      secureDataRoot: root,
      platform,
      slots,
      migrationSlots: ['remote-control-device-key'],
    });
    try {
      const capability = await vault.migrationSlot('remote-control-device-key');
      expect(capability.writer.family).toBe(REMOTE_CONTROL_DEVICE_KEY_FAMILY);
      expect(capability.storage.read().attempts).toEqual([]);
      expect(await capability.repository.list()).toEqual([]);
      await expect(
        vault.migrationSlot('remote-control-device-key'),
      ).rejects.toBeDefined();
      await expect(
        vault.writer(REMOTE_CONTROL_DEVICE_KEY_FAMILY),
      ).rejects.toMatchObject({
        payload: {
          code: 'core.vault.entry.writerRefused',
          details: { reason: 'managed_family' },
        },
      });
    } finally {
      await vault.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('ADR 7 copy slot over per-slot storage (CAN-8407, inert)', () => {
  const COPY_DEFINITION = {
    id: COPY_SLOT.id,
    platforms: ['darwin'],
    copy: true,
  } as const;
  interface CopyModuleFixture {
    readonly f: CopySlotFixture;
    readonly family: MigrationFamilyPorts;
    readonly options: MigrationModuleOptions;
    readonly module: ResumableMigrationModule;
    readonly imports: jest.Mock;
    readonly replaces: unknown[];
    observe(generation: string): void;
    send(
      bytes: string,
    ): Promise<MigrationSessionOutcome<MigrationImportResult>>;
  }
  type ImportRequest = Parameters<
    NonNullable<MigrationFamilyPorts['importer']>['import']
  >[0];
  function copyModuleFixture(
    useResult?: () => UseResult,
    hooks: VaultPutHooks = {},
  ): CopyModuleFixture {
    const channel = {};
    let observed: MigrationObservation = {
      kind: 'present',
      generation: 'device-id-1',
    };
    const f = copySlotFixture(store, hooks);
    const replaces: unknown[] = [];
    const imports = jest.fn(async (request: ImportRequest): Promise<void> => {
      replaces.push(request.replace);
      const result = await f.copyWriter.put({
        ...copyImportRequest(
          request.idempotencyKey,
          'unused',
          request.replace ?? undefined,
        ),
        material: request.value,
      });
      if (result.kind !== 'committed') throw new Error('Import failed');
    });
    const family: MigrationFamilyPorts = {
      slot: COPY_SLOT.id,
      snapshot: {
        observe: jest.fn(() => Promise.resolve(observed)),
        withGeneration: jest.fn(async (_source, run) => run(observed)),
      },
      importer: { import: imports },
      use: {
        use: jest.fn((request) =>
          Promise.resolve(
            useResult?.() ?? {
              kind: 'used' as const,
              receipt: {
                id: `use-${request.generation}`,
                pin: request.pin,
                successorKeys: request.successorKeys,
              },
            },
          ),
        ),
      },
    };
    const options: MigrationModuleOptions = {
      admission: {
        channel: (handle) => (handle === channel ? facts : null),
        host: () => host,
      },
      storage: f.copy,
      brand: 'canopy',
      build: 'internal',
      source,
      os: 'darwin',
      epoch: () => 1,
      families: [family],
      slots: [COPY_DEFINITION],
    };
    const module = createResumableMigrationModule(options);
    return {
      f,
      family,
      options,
      module,
      imports,
      replaces,
      observe: (generation: string): void => {
        observed = { kind: 'present', generation };
      },
      async send(
        bytes: string,
      ): Promise<MigrationSessionOutcome<MigrationImportResult>> {
        const issued = await module.issue(channel, COPY_SLOT.id);
        // The enabled copy slot is offered.
        expect(issued).toMatchObject({ issued: true });
        if (!issued.issued) throw new Error('unreachable');
        const value = Buffer.from(bytes);
        const result = module.importSlot(
          issued.offer.sessionId,
          presentation(issued.offer, channel),
          value,
        );
        if (!result.accepted) throw new Error('Not admitted');
        const outcome = await result.outcome;
        expect(value.every((byte) => byte === 0)).toBe(true);
        return outcome;
      },
    };
  }
  function copyEntries(): ReturnType<VaultStore['listEntries']> {
    return store.listEntries().filter((entry) => entry.family === COPY_SLOT.id);
  }

  it('ends at verified and never deletes the legacy source', async () => {
    const c = copyModuleFixture();
    expect(await c.send('key-generation-1')).toMatchObject({
      state: 'completed',
      value: { kind: 'created' },
    });
    expect(await c.module.verify()).toMatchObject({ state: 'verified' });
    expect(await c.module.deleteLegacy()).toEqual({ kind: 'unavailable' });
    expect(c.f.copy.read().attempts[0]?.deletion).toBeNull();
  });

  it('answers a re-sent verified generation from the record and writes nothing', async () => {
    const c = copyModuleFixture();
    await c.send('key-generation-1');
    await c.module.verify();
    const [entry] = copyEntries();
    expect(await c.send('key-generation-1')).toMatchObject({
      state: 'completed',
      value: { kind: 'exists' },
    });
    expect(c.imports).toHaveBeenCalledTimes(1);
    expect(copyEntries()).toEqual([entry]);
    expect(c.f.copy.read().attempts).toHaveLength(1);
  });

  it('answers a lost reply before verification from the record and writes nothing', async () => {
    const c = copyModuleFixture();
    await c.send('key-generation-1');
    expect(await c.send('key-generation-1')).toMatchObject({
      state: 'completed',
      value: { kind: 'exists' },
    });
    expect(c.imports).toHaveBeenCalledTimes(1);
    expect(c.f.copy.read().attempts[0]?.state).toBe('imported_unverified');
  });

  it.each(['re-minted', 'lost the bytes and re-minted'])(
    'supersedes the old generation through a generation-checked replace when the launcher %s',
    async () => {
      const c = copyModuleFixture();
      await c.send('key-generation-1');
      await c.module.verify();
      const [first] = copyEntries();
      c.observe('device-id-2');
      expect(await c.send('key-generation-2')).toMatchObject({
        state: 'completed',
        value: { kind: 'created' },
      });
      // The create carries no replace target; the new generation replaces
      // the old entry at its committed revision.
      expect(c.replaces).toEqual([
        null,
        {
          ref: { vaultId: c.f.keys.vaultId, entryId: first?.entryId },
          expectedRevision: first?.revision,
        },
      ]);
      expect(copyEntries()).toMatchObject([
        { entryId: first?.entryId, revision: (first?.revision ?? 0) + 1 },
      ]);
      expect(await c.module.verify()).toMatchObject({ state: 'verified' });
      expect(
        c.f.copy
          .read()
          .attempts.map((a) => [a.identity.generation, a.state, a.disposition]),
      ).toEqual([
        ['device-id-1', 'verified', 'cancelled'],
        ['device-id-2', 'verified', 'committed'],
      ]);
    },
  );

  it('stays imported_unverified when the use check fails', async () => {
    const c = copyModuleFixture(() => ({ kind: 'unavailable' }));
    await c.send('key-generation-1');
    expect(await c.module.verify()).toEqual({ kind: 'unresolved' });
    expect(c.f.copy.read().attempts[0]?.state).toBe('imported_unverified');
  });

  /** The copy put's commit fails while `interrupted` says so. */
  function interruptible(): { hooks: VaultPutHooks; resume(): void } {
    let interrupted = true;
    return {
      hooks: {
        holdPut: () =>
          interrupted
            ? Promise.reject(new Error('interrupted import'))
            : Promise.resolve(),
      },
      resume: (): void => {
        interrupted = false;
      },
    };
  }

  it('re-sends the same generation after a failed import and a restart, with no explicit reconcile', async () => {
    const fault = interruptible();
    const c = copyModuleFixture(undefined, fault.hooks);
    expect(await c.send('key-generation-1')).not.toMatchObject({
      state: 'completed',
    });
    // An uncertain session fences its generation for this process's life
    // (migration-sessions), so the re-send comes from a restarted module.
    expect(c.f.copy.read().attempts[0]?.disposition).toBe('accepted');
    store.close();
    store = await dir.opened();
    const restarted = copyModuleFixture();
    expect(await restarted.send('key-generation-1')).toMatchObject({
      state: 'completed',
      value: { kind: 'created' },
    });
    expect(copyEntries()).toHaveLength(1);
    expect(restarted.f.copy.read().attempts).toHaveLength(1);
  });

  it('imports a new generation after a failed import, with no explicit reconcile', async () => {
    const fault = interruptible();
    const c = copyModuleFixture(undefined, fault.hooks);
    await c.send('key-generation-1');
    fault.resume();
    c.observe('device-id-2');
    expect(await c.send('key-generation-2')).toMatchObject({
      state: 'completed',
      value: { kind: 'created' },
    });
    expect(copyEntries()).toHaveLength(1);
    expect(
      c.f.copy
        .read()
        .attempts.map((a) => [a.identity.generation, a.disposition]),
    ).toEqual([
      ['device-id-1', 'cancelled'],
      ['device-id-2', 'committed'],
    ]);
  });

  it('answers a re-send from the record after a restart between the put and its reconcile', async () => {
    const c = copyModuleFixture();
    c.imports.mockImplementationOnce(
      async (request: ImportRequest): Promise<void> => {
        const put = await c.f.copyWriter.put({
          ...copyImportRequest(request.idempotencyKey, 'unused'),
          material: request.value,
        });
        expect(put.kind).toBe('committed');
        throw new Error('stopped before reconcile');
      },
    );
    await c.send('key-generation-1');
    expect(c.f.copy.read().attempts[0]?.disposition).toBe('accepted');
    const [entry] = copyEntries();
    store.close();
    store = await dir.opened();
    const restarted = copyModuleFixture();
    expect(await restarted.send('key-generation-1')).toMatchObject({
      state: 'completed',
      value: { kind: 'exists' },
    });
    expect(restarted.imports).not.toHaveBeenCalled();
    expect(copyEntries()).toEqual([entry]);
  });

  it('serves only an enabled, complete slot', async () => {
    const c = copyModuleFixture();
    expect(() =>
      createResumableMigrationModule({
        ...c.options,
        families: [
          {
            ...c.family,
            deletion: {
              remove: (): Promise<never> => Promise.reject(new Error('never')),
              reconcile: (): Promise<never> =>
                Promise.reject(new Error('never')),
            },
          },
        ],
      }),
    ).toThrow('A copy slot has no deletion port.');
    const { slots, ...compiled } = c.options;
    expect(slots).toEqual([COPY_DEFINITION]);
    const off = createResumableMigrationModule(compiled);
    expect(await off.issue({}, COPY_SLOT.id)).toMatchObject({
      issued: false,
      reason: 'slot-unavailable',
    });
    expect(copyEntries()).toHaveLength(0);
  });
});

describe('Remote Control device key copy slot (CAN-8407, inert)', () => {
  /** `readAs` stands in for the stored copy at its real pin, as a seeded mismatch. */
  function deviceFixture(
    readAs?: Uint8Array,
    real?: {
      readonly snapshot: MigrationSnapshotPort;
      readonly put?: (writer: VaultFamilyWriter) => VaultFamilyWriter['put'];
    },
  ): {
    f: CopySlotFixture;
    module: ResumableMigrationModule;
    observe(generation: string): void;
    issue(): ReturnType<ResumableMigrationModule['issue']>;
    send(
      bytes: Uint8Array,
    ): Promise<MigrationSessionOutcome<MigrationImportResult>>;
  } {
    const channel = {};
    let observed: MigrationObservation = { kind: 'absent' };
    const fakeSnapshot: MigrationSnapshotPort = {
      observe: () => Promise.resolve(observed),
      withGeneration: async (_source, run) => run(observed),
    };
    const f = copySlotFixture(
      store,
      {},
      {
        id: REMOTE_CONTROL_DEVICE_KEY_FAMILY,
        copy: true,
      },
    );
    const module = createResumableMigrationModule({
      admission: {
        channel: (handle) => (handle === channel ? facts : null),
        host: () => host,
      },
      storage: f.copy,
      brand: 'canopy',
      build: 'internal',
      source,
      os: 'darwin',
      epoch: () => 1,
      families: [
        createRemoteControlDeviceKeyPorts({
          writer: real?.put
            ? {
                family: f.copyWriter.family,
                put: real.put(f.copyWriter),
                delete: (request): ReturnType<VaultFamilyWriter['delete']> =>
                  f.copyWriter.delete(request),
              }
            : f.copyWriter,
          repository: readAs
            ? {
                list: f.repository.list,
                get: async (ref): ReturnType<VaultRepository['get']> => {
                  const read = await f.repository.get(ref);
                  return read.kind === 'available'
                    ? { ...read, material: Uint8Array.from(readAs) }
                    : read;
                },
              }
            : f.repository,
          snapshot: real?.snapshot ?? fakeSnapshot,
        }),
      ],
      slots: [REMOTE_CONTROL_DEVICE_KEY_SLOT],
    });
    return {
      f,
      module,
      observe: (generation: string): void => {
        observed = { kind: 'present', generation };
      },
      issue: () => module.issue(channel, REMOTE_CONTROL_DEVICE_KEY_FAMILY),
      async send(bytes) {
        const issued = await module.issue(
          channel,
          REMOTE_CONTROL_DEVICE_KEY_FAMILY,
        );
        if (!issued.issued) throw new Error('Not offered');
        const value = Buffer.from(bytes);
        const result = module.importSlot(
          issued.offer.sessionId,
          presentation(issued.offer, channel),
          value,
        );
        if (!result.accepted) throw new Error('Not admitted');
        const outcome = await result.outcome;
        expect(value.every((byte) => byte === 0)).toBe(true);
        return outcome;
      },
    };
  }
  function deviceEntries(): ReturnType<VaultStore['listEntries']> {
    return store
      .listEntries()
      .filter((entry) => entry.family === REMOTE_CONTROL_DEVICE_KEY_FAMILY);
  }
  async function storedKey(f: CopySlotFixture): Promise<Buffer | null> {
    const read = await readRemoteControlDeviceKey(f.repository);
    return read.kind === 'available' ? Buffer.from(read.key) : null;
  }

  it('imports the key, then verifies it by its device ID', async () => {
    const d = deviceFixture();
    const key = deviceKey();
    d.observe(key.id);
    expect(await d.send(key.pkcs8)).toMatchObject({
      state: 'completed',
      value: { kind: 'created' },
    });
    // key.id comes from Electron's SPKI rule, so verified requires derive to match it.
    expect(await d.module.verify()).toMatchObject({ state: 'verified' });
    expect(await storedKey(d.f)).toEqual(key.pkcs8);
  });

  it('stays imported_unverified when the stored copy does not derive the recorded device ID', async () => {
    const key = deviceKey();
    const d = deviceFixture(deviceKey().pkcs8);
    d.observe(key.id);
    expect(await d.send(key.pkcs8)).toMatchObject({
      state: 'completed',
      value: { kind: 'created' },
    });
    expect(await d.module.verify()).toEqual({ kind: 'unresolved' });
    expect(d.f.copy.read().attempts[0]?.state).toBe('imported_unverified');
  });

  it.each([
    ['a key that does not derive the observed device ID', deviceKey().pkcs8],
    ['garbage', Buffer.from('not a key')],
    [
      'a P-256 key',
      generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
        format: 'der',
        type: 'pkcs8',
      }),
    ],
  ])('fails the import of %s and writes nothing', async (_name, bytes) => {
    const d = deviceFixture();
    d.observe(deviceKey().id);
    expect(await d.send(bytes)).not.toMatchObject({ state: 'completed' });
    expect(deviceEntries()).toEqual([]);
  });

  // Pin, not a red: a re-send never reaches the importer, whatever it carries.
  it('answers a re-send of a committed generation from the record and keeps the stored key', async () => {
    const d = deviceFixture();
    const key = deviceKey();
    d.observe(key.id);
    await d.send(key.pkcs8);
    expect(await d.module.verify()).toMatchObject({ state: 'verified' });
    const [entry] = deviceEntries();
    expect(await d.send(deviceKey().pkcs8)).toMatchObject({
      state: 'completed',
      value: { kind: 'exists' },
    });
    expect(deviceEntries()).toEqual([entry]);
    expect(await storedKey(d.f)).toEqual(key.pkcs8);
    expect(d.f.copy.read().attempts.map((a) => a.state)).toEqual(['verified']);
  });

  it('replaces the entry at its pin with a new generation, then verifies it', async () => {
    const d = deviceFixture();
    const first = deviceKey();
    d.observe(first.id);
    await d.send(first.pkcs8);
    await d.module.verify();
    const [entry] = deviceEntries();
    const second = deviceKey();
    d.observe(second.id);
    expect(await d.send(second.pkcs8)).toMatchObject({
      state: 'completed',
      value: { kind: 'created' },
    });
    expect(deviceEntries()).toMatchObject([
      { entryId: entry?.entryId, revision: (entry?.revision ?? 0) + 1 },
    ]);
    expect(await d.module.verify()).toMatchObject({ state: 'verified' });
    expect(await storedKey(d.f)).toEqual(second.pkcs8);
  });

  describe("over Electron's files through the real source port", () => {
    let root: string;
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'device-key-source-'));
    });
    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });
    /** Electron's files as it leaves them: an opaque key file and its public record. */
    function writeSource(key: ReturnType<typeof deviceKey>): void {
      writeFileSync(
        join(root, REMOTE_CONTROL_DEVICE_KEY_FILE),
        'safe-storage:opaque\n',
        { mode: 0o600 },
      );
      writeFileSync(
        join(root, REMOTE_CONTROL_DEVICE_ID_FILE),
        formatRemoteControlDeviceIdRecord({
          deviceId: key.id,
          publicKey: key.publicKey,
        }),
        { mode: 0o600 },
      );
    }
    /** Bytes, mode and mtime of each Electron file: the migration never writes them. */
    function sourceFiles(): unknown[] {
      return [
        REMOTE_CONTROL_DEVICE_KEY_FILE,
        REMOTE_CONTROL_DEVICE_ID_FILE,
      ].map((name) => {
        const path = join(root, name);
        const stat = statSync(path);
        return [readFileSync(path, 'utf8'), stat.mode, stat.mtimeMs];
      });
    }
    function real(
      put?: (writer: VaultFamilyWriter) => VaultFamilyWriter['put'],
    ): ReturnType<typeof deviceFixture> {
      return deviceFixture(undefined, {
        snapshot: createRemoteControlDeviceKeySnapshot({ dataRoot: root }),
        ...(put && { put }),
      });
    }
    async function storedDeviceId(f: CopySlotFixture): Promise<string | null> {
      const stored = await storedKey(f);
      return stored === null ? null : deriveRemoteControlDeviceId(stored);
    }

    it('completes an interrupted copy after a restart, with the device ID unchanged', async () => {
      const key = deviceKey();
      writeSource(key);
      const before = sourceFiles();
      // The put commits, then the import stops before it can answer.
      const d = real(
        (writer) =>
          async (request): ReturnType<VaultFamilyWriter['put']> => {
            expect((await writer.put(request)).kind).toBe('committed');
            throw new Error('stopped after the commit');
          },
      );
      expect(await d.send(key.pkcs8)).not.toMatchObject({ state: 'completed' });
      store.close();
      store = await dir.opened();
      const restarted = real();
      // Restart recovery re-reads the source and selects the committed copy.
      // Production has no startup caller yet; the enable PR must run
      // module.reconcile() on daemon start and verify() before a copy counts
      // (Known limit, PR body).
      expect(await restarted.module.reconcile()).toMatchObject({
        state: 'imported_unverified',
      });
      expect(await restarted.send(key.pkcs8)).toMatchObject({
        state: 'completed',
        value: { kind: 'exists' },
      });
      expect(await restarted.module.verify()).toMatchObject({
        state: 'verified',
      });
      expect(deviceEntries()).toHaveLength(1);
      expect(await storedDeviceId(restarted.f)).toBe(key.id);
      expect(sourceFiles()).toEqual(before);
    });

    it('writes nothing after a restart once verified, and keeps the device ID', async () => {
      const key = deviceKey();
      writeSource(key);
      const before = sourceFiles();
      const d = real();
      expect(await d.send(key.pkcs8)).toMatchObject({
        state: 'completed',
        value: { kind: 'created' },
      });
      expect(await d.module.verify()).toMatchObject({ state: 'verified' });
      const entries = deviceEntries();
      store.close();
      store = await dir.opened();
      const restarted = real();
      expect(await restarted.send(key.pkcs8)).toMatchObject({
        state: 'completed',
        value: { kind: 'exists' },
      });
      expect(deviceEntries()).toEqual(entries);
      expect(restarted.f.copy.read().attempts.map((a) => a.state)).toEqual([
        'verified',
      ]);
      expect(await storedDeviceId(restarted.f)).toBe(key.id);
      expect(sourceFiles()).toEqual(before);
    });

    it('fails closed on a stale or forged record, then copies once the record is right', async () => {
      const recorded = deviceKey();
      const sent = deviceKey();
      writeSource(recorded);
      const d = real();
      expect(await d.send(sent.pkcs8)).not.toMatchObject({
        state: 'completed',
      });
      expect(deviceEntries()).toEqual([]);
      writeSource(sent);
      const fresh = real();
      expect(await fresh.send(sent.pkcs8)).toMatchObject({
        state: 'completed',
        value: { kind: 'created' },
      });
      expect(await storedDeviceId(fresh.f)).toBe(sent.id);
    });

    it('refuses the offer when a named pipe sits at the record path', async () => {
      writeSource(deviceKey());
      await rm(join(root, REMOTE_CONTROL_DEVICE_ID_FILE));
      execFileSync('mkfifo', [join(root, REMOTE_CONTROL_DEVICE_ID_FILE)]);
      expect(await real().issue()).toEqual({
        issued: false,
        reason: 'source:malformed',
      });
      expect(deviceEntries()).toEqual([]);
    });

    it('offers nothing without the key file, whatever the record says', async () => {
      writeSource(deviceKey());
      expect(await real().issue()).toMatchObject({ issued: true });
      await rm(join(root, REMOTE_CONTROL_DEVICE_KEY_FILE));
      expect(await real().issue()).toEqual({
        issued: false,
        reason: 'source:absent',
      });
      expect(deviceEntries()).toEqual([]);
    });
  });
});
