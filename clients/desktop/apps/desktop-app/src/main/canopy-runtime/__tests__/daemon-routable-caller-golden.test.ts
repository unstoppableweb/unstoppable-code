/**
 * CAN-8983: one guard decides which callers may take a daemon route. Only
 * Electron main's own windows do: the window IPC caller, and the renderer
 * relay's main and App Advisor surfaces, each built here by its real issuer.
 * Every other caller stays in process; the guard refuses nothing. The
 * exact-sender form behind evaluateLocalRouteTarget binds the window caller
 * to one sender, and no relay call matches it.
 */
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { agentActionCaller } from '../../agent-actions/desktop-environment-port';
import {
  isDaemonRoutableCaller,
  isDaemonRoutableWindowSender,
} from '../daemon-routable-caller';
import { isLocalWindowCaller } from '../daemon-read-route-guard';
import {
  deriveDesktopIpcCaller,
  remoteBridgeCaller,
  type DesktopIpcSender,
} from '../desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';
import {
  createRendererRelay,
  type RendererRelayEvent,
} from '../renderer-relay/relay';
import type { RelayBindingProvider } from '../renderer-relay/definitions';
import { resolveTrustedRelaySurface } from '../renderer-relay/trusted-surface';

const MAIN_URL = 'file:///app/renderer/index.html';
const APP_ADVISOR_URL = 'file:///app/renderer/app-advisor.html';

function windowSender(id: number, url: string): RendererRelayEvent['sender'] {
  const mainFrame = {
    url,
    detached: false,
    isDestroyed: (): boolean => false,
  };
  return {
    id,
    mainFrame,
    getURL: (): string => url,
    isDestroyed: (): boolean => false,
    on: () => undefined,
    removeListener: () => undefined,
  };
}

const MAIN_WINDOW = windowSender(1, MAIN_URL);
const APP_ADVISOR_WINDOW = windowSender(2, APP_ADVISOR_URL);
const WINDOWS = [MAIN_WINDOW, APP_ADVISOR_WINDOW].map((webContents) => ({
  isDestroyed: (): boolean => false,
  webContents,
}));

/** The caller main's IPC dispatcher derives for one of its windows. */
function windowIpcCaller(sender: DesktopIpcSender): CanopyCallerDescriptor {
  return deriveDesktopIpcCaller(
    { sender, senderFrame: sender.mainFrame },
    {
      getAppWindows: () => WINDOWS,
      packagedRendererUrls: [MAIN_URL, APP_ADVISOR_URL],
    },
  );
}

/** The caller the renderer relay dispatches with for one of main's windows. */
async function relayCaller(
  sender: RendererRelayEvent['sender'],
): Promise<CanopyCallerDescriptor> {
  let bound: CanopyCallerDescriptor | undefined;
  const bindingProvider: RelayBindingProvider = ({ caller }) => {
    bound = caller;
    return Promise.reject(new Error('Not connected in this test.'));
  };
  const relay = createRendererRelay({
    bindingProvider,
    resolveSurface: (event) =>
      resolveTrustedRelaySurface(
        event,
        [
          { surface: 'main', window: WINDOWS[0] ?? null, url: MAIN_URL },
          {
            surface: 'app-advisor',
            window: WINDOWS[1] ?? null,
            url: APP_ADVISOR_URL,
          },
        ],
        ['core.runtime.read'],
      ),
  });
  try {
    await relay.invoke(
      { sender, senderFrame: sender.mainFrame },
      { kind: 'request', method: 'core.runtime.health.get', params: {} },
    );
  } finally {
    relay.dispose();
  }
  if (bound === undefined) throw new Error('The relay never bound a caller.');
  return bound;
}

const WINDOW: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.workspace.read'],
};
const RELAY_CLIENT = 'renderer-relay:00000000-0000-4000-8000-000000000001';

