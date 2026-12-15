// CAN-9911 Run 1: an MCP probe (health.check, connection.test) that may have
// reached the daemon never runs again in Electron main. Only a failure before
// the send falls back in process, once.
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
  getDataDir: (): string => '/data',
}));
jest.mock('../main-process-logging', () => ({
  ...jest.requireActual<object>('../main-process-logging'),
  logMainProcessWarn: (): void => undefined,
}));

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
