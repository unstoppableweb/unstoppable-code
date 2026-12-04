/**
 * CAN-7973 golden: `core.script.definition.list` and `.get` through the real
 * desktop dispatcher and `core.script.definition` adapter, over a daemon
 * double. On macOS and Linux a resolved read of a workspace target goes to
 * the daemon on Electron main's script session; Windows, `project` targets
 * and the local layer stay in process. A daemon unreachable before the send
 * falls back in process; a reached daemon's refusal is the answer.
 *
 * `upsert` and `delete` of a workspace target follow on the same hosts, sent
 * with the caller's key bound to its principal, and never write in process
 * there: the daemon's answer, or its loss, is the answer, and a daemon that
 * is latched or can't be reached refuses the write as unavailable, so a
 * retry with the same key goes to the daemon's receipts and never runs twice.
 */
import type * as CorePlatform from '@canopy/core-platform';

const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
const mockQuery = jest.fn<Promise<unknown>, [string, unknown, unknown]>();
const mockInstruction = jest.fn<
  Promise<unknown>,
  [string, unknown, { metadata?: { idempotencyKey?: string } }]
>();
jest.mock('../../canopy-runtime/electron-daemon-access', () => ({
  getElectronDaemonConnections: (): unknown => ({
    get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
  }),
  getElectronDaemonFilesContext: (): Promise<unknown> =>
    Promise.resolve({ authorityId: 'local', canonicalDataRoot: '/unused' }),
}));
const mockNoteFallback = jest.fn();
let mockLatched = false;
jest.mock('../../canopy-runtime/electron-daemon-health', () => ({
  getElectronDaemonHealth: (): unknown => ({
    setConsumerEnabled: (): void => undefined,
    isLatched: (): boolean => mockLatched,
    noteFallback: (...args: unknown[]): void => {
      mockNoteFallback(...args);
    },
  }),
}));
let mockPlatform = 'darwin';
jest.mock('@canopy/core-platform', () => ({
  ...jest.requireActual<typeof CorePlatform>('@canopy/core-platform'),
  hostPlatformOperatingSystem: (): string => mockPlatform,
}));
jest.mock('../../services/labs-experiments-runtime', () => ({
  getLabsExperimentsService: (): unknown => ({
    getSnapshot: (): unknown => ({ ready: false, experiments: [] }),
  }),
}));
jest.mock('../../remote-control/host/bridge-window', () => ({
  resolveRemoteBridgeSender: (): unknown => null,
}));
jest.mock('../../lib/sidebar-items', () => ({
  readAllSidebarItems: (): Promise<unknown> => Promise.resolve({ items: [] }),
}));
jest.mock('../../lib/user-environment-store', () => ({
  readEnvironmentConfig: jest.fn(),
}));
jest.mock('../../lib/github-pat-env', () => ({
  readGitHubPatForExecution: jest.fn(),
}));
jest.mock('../../lib/linear-auth', () => ({ resolveLinearToken: jest.fn() }));
jest.mock('../../resource-monitor', () => ({
  getResourceMonitorService: (): unknown => ({
    registerProcess: (): unknown => ({ unregister: (): void => undefined }),
  }),
}));

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import type { CoreScriptDefinitionsHost } from '@canopy/core-runtime/node/script/core-script-definitions';
import type {
  CanopyCallerDescriptor,
  CoreScriptTarget,
} from '@canopy/protocol/canopy-core';
import {
  resetWorkCounters,
  snapshotWorkCounters,
} from '@canopy/desktop-shared/node/work-counters';
import { createCoreOperationAdapter } from '../../canopy-runtime/core-operation-adapter';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';

const READER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'renderer',
  authorityId: 'local',
  interfaceKind: 'desktop',
  grants: ['core.script.read'],
};
const ROOT: CoreScriptTarget = { kind: 'workspace-root', workspaceId: 'multi' };
const REPO: CoreScriptTarget = {
  kind: 'workspace-repo',
  workspaceId: 'multi',
  repoId: 'api',
};
const PROJECT: CoreScriptTarget = { kind: 'project', workspaceId: 'project' };

interface HostDouble {
  readonly host: CoreScriptDefinitionsHost;
  readonly resolve: jest.Mock;
  readonly inspect: jest.Mock;
  readonly readLocal: jest.Mock;
  readonly change: jest.Mock;
}

