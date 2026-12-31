// CAN-9911 Run 1: an MCP probe (health.check, connection.test) that may have
// reached the daemon never runs again in Electron main. Only a failure before
// the send falls back in process, once.
import type { listSkillLanes } from '../../skills/resource-lanes';
import { registerDaemonTempwsRouteSuite } from '../../canopy-runtime/__tests__/daemon-tempws-route-suite';
import type * as SkillRoute from '../daemon-skill-catalog-route';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { createCoreMcpServerHandlers } from '@canopy/core-runtime/node/catalog/mcp-servers';
import {
  CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
  McpServerStatusConfigSchema,
} from '@canopy/protocol/canopy-core';
import { CanopyClientError } from '@canopy/core-client';
import { DAEMON_LEASE_REQUIRED_MESSAGE } from '@canopy/core-runtime/runtime/errors';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import type * as McpRoute from '../daemon-mcp-server-route';

const loadMcpRoute = (): Promise<typeof McpRoute> =>
  import('../daemon-mcp-server-route');

const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
const mockFilesContext = jest.fn<Promise<unknown>, []>();

jest.mock('../../canopy-runtime/electron-daemon-access', () => ({
  getElectronDaemonConnections: (): unknown => ({
    get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
  }),
  getElectronDaemonFilesContext: (): Promise<unknown> => mockFilesContext(),
}));
jest.mock('../../canopy-runtime/electron-daemon-health', () => ({
  getElectronDaemonHealth: (): unknown => ({
    setConsumerEnabled: (): void => undefined,
    isLatched: (): boolean => false,
    getHold: (): string => 'none',
    noteFallback: (): void => undefined,
  }),
}));
jest.mock('@canopy/core-platform', () => ({
  ...jest.requireActual<object>('@canopy/core-platform'),
  hostPlatformOperatingSystem: (): string => 'win32',
}));
jest.mock('../paths', () => ({
  ...jest.requireActual<object>('../paths'),
  getDataDir: (): string => mockDataDir,
}));
jest.mock('../main-process-logging', () => ({
  ...jest.requireActual<object>('../main-process-logging'),
  logMainProcessWarn: (): void => undefined,
}));

let mockDataDir = '/data';
const SERVER_ID = '66666666-6666-4666-8666-666666666666';
const PROBES = [
  ['health.check', 'checkMcpServerHealthInDaemon'],
  ['connection.test', 'testMcpServerConnectionInDaemon'],
] as const;

function session(
  instruction: jest.Mock,
  signal = new AbortController().signal,
): { client: unknown } {
  return {
    client: { instruction, manifest: { has: () => true }, signal },
  };
}

beforeEach(() => {
  mockGet.mockReset();
  mockFilesContext.mockReset();
  mockFilesContext.mockResolvedValue({
    authorityId: 'local',
    canonicalDataRoot: '/data',
  });
});

