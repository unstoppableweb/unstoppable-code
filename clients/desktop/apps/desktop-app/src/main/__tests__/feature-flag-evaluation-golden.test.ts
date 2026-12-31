// CAN-4181 capture golden, re-pointed by CAN-9905: feature flag evaluation as
// core-daemon serves it. Core-daemon's evaluator is the only one: it drives
// the real FeatureFlagEvaluator through each LaunchDarkly state
// (unconfigured, configured but unavailable, live, a later outage,
// local-only), Electron main's real read-only mirror and feature-flags:*
// handlers with values a client forges, and the real guest session fallback
// in disconnectCanopyCloudAccount. Only the LaunchDarkly SDK, the targeting
// probes, the guest mint, IPC registration and the daemon connection (an
// in-process dispatcher with the daemon's handlers) are replaced. Each mode's
// defaults are pinned in this suite's snapshot, so changing one is a
// deliberate re-record, and the suite runs on its own data and secure
// directories, never inherited ones.
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { BrowserWindow } from 'electron';
import { CanopyOperationError } from '@canopy/core-runtime';
import type * as LabsRuntime from '@canopy/core-runtime/node/labs';
import {
  LABS_WRITER_MODULE,
  LabsChoicesWriteUncertainError,
  createLabsStorage,
  type LabsStorage,
  type LabsStoragePorts,
} from '@canopy/core-runtime/node/labs';
import type * as Storage from '@canopy/core-runtime/storage';
import {
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS,
  CLIENT_FEATURE_FLAGS,
  getClientFeatureFlagDefaults,
  getLocalOnlyClientFeatureFlagDefaults,
  isCoreFeatureFlagKey,
  type FeatureFlagSnapshot,
} from '@canopy/protocol/feature-flags';
import {
  CORE_FEATURE_FLAG_INSTRUCTION_DEFINITIONS,
  FEATURE_FLAG_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  FEATURE_FLAG_TARGETING_REQUIRED_ERROR,
  type FeatureFlagEvaluator,
} from '@canopy/core-runtime/node/feature-flag';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  disposeFeatureFlagService,
  getFeatureFlagService,
} from '../feature-flags';
import {
  ANONYMOUS_CONTEXT,
  ORDINARY_CALLER,
  PEER_CALLER,
  createFakeLaunchDarkly,
  createFlagDaemon,
  type FlagDaemon,
} from './feature-flag-daemon-harness';
import { registerSpaceNotificationMirrorSuite } from './space-notifications-daemon-suite';

// The first import of ipc/settings takes several seconds.
jest.setTimeout(60_000);

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    handlers.set(channel, handler);
  },
}));

let localOnly = false;
jest.mock('../local-only/profile', () => ({
  ...jest.requireActual<object>('../local-only/profile'),
  isLocalOnlyBuild: (): boolean => localOnly,
}));

// The targeting probe: its account key, the custody account it read, whether
// it names the Canopy user (full) or not (reduced), a count of probes, and an
// optional hold that keeps one probe in flight.
const probe: {
  key: string;
  custody: string | null;
  named: boolean;
  calls: number;
  hold: Promise<void> | null;
} = {
  key: 'anonymous-install',
  custody: null,
  named: false,
  calls: 0,
  hold: null,
};
async function probeTargeting(): Promise<{
  context: object;
  custodyAccountId: string | null;
}> {
  probe.calls += 1;
  // The account is read when the probe starts, as main's probes do.
  const { key, custody, named, hold } = probe;
  probe.hold = null;
  if (hold) await hold;
  return {
    context: {
      kind: 'user',
      key,
      anonymous: !named,
      operatingSystem: 'linux',
      architecture: 'x64',
      appVersion: '0.0.0',
      ...(named && { canopyUserIds: [key] }),
      canopyOrganizationIds: [],
      canopyTeamIds: [],
    },
    custodyAccountId: custody,
  };
}
jest.mock('../feature-flags/context', () => ({
  ...jest.requireActual<object>('../feature-flags/context'),
  buildDesktopFeatureFlagTargeting: probeTargeting,
}));

const ld = createFakeLaunchDarkly();
// Electron main's daemon connection: an in-process daemon, replaced per test.
const daemonRef: { current: FlagDaemon | null } = { current: null };
// Who launched the daemon (CAN-6986): this app, or a CLI that may still run.
const mockOwnership = {
  owned: true,
  cliAlive: false,
  /**
   * Whether the running daemon offers the CAN-6986 takeover at all: a daemon
   * the CLI launched was handed no owner secret, so it never does.
   */
  claimOffered: true,
  takeovers: 0,
  closes: 0,
  /** Every session main attached, by client instance, at the (fake) clock. */
  attaches: [] as Array<{ id: string; at: number }>,
  /** The client instance of every session main closed again. */
  closed: [] as string[],
};
jest.mock('../canopy-runtime/electron-daemon-access', () => ({
  ...jest.requireActual<object>('../canopy-runtime/electron-daemon-access'),
  getElectronDaemonFilesContext: (): Promise<object> =>
    Promise.resolve({ authorityId: 'local' }),
  peekElectronDaemonHost: (): object => ({
    owner: { hasSpawned: (): boolean => mockOwnership.owned },
  }),
  getElectronDaemonConnections: (): object => ({
    get: (caller: { clientInstanceId: string }): Promise<object> => {
      const daemon = daemonRef.current;
      if (!daemon)
        return Promise.reject(
          new Error('The background service is not running.'),
        );
      mockOwnership.attaches.push({
        id: caller.clientInstanceId,
        at: Date.now(),
      });
      // The daemon admits the peer proof only from its owner.
      return Promise.resolve({
        client: daemon.client(
          mockOwnership.owned ? PEER_CALLER : ORDINARY_CALLER,
        ),
        close: (): Promise<void> => {
          mockOwnership.closes += 1;
          mockOwnership.closed.push(caller.clientInstanceId);
          return Promise.resolve();
        },
      });
    },
  }),
}));
// The CAN-6986 owner takeover: only from a CLI owner that has exited.
jest.mock('../canopy-runtime/electron-daemon-owner', () => ({
  getDaemonOwnerSession: (): Promise<object> => {
    mockOwnership.takeovers += 1;
    if (!mockOwnership.claimOffered)
      return Promise.reject(
        new Error("This app is not the background service's owner."),
      );
    if (mockOwnership.cliAlive)
      return Promise.reject(
        new Error('Another app window still owns the background service.'),
      );
    mockOwnership.owned = true;
    return Promise.resolve({});
  },
}));

const pushed: Array<{ channel: string; payload: unknown }> = [];
jest.mock('../lib/web-contents-send', () => ({
  ...jest.requireActual<object>('../lib/web-contents-send'),
  sendToWebContents: (
    _target: unknown,
    channel: string,
    payload: unknown,
  ): boolean => {
    pushed.push({ channel, payload });
    return true;
  },
}));

const mintGuest = jest.fn();
jest.mock('../canopy-cloud/guest-auth', () => ({
  ...jest.requireActual<object>('../canopy-cloud/guest-auth'),
  mintGuest: (): unknown => mintGuest(),
}));

// A core-served flag that is on without LaunchDarkly and off while it is
// unavailable (it replaced the retired guest-mode flag here).
const SAMPLE_FLAG = CLIENT_FEATURE_FLAGS.canopySharedPhoneVoiceCalls.key;
const DISABLED_DEFAULTS = getClientFeatureFlagDefaults('launchdarkly_disabled');
const UNAVAILABLE_DEFAULTS =
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS;
const BOOLEAN_KEYS = Object.values(CLIENT_FEATURE_FLAGS)
  .map(({ key }) => key)
  .filter((key) => typeof UNAVAILABLE_DEFAULTS[key] === 'boolean');

let configured = false;
function configureLaunchDarkly(next: boolean): void {
  configured = next;
  if (next) process.env.LAUNCHDARKLY_DESKTOP_CLIENT_SIDE_ID = 'test-id';
  else delete process.env.LAUNCHDARKLY_DESKTOP_CLIENT_SIDE_ID;
}

/** Core-daemon's evaluator, with the desktop's targeting already published. */
function newService(random = 0.5): {
  service: FeatureFlagEvaluator;
  diagnostics: FlagDaemon['diagnostics'];
} {
  const daemon = createFlagDaemon(ld, {
    localOnly,
    random: (): number => random,
  });
  daemons.push(daemon);
  daemon.publish(configured ? 'test-id' : '');
  return { service: daemon.evaluator, diagnostics: daemon.diagnostics };
}

/** The daemon Electron main is connected to. */
function connectDaemon(): FlagDaemon {
  const daemon = createFlagDaemon(ld, { localOnly });
  daemons.push(daemon);
  daemonRef.current = daemon;
  return daemon;
}

const daemons: FlagDaemon[] = [];

function forgedClientSnapshot(): FeatureFlagSnapshot {
  const values = { ...UNAVAILABLE_DEFAULTS };
  for (const key of BOOLEAN_KEYS) Object.assign(values, { [key]: true });
  return {
    values,
    status: 'ready',
    initialized: true,
    updatedAt: new Date().toISOString(),
    error: null,
  };
}

// Never an inherited data or secure directory: disconnect deletes the stored
// account and writes consent through the real preferences writer.
const suiteRoot = realpathSync(mkdtempSync(join(tmpdir(), 'ff-golden-')));
const ISOLATED_DIRS = {
  CANOPY_DATA_DIR: join(suiteRoot, 'data'),
  CANOPY_SECURE_DATA_DIR: join(suiteRoot, 'secure'),
} as const;
const inheritedDirs = Object.fromEntries(
  Object.keys(ISOLATED_DIRS).map((name) => [name, process.env[name]]),
);
beforeAll(() => {
  for (const [name, dir] of Object.entries(ISOLATED_DIRS)) {
    process.env[name] = dir;
    mkdirSync(dir);
  }
});
afterAll(async () => {
  // The guest restore saves preferences, and each save refreshes the
  // last-good backup in the background; let it land before the root goes.
  const { flushPreferencesWrites } = await import('../lib/preferences-store');
  await flushPreferencesWrites();
  for (const [name, value] of Object.entries(inheritedDirs)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(suiteRoot, { recursive: true, force: true });
});

/** Lets the retry's async start settle under fake timers. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * Waits on real timers until `done` holds or the deadline passes, so a slow
 * runner gets as long as a retry chain needs instead of one fixed sleep. The
 * caller's expects then report what actually happened.
 */
async function settleUntil(
  done: () => boolean,
  deadlineMs = 20_000,
): Promise<void> {
  const until = Date.now() + deadlineMs;
  while (!done() && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    await settle();
  }
}

beforeEach(() => {
  localOnly = false;
  probe.key = 'anonymous-install';
  probe.custody = null;
  probe.named = false;
  probe.calls = 0;
  probe.hold = null;
  Object.assign(mockOwnership, {
    owned: true,
    cliAlive: false,
    claimOffered: true,
    takeovers: 0,
    closes: 0,
    attaches: [],
    closed: [],
  });
  ld.reset();
  daemonRef.current = null;
  handlers.clear();
  pushed.length = 0;
  mintGuest.mockReset();
  configureLaunchDarkly(false);
});

afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  await disposeFeatureFlagService();
  for (const daemon of daemons.splice(0)) await daemon.dispose();
});

describe('FeatureFlagService states', () => {
  it('serves LaunchDarkly-disabled defaults when unconfigured', async () => {
    const { service, diagnostics } = newService();
    const snapshot = await service.initialize();

    expect(snapshot.status).toBe('not_configured');
    expect(snapshot.error).toBeNull();
    expect(snapshot.values).toEqual(DISABLED_DEFAULTS);
    expect(snapshot.values).toMatchSnapshot('LaunchDarkly-disabled defaults');
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(
      DISABLED_DEFAULTS[SAMPLE_FLAG] === true,
    );
    expect(diagnostics).toEqual([]);
    await service.dispose();
  });

  it('serves enabled-unavailable fallbacks when configured but unreachable, then recovers on the jittered retry', async () => {
    jest.useFakeTimers({
      doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
    });
    configureLaunchDarkly(true);
    ld.start = 'fail';
    // 0.75 jitters the first 15 s delay by +10 percent: 16.5 s.
    const { service, diagnostics } = newService(0.75);
    const snapshot = await service.initialize();

    expect(snapshot.status).toBe('error');
    expect(snapshot.error).toBe('LaunchDarkly unreachable');
    expect(snapshot.values).toEqual(UNAVAILABLE_DEFAULTS);
    expect(snapshot.values).toMatchSnapshot(
      'configured-but-unavailable fallbacks',
    );
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(
      UNAVAILABLE_DEFAULTS[SAMPLE_FLAG] === true,
    );
    expect(diagnostics).toEqual([
      expect.objectContaining({
        kind: 'feature_flags_unavailable',
        featureFlagFailedAttempts: 1,
        featureFlagValuesSource: 'unavailable_fallback',
        retryAfterMs: 16_500,
      }),
    ]);

    ld.start = 'ok';
    ld.values = { [SAMPLE_FLAG]: !UNAVAILABLE_DEFAULTS[SAMPLE_FLAG] };
    await jest.advanceTimersByTimeAsync(16_499);
    await settle();
    expect(ld.starts).toBe(1);
    expect(service.getSnapshot().status).toBe('error');

    await jest.advanceTimersByTimeAsync(1);
    await settle();
    expect(ld.starts).toBe(2);
    expect(service.getSnapshot()).toEqual(
      expect.objectContaining({ status: 'ready', error: null }),
    );
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(
      !UNAVAILABLE_DEFAULTS[SAMPLE_FLAG],
    );
    expect(diagnostics.at(-1)).toEqual(
      expect.objectContaining({
        kind: 'feature_flags_recovered',
        featureFlagFailedAttempts: 1,
        featureFlagRecoveryTrigger: 'backoff',
      }),
    );
    await service.dispose();
  });

  it('projects live values and replaces wrongly typed ones with their fallback', async () => {
    configureLaunchDarkly(true);
    ld.values = { [SAMPLE_FLAG]: !UNAVAILABLE_DEFAULTS[SAMPLE_FLAG] };
    const wrongTypeKey = BOOLEAN_KEYS.filter(isCoreFeatureFlagKey).find(
      (key) => key !== SAMPLE_FLAG,
    );
    if (!wrongTypeKey) throw new Error('No second boolean flag');
    ld.values[wrongTypeKey] = 'yes';
    const { service } = newService();
    const snapshot = await service.initialize();

    expect(snapshot.status).toBe('ready');
    expect(snapshot.initialized).toBe(true);
    expect(snapshot.values[SAMPLE_FLAG]).toBe(
      !UNAVAILABLE_DEFAULTS[SAMPLE_FLAG],
    );
    expect(snapshot.values[wrongTypeKey]).toBe(
      UNAVAILABLE_DEFAULTS[wrongTypeKey],
    );
    expect(service.getLiveBooleanValue(wrongTypeKey)).toBeUndefined();
    await service.dispose();
  });

  it('keeps the last live values through a later outage', async () => {
    configureLaunchDarkly(true);
    // A live value unlike both defaults, so a reset to either is visible.
    const distinctKey = BOOLEAN_KEYS.find(
      (key) =>
        key !== SAMPLE_FLAG &&
        DISABLED_DEFAULTS[key] === UNAVAILABLE_DEFAULTS[key],
    );
    if (!distinctKey) throw new Error('No flag with equal defaults');
    ld.values = {
      [SAMPLE_FLAG]: !UNAVAILABLE_DEFAULTS[SAMPLE_FLAG],
      [distinctKey]: !UNAVAILABLE_DEFAULTS[distinctKey],
    };
    const { service, diagnostics } = newService();
    const live = await service.initialize();
    expect(live.status).toBe('ready');
    ld.identify = 'fail';
    const snapshot = await service.refreshContext();

    expect(snapshot.status).toBe('error');
    expect(snapshot.values).toEqual(live.values);
    expect(snapshot.values[distinctKey]).not.toBe(
      DISABLED_DEFAULTS[distinctKey],
    );
    expect(diagnostics.at(-1)).toEqual(
      expect.objectContaining({
        kind: 'feature_flags_unavailable',
        featureFlagValuesSource: 'last_live',
      }),
    );
    await service.dispose();
  });

  it('serves local-only defaults even with a client-side ID', async () => {
    localOnly = true;
    configureLaunchDarkly(true);
    ld.values = Object.fromEntries(BOOLEAN_KEYS.map((key) => [key, true]));
    const { service } = newService();
    const snapshot = await service.initialize();

    expect(snapshot.values).toEqual(getLocalOnlyClientFeatureFlagDefaults());
    expect(snapshot.values).toMatchSnapshot('local-only defaults');
    expect(snapshot.status).toBe('not_configured');
    await service.dispose();
  });
});

