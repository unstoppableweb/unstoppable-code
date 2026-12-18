// ---------------------------------------------------------------------------
// Messaging desktop setup, web side (CAN-9002, for every channel).
//
// Pins the one place the web gets a desktop ready for a messaging channel,
// which Slack, Telegram and the webhook all go through before their own
// step: the channel must be offered to the account (each channel's own
// rule, nothing else), the key must be a full, active account's, the relay
// device must be the account's own install, and hosted admission must admit
// it; a computer already paired is admitted again and not paired twice
// unless the desktop asks to repair; a fresh one is paired through the
// shared admission, slot and pairer and answered with its agent remote id;
// and Slack's desktop-connect is this same core plus its intent. A break
// pairs a computer for a channel the account doesn't have, pairs another
// account's device, pairs twice, or leaves Telegram and webhooks depending
// on Slack.
// ---------------------------------------------------------------------------

const mockGates = {
  slack: jest.fn<Promise<boolean>, [unknown]>(),
  telegram: jest.fn<Promise<boolean>, [unknown]>(),
  webhook: jest.fn<Promise<boolean>, [unknown]>(),
  'bot-triggers': jest.fn<Promise<boolean>, [unknown]>(),
};

jest.mock('@/lib/logger', () => {
  const quiet = {
    debug: (): void => undefined,
    info: (): void => undefined,
    warn: (): void => undefined,
    error: (): void => undefined,
  };
  return { loggerFor: () => quiet, logger: quiet };
});
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: jest.fn(),
  isGuestPrincipal: (user: { apiKeySource?: string; isAnonymous: boolean }) =>
    user.apiKeySource === 'GUEST' || user.isAnonymous,
}));
jest.mock('@/lib/device-relay/hosted-token', () => ({}));
jest.mock('@/lib/device-relay/install-binding', () => ({}));
jest.mock('@/lib/mcp-server/remotes/direct/admission-user', () => ({}));
jest.mock('@/lib/mcp-server/remotes/direct/hosted-device', () => ({}));
jest.mock('@/lib/mcp-server/remotes/direct/hosted-pairing', () => ({}));
jest.mock('@/lib/mcp-server/remotes/direct/runtime', () => ({}));
jest.mock('@/lib/slack/link/intents', () => ({}));
jest.mock('@/lib/feature-flags/slack-mentions', () => ({
  isSlackMentionsEnabledFor: (user: unknown) => mockGates.slack(user),
}));
jest.mock('@/lib/telegram/settings', () => ({
  telegramOffered: (user: unknown) => mockGates.telegram(user),
}));
jest.mock('@/lib/messaging-channels/webhook/offered', () => ({
  webhookOffered: (user: unknown) => mockGates.webhook(user),
}));
jest.mock('@/lib/feature-flags/bot-triggers', () => ({
  isBotTriggersEnabledFor: (user: unknown) => mockGates['bot-triggers'](user),
}));

import {
  messagingDesktopSetupRequestSchema,
  type MessagingDesktopSetupTarget,
} from '@canopy/protocol/messaging-channels/desktop-setup';
import { desktopSetupChannelOffered } from '../channel-gates';
import { messagingDesktopSetupResponse, readDesktopSetupBody } from '../http';
import {
  prepareDesktopSetup,
  runDesktopSetup,
  type DesktopSetupDeps,
} from '../service';
import {
  runSlackDesktopConnect,
  type DesktopConnectDeps,
} from '@/lib/slack/link/desktop-connect';

const DEVICE_ID = 'd'.repeat(22);
const INSTALL_ID = '00000000-0000-4000-8000-0000000000aa';
const ROOT_DEVICE = 'r'.repeat(22);
const REMOTE_ID = '66666666-6666-4666-8666-666666666666';
const USER_ID = 42;

const ACCOUNT = {
  id: USER_ID,
  status: 'ACTIVE',
  isAnonymous: false,
  isServiceAccount: false,
  apiKeySource: 'DESKTOP',
};

interface World {
  /** The account's devices, by install id. */
  devices: Map<string, string>;
  admission: string | null;
  paired: { id: number; remoteId: string } | null;
  pairingResult:
    | { ok: true; link: { remoteId: string } }
    | { ok: false; reason: string };
  pairings: string[];
  minted: number[];
  reads: string[];
}

function world(): World {
  return {
    devices: new Map([[INSTALL_ID, DEVICE_ID]]),
    admission: null,
    paired: null,
    pairingResult: { ok: true, link: { remoteId: REMOTE_ID } },
    pairings: [],
    minted: [],
    reads: [],
  };
}

