/**
 * CAN-6986: a reopened app that finds a daemon it did not spawn takes it over
 * from its dead owner before opening the owner session. A running owner stays
 * retryable; a refused user, or a daemon that does not offer the takeover,
 * means this app is not the owner.
 */
const mockIsSpawnedDaemon = jest.fn<Promise<boolean>, [AbortSignal]>();
const mockOwnerConnect = jest.fn<Promise<unknown>, [unknown]>();
const mockSend = jest.fn<Promise<void>, [string]>();
const mockClaimInstruction = jest.fn<Promise<unknown>, [string, unknown]>();
const mockClaimOffered = jest.fn<boolean, []>();
const mockClaimClose = jest.fn<Promise<void>, []>();
const mockConnectClaim = jest.fn<Promise<unknown>, [unknown]>();
const mockHost = {
  authorityId: 'authority-1',
  launch: {
    dataRootHash: 'a'.repeat(64),
    ports: { descriptor: {}, supervisor: {} },
  },
  owner: {
    isSpawnedDaemon: (signal: AbortSignal): Promise<boolean> =>
      mockIsSpawnedDaemon(signal),
    hasSpawned: (): boolean => true,
    connect: (options: unknown): Promise<unknown> => mockOwnerConnect(options),
    claim: async (
      _signal: AbortSignal,
      send: (secret: string) => Promise<void>,
    ): Promise<void> => {
      await send('b'.repeat(64));
      await mockSend('b'.repeat(64));
    },
    connectClaim: (options: unknown): Promise<unknown> =>
      mockConnectClaim(options),
  },
};
let mockNow = 1_000_000;
const mockSleeps: number[] = [];
jest.mock('node:timers/promises', () => ({
  ...jest.requireActual<object>('node:timers/promises'),
  setTimeout: (ms: number): Promise<void> => {
    mockSleeps.push(ms);
    mockNow += ms;
    return Promise.resolve();
  },
}));
jest.mock('../electron-daemon-access', () => ({
  getElectronDaemonHost: (): Promise<unknown> => Promise.resolve(mockHost),
  peekElectronDaemonHost: (): unknown => mockHost,
}));
jest.mock('@canopy/core-client/node', () => ({
  ...jest.requireActual<object>('@canopy/core-client/node'),
  probeCanopyDaemon: async (options: {
    connect: (endpoint: unknown, setup: unknown) => Promise<unknown>;
  }): Promise<unknown> => ({
    kind: 'live',
    descriptor: {},
    value: await options.connect(
      { kind: 'socket', path: '/run/core.sock', auth: {} },
      { timeoutMs: 1_000, signal: new AbortController().signal },
    ),
  }),
}));
jest.mock('../electron-daemon-connection', () => ({
  ...jest.requireActual<object>('../electron-daemon-connection'),
  createElectronDaemonConnectionService: (options: {
    attach: (signal: AbortSignal) => Promise<unknown>;
  }): unknown => ({
    get: async (): Promise<unknown> => ({
      client: await options.attach(new AbortController().signal),
    }),
    dispose: (): Promise<void> => Promise.resolve(),
  }),
}));

import { CanopyClientError } from '@canopy/core-client';
import { CORE_RUNTIME_CLAIM_OWNER_CODES } from '@canopy/protocol/canopy-core';
import {
  disposeDaemonPipelineOwner,
  getDaemonPipelineOwnerClient,
  isDaemonOwnerUnavailable,
  OWNER_CLAIM_RETRY,
} from '../electron-daemon-owner';

const ownerClient = { close: (): Promise<void> => Promise.resolve() };

type ClaimCode =
  (typeof CORE_RUNTIME_CLAIM_OWNER_CODES)[keyof typeof CORE_RUNTIME_CLAIM_OWNER_CODES];

function refusal(code: ClaimCode, retry: 'never' | 'same_request'): Error {
  return new CanopyClientError({
    kind: retry === 'never' ? 'permission_denied' : 'unavailable',
    code,
    message: 'Refused.',
    retry:
      retry === 'never'
        ? { kind: 'never' }
        : { kind: 'same_request', delayMs: 2000 },
  });
}

beforeEach(() => {
  mockSleeps.length = 0;
  jest.spyOn(Date, 'now').mockImplementation(() => mockNow);
  mockIsSpawnedDaemon.mockReset();
  mockOwnerConnect.mockReset().mockResolvedValue(ownerClient);
  mockSend.mockReset().mockResolvedValue(undefined);
  mockClaimInstruction.mockReset().mockResolvedValue({ ownerGeneration: 1 });
  mockClaimOffered.mockReset().mockReturnValue(true);
  mockClaimClose.mockReset().mockResolvedValue(undefined);
  mockConnectClaim.mockReset().mockResolvedValue({
    manifest: {
      has: (kind: string, name: string): boolean =>
        kind === 'operations' &&
        name === 'core.runtime.claimOwner' &&
        mockClaimOffered(),
    },
    instruction: (name: string, params: unknown): Promise<unknown> =>
      mockClaimInstruction(name, params),
    close: (): Promise<void> => mockClaimClose(),
  });
});

