/**
 * Only Electron main's own windows take the daemon route for tracked plan
 * reads: the window IPC caller and the main and App Advisor windows' renderer
 * relay (CAN-8983). A remote device's bridge, an agent action, any other
 * client, interface, principal or authority and a missing caller are answered
 * in process, and the daemon is never asked.
 */
import type * as CorePlatform from '@canopy/core-platform';

const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
const mockFilesContext = jest.fn<Promise<unknown>, []>();
jest.mock('../electron-daemon-access', () => ({
  getElectronDaemonConnections: (): unknown => ({
    get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
  }),
  getElectronDaemonFilesContext: (): Promise<unknown> => mockFilesContext(),
}));
jest.mock('../electron-daemon-health', () => ({
  getElectronDaemonHealth: (): unknown => ({
    setConsumerEnabled: (): void => undefined,
    isLatched: (): boolean => false,
    noteFallback: (): void => undefined,
  }),
}));
jest.mock('@canopy/core-platform', () => ({
  ...jest.requireActual<typeof CorePlatform>('@canopy/core-platform'),
  hostPlatformOperatingSystem: (): string => 'darwin',
}));
jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (): void => undefined,
}));
jest.mock('../../lib/window-send', () => ({
  sendToWindow: (): void => undefined,
  sendToAllWindows: (): void => undefined,
}));

import type { CanopyHandlerContext } from '@canopy/core-runtime';
import {
  createCorePlanAdapter,
  type CorePlanAdapterOptions,
} from '../core-plan-adapter';
import { remoteBridgeCaller } from '../desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';

const SCOPE = { projectId: 'project', worktreeId: 'task' };

const LOCAL_CALLER = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.plan.read'],
} as const;
/** The renderer relay's caller for the main window, as the relay dispatches it. */
const RELAY_MAIN = {
  ...LOCAL_CALLER,
  principalId: 'local-desktop-renderer:main',
  clientInstanceId: 'renderer-relay:00000000-0000-4000-8000-000000000003',
} as const;

const list = jest.fn(() => Promise.resolve({ plans: [] }));
const get = jest.fn(() => Promise.resolve(null));

function adapter(): ReturnType<typeof createCorePlanAdapter> {
  return createCorePlanAdapter({
    operations: { list, get } as unknown as NonNullable<
      CorePlanAdapterOptions['operations']
    >,
  });
}

/** A daemon session that would answer, so a routed read reaches it. */
function daemonAnswers(): jest.Mock {
  const query = jest.fn(() => Promise.resolve({ plans: [], plan: null }));
  mockGet.mockResolvedValue({
    client: { query, signal: new AbortController().signal },
  });
  return query;
}

beforeEach(() => {
  mockGet.mockReset();
  mockFilesContext
    .mockReset()
    .mockResolvedValue({ authorityId: 'local', canonicalDataRoot: '/data' });
  list.mockClear();
  get.mockClear();
});

it.each([
  [
    "a remote device's bridge",
    {
      caller: remoteBridgeCaller(
        { controllerDeviceId: 'phone-1', bridgeId: 7 },
        ['core.plan.read'],
      ),
    },
  ],
  [
    'another principal',
    { caller: { ...LOCAL_CALLER, principalId: 'another-principal' } },
  ],
  [
    'the local principal on another authority',
    { caller: { ...LOCAL_CALLER, authorityId: 'another-authority' } },
  ],
  [
    // The shape agentActionCaller presents for every agent action.
    'an agent action',
    {
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'agent-action:chat-1',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'mcp',
        grants: ['core.plan.read'],
      },
    },
  ],
  [
    'a non-window client of the local principal',
    { caller: { ...LOCAL_CALLER, clientInstanceId: 'electron-main:other' } },
  ],
  [
    'a window client on another interface',
    { caller: { ...LOCAL_CALLER, interfaceKind: 'mcp' } },
  ],
  [
    'a relay surface of no main window',
    { caller: { ...RELAY_MAIN, principalId: 'local-desktop-renderer:other' } },
  ],
  [
    "the relay's main surface on a window client id",
    { caller: { ...RELAY_MAIN, clientInstanceId: 'electron-web-contents:3' } },
  ],
  ['a context without a caller', {}],
])(
  'lists and gets the plans of %s in process, never asking the daemon',
  async (_label, context) => {
    const query = daemonAnswers();
    const { queries } = adapter();
    const handlerContext = context as CanopyHandlerContext;

    await queries['core.plan.list']({ scope: SCOPE }, handlerContext);
    await queries['core.plan.get'](
      { scope: SCOPE, planId: 'plan' },
      handlerContext,
    );

    expect(list).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(1);
    expect(mockGet).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  },
);

it.each([
  ["the main window's IPC caller", LOCAL_CALLER],
  ["the main window's relay", RELAY_MAIN],
  [
    "the App Advisor window's relay",
    { ...RELAY_MAIN, principalId: 'local-desktop-renderer:app-advisor' },
  ],
])('routes the reads of %s to the daemon', async (_label, caller) => {
  const query = daemonAnswers();
  const { queries } = adapter();
  const handlerContext = { caller } as unknown as CanopyHandlerContext;

  await queries['core.plan.list']({ scope: SCOPE }, handlerContext);
  await queries['core.plan.get'](
    { scope: SCOPE, planId: 'plan' },
    handlerContext,
  );

  expect(query).toHaveBeenCalledTimes(2);
  expect(list).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
});
