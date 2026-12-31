import { EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT } from '@canopy/desktop-shared/lib/space-notification-policy';
import type { SpaceNotificationPolicySnapshot } from '@canopy/desktop-shared/types';
import type * as Route from '../canopy-runtime/daemon-space-notifications-route';
import type * as Gate from '../lib/space-notification-gate';

// CAN-9905 S2: Electron main no longer owns the space notification policy
// replica or the served campaign config. It mirrors core-daemon read-only and
// fails closed to the empty policy while the daemon is unreachable. Red on
// develop: the route and the mirror do not exist there.

type Loaded = { route: typeof Route; gate: typeof Gate };
/** The route with its host modules replaced, isolated from the host suite's mocks. */
function load(): Loaded {
  let loaded: Loaded | undefined;
  jest.isolateModules(() => {
    jest.doMock('../canopy-cloud/oauth-login', () => ({
      getDesktopOAuthClientDeviceId: (): Promise<string> =>
        Promise.resolve('device'),
    }));
    jest.doMock('../lib/cowork-work-entries', () => ({
      listWorkEntryIds: (): Promise<string[]> => Promise.resolve(['entry-1']),
    }));
    jest.doMock('../lib/sidebar-items', () => ({
      readAllSidebarItems: (): Promise<unknown> =>
        Promise.resolve({
          items: [
            {
              type: 'project',
              id: 'ws',
              worktrees: [
                { uuid: 'uuid-1', storageKey: 'legacy-1' },
                { uuid: 'uuid-2' },
              ],
            },
            { type: 'cowork', id: 'cw' },
          ],
        }),
    }));
    jest.doMock('../services/desktop-structure-signal', () => ({
      scheduleDesktopStructureChanged: jest.fn(),
    }));
    jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonConnections: jest.fn(),
      getElectronDaemonFilesContext: jest.fn(),
    }));
    jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
      getElectronDaemonHealth: (): { setConsumerEnabled: jest.Mock } => ({
        setConsumerEnabled: jest.fn(),
      }),
    }));
    jest.doMock('../lib/main-process-logging', () => ({
      logMainProcessWarn: jest.fn(),
    }));
    loaded = {
      route: jest.requireActual(
        '../canopy-runtime/daemon-space-notifications-route',
      ),
      gate: jest.requireActual('../lib/space-notification-gate'),
    };
  });
  if (!loaded) throw new Error('not loaded');
  return loaded;
}

const SEP = '\u001f';
const muted = (
  accountKey: string,
  id = 'srv-1',
): SpaceNotificationPolicySnapshot => ({
  accountKey,
  writesEnabled: true,
  serverOffsetMs: 0,
  syncedAt: null,
  spaces: {
    [`ws${SEP}uuid-1`]: {
      notificationSpaceId: id,
      revision: 1,
      override: 'mute',
      transitions: [],
    },
  },
});

type Frame =
  | { kind: 'item'; item: { snapshot: SpaceNotificationPolicySnapshot } }
  | { kind: 'end' };

interface FakeClient {
  client: Route.SpaceNotificationDaemonClient;
  instruction: jest.Mock<Promise<object>, [string, unknown]>;
  push: (frame: Frame) => void;
  abort: AbortController;
}

function fakeClient(): FakeClient {
  const abort = new AbortController();
  let push: (frame: Frame) => void = () => undefined;
  const instruction = jest.fn<Promise<object>, [string, unknown]>(() =>
    Promise.resolve({}),
  );
  const client = {
    signal: abort.signal,
    manifest: { has: () => true },
    instruction,
    openStream: jest.fn(() =>
      Promise.resolve({
        onFrame: (listener: (frame: Frame) => void): void => {
          push = listener;
        },
        close: jest.fn(),
      }),
    ),
  } as unknown as Route.SpaceNotificationDaemonClient;
  return { client, instruction, push: (f: Frame): void => push(f), abort };
}

function mirrorFor(
  route: typeof Route,
  session: () => Promise<Route.SpaceNotificationDaemonClient>,
): {
  mirror: Route.SpaceNotificationMirror;
  published: SpaceNotificationPolicySnapshot[];
  registered: jest.Mock;
} {
  const published: SpaceNotificationPolicySnapshot[] = [];
  const registered = jest.fn();
  const mirror = new route.SpaceNotificationMirror({
    session,
    listSpaces: route.listLocalNotificationSpaces,
    producerId: (): Promise<string> => Promise.resolve('b'.repeat(64)),
    spacesRegistered: registered,
    publish: (snapshot): void => {
      published.push(snapshot);
    },
  });
  return { mirror, published, registered };
}