function createHostDouble(): HostDouble {
  const resolve = jest.fn(
    (): Promise<Record<string, never>> => Promise.resolve({}),
  );
  const inspect = jest.fn(
    (): Promise<{ resolved: Record<string, never>; layers: [] }> =>
      Promise.resolve({ resolved: {}, layers: [] }),
  );
  const readLocal = jest.fn(
    (): Promise<undefined> => Promise.resolve(undefined),
  );
  const change = jest.fn((): Promise<void> => Promise.resolve());
  const host: CoreScriptDefinitionsHost = {
    resolve,
    inspect,
    readLocal,
    localRevision: (): Promise<number> => Promise.resolve(1),
    change,
    errorCode: (): undefined => undefined,
  };
  return { host, resolve, inspect, readLocal, change };
}

function routes(): Record<string, number> {
  return Object.fromEntries(
    Object.entries(snapshotWorkCounters().route).filter(([key]) =>
      key.startsWith('scriptDefinitions.'),
    ),
  );
}

let root = '';
let runtime: DesktopCanopyDispatcher;
let double: HostDouble;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'c7973a-'));
  mockPlatform = 'darwin';
  mockLatched = false;
  mockNoteFallback.mockReset();
  mockQuery.mockReset();
  mockQuery.mockImplementation(
    (name: string): Promise<unknown> =>
      Promise.resolve(
        name === 'core.script.definition.get'
          ? {
              name: 'build',
              definition: null,
              layers: [],
              effectiveCommand: null,
            }
          : { definitions: [] },
      ),
  );
  mockInstruction.mockReset();
  mockInstruction.mockResolvedValue({ name: 'deploy' });
  mockGet.mockReset();
  mockGet.mockResolvedValue({
    client: {
      query: mockQuery,
      instruction: mockInstruction,
      signal: new AbortController().signal,
    },
  });
  resetWorkCounters();
  double = createHostDouble();
  runtime = createDesktopRuntime({
    operationAdapter: createCoreOperationAdapter({
      ledgerPath: (): string => join(root, 'ledger', 'operations.sqlite'),
    }),
    scriptDefinitionsHost: double.host,
    shutdownTimeoutMs: 25,
  });
});

afterEach(async () => {
  await runtime.shutdown();
  rmSync(root, { recursive: true, force: true });
});

function list(target: CoreScriptTarget, layer?: 'local'): Promise<unknown> {
  return runtime.query(
    'core.script.definition.list',
    { target, ...(layer && { layer }) },
    { caller: READER },
  );
}

function get(target: CoreScriptTarget): Promise<unknown> {
  return runtime.query(
    'core.script.definition.get',
    { target, name: 'build' },
    { caller: READER },
  );
}

describe('daemon script definition reads (CAN-7973)', () => {
  it('A1 darwin: a resolved list of a workspace-root target goes to the daemon', async () => {
    await list(ROOT);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockQuery.mock.calls[0]?.[0]).toBe('core.script.definition.list');
    expect(double.resolve).not.toHaveBeenCalled();
    expect(routes()).toEqual({ 'scriptDefinitions.list.daemon.served': 1 });
  });

  it('A2 linux: a get of a workspace-repo target goes to the daemon', async () => {
    mockPlatform = 'linux';
    await get(REPO);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockQuery.mock.calls[0]?.[0]).toBe('core.script.definition.get');
    expect(double.inspect).not.toHaveBeenCalled();
    expect(routes()).toEqual({ 'scriptDefinitions.get.daemon.served': 1 });
  });

  it('A3 win32: a list stays in process, counted direct', async () => {
    mockPlatform = 'win32';
    await list(ROOT);
    expect(double.resolve).toHaveBeenCalledTimes(1);
    expect(mockGet).not.toHaveBeenCalled();
    expect(routes()['scriptDefinitions.list.direct']).toBe(1);
  });

  it('A3b win32: a get stays in process, counted direct', async () => {
    mockPlatform = 'win32';
    await get(REPO);
    expect(double.inspect).toHaveBeenCalledTimes(1);
    expect(mockGet).not.toHaveBeenCalled();
    expect(routes()['scriptDefinitions.get.direct']).toBe(1);
  });

  it('A4 darwin: a project target stays in process, counted direct', async () => {
    await list(PROJECT);
    expect(double.resolve).toHaveBeenCalledTimes(1);
    expect(mockGet).not.toHaveBeenCalled();
    expect(routes()['scriptDefinitions.list.direct']).toBe(1);
  });

  it('A5 darwin: a local-layer list stays in process, counted direct', async () => {
    await list(ROOT, 'local');
    expect(double.readLocal).toHaveBeenCalledTimes(1);
    expect(mockGet).not.toHaveBeenCalled();
    expect(routes()['scriptDefinitions.list.direct']).toBe(1);
  });

  it('A6 darwin: a daemon unreachable before the send falls back in process and notes it', async () => {
    mockGet.mockRejectedValue(
      markUnreachable(new Error('down'), 'connection_lost'),
    );
    await list(ROOT);
    expect(mockNoteFallback).toHaveBeenCalledWith('scripts', 'connection_lost');
    expect(double.resolve).toHaveBeenCalledTimes(1);
    expect(routes()).toEqual({ 'scriptDefinitions.list.daemon.fallback': 1 });
  });

  it("A7 darwin: a reached daemon's refusal is the answer", async () => {
    mockQuery.mockRejectedValue(
      new CanopyClientError({
        kind: 'not_found',
        code: 'core.script.notFound',
        message: 'Repo api not found in project multi',
        retry: { kind: 'never' },
      }),
    );
    await expect(get(REPO)).rejects.toMatchObject({
      payload: { code: 'core.script.notFound' },
    });
    expect(double.inspect).not.toHaveBeenCalled();
    expect(routes()).toEqual({ 'scriptDefinitions.get.daemon.refused': 1 });
  });

  it('A8 darwin: the script session carries core.script.read', async () => {
    await list(ROOT);
    expect(mockGet).toHaveBeenCalledWith(
      expect.objectContaining({
        grants: expect.arrayContaining(['core.script.read']) as unknown,
      }),
      expect.anything(),
    );
  });
});