const STAYS_IN_PROCESS: [string, CanopyCallerDescriptor | undefined][] = [
  [
    "a remote device's bridge",
    remoteBridgeCaller({ controllerDeviceId: 'phone-1', bridgeId: 1 }, [
      'core.workspace.read',
    ]),
  ],
  [
    'an agent action',
    agentActionCaller(
      { scope: { chatId: 'chat-1' } } as Parameters<
        typeof agentActionCaller
      >[0],
      ['core.workspace.read'],
    ),
  ],
  ['a window client on another interface', { ...WINDOW, interfaceKind: 'mcp' }],
  [
    'a non-window client of the local principal',
    { ...WINDOW, clientInstanceId: 'electron-main:other' },
  ],
  ['another principal', { ...WINDOW, principalId: 'another-principal' }],
  [
    'the local principal on another authority',
    { ...WINDOW, authorityId: 'another-authority' },
  ],
  [
    'a relay surface of no main window',
    {
      ...WINDOW,
      principalId: 'local-desktop-renderer:other',
      clientInstanceId: RELAY_CLIENT,
    },
  ],
  [
    'the local principal on a relay client id',
    { ...WINDOW, clientInstanceId: RELAY_CLIENT },
  ],
  [
    "the relay's resolution-step caller, never dispatched",
    { ...WINDOW, principalId: 'local-desktop-renderer:main' },
  ],
  [
    'a relay surface on another interface',
    {
      ...WINDOW,
      principalId: 'local-desktop-renderer:main',
      clientInstanceId: RELAY_CLIENT,
      interfaceKind: 'mcp',
    },
  ],
  ['no caller', undefined],
];

describe('the callers that take a daemon route', () => {
  it.each([
    ['the main window', MAIN_WINDOW],
    ['the App Advisor window', APP_ADVISOR_WINDOW],
  ])("routes %s's IPC caller, bound to its own sender", (_label, sender) => {
    const caller = windowIpcCaller(sender);

    expect(isDaemonRoutableCaller(caller)).toBe(true);
    expect(isDaemonRoutableWindowSender(caller, sender.id)).toBe(true);
    expect(isLocalWindowCaller(caller, sender.id)).toBe(true);
    expect(isDaemonRoutableWindowSender(caller, sender.id + 10)).toBe(false);
    expect(isLocalWindowCaller(caller, sender.id + 10)).toBe(false);
  });

  it.each([
    ['the main window', MAIN_WINDOW, 'local-desktop-renderer:main'],
    [
      'the App Advisor window',
      APP_ADVISOR_WINDOW,
      'local-desktop-renderer:app-advisor',
    ],
  ])(
    "routes %s's relay caller, which matches no sender",
    async (_label, sender, principalId) => {
      const caller = await relayCaller(sender);

      expect(caller.principalId).toBe(principalId);
      expect(caller.clientInstanceId).toMatch(/^renderer-relay:/);
      expect(isDaemonRoutableCaller(caller)).toBe(true);
      expect(isDaemonRoutableWindowSender(caller, sender.id)).toBe(false);
      expect(isLocalWindowCaller(caller, sender.id)).toBe(false);
    },
  );
});

describe('every other caller stays in process: the route serves it as today', () => {
  it.each(STAYS_IN_PROCESS)('%s', (_label, caller) => {
    expect(isDaemonRoutableCaller(caller)).toBe(false);
    if (caller === undefined) return;
    expect(isDaemonRoutableWindowSender(caller, 1)).toBe(false);
    expect(isLocalWindowCaller(caller, 1)).toBe(false);
  });
});

describe('each part of the check is needed', () => {
  // Weakened copies built from the same parts; only the test has them.
  function weakened(drop: {
    readonly interface?: boolean;
    readonly windowClient?: boolean;
  }): (caller: CanopyCallerDescriptor) => boolean {
    return (caller) =>
      (drop.interface === true || caller.interfaceKind === 'desktop') &&
      caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
      caller.principalId === 'local-desktop-user' &&
      (drop.windowClient === true ||
        caller.clientInstanceId.startsWith('electron-web-contents:'));
  }
  const agentAction = STAYS_IN_PROCESS[1]?.[1] as CanopyCallerDescriptor;
  const otherInterface = STAYS_IN_PROCESS[2]?.[1] as CanopyCallerDescriptor;
  const nonWindow = STAYS_IN_PROCESS[3]?.[1] as CanopyCallerDescriptor;

  it('without the interface check, a window client on another interface would route', () => {
    const check = weakened({ interface: true });
    expect(check(otherInterface)).toBe(true);
    expect(check(nonWindow)).toBe(false);
    expect(check(agentAction)).toBe(false);
    expect(isDaemonRoutableCaller(otherInterface)).toBe(false);
  });

  it('without the window client check, a non-window client would route', () => {
    const check = weakened({ windowClient: true });
    expect(check(nonWindow)).toBe(true);
    expect(check(otherInterface)).toBe(false);
    expect(check(agentAction)).toBe(false);
    expect(isDaemonRoutableCaller(nonWindow)).toBe(false);
  });

  it('without both, an agent action would route too', () => {
    const check = weakened({ interface: true, windowClient: true });
    expect(check(agentAction)).toBe(true);
    expect(check(otherInterface)).toBe(true);
    expect(check(nonWindow)).toBe(true);
    expect(isDaemonRoutableCaller(agentAction)).toBe(false);
  });
});