const flush = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));
async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await flush();
  expect(done()).toBe(true);
}

export function registerSpaceNotificationMirrorSuite(): void {
  describe('space notification policy mirror (CAN-9905 S2)', () => {
    let route: typeof Route;
    let gate: typeof Gate;
    beforeAll(() => {
      ({ route, gate } = load());
    });
    afterEach(() => jest.useRealTimers());

    it('routes on every desktop platform', () => {
      expect(route.DAEMON_SPACE_NOTIFICATION_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('publishes spaces as host facts and mirrors daemon snapshots', async () => {
      const fake = fakeClient();
      const { mirror, published, registered } = mirrorFor(route, () =>
        Promise.resolve(fake.client),
      );
      mirror.start();
      await waitFor(() => fake.instruction.mock.calls.length > 0);
      expect(fake.instruction).toHaveBeenCalledWith(
        'core.notification.spacePolicy.spaces.publish',
        {
          producerId: 'b'.repeat(64),
          spaces: [
            { workspaceId: 'ws', spaceId: 'uuid-1', storageKey: 'legacy-1' },
            { workspaceId: 'ws', spaceId: 'uuid-2' },
            { workspaceId: 'cw', spaceId: 'entry-1' },
          ],
          complete: true,
          reason: 'changed',
        },
        expect.anything(),
      );
      fake.push({ kind: 'item', item: { snapshot: muted('acct') } });
      expect(mirror.getSnapshot()).toEqual(muted('acct'));
      expect(published.at(-1)).toEqual(muted('acct'));
      // The first snapshot for an account is a load, not a registration.
      expect(registered).not.toHaveBeenCalled();
      fake.push({ kind: 'item', item: { snapshot: muted('acct', 'srv-2') } });
      expect(registered).toHaveBeenCalledTimes(1);
      mirror.stop();
    });

    it('fails closed to the empty policy when the daemon goes away', async () => {
      const fake = fakeClient();
      const { mirror, published } = mirrorFor(route, () =>
        Promise.resolve(fake.client),
      );
      mirror.start();
      await flush();
      fake.push({ kind: 'item', item: { snapshot: muted('acct') } });
      fake.abort.abort();
      // The route loads in its own module registry: compare by value.
      expect(mirror.getSnapshot()).toEqual(
        EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT,
      );
      expect(published.at(-1)).toEqual(
        EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT,
      );
      mirror.stop();
    });

    it('answers failed, never replays, when a save cannot reach the daemon', async () => {
      const { mirror } = mirrorFor(route, () =>
        Promise.reject(new Error('down')),
      );
      expect(
        await mirror.set({
          projectId: 'ws',
          worktreeId: 'uuid-1',
          override: 'mute',
          expectedRevision: 1,
        }),
      ).toEqual({
        status: 'failed',
        snapshot: EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT,
      });
      mirror.stop();
    });

    it('native delivery evaluates the mirrored policy synchronously', async () => {
      const fake = fakeClient();
      const { mirror } = mirrorFor(route, () => Promise.resolve(fake.client));
      // The default mirror publishes into the native delivery gate.
      const gated = new route.SpaceNotificationMirror({
        session: (): Promise<Route.SpaceNotificationDaemonClient> =>
          Promise.resolve(fake.client),
        listSpaces: route.listLocalNotificationSpaces,
        producerId: (): Promise<string> => Promise.resolve('b'.repeat(64)),
        spacesRegistered: (): void => undefined,
        publish: gate.publishSpaceNotificationPolicy,
      });
      gated.start();
      await flush();
      fake.push({ kind: 'item', item: { snapshot: muted('acct') } });
      expect(
        gate.isSpaceNotificationDeliverable(
          { projectId: 'ws', worktreeId: 'uuid-1' },
          'routine',
        ),
      ).toBe(false);
      fake.abort.abort();
      expect(
        gate.isSpaceNotificationDeliverable(
          { projectId: 'ws', worktreeId: 'uuid-1' },
          'routine',
        ),
      ).toBe(true);
      gated.stop();
      mirror.stop();
    });
  });
}