function deps(
  state: World,
  auth: unknown = { ok: true, user: ACCOUNT },
): DesktopConnectDeps {
  const setupDeps = {
    authenticate: () => Promise.resolve(auth),
    channelOffered: desktopSetupChannelOffered,
    loadAdmissionUser: () => {
      state.reads.push('account');
      return Promise.resolve({ ...ACCOUNT });
    },
    resolveRelayDeviceIds: () => {
      state.reads.push('devices');
      return Promise.resolve(state.devices);
    },
    admission: () => {
      state.reads.push('admission');
      return Promise.resolve(state.admission);
    },
    getRoot: () => Promise.resolve({ deviceId: ROOT_DEVICE }),
    admitPairing: (_user: unknown, deviceId: string) => {
      state.pairings.push(deviceId);
      if (state.admission !== null)
        return Promise.resolve({ ok: false, code: state.admission });
      return Promise.resolve({
        ok: true,
        pairing: {
          run: () => {
            if (state.pairingResult.ok)
              state.paired = { id: 7, remoteId: REMOTE_ID };
            return Promise.resolve(state.pairingResult);
          },
        },
      });
    },
    findPairedIdentity: () => Promise.resolve(state.paired),
    identityForRemote: (_userId: number, remoteId: string) =>
      Promise.resolve(
        state.paired?.remoteId === remoteId ? state.paired : null,
      ),
    pairingTimeoutMs: 1_000,
  } as unknown as DesktopSetupDeps;
  return {
    ...setupDeps,
    mintIntent: ({ agentRemoteIdentityId }) => {
      state.minted.push(agentRemoteIdentityId);
      return Promise.resolve({ ok: true, intent: 'x'.repeat(43) });
    },
  } as DesktopConnectDeps;
}

const request = (): Request =>
  new Request('https://web.test/api/v1/messaging/desktop-setup', {
    method: 'POST',
  });

function body(channel: MessagingDesktopSetupTarget, repair = false) {
  return { channel, deviceId: DEVICE_ID, installId: INSTALL_ID, repair };
}

beforeEach(() => {
  for (const gate of Object.values(mockGates))
    gate.mockReset().mockResolvedValue(true);
});

describe('one setup for every channel', () => {
  it.each(['slack', 'telegram', 'webhook', 'bot-triggers'] as const)(
    'prepares and pairs a fresh computer for %s and answers its remote id',
    async (channel) => {
      const state = world();
      expect(
        await prepareDesktopSetup(request(), body(channel), deps(state)),
      ).toEqual({ ok: true, value: { controllerDeviceId: ROOT_DEVICE } });
      // Prepare takes nothing.
      expect(state.pairings).toEqual([]);
      expect(
        await runDesktopSetup(request(), body(channel, true), deps(state)),
      ).toEqual({ ok: true, value: { remoteId: REMOTE_ID } });
      expect(state.pairings).toEqual([DEVICE_ID]);
      // Only this channel's own rule was asked.
      for (const [other, gate] of Object.entries(mockGates))
        expect(gate.mock.calls.length > 0).toBe(other === channel);
    },
  );

  it('admits an already paired computer again and never pairs it twice unless asked to repair', async () => {
    const state = world();
    state.paired = { id: 7, remoteId: REMOTE_ID };
    expect(
      await runDesktopSetup(request(), body('webhook'), deps(state)),
    ).toEqual({ ok: true, value: { remoteId: REMOTE_ID } });
    expect(state.pairings).toEqual([]);
    expect(state.reads).toContain('admission');

    // A lapsed entitlement still refuses a paired computer.
    state.admission = 'entitlement_denied';
    expect(
      await runDesktopSetup(request(), body('telegram'), deps(state)),
    ).toEqual({ ok: false, refusal: 'entitlement_denied' });

    state.admission = null;
    expect(
      await runDesktopSetup(request(), body('telegram', true), deps(state)),
    ).toEqual({ ok: true, value: { remoteId: REMOTE_ID } });
    expect(state.pairings).toEqual([DEVICE_ID]);
  });

  it("doesn't depend on Slack: Telegram and the webhook set up with Slack off", async () => {
    mockGates.slack.mockResolvedValue(false);
    const state = world();
    expect(
      await runDesktopSetup(request(), body('telegram', true), deps(state)),
    ).toEqual({ ok: true, value: { remoteId: REMOTE_ID } });
    expect(
      await runDesktopSetup(request(), body('webhook'), deps(state)),
    ).toEqual({ ok: true, value: { remoteId: REMOTE_ID } });
    expect(mockGates.slack).not.toHaveBeenCalled();
  });
});