const WRITER: CanopyCallerDescriptor = {
  ...READER,
  grants: ['core.script.read', 'core.script.write'],
};
const OTHER_WRITER: CanopyCallerDescriptor = {
  ...WRITER,
  principalId: 'remote-user',
  clientInstanceId: 'remote',
};

// The daemon scopes keys per peer, so the caller's key is bound to its
// principal before it shares main's script session.
function boundKey(operation: string, principalId: string, key: string): string {
  return createHash('sha256')
    .update(`${operation}\0${principalId}\0${key}`)
    .digest('hex');
}

function upsert(
  target: CoreScriptTarget,
  caller: CanopyCallerDescriptor = WRITER,
): Promise<unknown> {
  return runtime.instruction(
    'core.script.definition.upsert',
    { target, name: 'deploy', value: 'echo deploy', expectedRevision: 3 },
    { caller, metadata: { idempotencyKey: 'write-key' } },
  );
}

function remove(target: CoreScriptTarget): Promise<unknown> {
  return runtime.instruction(
    'core.script.definition.delete',
    { target, name: 'deploy' },
    { caller: WRITER, metadata: { idempotencyKey: 'write-key' } },
  );
}

function sent(): { name: string; params: unknown; key: string | undefined }[] {
  return mockInstruction.mock.calls.map(([name, params, options]) => ({
    name,
    params,
    key: options.metadata?.idempotencyKey,
  }));
}