describe('MCP server auth facts (CAN-9911)', () => {
  const operation = 'core.catalog.mcpServer.status.list';
  const statusList = CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS[operation];
  const detectedList =
    CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS[
      'core.catalog.mcpServer.detected.list'
    ];
  const server = {
    serverId: SERVER_ID,
    transport: 'http',
    connectionStatus: 'unknown',
    reachability: 'unknown',
  } as const;
  const detected = {
    key: SERVER_ID,
    source: 'standalone',
    serverName: 'example',
    displayName: 'Example',
    type: 'http',
    enabled: true,
    authStatusLabel: 'Example',
    canConnect: true,
  };
  const expiresAt = '2026-12-15T12:00:00.000Z';

  it('takes no filters and permits JSON extensions to status results', () => {
    expect(statusList.params.parse({})).toStrictEqual({});
    expect(statusList.params.safeParse({ serverId: SERVER_ID }).success).toBe(
      false,
    );
    const config = {
      configId: 'a',
      authStatus: 'connected',
      extra: { revision: 1 },
    };
    const result = {
      statuses: [{ ...server, configs: [config], extra: 1 }],
      extra: true,
    };
    expect(statusList.result.parse(result)).toStrictEqual(result);
  });

  it.each([
    ['missing authStatus', {}],
    ['unknown authStatus', { authStatus: 'unknown' }],
    ['string canRefresh', { authStatus: 'expired', canRefresh: 'false' }],
    ['null canRefresh', { authStatus: 'expired', canRefresh: null }],
    ['numeric expiresAt', { authStatus: 'connected', expiresAt: 123 }],
    ['null expiresAt', { authStatus: 'connected', expiresAt: null }],
    [
      'oversized expiresAt',
      { authStatus: 'connected', expiresAt: 'x'.repeat(513) },
    ],
    [
      'non-JSON extension',
      { authStatus: 'error', extra: (): boolean => false },
    ],
  ] as const)('rejects %s in status and detected results', (_name, facts) => {
    const config = { configId: 'a', ...facts };
    expect(
      statusList.result.safeParse({
        statuses: [{ ...server, configs: [config] }],
      }).success,
    ).toBe(false);
    expect(
      detectedList.result.safeParse({
        servers: [{ ...detected, ...facts }],
        warnings: [],
      }).success,
    ).toBe(false);
  });

  type StorageFailure =
    McpRoute.DesktopMcpServerStatusConfig['secureStorageFailure'];

  // A desktop consumer needs no credential read or clock comparison. A newer
  // status unknown to the consumer must never trigger a sign-in prompt.
  function authDecision(facts: {
    authStatus: string;
    canRefresh?: boolean;
    secureStorageFailure?: StorageFailure;
  }): { valid: boolean; needsSignIn: boolean } {
    const { authStatus, canRefresh, secureStorageFailure } = facts;
    return {
      valid:
        authStatus === 'connected' ||
        (authStatus === 'expired' && canRefresh === true),
      needsSignIn:
        authStatus === 'not_connected' ||
        (authStatus === 'expired' && !canRefresh) ||
        (authStatus === 'error' && !secureStorageFailure),
    };
  }

  it('keeps an unfamiliar status non-actionable', () => {
    expect(authDecision({ authStatus: 'unknown', canRefresh: true })).toEqual({
      valid: false,
      needsSignIn: false,
    });
  });

  const secureStorageFailure = {
    version: 1,
    code: 'SECURE_STORAGE_READ_UNAVAILABLE',
    operation: 'read',
    state: 'locked',
    backend: null,
    retryable: true,
  } satisfies StorageFailure;
  it.each([
    {
      facts: { authStatus: 'connected', expiresAt },
      valid: true,
      needsSignIn: false,
    },
    {
      facts: { authStatus: 'expired', canRefresh: true, expiresAt },
      valid: true,
      needsSignIn: false,
    },
    {
      facts: { authStatus: 'expired', canRefresh: false },
      valid: false,
      needsSignIn: true,
    },
    { facts: { authStatus: 'expired' }, valid: false, needsSignIn: true },
    { facts: { authStatus: 'not_connected' }, valid: false, needsSignIn: true },
    { facts: { authStatus: 'error' }, valid: false, needsSignIn: true },
    {
      facts: { authStatus: 'error', secureStorageFailure },
      valid: false,
      needsSignIn: false,
    },
    {
      facts: { authStatus: 'not_configured' },
      valid: false,
      needsSignIn: false,
    },
    { facts: { authStatus: 'unsupported' }, valid: false, needsSignIn: false },
  ] as const)(
    'forwards $facts through the daemon and desktop route',
    async ({ facts, valid, needsSignIn }) => {
      const {
        listMcpServerStatusesInDaemon,
        projectDesktopMcpServerStatusConfig,
      } = await loadMcpRoute();
      const detectedResult = {
        servers: [{ ...detected, ...facts }],
        warnings: [],
      };
      expect(detectedList.result.parse(detectedResult)).toStrictEqual(
        detectedResult,
      );

      const input = { configId: 'a', ...facts };
      const config = McpServerStatusConfigSchema.parse(input);
      expect(config).toStrictEqual(input);
      const { queries } = createCoreMcpServerHandlers({
        listStatuses: () =>
          Promise.resolve([{ ...server, configs: [{ ...config }] }]),
        loadIndex: jest.fn(),
        loadServer: jest.fn(),
        saveServer: jest.fn(),
        deleteServer: jest.fn(),
        planDelete: jest.fn(),
        setConfigEnabled: jest.fn(),
        checkHealth: jest.fn(),
        testConnection: jest.fn(),
        getTools: jest.fn(),
        listDetected: jest.fn(),
      });
      const signal = new AbortController().signal;
      const query = jest.fn(async (name: typeof operation, params: unknown) => {
        const reply = await queries[name](statusList.params.parse(params), {
          requestId: 'status',
          metadata: {},
          signal,
          caller: {
            authorityId: 'local',
            interfaceKind: 'desktop',
            clientInstanceId: 'electron-main:mcp-servers',
            principalId: 'local-desktop-user',
            grants: ['core.catalog.read'],
          },
        });
        const wire = statusList.result.parse(reply);
        expect(wire).toStrictEqual({
          statuses: [{ ...server, configs: [input] }],
        });
        const desktop = projectDesktopMcpServerStatusConfig(
          wire.statuses[0].configs[0],
          'main',
        );
        expect(desktop).toStrictEqual(input);
        expect(authDecision(desktop)).toEqual({
          valid,
          needsSignIn,
        });
        return wire;
      });
      mockGet.mockResolvedValue({
        client: { query, signal, manifest: { has: () => true } },
      });
      const inProcess = jest.fn();
      const result = await listMcpServerStatusesInDaemon(inProcess);
      expect(query).toHaveBeenCalledWith(operation, {});
      expect(inProcess).not.toHaveBeenCalled();
      expect(result.servedByDaemon).toBe(true);
      const projected = result.value[0].configs[0];
      expect(projected).not.toHaveProperty('secureStorageFailure');
      expect(projected).toMatchObject({
        configId: 'a',
        authStatus: facts.authStatus,
      });
      for (const key of ['canRefresh', 'expiresAt'] as const) {
        if (key in config) expect(projected).toHaveProperty(key, config[key]);
        else expect(projected).not.toHaveProperty(key);
      }
    },
  );

  it('omits explicitly undefined refresh and expiry fields on the desktop', async () => {
    const { listMcpServerStatusesInDaemon } = await loadMcpRoute();
    const config = { configId: 'a', authStatus: 'expired' };
    const query = jest.fn().mockResolvedValue({
      statuses: [
        {
          ...server,
          configs: [{ ...config, canRefresh: undefined, expiresAt: undefined }],
        },
      ],
    });
    mockGet.mockResolvedValue({
      client: {
        query,
        signal: new AbortController().signal,
        manifest: { has: () => true },
      },
    });
    await expect(
      listMcpServerStatusesInDaemon(jest.fn()),
    ).resolves.toStrictEqual({
      servedByDaemon: true,
      value: [{ ...server, configs: [config] }],
    });
  });
});

