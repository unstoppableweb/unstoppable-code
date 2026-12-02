import { z } from 'zod';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createCanopyDispatcher,
  type CanopyDispatcher,
  type PlatformSecureFileServices,
} from '@canopy/core-runtime';
import {
  createCoreMcpRemovalHandlers,
  type CoreMcpRemovalHost,
} from '@canopy/core-runtime/node/catalog';
import {
  CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS,
  MCP_REMOVAL_GRANT,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  StorageOwnershipRow,
  StorageWriterPrincipal,
} from '@canopy/core-runtime/storage';
import type {
  AccountMcpConnection,
  McpServerData,
  McpServerIndexEntry,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  ForceMcpRemovalRequestSchema,
  type ForceMcpRemovalResult,
  type McpRemovalRecovery,
} from '@canopy/protocol/mcp-removal';
import type { InstalledItemRef } from '@canopy/protocol/installed-items';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { DEFAULT_PREFERENCES } from '@canopy/desktop-shared/node/preferences/defaults';
import { normalizePendingInstalledItemUninstalls } from '@canopy/desktop-shared/node/preferences/record-normalizers';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import {
  createInstalledItemStatusService,
  type InstalledItemStatusPort,
} from '../../installed-items/installed-item-status-service';
import { McpConfigRepository } from '../config-repository';
import { createMcpRemovalEvidenceHost } from '../config-removal-disk';
import {
  McpConfigRemovalEvidence,
  type McpRemovalLeafIdentity,
  type McpRemovalEvidenceHost,
} from '../config-removal-evidence';
import {
  McpConfigRemovalService,
  McpOrdinaryRemovalError,
  type McpOrdinaryRemovalOptions,
} from '../config-removal-service';
import {
  McpRemovalRefusedError,
  prepareMcpRemoval,
} from '../config-removal-policy';
import { McpCuratedTransitionError } from '../config-repository-format';
import {
  assertMcpConfigAdmission,
  assertMcpRemovalEvidenceAdmission,
} from '../config-writer-admission';

jest.mock('@canopy/execution-engine/canopy-paths', () => ({
  ...jest.requireActual<object>('@canopy/execution-engine/canopy-paths'),
  getCanopyDataDir: (): string => root,
  getCanopySecureDataDir: (): string => join(root, 'secure'),
}));

jest.mock('../../canopy-runtime/mcp-removal-dispatch', () => ({
  listMcpRemovalCandidatesThroughCore: jest.fn(() =>
    Promise.resolve({ candidates: [], incomplete: false }),
  ),
  inspectMcpRemovalThroughCore: jest.fn(() =>
    Promise.resolve({ target: 'malformed' }),
  ),
  forceMcpRemovalThroughCore: jest.fn(() =>
    Promise.resolve({ status: 'unresolved' }),
  ),
}));

const serverId = 'a1';
const otherId = 'b2';
const configId = 'c1';
const timestamp = '2026-11-16T00:00:00.000Z';
const unreadable = (): Error =>
  Object.assign(new Error('secret /private/path'), { code: 'EACCES' });
const server = (id = serverId): McpServerData => ({
  definition: {
    id,
    name: 'Test',
    description: '',
    type: 'http',
    url: 'https://example.test/mcp',
    createdAt: timestamp,
    updatedAt: timestamp,
  },
  configs: [
    {
      id: configId,
      name: 'Default',
      description: '',
      enabled: true,
      envVars: {},
      extraArgs: [],
      extraHeaders: {},
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  ],
});
const entry = (id = serverId): McpServerIndexEntry => ({
  id,
  name: 'Test',
  description: '',
  type: 'http',
  updatedAt: timestamp,
  configs: [{ id: configId, name: 'Default', enabled: true }],
});
const json = (value: unknown): string => JSON.stringify(value);

let root: string;
let servers: string;
let evidenceRoot: string;
let indexPath: string;
let host: McpRemovalEvidenceHost;
let repository: McpConfigRepository;
let admitted: jest.Mock<void, []>;
let authorized: jest.Mock<Promise<boolean>, []>;
let credentials: jest.Mock<Promise<void>, [string]>;
let configCredentials: jest.Mock<Promise<void>, [string, string]>;
let published: jest.Mock<Promise<void>, [string]>;
let service: McpConfigRemovalService;
const sourcePath = (id: string): string => join(servers, `server-${id}.json`);

// Real filesystem custody and publication; ACL/flush calls are recorded ports.
// Native platform permission and flush qualification stays with core-platform.
const secureFiles: PlatformSecureFileServices = {
  permissionModel: 'posix-mode',
  permissions: () => Promise.resolve({ state: 'private' }),
  rename: () =>
    Promise.resolve().then(() => {
      throw new Error('link+unlink must not be used');
    }),
  syncDirectory: () => Promise.resolve('flushed'),
};

function compose(
  overrides: Partial<McpRemovalEvidenceHost> = {},
  failRead?: 'server' | 'index',
): void {
  host = {
    ...createMcpRemovalEvidenceHost({
      root: evidenceRoot,
      dataRoot: root,
      serverPath: sourcePath,
      secureFiles,
      assertAdmission: (): void => admitted(),
    }),
    ...overrides,
  };
  repository = new McpConfigRepository(
    { index: (): string => indexPath, server: sourcePath },
    {
      ...fs,
      readFile: (path, encoding): Promise<string> =>
        Promise.resolve().then((): Promise<string> => {
          if (
            (failRead === 'server' && path === sourcePath(serverId)) ||
            (failRead === 'index' && path === indexPath)
          )
            throw unreadable();
          return fs.readFile(path, encoding);
        }),
    },
    host,
  );
  service = new McpConfigRemovalService({
    repository,
    authorizeForce: (): Promise<boolean> => authorized(),
    clearServerCredentials: (id): Promise<void> => credentials(id),
    removed: (id): Promise<void> => published(id),
    clearConfigCredentials: (id, configId): Promise<void> =>
      configCredentials(id, configId),
  });
}

function core(
  host: CoreMcpRemovalHost,
): CanopyDispatcher<
  typeof CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
  typeof CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS,
  Record<never, never>
> {
  return createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
      instructions: CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: { ...createCoreMcpRemovalHandlers(host), streams: {} },
  });
}

const repairCaller: CanopyCallerDescriptor = {
  principalId: 'local-user',
  clientInstanceId: 'test',
  authorityId: 'local',
  interfaceKind: 'desktop',
  grants: ['core.catalog.read', MCP_REMOVAL_GRANT],
};

async function seed(): Promise<void> {
  await fs.writeFile(
    sourcePath(serverId),
    json({ version: 1, server: server() }),
  );
  await fs.writeFile(indexPath, json({ version: 1, servers: [entry()] }));
}

async function force(): ReturnType<McpConfigRemovalService['force']> {
  const inspected = await service.inspect({ serverId });
  return service.force({
    serverId,
    mode: 'preserve-evidence',
    inspectedState: inspected.inspectedState,
  });
}

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'can-4486-'));
  servers = join(root, 'mcp-servers');
  evidenceRoot = join(servers, 'removal-evidence');
  indexPath = join(servers, 'index.json');
  await fs.mkdir(servers);
  admitted = jest.fn<void, []>();
  authorized = jest.fn(() => Promise.resolve(true));
  credentials = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
  published = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
  configCredentials = jest.fn<Promise<void>, [string, string]>(() =>
    Promise.resolve(),
  );
  compose();
  await seed();
});
afterEach(() =>
  fs.rm(root, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100,
  }),
);

describe('core catalog device-removal composition', () => {
  function hostPort(): CoreMcpRemovalHost {
    return {
      candidates: () => Promise.resolve({ candidates: [], incomplete: false }),
      inspect: (request) => service.inspect(request),
      force: (request) => service.force(request),
    };
  }

  it('requires a stronger grant than ordinary catalog writes, before any host effects', async () => {
    const port = hostPort();
    const execute = jest.spyOn(port, 'force');
    const dispatcher = core(port);
    const inspected = await dispatcher.query(
      'core.catalog.mcpServer.removal.inspect',
      { serverId },
      { caller: repairCaller },
    );
    await expect(
      dispatcher.instruction(
        'core.catalog.mcpServer.removal.force',
        {
          serverId,
          mode: 'preserve-evidence',
          inspectedState: inspected.inspectedState,
        },
        {
          caller: {
            ...repairCaller,
            grants: ['core.catalog.read', 'core.catalog.write'],
          },
        },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'permission_denied' },
    });
    expect(execute).not.toHaveBeenCalled();
    expect(credentials).not.toHaveBeenCalled();
    await expect(fs.stat(sourcePath(serverId))).resolves.toBeDefined();
  });

  it('forwards exact mode and recovery identity and strips only transport metadata', async () => {
    const port = hostPort();
    const execute = jest.spyOn(port, 'force');
    const dispatcher = core(port);
    const inspected = await dispatcher.query(
      'core.catalog.mcpServer.removal.inspect',
      { serverId },
      { caller: repairCaller },
    );
    const request = {
      serverId,
      mode: 'preserve-evidence',
      inspectedState: inspected.inspectedState,
    } as const;
    const outcome = await dispatcher.instruction(
      'core.catalog.mcpServer.removal.force',
      { ...request, _meta: {} },
      { caller: repairCaller },
    );
    expect(outcome).toMatchObject({
      status: 'complete',
      custody: true,
      credentials: true,
      index: 'complete',
    });
    expect(execute).toHaveBeenCalledWith(request, repairCaller);
    expect(outcome.recoveryId).toBeDefined();
    const retry = {
      serverId,
      mode: 'preserve-evidence',
      recoveryId: outcome.recoveryId,
    } as const;
    expect(
      await dispatcher.instruction(
        'core.catalog.mcpServer.removal.force',
        retry,
        { caller: repairCaller },
      ),
    ).toMatchObject({ status: 'complete', recoveryId: outcome.recoveryId });
    expect(execute).toHaveBeenLastCalledWith(retry, repairCaller);
    expect(credentials).toHaveBeenCalledTimes(1);
  });

  it('redacts host errors at the core boundary without parser or path diagnostics', async () => {
    const port = hostPort();
    port.inspect = (): ReturnType<CoreMcpRemovalHost['inspect']> =>
      Promise.resolve().then((): never => {
        throw unreadable();
      });
    const dispatcher = core(port);
    await expect(
      dispatcher.query(
        'core.catalog.mcpServer.removal.inspect',
        { serverId },
        { caller: repairCaller },
      ),
    ).rejects.toThrow(
      'Device MCP removal inspection is unavailable. No removal was attempted.',
    );
  });
});