describe('client input never reaches the evaluation (Electron main mirror)', () => {
  it('ignores forged values on every feature-flags channel and pushes only main state', async () => {
    configureLaunchDarkly(true);
    ld.start = 'fail';
    jest
      .spyOn(BrowserWindow, 'getAllWindows')
      .mockReturnValue([new BrowserWindow()]);
    connectDaemon();
    const { registerFeatureFlagHandlers } =
      await import('../ipc/feature-flags');
    registerFeatureFlagHandlers(() => null);
    const service = getFeatureFlagService();
    await service.initialize();
    const forged = forgedClientSnapshot();

    const beforeRead = service.getSnapshot();
    pushed.length = 0;
    const read = await handlers.get(IPC_CHANNELS.featureFlagsGetSnapshot)?.(
      { sender: { id: 1 } },
      forged,
    );
    expect(read).toEqual(beforeRead);
    expect(service.getSnapshot()).toEqual(beforeRead);
    // A read answers the caller only; it never broadcasts.
    expect(pushed).toEqual([]);
    const emitted: FeatureFlagSnapshot[] = [];
    const stopRecording = service.onSnapshotChanged((snapshot) =>
      emitted.push(snapshot),
    );
    const refreshed = await handlers.get(
      IPC_CHANNELS.featureFlagsRefreshContext,
    )?.({ sender: { id: 1 } }, forged);
    stopRecording();
    const afterRefresh = service.getSnapshot();

    expect(handlers.has(IPC_CHANNELS.featureFlagsSnapshotChanged)).toBe(false);
    expect(refreshed).toEqual(afterRefresh);
    expect(afterRefresh).toEqual(
      expect.objectContaining({
        status: 'error',
        error: 'LaunchDarkly unreachable',
        values: UNAVAILABLE_DEFAULTS,
      }),
    );
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(
      UNAVAILABLE_DEFAULTS[SAMPLE_FLAG] === true,
    );
    // Every refresh broadcast, in order, is main's own snapshot at that step;
    // the renderer applies each one, so intermediate pushes count too.
    for (const { channel } of pushed) {
      expect(channel).toBe(IPC_CHANNELS.featureFlagsSnapshotChanged);
    }
    expect(pushed.map(({ payload }) => payload)).toEqual(emitted);
    expect(
      emitted.map(({ status, error, values }) => ({ status, error, values })),
    ).toEqual([
      { status: 'initializing', error: null, values: UNAVAILABLE_DEFAULTS },
      {
        status: 'error',
        error: 'LaunchDarkly unreachable',
        values: UNAVAILABLE_DEFAULTS,
      },
    ]);
    expect(emitted.at(-1)).toEqual(afterRefresh);
  });
});

describe('the guest session restored after a disconnect in Electron main', () => {
  const guestAccount = { authMode: 'guest', credentialSource: 'guest' };

  async function disconnectWith(
    configured: boolean,
  ): Promise<{ minted: number; account: unknown }> {
    configureLaunchDarkly(configured);
    ld.start = 'fail';
    connectDaemon();
    await getFeatureFlagService().initialize();
    const { getCanopyCloudAccountFilePath, getDataDir } =
      await import('../lib/paths');
    expect(realpathSync(getDataDir())).toBe(ISOLATED_DIRS.CANOPY_DATA_DIR);
    // Separator-neutral: native paths on Windows use backslashes.
    const accountFromRoot = relative(
      suiteRoot,
      getCanopyCloudAccountFilePath(),
    );
    expect(
      accountFromRoot.startsWith('..') || isAbsolute(accountFromRoot),
    ).toBe(false);
    const { writePreferencesFile } = await import('../lib/preferences-store');
    await writePreferencesFile({
      legalConsentAcceptedAt: '2026-01-01T00:00:00.000Z',
    });
    mintGuest.mockResolvedValue({
      status: { capabilities: [] },
      account: guestAccount,
    });
    const { disconnectCanopyCloudAccount } = await import('../ipc/settings');
    const account = await disconnectCanopyCloudAccount();
    return { minted: mintGuest.mock.calls.length, account };
  }

  // No flag gates the fallback any more (the guest-mode flag was retired); a
  // local-only build is refused at the cloud chokepoint the mint goes through.
  it.each([
    ['unconfigured', false],
    ['configured but unavailable', true],
  ])(
    'restores a guest session with LaunchDarkly %s',
    async (_label, configured) => {
      const result = await disconnectWith(configured);
      expect(result.minted).toBe(1);
      expect(result.account).toBe(guestAccount);
    },
  );
});