describe('refusals', () => {
  it("refuses a channel the account doesn't have, or one with no setup, before reading anything else", async () => {
    mockGates.telegram.mockResolvedValue(false);
    // Bot triggers (CAN-10271) behind its own release flag.
    mockGates['bot-triggers'].mockResolvedValue(false);
    const state = world();
    for (const channel of ['telegram', 'discord', 'bot-triggers'] as const) {
      expect(
        await prepareDesktopSetup(request(), body(channel), deps(state)),
      ).toEqual({ ok: false, refusal: 'not_enabled' });
      expect(
        await runDesktopSetup(request(), body(channel, true), deps(state)),
      ).toEqual({ ok: false, refusal: 'not_enabled' });
    }
    expect(state.reads).toEqual([]);
    expect(state.pairings).toEqual([]);
  });

  it("refuses another install's device, a guest or service key, and a bad or throttled key", async () => {
    const other = world();
    other.devices = new Map([[INSTALL_ID, 'o'.repeat(22)]]);
    expect(
      await runDesktopSetup(request(), body('webhook', true), deps(other)),
    ).toEqual({ ok: false, refusal: 'device_not_found' });
    expect(other.pairings).toEqual([]);

    const cases: Array<[unknown, string]> = [
      [{ ok: true, user: { ...ACCOUNT, apiKeySource: 'GUEST' } }, 'forbidden'],
      [{ ok: true, user: { ...ACCOUNT, isServiceAccount: true } }, 'forbidden'],
      [{ ok: true, user: { ...ACCOUNT, status: 'SUSPENDED' } }, 'forbidden'],
      [{ ok: false, status: 401 }, 'unauthorized'],
      [{ ok: false, status: 429 }, 'rate_limited'],
    ];
    for (const [auth, refusal] of cases) {
      const state = world();
      expect(
        await runDesktopSetup(
          request(),
          body('telegram', true),
          deps(state, auth),
        ),
      ).toEqual({ ok: false, refusal });
      expect(state.pairings).toEqual([]);
    }
  });

  it('answers a failed, cancelled or unlinked pairing with its typed refusal', async () => {
    for (const [result, refusal] of [
      [{ ok: false, reason: 'timeout' }, 'timeout'],
      [{ ok: false, reason: 'cancelled' }, 'failed'],
      [{ ok: false, reason: 'denied' }, 'denied'],
      [{ ok: true, link: { remoteId: 'gone' } }, 'link_failed'],
    ] as const) {
      const state = world();
      state.pairingResult = result;
      expect(
        await runDesktopSetup(request(), body('webhook', true), deps(state)),
      ).toEqual({ ok: false, refusal });
    }
  });
});

describe("Slack's desktop-connect is the same setup plus its intent", () => {
  it('only mints the intent for a computer the shared setup already paired', async () => {
    const state = world();
    await runDesktopSetup(request(), body('slack', true), deps(state));
    expect(state.pairings).toEqual([DEVICE_ID]);
    expect(
      await runSlackDesktopConnect(
        request(),
        { deviceId: DEVICE_ID, installId: INSTALL_ID, repair: false },
        deps(state),
      ),
    ).toEqual({ ok: true, value: { intent: 'x'.repeat(43) } });
    expect(state.pairings).toEqual([DEVICE_ID]);
    expect(state.minted).toEqual([7]);
  });

  it('still pairs for an older desktop that calls it alone, behind the Slack gate', async () => {
    const state = world();
    expect(
      await runSlackDesktopConnect(
        request(),
        { deviceId: DEVICE_ID, installId: INSTALL_ID, repair: false },
        deps(state),
      ),
    ).toEqual({ ok: true, value: { intent: 'x'.repeat(43) } });
    expect(state.pairings).toEqual([DEVICE_ID]);
    mockGates.slack.mockResolvedValue(false);
    expect(
      await runSlackDesktopConnect(
        request(),
        { deviceId: DEVICE_ID, installId: INSTALL_ID, repair: false },
        deps(world()),
      ),
    ).toEqual({ ok: false, refusal: 'not_enabled' });
  });
});

describe('the wire', () => {
  it('refuses a malformed body or an unknown channel as invalid_request, with its code', async () => {
    for (const text of [
      'not json',
      JSON.stringify({ ...body('webhook'), channel: 'fax' }),
      JSON.stringify({ ...body('webhook'), extra: true }),
    ]) {
      const read = await readDesktopSetupBody(
        new Request('https://web.test/x', { method: 'POST', body: text }),
        messagingDesktopSetupRequestSchema,
      );
      expect(read).toEqual({ ok: false, refusal: 'invalid_request' });
      if (read.ok) continue;
      const response = messagingDesktopSetupResponse(read);
      expect(response.status).toBe(400);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        error: 'invalid_request',
        code: 'invalid_request',
      });
    }
  });
});