describe('strict removal preparation and final publication', () => {
  it('revalidates request authority after the per-server lease is acquired', async () => {
    let releaseLease: () => void = () => undefined;
    let leaseHeld: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      leaseHeld = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseLease = resolve;
    });
    const blocker = repository.withServerMutation(serverId, async () => {
      leaseHeld();
      await release;
    });
    await held;
    const validateCurrent = jest.fn(() =>
      Promise.reject(new Error('workspace authority changed')),
    );
    const removal = service.remove(serverId, {
      validateCurrent,
    });
    releaseLease();
    await blocker;

    await expect(removal).rejects.toThrow('workspace authority changed');
    expect(validateCurrent).toHaveBeenCalledTimes(1);
    expect(configCredentials).not.toHaveBeenCalled();
    await expect(fs.stat(sourcePath(serverId))).resolves.toBeDefined();
  });

  it('revalidates request authority after the global disk queue is acquired', async () => {
    let releaseDisk: () => void = () => undefined;
    let diskHeld: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      diskHeld = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseDisk = resolve;
    });
    const queuedRepository = new McpConfigRepository(
      { index: (): string => indexPath, server: sourcePath },
      {
        ...fs,
        readFile: async (path, encoding): Promise<string> => {
          if (path === sourcePath(otherId)) {
            diskHeld();
            await release;
          }
          return fs.readFile(path, encoding);
        },
      },
      host,
    );
    const plan = await queuedRepository.prepareRemoval(serverId);
    const blocker = queuedRepository.readServerForMutation(otherId);
    await held;
    let current = true;
    const validateCurrent = jest.fn(() =>
      current
        ? Promise.resolve()
        : Promise.reject(new Error('workspace authority changed')),
    );
    const removal = queuedRepository.removePrepared(
      plan,
      undefined,
      validateCurrent,
    );
    current = false;
    releaseDisk();
    await blocker;

    await expect(removal).rejects.toThrow('workspace authority changed');
    await expect(fs.stat(sourcePath(serverId))).resolves.toBeDefined();
  });

  it('revalidates request authority before queued server and index writes', async () => {
    let releaseDisk: () => void = () => undefined;
    let diskHeld: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      diskHeld = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseDisk = resolve;
    });
    const queuedRepository = new McpConfigRepository(
      { index: (): string => indexPath, server: sourcePath },
      {
        ...fs,
        readFile: async (path, encoding): Promise<string> => {
          if (path === sourcePath(otherId)) {
            diskHeld();
            await release;
          }
          return fs.readFile(path, encoding);
        },
      },
      host,
    );
    const blocker = queuedRepository.readServerForMutation(otherId);
    await held;
    let current = true;
    const validateCurrent = jest.fn(() =>
      current
        ? Promise.resolve()
        : Promise.reject(new Error('workspace authority changed')),
    );
    const updated = server();
    updated.configs[0] = { ...updated.configs[0], enabled: false };
    const save = queuedRepository.save(
      serverId,
      (): { server: McpServerData; entry: McpServerIndexEntry } => ({
        server: updated,
        entry: {
          ...entry(),
          configs: [{ ...entry().configs[0], enabled: false }],
        },
      }),
      validateCurrent,
    );
    current = false;
    releaseDisk();
    await blocker;

    await expect(save).rejects.toThrow('workspace authority changed');
    expect(await queuedRepository.readServer(serverId)).toMatchObject({
      server: { configs: [{ enabled: true }] },
    });
    expect(await queuedRepository.readIndex()).toMatchObject({
      servers: [{ configs: [{ enabled: true }] }],
    });
  });

  it('revalidates request authority inside queued custody and recovery-index commits', async () => {
    const gates: Array<{
      held: () => void;
      released: Promise<void>;
    }> = [];
    const queuedRepository = new McpConfigRepository(
      { index: (): string => indexPath, server: sourcePath },
      {
        ...fs,
        readFile: async (path, encoding): Promise<string> => {
          if (path === sourcePath(otherId)) {
            const gate = gates.shift();
            if (gate) {
              gate.held();
              await gate.released;
            }
          }
          return fs.readFile(path, encoding);
        },
      },
      host,
    );
    const holdDiskQueue = (): {
      blocker: Promise<unknown>;
      held: Promise<void>;
      release: () => void;
    } => {
      let held: () => void = () => undefined;
      let release: () => void = () => undefined;
      const heldPromise = new Promise<void>((resolve) => {
        held = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      gates.push({ held, released });
      return {
        blocker: queuedRepository.readServerForMutation(otherId),
        held: heldPromise,
        release,
      };
    };
    const queuedService = new McpConfigRemovalService({
      repository: queuedRepository,
      authorizeForce: (): Promise<boolean> => authorized(),
      clearServerCredentials: (id): Promise<void> => credentials(id),
      removed: (id): Promise<void> => published(id),
      clearConfigCredentials: (id, targetConfigId): Promise<void> =>
        configCredentials(id, targetConfigId),
    });
    const inspected = await queuedService.inspect({ serverId });
    const receipt = await queuedRepository.prepareForcedRemoval(
      serverId,
      inspected.inspectedState,
    );
    let current = true;
    const validateCurrent = (): Promise<void> =>
      current
        ? Promise.resolve()
        : Promise.reject(new Error('workspace authority changed'));
    const custodyGate = holdDiskQueue();
    await custodyGate.held;
    const custody = queuedRepository.takeRemovalCustody(
      serverId,
      receipt.recoveryId,
      validateCurrent,
    );
    current = false;
    custodyGate.release();
    await custodyGate.blocker;
    await expect(custody).rejects.toThrow('workspace authority changed');
    await expect(fs.stat(sourcePath(serverId))).resolves.toBeDefined();
    expect(
      (await queuedRepository.readRemovalReceipt(serverId, receipt.recoveryId))
        .custody,
    ).toBe(false);

    current = true;
    await queuedRepository.takeRemovalCustody(serverId, receipt.recoveryId);
    await queuedRepository.confirmRemovalCredentials(
      serverId,
      receipt.recoveryId,
    );
    const indexGate = holdDiskQueue();
    await indexGate.held;
    const reconciliation = queuedRepository.reconcileRemovalIndex(
      serverId,
      receipt.recoveryId,
      validateCurrent,
    );
    current = false;
    indexGate.release();
    await indexGate.blocker;
    await expect(reconciliation).rejects.toThrow('workspace authority changed');
    expect((await queuedRepository.readIndex()).servers).toHaveLength(1);
    expect(
      (await queuedRepository.readRemovalReceipt(serverId, receipt.recoveryId))
        .index,
    ).toBe('pending');
  });

  it('keeps an identity-bound retry after authority lapses between unlink and index publication', async () => {
    let current = true;
    const terminalRepository = new McpConfigRepository(
      { index: (): string => indexPath, server: sourcePath },
      {
        ...fs,
        unlink: async (path): Promise<void> => {
          await fs.unlink(path);
          current = false;
        },
      },
      host,
    );
    const terminalService = new McpConfigRemovalService({
      repository: terminalRepository,
      authorizeForce: (): Promise<boolean> => Promise.resolve(true),
      clearServerCredentials: credentials,
      clearConfigCredentials: configCredentials,
      removed: published,
    });
    let savedSource:
      | NonNullable<
          Parameters<
            NonNullable<McpOrdinaryRemovalOptions['recordRecovery']>
          >[0]
        >
      | undefined;
    const validateCurrent = (): Promise<void> =>
      current
        ? Promise.resolve()
        : Promise.reject(new Error('workspace authority changed'));

    await expect(
      terminalService.remove(serverId, {
        validateCurrent,
        recordRecovery: (source) => {
          savedSource = source;
          return Promise.resolve();
        },
      }),
    ).rejects.toMatchObject({
      phase: 'indexUpdate',
      effects: 'unknown',
      code: 'publication_failed',
      serverUnlinked: true,
    });
    expect(savedSource).toBeDefined();
    await expect(fs.stat(sourcePath(serverId))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await terminalRepository.readIndex()).toMatchObject({
      servers: [{ id: serverId }],
    });

    current = true;
    await expect(
      terminalService.remove(serverId, {
        validateCurrent,
        expectedSource: savedSource,
      }),
    ).resolves.toBeUndefined();
    expect((await terminalRepository.readIndex()).servers).toEqual([]);
  });

  it('records the ordinary source identity before credential cleanup can fail', async () => {
    const recordRecovery = jest.fn(() => Promise.resolve());
    const expectedSource = (await repository.prepareRemoval(serverId)).source;
    if (expectedSource === null) throw new Error('Missing source identity');
    configCredentials.mockRejectedValueOnce(new Error('keychain unavailable'));

    await expect(
      service.remove(serverId, { recordRecovery }),
    ).rejects.toMatchObject({
      phase: 'tokenClear',
      effects: 'unknown',
      code: 'credentials_failed',
    });
    expect(recordRecovery).toHaveBeenCalledTimes(1);
    expect(recordRecovery).toHaveBeenCalledWith(expectedSource);
    await expect(fs.stat(sourcePath(serverId))).resolves.toBeDefined();
  });

  it('reports a failed ordinary recovery write as guaranteed no-effect', async () => {
    await expect(
      service.remove(serverId, {
        recordRecovery: () => Promise.reject(new Error('preferences failed')),
      }),
    ).rejects.toMatchObject({
      phase: 'preflight',
      effects: 'none',
      code: 'recovery_unavailable',
    });
    expect(configCredentials).not.toHaveBeenCalled();
    await expect(fs.stat(sourcePath(serverId))).resolves.toBeDefined();
  });

  it('refuses an ordinary recovery after a same-ID server replacement', async () => {
    const plan = await repository.prepareRemoval(serverId);
    if (plan.source === null) throw new Error('Missing source identity');
    await fs.rename(sourcePath(serverId), `${sourcePath(serverId)}.old`);
    await fs.writeFile(
      sourcePath(serverId),
      json({ version: 1, server: server() }),
    );

    await expect(
      service.remove(serverId, { expectedSource: plan.source }),
    ).rejects.toMatchObject({
      phase: 'preflight',
      effects: 'none',
      code: 'state_changed',
    });
    expect(configCredentials).not.toHaveBeenCalled();
    await expect(fs.stat(sourcePath(serverId))).resolves.toBeDefined();
  });

  it('the repository deletion entry itself cannot bypass strict preflight', async () => {
    await fs.writeFile(indexPath, '{');
    await expect(repository.remove(serverId)).rejects.toMatchObject({
      code: 'index_malformed',
    });
    expect(await fs.readFile(sourcePath(serverId), 'utf8')).toContain(
      'example.test',
    );
    expect(await fs.readFile(indexPath, 'utf8')).toBe('{');
  });
  it('recognizes only an ENOENT code across filesystem error realms', () => {
    const absent = { error: { code: 'ENOENT' } };
    expect(
      prepareMcpRemoval({
        serverId,
        server: absent,
        index: absent,
        definitionNames: [],
      }),
    ).toMatchObject({ configIds: [], indexText: null });
    for (const error of [
      { code: 'EACCES' },
      { message: 'ENOENT' },
      null,
      'ENOENT',
    ])
      expect(() =>
        prepareMcpRemoval({
          serverId,
          server: { error },
          index: absent,
          definitionNames: [],
        }),
      ).toThrow(McpRemovalRefusedError);
  });
  it('refuses before starting any credential cleanup on a damaged index', async () => {
    await fs.writeFile(indexPath, '{');
    await expect(service.remove(serverId)).rejects.toMatchObject({
      phase: 'preflight',
      effects: 'none',
      code: 'index_malformed',
    });
    expect(configCredentials).not.toHaveBeenCalled();
    expect(await fs.readFile(sourcePath(serverId), 'utf8')).toContain(
      'example.test',
    );
  });

  it('settles every started clear and holds the server lease through rejection', async () => {
    const data = server();
    data.configs.push({ ...data.configs[0], id: 'c2' });
    const row = entry();
    row.configs.push({ id: 'c2', name: 'Second', enabled: true });
    await fs.writeFile(
      sourcePath(serverId),
      json({ version: 1, server: data }),
    );
    await fs.writeFile(indexPath, json({ version: 1, servers: [row] }));
    let release: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => undefined;
    const clearing = new Promise<void>((resolve) => {
      started = resolve;
    });
    configCredentials.mockImplementation(async (_serverId, id) => {
      if (id === configId) throw unreadable();
      started();
      await pending;
    });
    const removal = service.remove(serverId).then(
      () => 'unexpected success',
      (error: unknown) => error,
    );
    await clearing;
    let leased = false;
    const next = repository.withServerMutation(serverId, () =>
      Promise.resolve().then(() => {
        leased = true;
      }),
    );
    await fs.stat(indexPath);
    expect(leased).toBe(false);
    expect(configCredentials).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(sourcePath(serverId), 'utf8')).toContain(
      'example.test',
    );
    release();
    expect(await removal).toMatchObject({
      phase: 'tokenClear',
      effects: 'unknown',
      serverUnlinked: false,
    });
    await next;
    expect(leased).toBe(true);
    expect(await fs.readFile(sourcePath(serverId), 'utf8')).toContain(
      'example.test',
    );
  });

  it('reports uncertainty, not no effects, if final validation fails after clears', async () => {
    configCredentials.mockImplementation(() =>
      Promise.resolve(fs.writeFile(indexPath, 'damaged during cleanup')),
    );
    await expect(service.remove(serverId)).rejects.toMatchObject({
      effects: 'unknown',
      code: 'index_malformed',
      serverUnlinked: false,
    });
    expect(await fs.readFile(sourcePath(serverId), 'utf8')).toContain(
      'example.test',
    );
  });

  // CAN-7362: uninstall reports the server deleted only on this confirmation.
  it('confirms the server unlinked when only the later index write fails', async () => {
    const indexWriteFails = new McpConfigRemovalService({
      repository: new McpConfigRepository(
        { index: (): string => indexPath, server: sourcePath },
        {
          ...fs,
          writeFile: (
            ...args: Parameters<typeof fs.writeFile>
          ): Promise<void> =>
            args[0] === indexPath
              ? Promise.reject(new Error('disk full'))
              : fs.writeFile(...args),
        },
        host,
      ),
      authorizeForce: (): Promise<boolean> => authorized(),
      clearServerCredentials: (id): Promise<void> => credentials(id),
      removed: (id): Promise<void> => published(id),
      clearConfigCredentials: (id, configId): Promise<void> =>
        configCredentials(id, configId),
    });
    await expect(indexWriteFails.remove(serverId)).rejects.toMatchObject({
      phase: 'indexUpdate',
      effects: 'unknown',
      serverUnlinked: true,
    });
    await expect(fs.stat(sourcePath(serverId))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(published).not.toHaveBeenCalled();
  });

  it('finalizes an already-absent server only after repairing its stale index row', async () => {
    await fs.rm(sourcePath(serverId));

    await expect(service.reconcileAbsent(serverId)).resolves.toBe(true);

    expect((await repository.readIndex()).servers).toEqual([]);
    expect(published).toHaveBeenCalledWith(serverId);
  });

  it('does not finalize a live same-ID server during absence reconciliation', async () => {
    await expect(service.reconcileAbsent(serverId)).resolves.toBe(false);

    expect(published).not.toHaveBeenCalled();
    await expect(fs.stat(sourcePath(serverId))).resolves.toBeDefined();
  });

  it('keeps confirmed absence complete when the best-effort finalizer fails', async () => {
    await fs.rm(sourcePath(serverId));
    published.mockRejectedValueOnce(new Error('refresh failed'));

    await expect(service.reconcileAbsent(serverId)).resolves.toBe(true);

    expect((await repository.readIndex()).servers).toEqual([]);
    expect(published).toHaveBeenCalledWith(serverId);
  });

  it.each([
    ['server', '{', 'server_malformed'],
    ['server', json({ version: 22 }), 'server_unsupported'],
    ['index', '{', 'index_malformed'],
    ['index', json({ version: 22 }), 'index_unsupported'],
  ])('refuses %s %s before effects', async (document, text, code) => {
    await fs.writeFile(
      document === 'server' ? sourcePath(serverId) : indexPath,
      text,
    );
    await expect(repository.prepareRemoval(serverId)).rejects.toMatchObject({
      code,
    });
    expect(
      await fs.readFile(
        document === 'server' ? sourcePath(serverId) : indexPath,
        'utf8',
      ),
    ).toBe(text);
    expect(credentials).not.toHaveBeenCalled();
    expect(published).not.toHaveBeenCalled();
  });

  it('refuses unreadable documents and does not leak parser or filesystem diagnostics', () =>
    Promise.resolve().then(() => {
      for (const failed of ['server', 'index']) {
        try {
          prepareMcpRemoval({
            serverId,
            server:
              failed === 'server'
                ? { error: unreadable() }
                : { text: json({ version: 1, server: server() }) },
            index:
              failed === 'index'
                ? { error: unreadable() }
                : { text: json({ version: 1, servers: [entry()] }) },
            definitionNames: [],
          });
          throw new Error('Expected refusal');
        } catch (error) {
          expect(error).toBeInstanceOf(McpRemovalRefusedError);
          expect(String(error)).not.toMatch(/secret|private/);
        }
      }
      expect(credentials).not.toHaveBeenCalled();
    }));

  it('retains known envelope, routing and unknown retained objects while filtering only one row', async () => {
    const retained = {
      ...entry(otherId),
      accountConnectionId: 'account-binding',
      configs: [{ ...entry().configs[0], extension: { x: 1 } }],
      future: { nested: ['a'] },
    };
    const original = {
      version: 1,
      accountConnectionsAvailable: false,
      accountConnectionsUnavailableReason: 'unavailable',
      future: { x: 1 },
      servers: [entry(), retained],
    };
    await fs.writeFile(indexPath, json(original));
    const plan = await repository.prepareRemoval(serverId);
    await repository.removePrepared(plan);
    expect(JSON.parse(await fs.readFile(indexPath, 'utf8'))).toEqual({
      ...original,
      servers: [retained],
    });
    await expect(fs.stat(sourcePath(serverId))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('revalidates before unlink and preserves intervening other-server changes', async () => {
    const plan = await repository.prepareRemoval(serverId);
    await fs.writeFile(
      indexPath,
      json({
        version: 1,
        future: 3,
        servers: [entry(), { ...entry(otherId), future: 8 }],
      }),
    );
    await repository.removePrepared(plan);
    expect(JSON.parse(await fs.readFile(indexPath, 'utf8'))).toEqual({
      version: 1,
      future: 3,
      servers: [{ ...entry(otherId), future: 8 }],
    });
  });

  it('refuses final invalid state without unlinking', async () => {
    const plan = await repository.prepareRemoval(serverId);
    await fs.writeFile(indexPath, 'damaged');
    await expect(repository.removePrepared(plan)).rejects.toBeInstanceOf(
      McpRemovalRefusedError,
    );
    expect(await fs.readFile(sourcePath(serverId), 'utf8')).toContain(
      'example.test',
    );
    expect(await fs.readFile(indexPath, 'utf8')).toBe('damaged');
  });

  it('rejects config-membership mismatch, but not index-owned binding differences', async () => {
    await fs.writeFile(
      indexPath,
      json({
        version: 1,
        servers: [{ ...entry(), accountConnectionId: 'account-id' }],
      }),
    );
    await expect(repository.prepareRemoval(serverId)).resolves.toMatchObject({
      configIds: [configId],
    });
    await fs.writeFile(
      indexPath,
      json({ version: 1, servers: [{ ...entry(), configs: [] }] }),
    );
    await expect(repository.prepareRemoval(serverId)).rejects.toMatchObject({
      code: 'identity_mismatch',
    });
  });

  it('keeps missing-definition retry after unlink succeeded but index publication failed', async () => {
    const plan = await repository.prepareRemoval(serverId);
    await expect(
      repository.removePrepared(plan, (step, run) =>
        step === 'indexUpdate' ? Promise.reject(new Error('disk full')) : run(),
      ),
    ).rejects.toThrow('disk full');
    const retry = await repository.prepareRemoval(serverId);
    expect(retry.configIds).toEqual([configId]);
    await repository.removePrepared(retry);
    expect(
      z
        .object({ servers: z.array(z.unknown()) })
        .parse(JSON.parse(await fs.readFile(indexPath, 'utf8'))).servers,
    ).toEqual([]);
  });

  it('both absent succeeds without creating an index, but any remaining definition refuses', async () => {
    await fs.unlink(indexPath);
    await fs.unlink(sourcePath(serverId));
    await repository.removePrepared(await repository.prepareRemoval(serverId));
    await expect(fs.stat(indexPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.writeFile(
      sourcePath(otherId),
      'unreadable or malformed is still a definition',
    );
    await expect(repository.prepareRemoval(serverId)).rejects.toMatchObject({
      code: 'index_missing',
    });
  });

  it('refuses replacement identity even if bytes match', async () => {
    const plan = await repository.prepareRemoval(serverId);
    await fs.rename(sourcePath(serverId), `${sourcePath(serverId)}.old`);
    await fs.writeFile(
      sourcePath(serverId),
      json({ version: 1, server: server() }),
    );
    await expect(repository.removePrepared(plan)).rejects.toMatchObject({
      code: 'state_changed',
    });
    expect(await fs.readFile(sourcePath(serverId), 'utf8')).toContain(
      'example.test',
    );
  });

  it('continues its queue after a refusal', async () => {
    await fs.writeFile(indexPath, '{');
    await expect(repository.prepareRemoval(serverId)).rejects.toThrow();
    await seed();
    await expect(repository.prepareRemoval(serverId)).resolves.toMatchObject({
      serverId,
    });
  });

  it('checks admission before all writer boundaries when configured', async () => {
    admitted.mockImplementation(() => {
      throw new Error('unadmitted');
    });
    await expect(repository.prepareRemoval(serverId)).rejects.toThrow(
      'unadmitted',
    );
    await expect(
      repository.save(serverId, () => ({ server: server(), entry: entry() })),
    ).rejects.toThrow('unadmitted');
    await expect(
      repository.backfill(
        () => true,
        () => ({ urlHost: 'example.test' }),
      ),
    ).rejects.toThrow('unadmitted');
    expect(await fs.readFile(sourcePath(serverId), 'utf8')).toContain(
      'example.test',
    );
  });
});

describe('evidence-preserving removal and restart replay', () => {
  it('requires reinspection if the shared-index approval scope changed', async () => {
    const inspected = await service.inspect({ serverId });
    await fs.writeFile(indexPath, '{');
    expect(
      await service.force({
        serverId,
        mode: 'preserve-evidence',
        inspectedState: inspected.inspectedState,
      }),
    ).toMatchObject({ status: 'refused', code: 'state_changed' });
    await expect(fs.stat(evidenceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(credentials).not.toHaveBeenCalled();
    expect(await fs.readFile(sourcePath(serverId), 'utf8')).toContain(
      'example.test',
    );
  });

  it('never publishes a schema-valid receipt larger than its restart reader accepts', async () => {
    const source = await host.source(serverId);
    if (source.kind !== 'file') throw new Error('Missing fixture');
    const evidence = new McpConfigRemovalEvidence(host);
    const receipt = await evidence.prepare({
      serverId,
      source: source.identity,
      configIds: Array.from(
        { length: 1024 },
        (_, i) => `${'a'.repeat(240)}${i.toString(16)}`,
      ),
    });
    expect(
      z.object({ configIds: z.null() }).parse(receipt).configIds,
    ).toBeNull();
    expect(await evidence.read(serverId, receipt.recoveryId)).toEqual(receipt);
  });
  it('an unreadable shared index remains byte-for-byte unchanged with unresolved custody', async () => {
    const before = await fs.readFile(indexPath);
    compose({}, 'index');
    const inspection = await service.inspect({ serverId });
    expect(inspection.index).toBe('unreadable');
    const outcome = await service.force({
      serverId,
      mode: 'preserve-evidence',
      inspectedState: inspection.inspectedState,
    });
    expect(outcome).toMatchObject({
      status: 'unresolved',
      custody: true,
      index: 'unresolved',
    });
    expect(await fs.readFile(indexPath)).toEqual(before);
    expect(published).not.toHaveBeenCalled();
  });

  it('completes an entirely absent device directory without manufacturing an index', async () => {
    await fs.rm(servers, { recursive: true });
    expect(await force()).toMatchObject({
      status: 'complete',
      index: 'complete',
    });
    await expect(fs.stat(indexPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('uses owner-scoped cleanup rather than persisting invalid config identities', async () => {
    const data = server();
    const config = data.configs.find((entry) => entry.id === configId);
    if (!config) throw new Error('missing fixture config');
    config.id = 'invalid/config';
    await fs.writeFile(
      sourcePath(serverId),
      json({ version: 1, server: data }),
    );
    const outcome = await force();
    expect(outcome.status).toBe('complete');
    expect(credentials).toHaveBeenCalledWith(serverId);
    const receipt: unknown = JSON.parse(
      await fs.readFile(
        join(evidenceRoot, outcome.recoveryId ?? '', 'receipt.json'),
        'utf8',
      ),
    );
    expect(
      z.object({ configIds: z.null() }).parse(receipt).configIds,
    ).toBeNull();
    expect(json(receipt)).not.toContain('invalid/config');
  });

  it('keeps the server lease but not the disk queue across credential cleanup', async () => {
    let release: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => undefined;
    const clearing = new Promise<void>((resolve) => {
      started = resolve;
    });
    credentials.mockImplementation(async () => {
      started();
      await pending;
    });
    const removal = force();
    await clearing;
    await repository.withServerMutation(otherId, () =>
      repository.save(otherId, () => ({
        server: server(otherId),
        entry: entry(otherId),
      })),
    );
    let sameIdRan = false;
    const sameId = repository.withServerMutation(serverId, () =>
      Promise.resolve().then(() => {
        sameIdRan = true;
      }),
    );
    await fs.stat(indexPath);
    expect(sameIdRan).toBe(false);
    release();
    expect(await removal).toMatchObject({ status: 'complete' });
    await sameId;
    expect(sameIdRan).toBe(true);
    const raw = z
      .object({ servers: z.array(z.unknown()) })
      .parse(JSON.parse(await fs.readFile(indexPath, 'utf8')));
    expect(raw.servers).toEqual([entry(otherId)]);
  });

  (process.platform === 'win32' ? it.skip : it)(
    'quarantines a real unreadable leaf without parsing or chmod repair',
    async () => {
      const original = 'unreadable secret bytes, not JSON';
      await fs.writeFile(sourcePath(serverId), original);
      await fs.chmod(sourcePath(serverId), 0);
      const inspected = await service.inspect({ serverId });
      expect(inspected.target).toBe('unreadable');
      const outcome = await service.force({
        serverId,
        mode: 'preserve-evidence',
        inspectedState: inspected.inspectedState,
      });
      expect(outcome.status).toBe('complete');
      const path = join(evidenceRoot, outcome.recoveryId ?? '', 'evidence');
      expect((await fs.lstat(path)).mode & 0o777).toBe(0);
      await fs.chmod(path, 0o600); // Test cleanup/readback only, never a repair step.
      expect(await fs.readFile(path, 'utf8')).toBe(original);
    },
  );

  it('moves original bytes, clears only the exact device credentials, preserves retained index data', async () => {
    const original = await fs.readFile(sourcePath(serverId));
    const outcome = await force();
    expect(outcome).toMatchObject({
      status: 'complete',
      custody: true,
      credentials: true,
      index: 'complete',
    });
    expect(
      await fs.readFile(
        join(evidenceRoot, outcome.recoveryId ?? '', 'evidence'),
      ),
    ).toEqual(original);
    expect(credentials).toHaveBeenCalledWith(serverId);
    expect(published).toHaveBeenCalledWith(serverId);
  });

  it.each(['{', json({ version: 50 })])(
    'quarantines with unresolved index unchanged (%s)',
    async (index) => {
      await fs.writeFile(indexPath, index);
      const outcome = await force();
      expect(outcome).toMatchObject({
        status: 'unresolved',
        custody: true,
        index: 'unresolved',
      });
      expect(await fs.readFile(indexPath, 'utf8')).toBe(index);
      expect(published).not.toHaveBeenCalled();
      expect(
        await fs.readFile(
          join(evidenceRoot, outcome.recoveryId ?? '', 'evidence'),
          'utf8',
        ),
      ).toContain('example.test');
    },
  );

  it('an absent index completes only without surviving definitions; it never manufactures an index', async () => {
    await fs.unlink(indexPath);
    await fs.writeFile(
      sourcePath(otherId),
      json({ version: 1, server: server(otherId) }),
    );
    const outcome = await force();
    expect(outcome.status).toBe('unresolved');
    await expect(fs.stat(indexPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.unlink(sourcePath(otherId));
    const retry = await service.force({
      serverId,
      mode: 'preserve-evidence',
      recoveryId: outcome.recoveryId,
    });
    expect(retry.status).toBe('complete');
    await expect(fs.stat(indexPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses authorization before creating receipts or moving evidence', async () => {
    authorized.mockResolvedValue(false);
    expect(await force()).toMatchObject({
      status: 'refused',
      code: 'authorization_required',
    });
    await expect(fs.stat(evidenceRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(credentials).not.toHaveBeenCalled();
    expect(await fs.readFile(sourcePath(serverId), 'utf8')).toContain(
      'example.test',
    );
  });

  it('an unavailable approval fails closed', async () => {
    authorized.mockRejectedValue(new Error('approval unavailable'));
    expect(await force()).toMatchObject({
      status: 'refused',
      code: 'authorization_required',
    });
    expect(credentials).not.toHaveBeenCalled();
  });

  it('rejects stale inspection without adopting a same-ID replacement', async () => {
    const inspected = await service.inspect({ serverId });
    await fs.rename(sourcePath(serverId), `${sourcePath(serverId)}.old`);
    await fs.writeFile(
      sourcePath(serverId),
      json({ version: 1, server: server() }),
    );
    expect(
      await service.force({
        serverId,
        mode: 'preserve-evidence',
        inspectedState: inspected.inspectedState,
      }),
    ).toMatchObject({ status: 'refused', code: 'state_changed' });
    expect(credentials).not.toHaveBeenCalled();
  });

  it('bounded, secret-free inspection never exposes raw documents or hashes', async () => {
    await fs.writeFile(sourcePath(serverId), '{secret /private/path');
    const inspected = await service.inspect({ serverId });
    expect(inspected).toMatchObject({
      serverId,
      target: 'malformed',
      scope: 'preserve-evidence',
    });
    expect(json(inspected)).not.toMatch(
      /secret|private|Digest|Identity|configIds/,
    );
    expect(
      ForceMcpRemovalRequestSchema.safeParse({
        serverId: 'account:123',
        mode: 'preserve-evidence',
        inspectedState: inspected.inspectedState,
      }).success,
    ).toBe(false);
    expect(
      ForceMcpRemovalRequestSchema.safeParse({
        serverId,
        mode: 'preserve-evidence',
        inspectedState: inspected.inspectedState,
        recoveryId: inspected.inspectedState,
      }).success,
    ).toBe(false);
    expect(
      ForceMcpRemovalRequestSchema.safeParse({
        serverId,
        mode: 'preserve-evidence',
        path: '/private/path',
        inspectedState: inspected.inspectedState,
      }).success,
    ).toBe(false);
  });

  it('rename failure never falls back to unlink or credential cleanup', async () => {
    compose({
      moveToEvidence: () =>
        Promise.resolve().then(() => {
          throw unreadable();
        }),
    });
    expect(await force()).toMatchObject({
      status: 'unknown',
      code: 'custody_failed',
    });
    expect(await fs.readFile(sourcePath(serverId), 'utf8')).toContain(
      'example.test',
    );
    expect(credentials).not.toHaveBeenCalled();
  });

  it('recovers a crash between rename and receipt advancement without losing evidence', async () => {
    const flush = jest.fn(() =>
      Promise.resolve().then(() => {
        throw new Error('crash after rename');
      }),
    );
    compose({ flushCustody: flush });
    const first = await force();
    expect(first).toMatchObject({ status: 'unknown', custody: false });
    expect(credentials).not.toHaveBeenCalled();
    await expect(fs.stat(sourcePath(serverId))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    compose(); // A new repository has no in-memory inspected-state tokens.
    const inspection = await service.inspect({ serverId });
    expect(inspection.recoveries).toEqual([
      expect.objectContaining({ recoveryId: first.recoveryId, custody: false }),
    ]);
    const retry = await service.force({
      serverId,
      mode: 'preserve-evidence',
      recoveryId: first.recoveryId,
    });
    expect(retry).toMatchObject({
      status: 'complete',
      recoveryId: first.recoveryId,
    });
  });

  it('custody receipt flush failure is uncertain, with evidence and retry id retained', async () => {
    const actual = host;
    compose({
      writeReceipt: async (receipt, exclusive) => {
        await actual.writeReceipt(receipt, exclusive);
        if (!exclusive) throw new Error('installed, unconfirmed');
      },
    });
    const first = await force();
    expect(first.status).toBe('unknown');
    expect(credentials).not.toHaveBeenCalled();
    expect(
      await fs.readFile(
        join(evidenceRoot, first.recoveryId ?? '', 'evidence'),
        'utf8',
      ),
    ).toContain('example.test');
    compose();
    expect(
      await service.force({
        serverId,
        mode: 'preserve-evidence',
        recoveryId: first.recoveryId,
      }),
    ).toMatchObject({ status: 'complete' });
  });

  it('credentials failure retains custody and can retry after restart', async () => {
    credentials.mockRejectedValueOnce(unreadable());
    const first = await force();
    expect(first.recoveryId).toEqual(expect.any(String));
    expect(first).toMatchObject({
      status: 'unknown',
      custody: true,
      credentials: false,
      code: 'credentials_failed',
    });
    compose();
    expect(
      await service.force({
        serverId,
        mode: 'preserve-evidence',
        recoveryId: first.recoveryId,
      }),
    ).toMatchObject({ status: 'complete' });
  });

  it('a replacement created after custody prevents replay and later reconciliation', async () => {
    credentials.mockRejectedValueOnce(unreadable());
    const first = await force();
    await seed();
    const replacement = await fs.readFile(sourcePath(serverId));
    compose();
    expect(
      await service.force({
        serverId,
        mode: 'preserve-evidence',
        recoveryId: first.recoveryId,
      }),
    ).not.toMatchObject({ status: 'complete' });
    expect(await fs.readFile(sourcePath(serverId))).toEqual(replacement);
    expect(credentials).toHaveBeenCalledTimes(1);
  });

  it('evidence collisions are preserved and never overwritten', async () => {
    const inspected = await service.inspect({ serverId });
    const receipt = await repository.prepareForcedRemoval(
      serverId,
      inspected.inspectedState,
    );
    await fs.writeFile(
      join(evidenceRoot, receipt.recoveryId, 'evidence'),
      'other evidence',
    );
    await expect(
      repository.takeRemovalCustody(serverId, receipt.recoveryId),
    ).rejects.toMatchObject({ code: 'evidence_conflict' });
    expect(
      await fs.readFile(
        join(evidenceRoot, receipt.recoveryId, 'evidence'),
        'utf8',
      ),
    ).toBe('other evidence');
    expect(await fs.readFile(sourcePath(serverId), 'utf8')).toContain(
      'example.test',
    );
  });

  it('receipt prepare failure never moves the target and returns a recovery id', async () => {
    compose({
      writeReceipt: () =>
        Promise.resolve().then(() => {
          throw new Error('disk full');
        }),
    });
    const first = await force();
    expect(first.recoveryId).toEqual(expect.any(String));
    expect(first).toMatchObject({
      status: 'unknown',
      custody: false,
    });
    expect(await fs.readFile(sourcePath(serverId), 'utf8')).toContain(
      'example.test',
    );
    compose();
    expect((await service.inspect({ serverId })).recoveries).toEqual([]);
  });

  it('does not reuse an inspected-state token after an unconfirmed prepare', async () => {
    const actual = host;
    compose({
      writeReceipt: async (receipt, exclusive) => {
        await actual.writeReceipt(receipt, exclusive);
        throw new Error('flush outcome unknown');
      },
    });
    const inspected = await service.inspect({ serverId });
    const request = {
      serverId,
      mode: 'preserve-evidence',
      inspectedState: inspected.inspectedState,
    };
    const first = await service.force(request);
    expect(first.status).toBe('unknown');
    expect(await service.force(request)).toMatchObject({
      status: 'refused',
      code: 'state_changed',
    });
    expect((await fs.readdir(evidenceRoot)).length).toBe(1);
  });

  it('a damaged receipt is refused without raw diagnostic exposure', async () => {
    const inspected = await service.inspect({ serverId });
    const receipt = await repository.prepareForcedRemoval(
      serverId,
      inspected.inspectedState,
    );
    await fs.writeFile(
      join(evidenceRoot, receipt.recoveryId, 'receipt.json'),
      '{"secret":"token"',
    );
    await expect(
      new McpConfigRemovalEvidence(host).read(serverId, receipt.recoveryId),
    ).rejects.toMatchObject({
      code: 'receipt_unusable',
    });
    await expect(
      new McpConfigRemovalEvidence(host).read(serverId, receipt.recoveryId),
    ).rejects.not.toThrow('token');
  });

  it('index publication survives notification failures without replaying removal', async () => {
    published.mockRejectedValue(new Error('refresh failed'));
    expect(await force()).toMatchObject({ status: 'complete' });
  });

  it('unexpected leaves cannot be forced', async () => {
    await fs.unlink(sourcePath(serverId));
    await fs.mkdir(sourcePath(serverId));
    const inspection = await service.inspect({ serverId });
    expect(inspection).toMatchObject({
      target: 'unexpected',
      scope: 'unavailable',
    });
    expect(
      await service.force({
        serverId,
        mode: 'preserve-evidence',
        inspectedState: inspection.inspectedState,
      }),
    ).toMatchObject({ status: 'refused' });
    expect(credentials).not.toHaveBeenCalled();
  });

  it('caps restart scanning rather than pretending a truncated inventory is complete', async () => {
    compose({
      listOperations: () =>
        Promise.resolve(
          Array.from(
            { length: 129 },
            () => '00000000-0000-4000-8000-000000000000',
          ),
        ),
    });
    await expect(repository.inspectRemoval(serverId)).rejects.toMatchObject({
      code: 'receipt_limit',
    });
    await expect(service.inspect({ serverId })).rejects.toMatchObject({
      code: 'inspection_unavailable',
    });
  });
});

describe('durable uninstall pointer and reconciliation fencing', () => {
  it.each(['prepared', 'custody', 'complete'] as const)(
    'does not bind a %s receipt to a recreated same-ID uninstall',
    async (stage) => {
      const inspected = await service.inspect({ serverId });
      const receipt = await repository.prepareForcedRemoval(
        serverId,
        inspected.inspectedState,
      );
      if (stage === 'complete') {
        expect(
          await service.force({
            serverId,
            mode: 'preserve-evidence',
            recoveryId: receipt.recoveryId,
          }),
        ).toMatchObject({ status: 'complete' });
        credentials.mockClear();
        published.mockClear();
      } else if (stage === 'custody')
        await repository.takeRemovalCustody(serverId, receipt.recoveryId);
      else await fs.rename(sourcePath(serverId), join(root, 'original-server'));
      await seed();
      const replacement = await fs.readFile(sourcePath(serverId));
      const beforeIndex = await fs.readFile(indexPath);
      let recoveryPointer: string | undefined;
      const recorded = jest.fn((_id: string, recoveryId: string) =>
        Promise.resolve().then(() => {
          if (recoveryPointer && recoveryPointer !== recoveryId)
            throw new Error('Recovery identity changed');
          recoveryPointer = recoveryId;
        }),
      );
      service = new McpConfigRemovalService({
        repository,
        authorizeForce: (): Promise<boolean> => Promise.resolve(true),
        clearServerCredentials: credentials,
        clearConfigCredentials: configCredentials,
        removed: published,
        recordRecovery: recorded,
      });
      const stale = await service.force({
        serverId,
        mode: 'preserve-evidence',
        recoveryId: receipt.recoveryId,
      });
      expect(stale).toMatchObject({ code: 'state_changed' });
      expect(recorded).not.toHaveBeenCalled();
      expect(recoveryPointer).toBeUndefined();
      expect(credentials).not.toHaveBeenCalled();
      expect(published).not.toHaveBeenCalled();
      expect(await fs.readFile(sourcePath(serverId))).toEqual(replacement);
      expect(await fs.readFile(indexPath)).toEqual(beforeIndex);
      const fresh = await force();
      if (stage === 'complete') {
        expect(fresh.status).toBe('complete');
        expect(fresh.recoveryId).not.toBe(receipt.recoveryId);
        expect(recoveryPointer).toBe(fresh.recoveryId);
      } else {
        expect(fresh).toMatchObject({
          status: 'refused',
          code: 'previous_removal_pending',
        });
        expect(recorded).not.toHaveBeenCalled();
        expect(credentials).not.toHaveBeenCalled();
        expect(published).not.toHaveBeenCalled();
        expect(await fs.readFile(sourcePath(serverId))).toEqual(replacement);
        expect(await fs.readFile(indexPath)).toEqual(beforeIndex);
      }
    },
  );

  it('persists the exact receipt pointer before custody or credentials', async () => {
    const recorded = jest.fn(
      async (
        id: string,
        recoveryId: string,
        source: McpRemovalLeafIdentity | null,
      ) => {
        expect(id).toBe(serverId);
        expect(source?.device).toEqual(expect.any(String));
        expect(
          (await repository.readRemovalReceipt(id, recoveryId)).custody,
        ).toBe(false);
        expect(await fs.readFile(sourcePath(id), 'utf8')).toContain(
          'example.test',
        );
        expect(credentials).not.toHaveBeenCalled();
      },
    );
    service = new McpConfigRemovalService({
      repository,
      authorizeForce: (): Promise<boolean> => Promise.resolve(true),
      clearServerCredentials: credentials,
      clearConfigCredentials: configCredentials,
      removed: published,
      recordRecovery: recorded,
    });
    const result = await force();
    expect(result.status).toBe('complete');
    expect(recorded).toHaveBeenCalledTimes(1);
  });

  it('a failed pointer write leaves source, index and credentials untouched with a discoverable receipt', async () => {
    const before = await fs.readFile(indexPath);
    service = new McpConfigRemovalService({
      repository,
      authorizeForce: (): Promise<boolean> => Promise.resolve(true),
      clearServerCredentials: credentials,
      clearConfigCredentials: configCredentials,
      removed: published,
      recordRecovery: (): Promise<void> =>
        Promise.resolve().then((): never => {
          throw unreadable();
        }),
    });
    expect(await force()).toMatchObject({ status: 'unknown', custody: false });
    expect(await fs.readFile(sourcePath(serverId), 'utf8')).toContain(
      'example.test',
    );
    expect(await fs.readFile(indexPath)).toEqual(before);
    expect(credentials).not.toHaveBeenCalled();
    expect((await service.inspect({ serverId })).recoveries).toHaveLength(1);
  });

  it('fences same-ID recreation before uninstall reference pruning', async () => {
    const result = await force();
    if (!result.recoveryId) throw new Error('Expected durable receipt');
    const prune = jest.fn(() => Promise.resolve(undefined));
    await fs.writeFile(
      sourcePath(serverId),
      json({ version: 1, server: server() }),
    );
    await expect(
      repository.reconcileRemoved(serverId, result.recoveryId, prune),
    ).rejects.toBeDefined();
    expect(prune).not.toHaveBeenCalled();
  });

  it('holds the server lease but not the disk queue while pruning saved references', async () => {
    const result = await force();
    if (!result.recoveryId) throw new Error('Expected durable receipt');
    let replacementStarted = false;
    let replacement: Promise<void> | undefined;
    await repository.reconcileRemoved(serverId, result.recoveryId, async () => {
      replacement = repository.withServerMutation(serverId, () =>
        Promise.resolve().then(() => {
          replacementStarted = true;
        }),
      );
      // A short unrelated read can still enter the disk queue.
      await repository.readServerForMutation(otherId);
      expect(replacementStarted).toBe(false);
    });
    await replacement;
    expect(replacementStarted).toBe(true);
  });
});

describe('current-owner admission policy (not an ownership transfer)', () => {
  const rows = (): StorageOwnershipRow[] => [
    {
      id: 'mcp_server_configs',
      transitionOwner: 'legacy',
      currentWriters: ['electron_main'],
      schemaVersion: 1,
      backupPolicy: 'none',
      admittedWriters: [
        'main/mcp/config-repository',
        'main/mcp/config-removal-disk',
      ],
    },
    {
      id: 'mcp_servers_index',
      transitionOwner: 'legacy',
      currentWriters: ['electron_main'],
      schemaVersion: 1,
      backupPolicy: 'none',
      admittedWriters: ['main/mcp/config-repository'],
    },
    {
      id: 'mcp_removal_evidence',
      transitionOwner: 'legacy',
      currentWriters: ['electron_main'],
      schemaVersion: 1,
      backupPolicy: 'none',
      admittedWriters: ['main/mcp/config-removal-disk'],
    },
  ];
  it('admits only the existing main principal and actual physical writer modules', () => {
    expect(() => assertMcpConfigAdmission(rows())).not.toThrow();
    expect(() => assertMcpRemovalEvidenceAdmission(rows())).not.toThrow();
    for (const principal of [
      'daemon',
      'desktop_cli',
      'renderer',
    ] satisfies StorageWriterPrincipal[])
      expect(() => assertMcpConfigAdmission(rows(), principal)).toThrow();
  });
  it.each(['daemon', 'offline'] as const)(
    'refuses %s ownership before effects',
    (owner) => {
      expect(() =>
        assertMcpConfigAdmission(
          rows().map((row) => ({ ...row, transitionOwner: owner })),
        ),
      ).toThrow();
      expect(() =>
        assertMcpRemovalEvidenceAdmission(
          rows().map((row) => ({ ...row, transitionOwner: owner })),
        ),
      ).toThrow();
    },
  );
  it('refuses unknown rows and unadmitted modules', () => {
    expect(() => assertMcpConfigAdmission([])).toThrow();
    expect(() =>
      assertMcpRemovalEvidenceAdmission(
        rows().filter((row) => row.id !== 'mcp_removal_evidence'),
      ),
    ).toThrow();
    expect(() =>
      assertMcpConfigAdmission(
        rows().map((row) => ({ ...row, admittedWriters: ['another-module'] })),
      ),
    ).toThrow();
  });
});

describe('mcp-servers:save-server accepted curated identity policy', () => {
  async function currentCurated(key: string, extra = true): Promise<void> {
    const data = server();
    await fs.writeFile(
      sourcePath(serverId),
      json({
        version: 1,
        server: {
          ...data,
          definition: {
            ...data.definition,
            curated: {
              key,
              ...(extra ? { extension: { important: true } } : {}),
            },
          },
        },
      }),
    );
  }
  const save = (key?: string): Promise<unknown> =>
    repository.save(serverId, () => ({
      entry: entry(),
      server: {
        ...server(),
        definition: {
          ...server().definition,
          ...(key === undefined ? {} : { curated: { key } }),
        },
      },
    }));

  it('preserves unknown fields for padded, normalized-equivalent keys', async () => {
    await currentCurated(' catalog ');
    await save('catalog');
    const stored = z
      .object({
        server: z.object({ definition: z.object({ curated: z.unknown() }) }),
      })
      .parse(JSON.parse(await fs.readFile(sourcePath(serverId), 'utf8')));
    expect(stored.server.definition.curated).toEqual({
      key: 'catalog',
      extension: { important: true },
    });
  });

  it.each(['replacement', undefined])(
    'refuses lossy changed/removed keys %s before either file write',
    async (key) => {
      await currentCurated('catalog');
      const before = await fs.readFile(sourcePath(serverId));
      const index = await fs.readFile(indexPath);
      await expect(save(key)).rejects.toBeInstanceOf(McpCuratedTransitionError);
      expect(await fs.readFile(sourcePath(serverId))).toEqual(before);
      expect(await fs.readFile(indexPath)).toEqual(index);
    },
  );

  it('permits replacement without unknown curated fields', async () => {
    await currentCurated('catalog', false);
    await expect(save('replacement')).resolves.toBeDefined();
  });
});

describe('device uninstall recovery and preference compatibility', () => {
  // Several tests load the real `ipc/mcp-servers` graph in an isolated module
  // registry. The first load also compiles that graph (about 2 s warm and 6 s
  // on a cold transform cache), which pushed the first such test past its 5 s
  // budget on loaded CI runners. Compile it once here, under its own budget.
  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.dontMock('../../ipc/mcp-servers');
      await import('../../ipc/mcp-servers');
    });
  }, 60_000);

  const recoveryId = '00000000-0000-4000-8000-000000000001';
  const target = { kind: 'mcp-server', serverId } as const;
  const refs = [{ kind: 'mcp-config', serverId, configId }] as const;
  const legacy = { target, refs: [...refs] };
  const recovering = {
    ...legacy,
    mcpRemoval: { version: 1, recoveryId },
  } as const;
  const ordinaryRecovery = {
    ...legacy,
    mcpRemoval: {
      version: 2 as const,
      source: {
        device: '1',
        inode: '2',
        birth: '3',
        modified: '4',
        size: '5',
      },
    },
  };

  it('retains old intents and the new opaque receipt pointer after restart normalization', () => {
    expect(
      normalizePendingInstalledItemUninstalls(
        JSON.parse(json([legacy, recovering, ordinaryRecovery])),
      ),
    ).toEqual([legacy, recovering, ordinaryRecovery]);
    const normalized = normalizePendingInstalledItemUninstalls([recovering]);
    expect(
      normalizePendingInstalledItemUninstalls(JSON.parse(json(normalized))),
    ).toEqual([recovering]);
  });

  it('retains installed-item uninstall scope provenance after restart normalization', () => {
    const scoped = {
      target: {
        kind: 'collection' as const,
        collectionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      },
      refs: [
        {
          kind: 'collection' as const,
          collectionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        },
      ],
      context: { kind: 'personal' as const },
    };

    expect(
      normalizePendingInstalledItemUninstalls(JSON.parse(json([scoped]))),
    ).toEqual([scoped]);
  });

  it('resumes only the host-scoped receipt and preserves another scope', async () => {
    const personal = { kind: 'personal' as const };
    const organization = {
      kind: 'organization' as const,
      organizationId: '11111111-1111-4111-8111-111111111111',
    };
    const personalReceipt = { ...legacy, context: personal };
    const organizationReceipt = { ...legacy, context: organization };
    const state = setup(personalReceipt);
    state.port.hostScope = (): WorkspaceContext => organization;
    await state.port.updatePreferences(() => ({
      pendingInstalledItemUninstalls: [personalReceipt, organizationReceipt],
    }));

    await expect(
      createInstalledItemStatusService(state.port).uninstall({ target }),
    ).resolves.toMatchObject({ removed: [target] });
    expect(state.events.slice(0, 2)).toEqual(['prune', 'inventory']);
    expect(state.preferences().pendingInstalledItemUninstalls).toEqual([
      personalReceipt,
    ]);
  });

  it('does not let a foreign-scope receipt fall through to ordinary device deletion', async () => {
    const personal = { kind: 'personal' as const };
    const organization = {
      kind: 'organization' as const,
      organizationId: '11111111-1111-4111-8111-111111111111',
    };
    const personalReceipt = { ...legacy, context: personal };
    const state = setup(personalReceipt);
    state.port.list = jest.fn(() =>
      Promise.resolve([
        {
          ref: refs[0],
          enabled: true,
          removable: true,
        },
      ]),
    );

    const outcome = await createInstalledItemStatusService(
      state.port,
    ).uninstall({ target, context: organization });

    expect(outcome.removed).toEqual([]);
    expect(outcome.errors).toContainEqual(
      expect.objectContaining({ target, code: 'uninstall_incomplete' }),
    );
    expect(state.port.removeDeviceServer).not.toHaveBeenCalled();
    expect(state.port.prune).not.toHaveBeenCalled();
    expect(state.preferences().pendingInstalledItemUninstalls).toEqual([
      personalReceipt,
    ]);
  });

  it('never ordinary-deletes a recreated server through a legacy receipt', async () => {
    const state = setup();
    state.port.confirmDeviceServerAbsent = jest.fn(() =>
      Promise.resolve(false),
    );

    const outcome = await createInstalledItemStatusService(
      state.port,
    ).uninstall({ target });

    expect(outcome.removed).toEqual([]);
    expect(outcome.errors).toContainEqual(
      expect.objectContaining({ target, code: 'uninstall_incomplete' }),
    );
    expect(state.port.removeDeviceServer).not.toHaveBeenCalled();
    expect(state.port.prune).not.toHaveBeenCalled();
    expect(state.preferences().pendingInstalledItemUninstalls).toEqual([
      legacy,
    ]);
  });

  it('shows a contextless receipt only when its target is in the authorized scoped inventory', async () => {
    const state = setup();
    state.port.list = jest.fn(() =>
      Promise.resolve([
        {
          ref: refs[0],
          enabled: true,
          removable: true,
        },
      ]),
    );

    const snapshot = await createInstalledItemStatusService(
      state.port,
    ).listStatus({ kind: 'personal' });

    expect(snapshot.items).toContainEqual(
      expect.objectContaining({
        target,
        notices: [expect.objectContaining({ code: 'partial_removal' })],
      }),
    );
  });

  it.each([
    {
      target: {
        kind: 'plugin' as const,
        marketplaceId: 'marketplace',
        pluginName: 'plugin',
      },
    },
    {
      target: {
        kind: 'skill' as const,
        sourceId: 'github:owner/repo',
        skillName: 'skill',
      },
    },
    {
      target: {
        kind: 'collection' as const,
        collectionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      },
    },
  ])(
    'claims one authority-verified contextless $target.kind receipt and cleans only that receipt',
    async ({ target: itemTarget }) => {
      const personal = { kind: 'personal' as const };
      const receipt = { target: itemTarget, refs: [itemTarget] };
      let preferences: PreferencesData = {
        ...DEFAULT_PREFERENCES,
        pendingInstalledItemUninstalls: [receipt],
      };
      const record = {
        ref: itemTarget,
        enabled: true,
        removable: true,
      };
      const remove = jest.fn(() => Promise.resolve());
      const prune = jest.fn(() => Promise.resolve());
      const port: InstalledItemStatusPort = {
        hostScope: () => personal,
        readPreferences: () => Promise.resolve(preferences),
        updatePreferences: async (update) => {
          preferences = { ...preferences, ...(await update(preferences)) };
          return preferences;
        },
        scopeSelections: () =>
          Promise.resolve({ collectionIds: [], skillRefs: [], pluginRefs: [] }),
        list: () => Promise.resolve([record]),
        canonical: (ref) => Promise.resolve(ref),
        serialize: <T>(operation: () => Promise<T>): Promise<T> => operation(),
        setClaudeEnabled: () => Promise.resolve(),
        parkCodex: () => Promise.resolve(),
        restoreCodex: () => Promise.resolve(),
        setMcpEnabled: () => Promise.resolve(),
        remove,
        removeDeviceServer: () => Promise.resolve(),
        prune,
        publish: () => Promise.resolve(),
      };

      const outcome = await createInstalledItemStatusService(port).uninstall({
        target: itemTarget,
        context: personal,
      });

      expect(outcome.removed).toEqual([itemTarget]);
      expect(remove).toHaveBeenCalledWith(record, personal, undefined);
      expect(prune).toHaveBeenCalledWith(
        [itemTarget],
        itemTarget,
        undefined,
        personal,
      );
      expect(preferences.pendingInstalledItemUninstalls).toEqual([]);
    },
  );

  it('recovers an absent contextless receipt only through explicit scoped absence authorization', async () => {
    const personal = { kind: 'personal' as const };
    const collectionTarget = {
      kind: 'collection' as const,
      collectionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    };
    const receipt = { target: collectionTarget, refs: [collectionTarget] };
    let preferences: PreferencesData = {
      ...DEFAULT_PREFERENCES,
      pendingInstalledItemUninstalls: [receipt],
    };
    const assertAbsent = jest.fn(() => Promise.resolve());
    const remove = jest.fn(() => Promise.resolve());
    const prune = jest.fn(() => Promise.resolve());
    const port: InstalledItemStatusPort = {
      hostScope: () => personal,
      readPreferences: () => Promise.resolve(preferences),
      updatePreferences: async (update) => {
        preferences = { ...preferences, ...(await update(preferences)) };
        return preferences;
      },
      scopeSelections: () =>
        Promise.resolve({ collectionIds: [], skillRefs: [], pluginRefs: [] }),
      list: () => Promise.resolve([]),
      canonical: (ref) => Promise.resolve(ref),
      serialize: <T>(operation: () => Promise<T>): Promise<T> => operation(),
      setClaudeEnabled: () => Promise.resolve(),
      parkCodex: () => Promise.resolve(),
      restoreCodex: () => Promise.resolve(),
      setMcpEnabled: () => Promise.resolve(),
      remove,
      removeDeviceServer: () => Promise.resolve(),
      assertAbsent,
      prune,
      publish: () => Promise.resolve(),
    };

    const outcome = await createInstalledItemStatusService(port).uninstall({
      target: collectionTarget,
      context: personal,
    });

    expect(outcome.removed).toEqual([collectionTarget]);
    expect(assertAbsent).toHaveBeenCalledWith(collectionTarget, personal);
    expect(remove).not.toHaveBeenCalled();
    expect(preferences.pendingInstalledItemUninstalls).toEqual([]);
  });

  it('does not let a foreign-scope non-device receipt authorize local removal', async () => {
    const personal = { kind: 'personal' as const };
    const organization = {
      kind: 'organization' as const,
      organizationId: '11111111-1111-4111-8111-111111111111',
    };
    const collectionTarget = {
      kind: 'collection' as const,
      collectionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    };
    const receipt = {
      target: collectionTarget,
      refs: [collectionTarget],
      context: organization,
    };
    let preferences: PreferencesData = {
      ...DEFAULT_PREFERENCES,
      pendingInstalledItemUninstalls: [receipt],
    };
    const record = {
      ref: collectionTarget,
      enabled: true,
      removable: true,
    };
    const remove = jest.fn(() => Promise.resolve());
    const port: InstalledItemStatusPort = {
      hostScope: () => personal,
      readPreferences: () => Promise.resolve(preferences),
      updatePreferences: async (update) => {
        preferences = { ...preferences, ...(await update(preferences)) };
        return preferences;
      },
      scopeSelections: () =>
        Promise.resolve({ collectionIds: [], skillRefs: [], pluginRefs: [] }),
      list: () => Promise.resolve([record]),
      canonical: (ref) => Promise.resolve(ref),
      serialize: <T>(operation: () => Promise<T>): Promise<T> => operation(),
      setClaudeEnabled: () => Promise.resolve(),
      parkCodex: () => Promise.resolve(),
      restoreCodex: () => Promise.resolve(),
      setMcpEnabled: () => Promise.resolve(),
      remove,
      removeDeviceServer: () => Promise.resolve(),
      prune: () => Promise.resolve(),
      publish: () => Promise.resolve(),
    };

    const outcome = await createInstalledItemStatusService(port).uninstall({
      target: collectionTarget,
      context: personal,
    });

    expect(outcome.removed).toEqual([]);
    expect(outcome.errors).toContainEqual(
      expect.objectContaining({
        target: collectionTarget,
        code: 'uninstall_incomplete',
      }),
    );
    expect(remove).not.toHaveBeenCalled();
    expect(preferences.pendingInstalledItemUninstalls).toEqual([receipt]);
  });

  it('refuses future recovery versions, foreign scopes and unrelated saved refs', () => {
    expect(
      normalizePendingInstalledItemUninstalls([
        { ...recovering, mcpRemoval: { version: 3, recoveryId } },
        { ...recovering, target: { kind: 'account-mcp', connectionId: 'a1' } },
        {
          ...recovering,
          target: { kind: 'mcp-server', serverId: 'account:a1' },
        },
        {
          ...recovering,
          refs: [{ kind: 'mcp-config', serverId: otherId, configId }],
        },
        {
          ...recovering,
          refs: [{ kind: 'skill', sourceId: 'a1', skillName: 'test' }],
        },
        {
          ...recovering,
          mcpRemoval: { version: 1, recoveryId, path: '/private/path' },
        },
      ]),
    ).toEqual([]);
  });

  function setup(
    intent: NonNullable<
      PreferencesData['pendingInstalledItemUninstalls']
    >[number] = legacy,
  ): {
    port: InstalledItemStatusPort;
    preferences: () => PreferencesData;
    events: string[];
  } {
    let preferences: PreferencesData = {
      ...DEFAULT_PREFERENCES,
      pendingInstalledItemUninstalls: [intent],
    };
    const events: string[] = [];
    const unexpected = (): Promise<never> =>
      Promise.resolve().then((): never => {
        throw new Error('Unrelated operation');
      });
    const port: InstalledItemStatusPort = {
      scopeSelections: () =>
        Promise.resolve({ collectionIds: [], skillRefs: [], pluginRefs: [] }),
      readPreferences: () => Promise.resolve(preferences),
      updatePreferences: async (update) => {
        preferences = { ...preferences, ...(await update(preferences)) };
        return preferences;
      },
      list: jest.fn(() =>
        Promise.resolve().then(() => {
          events.push('inventory');
          throw new Error('Plugin catalog unavailable');
        }),
      ),
      canonical: unexpected,
      serialize: <T>(operation: () => Promise<T>): Promise<T> =>
        Promise.resolve(operation()),
      setClaudeEnabled: unexpected,
      parkCodex: unexpected,
      restoreCodex: unexpected,
      setMcpEnabled: unexpected,
      remove: jest.fn(unexpected),
      removeDeviceServer: jest.fn(() =>
        Promise.resolve().then(() => {
          events.push('remove');
        }),
      ),
      confirmDeviceServerAbsent: () => Promise.resolve(true),
      reconcileDeviceRemoval: <T>(
        _serverId: string,
        _recovery: unknown,
        run: () => Promise<T>,
      ): Promise<T> => Promise.resolve(run()),
      prune: jest.fn(() =>
        Promise.resolve().then(() => {
          events.push('prune');
        }),
      ),
      publish: () => Promise.resolve(undefined),
    };
    return { port, preferences: () => preferences, events };
  }

  it('passes current authority into the device config writer', async () => {
    const state = setup();
    await state.port.updatePreferences(() => ({
      pendingInstalledItemUninstalls: [],
    }));
    state.port.list = jest.fn(() =>
      Promise.resolve([{ ref: refs[0], enabled: true, removable: true }]),
    );
    state.port.canonical = (ref): Promise<InstalledItemRef> =>
      Promise.resolve(ref);
    let current = true;
    let writes = 0;
    const admission = {
      validateCurrent: jest.fn(() =>
        current
          ? Promise.resolve()
          : Promise.reject(new Error('workspace authority changed')),
      ),
    };
    state.port.setMcpEnabled = jest.fn(
      async (_ref, _enabled, validateCurrent) => {
        current = false;
        await validateCurrent?.();
        writes += 1;
      },
    );

    const outcome = await createInstalledItemStatusService(
      state.port,
    ).setStatus({ target: refs[0], status: 'disabled' }, admission);

    expect(outcome.errors).toContainEqual(
      expect.objectContaining({ code: 'transition_failed' }),
    );
    expect(writes).toBe(0);
    expect(state.port.setMcpEnabled).toHaveBeenCalledWith(
      refs[0],
      false,
      admission.validateCurrent,
    );
  });

  it('persists ordinary incarnation identity before a credential failure and resumes it', async () => {
    const state = setup();
    await state.port.updatePreferences(() => ({
      pendingInstalledItemUninstalls: [],
    }));
    state.port.list = jest.fn(() => Promise.resolve([]));
    const source = {
      device: '1',
      inode: '2',
      birth: '3',
      modified: '4',
      size: '5',
    };
    const removeDeviceServer = jest
      .fn<Promise<void>, [string, McpOrdinaryRemovalOptions?]>()
      .mockImplementationOnce(async (_id, options) => {
        expect(state.preferences().pendingInstalledItemUninstalls).toEqual([]);
        await options?.recordRecovery?.(source);
        expect(state.preferences().pendingInstalledItemUninstalls).toEqual([
          {
            target,
            refs: [],
            mcpRemoval: { version: 2, source },
          },
        ]);
        throw new McpOrdinaryRemovalError(
          'tokenClear',
          'unknown',
          'credentials_failed',
        );
      })
      .mockImplementationOnce((_id, options) => {
        expect(options?.expectedSource).toEqual(source);
        return Promise.resolve();
      });
    state.port.removeDeviceServer = removeDeviceServer;

    const service = createInstalledItemStatusService(state.port);
    await expect(service.uninstall({ target })).resolves.toMatchObject({
      removed: [],
      errors: [expect.objectContaining({ code: 'uninstall_incomplete' })],
    });
    expect(state.preferences().pendingInstalledItemUninstalls).toEqual([
      {
        target,
        refs: [],
        mcpRemoval: { version: 2, source },
      },
    ]);

    await expect(service.uninstall({ target })).resolves.toMatchObject({
      removed: [target],
    });
    expect(removeDeviceServer).toHaveBeenCalledTimes(2);
    expect(state.preferences().pendingInstalledItemUninstalls).toEqual([]);
  });

  it('resumes an exact saved legacy device uninstall before unrelated inventory dependencies', async () => {
    const { port, preferences, events } = setup();
    const outcome = await createInstalledItemStatusService(port).uninstall({
      target,
    });
    expect(events.slice(0, 2)).toEqual(['prune', 'inventory']);
    expect(outcome.removed).toEqual([target]);
    expect(outcome.errors).toContainEqual(
      expect.objectContaining({ code: 'state_unavailable' }),
    );
    expect(preferences().pendingInstalledItemUninstalls).toEqual([]);
    expect(port.remove).not.toHaveBeenCalled();
    expect(port.prune).toHaveBeenCalledWith(refs, target, undefined, undefined);
  });

  it('carries current authority into terminal saved-reference pruning', async () => {
    const state = setup();
    let current = true;
    const admission = {
      validateCurrent: jest.fn(() =>
        current
          ? Promise.resolve()
          : Promise.reject(new Error('workspace authority changed')),
      ),
    };
    state.port.prune = jest.fn(async (_refs, _target, validateCurrent) => {
      current = false;
      await validateCurrent?.();
    });

    const outcome = await createInstalledItemStatusService(
      state.port,
    ).uninstall({ target }, admission);

    expect(outcome.removed).toEqual([]);
    expect(outcome.errors).toContainEqual(
      expect.objectContaining({ code: 'uninstall_incomplete' }),
    );
    expect(state.port.prune).toHaveBeenCalledWith(
      refs,
      target,
      admission.validateCurrent,
      undefined,
    );
    expect(state.preferences().pendingInstalledItemUninstalls).toEqual([
      legacy,
    ]);
  });

  // CAN-7362: the UI treats only this marker as proof the server is gone.
  it('marks an incomplete saved uninstall serverRemoved only after the server removal succeeded', async () => {
    const pruneFails = setup();
    pruneFails.port.prune = jest.fn(() =>
      Promise.reject(new Error('Prune failed')),
    );
    const pruned = await createInstalledItemStatusService(
      pruneFails.port,
    ).uninstall({ target });
    expect(pruned.removed).toEqual([]);
    expect(pruned.errors).toContainEqual(
      expect.objectContaining({
        target,
        code: 'uninstall_incomplete',
        serverRemoved: true,
      }),
    );
    expect(pruneFails.preferences().pendingInstalledItemUninstalls).toEqual([
      legacy,
    ]);

    const removalFails = setup();
    removalFails.port.confirmDeviceServerAbsent = jest.fn(() =>
      Promise.resolve(false),
    );
    const kept = await createInstalledItemStatusService(
      removalFails.port,
    ).uninstall({ target });
    expect(kept.errors).toContainEqual(
      expect.objectContaining({ target, code: 'uninstall_incomplete' }),
    );
    expect(kept.errors.some((error) => error.serverRemoved === true)).toBe(
      false,
    );
    expect(removalFails.port.prune).not.toHaveBeenCalled();
  });

  it.each(['saved', 'fresh'] as const)(
    'leaves serverRemoved unset if the same server ID is recreated before a failed prune on the %s path',
    async (path) => {
      const state = setup();
      if (path === 'fresh') {
        await state.port.updatePreferences(() => ({
          pendingInstalledItemUninstalls: [],
        }));
        state.port.list = jest.fn(() => Promise.resolve([]));
      }
      let serverPresent = false;
      state.port.prune = jest.fn(() => {
        serverPresent = true;
        return Promise.reject(new Error('Prune failed'));
      });
      const port = Object.assign(state.port, {
        confirmDeviceServerAbsent: jest.fn(() =>
          Promise.resolve(!serverPresent),
        ),
      });
      const outcome = await createInstalledItemStatusService(port).uninstall({
        target,
      });
      expect(port.prune).toHaveBeenCalled();
      expect(outcome.errors.some((error) => error.serverRemoved === true)).toBe(
        false,
      );
      expect(port.confirmDeviceServerAbsent).toHaveBeenCalledWith(serverId);
    },
  );

  // CAN-7362: the host can unlink the server file and then fail its index
  // write; its typed failure, not the message, says the server is gone.
  it.each([true, false] as const)(
    'marks a fresh uninstall serverRemoved after a rejected removal only when the unlink is confirmed (%s)',
    async (unlinked) => {
      const { port, preferences } = setup();
      await port.updatePreferences(() => ({
        pendingInstalledItemUninstalls: [],
      }));
      port.list = jest.fn(() => Promise.resolve([]));
      port.removeDeviceServer = jest.fn(async (_id, options) => {
        await options?.recordRecovery?.(ordinaryRecovery.mcpRemoval.source);
        throw new McpOrdinaryRemovalError(
          unlinked ? 'indexUpdate' : 'serverUnlink',
          'unknown',
          'publication_failed',
        );
      });
      const outcome = await createInstalledItemStatusService(port).uninstall({
        target,
      });
      expect(outcome.removed).toEqual([]);
      expect(outcome.errors).toContainEqual(
        expect.objectContaining({
          target,
          code: 'uninstall_incomplete',
          retryable: true,
        }),
      );
      expect(outcome.errors.some((error) => error.serverRemoved === true)).toBe(
        unlinked,
      );
      expect(port.prune).not.toHaveBeenCalled();
      // The receipt stays for Repair or a retry either way.
      expect(preferences().pendingInstalledItemUninstalls).toEqual([
        {
          target,
          refs: [],
          mcpRemoval: ordinaryRecovery.mcpRemoval,
        },
      ]);
    },
  );

  it('cleans only the exact fresh receipt after a guaranteed no-effect refusal so retry can remove', async () => {
    const { port, preferences } = setup();
    await port.updatePreferences(() => ({
      pendingInstalledItemUninstalls: [],
    }));
    port.list = jest.fn(() => Promise.resolve([]));
    port.confirmDeviceServerAbsent = jest.fn(() => Promise.resolve(false));
    port.removeDeviceServer = jest
      .fn<Promise<void>, [string]>()
      .mockRejectedValueOnce(
        new McpOrdinaryRemovalError('preflight', 'none', 'preflight_refused'),
      )
      .mockResolvedValueOnce(undefined);

    await expect(
      createInstalledItemStatusService(port).uninstall({ target }),
    ).resolves.toMatchObject({
      removed: [],
      errors: [expect.objectContaining({ code: 'uninstall_incomplete' })],
    });
    expect(preferences().pendingInstalledItemUninstalls).toEqual([]);

    await expect(
      createInstalledItemStatusService(port).uninstall({ target }),
    ).resolves.toMatchObject({ removed: [target], errors: [] });
    expect(port.removeDeviceServer).toHaveBeenCalledTimes(2);
    expect(preferences().pendingInstalledItemUninstalls).toEqual([]);
  });

  it('does not clean a concurrently replaced receipt after a guaranteed no-effect refusal', async () => {
    const { port, preferences } = setup();
    await port.updatePreferences(() => ({
      pendingInstalledItemUninstalls: [],
    }));
    port.list = jest.fn(() => Promise.resolve([]));
    const replacement = { target, refs: [...refs] };
    port.removeDeviceServer = jest.fn(async () => {
      await port.updatePreferences(() => ({
        pendingInstalledItemUninstalls: [replacement],
      }));
      throw new McpOrdinaryRemovalError(
        'preflight',
        'none',
        'preflight_refused',
      );
    });

    await expect(
      createInstalledItemStatusService(port).uninstall({ target }),
    ).resolves.toMatchObject({
      removed: [],
      errors: [expect.objectContaining({ code: 'uninstall_incomplete' })],
    });
    expect(preferences().pendingInstalledItemUninstalls).toEqual([replacement]);
    expect(port.prune).not.toHaveBeenCalled();
  });

  it('retains the fresh receipt when authority expires before no-effect cleanup', async () => {
    const { port, preferences } = setup();
    await port.updatePreferences(() => ({
      pendingInstalledItemUninstalls: [],
    }));
    port.list = jest.fn(() => Promise.resolve([]));
    let current = true;
    const admission = {
      validateCurrent: jest.fn(() =>
        current
          ? Promise.resolve()
          : Promise.reject(new Error('Scope changed')),
      ),
    };
    port.removeDeviceServer = jest.fn(() => {
      current = false;
      return Promise.reject(
        new McpOrdinaryRemovalError('preflight', 'none', 'preflight_refused'),
      );
    });

    const outcome = await createInstalledItemStatusService(port).uninstall(
      { target },
      admission,
    );
    expect(outcome.removed).toEqual([]);
    expect(outcome.errors).toContainEqual(
      expect.objectContaining({ code: 'uninstall_incomplete' }),
    );
    expect(outcome.snapshot).toEqual({ items: [] });
    expect(preferences().pendingInstalledItemUninstalls).toEqual([]);
  });

  it.each(['unresolved', 'pending', 'unknown', 'refused'] as const)(
    'retains recovery identity and refs after %s repair, with no ordinary/account fallback',
    async (status) => {
      const { port, preferences } = setup(recovering);
      port.resumeDeviceRemoval = jest.fn(
        (): Promise<ForceMcpRemovalResult> =>
          Promise.resolve({
            serverId,
            recoveryId,
            status,
            custody: true,
            credentials: true,
            index: 'unresolved',
          }),
      );
      const outcome = await createInstalledItemStatusService(port).uninstall({
        target,
      });
      expect(outcome.removed).toEqual([]);
      expect(outcome.errors).toContainEqual(
        expect.objectContaining({ code: 'uninstall_incomplete' }),
      );
      expect(outcome.errors.some((error) => error.serverRemoved === true)).toBe(
        false,
      );
      expect(preferences().pendingInstalledItemUninstalls).toEqual([
        recovering,
      ]);
      expect(port.prune).not.toHaveBeenCalled();
      expect(port.removeDeviceServer).not.toHaveBeenCalled();
      expect(port.remove).not.toHaveBeenCalled();
      expect(port.resumeDeviceRemoval).toHaveBeenCalledWith(
        serverId,
        recovering.mcpRemoval,
        undefined,
      );
    },
  );

  // CAN-7362: a receipt-bound retry proves the server gone only once the
  // fenced reconciliation confirmed it absent under the server lease.
  it.each([
    ['rejects the fence (same-ID recreation)', false],
    ['confirms absence, then pruning fails', true],
  ] as const)(
    'marks a receipt-bound retry serverRemoved only when reconciliation %s',
    async (_case, fenced) => {
      const { port, preferences } = setup(recovering);
      port.resumeDeviceRemoval = jest.fn(
        (): Promise<ForceMcpRemovalResult> =>
          Promise.resolve({
            serverId,
            recoveryId,
            status: 'complete',
            custody: true,
            credentials: true,
            index: 'complete',
          }),
      );
      port.reconcileDeviceRemoval = <T>(
        _serverId: string,
        _recovery: unknown,
        run: () => Promise<T>,
      ): Promise<T> =>
        fenced
          ? Promise.resolve(run())
          : Promise.reject(new Error('Server was recreated'));
      port.prune = jest.fn(() => Promise.reject(new Error('Prune failed')));
      const outcome = await createInstalledItemStatusService(port).uninstall({
        target,
      });
      expect(outcome.removed).toEqual([]);
      expect(outcome.errors).toContainEqual(
        expect.objectContaining({ target, code: 'uninstall_incomplete' }),
      );
      expect(outcome.errors.some((error) => error.serverRemoved === true)).toBe(
        fenced,
      );
      expect(port.prune).toHaveBeenCalledTimes(fenced ? 1 : 0);
      expect(preferences().pendingInstalledItemUninstalls).toEqual([
        recovering,
      ]);
    },
  );

  it('fails closed if the receipt-bound repair port is unavailable', async () => {
    const { port, preferences } = setup(recovering);
    const outcome = await createInstalledItemStatusService(port).uninstall({
      target,
    });
    expect(outcome.removed).toEqual([]);
    expect(preferences().pendingInstalledItemUninstalls).toEqual([recovering]);
    expect(port.removeDeviceServer).not.toHaveBeenCalled();
    expect(port.prune).not.toHaveBeenCalled();
  });

  it('migrates one matching ordinary receipt only through explicit repair custody', async () => {
    const previous = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = root;
    const repairRepository = new McpConfigRepository(
      { index: (): string => indexPath, server: sourcePath },
      fs,
      host,
    );
    const source = (await repairRepository.prepareRemoval(serverId)).source;
    if (source === null) throw new Error('Missing source identity');
    const context: WorkspaceContext = { kind: 'personal' };
    let preferences: PreferencesData = {
      ...DEFAULT_PREFERENCES,
      pendingInstalledItemUninstalls: [
        {
          target,
          refs: [...refs],
          context,
          mcpRemoval: { version: 2, source },
        },
      ],
    };
    try {
      await jest.isolateModulesAsync(async () => {
        jest.dontMock('../../ipc/mcp-servers');
        jest.doMock('../config-store', () => ({
          mcpConfigRepository: repairRepository,
        }));
        jest.doMock('../../lib/preferences-store', () => ({
          ...jest.requireActual<object>('../../lib/preferences-store'),
          readPreferencesFile: (): Promise<PreferencesData> =>
            Promise.resolve(preferences),
          updatePreferencesFile: async (
            update: (
              current: PreferencesData,
            ) => Partial<PreferencesData> | Promise<Partial<PreferencesData>>,
          ): Promise<PreferencesData> =>
            (preferences = { ...preferences, ...(await update(preferences)) }),
        }));
        jest.doMock('../oauth-token-store', () => ({
          ...jest.requireActual<object>('../oauth-token-store'),
          clearMcpOAuthTokensForServer: credentials,
          clearMcpOAuthToken: configCredentials,
        }));
        jest.doMock('../http-proxy-service', () => ({
          getMcpHttpProxyService: (): Record<string, jest.Mock> => ({
            setWindowAccessor: jest.fn(),
            refreshPreferredPortStatus: jest.fn(),
            setBroadcastHandlers: jest.fn(),
          }),
        }));
        jest.doMock('../../lib/main-process-logging', () => ({
          logMainProcessError: jest.fn(),
          logMainProcessWarn: jest.fn(),
        }));
        const { forceDeviceMcpRemoval, inspectDeviceMcpRemoval } =
          await import('../../ipc/mcp-servers');
        const inspection = await inspectDeviceMcpRemoval({ serverId });
        const outcome = await forceDeviceMcpRemoval(
          {
            serverId,
            mode: 'preserve-evidence',
            inspectedState: inspection.inspectedState,
          },
          { ...repairCaller, authorityId: 'local-desktop' },
        );

        expect(outcome).toMatchObject({
          status: 'complete',
          custody: true,
          credentials: true,
          index: 'complete',
        });
        expect(preferences.pendingInstalledItemUninstalls).toEqual([
          {
            target,
            refs: [...refs],
            context,
            mcpRemoval: {
              version: 1,
              recoveryId: outcome.recoveryId,
            },
          },
        ]);
        await fs.writeFile(
          sourcePath(otherId),
          json({ version: 1, server: server(otherId) }),
        );
        await fs.writeFile(
          indexPath,
          json({ version: 1, servers: [entry(otherId)] }),
        );
        const otherTarget = { kind: 'mcp-server', serverId: otherId } as const;
        preferences = {
          ...preferences,
          pendingInstalledItemUninstalls: [
            {
              target: otherTarget,
              refs: [
                { kind: 'mcp-config', serverId: otherId, configId } as const,
              ],
              context: { kind: 'organization', organizationId: 'org-1' },
              mcpRemoval: { version: 2, source },
            },
          ],
        };
        const credentialsBeforeMismatch = credentials.mock.calls.length;
        const otherInspection = await inspectDeviceMcpRemoval({
          serverId: otherId,
        });
        await expect(
          forceDeviceMcpRemoval(
            {
              serverId: otherId,
              mode: 'preserve-evidence',
              inspectedState: otherInspection.inspectedState,
            },
            { ...repairCaller, authorityId: 'local-desktop' },
          ),
        ).resolves.toMatchObject({
          status: 'unknown',
          custody: false,
          code: 'custody_failed',
        });
        expect(credentials).toHaveBeenCalledTimes(credentialsBeforeMismatch);
        expect(preferences.pendingInstalledItemUninstalls).toEqual([
          expect.objectContaining({
            target: otherTarget,
            context: { kind: 'organization', organizationId: 'org-1' },
            mcpRemoval: { version: 2, source },
          }),
        ]);
        await expect(fs.stat(sourcePath(otherId))).resolves.toBeDefined();
        const { settleDetachedWork } =
          await import('@canopy/desktop-shared/node/lib/detached-work');
        await settleDetachedWork();
      });
    } finally {
      if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previous;
      for (const module of [
        '../config-store',
        '../../lib/preferences-store',
        '../oauth-token-store',
        '../http-proxy-service',
        '../../lib/main-process-logging',
      ])
        jest.dontMock(module);
    }
  });

  it('repairs an ordinary receipt after unlink with an unreadable index without adopting a replacement', async () => {
    const previous = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = root;
    const repairRepository = new McpConfigRepository(
      { index: (): string => indexPath, server: sourcePath },
      fs,
      host,
    );
    const source = (await repairRepository.prepareRemoval(serverId)).source;
    if (source === null) throw new Error('Missing source identity');
    const context: WorkspaceContext = { kind: 'personal' };
    let preferences: PreferencesData = {
      ...DEFAULT_PREFERENCES,
      pendingInstalledItemUninstalls: [
        {
          target,
          refs: [...refs],
          context,
          mcpRemoval: { version: 2, source },
        },
      ],
    };
    await fs.rm(sourcePath(serverId));
    await fs.writeFile(indexPath, '{');
    try {
      await jest.isolateModulesAsync(async () => {
        jest.dontMock('../../ipc/mcp-servers');
        jest.doMock('../config-store', () => ({
          mcpConfigRepository: repairRepository,
        }));
        jest.doMock('../../lib/preferences-store', () => ({
          ...jest.requireActual<object>('../../lib/preferences-store'),
          readPreferencesFile: (): Promise<PreferencesData> =>
            Promise.resolve(preferences),
          updatePreferencesFile: async (
            update: (
              current: PreferencesData,
            ) => Partial<PreferencesData> | Promise<Partial<PreferencesData>>,
          ): Promise<PreferencesData> =>
            (preferences = { ...preferences, ...(await update(preferences)) }),
        }));
        jest.doMock('../oauth-token-store', () => ({
          ...jest.requireActual<object>('../oauth-token-store'),
          clearMcpOAuthTokensForServer: credentials,
          clearMcpOAuthToken: configCredentials,
        }));
        jest.doMock('../http-proxy-service', () => ({
          getMcpHttpProxyService: (): Record<string, jest.Mock> => ({
            setWindowAccessor: jest.fn(),
            refreshPreferredPortStatus: jest.fn(),
            setBroadcastHandlers: jest.fn(),
          }),
        }));
        jest.doMock('../../lib/main-process-logging', () => ({
          logMainProcessError: jest.fn(),
          logMainProcessWarn: jest.fn(),
        }));
        const { forceDeviceMcpRemoval, inspectDeviceMcpRemoval } =
          await import('../../ipc/mcp-servers');
        const caller = { ...repairCaller, authorityId: 'local-desktop' };
        const dispatcher = core({
          candidates: () =>
            Promise.resolve({ candidates: [], incomplete: false }),
          inspect: inspectDeviceMcpRemoval,
          force: (request, admittedCaller) =>
            forceDeviceMcpRemoval(request, admittedCaller),
        });
        const inspection = await dispatcher.query(
          'core.catalog.mcpServer.removal.inspect',
          { serverId },
          { caller },
        );
        const repair = await dispatcher.instruction(
          'core.catalog.mcpServer.removal.force',
          {
            serverId,
            mode: 'preserve-evidence',
            inspectedState: inspection.inspectedState,
          },
          { caller },
        );

        expect(repair).toMatchObject({
          status: 'unresolved',
          custody: true,
          credentials: true,
          index: 'unresolved',
        });
        if (!repair.recoveryId) throw new Error('Missing recovery identity');
        expect(preferences.pendingInstalledItemUninstalls).toEqual([
          {
            target,
            refs: [...refs],
            context,
            mcpRemoval: { version: 1, recoveryId: repair.recoveryId },
          },
        ]);

        const credentialsAfterRepair = credentials.mock.calls.length;
        await fs.writeFile(
          sourcePath(serverId),
          json({ version: 1, server: server() }),
        );
        await expect(
          dispatcher.instruction(
            'core.catalog.mcpServer.removal.force',
            {
              serverId,
              mode: 'preserve-evidence',
              recoveryId: repair.recoveryId,
            },
            { caller },
          ),
        ).resolves.toMatchObject({ status: 'unknown', code: 'custody_failed' });
        expect(credentials).toHaveBeenCalledTimes(credentialsAfterRepair);
        await fs.rm(sourcePath(serverId));
        await fs.writeFile(indexPath, json({ version: 1, servers: [entry()] }));

        const state = setup();
        state.port.readPreferences = (): Promise<PreferencesData> =>
          Promise.resolve(preferences);
        state.port.updatePreferences = async (
          update,
        ): Promise<PreferencesData> => {
          preferences = { ...preferences, ...(await update(preferences)) };
          return preferences;
        };
        state.port.resumeDeviceRemoval = (
          id,
          recovery,
          validateCurrent,
        ): Promise<ForceMcpRemovalResult> =>
          forceDeviceMcpRemoval(
            {
              serverId: id,
              mode: 'preserve-evidence',
              recoveryId: recovery.recoveryId,
            },
            caller,
            validateCurrent,
          );
        state.port.reconcileDeviceRemoval = <T>(
          id: string,
          recovery: Extract<McpRemovalRecovery, { version: 1 }>,
          reconcile: () => Promise<T>,
        ): Promise<T> =>
          repairRepository.reconcileRemoved(id, recovery.recoveryId, reconcile);
        state.port.list = jest.fn(() => Promise.resolve([]));
        const admission = {
          requestedScope: context,
          validateCurrent: jest.fn(() => Promise.resolve()),
        };
        const finished = await createInstalledItemStatusService(
          state.port,
        ).finishDeviceMcpRemoval(
          serverId,
          repair.recoveryId,
          context,
          admission,
        );

        expect(finished.removed).toEqual([target]);
        expect(state.port.prune).toHaveBeenCalledWith(
          refs,
          target,
          expect.any(Function),
          context,
        );
        expect(preferences.pendingInstalledItemUninstalls).toEqual([]);
        await expect(fs.stat(sourcePath(serverId))).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect((await repairRepository.readIndex()).servers).toEqual([]);
      });
    } finally {
      if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previous;
      for (const module of [
        '../config-store',
        '../../lib/preferences-store',
        '../oauth-token-store',
        '../http-proxy-service',
        '../../lib/main-process-logging',
      ])
        jest.dontMock(module);
    }
  });

  it('keeps the v2 recovery pointer when Repair authority expires in the preferences queue', async () => {
    const previous = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = root;
    const repairRepository = new McpConfigRepository(
      { index: (): string => indexPath, server: sourcePath },
      fs,
      host,
    );
    const source = (await repairRepository.prepareRemoval(serverId)).source;
    if (source === null) throw new Error('Missing source identity');
    const context: WorkspaceContext = { kind: 'personal' };
    const original = {
      target,
      refs: [...refs],
      context,
      mcpRemoval: { version: 2 as const, source },
    };
    let preferences: PreferencesData = {
      ...DEFAULT_PREFERENCES,
      pendingInstalledItemUninstalls: [original],
    };
    let current = true;
    try {
      await jest.isolateModulesAsync(async () => {
        jest.dontMock('../../ipc/mcp-servers');
        jest.doMock('../config-store', () => ({
          mcpConfigRepository: repairRepository,
        }));
        jest.doMock('../../lib/preferences-store', () => ({
          ...jest.requireActual<object>('../../lib/preferences-store'),
          readPreferencesFile: (): Promise<PreferencesData> =>
            Promise.resolve(preferences),
          updatePreferencesFile: async (
            update: (
              stored: PreferencesData,
            ) => Partial<PreferencesData> | Promise<Partial<PreferencesData>>,
          ): Promise<PreferencesData> => {
            current = false;
            preferences = { ...preferences, ...(await update(preferences)) };
            return preferences;
          },
        }));
        jest.doMock('../oauth-token-store', () => ({
          ...jest.requireActual<object>('../oauth-token-store'),
          clearMcpOAuthTokensForServer: credentials,
          clearMcpOAuthToken: configCredentials,
        }));
        jest.doMock('../http-proxy-service', () => ({
          getMcpHttpProxyService: (): Record<string, jest.Mock> => ({
            setWindowAccessor: jest.fn(),
            refreshPreferredPortStatus: jest.fn(),
            setBroadcastHandlers: jest.fn(),
          }),
        }));
        jest.doMock('../../lib/main-process-logging', () => ({
          logMainProcessError: jest.fn(),
          logMainProcessWarn: jest.fn(),
        }));
        const { forceDeviceMcpRemoval, inspectDeviceMcpRemoval } =
          await import('../../ipc/mcp-servers');
        const inspection = await inspectDeviceMcpRemoval({ serverId });
        const validateCurrent = (): Promise<void> =>
          current
            ? Promise.resolve()
            : Promise.reject(new Error('Workspace scope changed.'));

        await forceDeviceMcpRemoval(
          {
            serverId,
            mode: 'preserve-evidence',
            inspectedState: inspection.inspectedState,
          },
          { ...repairCaller, authorityId: 'local-desktop' },
          validateCurrent,
        );

        expect(preferences.pendingInstalledItemUninstalls).toEqual([original]);
      });
    } finally {
      if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previous;
    }
  });

  it('refuses a foreign-scope Finish Uninstall before custody or credential effects', async () => {
    const inspected = await service.inspect({ serverId });
    const prepared = await service.force({
      serverId,
      mode: 'preserve-evidence',
      inspectedState: inspected.inspectedState,
    });
    if (!prepared.recoveryId) throw new Error('Missing recovery identity');
    await seed();
    const organization: WorkspaceContext = {
      kind: 'organization',
      organizationId: '11111111-1111-4111-8111-111111111111',
    };
    const pending = {
      target,
      refs: [...refs],
      context: organization,
      mcpRemoval: { version: 1 as const, recoveryId: prepared.recoveryId },
    };
    let preferences: PreferencesData = {
      ...DEFAULT_PREFERENCES,
      pendingInstalledItemUninstalls: [pending],
    };
    const credentialsBefore = credentials.mock.calls.length;
    try {
      await jest.isolateModulesAsync(async () => {
        jest.dontMock('../../ipc/mcp-servers');
        jest.doMock('../config-store', () => ({
          mcpConfigRepository: repository,
        }));
        jest.doMock('../../lib/preferences-store', () => ({
          ...jest.requireActual<object>('../../lib/preferences-store'),
          readPreferencesFile: (): Promise<PreferencesData> =>
            Promise.resolve(preferences),
          updatePreferencesFile: async (
            update: (
              current: PreferencesData,
            ) => Partial<PreferencesData> | Promise<Partial<PreferencesData>>,
          ): Promise<PreferencesData> =>
            (preferences = { ...preferences, ...(await update(preferences)) }),
        }));
        jest.doMock('../../installed-items/installed-item-admission', () => ({
          captureInstalledItemMutationAdmission: (): Promise<object> =>
            Promise.resolve({
              context: { kind: 'personal' },
              admission: {
                validateCurrent: (): Promise<void> => Promise.resolve(),
              },
            }),
        }));
        jest.doMock('../oauth-token-store', () => ({
          ...jest.requireActual<object>('../oauth-token-store'),
          clearMcpOAuthTokensForServer: credentials,
          clearMcpOAuthToken: configCredentials,
        }));
        jest.doMock('../http-proxy-service', () => ({
          getMcpHttpProxyService: (): Record<string, jest.Mock> => ({
            setWindowAccessor: jest.fn(),
            refreshPreferredPortStatus: jest.fn(),
            setBroadcastHandlers: jest.fn(),
          }),
        }));
        jest.doMock('../../lib/main-process-logging', () => ({
          logMainProcessError: jest.fn(),
          logMainProcessWarn: jest.fn(),
        }));
        const { forceDeviceMcpRemoval } = await import('../../ipc/mcp-servers');

        await expect(
          forceDeviceMcpRemoval(
            {
              serverId,
              mode: 'preserve-evidence',
              recoveryId: prepared.recoveryId,
              finishUninstall: true,
            },
            { ...repairCaller, authorityId: 'local-desktop' },
          ),
        ).rejects.toThrow('belongs to another workspace scope');
      });
      expect(credentials).toHaveBeenCalledTimes(credentialsBefore);
      await expect(fs.stat(sourcePath(serverId))).resolves.toBeDefined();
      expect(preferences.pendingInstalledItemUninstalls).toEqual([pending]);
    } finally {
      for (const module of [
        '../config-store',
        '../../lib/preferences-store',
        '../../installed-items/installed-item-admission',
        '../oauth-token-store',
        '../http-proxy-service',
        '../../lib/main-process-logging',
      ])
        jest.dontMock(module);
    }
  }, 15_000);

  it('migrates a matching contextless v1 Finish receipt before custody and credential effects', async () => {
    const prepared = await force();
    if (!prepared.recoveryId) throw new Error('Missing recovery identity');
    const personal = { kind: 'personal' as const };
    let preferences: PreferencesData = {
      ...DEFAULT_PREFERENCES,
      pendingInstalledItemUninstalls: [
        {
          target,
          refs: [...refs],
          mcpRemoval: {
            version: 1 as const,
            recoveryId: prepared.recoveryId,
          },
        },
      ],
    };
    const finishDeviceMcpRemoval = jest.fn(() =>
      Promise.resolve({
        success: true,
        removed: [target],
        errors: [],
        snapshot: { items: [] },
      }),
    );
    try {
      await jest.isolateModulesAsync(async () => {
        jest.dontMock('../../ipc/mcp-servers');
        jest.doMock('../config-store', () => ({
          mcpConfigRepository: repository,
        }));
        jest.doMock('../../lib/preferences-store', () => ({
          ...jest.requireActual<object>('../../lib/preferences-store'),
          readPreferencesFile: (): Promise<PreferencesData> =>
            Promise.resolve(preferences),
          updatePreferencesFile: async (
            update: (
              current: PreferencesData,
            ) => Partial<PreferencesData> | Promise<Partial<PreferencesData>>,
          ): Promise<PreferencesData> =>
            (preferences = { ...preferences, ...(await update(preferences)) }),
        }));
        jest.doMock('../../installed-items/installed-item-admission', () => ({
          captureInstalledItemMutationAdmission: (): Promise<object> =>
            Promise.resolve({
              context: personal,
              admission: {
                requestedScope: personal,
                validateCurrent: (): Promise<void> => Promise.resolve(),
              },
            }),
        }));
        jest.doMock('../../installed-items/installed-item-service', () => ({
          installedItemService: { finishDeviceMcpRemoval },
        }));
        jest.doMock('../oauth-token-store', () => ({
          ...jest.requireActual<object>('../oauth-token-store'),
          clearMcpOAuthTokensForServer: async (id: string): Promise<void> => {
            expect(
              preferences.pendingInstalledItemUninstalls?.[0]?.context,
            ).toEqual(personal);
            await credentials(id);
          },
          clearMcpOAuthToken: configCredentials,
        }));
        jest.doMock('../http-proxy-service', () => ({
          getMcpHttpProxyService: (): Record<string, jest.Mock> => ({
            setWindowAccessor: jest.fn(),
            refreshPreferredPortStatus: jest.fn(),
            setBroadcastHandlers: jest.fn(),
          }),
        }));
        jest.doMock('../../lib/main-process-logging', () => ({
          logMainProcessError: jest.fn(),
          logMainProcessWarn: jest.fn(),
        }));
        const { forceDeviceMcpRemoval } = await import('../../ipc/mcp-servers');

        await expect(
          forceDeviceMcpRemoval(
            {
              serverId,
              mode: 'preserve-evidence',
              recoveryId: prepared.recoveryId,
              finishUninstall: true,
            },
            { ...repairCaller, authorityId: 'local-desktop' },
          ),
        ).resolves.toMatchObject({ status: 'complete', uninstall: 'complete' });
      });
      expect(preferences.pendingInstalledItemUninstalls?.[0]?.context).toEqual(
        personal,
      );
      expect(finishDeviceMcpRemoval).toHaveBeenCalledWith(
        serverId,
        prepared.recoveryId,
        personal,
        expect.objectContaining({ requestedScope: personal }),
      );
    } finally {
      for (const module of [
        '../config-store',
        '../../lib/preferences-store',
        '../../installed-items/installed-item-admission',
        '../../installed-items/installed-item-service',
        '../oauth-token-store',
        '../http-proxy-service',
        '../../lib/main-process-logging',
      ])
        jest.dontMock(module);
    }
  });

  it('prunes only after the exact saved recovery confirms every required artifact stage', async () => {
    const { port, preferences, events } = setup(recovering);
    port.resumeDeviceRemoval = jest.fn(
      (): Promise<ForceMcpRemovalResult> =>
        Promise.resolve().then((): ForceMcpRemovalResult => {
          events.push('repair');
          return {
            serverId,
            recoveryId,
            status: 'complete',
            custody: true,
            credentials: true,
            index: 'complete',
          };
        }),
    );
    const outcome = await createInstalledItemStatusService(port).uninstall({
      target,
    });
    expect(events.slice(0, 2)).toEqual(['repair', 'prune']);
    expect(outcome.removed).toEqual([target]);
    expect(preferences().pendingInstalledItemUninstalls).toEqual([]);
    expect(port.removeDeviceServer).not.toHaveBeenCalled();
  });

  it('does not treat unavailable inventory as empty when no saved device intent exists', async () => {
    const { port } = setup();
    port.readPreferences = (): Promise<PreferencesData> =>
      Promise.resolve({
        ...DEFAULT_PREFERENCES,
        pendingInstalledItemUninstalls: [],
      });
    await expect(
      createInstalledItemStatusService(port).uninstall({ target }),
    ).rejects.toThrow('Plugin catalog unavailable');
    expect(port.removeDeviceServer).not.toHaveBeenCalled();
    expect(port.prune).not.toHaveBeenCalled();
  });

  it('finishes an exact receipt-bound saved uninstall despite broken inventory', async () => {
    const { port, preferences, events } = setup(recovering);
    port.resumeDeviceRemoval = jest.fn(
      (): Promise<ForceMcpRemovalResult> =>
        Promise.resolve({
          serverId,
          recoveryId,
          status: 'complete',
          custody: true,
          credentials: true,
          index: 'complete',
        }),
    );
    const result = await createInstalledItemStatusService(
      port,
    ).finishDeviceMcpRemoval(serverId, recoveryId);
    expect(result.removed).toEqual([target]);
    expect(result.errors).toContainEqual(
      expect.objectContaining({ code: 'state_unavailable' }),
    );
    expect(events.indexOf('prune')).toBeLessThan(events.indexOf('inventory'));
    expect(preferences().pendingInstalledItemUninstalls).toEqual([]);
    expect(port.remove).not.toHaveBeenCalled();
    expect(port.removeDeviceServer).not.toHaveBeenCalled();
  });

  it('migrates an exact contextless v1 recovery after the preferences codec normalizes field order', async () => {
    const personal = { kind: 'personal' as const };
    const { port, preferences } = setup(recovering);
    port.hostScope = (): WorkspaceContext => personal;
    port.readPreferences = (): Promise<PreferencesData> =>
      Promise.resolve({
        ...preferences(),
        pendingInstalledItemUninstalls: normalizePendingInstalledItemUninstalls(
          JSON.parse(json(preferences().pendingInstalledItemUninstalls ?? [])),
        ),
      });
    port.resumeDeviceRemoval = jest.fn(() =>
      Promise.resolve({
        serverId,
        recoveryId,
        status: 'complete' as const,
        custody: true,
        credentials: true,
        index: 'complete' as const,
      }),
    );

    const result = await createInstalledItemStatusService(
      port,
    ).finishDeviceMcpRemoval(serverId, recoveryId);

    expect(result.removed).toEqual([target]);
    expect(port.prune).toHaveBeenCalledWith(refs, target, undefined, personal);
    expect(preferences().pendingInstalledItemUninstalls).toEqual([]);
  });

  it('migrates a verified contextless v2 retry into the admitted scope before pruning', async () => {
    const personal = { kind: 'personal' as const };
    const organization = {
      kind: 'organization' as const,
      organizationId: '11111111-1111-4111-8111-111111111111',
    };
    const { port, preferences } = setup(ordinaryRecovery);
    port.hostScope = (): WorkspaceContext => personal;
    port.removeDeviceServer = jest.fn(async (_id, options) => {
      expect(options?.expectedSource).toEqual(
        ordinaryRecovery.mcpRemoval.source,
      );
      await options?.validateCurrent?.();
    });
    const validateCurrent = jest.fn(() => Promise.resolve());

    const result = await createInstalledItemStatusService(port).uninstall(
      { target, context: organization },
      { requestedScope: organization, validateCurrent },
    );

    expect(result.removed).toEqual([target]);
    expect(port.prune).toHaveBeenCalledWith(
      ordinaryRecovery.refs,
      target,
      validateCurrent,
      organization,
    );
    expect(preferences().pendingInstalledItemUninstalls).toEqual([]);
  });

  it('migrates a confirmed-absent legacy retry into the admitted scope before pruning', async () => {
    const personal = { kind: 'personal' as const };
    const organization = {
      kind: 'organization' as const,
      organizationId: '11111111-1111-4111-8111-111111111111',
    };
    const { port, preferences } = setup(legacy);
    port.hostScope = (): WorkspaceContext => personal;
    port.reconcileAbsentDeviceServer = jest.fn(async (_id, validateCurrent) => {
      await validateCurrent?.();
      return true;
    });
    const validateCurrent = jest.fn(() => Promise.resolve());

    const result = await createInstalledItemStatusService(port).uninstall(
      { target, context: organization },
      { requestedScope: organization, validateCurrent },
    );

    expect(result.removed).toEqual([target]);
    expect(port.removeDeviceServer).not.toHaveBeenCalled();
    expect(port.prune).toHaveBeenCalledWith(
      refs,
      target,
      validateCurrent,
      organization,
    );
    expect(preferences().pendingInstalledItemUninstalls).toEqual([]);
  });

  it('finishes an exact recovery in its captured scope after the host scope changes', async () => {
    const organization = {
      kind: 'organization' as const,
      organizationId: '11111111-1111-4111-8111-111111111111',
    };
    const scopedRecovery = { ...recovering, context: organization };
    const { port, preferences } = setup(scopedRecovery);
    port.hostScope = (): WorkspaceContext => ({ kind: 'personal' });
    port.resumeDeviceRemoval = jest.fn(() =>
      Promise.resolve({
        serverId,
        recoveryId,
        status: 'complete' as const,
        custody: true,
        credentials: true,
        index: 'complete' as const,
      }),
    );
    const validateCurrent = jest.fn(() => Promise.resolve());
    const service = createInstalledItemStatusService(port);

    const result = await service.finishDeviceMcpRemoval(
      serverId,
      recoveryId,
      organization,
      { validateCurrent },
    );

    expect(result.removed).toEqual([target]);
    expect(validateCurrent).toHaveBeenCalled();
    expect(port.prune).toHaveBeenCalledWith(
      refs,
      target,
      expect.any(Function),
      organization,
    );
    expect(preferences().pendingInstalledItemUninstalls).toEqual([]);
  });

  it('refuses an exact recovery receipt from another workspace scope before repair or cleanup', async () => {
    const personal = { kind: 'personal' as const };
    const organization = {
      kind: 'organization' as const,
      organizationId: '11111111-1111-4111-8111-111111111111',
    };
    const scopedRecovery = { ...recovering, context: organization };
    const { port, preferences, events } = setup(scopedRecovery);
    port.hostScope = (): WorkspaceContext => personal;
    port.resumeDeviceRemoval = jest.fn(() =>
      Promise.resolve({
        serverId,
        recoveryId,
        status: 'complete' as const,
        custody: true,
        credentials: true,
        index: 'complete' as const,
      }),
    );

    await expect(
      createInstalledItemStatusService(port).finishDeviceMcpRemoval(
        serverId,
        recoveryId,
      ),
    ).rejects.toThrow('belongs to another workspace scope');
    expect(port.resumeDeviceRemoval).not.toHaveBeenCalled();
    expect(port.prune).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(preferences().pendingInstalledItemUninstalls).toEqual([
      scopedRecovery,
    ]);
  });

  it('refuses stale or missing saved receipt identity before inventory or reference effects', async () => {
    for (const pending of [[recovering], []]) {
      const { port, events } = setup(recovering);
      port.readPreferences = (): Promise<PreferencesData> =>
        Promise.resolve({
          ...DEFAULT_PREFERENCES,
          pendingInstalledItemUninstalls: pending,
        });
      await expect(
        createInstalledItemStatusService(port).finishDeviceMcpRemoval(
          serverId,
          '00000000-0000-4000-8000-000000000002',
        ),
      ).rejects.toThrow('Saved device MCP uninstall identity changed.');
      expect(events).toEqual([]);
      expect(port.prune).not.toHaveBeenCalled();
      expect(port.remove).not.toHaveBeenCalled();
      expect(port.removeDeviceServer).not.toHaveBeenCalled();
    }
  });

  async function expectListAfterUnlink(
    scope: 'device' | 'account',
  ): Promise<void> {
    const previous = process.env.CANOPY_DATA_DIR;
    const handlers = new Map<string, (event: unknown) => Promise<unknown>>();
    let failIndexWrite = true;
    const account: AccountMcpConnection = {
      id: '00000000-0000-4000-8000-000000000001',
      serverKey: 'test-provider',
      configId: 'default',
      displayName: 'Hosted Test',
      status: 'CONNECTED',
      routeId: 'test-route',
      enabledTools: null,
      kind: 'CURATED',
    };
    let connections: AccountMcpConnection[] = [];
    const stale: McpServerIndexEntry = {
      ...entry(),
      curatedKey: account.serverKey,
      ...(scope === 'account'
        ? { scope, authHandler: 'account', accountConnectionId: account.id }
        : {}),
    };
    if (scope === 'account') {
      const local = server();
      local.definition.httpAuthHandler = 'account';
      await fs.writeFile(
        sourcePath(serverId),
        json({ version: 1, server: local }),
      );
    }
    await fs.writeFile(
      sourcePath(otherId),
      json({ version: 1, server: server(otherId) }),
    );
    await fs.writeFile(
      indexPath,
      json({ version: 1, servers: [stale, entry(otherId)] }),
    );
    process.env.CANOPY_DATA_DIR = root;
    try {
      await jest.isolateModulesAsync(async () => {
        jest.dontMock('../../ipc/mcp-servers');
        jest.dontMock('../../lib/preferences-store');
        const { McpConfigRepository } = await import('../config-repository');
        const disk = {
          ...fs,
          writeFile: (
            ...args: Parameters<typeof fs.writeFile>
          ): Promise<void> =>
            args[0] === indexPath && failIndexWrite
              ? Promise.reject(new Error('disk full'))
              : fs.writeFile(...args),
        };
        const readdir = jest.spyOn(disk, 'readdir');
        const deviceRepository = new McpConfigRepository(
          { index: (): string => indexPath, server: sourcePath },
          disk,
          host,
        );
        jest.doMock('../config-store', () => ({
          mcpConfigRepository: deviceRepository,
        }));
        jest.doMock('../../ipc/register', () => ({
          registerIpcHandler: (
            channel: string,
            handler: (event: unknown) => Promise<unknown>,
          ): void => void handlers.set(channel, handler),
        }));
        jest.doMock('../../lib/e2e-gate', () => ({
          isE2eBuild: (): boolean => true,
        }));
        jest.doMock('../../lib/main-process-logging', () => ({
          logMainProcessError: jest.fn(),
          logMainProcessInfo: jest.fn(),
          logMainProcessWarn: jest.fn(),
          logMainProcessDebug: jest.fn(),
        }));
        jest.doMock('../http-proxy-service', () => ({
          getMcpHttpProxyService: (): Record<string, jest.Mock> => ({
            setWindowAccessor: jest.fn(),
            refreshPreferredPortStatus: jest.fn(),
            setBroadcastHandlers: jest.fn(),
          }),
        }));
        jest.doMock('../oauth-token-store', () => ({
          ...jest.requireActual<object>('../oauth-token-store'),
          clearMcpOAuthTokensForServer: credentials,
          clearMcpOAuthToken: configCredentials,
        }));
        jest.doMock('../../feature-flags/service', () => ({
          ...jest.requireActual<object>('../../feature-flags/service'),
          getFeatureFlagService: (): { isEnabled: () => boolean } => ({
            isEnabled: (): boolean => true,
          }),
        }));
        jest.doMock('../../canopy-cloud/mcp-connections', () => ({
          ...jest.requireActual<object>('../../canopy-cloud/mcp-connections'),
          listAccountMcpConnections: (): Promise<AccountMcpConnection[]> =>
            Promise.resolve(connections),
        }));
        const {
          listDeviceMcpRemovalCandidates,
          readMcpServersIndexForPresentation,
          reconcileInstalledDeviceMcpServerAbsent,
          registerMcpServerHandlers,
          uninstallInstalledDeviceMcpServer,
        } = await import('../../ipc/mcp-servers');
        const { createInstalledItemStatusService } =
          await import('../../installed-items/installed-item-status-service');
        const { MCP_SERVER_CHANNELS } =
          await import('@canopy/desktop-shared/constants/mcp-server-channels');
        const store = await import('../../lib/preferences-store');
        await store.updatePreferencesFile(() => ({
          pendingInstalledItemUninstalls: [],
        }));
        await store.flushPreferencesWrites();
        const { port } = setup();
        const uninstall = createInstalledItemStatusService({
          ...port,
          readPreferences: store.readPreferencesFile,
          updatePreferences: store.updatePreferencesFile,
          list: () =>
            Promise.resolve([{ ref: refs[0], enabled: true, removable: true }]),
          removeDeviceServer: uninstallInstalledDeviceMcpServer,
          reconcileAbsentDeviceServer: reconcileInstalledDeviceMcpServerAbsent,
        }).uninstall;
        registerMcpServerHandlers(() => null);
        const loadIndex = handlers.get(MCP_SERVER_CHANNELS.LOAD_INDEX);
        if (!loadIndex)
          throw new Error('No MCP LOAD_INDEX handler registered.');
        const list = (): Promise<unknown> => loadIndex(undefined);

        expect(
          (await deviceRepository.readIndexForPresentation()).servers,
        ).toEqual([stale, entry(otherId)]);
        expect((await uninstall({ target })).errors).toContainEqual(
          expect.objectContaining({
            target,
            code: 'uninstall_incomplete',
            serverRemoved: true,
          }),
        );
        await expect(fs.stat(sourcePath(serverId))).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect((await deviceRepository.readIndex()).servers).toEqual([
          stale,
          entry(otherId),
        ]);
        // Let the URL backfill for the live row write without dropping the stale row.
        failIndexWrite = false;
        await expect(list()).resolves.toMatchObject({
          servers: [
            { id: otherId, urlHost: 'example.test', urlScheme: 'https' },
          ],
        });
        expect((await deviceRepository.readIndex()).servers).toEqual([
          stale,
          { ...entry(otherId), urlHost: 'example.test', urlScheme: 'https' },
        ]);

        connections = [account];
        const listed = await list();
        expect(listed).toMatchObject({
          servers: [
            {
              id: account.serverKey,
              scope: 'account',
              accountConnection: account,
            },
            { id: otherId },
          ],
        });
        // The hosted row must not nest the unlinked device copy.
        expect(listed).not.toHaveProperty(['servers', 0, 'deviceCopies']);
        const presented = await readMcpServersIndexForPresentation();
        expect(presented.servers[0]?.deviceCopies).toBeUndefined();
        expect(presented.servers.map(({ id }) => id)).toEqual([
          account.serverKey,
          otherId,
        ]);

        // Only absence is proof; a failed directory read preserves both rows.
        connections = [];
        readdir.mockRejectedValueOnce(unreadable());
        await expect(list()).resolves.toMatchObject({
          servers: [{ id: serverId }, { id: otherId }],
        });

        readdir.mockRejectedValueOnce(
          Object.assign(new Error('no directory'), { code: 'ENOENT' }),
        );
        await expect(list()).resolves.toMatchObject({ servers: [] });

        // A v1 legacy-readable but mutation-refused index takes the fallback.
        const beforeFallback = await fs.readFile(indexPath, 'utf8');
        const legacyRow = entry('legacy-id');
        const malformedRow = { ...entry('c3'), authHandler: 'legacy' };
        const fallbackIndex = json({
          version: 1,
          servers: [stale, entry(otherId), legacyRow, malformedRow],
        });
        await fs.writeFile(indexPath, fallbackIndex);
        await expect(list()).resolves.toMatchObject({
          servers: [{ id: otherId }, legacyRow, malformedRow],
        });
        expect(await fs.readFile(indexPath, 'utf8')).toBe(fallbackIndex);
        await fs.writeFile(indexPath, beforeFallback);

        await expect(listDeviceMcpRemovalCandidates()).resolves.toEqual({
          candidates: [
            { serverId, pendingUninstall: true },
            { serverId: otherId, pendingUninstall: false },
          ],
          incomplete: false,
        });
        expect((await uninstall({ target })).removed).toEqual([target]);
        expect((await deviceRepository.readIndex()).servers).toMatchObject([
          { id: otherId },
        ]);
        await store.flushPreferencesWrites();
        expect(
          (await store.readPreferencesFile()).pendingInstalledItemUninstalls,
        ).toEqual([]);

        if (scope === 'device') {
          await fs.writeFile(
            indexPath,
            json({ version: 1, servers: [stale, entry(otherId)] }),
          );
          const freshUninstall = createInstalledItemStatusService({
            ...port,
            readPreferences: store.readPreferencesFile,
            updatePreferences: store.updatePreferencesFile,
            list: () => Promise.resolve([]),
            removeDeviceServer: uninstallInstalledDeviceMcpServer,
            reconcileAbsentDeviceServer:
              reconcileInstalledDeviceMcpServerAbsent,
          }).uninstall;

          expect(
            (await freshUninstall({ target, context: { kind: 'personal' } }))
              .removed,
          ).toEqual([target]);
          expect((await deviceRepository.readIndex()).servers).toMatchObject([
            { id: otherId },
          ]);
          expect(
            (await store.readPreferencesFile()).pendingInstalledItemUninstalls,
          ).toEqual([]);
        }
      });
    } finally {
      if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previous;
      for (const module of [
        '../config-store',
        '../http-proxy-service',
        '../oauth-token-store',
        '../../ipc/register',
        '../../lib/e2e-gate',
        '../../lib/main-process-logging',
        '../../feature-flags/service',
        '../../canopy-cloud/mcp-connections',
      ])
        jest.dontMock(module);
    }
  }

  it.each(['device', 'account'] as const)(
    'hides a confirmed-unlinked %s-routed server from the MCP list while keeping the saved uninstall repairable',
    expectListAfterUnlink,
    30_000,
  );

  // CAN-7362: through the registered installed-items:uninstall handler and
  // the production installed-item service, over this suite's data root.
  it('INSTALLED_ITEM_CHANNELS.UNINSTALL skips manifest-less workspace folders and keeps the receipt when workspace discovery fails', async () => {
    const env = {
      data: process.env.CANOPY_DATA_DIR,
      claude: process.env.CLAUDE_CONFIG_DIR,
    };
    process.env.CANOPY_DATA_DIR = root;
    process.env.CLAUDE_CONFIG_DIR = root;
    let preferences: PreferencesData = { ...DEFAULT_PREFERENCES };
    const handlers = new Map<
      string,
      (event: unknown, request: unknown) => Promise<unknown>
    >();
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../ipc/register', () => ({
          registerIpcHandler: (
            channel: string,
            handler: (event: unknown, request: unknown) => Promise<unknown>,
          ): void => void handlers.set(channel, handler),
        }));
        jest.doMock('../../lib/preferences-store', () => ({
          readPreferencesFile: (): Promise<PreferencesData> =>
            Promise.resolve(preferences),
          updatePreferencesFile: async (
            update: (
              current: PreferencesData,
            ) => Partial<PreferencesData> | Promise<Partial<PreferencesData>>,
          ): Promise<PreferencesData> => {
            // Persist receipts through JSON like the real store's codec.
            // Jest's structuredClone, used by prune, builds objects in the
            // outer realm, which isDeepStrictEqual never matches with this
            // realm's receipt.
            const merged = { ...preferences, ...(await update(preferences)) };
            preferences = {
              ...merged,
              pendingInstalledItemUninstalls:
                normalizePendingInstalledItemUninstalls(
                  JSON.parse(json(merged.pendingInstalledItemUninstalls ?? [])),
                ),
            };
            return preferences;
          },
          peekPreferencesLoadError: (): null => null,
        }));
        // Device deletion itself is covered above; it only drops the server.
        jest.doMock('../../ipc/mcp-servers', () => ({
          uninstallInstalledDeviceMcpServer: async (
            id: string,
            options?: McpOrdinaryRemovalOptions,
          ): Promise<void> => {
            await options?.recordRecovery?.(ordinaryRecovery.mcpRemoval.source);
            await fs.rm(sourcePath(id), { force: true });
            await fs.writeFile(indexPath, json({ version: 1, servers: [] }));
          },
          confirmInstalledDeviceMcpServerAbsent: (): Promise<boolean> =>
            Promise.resolve(true),
        }));
        jest.doMock('../../lib/e2e-gate', () => ({
          isE2eBuild: (): boolean => true,
        }));
        jest.doMock('../../lib/main-process-logging', () => ({
          logMainProcessError: jest.fn(),
          logMainProcessInfo: jest.fn(),
          logMainProcessWarn: jest.fn(),
          logMainProcessDebug: jest.fn(),
        }));
        jest.doMock('../../installed-items/installed-item-events', () => ({
          notifyInstalledItemsChanged: jest.fn(),
          notifyInstalledItemSnapshotChanged: jest.fn(),
        }));
        jest.doMock('../../plugins/invocable-inventory-service', () => ({
          refreshInvocableInventoryAfterMutation: jest.fn(),
        }));
        const { INSTALLED_ITEM_CHANNELS } =
          await import('@canopy/desktop-shared/types/installed-items');
        const paths = await import('../../lib/paths');
        const { settleDetachedWork } =
          await import('@canopy/desktop-shared/node/lib/detached-work');
        const { registerInstalledItemHandlers } =
          await import('../../ipc/installed-items');
        registerInstalledItemHandlers();
        const uninstall = handlers.get(INSTALLED_ITEM_CHANNELS.UNINSTALL);
        if (!uninstall) throw new Error('No uninstall handler registered.');
        // Standalone chat files the prune always targets.
        for (const [file, value] of [
          [paths.getChatProjectsFilePath(), { projects: [] }],
          [paths.getChatProjectProjectFilePath('default'), {}],
          [paths.getChatProjectChatTabsFilePath('default'), { tabs: [] }],
        ] as const) {
          await fs.mkdir(join(file, '..'), { recursive: true });
          await fs.writeFile(file, json(value));
        }
        const workspaces = join(root, 'workspaces');
        await fs.mkdir(join(workspaces, 'default', 'worktree-data', 'w'), {
          recursive: true,
        });
        await fs.writeFile(
          join(workspaces, 'default', 'worktree-data', 'w', 'state.json'),
          '{}',
        );

        // A folder with no workspace.json holds no manifest reference.
        await expect(uninstall(undefined, { target })).resolves.toMatchObject({
          success: true,
          removed: [target],
          errors: [],
        });
        expect(preferences.pendingInstalledItemUninstalls).toEqual([]);
        await expect(
          fs.stat(join(workspaces, 'default', 'workspace.json')),
        ).rejects.toMatchObject({ code: 'ENOENT' });

        // A failed listing cannot prove there were no workspace references.
        // The server itself was removed first, which the result confirms.
        await seed();
        await fs.rm(workspaces, { recursive: true });
        await fs.writeFile(workspaces, 'not a directory');
        await expect(uninstall(undefined, { target })).resolves.toMatchObject({
          success: false,
          removed: [],
          errors: [
            {
              target,
              code: 'uninstall_incomplete',
              message:
                'Uninstall is incomplete. Retry to reconcile remaining installations and saved references.',
              retryable: true,
              serverRemoved: true,
            },
          ],
        });
        expect(preferences.pendingInstalledItemUninstalls).toEqual([
          {
            target,
            refs: [...refs],
            context: { kind: 'personal' },
            mcpRemoval: ordinaryRecovery.mcpRemoval,
          },
        ]);
        await settleDetachedWork();
      });
    } finally {
      for (const [key, value] of [
        ['CANOPY_DATA_DIR', env.data],
        ['CLAUDE_CONFIG_DIR', env.claude],
      ] as const)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
  }, 30_000);
});

describe('inventory-independent removal candidate discovery', () => {
  it('discovers unreadable definitions without using or repairing the shared index', async () => {
    await fs.writeFile(sourcePath(otherId), '{damaged');
    await fs.writeFile(indexPath, '{damaged');
    const before = await fs.readFile(indexPath);
    expect(await repository.removalCandidates()).toEqual({
      serverIds: [serverId, otherId],
      incomplete: false,
    });
    expect(await fs.readFile(indexPath)).toEqual(before);
    expect(credentials).not.toHaveBeenCalled();
  });
  it('finds disappeared targets through their bounded durable recovery receipts', async () => {
    const inspection = await service.inspect({ serverId });
    expect(
      (
        await service.force({
          serverId,
          mode: 'preserve-evidence',
          inspectedState: inspection.inspectedState,
        })
      ).status,
    ).toBe('complete');
    expect(await repository.removalCandidates()).toEqual({
      serverIds: [serverId],
      incomplete: false,
    });
  });

  // CAN-7362: the desktop host of this operation (listDeviceMcpRemovalCandidates)
  // is complete only over authoritative preferences. A damaged main file's
  // last-good receipts stay listed as hints, and the list is incomplete.
  it('core.catalog.mcpServer.removal.candidates is incomplete over unreadable preferences', async () => {
    const previous = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = root;
    const receipt: NonNullable<
      PreferencesData['pendingInstalledItemUninstalls']
    >[number] = {
      target: { kind: 'mcp-server', serverId },
      refs: [{ kind: 'mcp-config', serverId, configId: 'c1' }],
    };
    try {
      await jest.isolateModulesAsync(async () => {
        // Earlier cases' module mocks outlive their isolated registries.
        jest.dontMock('../../ipc/mcp-servers');
        jest.dontMock('../../lib/preferences-store');
        jest.doMock('../../lib/e2e-gate', () => ({
          isE2eBuild: (): boolean => true,
        }));
        jest.doMock('../../lib/main-process-logging', () => ({
          logMainProcessError: jest.fn(),
          logMainProcessInfo: jest.fn(),
          logMainProcessWarn: jest.fn(),
          logMainProcessDebug: jest.fn(),
        }));
        jest.doMock('../config-store', () => ({
          mcpConfigRepository: {
            removalCandidates: (): Promise<{
              serverIds: string[];
              incomplete: boolean;
            }> => Promise.resolve({ serverIds: [], incomplete: false }),
          },
        }));
        const store = await import('../../lib/preferences-store');
        const { getPreferencesFilePath } = await import('../../lib/paths');
        const { listDeviceMcpRemovalCandidates } =
          await import('../../ipc/mcp-servers');
        // No saved preferences is authoritative absence: nothing pending.
        await expect(listDeviceMcpRemovalCandidates()).resolves.toEqual({
          candidates: [],
          incomplete: false,
        });
        // The second write keeps a last-good copy holding the receipt.
        for (let write = 0; write < 2; write += 1)
          await store.updatePreferencesFile(() => ({
            pendingInstalledItemUninstalls: [receipt],
          }));
        await store.flushPreferencesWrites();
        await expect(listDeviceMcpRemovalCandidates()).resolves.toEqual({
          candidates: [{ serverId, pendingUninstall: true }],
          incomplete: false,
        });
        await fs.writeFile(getPreferencesFilePath(), '{ damaged');
        await expect(listDeviceMcpRemovalCandidates()).resolves.toEqual({
          candidates: [{ serverId, pendingUninstall: true }],
          incomplete: true,
        });
        await store.flushPreferencesWrites().catch(() => undefined);
      });
    } finally {
      if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previous;
    }
  }, 30_000);
});