describe('core-daemon is the one evaluator (CAN-9905)', () => {
  async function refusal(
    call: Promise<unknown>,
  ): Promise<CanopyOperationError['payload']> {
    try {
      await call;
    } catch (error) {
      if (error instanceof CanopyOperationError) return error.payload;
      throw error;
    }
    throw new Error('expected a refusal');
  }

  it('fails closed until the launching desktop publishes targeting', async () => {
    configureLaunchDarkly(true);
    const daemon = connectDaemon();
    const snapshot = await daemon.evaluator.initialize();

    expect(ld.starts).toBe(0);
    expect(snapshot).toEqual(
      expect.objectContaining({
        status: 'initializing',
        error: FEATURE_FLAG_TARGETING_REQUIRED_ERROR,
        values: UNAVAILABLE_DEFAULTS,
      }),
    );
    // An account switch drops the targeting again until the next publish.
    daemon.publish('test-id');
    expect((await daemon.evaluator.initialize()).status).toBe('ready');
    daemon.evaluator.invalidateContext();
    const starts = ld.starts;
    expect((await daemon.evaluator.refreshContext()).status).toBe(
      'initializing',
    );
    expect(ld.starts).toBe(starts);
  });

  it('refuses a stale targeting version from one desktop and takes a relaunched desktop', async () => {
    const daemon = connectDaemon();
    const publish = (publisherId: string, version: number): Promise<unknown> =>
      daemon.client().instruction('core.featureFlag.targeting.publish', {
        publisherId,
        version,
        clientSideId: 'test-id',
        context: ANONYMOUS_CONTEXT,
      });
    await expect(publish('desktop-a', 2)).resolves.toEqual({ version: 2 });
    expect(await refusal(publish('desktop-a', 2))).toMatchObject({
      kind: 'failed_precondition',
      code: 'core.featureFlag.targetingStale',
    });
    expect(await refusal(publish('desktop-a', 1))).toMatchObject({
      code: 'core.featureFlag.targetingStale',
    });
    // A relaunched desktop is a new publisher with its own sequence.
    await expect(publish('desktop-b', 1)).resolves.toEqual({ version: 1 });
  });

  it('refuses any credential field in a published targeting snapshot', async () => {
    const daemon = connectDaemon();
    for (const params of [
      {
        publisherId: 'desktop',
        version: 1,
        clientSideId: 'test-id',
        context: { ...ANONYMOUS_CONTEXT, apiKey: 'canopy_live_secret' },
      },
      {
        publisherId: 'desktop',
        version: 1,
        clientSideId: 'test-id',
        context: ANONYMOUS_CONTEXT,
        token: 'gho_secret',
      },
    ])
      expect(
        await refusal(
          daemon
            .client()
            .instruction('core.featureFlag.targeting.publish', params as never),
        ),
      ).toMatchObject({ kind: 'invalid_argument' });
    expect(daemon.evaluator.getTargetingVersion()).toBe(0);
  });

  it('keeps the evaluator controls and the desktop scope to the launching desktop', async () => {
    configureLaunchDarkly(true);
    const daemon = connectDaemon();
    daemon.publish('test-id');
    ld.values = { [SAMPLE_FLAG]: true };
    await daemon.evaluator.initialize();
    const ordinary = daemon.client(ORDINARY_CALLER);

    for (const [name, params] of [
      ['core.featureFlag.context.refresh', { mode: 'refresh' }],
      ['core.featureFlag.context.refresh', { mode: 'invalidate' }],
      ['core.featureFlag.retry.request', { trigger: 'window_focus' }],
      [
        'core.featureFlag.targeting.publish',
        {
          publisherId: 'intruder',
          version: 99,
          clientSideId: 'another-id',
          context: ANONYMOUS_CONTEXT,
        },
      ],
    ] as const)
      expect(
        (
          await refusal(
            (
              ordinary.instruction as (
                name: string,
                params: unknown,
              ) => Promise<unknown>
            )(name, params),
          )
        ).kind,
      ).toBe('permission_denied');
    expect(
      await refusal(
        ordinary.query('core.featureFlag.snapshot.get', { scope: 'desktop' }),
      ),
    ).toMatchObject({
      kind: 'permission_denied',
      code: 'core.featureFlag.desktopScopeRefused',
    });
    const frames: unknown[] = [];
    const handle = await ordinary.openStream('core.featureFlag.events', {
      scope: 'desktop',
    });
    handle.onFrame((frame) => frames.push(frame));
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      kind: 'end',
      error: { code: 'core.featureFlag.desktopScopeRefused' },
    });
    // Nothing the ordinary caller sent changed the evaluator.
    expect(daemon.evaluator.getSnapshot().status).toBe('ready');
    expect(daemon.evaluator.isEnabled(SAMPLE_FLAG)).toBe(true);

    // The core view stays open to every reader; the peer reads every flag.
    const core = await ordinary.query('core.featureFlag.snapshot.get', {});
    expect(core.desktop).toBeUndefined();
    expect(core.flags[SAMPLE_FLAG]).toBe(true);
    const desktop = await daemon
      .client(PEER_CALLER)
      .query('core.featureFlag.snapshot.get', { scope: 'desktop' });
    expect(Object.keys(desktop.desktop?.values ?? {}).sort()).toEqual(
      Object.values(CLIENT_FEATURE_FLAGS)
        .map(({ key }) => key)
        .sort(),
    );
    expect(desktop.desktop?.liveValues[SAMPLE_FLAG]).toBe(true);
    expect(desktop.desktop?.contextIdentity).toMatch(/^[0-9a-f]{64}$/);
  });

  it('never contacts LaunchDarkly on a self-host or local-only daemon, whatever is published', async () => {
    for (const profile of [
      { selfHost: true, localOnly: false },
      { selfHost: false, localOnly: true },
    ]) {
      ld.reset();
      ld.values = Object.fromEntries(BOOLEAN_KEYS.map((key) => [key, true]));
      const daemon = createFlagDaemon(ld, profile);
      daemons.push(daemon);
      // From the first read, before any targeting is published.
      expect(daemon.evaluator.getSnapshot().status).toBe('not_configured');
      daemon.publish('test-id');
      const snapshot = await daemon.evaluator.initialize();
      expect(ld.starts).toBe(0);
      expect(snapshot.status).toBe('not_configured');
      expect(snapshot.values).toEqual(
        profile.localOnly
          ? getLocalOnlyClientFeatureFlagDefaults()
          : DISABLED_DEFAULTS,
      );
    }
  });

  it("grants the desktop scope and controls only to the launching desktop's proven peer", async () => {
    const { connectionCaller } =
      await import('../../../../core-daemon/src/daemon');
    const { windowConnectionCaller } =
      await import('../../../../core-daemon/src/window-admission');
    const {
      DAEMON_FEATURE_FLAG_CALLER_GRANTS,
      DAEMON_FEATURE_FLAG_READ_GRANTS,
    } = await import('../../../../core-daemon/src/feature-flag-module');
    const callerFor = (
      peer: boolean,
      window: { windowInstanceId: string; issuerLeaseId: string } | null,
    ): CanopyCallerDescriptor => {
      // connectionCaller's grant lists are positional: identity, authority,
      // then 31 lists before the feature flag grants.
      const caller = (
        connectionCaller as unknown as (
          ...args: unknown[]
        ) => CanopyCallerDescriptor
      )(
        { connectionId: 'conn-ff', lease: null, owner: false, peer, window },
        'local',
        ...Array.from({ length: 31 }, () => []),
        {
          read: DAEMON_FEATURE_FLAG_READ_GRANTS,
          desktop: DAEMON_FEATURE_FLAG_CALLER_GRANTS,
        },
      );
      return window ? windowConnectionCaller(caller, window) : caller;
    };
    const peer = callerFor(true, null);
    const ordinary = callerFor(false, null);
    const window = callerFor(true, {
      windowInstanceId: 'win-ff',
      issuerLeaseId: 'lease-ff',
    });
    expect(peer.grants).toEqual(
      expect.arrayContaining([
        FEATURE_FLAG_GRANTS.read,
        FEATURE_FLAG_GRANTS.desktop,
      ]),
    );
    expect(ordinary.grants).toContain(FEATURE_FLAG_GRANTS.read);
    expect(ordinary.grants).not.toContain(FEATURE_FLAG_GRANTS.desktop);
    expect(window.grants).not.toContain(FEATURE_FLAG_GRANTS.desktop);
    // Every evaluator control requires the desktop grant.
    for (const definition of Object.values(
      CORE_FEATURE_FLAG_INSTRUCTION_DEFINITIONS,
    ))
      expect(definition.requiredGrants).toEqual([FEATURE_FLAG_GRANTS.desktop]);
  });

  it('leaves Electron main with no LaunchDarkly client and no evaluator', () => {
    const mainRoot = resolve(__dirname, '..');
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const file = join(dir, name);
        if (statSync(file).isDirectory()) {
          if (name !== '__tests__' && name !== '__scratch__') walk(file);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(name)) continue;
        const source = readFileSync(file, 'utf8').replace(
          /^import type .*$/gm,
          '',
        );
        if (
          /['"](?:launchdarkly-[^'"]+|@launchdarkly\/[^'"]+)['"]/.test(
            source,
          ) ||
          /core-runtime\/node\/feature-flag['"]/.test(source)
        )
          offenders.push(relative(mainRoot, file));
      }
    };
    walk(mainRoot);
    expect(offenders).toEqual([]);
  });

  it('keeps no main fallback: an unreachable daemon is an error snapshot, never an evaluation', async () => {
    configureLaunchDarkly(true);
    ld.values = Object.fromEntries(BOOLEAN_KEYS.map((key) => [key, true]));
    daemonRef.current = null;
    const service = getFeatureFlagService();
    const snapshot = await service.initialize();

    expect(ld.starts).toBe(0);
    expect(snapshot.status).toBe('error');
    expect(snapshot.error).toContain('feature flag service is unavailable');
    expect(snapshot.values).toEqual(UNAVAILABLE_DEFAULTS);
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(
      UNAVAILABLE_DEFAULTS[SAMPLE_FLAG] === true,
    );
  });

  it('mirrors the daemon state in main, newest first, and forgets the old account at once', async () => {
    configureLaunchDarkly(true);
    ld.values = { [SAMPLE_FLAG]: true };
    const daemon = connectDaemon();
    const service = getFeatureFlagService();
    await service.initialize();
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(true);
    expect(service.getLiveBooleanValue(SAMPLE_FLAG)).toBe(true);
    const labs = service.getLabsAvailabilityState();
    expect(labs.contextIdentity).toBe(
      daemon.evaluator.getDesktopState().contextIdentity,
    );

    // A live change reaches the mirror through the desktop-scope stream.
    ld.values = { [SAMPLE_FLAG]: false };
    ld.emitChange();
    await settle();
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(false);

    // An account switch clears the old account's live values in main at
    // once, and a late state from before the switch never comes back.
    const before = daemon.evaluator.getDesktopState();
    service.invalidateContext();
    expect(service.getLabsAvailabilityState().contextIdentity).toBeNull();
    expect(service.getLiveBooleanValue(SAMPLE_FLAG)).toBeUndefined();
    await settle();
    expect(daemon.evaluator.getDesktopState().contextIdentity).toBeNull();
    (service as unknown as { applyState(state: unknown): void }).applyState({
      ...before,
      revision: before.revision + 1_000,
    });
    expect(service.getLiveBooleanValue(SAMPLE_FLAG)).toBeUndefined();
  });

  it('forwards window focus and power resume retries to the daemon', async () => {
    configureLaunchDarkly(true);
    ld.start = 'fail';
    const daemon = connectDaemon();
    const service = getFeatureFlagService();
    await service.initialize();
    const retry = jest.spyOn(daemon.evaluator, 'requestRetry');
    const { installFeatureFlagRecoveryTriggers } =
      await import('../feature-flags/recovery-triggers');
    const listeners = new Map<string, () => void>();
    const source = {
      on: (event: string, listener: () => void): void => {
        listeners.set(event, listener);
      },
      removeListener: (): void => undefined,
    };
    const uninstall = installFeatureFlagRecoveryTriggers(service, {
      app: source,
      powerMonitor: source,
    });
    listeners.get('browser-window-focus')?.();
    listeners.get('resume')?.();
    await settle();
    expect(retry.mock.calls).toEqual([['window_focus'], ['power_resume']]);
    uninstall();
  });

  it('never republishes the previous account when the account switches mid-probe', async () => {
    configureLaunchDarkly(true);
    connectDaemon();
    const service = getFeatureFlagService();
    await service.initialize();
    expect(ld.contexts.at(-1)?.key).toBe('anonymous-install');

    // A refresh for account A is still probing when the account switches.
    let release!: () => void;
    probe.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    probe.key = 'account-a';
    const inFlight = service.refreshContext();
    await settle();
    probe.key = 'account-b';
    service.invalidateContext();
    const joined = service.refreshContext();
    release();
    await Promise.all([inFlight, joined]);
    await settle();

    expect(ld.contexts.map(({ key }) => key)).not.toContain('account-a');
    expect(ld.contexts.at(-1)?.key).toBe('account-b');
    expect(service.getSnapshot().status).toBe('ready');
  });

  it('publishes its targeting again when core-daemon restarts', async () => {
    configureLaunchDarkly(true);
    ld.values = { [SAMPLE_FLAG]: true };
    const first = connectDaemon();
    const service = getFeatureFlagService();
    await service.initialize();
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(true);

    // The daemon is replaced: the stream drops and a fresh daemon, with no
    // targeting, answers the reconnect.
    const second = connectDaemon();
    first.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await settle();

    expect(second.evaluator.getTargetingVersion()).toBeGreaterThan(0);
    expect(second.evaluator.getSnapshot().status).toBe('ready');
    expect(service.getSnapshot().status).toBe('ready');
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(true);
  });

  it('retries a failed publish until core-daemon answers', async () => {
    configureLaunchDarkly(true);
    ld.values = { [SAMPLE_FLAG]: true };
    daemonRef.current = null;
    const service = getFeatureFlagService();
    expect((await service.initialize()).status).toBe('error');

    connectDaemon();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await settle();
    expect(service.getSnapshot().status).toBe('ready');
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(true);
  });

  // Run 5: a publish whose reply never comes on a surviving connection ends
  // within a bounded time; startup settles and the retry publishes a newer
  // targeting version the daemon applies.
  it('bounds an unanswered targeting publish so startup settles and a newer version lands', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    configureLaunchDarkly(true);
    ld.values = { [SAMPLE_FLAG]: true };
    const daemon = connectDaemon();
    const realInstruction = daemon.dispatcher.instruction.bind(
      daemon.dispatcher,
    );
    let lostReplies = 0;
    jest
      .spyOn(daemon.dispatcher, 'instruction')
      .mockImplementation((...args) => {
        if (args[0] !== 'core.featureFlag.targeting.publish' || lostReplies > 0)
          return realInstruction(...args);
        // The daemon applies the publish; its reply is lost.
        lostReplies += 1;
        void realInstruction(...args).catch(() => undefined);
        return new Promise<never>(() => undefined);
      });
    const publish = jest.spyOn(daemon.evaluator, 'publishTargeting');
    const service = getFeatureFlagService();
    let initialized = false;
    void service.initialize().then(() => {
      initialized = true;
    });
    await settle();
    expect(lostReplies).toBe(1);

    for (let step = 0; step < 24 && !initialized; step += 1) {
      await jest.advanceTimersByTimeAsync(5_000);
      await settle();
    }
    for (let step = 0; step < 12; step += 1) {
      await jest.advanceTimersByTimeAsync(5_000);
      await settle();
    }
    expect(initialized).toBe(true);
    const versions = publish.mock.calls.map(([input]) => input.version);
    expect(versions.length).toBeGreaterThanOrEqual(2);
    expect(versions.at(-1)).toBeGreaterThan(versions[0] ?? Infinity);
    expect(daemon.evaluator.getTargetingVersion()).toBe(versions.at(-1));
    expect(service.getSnapshot().status).toBe('ready');
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(true);
  });

  // Run 6: the mirror's stream open whose reply never comes ends at the 20 s
  // bound and fails closed; unbounded, the mirror stayed subscribed-pending
  // forever (never failed closed, never reopened). A later open serves.
  it('bounds an unanswered mirror stream open so the mirror fails closed and reopens', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    configureLaunchDarkly(true);
    ld.values = { [SAMPLE_FLAG]: true };
    const daemon = connectDaemon();
    const realOpen = daemon.dispatcher.openStream.bind(daemon.dispatcher);
    let lostOpens = 0;
    let desktopOpens = 0;
    const lost: { answer?: (handle: unknown) => void } = {};
    jest
      .spyOn(daemon.dispatcher, 'openStream')
      .mockImplementation((...args) => {
        const scope = (args[1] as { scope?: unknown } | undefined)?.scope;
        if (scope === 'desktop') desktopOpens += 1;
        if (lostOpens > 0 || scope !== 'desktop') return realOpen(...args);
        // The mirror's open reply is lost on a surviving connection.
        lostOpens += 1;
        return new Promise((resolve) => {
          lost.answer = resolve;
        }) as never;
      });
    const service = getFeatureFlagService();
    let initialized = false;
    void service.initialize().then(() => {
      initialized = true;
    });
    await settle();
    expect(initialized).toBe(true);
    expect(lostOpens).toBe(1);
    expect(service.getSnapshot().status).toBe('ready');

    // Exactly the 20 s bound (the first reopen waits 1 s more).
    for (let step = 0; step < 4; step += 1) {
      await jest.advanceTimersByTimeAsync(5_000);
      await settle();
    }
    // Failed closed: no live stream is behind the mirror's state.
    expect(service.getSnapshot().status).toBe('error');

    // A reply that arrives after the deadline is closed, never kept.
    const late = { close: jest.fn(), onFrame: jest.fn() };
    lost.answer?.(late);
    await settle();
    expect(late.close).toHaveBeenCalledTimes(1);
    expect(late.onFrame).not.toHaveBeenCalled();

    for (let step = 0; step < 12; step += 1) {
      await jest.advanceTimersByTimeAsync(5_000);
      await settle();
    }
    expect(service.getSnapshot().status).toBe('ready');
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(true);
    expect(desktopOpens).toBe(2);
  });

  // Run 5 minor: a stream that ends while its buffered frames drain keeps no
  // abort listener on the shared connection; nor does a relayed stream opened
  // on a connection that is already gone stay open.
  it('keeps no abort listener for a stream that ends during subscription', async () => {
    const { createDaemonFeatureFlagRelay, createDaemonFeatureFlagTransport } =
      await import('../canopy-runtime/daemon-feature-flags-route');
    const fakeClient = (
      aborted: boolean,
    ): { client: never; listeners: Set<unknown>; closes: () => number } => {
      const listeners = new Set<unknown>();
      let closes = 0;
      const signal = {
        aborted,
        addEventListener: (_type: string, listener: unknown): void =>
          void listeners.add(listener),
        removeEventListener: (_type: string, listener: unknown): void =>
          void listeners.delete(listener),
      };
      const client = {
        signal,
        // As core-client: buffered frames drain synchronously in onFrame.
        openStream: (): Promise<unknown> =>
          Promise.resolve({
            onFrame: (deliver: (frame: unknown) => void): void =>
              deliver({ kind: 'end', outcome: 'completed', error: null }),
            close: (): void => {
              closes += 1;
            },
          }),
      };
      return { client: client as never, listeners, closes: () => closes };
    };

    const mirror = fakeClient(false);
    let mirrorEnds = 0;
    await createDaemonFeatureFlagTransport(() =>
      Promise.resolve(mirror.client),
    ).subscribe(
      () => undefined,
      () => {
        mirrorEnds += 1;
      },
    );
    expect(mirrorEnds).toBe(1);
    expect(mirror.listeners.size).toBe(0);

    const relayed = fakeClient(false);
    const ends: unknown[] = [];
    const sink = {
      emitAt: (cursor: unknown): unknown => cursor,
      end: (outcome: string, error?: unknown): void =>
        void ends.push(error ?? outcome),
    } as never;
    const context = {
      signal: new AbortController().signal,
      caller: ORDINARY_CALLER,
    } as never;
    await createDaemonFeatureFlagRelay(() =>
      Promise.resolve(relayed.client),
    ).streams['core.featureFlag.events']({}, context, sink);
    expect(ends).toEqual(['completed']);
    expect(relayed.listeners.size).toBe(0);

    // The connection was gone before the listener could be attached.
    const gone = fakeClient(true);
    const goneEnds: unknown[] = [];
    await createDaemonFeatureFlagRelay(() =>
      Promise.resolve(gone.client),
    ).streams['core.featureFlag.events']({}, context, {
      emitAt: (cursor: unknown): unknown => cursor,
      end: (outcome: string, error?: unknown): void =>
        void goneEnds.push(error ?? outcome),
    } as never);
    expect(goneEnds).toEqual([
      expect.objectContaining({ kind: 'unavailable' }),
    ]);
    expect(gone.closes()).toBe(1);
    expect(gone.listeners.size).toBe(0);
  });

  // Run 1 F1: the daemon's own generation bump for a new identity is no
  // account change, so it never repeats the probe round.
  it('probes once per refresh when the targeting identity changes', async () => {
    configureLaunchDarkly(true);
    const daemon = connectDaemon();
    const service = getFeatureFlagService();
    await service.initialize();
    await settle();
    const publishes = jest.spyOn(daemon.evaluator, 'publishTargeting');
    const probesBefore = probe.calls;

    probe.key = 'another-install';
    await service.refreshContext();
    await settle();

    expect(probe.calls - probesBefore).toBe(1);
    expect(publishes).toHaveBeenCalledTimes(1);
    expect(ld.contexts.at(-1)?.key).toBe('another-install');
    expect(service.getContextGeneration()).toBe(
      daemon.evaluator.getContextGeneration(),
    );
  });

  // Run 1 F3: a lost stream is no live evaluator; the same daemon's state,
  // even at an unchanged revision, restores readiness on reconnect.
  it('degrades the mirror when the stream is lost and recovers on reconnect at an unchanged revision', async () => {
    configureLaunchDarkly(true);
    ld.values = { [SAMPLE_FLAG]: true };
    const daemon = connectDaemon();
    const service = getFeatureFlagService();
    await service.initialize();
    await settle();
    expect(service.getSnapshot().status).toBe('ready');
    const revision = daemon.evaluator.getDesktopState().revision;

    // The connection drops and the daemon is unreachable for a while.
    daemonRef.current = null;
    daemon.disconnect();
    await settle();
    const lost = service.getSnapshot();
    expect(lost.status).toBe('error');
    // The last live values stand, as through a LaunchDarkly outage.
    expect(lost.values[SAMPLE_FLAG]).toBe(true);
    // The renderer sees a fixed message, never transport detail.
    expect(lost.error).toBe('The feature flag service is unavailable.');

    // The same daemon answers the reconnect with nothing changed.
    daemonRef.current = daemon;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await settle();
    expect(daemon.evaluator.getDesktopState().revision).toBe(revision);
    expect(service.getSnapshot().status).toBe('ready');
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(true);
  });

  // Run 1 F4: an invalidation the daemon never received stays pending, and
  // the previous account's state is not taken back meanwhile.
  it('keeps a failed account invalidation pending until the same daemon confirms it', async () => {
    configureLaunchDarkly(true);
    ld.values = { [SAMPLE_FLAG]: true };
    probe.key = 'account-a';
    const daemon = connectDaemon();
    const service = getFeatureFlagService();
    await service.initialize();
    await settle();
    expect(service.getLiveBooleanValue(SAMPLE_FLAG)).toBe(true);

    // The switch's invalidation cannot reach the daemon; the open stream
    // still delivers the previous account's live changes.
    daemonRef.current = null;
    probe.key = 'account-b';
    service.invalidateContext();
    await settle();
    ld.values = { [SAMPLE_FLAG]: false };
    ld.emitChange();
    await settle();
    ld.values = { [SAMPLE_FLAG]: true };
    ld.emitChange();
    await settle();
    expect(service.getLiveBooleanValue(SAMPLE_FLAG)).toBeUndefined();
    expect(service.getLabsAvailabilityState().contextIdentity).toBeNull();

    // Reconnected to the same daemon: the invalidation lands before the
    // next account is published.
    daemonRef.current = daemon;
    const invalidate = jest.spyOn(daemon.evaluator, 'invalidateContext');
    const publish = jest.spyOn(daemon.evaluator, 'publishTargeting');
    await service.refreshContext();
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate.mock.invocationCallOrder[0]).toBeLessThan(
      publish.mock.invocationCallOrder[0] ?? 0,
    );
    expect(ld.contexts.at(-1)?.key).toBe('account-b');
    expect(service.getSnapshot().status).toBe('ready');
  });

  // Run 1 F5: recovery uses this desktop's facts as of the retry, as the
  // in-process evaluator probed them on every start.
  it('probes fresh targeting before a window-focus retry and before a backoff retry', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    configureLaunchDarkly(true);
    ld.start = 'fail';
    const daemon = connectDaemon();
    const service = getFeatureFlagService();
    await service.initialize();
    await settle();
    expect(service.getSnapshot().status).toBe('error');
    const starts = ld.starts;

    // A backoff retry: the account changed while LaunchDarkly was down.
    probe.key = 'backoff-account';
    ld.start = 'ok';
    await jest.advanceTimersByTimeAsync(20_000);
    await settle();
    expect(ld.starts).toBeGreaterThan(starts);
    expect(ld.contexts.at(-1)?.key).toBe('backoff-account');

    // A window-focus retry after another failure probes again first.
    ld.start = 'fail';
    await daemon.evaluator.initialize();
    await settle();
    const probes = probe.calls;
    probe.key = 'focus-account';
    ld.start = 'ok';
    await jest.advanceTimersByTimeAsync(10_000);
    service.requestRetry('window_focus');
    // A burst of focus events probes once.
    service.requestRetry('window_focus');
    await settle();
    expect(probe.calls - probes).toBe(1);
    expect(ld.contexts.at(-1)?.key).toBe('focus-account');
    expect(service.getSnapshot().status).toBe('ready');
  });

  // Run 1 F2: a daemon the CLI launched first does not know this app as its
  // launching desktop. Main takes it over through the owner lifecycle and
  // attaches again with its proof; it never borrows the desktop grant.
  it('takes a CLI-launched daemon over from its exited owner, then publishes as the proven peer', async () => {
    configureLaunchDarkly(true);
    ld.values = { [SAMPLE_FLAG]: true };
    mockOwnership.owned = false;
    const daemon = connectDaemon();
    const service = getFeatureFlagService();
    await service.initialize();
    await settle();

    expect(mockOwnership.takeovers).toBe(1);
    // The session attached before the takeover carried no proof: replaced.
    expect(mockOwnership.closes).toBe(1);
    expect(daemon.evaluator.getTargetingVersion()).toBeGreaterThan(0);
    expect(service.getSnapshot().status).toBe('ready');
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(true);
  });

  it('never borrows the desktop grant while the CLI owner runs, and recovers once it exits', async () => {
    configureLaunchDarkly(true);
    ld.values = { [SAMPLE_FLAG]: true };
    mockOwnership.owned = false;
    mockOwnership.cliAlive = true;
    const daemon = connectDaemon();
    const service = getFeatureFlagService();
    const snapshot = await service.initialize();
    expect(snapshot.status).toBe('error');
    expect(daemon.evaluator.getTargetingVersion()).toBe(0);
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(
      UNAVAILABLE_DEFAULTS[SAMPLE_FLAG] === true,
    );

    // The CLI exits; the mirror's backoff (first retry after 1 s) takes the
    // daemon over. A loaded runner can need longer than that for the
    // takeover, publish and refresh, so wait for them, not a fixed time.
    mockOwnership.cliAlive = false;
    await settleUntil(
      () =>
        daemon.evaluator.getTargetingVersion() > 0 &&
        service.getSnapshot().status === 'ready',
    );
    await settle();
    expect(daemon.evaluator.getTargetingVersion()).toBeGreaterThan(0);
    expect(service.getSnapshot().status).toBe('ready');
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(true);
  });

  // Run 2 F2: the production CLI launch hands its daemon no owner secret, so
  // that daemon offers no CAN-6986 takeover. Desktop flags stay closed and
  // the grantless session is never kept. Run 3 F2: the relay keeps no lease
  // on that daemon either (it would hold the daemon past the CLI), so main's
  // clients get a retryable unavailable instead of the core view meanwhile.
  it.skip('keeps desktop flags closed on a daemon the CLI launched, holds no grantless session, and keeps no relay lease on it', async () => {
    const cliRuntime = readFileSync(
      resolve(__dirname, '../../../../desktop-cli/src/runtime.ts'),
      'utf8',
    );
    expect(cliRuntime).toContain('createCanopyDaemonHostLaunch(');
    expect(cliRuntime).not.toMatch(/ownerCredential|ownerHandover/);

    configureLaunchDarkly(true);
    ld.values = { [SAMPLE_FLAG]: true };
    mockOwnership.owned = false;
    mockOwnership.claimOffered = false;
    const daemon = connectDaemon();
    const service = getFeatureFlagService();
    const snapshot = await service.initialize();
    await settle();

    expect(snapshot.status).toBe('error');
    expect(daemon.evaluator.getTargetingVersion()).toBe(0);
    expect(mockOwnership.takeovers).toBeGreaterThan(0);
    // Every grantless session the mirror attached was closed again.
    expect(mockOwnership.closes).toBeGreaterThan(0);

    const { createDaemonFeatureFlagRelay } =
      await import('../canopy-runtime/daemon-feature-flags-route');
    const relay = createDaemonFeatureFlagRelay();
    const context = {
      signal: new AbortController().signal,
      caller: ORDINARY_CALLER,
    } as never;
    const relayAttaches = mockOwnership.attaches.length;
    await expect(
      relay.queries['core.featureFlag.snapshot.get']({}, context),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    // Refused before any session is attached: no lease is taken for it.
    expect(mockOwnership.attaches.length).toBe(relayAttaches);
    await expect(
      relay.queries['core.featureFlag.snapshot.get'](
        { scope: 'desktop' },
        context,
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.featureFlag.desktopScopeRefused' },
    });
  });

  // Run 3 F2: while the desktop stays open on a daemon the CLI launched,
  // nothing of main's keeps that daemon alive: the relay releases its session
  // and its streams end retryable, and the mirror re-probes with a bounded
  // backoff whose lease-free gaps outlast the daemon's 30 s idle grace. Once
  // the CLI has exited and its daemon idled out, this app launches its own
  // and recovers within a bounded time, the relay included.
  it('holds no lease that keeps a CLI-launched daemon alive and recovers within a bounded time once it exits', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    configureLaunchDarkly(true);
    ld.values = { [SAMPLE_FLAG]: true };
    mockOwnership.owned = false;
    mockOwnership.claimOffered = false;
    const cliDaemon = connectDaemon();
    const { createDaemonFeatureFlagRelay } =
      await import('../canopy-runtime/daemon-feature-flags-route');
    const relay = createDaemonFeatureFlagRelay();
    const context = (): never =>
      ({
        signal: new AbortController().signal,
        caller: ORDINARY_CALLER,
      }) as never;
    const RELAY = 'electron-main:feature-flags-relay';
    const MIRROR = 'electron-main:feature-flags';
    // A window follows the core view before main learns whose daemon it is.
    let relayItems = 0;
    let relayEnd: unknown;
    const sink = {
      emitAt: (cursor: unknown): unknown => {
        relayItems += 1;
        return cursor;
      },
      end: (outcome: string, error?: unknown): void => {
        relayEnd = error ?? outcome;
      },
    } as never;
    await relay.streams['core.featureFlag.events']({}, context(), sink);
    await settle();
    expect(relayItems).toBe(1);

    const service = getFeatureFlagService();
    const started = Date.now();
    const snapshot = await service.initialize();
    await settle();
    expect(snapshot.status).toBe('error');
    expect(cliDaemon.evaluator.getTargetingVersion()).toBe(0);
    // The relay's session is released and its stream ends retryable.
    expect(mockOwnership.closed).toContain(RELAY);
    expect(relayEnd).toMatchObject({ kind: 'unavailable' });
    const relayAttaches = (): number =>
      mockOwnership.attaches.filter(({ id }) => id === RELAY).length;
    const attachedRelay = relayAttaches();
    await expect(
      relay.queries['core.featureFlag.snapshot.get']({}, context()),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(relayAttaches()).toBe(attachedRelay);

    // Five minutes with the CLI still running: the mirror keeps re-probing,
    // but after its first steps every lease-free gap outlasts the idle grace.
    for (let step = 0; step < 60; step += 1) {
      await jest.advanceTimersByTimeAsync(5_000);
      await settle();
    }
    const probes = mockOwnership.attaches
      .filter(({ id }) => id === MIRROR)
      .map(({ at }) => at);
    const steady = probes.filter((at) => at >= started + 60_000);
    expect(steady.length).toBeGreaterThan(0);
    for (let index = 1; index < steady.length; index += 1)
      expect((steady[index] ?? 0) - (steady[index - 1] ?? 0)).toBeGreaterThan(
        30_000,
      );
    expect(relayAttaches()).toBe(attachedRelay);
    expect(cliDaemon.evaluator.getTargetingVersion()).toBe(0);

    // The CLI exits and its daemon idles out; this app launches its own.
    mockOwnership.owned = true;
    const own = connectDaemon();
    const exited = Date.now();
    for (let step = 0; step < 24; step += 1) {
      await jest.advanceTimersByTimeAsync(5_000);
      await settle();
    }
    expect(Date.now() - exited).toBeLessThanOrEqual(120_000);
    expect(own.evaluator.getTargetingVersion()).toBeGreaterThan(0);
    expect(service.getSnapshot().status).toBe('ready');
    expect(service.isEnabled(SAMPLE_FLAG)).toBe(true);
    // The relay serves the core view again.
    const coreView = await relay.queries['core.featureFlag.snapshot.get'](
      {},
      context(),
    );
    expect(coreView.desktop).toBeUndefined();
    expect(coreView.flags[SAMPLE_FLAG]).toBe(true);
  });

  // Run 2 F4: a state that crosses an account switch (an older refresh or
  // publish landing late, under a new generation) never restores the previous
  // account before the daemon confirms the newest invalidation.
  it('fences account-scoped state until the daemon confirms the newest invalidation', async () => {
    configureLaunchDarkly(true);
    ld.values = { [SAMPLE_FLAG]: true };
    probe.key = 'account-a';
    const daemon = connectDaemon();
    const service = getFeatureFlagService();
    await service.initialize();
    await settle();
    expect(service.getLiveBooleanValue(SAMPLE_FLAG)).toBe(true);
    const notified: Array<string | null> = [];
    service.onSnapshotChanged(() =>
      notified.push(service.getLabsAvailabilityState().contextIdentity),
    );

    // The switch's invalidation has not reached the daemon yet.
    daemonRef.current = null;
    probe.key = 'account-b';
    service.invalidateContext();
    await settle();

    // Meanwhile a refresh for the previous account lands in the daemon: a
    // new targeting identity, so a newer generation, on the open stream.
    daemon.publish('test-id', { ...ANONYMOUS_CONTEXT, key: 'account-a-late' });
    await daemon.evaluator.refreshContext();
    await settle();
    expect(daemon.evaluator.getDesktopState().contextIdentity).not.toBeNull();
    expect(service.getLiveBooleanValue(SAMPLE_FLAG)).toBeUndefined();
    expect(service.getLabsAvailabilityState().contextIdentity).toBeNull();
    expect(notified.filter((identity) => identity !== null)).toEqual([]);

    // Once the daemon confirms, the next account is published and served.
    daemonRef.current = daemon;
    await service.refreshContext();
    await settle();
    expect(ld.contexts.at(-1)?.key).toBe('account-b');
    expect(service.getSnapshot().status).toBe('ready');
    expect(service.getLiveBooleanValue(SAMPLE_FLAG)).toBe(true);
  });

  // Run 3 F4: the fence holds through initial synchronization. The account
  // switches while main's first refresh is in the daemon, before main has
  // applied any daemon state, and the invalidation cannot reach the daemon:
  // that refresh's reply carries the previous account and is never applied.
  // Then a second switch crosses the reply to the first invalidation: only
  // the daemon's reply to the newest one lifts the fence.
  it('keeps the account fence through initial synchronization until the daemon confirms the newest of overlapping invalidations', async () => {
    configureLaunchDarkly(true);
    ld.values = { [SAMPLE_FLAG]: true };
    probe.key = 'account-a';
    const daemon = connectDaemon();
    const service = getFeatureFlagService();
    const notified: Array<string | null> = [];
    service.onSnapshotChanged(() =>
      notified.push(service.getLabsAvailabilityState().contextIdentity),
    );
    const evaluator = daemon.evaluator;
    const realRefresh = evaluator.refreshContext.bind(evaluator);
    jest.spyOn(evaluator, 'refreshContext').mockImplementationOnce(async () => {
      probe.key = 'account-b';
      daemonRef.current = null;
      service.invalidateContext();
      return realRefresh();
    });
    const initial = await service.initialize();
    await settle();
    // The daemon evaluated the previous account; main applied none of it.
    expect(evaluator.getDesktopState().contextIdentity).not.toBeNull();
    expect(initial.status).not.toBe('ready');
    expect(service.getLiveBooleanValue(SAMPLE_FLAG)).toBeUndefined();
    expect(service.getLabsAvailabilityState().contextIdentity).toBeNull();
    expect(notified.filter((identity) => identity !== null)).toEqual([]);

    // Reconnected: a third account signs in while the daemon answers the
    // first invalidation; that reply confirms nothing.
    daemonRef.current = daemon;
    const realInvalidate = evaluator.invalidateContext.bind(evaluator);
    const fenceAtReply: Array<string | null> = [];
    const invalidate = jest
      .spyOn(evaluator, 'invalidateContext')
      .mockImplementationOnce(() => {
        realInvalidate();
        probe.key = 'account-c';
        service.invalidateContext();
        fenceAtReply.push(service.getLabsAvailabilityState().contextIdentity);
      });
    const publish = jest.spyOn(evaluator, 'publishTargeting');
    await service.refreshContext();
    await settle();
    expect(fenceAtReply).toEqual([null]);
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(invalidate.mock.invocationCallOrder[1]).toBeLessThan(
      publish.mock.invocationCallOrder[0] ?? 0,
    );
    expect(
      publish.mock.calls.map(([input]) => input.context.key),
    ).not.toContain('account-b');
    expect(ld.contexts.at(-1)?.key).toBe('account-c');
    expect(service.getSnapshot().status).toBe('ready');
    expect(service.getLiveBooleanValue(SAMPLE_FLAG)).toBe(true);
    expect(service.getLabsAvailabilityState().contextIdentity).toBe(
      evaluator.getDesktopState().contextIdentity,
    );
  });

  // Run 4 F4: the daemon takes an invalidation but its reply never arrives
  // on a connection that stays open. The wait is bounded: the fence stays
  // closed, the invalidation is sent again with backoff, and only the
  // daemon's confirmation of it lets the next account be published.
  it('keeps the account fence when an invalidation reply never arrives and confirms it again within a bounded time', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    configureLaunchDarkly(true);
    ld.values = { [SAMPLE_FLAG]: true };
    probe.key = 'account-a';
    const daemon = connectDaemon();
    const service = getFeatureFlagService();
    await service.initialize();
    await settle();
    expect(service.getLiveBooleanValue(SAMPLE_FLAG)).toBe(true);

    // The daemon runs the invalidation; its reply is lost.
    const realInstruction = daemon.dispatcher.instruction.bind(
      daemon.dispatcher,
    );
    const instruction = jest
      .spyOn(daemon.dispatcher, 'instruction')
      .mockImplementationOnce((...args) => {
        void realInstruction(...args).catch(() => undefined);
        return new Promise<never>(() => undefined);
      });
    const invalidate = jest.spyOn(daemon.evaluator, 'invalidateContext');
    const publish = jest.spyOn(daemon.evaluator, 'publishTargeting');
    probe.key = 'account-b';
    service.invalidateContext();
    await settle();
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(service.getLiveBooleanValue(SAMPLE_FLAG)).toBeUndefined();
    // A refresh meanwhile joins the fence and never publishes account-b
    // before the confirmation.
    void service.refreshContext();
    ld.values = { [SAMPLE_FLAG]: false };
    ld.emitChange();
    await settle();
    expect(service.getLiveBooleanValue(SAMPLE_FLAG)).toBeUndefined();
    expect(service.getLabsAvailabilityState().contextIdentity).toBeNull();
    expect(publish).not.toHaveBeenCalled();

    // Within two minutes the invalidation is sent again and confirmed.
    ld.values = { [SAMPLE_FLAG]: true };
    for (let step = 0; step < 24; step += 1) {
      await jest.advanceTimersByTimeAsync(5_000);
      await settle();
    }
    expect(invalidate.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(publish).toHaveBeenCalled();
    expect(invalidate.mock.invocationCallOrder[1]).toBeLessThan(
      publish.mock.invocationCallOrder[0] ?? 0,
    );
    expect(
      publish.mock.calls.map(([input]) => input.context.key),
    ).not.toContain('account-a');
    expect(ld.contexts.at(-1)?.key).toBe('account-b');
    expect(service.getSnapshot().status).toBe('ready');
    expect(service.getLiveBooleanValue(SAMPLE_FLAG)).toBe(true);
  });

  // Run 4: the relay to main's other clients is fenced like main's mirror.
  // While an account invalidation is unconfirmed, relayed streams end
  // retryable, deliver nothing more, and relayed reads (including one in
  // flight across the switch) are refused; confirmation reopens the relay.
  it('fences relayed reads and stream delivery until the daemon confirms the newest invalidation', async () => {
    configureLaunchDarkly(true);
    ld.values = { [SAMPLE_FLAG]: true };
    probe.key = 'account-a';
    const daemon = connectDaemon();
    const service = getFeatureFlagService();
    await service.initialize();
    await settle();
    const { createDaemonFeatureFlagRelay } =
      await import('../canopy-runtime/daemon-feature-flags-route');
    const relay = createDaemonFeatureFlagRelay();
    const context = (): never =>
      ({
        signal: new AbortController().signal,
        caller: ORDINARY_CALLER,
      }) as never;
    let relayItems = 0;
    let relayEnd: unknown;
    const sink = {
      emitAt: (cursor: unknown): unknown => {
        relayItems += 1;
        return cursor;
      },
      end: (outcome: string, error?: unknown): void => {
        relayEnd = error ?? outcome;
      },
    } as never;
    await relay.streams['core.featureFlag.events']({}, context(), sink);
    await settle();
    expect(relayItems).toBe(1);
    const read = async (): Promise<{ flags: Record<string, unknown> }> =>
      relay.queries['core.featureFlag.snapshot.get']({}, context());
    expect((await read()).flags[SAMPLE_FLAG]).toBe(true);

    // A relayed read is in the daemon when the account switches.
    const realQuery = daemon.dispatcher.query.bind(daemon.dispatcher);
    let answerRead = (): void => undefined;
    jest.spyOn(daemon.dispatcher, 'query').mockImplementationOnce(
      (...args) =>
        new Promise((resolve) => {
          answerRead = (): void => resolve(realQuery(...args));
        }) as never,
    );
    const crossing = read();
    await settle();
    // The switch's invalidation is in the daemon; its reply is held.
    const realInstruction = daemon.dispatcher.instruction.bind(
      daemon.dispatcher,
    );
    let confirm = (): void => undefined;
    jest.spyOn(daemon.dispatcher, 'instruction').mockImplementationOnce(
      (...args) =>
        new Promise((resolve) => {
          confirm = (): void => resolve(realInstruction(...args));
        }) as never,
    );
    probe.key = 'account-b';
    service.invalidateContext();
    await settle();

    // The open relay stream ended retryable and delivers nothing more.
    expect(relayEnd).toMatchObject({ kind: 'unavailable' });
    const delivered = relayItems;
    ld.values = { [SAMPLE_FLAG]: false };
    ld.emitChange();
    await settle();
    expect(relayItems).toBe(delivered);
    // The read that crossed the switch is refused, as is a new one.
    answerRead();
    await expect(crossing).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    await expect(read()).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    // No relayed stream opens meanwhile.
    let reopenedItems = 0;
    await expect(
      relay.streams['core.featureFlag.events']({}, context(), {
        emitAt: (cursor: unknown): unknown => {
          reopenedItems += 1;
          return cursor;
        },
        end: (): void => undefined,
      } as never),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(reopenedItems).toBe(0);

    // The daemon confirms; the next account is served through the relay.
    ld.values = { [SAMPLE_FLAG]: true };
    confirm();
    await service.refreshContext();
    await settle();
    expect(ld.contexts.at(-1)?.key).toBe('account-b');
    expect(service.getSnapshot().status).toBe('ready');
    expect((await read()).flags[SAMPLE_FLAG]).toBe(true);
  });

  // Run 2 F5: the backoff probe can finish after the attempt it was for has
  // already started on older targeting; the daemon applies the late facts
  // instead of keeping them for an unrelated refresh.
  it('applies targeting a late backoff probe publishes after the attempt recovered', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    configureLaunchDarkly(true);
    ld.start = 'fail';
    const daemon = connectDaemon();
    const service = getFeatureFlagService();
    await service.initialize();
    await settle();
    expect(service.getSnapshot().status).toBe('error');

    // The account changed during the outage, and its probe is slow.
    let release!: () => void;
    probe.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    probe.key = 'late-account';
    ld.start = 'ok';
    await jest.advanceTimersByTimeAsync(20_000);
    await settle();
    // The attempt ran on the targeting it had and recovered.
    expect(daemon.evaluator.getSnapshot().status).toBe('ready');
    expect(ld.contexts.at(-1)?.key).toBe('anonymous-install');

    release();
    await settle();
    expect(ld.contexts.at(-1)?.key).toBe('late-account');
    expect(daemon.evaluator.getDesktopState().contextIdentity).toBe(
      service.getLabsAvailabilityState().contextIdentity,
    );
    expect(service.getSnapshot().status).toBe('ready');
  });

  // Run 2 F6: an identity-only update (a background retry under another
  // targeting that fails again the same way) tells Labs to pick the cached
  // availability for that context; a backoff step alone stays quiet.
  it('notifies Labs of a targeting identity change that leaves the public snapshot as it was', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    configureLaunchDarkly(true);
    ld.start = 'fail';
    const daemon = connectDaemon();
    const service = getFeatureFlagService();
    await service.initialize();
    await settle();
    expect(service.getSnapshot().status).toBe('error');
    const before = service.getLabsAvailabilityState().contextIdentity;
    expect(before).not.toBeNull();
    const notified: Array<string | null> = [];
    service.onSnapshotChanged(() =>
      notified.push(service.getLabsAvailabilityState().contextIdentity),
    );

    probe.key = 'outage-account';
    await jest.advanceTimersByTimeAsync(20_000);
    await settle();
    const after = daemon.evaluator.getDesktopState().contextIdentity;
    expect(after).not.toBe(before);
    expect(service.getSnapshot().status).toBe('error');
    expect(service.getLabsAvailabilityState().contextIdentity).toBe(after);
    expect(notified).toContain(after);

    // The next backoff step under the same targeting changes nothing Labs
    // reads: no notification.
    const count = notified.length;
    const starts = ld.starts;
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(ld.starts).toBeGreaterThan(starts);
    expect(daemon.evaluator.getDesktopState().contextIdentity).toBe(after);
    expect(notified).toHaveLength(count);
  });

  it('probes no account on a build without LaunchDarkly', async () => {
    for (const local of [false, true]) {
      localOnly = local;
      configureLaunchDarkly(local);
      const daemon = connectDaemon();
      const service = getFeatureFlagService();
      const snapshot = await service.initialize();
      expect(probe.calls).toBe(0);
      expect(ld.starts).toBe(0);
      expect(snapshot.status).toBe('not_configured');
      expect(daemon.evaluator.getTargetingVersion()).toBeGreaterThan(0);
      await disposeFeatureFlagService();
    }
  });
});