describe('MCP probes after an ambiguous daemon send (CAN-9911)', () => {
  it.each(PROBES)(
    '%s: a reply lost after the send never replays the probe in main',
    async (name, method) => {
      const probe = (await loadMcpRoute())[method];
      const instruction = jest.fn(() =>
        Promise.reject(
          markUnreachable(new Error('socket closed'), 'connection_lost'),
        ),
      );
      mockGet.mockResolvedValue(session(instruction));
      const inProcess = jest.fn();
      await expect(probe(SERVER_ID, undefined, inProcess)).rejects.toThrow(
        `Core daemon connection dropped before confirming core.catalog.mcpServer.${name}`,
      );
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it.each(PROBES)(
    '%s: a session that closes while the probe is in flight never replays it in main',
    async (_name, method) => {
      const probe = (await loadMcpRoute())[method];
      const closed = new AbortController();
      const instruction = jest.fn(() => {
        closed.abort();
        return Promise.reject(new Error('session closed'));
      });
      mockGet.mockResolvedValue(session(instruction, closed.signal));
      const inProcess = jest.fn();
      await expect(probe(SERVER_ID, undefined, inProcess)).rejects.toThrow(
        /Core daemon connection dropped before confirming/,
      );
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it.each(PROBES)(
    '%s: a daemon unreachable before the send still runs the probe in main exactly once',
    async (_name, method) => {
      const probe = (await loadMcpRoute())[method];
      const inProcess = jest.fn(() => Promise.resolve({ serverId: SERVER_ID }));
      mockFilesContext.mockRejectedValueOnce(
        new Error('daemon is not running'),
      );
      await expect(
        probe(SERVER_ID, undefined, inProcess as never),
      ).resolves.toEqual({
        value: { serverId: SERVER_ID },
        servedByDaemon: false,
      });
      expect(mockGet).not.toHaveBeenCalled();

      mockGet.mockRejectedValueOnce(
        markUnreachable(new Error('connect ECONNREFUSED'), 'host_unavailable'),
      );
      await expect(
        probe(SERVER_ID, undefined, inProcess as never),
      ).resolves.toMatchObject({ servedByDaemon: false });
      expect(inProcess).toHaveBeenCalledTimes(2);
    },
  );

  // Run 2: the daemon's lease fence answers a call whose lease expired after
  // admission with an uncoded not_found while the connection stays open; the
  // probe may already have run, so only the pre-admission refusal falls back.
  it.each(PROBES)(
    '%s: a lease that expires while the probe is in flight never replays it in main',
    async (_name, method) => {
      const probe = (await loadMcpRoute())[method];
      const instruction = jest.fn(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            message: 'The client lease expired.',
            retry: { kind: 'never' },
          }),
        ),
      );
      mockGet.mockResolvedValue(session(instruction));
      const inProcess = jest.fn();
      await expect(probe(SERVER_ID, undefined, inProcess)).rejects.toThrow(
        'The client lease expired.',
      );
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it.each(PROBES)(
    '%s: a lease refused before admission still runs the probe in main exactly once',
    async (_name, method) => {
      const probe = (await loadMcpRoute())[method];
      const instruction = jest.fn(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' },
          }),
        ),
      );
      mockGet.mockResolvedValue(session(instruction));
      const inProcess = jest.fn(() => Promise.resolve({ serverId: SERVER_ID }));
      await expect(
        probe(SERVER_ID, undefined, inProcess as never),
      ).resolves.toEqual({
        value: { serverId: SERVER_ID },
        servedByDaemon: false,
      });
      expect(inProcess).toHaveBeenCalledTimes(1);
    },
  );
});

