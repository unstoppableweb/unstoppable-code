// CAN-9911 Run 1: an MCP probe (health.check, connection.test) that may have
// reached the daemon never runs again in Electron main. Only a failure before
// the send falls back in process, once.
import type * as SkillRoute from '../daemon-skill-catalog-route';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { CanopyClientError } from '@canopy/core-client';
import { DAEMON_LEASE_REQUIRED_MESSAGE } from '@canopy/core-runtime/runtime/errors';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import {
  checkMcpServerHealthInDaemon,
  testMcpServerConnectionInDaemon,
} from '../daemon-mcp-server-route';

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
  ['health.check', checkMcpServerHealthInDaemon],
  ['connection.test', testMcpServerConnectionInDaemon],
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

describe('MCP probes after an ambiguous daemon send (CAN-9911)', () => {
  it.each(PROBES)(
    '%s: a reply lost after the send never replays the probe in main',
    async (name, probe) => {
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
    async (_name, probe) => {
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
    async (_name, probe) => {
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
    async (_name, probe) => {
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
    async (_name, probe) => {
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
});