describe('daemon script definition writes (CAN-7973)', () => {
  it.each(['darwin', 'linux'])(
    "W1 %s: an upsert of a workspace-root target goes to the daemon with the caller's bound key",
    async (platform) => {
      mockPlatform = platform;
      await expect(upsert(ROOT)).resolves.toEqual({ name: 'deploy' });
      expect(sent()).toEqual([
        {
          name: 'core.script.definition.upsert',
          params: {
            target: ROOT,
            name: 'deploy',
            value: 'echo deploy',
            expectedRevision: 3,
          },
          key: boundKey(
            'core.script.definition.upsert',
            'local-desktop-user',
            'write-key',
          ),
        },
      ]);
      expect(double.change).not.toHaveBeenCalled();
      expect(routes()).toEqual({ 'scriptDefinitions.upsert.daemon.served': 1 });
    },
  );

  it('W2 darwin: a delete of a workspace-repo target goes to the daemon', async () => {
    await expect(remove(REPO)).resolves.toEqual({ name: 'deploy' });
    expect(sent()).toEqual([
      {
        name: 'core.script.definition.delete',
        params: { target: REPO, name: 'deploy' },
        key: boundKey(
          'core.script.definition.delete',
          'local-desktop-user',
          'write-key',
        ),
      },
    ]);
    expect(double.change).not.toHaveBeenCalled();
    expect(routes()).toEqual({ 'scriptDefinitions.delete.daemon.served': 1 });
  });

  it('W3 win32: an upsert writes in process, counted direct', async () => {
    mockPlatform = 'win32';
    await upsert(ROOT);
    expect(double.change).toHaveBeenCalledTimes(1);
    expect(mockGet).not.toHaveBeenCalled();
    expect(routes()).toEqual({ 'scriptDefinitions.upsert.direct': 1 });
  });

  it('W4 darwin: a delete of a project target writes in process, counted direct', async () => {
    await remove(PROJECT);
    expect(double.change).toHaveBeenCalledTimes(1);
    expect(mockGet).not.toHaveBeenCalled();
    expect(routes()).toEqual({ 'scriptDefinitions.delete.direct': 1 });
  });

  it('W5 darwin: a daemon unreachable before the send refuses as unavailable, writes nothing and notes it', async () => {
    mockGet.mockRejectedValue(
      markUnreachable(new Error('down'), 'connection_lost'),
    );
    await expect(upsert(ROOT)).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(mockNoteFallback).toHaveBeenCalledWith('scripts', 'connection_lost');
    expect(double.change).not.toHaveBeenCalled();
    expect(mockInstruction).not.toHaveBeenCalled();
    expect(routes()).toEqual({ 'scriptDefinitions.upsert.daemon.failed': 1 });
  });

  it("W6 darwin: a reached daemon's refusal is the answer", async () => {
    mockInstruction.mockRejectedValue(
      new CanopyClientError({
        kind: 'conflict',
        message: 'The project changed. Try again.',
        retry: { kind: 'never' },
      }),
    );
    await expect(upsert(ROOT)).rejects.toMatchObject({
      payload: { kind: 'conflict' },
    });
    expect(double.change).not.toHaveBeenCalled();
    expect(routes()).toEqual({ 'scriptDefinitions.upsert.daemon.failed': 1 });
  });

  it('W7 darwin: a write lost after the send is the answer, never written in process', async () => {
    mockInstruction.mockRejectedValue(
      markUnreachable(new Error('gone'), 'connection_lost'),
    );
    await expect(remove(ROOT)).rejects.toMatchObject({
      payload: { kind: 'internal' },
    });
    expect(mockInstruction).toHaveBeenCalledTimes(1);
    expect(double.change).not.toHaveBeenCalled();
    expect(mockNoteFallback).not.toHaveBeenCalled();
    expect(routes()).toEqual({ 'scriptDefinitions.delete.daemon.failed': 1 });
  });

  it("W8 darwin: two principals' writes with one key stay apart, and a retry replays", async () => {
    await expect(upsert(ROOT)).resolves.toEqual({ name: 'deploy' });
    await expect(upsert(ROOT, OTHER_WRITER)).resolves.toEqual({
      name: 'deploy',
    });
    await expect(upsert(ROOT)).resolves.toEqual({ name: 'deploy' });
    expect(sent().map(({ key }) => key)).toEqual([
      boundKey(
        'core.script.definition.upsert',
        'local-desktop-user',
        'write-key',
      ),
      boundKey('core.script.definition.upsert', 'remote-user', 'write-key'),
    ]);
  });

  it('W10 darwin: a latched daemon refuses a write as unavailable without connecting, writing nothing', async () => {
    mockLatched = true;
    await expect(remove(ROOT)).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockInstruction).not.toHaveBeenCalled();
    expect(double.change).not.toHaveBeenCalled();
    expect(routes()).toEqual({ 'scriptDefinitions.delete.daemon.failed': 1 });
  });

  it('W11 darwin: a retry of a key sent to the daemon is unavailable while the daemon is unreachable, never written in process', async () => {
    mockInstruction.mockRejectedValueOnce(
      markUnreachable(new Error('gone'), 'connection_lost'),
    );
    await expect(remove(ROOT)).rejects.toMatchObject({
      payload: { kind: 'internal' },
    });
    mockGet.mockRejectedValue(
      markUnreachable(new Error('down'), 'connection_lost'),
    );
    await expect(remove(ROOT)).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(mockInstruction).toHaveBeenCalledTimes(1);
    expect(double.change).not.toHaveBeenCalled();
    expect(routes()).toEqual({ 'scriptDefinitions.delete.daemon.failed': 2 });
  });

  it('W9 darwin: the script session carries core.script.write', async () => {
    await upsert(ROOT);
    expect(mockGet).toHaveBeenCalledWith(
      expect.objectContaining({
        grants: expect.arrayContaining(['core.script.write']) as unknown,
      }),
      expect.anything(),
    );
  });
});