// CAN-9905 Labs: core-daemon evaluates and writes Labs (choices, pending
// sync, availability cache) over its flag evaluator and syncs choices through
// its Cloud account port with the Labs v2 header; Electron main only mirrors.
describe('Labs experiments on core-daemon (CAN-9905)', () => {
  const BASE = 'https://cloud.example.test';
  type Sent = {
    method?: string;
    path: string;
    body?: unknown;
    headers?: Record<string, string>;
    expectedAccountId?: string;
  };

  /** Core-daemon's Labs over a fake Cloud account port; null: no account. */
  async function attachDaemonLabs(
    daemon: FlagDaemon,
    accountId: string | null,
  ): Promise<{ dataRoot: string; sent: Sent[] }> {
    const { createDaemonLabsExperimentsModule } =
      await import('../../../../core-daemon/src/labs-experiments-module');
    const dataRoot = realpathSync(mkdtempSync(join(tmpdir(), 'labs-daemon-')));
    const sent: Sent[] = [];
    const choices: Record<string, boolean> = {};
    const requests = {
      current: (): Promise<unknown> =>
        Promise.resolve(
          accountId === null
            ? { kind: 'refused', reason: 'signed_out' }
            : { kind: 'ready', accountId, credentialGeneration: 1 },
        ),
      onAccountChanged: (): (() => void) => () => undefined,
      request: (input: Sent): Promise<unknown> => {
        sent.push(input);
        const id = input.path.split('/').at(-1) ?? '';
        const enabled = (input.body as { enabled?: boolean } | undefined)
          ?.enabled;
        if (input.method === 'PUT' && enabled !== undefined)
          choices[decodeURIComponent(id)] = enabled;
        return Promise.resolve({
          kind: 'response',
          status: 200,
          credentialGeneration: 1,
          accountId,
          body:
            input.method === 'PUT'
              ? {
                  experimentId: decodeURIComponent(id),
                  enabled,
                  updatedAt: new Date().toISOString(),
                  choices: { ...choices },
                }
              : { choices: { ...choices } },
        });
      },
    };
    // Custody's credential-free access projection reads the same account.
    const authority = {
      read: (): Promise<unknown> =>
        Promise.resolve({
          kind: 'ok',
          record: accountId && {
            accountId,
            apiKey: 'test-credential',
            serverApiKeyId: null,
            authMode: 'oauth',
            credentialSource: 'oauth_desktop',
          },
          credentialGeneration: 1,
          sessionExpired: false,
        }),
    };
    const labs = createDaemonLabsExperimentsModule({
      dataRoot,
      evaluator: daemon.evaluator,
      requests,
      account: { requests, authority },
      cloudBaseUrl: BASE,
    } as never);
    daemon.attachLabs(labs.module);
    startLabs(labs);
    return { dataRoot, sent };
  }

  /** As daemon.ts once it owns the published endpoint (Run 2 MF6). */
  const startLabs = (labs: object): void =>
    (labs as { start?: () => void }).start?.();

  type Snapshot = {
    ready: boolean;
    choicesReady: boolean;
    experiments: Array<{
      id: string;
      listed: boolean;
      enabled: boolean;
      choice: boolean | null;
      requiresEarlyAccess: boolean;
      blockedBy?: string;
    }>;
  };
  /** A listed experiment a person may switch on with no prerequisite. */
  function switchable(snapshot: Snapshot): string {
    const entry = snapshot.experiments.find(
      (candidate) =>
        candidate.listed &&
        !candidate.requiresEarlyAccess &&
        candidate.blockedBy === undefined &&
        candidate.id !== 'local-sandbox',
    );
    if (!entry) throw new Error('no switchable experiment');
    return entry.id;
  }
  async function until<T>(
    read: () => Promise<T>,
    ok: (value: T) => boolean,
  ): Promise<T> {
    for (let attempt = 0; attempt < 200; attempt++) {
      const value = await read();
      if (ok(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('condition never held');
  }
  const mainLabsFiles = (): string[] => {
    const dir = join(ISOLATED_DIRS.CANOPY_DATA_DIR, 'labs-experiments');
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };

  afterEach(async () => {
    const { disposeLabsExperimentsService } =
      await import('../services/labs-experiments-runtime');
    await disposeLabsExperimentsService();
  });

  it("serves Labs snapshot, choice and events only to the launching desktop's peer", async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    await attachDaemonLabs(daemon, null);
    const peer = daemon.client(PEER_CALLER);
    const snapshot = (await until(
      () =>
        peer.query('core.featureFlag.labs.snapshot.get' as never, {} as never),
      (value) => (value as Snapshot).ready,
    )) as Snapshot;
    expect(snapshot.ready).toBe(true);

    const ordinary = daemon.client(ORDINARY_CALLER);
    for (const name of [
      'core.featureFlag.labs.snapshot.get',
      'core.featureFlag.labs.choice.set',
    ])
      expect(ordinary.manifest.has('operations', name)).toBe(false);
    expect(
      ordinary.manifest.has('streams', 'core.featureFlag.labs.events'),
    ).toBe(false);
    await expect(
      ordinary.query(
        'core.featureFlag.labs.snapshot.get' as never,
        {} as never,
      ),
    ).rejects.toThrow();
    await expect(
      ordinary.instruction(
        'core.featureFlag.labs.choice.set' as never,
        {
          experimentId: switchable(snapshot),
          enabled: true,
        } as never,
      ),
    ).rejects.toThrow();
  });

  it('saves a signed-in choice in the daemon stores and syncs it with the Labs v2 header through the account port', async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    const { dataRoot, sent } = await attachDaemonLabs(daemon, 'acct-1');
    const peer = daemon.client(PEER_CALLER);
    const ready = (await until(
      () =>
        peer.query('core.featureFlag.labs.snapshot.get' as never, {} as never),
      (value) => (value as Snapshot).ready && (value as Snapshot).choicesReady,
    )) as Snapshot;
    const id = switchable(ready);

    const after = (await peer.instruction(
      'core.featureFlag.labs.choice.set' as never,
      { experimentId: id, enabled: true } as never,
    )) as Snapshot;
    expect(after.experiments.find((entry) => entry.id === id)?.choice).toBe(
      true,
    );
    await until(
      () => Promise.resolve(sent.filter(({ method }) => method === 'PUT')),
      (puts) => puts.length > 0,
    );
    expect(sent[0]).toEqual(
      expect.objectContaining({
        method: 'GET',
        path: '/api/v1/experiments/choices',
        headers: { 'x-labs-experiments-version': '2' },
        expectedAccountId: 'acct-1',
      }),
    );
    expect(sent.find(({ method }) => method === 'PUT')).toEqual(
      expect.objectContaining({
        path: `/api/v1/experiments/choices/${encodeURIComponent(id)}`,
        body: { enabled: true },
        headers: { 'x-labs-experiments-version': '2' },
        expectedAccountId: 'acct-1',
      }),
    );
    const saved = JSON.parse(
      readFileSync(join(dataRoot, 'labs-experiments', 'choices.json'), 'utf8'),
    ) as { accounts: Record<string, Record<string, boolean>> };
    expect(saved.accounts[JSON.stringify([BASE, 'acct-1'])]?.[id]).toBe(true);
    // No credential ever reaches the stores or the wire result.
    expect(JSON.stringify(after)).not.toMatch(/apiKey|Bearer/);
  });

  it("serves experiments:* in Electron main from the daemon's snapshot and writes nothing in main", async () => {
    jest
      .spyOn(BrowserWindow, 'getAllWindows')
      .mockReturnValue([new BrowserWindow()]);
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    const { dataRoot } = await attachDaemonLabs(daemon, null);
    const runtime = await import('../services/labs-experiments-runtime');
    const { registerLabsExperimentsHandlers } =
      await import('../ipc/labs-experiments');
    registerLabsExperimentsHandlers();
    await runtime.initializeLabsExperimentsService();
    const event = { sender: { id: 1 } };
    const read = (): Promise<Snapshot> =>
      Promise.resolve(
        handlers.get(IPC_CHANNELS.experimentsGetSnapshot)?.(event),
      ) as Promise<Snapshot>;
    const ready = await until(read, (snapshot) => snapshot.ready);
    const id = switchable(ready);
    pushed.length = 0;

    const reply = (await handlers.get(IPC_CHANNELS.experimentsSetChoice)?.(
      event,
      { experimentId: id, enabled: true },
    )) as Snapshot;
    expect(reply.experiments.find((entry) => entry.id === id)?.choice).toBe(
      true,
    );
    const saved = JSON.parse(
      readFileSync(join(dataRoot, 'labs-experiments', 'choices.json'), 'utf8'),
    ) as { accounts: Record<string, Record<string, boolean>> };
    expect(saved.accounts.local?.[id]).toBe(true);
    expect(mainLabsFiles()).toEqual([]);
    const mirrored = await until(
      read,
      (snapshot) =>
        snapshot.experiments.find((entry) => entry.id === id)?.choice === true,
    );
    expect(mirrored.ready).toBe(true);
    expect(
      pushed.some(
        ({ channel }) => channel === IPC_CHANNELS.experimentsSnapshotChanged,
      ),
    ).toBe(true);
  });

  it('fails closed in Electron main while core-daemon is unreachable', async () => {
    daemonRef.current = null;
    const runtime = await import('../services/labs-experiments-runtime');
    const { registerLabsExperimentsHandlers } =
      await import('../ipc/labs-experiments');
    registerLabsExperimentsHandlers();
    await runtime.initializeLabsExperimentsService();
    await settle();
    const event = { sender: { id: 1 } };
    const snapshot = (await handlers.get(IPC_CHANNELS.experimentsGetSnapshot)?.(
      event,
    )) as Snapshot;
    expect(snapshot.ready).toBe(false);
    expect(snapshot.experiments.every((entry) => !entry.enabled)).toBe(true);
    await expect(
      Promise.resolve(
        handlers.get(IPC_CHANNELS.experimentsSetChoice)?.(event, {
          experimentId: snapshot.experiments[0]?.id,
          enabled: true,
        }),
      ),
    ).rejects.toThrow();
    expect(mainLabsFiles()).toEqual([]);
  });

  // Review Run 1 (CAN-9905): lifecycle cases over a fake account custody.
  type Custody = {
    /** null: signed out. */
    account: { id: string | null; guest?: boolean } | null;
    /** Custody unreadable (busy) until cleared. */
    unavailable?: boolean;
    /** Each GET waits for this, when set. */
    holdGet?: Promise<void>;
    /** This many PUTs are refused as unreachable before one is answered. */
    putFailures?: number;
    /** Custody reads wait for this, when set (each answers what it saw first). */
    holdRead?: Promise<void>;
    reads?: number;
    credentialGeneration?: number;
    sessionExpired?: boolean;
    /** GETs are refused, as for an expired session. */
    refuseGets?: boolean;
    server?: Record<string, boolean>;
  };
  /** Core-daemon's Labs over a fake custody: `changed()` is a custody event. */
  async function attachCustodyLabs(
    daemon: FlagDaemon,
    custody: Custody,
    dataRoot = realpathSync(mkdtempSync(join(tmpdir(), 'labs-custody-'))),
  ): Promise<{
    dataRoot: string;
    sent: Sent[];
    changed: () => void;
    service: {
      getSnapshot(): Snapshot & { scope: string };
      onSnapshotChanged(listener: () => void): () => void;
    };
    stop: () => Promise<void>;
  }> {
    const { createDaemonLabsExperimentsModule } =
      await import('../../../../core-daemon/src/labs-experiments-module');
    const sent: Sent[] = [];
    const server = (custody.server ??= {});
    const listeners = new Set<() => void>();
    const record = (): object | null =>
      custody.account && {
        accountId: custody.account.id,
        apiKey: 'test-credential',
        serverApiKeyId: null,
        authMode: custody.account.guest ? 'guest' : 'oauth',
        credentialSource: custody.account.guest ? 'guest' : 'oauth_desktop',
      };
    const authority = {
      read: async (): Promise<unknown> => {
        custody.reads = (custody.reads ?? 0) + 1;
        const read = custody.unavailable
          ? { kind: 'unavailable', reason: 'busy' }
          : {
              kind: 'ok',
              record: record(),
              credentialGeneration: custody.credentialGeneration ?? 1,
              sessionExpired: custody.sessionExpired ?? false,
            };
        await custody.holdRead;
        return read;
      },
    };
    const requests = {
      // The credential-free identity requests would present.
      current: (): Promise<unknown> =>
        Promise.resolve(
          custody.unavailable
            ? { kind: 'refused', reason: 'unavailable' }
            : custody.account
              ? {
                  kind: 'ready',
                  accountId: custody.account.id,
                  credentialGeneration: 1,
                }
              : { kind: 'refused', reason: 'signed_out' },
        ),
      onAccountChanged: (listener: () => void): (() => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      request: async (input: Sent): Promise<unknown> => {
        sent.push(input);
        if (input.method !== 'PUT') {
          // A held GET answers what the server held when it was sent.
          const choices = { ...server };
          await custody.holdGet;
          if (custody.refuseGets) return { kind: 'refused', reason: 'expired' };
          return { kind: 'response', status: 200, body: { choices } };
        }
        if ((custody.putFailures ?? 0) > 0) {
          custody.putFailures = (custody.putFailures ?? 0) - 1;
          return { kind: 'refused', reason: 'unavailable' };
        }
        const experimentId = decodeURIComponent(
          input.path.split('/').at(-1) ?? '',
        );
        const { enabled } = input.body as { enabled: boolean };
        server[experimentId] = enabled;
        return {
          kind: 'response',
          status: 200,
          body: {
            experimentId,
            enabled,
            updatedAt: new Date().toISOString(),
            choices: { ...server },
          },
        };
      },
    };
    const labs = createDaemonLabsExperimentsModule({
      dataRoot,
      evaluator: daemon.evaluator,
      requests,
      account: { requests, authority },
      cloudBaseUrl: BASE,
    } as never);
    daemon.attachLabs(labs.module);
    startLabs(labs);
    const stopPhases = (
      labs.module as unknown as {
        services: Array<{ stop?: Record<number, () => Promise<void>> }>;
      }
    ).services;
    return {
      dataRoot,
      sent,
      changed: () => {
        for (const listener of Array.from(listeners)) listener();
      },
      service: labs.service,
      stop: async () => {
        for (const service of stopPhases) await service.stop?.[3]?.();
      },
    };
  }
  /** As `until`, for the daemon's 5 s first retry and main's 5 s reopen. */
  async function eventually<T>(
    read: () => T | Promise<T>,
    ok: (value: T) => boolean,
  ): Promise<T> {
    for (let attempt = 0; attempt < 120; attempt++) {
      const value = await read();
      if (ok(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('condition never held');
  }
  const scopeOf = (accountId: string): string =>
    JSON.stringify([BASE, accountId]);

  it("keeps windows' Labs snapshots in order through a lost daemon and a restarted one (production renderer reducer)", async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    await attachDaemonLabs(daemon, null);
    const runtime = await import('../services/labs-experiments-runtime');
    const store =
      await import('../../renderer/src/stores/labsExperimentsStore');
    // What experiments:snapshot-changed carries to every window.
    runtime
      .getLabsExperimentsService()
      .onSnapshotChanged((snapshot) =>
        store.applyLabsExperimentsSnapshot(snapshot),
      );
    await runtime.initializeLabsExperimentsService();
    const windowSnapshot = (): Snapshot | null =>
      store.useLabsExperimentsStore.getState().snapshot;
    const ready = await eventually(windowSnapshot, (s) => !!s?.ready);
    if (!ready) throw new Error('no window snapshot');
    const id = switchable(ready);
    // A few daemon revisions, as choices change.
    for (const enabled of [true, false, true])
      await runtime
        .getLabsExperimentsService()
        .setChoice({ experimentId: id, enabled });

    // The daemon is lost: every window closes Labs, nothing stays enabled.
    daemon.disconnect();
    daemonRef.current = null;
    const closed = await eventually(windowSnapshot, (s) => s?.ready === false);
    expect(closed?.experiments.every((entry) => !entry.enabled)).toBe(true);

    // A restarted daemon starts its counters again; windows still take it.
    const restarted = connectDaemon();
    restarted.publish('');
    await restarted.evaluator.initialize();
    await attachDaemonLabs(restarted, null);
    const back = await eventually(windowSnapshot, (s) => !!s?.ready);
    expect(back?.ready).toBe(true);
  });

  it('keeps a credentialed guest on its local Labs choices and never syncs them', async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    const dataRoot = realpathSync(mkdtempSync(join(tmpdir(), 'labs-guest-')));
    mkdirSync(join(dataRoot, 'labs-experiments'), { mode: 0o700 });
    // Learn a switchable id from a plain local daemon first.
    const probeLabs = await attachCustodyLabs(daemon, { account: null });
    const id = switchable(
      await eventually(
        () => probeLabs.service.getSnapshot(),
        (s) => s.ready,
      ),
    );
    await probeLabs.stop();
    writeFileSync(
      join(dataRoot, 'labs-experiments', 'choices.json'),
      JSON.stringify({ version: 1, accounts: { local: { [id]: true } } }),
      { mode: 0o600 },
    );
    const guest = await attachCustodyLabs(
      daemon,
      { account: { id: 'guest-account', guest: true } },
      dataRoot,
    );
    const snapshot = await eventually(
      () => guest.service.getSnapshot(),
      (s) => s.ready,
    );
    expect(snapshot.scope).toBe('local');
    expect(snapshot.experiments.find((entry) => entry.id === id)?.choice).toBe(
      true,
    );
    await settle();
    expect(guest.sent).toEqual([]);
    await guest.stop();
  });

  it('retries failed account choices with backoff and no custody notice', async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    const custody: Custody = { account: { id: 'acct-r' }, refuseGets: true };
    const labs = await attachCustodyLabs(daemon, custody);
    try {
      await until(
        () => Promise.resolve(labs.service.getSnapshot()),
        (s) => s.choicesReady,
      );
      expect(labs.sent).toHaveLength(1);
      custody.refuseGets = false;
      const started = Date.now();
      await eventually(
        () => labs.sent.length,
        (count) => count === 2,
      );
      expect(Date.now() - started).toBeGreaterThanOrEqual(4_000);
      expect(labs.sent[1]).toMatchObject({
        method: 'GET',
        expectedAccountId: 'acct-r',
      });
    } finally {
      await labs.stop();
    }
  });

  it('recovers from an unreadable account at startup without another account event', async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    const custody: Custody = { account: { id: 'acct-r' }, unavailable: true };
    const labs = await attachCustodyLabs(daemon, custody);
    await settle();
    expect(labs.service.getSnapshot().ready).toBe(false);
    // Custody becomes readable; no account change is announced.
    custody.unavailable = false;
    const snapshot = await eventually(
      () => labs.service.getSnapshot(),
      (s) => s.ready && s.choicesReady,
    );
    expect(snapshot.scope).toBe(scopeOf('acct-r'));
    await labs.stop();
  });

  it('applies an account switch at once while the previous account still synchronizes', async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    // Account A's choices GET does not answer during the switch.
    let release = (): void => undefined;
    const custody: Custody = {
      account: { id: 'acct-a' },
      holdGet: new Promise<void>((resolve) => (release = resolve)),
    };
    const labs = await attachCustodyLabs(daemon, custody);
    await until(
      () => Promise.resolve(labs.sent.length),
      (count) => count > 0,
    );
    expect(labs.service.getSnapshot().scope).toBe(scopeOf('acct-a'));
    custody.account = { id: 'acct-b' };
    labs.changed();
    await until(
      () => Promise.resolve(labs.service.getSnapshot().scope),
      (scope) => scope === scopeOf('acct-b'),
    );
    // Then signing out applies at once too.
    custody.account = null;
    labs.changed();
    await until(
      () => Promise.resolve(labs.service.getSnapshot().scope),
      (scope) => scope === 'local',
    );
    release();
    await labs.stop();
  });

  it('syncs a choice saved offline once the account service answers, with no other edit or account event', async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    const custody: Custody = { account: { id: 'acct-o' } };
    const labs = await attachCustodyLabs(daemon, custody);
    const peer = daemon.client(PEER_CALLER);
    const ready = await eventually(
      () => labs.service.getSnapshot(),
      (s) => s.ready && s.choicesReady,
    );
    const id = switchable(ready);
    custody.putFailures = 1;
    await peer.instruction(
      'core.featureFlag.labs.choice.set' as never,
      { experimentId: id, enabled: true } as never,
    );
    const puts = (): Sent[] => labs.sent.filter((s) => s.method === 'PUT');
    await until(
      () => Promise.resolve(puts().length),
      (count) => count === 1,
    );
    // The first PUT was refused; a later one lands with no prompt.
    await eventually(puts, (all) => all.length >= 2);
    const pending = await eventually(
      () =>
        JSON.parse(
          readFileSync(
            join(labs.dataRoot, 'labs-experiments', 'pending-sync.json'),
            'utf8',
          ),
        ) as { accounts: Record<string, string[]> },
      (file) => Object.keys(file.accounts).length === 0,
    );
    expect(pending.accounts).toEqual({});
    expect(puts().at(-1)?.body).toEqual({ enabled: true });
    await labs.stop();
  });

  it("publishes a snapshot only once choices.json holds the Local sandbox state main's gate re-reads", async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    const dataRoot = realpathSync(mkdtempSync(join(tmpdir(), 'labs-gate-')));
    mkdirSync(join(dataRoot, 'labs-experiments'), { mode: 0o700 });
    const choicesPath = join(dataRoot, 'labs-experiments', 'choices.json');
    // A saved 'offered' the daemon's flags now resolve to 'hidden'.
    writeFileSync(
      choicesPath,
      JSON.stringify({
        version: 1,
        accounts: {},
        desktop: { 'local-sandbox': true, localSandboxAvailability: 'offered' },
      }),
      { mode: 0o600 },
    );
    const durable = (): unknown =>
      (
        JSON.parse(readFileSync(choicesPath, 'utf8')) as {
          desktop?: { localSandboxAvailability?: string };
        }
      ).desktop?.localSandboxAvailability;
    // Electron main invalidates its gate cache on each snapshot, in another
    // process: what is durable at that moment is what main reads.
    const seen: unknown[] = [];
    const { createDaemonLabsExperimentsModule } =
      await import('../../../../core-daemon/src/labs-experiments-module');
    const labs = createDaemonLabsExperimentsModule({
      dataRoot,
      evaluator: daemon.evaluator,
      cloudBaseUrl: null,
    });
    labs.service.onSnapshotChanged(() => seen.push(durable()));
    startLabs(labs);
    await eventually(durable, (value) => value === 'hidden');
    await settle();
    expect(seen.at(-1)).toBe('hidden');
    await labs.service.flush();
  });

  // Review Run 2 (CAN-9905): ordering across lifetimes, accounts and writes.
  it('never applies a save reply that crosses a lost daemon (Run 2 MF1)', async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    const labs = await attachCustodyLabs(daemon, { account: null });
    const runtime = await import('../services/labs-experiments-runtime');
    const mirror = runtime.getLabsExperimentsService();
    await runtime.initializeLabsExperimentsService();
    const id = switchable(
      await eventually(
        () => mirror.getSnapshot() as unknown as Snapshot,
        (s) => s.ready,
      ),
    );
    // The daemon has saved; its reply is still on the way.
    const service = labs.service as unknown as {
      setChoice(request: unknown): Promise<unknown>;
    };
    const save = service.setChoice.bind(service);
    let release = (): void => undefined;
    const replyHeld = new Promise<void>((resolve) => (release = resolve));
    let saved = false;
    service.setChoice = async (request): Promise<unknown> => {
      const reply = await save(request);
      saved = true;
      await replyHeld;
      return reply;
    };
    const reply = mirror
      .setChoice({ experimentId: id, enabled: true })
      .catch(() => undefined);
    await until(
      () => Promise.resolve(saved),
      (done) => done,
    );
    daemon.disconnect();
    daemonRef.current = null;
    await eventually(
      () => mirror.getSnapshot(),
      (s) => !s.ready,
    );
    release();
    await reply;
    await settle();
    expect(mirror.getSnapshot().ready).toBe(false);
    expect(mirror.isExperimentEnabled(id)).toBe(false);
    // A restarted daemon, counting again from the start, is still taken.
    const restarted = connectDaemon();
    restarted.publish('');
    await restarted.evaluator.initialize();
    const again = await attachCustodyLabs(restarted, { account: null });
    await eventually(
      () => mirror.getSnapshot(),
      (s) => s.ready,
    );
    await again.stop();
    await labs.stop();
  });

  it('reloads hosted choices when the same account signs in again (Run 2 MF2)', async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    // Startup with an expired session: the choices GET is refused.
    const custody: Custody = {
      account: { id: 'acct-e' },
      sessionExpired: true,
      refuseGets: true,
    };
    const labs = await attachCustodyLabs(daemon, custody);
    const first = await eventually(
      () => labs.service.getSnapshot(),
      (s) => s.ready && s.choicesReady,
    );
    const id = switchable(first);
    expect(first.experiments.find((e) => e.id === id)?.choice).toBeNull();
    // Reauthentication: same account, a new credential, choices on the server.
    (custody.server ?? {})[id] = true;
    Object.assign(custody, {
      sessionExpired: false,
      refuseGets: false,
      credentialGeneration: 2,
    });
    labs.changed();
    const after = await eventually(
      () => labs.service.getSnapshot(),
      (s) => s.experiments.find((e) => e.id === id)?.choice === true,
    );
    expect(after.scope).toBe(scopeOf('acct-e'));
    await labs.stop();
  });

  it('never activates a custody read a newer account notice superseded (Run 2 MF3)', async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    const custody: Custody = { account: { id: 'acct-a' } };
    const labs = await attachCustodyLabs(daemon, custody);
    await eventually(
      () => labs.service.getSnapshot(),
      (s) => s.ready && s.scope === scopeOf('acct-a'),
    );
    const scopes: string[] = [];
    labs.service.onSnapshotChanged(() =>
      scopes.push(labs.service.getSnapshot().scope),
    );
    // A switch to B is read and held; signing out follows before it lands.
    let release = (): void => undefined;
    custody.holdRead = new Promise<void>((resolve) => (release = resolve));
    const reads = custody.reads ?? 0;
    custody.account = { id: 'acct-b' };
    labs.changed();
    await until(
      () => Promise.resolve(custody.reads ?? 0),
      (count) => count > reads,
    );
    custody.account = null;
    labs.changed();
    release();
    await eventually(
      () => labs.service.getSnapshot(),
      (s) => s.scope === 'local',
    );
    await settle();
    expect(scopes).not.toContain(scopeOf('acct-b'));
    expect(labs.service.getSnapshot().scope).toBe('local');
    await labs.stop();
  });

  it("keeps another account's Labs unresolved until main invalidates the previous targeting (Run 2 MF4)", async () => {
    const daemon = connectDaemon();
    daemon.publish(
      'test-id',
      { ...ANONYMOUS_CONTEXT, key: 'acct-a' },
      'acct-a',
    );
    await daemon.evaluator.initialize();
    expect(daemon.evaluator.getLabsState().contextIdentity).not.toBeNull();
    const custody: Custody = { account: { id: 'acct-a' } };
    const labs = await attachCustodyLabs(daemon, custody);
    await eventually(
      () => labs.service.getSnapshot(),
      (s) => s.ready && s.scope === scopeOf('acct-a'),
    );
    // Custody switches first; main's invalidation RPC is still on its way.
    custody.account = { id: 'acct-b' };
    labs.changed();
    await until(
      () => Promise.resolve(labs.service.getSnapshot().scope),
      (scope) => scope === scopeOf('acct-b'),
    );
    await settle();
    const switched = labs.service.getSnapshot();
    expect(switched.ready).toBe(false);
    expect(switched.experiments.every((e) => !e.listed && !e.enabled)).toBe(
      true,
    );
    // Main invalidates, then publishes B's targeting: B's Labs resolve.
    daemon.evaluator.invalidateContext();
    daemon.publish(
      'test-id',
      { ...ANONYMOUS_CONTEXT, key: 'acct-b' },
      'acct-b',
    );
    await daemon.evaluator.refreshContext();
    await eventually(
      () => labs.service.getSnapshot(),
      (s) => s.ready && s.scope === scopeOf('acct-b'),
    );
    await labs.stop();
  });

  it("holds main's Local sandbox gate while core-daemon's availability write is in flight (Run 2 MF5)", async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    const { getDataDir } = await import('../lib/paths');
    const dataRoot = getDataDir();
    const dir = join(dataRoot, 'labs-experiments');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // A saved 'offered' the daemon's flags now resolve to 'hidden'.
    writeFileSync(
      join(dir, 'choices.json'),
      JSON.stringify({
        version: 1,
        accounts: {},
        desktop: { 'local-sandbox': true, localSandboxAvailability: 'offered' },
      }),
      { mode: 0o600 },
    );
    // Core-daemon is another process: its Labs store's choices.json write,
    // held mid-write.
    const STORE = '@canopy/core-runtime/node/labs';
    let release = (): void => undefined;
    const writeHeld = new Promise<void>((resolve) => (release = resolve));
    let writing = false;
    let labs: { module: unknown; service: { flush(): Promise<void> } } | null =
      null;
    await jest.isolateModulesAsync(async () => {
      jest.doMock(STORE, () => {
        const actual = jest.requireActual<typeof LabsRuntime>(STORE);
        return {
          ...actual,
          createLabsStorage: (
            ...args: Parameters<typeof actual.createLabsStorage>
          ): ReturnType<typeof actual.createLabsStorage> => {
            const storage = actual.createLabsStorage(...args);
            return {
              ...storage,
              write: async (path, data, options): Promise<void> => {
                if (path === storage.choicesPath) {
                  writing = true;
                  await writeHeld;
                }
                return storage.write(path, data, options);
              },
            };
          },
        };
      });
      const { createDaemonLabsExperimentsModule } =
        await import('../../../../core-daemon/src/labs-experiments-module');
      labs = createDaemonLabsExperimentsModule({
        dataRoot,
        evaluator: daemon.evaluator,
        cloudBaseUrl: null,
      }) as never;
    });
    jest.dontMock(STORE);
    if (!labs) throw new Error('no daemon Labs');
    const daemonLabs: { module: unknown; service: { flush(): Promise<void> } } =
      labs;
    daemon.attachLabs(daemonLabs.module as never);
    startLabs(daemonLabs);
    const runtime = await import('../services/labs-experiments-runtime');
    await runtime.initializeLabsExperimentsService();
    const gate =
      await import('@canopy/core-platform/local-sandbox/labs-choice');
    try {
      await until(
        () => Promise.resolve(writing),
        (started) => started,
      );
      await eventually(
        () => runtime.getLabsExperimentsService().getSnapshot(),
        (s) => s.ready,
      );
      await settle();
      // Main's real admission reader, while the daemon's write is in flight.
      let admitted: boolean | undefined;
      const read = gate
        .readDesktopLocalSandboxEnabled(dataRoot)
        .then((enabled: boolean) => (admitted = enabled));
      await settle();
      expect(admitted).toBeUndefined();
      release();
      await read;
      expect(admitted).toBe(false);
    } finally {
      release();
      await daemonLabs.service.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes nothing before it owns the endpoint and applies no account read after stop (Run 2 MF6)', async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    const dataRoot = realpathSync(mkdtempSync(join(tmpdir(), 'labs-own-')));
    mkdirSync(join(dataRoot, 'labs-experiments'), { mode: 0o700 });
    const choicesPath = join(dataRoot, 'labs-experiments', 'choices.json');
    const saved = JSON.stringify({
      version: 1,
      accounts: {},
      desktop: { 'local-sandbox': true, localSandboxAvailability: 'offered' },
    });
    writeFileSync(choicesPath, saved, { mode: 0o600 });
    const { createDaemonLabsExperimentsModule } =
      await import('../../../../core-daemon/src/labs-experiments-module');
    // A daemon that lost publication: composed, never started, then stopped.
    const lost = createDaemonLabsExperimentsModule({
      dataRoot,
      evaluator: daemon.evaluator,
      cloudBaseUrl: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await settle();
    expect(readFileSync(choicesPath, 'utf8')).toBe(saved);
    const stopHooks = (
      lost.module as unknown as {
        services: Array<{ stop?: Record<number, () => Promise<void>> }>;
      }
    ).services;
    for (const service of stopHooks) await service.stop?.[3]?.();
    expect(readFileSync(choicesPath, 'utf8')).toBe(saved);

    // A custody read still in flight at shutdown never activates.
    const custody: Custody = { account: { id: 'acct-a' } };
    const labs = await attachCustodyLabs(daemon, custody);
    await eventually(
      () => labs.service.getSnapshot(),
      (s) => s.ready && s.scope === scopeOf('acct-a'),
    );
    let release = (): void => undefined;
    custody.holdRead = new Promise<void>((resolve) => (release = resolve));
    const reads = custody.reads ?? 0;
    custody.account = { id: 'acct-b' };
    labs.changed();
    await until(
      () => Promise.resolve(custody.reads ?? 0),
      (count) => count > reads,
    );
    await labs.stop();
    release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await settle();
    expect(labs.service.getSnapshot().scope).toBe(scopeOf('acct-a'));
  });

  // Review Run 3 (CAN-9905): overlapping loads, transitions, admission, lifetimes.
  const choiceOf = (
    snapshot: Snapshot,
    id: string,
  ): boolean | null | undefined =>
    snapshot.experiments.find((entry) => entry.id === id)?.choice;

  it('never lets an older hosted GET overwrite the choices a newer credential loaded (Run 3 MF1)', async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    const custody: Custody = { account: { id: 'acct-e' } };
    const labs = await attachCustodyLabs(daemon, custody);
    const id = switchable(
      await eventually(
        () => labs.service.getSnapshot(),
        (s) => s.ready && s.choicesReady,
      ),
    );
    // Credential 2 reloads; its GET is sent while the server holds no choice.
    let release = (): void => undefined;
    custody.holdGet = new Promise<void>((resolve) => (release = resolve));
    const gets = labs.sent.length;
    custody.credentialGeneration = 2;
    labs.changed();
    await until(
      () => Promise.resolve(labs.sent.length),
      (count) => count > gets,
    );
    // Credential 3 reloads after the choice reached the server, answered at once.
    delete custody.holdGet;
    (custody.server ?? {})[id] = true;
    custody.credentialGeneration = 3;
    labs.changed();
    await eventually(
      () => labs.service.getSnapshot(),
      (s) => choiceOf(s, id) === true,
    );
    // The credential 2 GET settles last.
    release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await settle();
    expect(choiceOf(labs.service.getSnapshot(), id)).toBe(true);
    const durable = JSON.parse(
      readFileSync(
        join(labs.dataRoot, 'labs-experiments', 'choices.json'),
        'utf8',
      ),
    ) as { accounts: Record<string, Record<string, boolean>> };
    expect(durable.accounts[scopeOf('acct-e')]?.[id]).toBe(true);
    await labs.stop();
  });

  it("keeps each account's Labs unresolved until targeting answers that very switch, across consecutive switches (Run 3 MF2)", async () => {
    // Reduced targeting names no account; full targeting names the Canopy user.
    for (const named of [false, true]) {
      const context = (id: string): typeof ANONYMOUS_CONTEXT => ({
        ...ANONYMOUS_CONTEXT,
        key: id,
        ...(named && { anonymous: false, canopyUserIds: [id] }),
      });
      const daemon = connectDaemon();
      daemon.publish('test-id', context('acct-a'), 'acct-a');
      await daemon.evaluator.initialize();
      const custody: Custody = { account: { id: 'acct-a' } };
      const labs = await attachCustodyLabs(daemon, custody);
      await eventually(
        () => labs.service.getSnapshot(),
        (s) => s.ready && s.scope === scopeOf('acct-a'),
      );
      for (const id of ['acct-b', 'acct-c']) {
        // Custody switches first; main's invalidation is still on its way.
        custody.account = { id };
        labs.changed();
        await until(
          () => Promise.resolve(labs.service.getSnapshot().scope),
          (scope) => scope === scopeOf(id),
        );
        await settle();
        const switched = labs.service.getSnapshot();
        expect({ named, id, ready: switched.ready }).toEqual({
          named,
          id,
          ready: false,
        });
        expect(switched.experiments.every((e) => !e.listed && !e.enabled)).toBe(
          true,
        );
        // Main invalidates, then publishes this account's targeting.
        daemon.evaluator.invalidateContext();
        daemon.publish('test-id', context(id), id);
        await daemon.evaluator.refreshContext();
        await eventually(
          () => labs.service.getSnapshot(),
          (s) => s.ready && s.scope === scopeOf(id),
        );
      }
      // Two switches before either invalidation: the first answers only one.
      for (const id of ['acct-d', 'acct-e']) {
        custody.account = { id };
        labs.changed();
        await until(
          () => Promise.resolve(labs.service.getSnapshot().scope),
          (scope) => scope === scopeOf(id),
        );
      }
      daemon.evaluator.invalidateContext();
      daemon.publish('test-id', context('acct-d'), 'acct-d');
      await daemon.evaluator.refreshContext();
      await settle();
      expect({ named, ready: labs.service.getSnapshot().ready }).toEqual({
        named,
        ready: false,
      });
      daemon.evaluator.invalidateContext();
      daemon.publish('test-id', context('acct-e'), 'acct-e');
      await daemon.evaluator.refreshContext();
      await eventually(
        () => labs.service.getSnapshot(),
        (s) => s.ready && s.scope === scopeOf('acct-e'),
      );
      await labs.stop();
    }
  });

  it("orders main's Local sandbox admission after core-daemon's committed write, with no snapshot delivered (Run 3 MF3)", async () => {
    const dataRoot = realpathSync(mkdtempSync(join(tmpdir(), 'labs-order-')));
    mkdirSync(join(dataRoot, 'labs-experiments'), { mode: 0o700 });
    const file = (availability: string): object => ({
      version: 1,
      accounts: {},
      desktop: {
        'local-sandbox': true,
        localSandboxAvailability: availability,
      },
    });
    writeFileSync(
      join(dataRoot, 'labs-experiments', 'choices.json'),
      JSON.stringify(file('offered')),
      { mode: 0o600 },
    );
    // Main's real admission reader admits the sandbox.
    const gate =
      await import('@canopy/core-platform/local-sandbox/labs-choice');
    await expect(gate.readDesktopLocalSandboxEnabled(dataRoot)).resolves.toBe(
      true,
    );
    // Core-daemon is another process, with its own module state: its Labs
    // store commits 'hidden', and its snapshot has not reached main.
    type DaemonSide = { gate: typeof gate; storage: LabsStorage };
    let daemonSide: DaemonSide | null = null;
    await jest.isolateModulesAsync(async () => {
      const module =
        await import('../../../../core-daemon/src/labs-experiments-module');
      daemonSide = {
        gate: await import('@canopy/core-platform/local-sandbox/labs-choice'),
        storage: module.createDaemonLabsStorage(dataRoot),
      };
    });
    if (!daemonSide) throw new Error('no daemon writer');
    const daemonProcess: DaemonSide = daemonSide;
    await daemonProcess.storage.write(
      daemonProcess.storage.choicesPath,
      JSON.stringify(file('hidden')),
    );
    // Admission after the commit sees it: the file is the barrier.
    await expect(gate.readDesktopLocalSandboxEnabled(dataRoot)).resolves.toBe(
      false,
    );
    // In the daemon, the store notes its own install in that process's gate
    // cache (noteChoices port): its gate keeps the committed value without a
    // disk read, even after the file changes under it.
    writeFileSync(
      join(dataRoot, 'labs-experiments', 'choices.json'),
      JSON.stringify(file('offered')),
      { mode: 0o600 },
    );
    await expect(
      daemonProcess.gate.readDesktopLocalSandboxEnabled(dataRoot),
    ).resolves.toBe(false);
  });

  it('revokes write admission at stop: a hosted load settling during shutdown persists nothing (Run 3 MF5)', async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    const custody: Custody = { account: { id: 'acct-a' } };
    const labs = await attachCustodyLabs(daemon, custody);
    const id = switchable(
      await eventually(
        () => labs.service.getSnapshot(),
        (s) => s.ready && s.choicesReady,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    await settle();
    const choicesPath = join(labs.dataRoot, 'labs-experiments', 'choices.json');
    const durable = (): string | null => {
      try {
        return readFileSync(choicesPath, 'utf8');
      } catch {
        return null;
      }
    };
    const before = durable();
    // A reload's GET is out when shutdown starts; the server has a choice.
    let release = (): void => undefined;
    custody.holdGet = new Promise<void>((resolve) => (release = resolve));
    (custody.server ?? {})[id] = true;
    const gets = labs.sent.length;
    custody.credentialGeneration = 2;
    labs.changed();
    await until(
      () => Promise.resolve(labs.sent.length),
      (count) => count > gets,
    );
    const stopping = labs.stop();
    release();
    await stopping;
    await new Promise((resolve) => setTimeout(resolve, 100));
    await settle();
    expect(durable()).toBe(before);
  });

  it('applies nothing to a disposed mirror: a late stream open or save reply leaves no gate hold (Run 3 MF4)', async () => {
    const daemon = connectDaemon();
    daemon.publish('');
    await daemon.evaluator.initialize();
    const { createDaemonLabsExperimentsModule } =
      await import('../../../../core-daemon/src/labs-experiments-module');
    const labs = createDaemonLabsExperimentsModule({
      dataRoot: realpathSync(mkdtempSync(join(tmpdir(), 'labs-dispose-'))),
      evaluator: daemon.evaluator,
      cloudBaseUrl: null,
    });
    startLabs(labs);
    // Every snapshot reports a write in flight: each live one holds main's gate.
    const read = labs.service.getSnapshot.bind(labs.service);
    labs.service.getSnapshot = (): ReturnType<typeof read> => ({
      ...read(),
      sandboxWritePending: true,
    });
    // Stream opens wait for this.
    let open = (): void => undefined;
    const opened = new Promise<void>((resolve) => (open = resolve));
    type Open = (...args: unknown[]) => Promise<unknown>;
    const handlers = labs.module.handlers as unknown as {
      streams: Record<string, Open>;
    };
    const events: Open = handlers.streams['core.featureFlag.labs.events'];
    daemon.attachLabs({
      ...labs.module,
      handlers: {
        ...handlers,
        streams: {
          'core.featureFlag.labs.events': async (...args: unknown[]) => {
            await opened;
            return events(...args);
          },
        },
      },
    } as never);
    const runtime = await import('../services/labs-experiments-runtime');
    const gate =
      await import('@canopy/core-platform/local-sandbox/labs-choice');
    const { getDataDir } = await import('../lib/paths');
    const gateFree = (): Promise<boolean> =>
      Promise.race([
        gate.readDesktopLocalSandboxEnabled(getDataDir()).then(
          () => true,
          () => true,
        ),
        new Promise<boolean>((resolve) =>
          setTimeout(() => resolve(false), 500),
        ),
      ]);
    // Disposed while its stream open is pending.
    const first = runtime.getLabsExperimentsService();
    await runtime.initializeLabsExperimentsService();
    await settle();
    await runtime.disposeLabsExperimentsService();
    open();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await settle();
    expect(first.getSnapshot().ready).toBe(false);
    expect(await gateFree()).toBe(true);
    // Disposed while a save's reply is on the way.
    const mirror = runtime.getLabsExperimentsService();
    await runtime.initializeLabsExperimentsService();
    const id = switchable(
      await eventually(
        () => mirror.getSnapshot() as unknown as Snapshot,
        (s) => s.ready,
      ),
    );
    const save = labs.service.setChoice.bind(labs.service);
    let reply = (): void => undefined;
    const replyHeld = new Promise<void>((resolve) => (reply = resolve));
    labs.service.setChoice = async (request): ReturnType<typeof save> => {
      const saved = await save(request);
      await replyHeld;
      return { ...saved, revision: saved.revision + 1_000 };
    };
    const saving = mirror
      .setChoice({ experimentId: id, enabled: true })
      .catch(() => undefined);
    await settle();
    await runtime.disposeLabsExperimentsService();
    reply();
    await saving;
    await settle();
    expect(await gateFree()).toBe(true);
    await labs.service.flush();
  });

  // Review Run 4 (CAN-9905): targeting bound to the custody it was built for.
  it("answers an account's Labs only with targeting main's own wiring built for it, through same-account and coalesced invalidations (Run 4 MF1)", async () => {
    // Reduced targeting names no account; full targeting names the Canopy user.
    for (const named of [false, true]) {
      configureLaunchDarkly(true);
      const daemon = connectDaemon();
      const probeAs = (id: string): void =>
        void Object.assign(probe, { key: id, custody: id, named });
      probeAs('acct-a');
      const main = getFeatureFlagService();
      await main.initialize();
      const custody: Custody = { account: { id: 'acct-a' } };
      const labs = await attachCustodyLabs(daemon, custody);
      await eventually(
        () => labs.service.getSnapshot(),
        (s) => s.ready && s.scope === scopeOf('acct-a'),
      );
      // Same account, new credential: main invalidates (twice, coalesced by
      // its confirmation loop) and publishes A again. No scope changed.
      main.invalidateContext();
      main.invalidateContext();
      await main.refreshContext();
      await eventually(
        () => labs.service.getSnapshot(),
        (s) => s.ready && s.scope === scopeOf('acct-a'),
      );
      // Custody switches to B before main hears of it.
      custody.account = { id: 'acct-b' };
      labs.changed();
      await until(
        () => Promise.resolve(labs.service.getSnapshot().scope),
        (scope) => scope === scopeOf('acct-b'),
      );
      await settle();
      const unanswered = (): object => {
        const snapshot = labs.service.getSnapshot();
        return {
          named,
          ready: snapshot.ready,
          offered: snapshot.experiments.some((e) => e.listed || e.enabled),
        };
      };
      expect(unanswered()).toEqual({ named, ready: false, offered: false });
      // A refresh still probing A publishes A again: it answers nothing for B.
      await main.refreshContext();
      await settle();
      expect(unanswered()).toEqual({ named, ready: false, offered: false });
      // Main hears of the switch: it invalidates, probes B and publishes B.
      probeAs('acct-b');
      main.invalidateContext();
      await main.refreshContext();
      await eventually(
        () => labs.service.getSnapshot(),
        (s) => s.ready && s.scope === scopeOf('acct-b'),
      );
      await labs.stop();
      await disposeFeatureFlagService();
    }
  });

  it('offers a credentialed guest the Labs its configured named targeting answers, still local and never synced (Run 4 MF2)', async () => {
    configureLaunchDarkly(true);
    const daemon = connectDaemon();
    // Main's probe names the guest account, as its targeting reads custody.
    Object.assign(probe, {
      key: 'guest-account',
      custody: 'guest-account',
      named: true,
    });
    await getFeatureFlagService().initialize();
    expect(ld.contexts.at(-1)?.canopyUserIds).toEqual(['guest-account']);
    const guest = await attachCustodyLabs(daemon, {
      account: { id: 'guest-account', guest: true },
    });
    const snapshot = await eventually(
      () => guest.service.getSnapshot(),
      (s) => s.ready,
    );
    expect(snapshot.scope).toBe('local');
    await settle();
    expect(guest.sent).toEqual([]);
    await guest.stop();
  });

  it('leaves Electron main with no Labs store writer', () => {
    const main = resolve(__dirname, '..');
    const sources: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__') walk(full);
        } else if (/\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name))
          sources.push(full);
      }
    };
    walk(main);
    const offenders = sources.filter((file) =>
      /writeLocalLabsChoices|pending-sync\.json|labs-experiments-cache\.json|getLabsExperimentChoicesPath\(|labs-experiments-service|node\/labs['/]|createLabsStorage|labs-choice-cache|noteDesktopLocalSandboxChoices/.test(
        readFileSync(file, 'utf8'),
      ),
    );
    expect(offenders.map((file) => relative(main, file))).toEqual([]);
  });
});