afterAll(async () => {
  await disposeDaemonPipelineOwner();
});

describe('Electron daemon owner takeover (CAN-6986)', () => {
  it('takes over a daemon it did not spawn, then opens the owner session', async () => {
    mockIsSpawnedDaemon.mockResolvedValueOnce(false).mockResolvedValue(true);

    await expect(getDaemonPipelineOwnerClient()).resolves.toBe(ownerClient);
    expect(mockConnectClaim).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: { kind: 'socket', path: '/run/core.sock', auth: {} },
        clientName: 'desktop',
      }),
    );
    expect(mockClaimInstruction).toHaveBeenCalledWith(
      'core.runtime.claimOwner',
      { secret: 'b'.repeat(64) },
    );
    expect(mockClaimClose).toHaveBeenCalledTimes(1);
    expect(mockOwnerConnect).toHaveBeenCalledTimes(1);
  });

  it('waits for a quitting owner, then takes over', async () => {
    // The attach check, then the check after each of the two refusals, find
    // another owner; the check after the accepted claim finds this launch.
    mockIsSpawnedDaemon
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    mockClaimInstruction
      .mockRejectedValueOnce(
        refusal(CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive, 'same_request'),
      )
      .mockRejectedValueOnce(
        refusal(CORE_RUNTIME_CLAIM_OWNER_CODES.ownerUnknown, 'same_request'),
      );

    await expect(getDaemonPipelineOwnerClient()).resolves.toBe(ownerClient);
    expect(mockClaimInstruction).toHaveBeenCalledTimes(3);
    expect(mockSleeps).toEqual([2_000, 2_000]);
    expect(mockClaimClose).toHaveBeenCalledTimes(1);
  });

  it('stops retrying a running owner at the cap, says so, and then fails fast', async () => {
    mockIsSpawnedDaemon.mockResolvedValue(false);
    mockClaimInstruction.mockRejectedValue(
      refusal(CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive, 'same_request'),
    );

    const error = await getDaemonPipelineOwnerClient().catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(CanopyClientError);
    expect(error).toMatchObject({
      payload: {
        kind: 'failed_precondition',
        message:
          'Another app window still owns the background service. Quit it, then try again.',
        retry: { kind: 'never' },
      },
    });
    expect(isDaemonOwnerUnavailable(error)).toBe(true);
    expect(mockClaimInstruction).toHaveBeenCalledTimes(
      OWNER_CLAIM_RETRY.attempts,
    );
    expect(mockSleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(
      OWNER_CLAIM_RETRY.budgetMs,
    );
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockOwnerConnect).not.toHaveBeenCalled();

    mockClaimInstruction.mockClear();
    mockSleeps.length = 0;
    await expect(getDaemonPipelineOwnerClient()).rejects.toMatchObject({
      payload: { kind: 'failed_precondition' },
    });
    expect(mockClaimInstruction).toHaveBeenCalledTimes(1);
    expect(mockSleeps).toEqual([]);

    mockIsSpawnedDaemon.mockReset();
    mockIsSpawnedDaemon.mockResolvedValueOnce(false).mockResolvedValue(true);
    mockClaimInstruction.mockReset().mockResolvedValue({ ownerGeneration: 1 });
    await expect(getDaemonPipelineOwnerClient()).resolves.toBe(ownerClient);
  });

  it('treats a refused user as not the owner', async () => {
    mockIsSpawnedDaemon.mockResolvedValue(false);
    mockClaimInstruction.mockRejectedValue(
      refusal(CORE_RUNTIME_CLAIM_OWNER_CODES.peerRefused, 'never'),
    );

    const error = await getDaemonPipelineOwnerClient().catch(
      (thrown: unknown) => thrown,
    );
    expect(isDaemonOwnerUnavailable(error)).toBe(true);
    expect(mockOwnerConnect).not.toHaveBeenCalled();
  });

  it('treats a daemon that does not offer the takeover as not the owner', async () => {
    mockIsSpawnedDaemon.mockResolvedValue(false);
    mockClaimOffered.mockReturnValue(false);

    const error = await getDaemonPipelineOwnerClient().catch(
      (thrown: unknown) => thrown,
    );
    expect(isDaemonOwnerUnavailable(error)).toBe(true);
    expect(mockClaimInstruction).not.toHaveBeenCalled();
    expect(mockOwnerConnect).not.toHaveBeenCalled();
  });
});