jest.mock('../../skills/resource-lanes', () => ({
  skillResourceContextEnabled: (): boolean => mockGate,
  listSkillLanes: async (
    _request: unknown,
    fetch: Parameters<typeof listSkillLanes>[1],
  ): ReturnType<typeof listSkillLanes> => {
    const page = await fetch(
      { kind: 'organization', organizationId: 'org-7' },
      'lane+cursor',
      '"v1"',
    );
    if (page.status !== 'fresh') throw new Error('Expected a fresh page');
    return page.body;
  },
}));
jest.mock('../../skills/lock-file', () => ({
  skillLockMigrationSettled: (): Promise<void> => Promise.resolve(),
}));
const mockAudit = jest.fn(() => Promise.resolve({}));
jest.mock('../../skills/risk', () => ({
  fetchRiskAssessment: mockAudit,
}));
let mockGate = false;

describe('CAN-9911 skill reads on the Windows desktop route', () => {
  const skill = { sourceId: 'custom:app', skillName: 'alpha' };
  const body = '\uFEFFBody\r\n';
  const fallback = jest.fn(() =>
    Promise.resolve({
      success: true,
      data: { frontmatter: {}, body },
    }),
  );
  const main = jest.fn();
  const context: CanopyHandlerContext = {
    requestId: 'read',
    metadata: {},
    signal: new AbortController().signal,
    caller: {
      authorityId: 'local-desktop',
      interfaceKind: 'desktop' as const,
      clientInstanceId: 'electron-web-contents:1',
      principalId: 'local-desktop-user',
      grants: ['core.catalog.read'],
    },
  };
  const query = jest.fn();
  beforeEach(() => {
    mockGate = false;
    main.mockReset();
    fallback.mockClear();
    query.mockReset();
    mockGet.mockResolvedValue({
      client: { query, signal: new AbortController().signal },
    });
  });
  const routes = (): Promise<typeof SkillRoute> =>
    import('../daemon-skill-catalog-route');
  it('sends each read as main and keeps the Portal in process', async () => {
    const { withDaemonSkillReads } = await routes();
    const handlers = withDaemonSkillReads({
      'core.catalog.skill.read': main,
      'core.catalog.skill.files.list': main,
      'core.catalog.skill.file.read': main,
      'core.catalog.skill.discover': main,
    });
    query
      .mockResolvedValueOnce({ body })
      .mockResolvedValueOnce({ files: [] })
      .mockResolvedValueOnce({ content: body })
      .mockResolvedValueOnce({
        source: 'o/r',
        skills: [],
        riskInfo: { alpha: { level: 'unknown', socketAlerts: null } },
      });
    await handlers['core.catalog.skill.read']({ skill }, context);
    await handlers['core.catalog.skill.files.list']({ skill }, context);
    await handlers['core.catalog.skill.file.read'](
      { skill, filePath: 'f' },
      context,
    );
    await expect(
      handlers['core.catalog.skill.discover']({ source: 'o/r' }, context),
    ).resolves.toMatchObject({ riskInfo: {} });
    expect(mockAudit).toHaveBeenCalledWith('o/r', ['alpha']);
    expect(query.mock.calls).toEqual([
      ['core.catalog.skill.read', { skill }],
      ['core.catalog.skill.files.list', { skill }],
      ['core.catalog.skill.file.read', { skill, filePath: 'f' }],
      ['core.catalog.skill.discover', { source: 'o/r' }],
    ]);
    expect(mockGet.mock.calls.map(([caller]) => caller)).toEqual(
      Array(4).fill(
        expect.objectContaining({
          interfaceKind: 'desktop',
          grants: ['core.catalog.read'],
        }),
      ),
    );
    expect(main).not.toHaveBeenCalled();
    await handlers['core.catalog.skill.read'](
      { skill },
      { ...context, caller: { ...context.caller, interfaceKind: 'portal' } },
    );
    expect(main).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(4);
  });
  it('projects skills:load and skills:read-content without a second local read and defers richer sharing metadata', async () => {
    const { loadWindowSkills, readWindowSkill } = await routes();
    const local = jest.fn(() => Promise.resolve({ success: true, data: [] }));
    const row = {
      ...skill,
      origin: 'custom',
      source: '',
      description: 'D',
      installedAt: '',
      updatedAt: 'now',
      updateAvailable: false,
    };
    query
      .mockResolvedValueOnce({ skills: [row] })
      .mockResolvedValueOnce({ body, frontmatter: {}, truncated: false });
    await expect(loadWindowSkills(local)).resolves.toMatchObject({
      success: true,
      data: [{ name: 'alpha', custom: true, description: 'D' }],
    });
    await expect(readWindowSkill(skill, fallback)).resolves.toEqual({
      success: true,
      data: { body, frontmatter: {} },
    });
    expect(query.mock.calls).toEqual([
      ['core.catalog.skill.list', {}],
      ['core.catalog.skill.read', { skill }],
    ]);
    expect(local).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    query.mockResolvedValueOnce({
      skills: [{ ...row, cloudShare: { role: 'author' } }],
    });
    await loadWindowSkills(local);
    expect(local).toHaveBeenCalledTimes(1);
  });
  it('declines on an outage, rollback or recovery without writing to the skills store', async () => {
    const { readWindowSkill, loadWindowSkills } = await routes();
    const fs = await import('node:fs');
    const path = await import('node:path');
    const root = fs.mkdtempSync(
      path.join((await import('node:os')).tmpdir(), 'skill-down-'),
    );
    mockDataDir = root;
    try {
      mockFilesContext.mockResolvedValue({
        authorityId: 'local',
        canonicalDataRoot: root,
      });
      mockGet.mockRejectedValueOnce(
        markUnreachable(new Error('down'), 'connection_lost'),
      );
      const original = JSON.stringify(await fallback());
      fallback.mockClear();
      await expect(readWindowSkill(skill, fallback)).resolves.toMatchObject({
        success: false,
      });
      expect(fallback).not.toHaveBeenCalled();
      const load = jest.fn();
      mockGet.mockRejectedValueOnce(
        markUnreachable(new Error('down'), 'connection_lost'),
      );
      await expect(loadWindowSkills(load)).resolves.toMatchObject({
        success: false,
      });
      expect(load).not.toHaveBeenCalled();
      query.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'unavailable',
          code: 'core.catalog.skillsUnavailable',
          message: 'declined',
          retry: { kind: 'same_request' },
        }),
      );
      expect(JSON.stringify(await readWindowSkill(skill, fallback))).toBe(
        original,
      );
      mockGate = true;
      expect(JSON.stringify(await readWindowSkill(skill, fallback))).toBe(
        original,
      );
      expect(fallback).toHaveBeenCalledTimes(2);
      expect(query).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(root)).toEqual([]);
    } finally {
      mockDataDir = '/data';
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses the main shared-skill lane request when the daemon lacks list (CAN-9911)', async () => {
    const page = { skills: [], nextCursor: 'next' };
    const conditional = jest
      .fn()
      .mockResolvedValue({ status: 'fresh', body: page });
    mockGate = true;
    mockGet.mockResolvedValue({ client: { manifest: { has: () => false } } });
    // A list needs neither the installed skill store nor the resource policy service.
    jest.doMock('../../skills/paths', () => ({}));
    jest.doMock('../resource-context', () => ({}));
    jest.doMock('../../skills/skill-install-context', () => ({}));
    jest.doMock('../canopy-cloud-account-store', () => ({
      peekCanopyCloudAccountId: (): string => 'account',
    }));
    jest.doMock('../../canopy-cloud/client', () => ({
      ...jest.requireActual<object>('../../canopy-cloud/client'),
      assertCanopyCloudCapability: (): Promise<void> => Promise.resolve(),
      requestCanopyCloudJsonConditional: conditional,
    }));
    try {
      await jest.isolateModulesAsync(async () => {
        const { listSharedSkillsViaDaemon } =
          await import('../daemon-skill-shared-route');
        const { listSharedSkills } =
          await import('../../skills/canopy-server-client');
        const request = {
          serverId: 'server',
          limit: 5,
          cursor: 'merged',
          query: 'a & b',
          createdBy: 'me',
        } as const;
        await listSharedSkills(request);
        await expect(
          listSharedSkillsViaDaemon({ sender: { id: 7 } }, request),
        ).resolves.toEqual(page);
        expect(mockGet).toHaveBeenCalledTimes(1);
        expect(conditional).toHaveBeenCalledTimes(2);
        expect(conditional.mock.calls[1]).toEqual(conditional.mock.calls[0]);
        expect(conditional).toHaveBeenCalledWith(
          expect.stringContaining(
            '/skills?limit=5&cursor=lane%2Bcursor&q=a+%26+b&createdBy=me&shareScope=organization&organizationId=org-7',
          ),
          { etag: '"v1"' },
        );
      });
    } finally {
      mockGate = false;
      jest.dontMock('../../skills/paths');
      jest.dontMock('../resource-context');
      jest.dontMock('../../skills/skill-install-context');
      jest.dontMock('../canopy-cloud-account-store');
      jest.dontMock('../../canopy-cloud/client');
    }
  });
});

registerDaemonTempwsRouteSuite();