describe('Labs store in core-runtime (CAN-9905 follow-up A)', () => {
  // CAN-9905 follow-up A: core-runtime's Labs store is the one admitted writer
  // of choices.json, pending-sync.json and labs-experiments-cache.json.
  class InvalidState extends Error {}

  let root = '';
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'labs-store-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function ports(
    overrides: Partial<LabsStoragePorts> = {},
  ): LabsStoragePorts & {
    noted: unknown[];
  } {
    const noted: unknown[] = [];
    return {
      noted,
      flushDirectory: () => Promise.resolve(),
      noteChoices: (_dataRoot, installed) => void noted.push(installed),
      sandbox: {
        operation: (work) => work(),
        stateFile: (dataRoot, parts, create) => {
          const path = join(dataRoot, ...parts);
          if (create) mkdirSync(join(path, '..'), { recursive: true });
          if (existsSync(path)) {
            const stat = lstatSync(path);
            if (stat.isSymbolicLink() || stat.nlink !== 1)
              return Promise.reject(new Error('unsafe_sandbox_path'));
          }
          return Promise.resolve(path);
        },
        readJson: async (path, maxBytes) => {
          if (!existsSync(path)) return undefined;
          const text = await readFile(path, 'utf8');
          if (Buffer.byteLength(text) > maxBytes)
            throw new InvalidState('too large');
          try {
            return JSON.parse(text) as unknown;
          } catch {
            throw new InvalidState('Could not decode sandbox state.');
          }
        },
        invalid: (message) => new InvalidState(message),
        isInvalid: (error) => error instanceof InvalidState,
      },
      ...overrides,
    };
  }

  const choicesFile = (): string =>
    join(root, 'labs-experiments', 'choices.json');
  const leftovers = (dir: string): string[] =>
    existsSync(dir)
      ? readdirSync(dir).filter((name) => name.endsWith('.tmp'))
      : [];

  it('names the module the three rows admit', () => {
    expect(LABS_WRITER_MODULE).toBe(
      'packages/core-runtime/src/node/labs/store.ts',
    );
  });

  it('installs pending-sync and the availability cache durably, mode 0600, flushing the folder', async () => {
    const flushed: string[] = [];
    const storage = createLabsStorage(
      root,
      ports({
        flushDirectory: (dir) => {
          flushed.push(dir);
          return Promise.resolve();
        },
      }),
    );
    await storage.write(storage.pendingSyncPath, '{"version":1,"accounts":{}}');
    await storage.write(
      storage.availabilityPath,
      '{"version":1,"contexts":{}}',
    );
    expect(storage.read(storage.pendingSyncPath)).toEqual({
      version: 1,
      accounts: {},
    });
    expect(storage.read(storage.availabilityPath)).toEqual({
      version: 1,
      contexts: {},
    });
    if (process.platform !== 'win32')
      expect(statSync(storage.availabilityPath).mode & 0o777).toBe(0o600);
    expect(flushed).toEqual([
      join(root, 'labs-experiments'),
      join(root, 'feature-flags'),
    ]);
    expect(leftovers(join(root, 'feature-flags'))).toEqual([]);
    await expect(storage.write(join(root, 'other.json'), '{}')).rejects.toThrow(
      'Not a Labs store file.',
    );
  });

  it('refuses every write when the rows do not admit the module, before anything is created', async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@canopy/core-runtime/storage', () => {
        const actual = jest.requireActual<typeof Storage>(
          '@canopy/core-runtime/storage',
        );
        return {
          ...actual,
          STORAGE_OWNERSHIP: actual.STORAGE_OWNERSHIP.map((row) =>
            row.id.startsWith('labs_experiment_')
              ? { ...row, admittedWriters: ['packages/other/writer.ts'] }
              : row,
          ),
        };
      });
      const { createLabsStorage: create } =
        await import('@canopy/core-runtime/node/labs');
      const { StorageWriteRefusedError: Refused } =
        await import('@canopy/core-runtime/storage');
      const storage = create(root, ports());
      for (const path of [
        storage.choicesPath,
        storage.pendingSyncPath,
        storage.availabilityPath,
      ])
        await expect(
          storage.write(path, '{"version":1,"accounts":{}}'),
        ).rejects.toBeInstanceOf(Refused);
    });
    jest.dontMock('@canopy/core-runtime/storage');
    expect(readdirSync(root)).toEqual([]);
  });

  it('merges choices.json like the old writer: other desktop keys and accounts are kept, sandbox keys replaced', async () => {
    const p = ports();
    const storage = createLabsStorage(root, p);
    mkdirSync(join(root, 'labs-experiments'));
    writeFileSync(
      choicesFile(),
      JSON.stringify({
        version: 1,
        accounts: { local: { bots: true } },
        desktop: {
          'local-sandbox': true,
          localSandboxAvailability: 'offered',
          other: true,
        },
      }),
    );
    await storage.write(
      storage.choicesPath,
      JSON.stringify({ version: 1, accounts: { local: { bots: false } } }),
    );
    expect(JSON.parse(readFileSync(choicesFile(), 'utf8'))).toEqual({
      version: 1,
      accounts: { local: { bots: false } },
      desktop: { other: true },
    });
    await storage.write(
      storage.choicesPath,
      JSON.stringify({
        version: 1,
        accounts: { local: { bots: false } },
        desktop: { 'local-sandbox': true, localSandboxAvailability: 'on' },
      }),
    );
    const installed = {
      other: true,
      'local-sandbox': true,
      localSandboxAvailability: 'on',
    };
    expect(
      (JSON.parse(readFileSync(choicesFile(), 'utf8')) as { desktop: unknown })
        .desktop,
    ).toEqual(installed);
    expect(p.noted).toEqual([
      { desktop: { other: true } },
      { desktop: installed },
    ]);
    expect(leftovers(join(root, 'labs-experiments'))).toEqual([]);
  });

  it('refuses an invalid installed file unless disabling the sandbox recovers it', async () => {
    const storage = createLabsStorage(root, ports());
    mkdirSync(join(root, 'labs-experiments'));
    writeFileSync(choicesFile(), '{not json');
    const enable = JSON.stringify({
      version: 1,
      accounts: {},
      desktop: { 'local-sandbox': true },
    });
    await expect(storage.write(storage.choicesPath, enable)).rejects.toThrow(
      InvalidState,
    );
    expect(readFileSync(choicesFile(), 'utf8')).toBe('{not json');
    const disable = JSON.stringify({
      version: 1,
      accounts: {},
      desktop: { 'local-sandbox': false },
    });
    await expect(storage.write(storage.choicesPath, disable)).rejects.toThrow(
      InvalidState,
    );
    await storage.write(storage.choicesPath, disable, {
      recoverByDisablingSandbox: true,
    });
    expect(JSON.parse(readFileSync(choicesFile(), 'utf8'))).toEqual({
      version: 1,
      accounts: {},
      desktop: { 'local-sandbox': false },
    });
  });

  it('writes nothing when the path port refuses the file (symlink or hard link)', async () => {
    const storage = createLabsStorage(root, ports());
    mkdirSync(join(root, 'labs-experiments'));
    const target = join(root, 'target.json');
    writeFileSync(target, '{"version":1,"accounts":{}}');
    linkSync(target, choicesFile());
    await expect(
      storage.write(
        storage.choicesPath,
        JSON.stringify({ version: 1, accounts: { a: {} } }),
      ),
    ).rejects.toThrow('unsafe_sandbox_path');
    expect(readFileSync(target, 'utf8')).toBe('{"version":1,"accounts":{}}');
    expect(leftovers(join(root, 'labs-experiments'))).toEqual([]);
  });

  it('refuses choices over 512 KiB', async () => {
    const storage = createLabsStorage(root, ports());
    const accounts = Object.fromEntries(
      Array.from({ length: 6000 }, (_, i) => [
        `scope-${i}-${'x'.repeat(80)}`,
        { bots: true },
      ]),
    );
    await expect(
      storage.write(
        storage.choicesPath,
        JSON.stringify({ version: 1, accounts }),
      ),
    ).rejects.toThrow('Sandbox state exceeds its size limit.');
    expect(existsSync(choicesFile())).toBe(false);
  });

  it('reports an unknown outcome with the file read back when the flush fails', async () => {
    const p = ports({
      flushDirectory: () => Promise.reject(new Error('EIO')),
    });
    const storage = createLabsStorage(root, p);
    const value = {
      version: 1,
      accounts: {},
      desktop: { 'local-sandbox': true, localSandboxAvailability: 'on' },
    };
    const error: unknown = await storage
      .write(storage.choicesPath, JSON.stringify(value))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LabsChoicesWriteUncertainError);
    expect((error as LabsChoicesWriteUncertainError).installed).toEqual({
      desktop: value.desktop,
    });
    expect((error as Error).message).toBe(
      'Could not access local sandbox state.',
    );
    expect(p.noted).toEqual([{ desktop: value.desktop }]);
    await expect(
      storage.write(storage.pendingSyncPath, '{}'),
    ).rejects.toMatchObject({
      stage: 'directory_flush',
      namespaceId: 'labs_experiment_pending_sync',
    });
  });

  it('drops the gate cache when the install is unknown and unreadable', async () => {
    const p = ports({
      flushDirectory: () => {
        writeFileSync(choicesFile(), '{broken');
        return Promise.reject(new Error('EIO'));
      },
    });
    const storage = createLabsStorage(root, p);
    const error: unknown = await storage
      .write(
        storage.choicesPath,
        JSON.stringify({
          version: 1,
          accounts: {},
          desktop: { 'local-sandbox': true },
        }),
      )
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LabsChoicesWriteUncertainError);
    expect((error as LabsChoicesWriteUncertainError).installed).toBeUndefined();
    expect(p.noted).toEqual([undefined]);
  });

  it('retries a rename Windows refuses (EPERM) and then installs', async () => {
    await jest.isolateModulesAsync(async () => {
      let failures = 2;
      jest.doMock('node:fs/promises', () => {
        const actual =
          jest.requireActual<typeof FsPromises>('node:fs/promises');
        return {
          ...actual,
          rename: (from: string, to: string): Promise<void> => {
            if (failures-- > 0)
              return Promise.reject(
                Object.assign(new Error('busy'), { code: 'EPERM' }),
              );
            return actual.rename(from, to);
          },
        };
      });
      const { createLabsStorage: create } =
        await import('@canopy/core-runtime/node/labs');
      const storage = create(root, ports());
      await storage.write(storage.pendingSyncPath, '{"version":1}');
      expect(failures).toBe(-1);
      expect(storage.read(storage.pendingSyncPath)).toEqual({ version: 1 });
    });
    jest.dontMock('node:fs/promises');
    expect(leftovers(join(root, 'labs-experiments'))).toEqual([]);
  });

  // CAN-9905 follow-up A, Ruling 14:07: the hook that seeds the Local sandbox
  // gate cache is daemon-only. Electron main (or any other interface) seeding it
  // could make its own gate admit a choices.json state the daemon never wrote.
  const ROOT = resolve(__dirname, '../../../../..');
  const HOOK =
    /@canopy\/core-platform\/local-sandbox\/labs-choice-cache\b|noteDesktopLocalSandboxChoices/;
  const ALLOWED = new Set([
    'apps/core-daemon/src/labs-experiments-module.ts',
    'packages/core-platform/src/local-sandbox/labs-choice-cache.ts',
  ]);

  function hookSources(dir: string, out: string[]): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) hookSources(full, out);
      else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name))
        out.push(full);
    }
    return out;
  }

  it('lets only core-daemon import the Labs choices cache hook', () => {
    const roots = ['apps', 'packages'].flatMap((group) =>
      readdirSync(join(ROOT, group), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(ROOT, group, entry.name, 'src')),
    );
    const offenders = roots
      .flatMap((root) => {
        try {
          return hookSources(root, []);
        } catch {
          return [];
        }
      })
      .map((file) => relative(ROOT, file).split('\\').join('/'))
      .filter((file) => !ALLOWED.has(file))
      .filter((file) => HOOK.test(readFileSync(join(ROOT, file), 'utf8')));
    expect(offenders).toEqual([]);
    // The gate's own module reaches the cache only by its sibling path.
    expect(
      readFileSync(
        join(ROOT, 'packages/core-platform/src/local-sandbox/labs-choice.ts'),
        'utf8',
      ),
    ).not.toMatch(/noteDesktopLocalSandboxChoices/);
  });
});

// CAN-9905 S2: main mirrors core-daemon's space notification policy the same
// way it mirrors the feature flag evaluator, failing closed while it is away.
registerSpaceNotificationMirrorSuite();
