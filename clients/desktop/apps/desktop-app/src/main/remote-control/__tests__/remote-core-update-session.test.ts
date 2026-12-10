import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  setImmediate as realImmediate,
  setTimeout as realTimeout,
  clearTimeout as clearRealTimeout,
} from 'node:timers';
import type * as Electron from 'electron';
import type * as CurrentBrand from '@canopy/brand/current';
import type * as CorePlatform from '@canopy/core-platform';
import type * as LinuxUpdateCopy from '@canopy/desktop-shared/lib/linux-update-copy';
import type * as AppIdentity from '../../lib/app-identity';
import type * as Updater from '../../updater';
import type * as InstalledPackage from '../../updater/linux-installed-package';
import type * as InstalledNotification from '../../updater/installed-update-notification';
import type * as UpdateHost from '../../updater/core-update-host';
import type * as BrandProvider from '../../updater/brand-github-provider';
import { z } from 'zod';
import { EventEmitter } from 'node:events';
import type * as Fs from 'node:fs/promises';
import type * as ChildProcess from 'node:child_process';
import type * as UpdateIpc from '../../ipc/update';
import type * as LinuxManualUpdate from '../../updater/linux-manual-update';
import { encodeRemoteWindowArgument } from '@canopy/desktop-shared/remote-control/window-context';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import {
  createCanopyDispatcher,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  IPC_CHANNELS,
  type RemoteHostUpdateStatus,
  type CanopyApi,
  type UpdateState,
} from '@canopy/desktop-shared/types';
import {
  createCoreUpdateHandlers,
  type CoreUpdateHandlers,
  type CoreUpdateHost,
  type DesktopUpdateSnapshot,
} from '@canopy/core-runtime/update';
import {
  CanopyErrorPayloadSchema,
  type CanopyGrantName,
  CORE_PUBLICATION_SHARED_CONTAINER_INSTRUCTION_DEFINITIONS,
  CORE_PUBLICATION_SHARED_CONTAINER_QUERY_DEFINITIONS,
  CORE_SHARED_CONTAINER_QUERY_DEFINITIONS,
  PublicationPreviewSchema,
  SharedContainerAcceptanceListResultSchema,
  SharedContainerFileScopeSchema,
  SharedContainerForkProvenanceGetResultSchema,
  SharedContainerRunGetResultSchema,
  UPDATE_INSTRUCTION_DEFINITIONS,
  UPDATE_QUERY_DEFINITIONS,
  UPDATE_STREAM_DEFINITIONS,
  WORKER_FILESYSTEM_QUERY_DEFINITIONS,
  type WorkerFilesystemSearchParams,
} from '@canopy/protocol/canopy-core';

jest.mock('../../observability', () => ({
  getObservabilityService: (): { recordAppDiagnostic: () => void } => ({
    recordAppDiagnostic: (): void => undefined,
  }),
}));

import { createRemoteControlApi } from '../../../preload/api/remote-control-api';
import type { PreloadIpcRenderer } from '../../../preload/ipc-router';
import { getSecretStoragePolicy } from '../../lib/secure-storage-policy';
import type { RemoteControlWindows } from '../client/remote-windows';
import { RemoteHostConnection } from '../client/host-connection';
import { SHARED_CONTAINER_CORE_ROUTES } from '../client/shared-container-core-routes';
import { createOneWindowSessionPolicy } from '../client/one-window-session-policy';
import {
  PairedComputerConnections,
  type PairedComputerEvent,
} from '../client/paired-computer-connections';
import type { HostBridge } from '../host/bridge-window';
import { RemoteHostSession } from '../host/host-session';
import type { HostClocks } from '../host/session-clock';
import { RemoteUploadStore } from '../host/uploads';
import { RemoteAccessStore } from '../remote-access-store';
import type { LegacyPortalOptInRead } from '../legacy-portal-opt-in';
import { RemoteControlService } from '../remote-control-service';
import {
  createRemoteCoreAccess,
  type RemoteCoreAccess,
} from '../host/remote-core-access';
import { oneWindowControllerProfile } from '@canopy/protocol/remote-control/channels';
import {
  CHANNEL_UNAVAILABLE_CODE,
  REMOTE_CORE_GATE_CODES,
} from '@canopy/protocol/remote-control';
import {
  CoreCallResultSchema,
  DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION,
  HelloResultSchema,
  REMOTE_CORE_OPERATIONS,
  REMOTE_EVENTS,
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
} from '../remote-protocol';
import { RpcPeer, RpcRemoteError } from '../transport/rpc-peer';
import { toIpcRejection } from '../../ipc/app-error-rejection';
import type { SecureSession } from '../transport/session-manager';
import { flushRelay, InMemoryRelayHub } from './in-memory-relay';
import { createTestDevice, openControlSession } from './session-pair';

const SavedSettingsSchema = z.object({ allowRemoteUpdates: z.boolean() });

const HOST_VERSION = {
  protocolVersion: REMOTE_PROTOCOL_VERSION,
  appVersion: '1.4.0',
};
/** A controller on another protocol: the tunnel refuses it. */
const OLD_CONTROLLER = { protocolVersion: 3, appVersion: '1.1.0' };

interface Harness {
  controller: RpcPeer;
  events: unknown[];
  setSnapshot: (next: Partial<DesktopUpdateSnapshot>) => void;
  allow: { value: boolean };
  /** Changes whether remote updates are allowed and tells core.update. */
  setAllowed: (allowed: boolean) => void;
  installs: string[];
  /** Every attempt record the host was given; null withdraws it. */
  attempts: Array<string | null>;
  /** The controller's `remote-device:<id>` principal on this host. */
  principal: string;
  /** Every shared-container handler call, with the caller it saw. */
  seen: SharedContainerCall[];
  /** Channels the host's bridge was asked to run (CAN-8398 2b). */
  bridged: string[];
  /** Holds the controller's frames at the relay until `release`. */
  hold: () => void;
  release: () => void;
  close: () => Promise<void>;
}

interface SharedContainerCall {
  operation: string;
  principalId: string;
  grants: string[];
}

const SHARE_PREVIEW = PublicationPreviewSchema.parse({
  containerType: 'CODE_WORKTREE',
  chatCount: 0,
  planCount: 0,
  attachmentCount: 0,
  noteCount: 0,
  promptCount: 0,
  notes: [],
  prompts: [],
  startPage: null,
  dirtyFileCount: 0,
  untrackedCandidates: [],
  untrackedCandidateCount: 0,
  approvedFileScope: { includedPaths: [] },
  artifactBudget: { used: 0, limit: 10 },
});
const SHARE_SCOPE = {
  fileScope: SharedContainerFileScopeSchema.parse({ includedPaths: ['src'] }),
};
const ACCEPTED = SharedContainerAcceptanceListResultSchema.parse({
  containerIds: [],
  records: {},
});
const PROVENANCE = SharedContainerForkProvenanceGetResultSchema.parse({
  provenance: null,
});
const RUN_STATUS = SharedContainerRunGetResultSchema.parse({
  allowed: false,
  values: [],
  unsetRequiredEnv: [],
  runCopySizeBytes: '0',
  runCopyNeedsRefresh: false,
  hasRunningProcesses: false,
});

/**
 * A host dispatcher serving core.update and the shared-container operations
 * a paired window calls (CAN-8398 2a), whose handlers record the caller and
 * answer a fixed result.
 */
function sharedContainerDispatcher(
  update: CoreUpdateHandlers,
  seen: SharedContainerCall[],
  /** A grant the dispatcher's preview definition demands beyond its own. */
  previewDemands?: CanopyGrantName,
): ReturnType<typeof createCanopyDispatcher> {
  const record =
    <R>(operation: string, result: R) =>
    (_params: unknown, context: CanopyHandlerContext): Promise<R> => {
      seen.push({
        operation,
        principalId: context.caller.principalId,
        grants: [...context.caller.grants].sort(),
      });
      return Promise.resolve(result);
    };
  const preview =
    CORE_PUBLICATION_SHARED_CONTAINER_QUERY_DEFINITIONS[
      'core.publication.preview.get'
    ];
  return createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: {
        ...UPDATE_QUERY_DEFINITIONS,
        ...CORE_PUBLICATION_SHARED_CONTAINER_QUERY_DEFINITIONS,
        ...CORE_SHARED_CONTAINER_QUERY_DEFINITIONS,
        'core.publication.preview.get': previewDemands
          ? {
              ...preview,
              requiredGrants: [...preview.requiredGrants, previewDemands],
            }
          : preview,
      },
      instructions: {
        ...UPDATE_INSTRUCTION_DEFINITIONS,
        ...CORE_PUBLICATION_SHARED_CONTAINER_INSTRUCTION_DEFINITIONS,
      },
      streams: UPDATE_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        ...update.queries,
        'core.publication.fileScope.get': record(
          'core.publication.fileScope.get',
          SHARE_SCOPE,
        ),
        'core.publication.preview.get': record(
          'core.publication.preview.get',
          SHARE_PREVIEW,
        ),
        'core.sharedContainer.acceptance.list': record(
          'core.sharedContainer.acceptance.list',
          ACCEPTED,
        ),
        'core.sharedContainer.forkProvenance.get': record(
          'core.sharedContainer.forkProvenance.get',
          PROVENANCE,
        ),
        'core.sharedContainer.run.get': record(
          'core.sharedContainer.run.get',
          RUN_STATUS,
        ),
      },
      instructions: {
        ...update.instructions,
        'core.publication.fileScope.update': record(
          'core.publication.fileScope.update',
          SHARE_SCOPE,
        ),
      },
      streams: update.streams,
    },
  });
}

async function harness(
  allowed?: () => boolean,
  kind: DeviceKind = 'desktop',
  wrapCore: (core: RemoteCoreAccess) => RemoteCoreAccess = (core) => core,
  minIntervalMs = 0,
  clock?: HostClocks,
  updateHost?: CoreUpdateHost,
  /** A grant the dispatcher's preview definition demands beyond its own. */
  previewDemands?: CanopyGrantName,
): Promise<Harness> {
  let snapshot: DesktopUpdateSnapshot = {
    phase: 'downloaded',
    currentVersion: '1.3.0',
    displayVersion: '1.3.0',
    availableVersion: '1.4.0',
    availableDisplayVersion: '1.4.0',
    progressPercent: null,
    message: null,
    restartPending: false,
    targeted: false,
  };
  const listeners = new Set<() => void>();
  const policyListeners = new Set<() => void>();
  const installs: string[] = [];
  const attempts: Array<string | null> = [];
  const setSnapshot = (next: Partial<DesktopUpdateSnapshot>): void => {
    snapshot = { ...snapshot, ...next };
    for (const listener of [...listeners]) listener();
  };
  const host: CoreUpdateHost = {
    releaseFlavor: 'stable',
    support: () => ({ supported: true }),
    snapshot: () => snapshot,
    blockers: () => ({ activeChatWork: true, windowBusy: false }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    check: () => Promise.resolve(),
    startDownload: () => Promise.resolve(),
    installNow: () => {
      installs.push('now');
      return Promise.resolve();
    },
    scheduleRestart: () => {
      installs.push('when_idle');
      setSnapshot({ restartPending: true });
    },
    cancelScheduledRestart: () => setSnapshot({ restartPending: false }),
    recordAttempt: (attempt) => {
      attempts.push(attempt?.targetVersion ?? null);
    },
  };
  const allow = { value: true };
  const update = createCoreUpdateHandlers(updateHost ?? host, {
    epoch: 'host-epoch',
    remote: {
      allowed: allowed ?? ((): boolean => allow.value),
      nameOf: () => 'Laptop',
      minIntervalMs,
      subscribe: (listener) => {
        policyListeners.add(listener);
        return (): void => {
          policyListeners.delete(listener);
        };
      },
    },
  });
  const seen: SharedContainerCall[] = [];
  const dispatcher = sharedContainerDispatcher(update, seen, previewDemands);

  const hub = new InMemoryRelayHub();
  const laptop = createTestDevice(hub, 'Laptop');
  const studio = createTestDevice(hub, 'Studio');
  await flushRelay();
  const { initiator, responder } = await openControlSession(laptop, studio);
  const bridged: string[] = [];
  const session = new RemoteHostSession({
    session: responder,
    kind,
    attributedDeviceId: responder.peerDeviceId,
    // A compatible hello warms the bridge, and a bridge that fails to start
    // ends the session: this one starts and records each tunneled call.
    createBridge: (): Promise<HostBridge> =>
      Promise.resolve({
        getChatInterest: () => undefined,
        window: null,
        invoke: (channel): Promise<null> => {
          bridged.push(channel);
          return Promise.resolve(null);
        },
        post: (): void => undefined,
        onPush: () => (): void => undefined,
        onClosed: () => (): void => undefined,
        destroy: (): void => undefined,
      }),
    mainWindowPushes: { subscribe: (): (() => void) => (): void => undefined },
    uploads: new RemoteUploadStore(join(tmpdir(), 'remote-updates-uploads')),
    readFile: (): Promise<never> =>
      Promise.reject(new Error('no reads in this test')),
    disposition: (): 'tunnel' => 'tunnel',
    isAuthorized: (): boolean => true,
    version: HOST_VERSION,
    hello: (): { name: string; platform: 'darwin' } => ({
      name: 'Studio',
      platform: 'darwin',
    }),
    onClose: (): void => undefined,
    core: wrapCore(createRemoteCoreAccess(() => dispatcher)),
    ...(clock ? { clock } : {}),
  });
  const events: unknown[] = [];
  const controller = new RpcPeer(initiator, {
    onRequest: (): Promise<never> =>
      Promise.reject(new Error('unexpected request')),
    onEvent: (name, payload): void => {
      if (name === REMOTE_EVENTS.coreEvent) events.push(payload);
    },
  });
  return {
    controller,
    events,
    principal: `remote-device:${responder.peerDeviceId}`,
    seen,
    bridged,
    setSnapshot,
    allow,
    setAllowed: (allowed) => {
      allow.value = allowed;
      for (const listener of [...policyListeners]) listener();
    },
    installs,
    attempts,
    hold: () => hub.hold(initiator.peerDeviceId),
    release: () => hub.release(initiator.peerDeviceId),
    close: async () => {
      controller.close('closed');
      session.rpc.close('closed');
      await dispatcher.shutdown();
    },
  };
}

async function call(
  controller: RpcPeer,
  operation: string,
  params: unknown,
): Promise<ReturnType<typeof CoreCallResultSchema.parse>> {
  return CoreCallResultSchema.parse(
    await controller.request(REMOTE_METHODS.coreCall, {
      operation,
      version: 1,
      params,
    }),
  );
}

const keyed = (key: string): { _meta: { idempotencyKey: string } } => ({
  _meta: { idempotencyKey: key },
});

describe('updates over a remote session, across protocol versions', () => {
  let current: Harness | null = null;
  afterEach(async () => {
    await current?.close();
    current = null;
  });

  it('serves core.update to a controller the tunnel refuses', async () => {
    current = await harness();
    const { controller, events, installs } = current;

    const hello = HelloResultSchema.parse(
      await controller.request(REMOTE_METHODS.hello, {
        version: OLD_CONTROLLER,
      }),
    );
    expect(hello.version).toEqual(HOST_VERSION);
    expect(hello.coreOperations).toMatchObject({
      'core.update.status.get': 1,
      'core.update.apply': 1,
      'core.update.events': 1,
    });
    await expect(
      controller.request(REMOTE_METHODS.invoke, {
        channel: 'update:get-state',
        args: [],
      }),
    ).rejects.toMatchObject({ code: 'remote_protocol_mismatch' });

    const status = await call(controller, 'core.update.status.get', {});
    expect(status).toMatchObject({
      ok: true,
      result: {
        components: [
          { component: 'desktop', state: 'ready', availableVersion: '1.4.0' },
        ],
      },
    });

    await controller.request(REMOTE_METHODS.coreSubscribe, {
      subscriptionKey: 'updates',
      operation: 'core.update.events',
      version: 1,
      params: {},
    });
    const applied = await call(controller, 'core.update.apply', {
      component: 'desktop',
      version: '1.4.0',
      restartPolicy: 'when_idle',
      ...keyed('apply-1'),
    });
    expect(applied).toMatchObject({ ok: true, result: { status: 'queued' } });
    expect(installs).toEqual(['when_idle']);
    await flushRelay();
    expect(events.at(-1)).toMatchObject({
      subscriptionKey: 'updates',
      frame: {
        kind: 'item',
        item: {
          restartPending: {
            policy: 'when_idle',
            requestedBy: { name: 'Laptop' },
          },
        },
      },
    });
  });

  it('refuses a paired computer when this one turned remote updates off', async () => {
    current = await harness();
    const { controller, allow, installs } = current;
    await controller.request(REMOTE_METHODS.hello, { version: OLD_CONTROLLER });
    allow.value = false;
    const refused = await call(controller, 'core.update.apply', {
      component: 'desktop',
      version: '1.4.0',
      restartPolicy: 'immediate',
      ...keyed('apply-2'),
    });
    expect(refused).toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', code: 'core.update.disabled' },
    });
    expect(installs).toEqual([]);
  });

  it('applies the Remote access switch to paired computers at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'remote-updates-'));
    const settingsPath = join(dir, 'remote-control.json');
    writeFileSync(
      settingsPath,
      JSON.stringify({
        version: 1,
        allowIncoming: true,
        pairedHosts: [],
        pairedControllers: [],
      }),
    );
    const refuse = (): Promise<never> =>
      Promise.reject(new Error('unused in this test'));
    let policyChanges = 0;
    const windows: RemoteControlWindows = {
      open: () => undefined,
      close: () => undefined,
      focusLocal: () => undefined,
      deliverPush: () => undefined,
      reload: () => undefined,
      appAdvisorWindow: refuse,
      showDialog: refuse,
    };
    const store = new RemoteAccessStore({
      settingsPath,
      identityPath: join(dir, 'identity.key'),
      secretStorage: getSecretStoragePolicy(),
    });
    const service = new RemoteControlService({
      store,
      createRelay: (): never => {
        throw new Error('no relay in this test');
      },
      fetchToken: refuse,
      signedInAccount: (): null => null,
      deviceName: (): string => 'Studio',
      platform: 'darwin',
      onRemoteUpdatesAllowedChange: (): void => {
        policyChanges += 1;
      },
      version: HOST_VERSION,
      createBridge: refuse,
      mainWindowPushes: {
        subscribe: (): (() => void) => (): void => undefined,
      },
      uploads: new RemoteUploadStore(join(dir, 'uploads')),
      readHostFile: refuse,
      openedFiles: new RemoteUploadStore(join(dir, 'opened')),
      markDownloaded: (): Promise<void> => Promise.resolve(),
      openLocalFile: (): Promise<void> => Promise.resolve(),
      windows,
      broadcastState: (): void => undefined,
      readLegacyPortalOptIn: (): Promise<LegacyPortalOptInRead> =>
        Promise.resolve({ reliable: false }),
      webOrigin: (): string => 'https://app.example.test',
    });
    // The renderer's preload API, invoking main's handler for the channel.
    const ipc: PreloadIpcRenderer = {
      invoke: (channel: string, ...args: unknown[]) => {
        const [allow] = args;
        if (
          channel === IPC_CHANNELS.remoteControlSetAllowRemoteUpdates &&
          typeof allow === 'boolean'
        )
          return service.setAllowRemoteUpdates(allow);
        if (channel === IPC_CHANNELS.remoteControlGetState)
          return service.getState();
        return Promise.reject(new Error(`unexpected ${channel}`));
      },
      send: () => undefined,
      sendSync: () => undefined,
      on: () => undefined,
      once: () => undefined,
      removeListener: () => undefined,
      removeAllListeners: () => undefined,
    };
    const api = createRemoteControlApi(ipc, null);
    try {
      current = await harness(() => service.remoteUpdatesAllowed());
      const { controller, installs } = current;
      await controller.request(REMOTE_METHODS.hello, {
        version: OLD_CONTROLLER,
      });
      // On by default on macOS while incoming control is on.
      expect((await api.getState()).allowRemoteUpdates).toBe(true);

      expect((await api.setAllowRemoteUpdates(false)).allowRemoteUpdates).toBe(
        false,
      );
      expect(
        SavedSettingsSchema.parse(
          JSON.parse(readFileSync(settingsPath, 'utf8')),
        ).allowRemoteUpdates,
      ).toBe(false);
      expect(
        await call(controller, 'core.update.check', {
          components: ['desktop'],
          channel: 'stable',
          requestedVersion: null,
          force: false,
          ...keyed('check-off'),
        }),
      ).toMatchObject({ ok: false, error: { code: 'core.update.disabled' } });

      await api.setAllowRemoteUpdates(true);
      expect(
        await call(controller, 'core.update.download', {
          component: 'desktop',
          version: '1.4.0',
          ...keyed('download-on'),
        }),
      ).toMatchObject({ ok: true, result: { status: 'completed' } });
      expect(
        await call(controller, 'core.update.apply.cancel', {
          component: 'desktop',
        }),
      ).toMatchObject({ ok: true, result: { cancelled: false } });
      expect(installs).toEqual([]);
      // core.update heard each change of the switch.
      expect(policyChanges).toBeGreaterThanOrEqual(2);

      // A cache refresh while the opt-out is still saving cannot undo it.
      const on = api.setAllowRemoteUpdates(true);
      const off = api.setAllowRemoteUpdates(false);
      await api.getState();
      expect(service.remoteUpdatesAllowed()).toBe(false);
      await Promise.all([on, off]);
      expect(service.remoteUpdatesAllowed()).toBe(false);

      // An opt-in that fails to save leaves remote updates off.
      jest
        .spyOn(store, 'update')
        .mockRejectedValueOnce(new Error('The disk is full.'));
      await expect(api.setAllowRemoteUpdates(true)).rejects.toThrow(
        'The disk is full.',
      );
      expect(service.remoteUpdatesAllowed()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('streams a change of the switch to the controller', async () => {
    current = await harness();
    const { controller, events, setAllowed } = current;
    await controller.request(REMOTE_METHODS.hello, { version: OLD_CONTROLLER });
    await controller.request(REMOTE_METHODS.coreSubscribe, {
      subscriptionKey: 'updates',
      operation: 'core.update.events',
      version: 1,
      params: {},
    });
    setAllowed(false);
    await flushRelay();
    expect(events.at(-1)).toMatchObject({
      frame: { kind: 'item', item: { remoteUpdatesAllowed: false } },
    });
  });

  it('frees a stream key that ended while it opened, and holds one opening', async () => {
    current = await harness();
    const { controller } = current;
    await controller.request(REMOTE_METHODS.hello, { version: OLD_CONTROLLER });
    const subscribe = (cursor?: unknown): Promise<unknown> =>
      controller.request(REMOTE_METHODS.coreSubscribe, {
        subscriptionKey: 'updates',
        operation: 'core.update.events',
        version: 1,
        params: cursor === undefined ? {} : { cursor },
      });
    // A cursor from another stream ends at once with snapshotRequired.
    await subscribe({ daemonEpoch: 'another-host', sequence: 1 });
    await expect(subscribe()).resolves.toMatchObject({ ok: true });
    await controller.request(REMOTE_METHODS.coreUnsubscribe, {
      subscriptionKey: 'updates',
    });

    const both = await Promise.all([subscribe(), subscribe()]);
    const SubscribeResultSchema = z.object({
      ok: z.boolean(),
      error: z.object({ kind: z.string() }).optional(),
    });
    expect(
      both.map((result) => SubscribeResultSchema.parse(result).error?.kind),
    ).toContain('already_exists');
  });

  it('frees a stream key when the stream ends after it opened', async () => {
    const ends: Array<() => void> = [];
    current = await harness(undefined, 'desktop', (core) => ({
      operations: core.operations,
      call: (...args): ReturnType<RemoteCoreAccess['call']> =>
        core.call(...args),
      subscribe: async (
        deviceId,
        operation,
        version,
        params,
        onFrame,
      ): ReturnType<RemoteCoreAccess['subscribe']> => {
        const opened = await core.subscribe(
          deviceId,
          operation,
          version,
          params,
          onFrame,
        );
        // The dispatcher ends the stream, as a real end frame means.
        ends.push(() => {
          if (opened.ok) opened.close();
          onFrame({ kind: 'end', reason: 'closed' });
        });
        return opened;
      },
    }));
    const { controller } = current;
    await controller.request(REMOTE_METHODS.hello, { version: OLD_CONTROLLER });
    const subscribe = (): Promise<unknown> =>
      controller.request(REMOTE_METHODS.coreSubscribe, {
        subscriptionKey: 'updates',
        operation: 'core.update.events',
        version: 1,
        params: {},
      });
    await expect(subscribe()).resolves.toMatchObject({ ok: true });
    for (const end of ends) end();
    await expect(subscribe()).resolves.toMatchObject({ ok: true });
  });

  it('drops a cancelled stream’s frames once its key is reused', async () => {
    const gates: Array<() => void> = [];
    let calls = 0;
    current = await harness(undefined, 'desktop', (core) => ({
      operations: core.operations,
      call: (...args): ReturnType<RemoteCoreAccess['call']> =>
        core.call(...args),
      subscribe: async (
        deviceId,
        operation,
        version,
        params,
        onFrame,
      ): ReturnType<RemoteCoreAccess['subscribe']> => {
        calls += 1;
        // The first stream is slow to open.
        if (calls === 1)
          await new Promise<void>((resolve) => gates.push(resolve));
        return core.subscribe(deviceId, operation, version, params, onFrame);
      },
    }));
    const { controller, events } = current;
    await controller.request(REMOTE_METHODS.hello, { version: OLD_CONTROLLER });
    const subscribe = (): Promise<unknown> =>
      controller.request(REMOTE_METHODS.coreSubscribe, {
        subscriptionKey: 'updates',
        operation: 'core.update.events',
        version: 1,
        params: {},
      });
    const first = subscribe();
    await flushRelay();
    await controller.request(REMOTE_METHODS.coreUnsubscribe, {
      subscriptionKey: 'updates',
    });
    await expect(subscribe()).resolves.toMatchObject({ ok: true });
    for (const open of gates) open();
    await first;
    await flushRelay();
    const FrameKindSchema = z.object({
      frame: z.object({ kind: z.string() }),
    });
    expect(
      events.map((event) => FrameKindSchema.parse(event).frame.kind),
    ).not.toContain('end');
  });

  it('keeps the retry directive on a refused remote call', async () => {
    current = await harness(undefined, 'desktop', undefined, 60_000);
    const { controller } = current;
    await controller.request(REMOTE_METHODS.hello, { version: OLD_CONTROLLER });
    const check = (key: string): ReturnType<typeof call> =>
      call(controller, 'core.update.check', {
        components: ['desktop'],
        channel: 'stable',
        requestedVersion: null,
        force: false,
        ...keyed(key),
      });
    await check('check-first');
    const limited = await check('check-again');
    expect(limited).toMatchObject({
      ok: false,
      error: {
        code: 'core.update.rateLimited',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(
      !limited.ok && CanopyErrorPayloadSchema.safeParse(limited.error).success,
    ).toBe(true);
  });

  it('applies a Linux opt-in only once it is saved', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'remote-updates-linux-'));
    const settingsPath = join(dir, 'remote-control.json');
    // Never set on this Linux computer, so remote updates are off.
    writeFileSync(
      settingsPath,
      JSON.stringify({
        version: 1,
        allowIncoming: true,
        pairedHosts: [],
        pairedControllers: [],
      }),
    );
    const store = new RemoteAccessStore({
      settingsPath,
      identityPath: join(dir, 'identity.key'),
      secretStorage: getSecretStoragePolicy(),
    });
    await store.read();
    chmodSync(dir, 0o500);
    try {
      await expect(
        store.update((settings) => ({ ...settings, allowRemoteUpdates: true })),
      ).rejects.toThrow();
      expect((await store.read()).allowRemoteUpdates).not.toBe(true);
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a restart this computer scheduled out of a paired computer’s hands', async () => {
    current = await harness();
    const { controller, installs, setSnapshot } = current;
    await controller.request(REMOTE_METHODS.hello, { version: OLD_CONTROLLER });
    // Someone at this computer already chose to restart when idle.
    setSnapshot({ restartPending: true });
    expect(
      await call(controller, 'core.update.apply', {
        component: 'desktop',
        version: '1.4.0',
        restartPolicy: 'when_idle',
        ...keyed('apply-join'),
      }),
    ).toMatchObject({ ok: true, result: { status: 'queued' } });
    expect(installs).toEqual([]);
    expect(
      await call(controller, 'core.update.apply.cancel', {
        component: 'desktop',
      }),
    ).toMatchObject({ ok: true, result: { cancelled: false } });
  });

  it('forgets the attempt when a waiting restart is withdrawn', async () => {
    current = await harness();
    const { controller, attempts, setSnapshot } = current;
    await controller.request(REMOTE_METHODS.hello, { version: OLD_CONTROLLER });
    await call(controller, 'core.update.apply', {
      component: 'desktop',
      version: '1.4.0',
      restartPolicy: 'when_idle',
      ...keyed('apply-withdrawn'),
    });
    expect(attempts).toEqual(['1.4.0']);
    // An update check here withdraws the waiting restart.
    setSnapshot({ restartPending: false });
    expect(attempts).toEqual(['1.4.0', null]);
  });

  it('keeps a paired computer’s deadline', async () => {
    current = await harness();
    const { controller, installs } = current;
    await controller.request(REMOTE_METHODS.hello, { version: OLD_CONTROLLER });
    expect(
      await call(controller, 'core.update.apply', {
        component: 'desktop',
        version: '1.4.0',
        restartPolicy: 'immediate',
        _meta: {
          idempotencyKey: 'apply-late',
          deadlineAt: new Date(Date.now() - 1_000).toISOString(),
        },
      }),
    ).toMatchObject({ ok: false, error: { kind: 'deadline_exceeded' } });
    expect(installs).toEqual([]);
  });

  it.each(['mobile', 'browser', 'hosted'] as const)(
    'does not grant core update access to a %s controller',
    async (kind) => {
      current = await harness(undefined, kind);
      const { controller } = current;
      const hello = HelloResultSchema.parse(
        await controller.request(REMOTE_METHODS.hello, {
          version: OLD_CONTROLLER,
        }),
      );
      expect(hello.coreOperations).toBeUndefined();
      for (const method of [
        REMOTE_METHODS.coreCall,
        REMOTE_METHODS.coreSubscribe,
        REMOTE_METHODS.coreUnsubscribe,
      ]) {
        await expect(controller.request(method, {})).rejects.toMatchObject({
          code: 'remote_controller_refused',
        });
      }
      expect(current.installs).toEqual([]);
    },
  );

  it('serves a one-window controller below the floor its update operations and nothing else (CAN-7758)', async () => {
    current = await harness();
    const { controller } = current;
    const hello = HelloResultSchema.parse(
      await controller.request(REMOTE_METHODS.hello, {
        version: OLD_CONTROLLER,
        controller: oneWindowControllerProfile(),
      }),
    );
    expect(OLD_CONTROLLER.protocolVersion).toBeLessThan(
      DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION,
    );
    expect(hello.version).toEqual(HOST_VERSION);
    expect(hello.features?.oneWindow).toBeUndefined();
    expect(Object.keys(hello.coreOperations ?? {}).sort()).toEqual(
      Object.keys(REMOTE_CORE_OPERATIONS).sort(),
    );
    expect(
      Object.keys(REMOTE_CORE_OPERATIONS).every((operation) =>
        operation.startsWith('core.update.'),
      ),
    ).toBe(true);
    expect(await call(controller, 'core.update.status.get', {})).toMatchObject({
      ok: true,
    });
    // Not an update operation, and no channel, even one on the one-window
    // list: below the floor the compatible-hello gate refuses it (CAN-4182).
    expect(await call(controller, 'core.chat.list', {})).toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', code: 'controller_incompatible' },
    });
    for (const channel of ['chat:get-state', 'update:get-state']) {
      await expect(
        controller.request(REMOTE_METHODS.invoke, { channel, args: [] }),
      ).rejects.toMatchObject({ code: 'remote_protocol_mismatch' });
    }
  });

  it('does not enable core calls after a refused controller profile', async () => {
    current = await harness();
    const { controller } = current;
    await expect(
      controller.request(REMOTE_METHODS.hello, {
        version: OLD_CONTROLLER,
        controller: { kind: 'hosted', minVersion: 1 },
      }),
    ).rejects.toMatchObject({ code: 'remote_controller_refused' });
    await expect(
      call(controller, 'core.update.status.get', {}),
    ).rejects.toMatchObject({ code: 'remote_protocol_mismatch' });
  });

  it('serves nothing before hello, and nothing it does not list', async () => {
    current = await harness();
    const { controller } = current;
    await expect(
      controller.request(REMOTE_METHODS.coreCall, {
        operation: 'core.update.status.get',
        version: 1,
        params: {},
      }),
    ).rejects.toBeInstanceOf(RpcRemoteError);
    await controller.request(REMOTE_METHODS.hello, { version: OLD_CONTROLLER });
    expect(await call(controller, 'core.chat.list', {})).toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', code: 'controller_incompatible' },
    });
  });
});

/*
 * CAN-4182 PR 4: the per-call gate. A core operation beyond `core.update.*`
 * needs a compatible hello that announced delivery expiries, and every such
 * call or subscription carries an expiry on the host's session clock, checked
 * before dispatch. No such operation is served yet, so a call that passes the
 * gate reaches `capability_unavailable`.
 */
describe('the per-call gate for core operations beyond updates (CAN-4182)', () => {
  const COMPATIBLE = { version: HOST_VERSION, expiries: true };
  const SessionClockSchema = z.object({
    reading: z.number(),
    generation: z.number().int(),
  });
  let current: Harness | null = null;
  afterEach(async () => {
    await current?.close();
    current = null;
  });

  /** A host whose wall and monotonic clocks the test moves. */
  async function gated(): Promise<{
    controller: RpcPeer;
    sleep: (ms: number) => void;
    tick: (ms: number) => void;
    resume: () => void;
    hold: () => void;
    release: () => void;
  }> {
    const time = { wall: 1_000_000, monotonic: 5_000, resumes: 0 };
    current = await harness(undefined, 'desktop', undefined, 0, {
      wall: () => time.wall,
      monotonic: () => time.monotonic,
      resumes: () => time.resumes,
    });
    return {
      controller: current.controller,
      hold: current.hold,
      release: current.release,
      // A sleep: the wall clock runs on while the monotonic clock pauses.
      sleep: (ms) => {
        time.wall += ms;
      },
      tick: (ms) => {
        time.wall += ms;
        time.monotonic += ms;
      },
      // The system reports a resume from sleep.
      resume: () => {
        time.resumes += 1;
      },
    };
  }

  async function hello(
    controller: RpcPeer,
    params: unknown,
  ): Promise<{ reading: number; generation: number }> {
    const result = HelloResultSchema.parse(
      await controller.request(REMOTE_METHODS.hello, params),
    );
    return SessionClockSchema.parse(result.clock);
  }

  async function stamped(
    controller: RpcPeer,
    method: string,
    params: Record<string, unknown>,
  ): Promise<ReturnType<typeof CoreCallResultSchema.parse>> {
    return CoreCallResultSchema.parse(
      await controller.request(method, { version: 1, params: {}, ...params }),
    );
  }

  it('refuses a compatible controller that did not announce expiries', async () => {
    const { controller } = await gated();
    await controller.request(REMOTE_METHODS.hello, { version: HOST_VERSION });
    const refused = {
      ok: false,
      error: { kind: 'failed_precondition', code: 'controller_incompatible' },
    };
    expect(await call(controller, 'core.chat.list', {})).toMatchObject(refused);
    expect(
      await stamped(controller, REMOTE_METHODS.coreSubscribe, {
        subscriptionKey: 'chats',
        operation: 'core.chat.events',
      }),
    ).toMatchObject(refused);
    // Its update operations stay reachable, with no expiry.
    expect(await call(controller, 'core.update.status.get', {})).toMatchObject({
      ok: true,
    });
  });

  it('needs an expiry on the current clock generation, not yet passed', async () => {
    const { controller, tick } = await gated();
    const clock = await hello(controller, COMPATIBLE);

    expect(
      await stamped(controller, REMOTE_METHODS.coreCall, {
        operation: 'core.chat.list',
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument', code: 'expiry_required' },
    });
    expect(
      await stamped(controller, REMOTE_METHODS.coreCall, {
        operation: 'core.chat.list',
        expiry: { at: clock.reading + 5_000, generation: clock.generation + 1 },
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', code: 'stale_clock' },
    });
    // An expiry already past when the call arrives.
    const expiry = { at: clock.reading + 1_000, generation: clock.generation };
    tick(1_500);
    for (const method of [
      REMOTE_METHODS.coreCall,
      REMOTE_METHODS.coreSubscribe,
    ]) {
      expect(
        await stamped(controller, method, {
          operation: 'core.chat.list',
          subscriptionKey: 'late',
          expiry,
        }),
      ).toMatchObject({
        ok: false,
        error: { kind: 'deadline_exceeded', code: 'delivery_expired' },
      });
    }
    // A live expiry passes the gate and meets the served check.
    expect(
      await stamped(controller, REMOTE_METHODS.coreCall, {
        operation: 'core.chat.list',
        expiry: { at: clock.reading + 60_000, generation: clock.generation },
      }),
    ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
  });

  // The params check runs before the gate: a half-built stamp is a client bug,
  // refused as an RPC error and never dispatched; the session keeps serving.
  it('refuses an expiry missing a field before the gate', async () => {
    const { controller } = await gated();
    const clock = await hello(controller, COMPATIBLE);
    await expect(
      controller.request(REMOTE_METHODS.coreCall, {
        operation: 'core.chat.list',
        version: 1,
        params: {},
        expiry: { at: clock.reading + 60_000 },
      }),
    ).rejects.toBeInstanceOf(RpcRemoteError);
    expect(
      await stamped(controller, REMOTE_METHODS.coreCall, {
        operation: 'core.chat.list',
        expiry: { at: clock.reading + 60_000, generation: clock.generation },
      }),
    ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
  });

  // A frame the relay held, or a resume replayed, reaches the same check on
  // arrival: its expiry has passed by then, so it is never run.
  it('refuses a delivery the relay held past its expiry', async () => {
    const { controller, tick, hold, release } = await gated();
    const clock = await hello(controller, COMPATIBLE);
    hold();
    const late = stamped(controller, REMOTE_METHODS.coreCall, {
      operation: 'core.chat.list',
      expiry: { at: clock.reading + 1_000, generation: clock.generation },
    });
    await flushRelay();
    tick(1_500);
    release();
    expect(await late).toMatchObject({
      ok: false,
      error: { kind: 'deadline_exceeded', code: 'delivery_expired' },
    });
  });

  it('starts a new clock generation after the host sleeps', async () => {
    const { controller, sleep } = await gated();
    const before = await hello(controller, COMPATIBLE);
    sleep(60_000);

    // The first request after the sleep already reads the new generation.
    const after = SessionClockSchema.parse(
      await controller.request(REMOTE_METHODS.sessionClock, {}),
    );
    expect(after.generation).toBeGreaterThan(before.generation);
    expect(
      await stamped(controller, REMOTE_METHODS.coreCall, {
        operation: 'core.chat.list',
        expiry: { at: before.reading + 60_000, generation: before.generation },
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', code: 'stale_clock' },
    });
    expect(
      await stamped(controller, REMOTE_METHODS.coreCall, {
        operation: 'core.chat.list',
        expiry: { at: after.reading + 60_000, generation: after.generation },
      }),
    ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
    // An update call carries no expiry, so no sleep fails it.
    sleep(60_000);
    expect(await call(controller, 'core.update.status.get', {})).toMatchObject({
      ok: true,
    });
  });

  // Where the monotonic clock counts through sleep (Windows), wall and
  // monotonic agree, so only the system's resume event marks the sleep.
  it('starts a new clock generation on a resume the clocks do not show', async () => {
    const { controller, tick, resume } = await gated();
    const before = await hello(controller, COMPATIBLE);
    tick(60_000);
    resume();

    const after = SessionClockSchema.parse(
      await controller.request(REMOTE_METHODS.sessionClock, {}),
    );
    expect(after.generation).toBe(before.generation + 1);
    expect(
      await stamped(controller, REMOTE_METHODS.coreCall, {
        operation: 'core.chat.list',
        expiry: { at: before.reading + 120_000, generation: before.generation },
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', code: 'stale_clock' },
    });
  });

  it('refuses a stamped call after a re-hello the host is incompatible with', async () => {
    const { controller } = await gated();
    const clock = await hello(controller, COMPATIBLE);
    await controller.request(REMOTE_METHODS.hello, { version: OLD_CONTROLLER });
    expect(
      await stamped(controller, REMOTE_METHODS.coreCall, {
        operation: 'core.chat.list',
        expiry: { at: clock.reading + 60_000, generation: clock.generation },
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', code: 'controller_incompatible' },
    });
  });

  it('reads the new generation in a hello after the host sleeps', async () => {
    const { controller, sleep } = await gated();
    sleep(60_000);
    // A session's clock starts at generation 1; the hello itself notices
    // the sleep, so its reading is already on the next one.
    const greeted = await hello(controller, COMPATIBLE);
    expect(greeted.generation).toBe(2);
    expect(
      SessionClockSchema.parse(
        await controller.request(REMOTE_METHODS.sessionClock, {}),
      ),
    ).toMatchObject({ generation: 2 });
  });
});

describe("a browser's search patterns (CAN-8946)", () => {
  const invalid = { ok: false, error: { kind: 'invalid_argument' } };
  let current: Harness | null = null;
  afterEach(async () => {
    await current?.close();
    current = null;
  });

  /** A browser's session to a host that records each search it dispatches. */
  async function browser(): Promise<{
    search: (globs: {
      include?: string[];
      exclude?: string[];
    }) => Promise<ReturnType<typeof CoreCallResultSchema.parse>>;
    searches: WorkerFilesystemSearchParams[];
  }> {
    const searches: WorkerFilesystemSearchParams[] = [];
    const files = createCanopyDispatcher({
      profile: 'worker',
      definitions: {
        queries: {
          'worker.filesystem.search':
            WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.search'],
        },
        instructions: {},
        streams: {},
      },
      handlers: {
        queries: {
          'worker.filesystem.search': (params) => {
            searches.push(params);
            return { matches: [], nextCursor: null, truncated: false };
          },
        },
        instructions: {},
        streams: {},
      },
    });
    const opened = await harness(undefined, 'browser', () =>
      createRemoteCoreAccess(() => files),
    );
    current = {
      ...opened,
      close: async (): Promise<void> => {
        await opened.close();
        await files.shutdown();
      },
    };
    const clock = z
      .object({ reading: z.number(), generation: z.number().int() })
      .parse(
        HelloResultSchema.parse(
          await opened.controller.request(REMOTE_METHODS.hello, {
            version: HOST_VERSION,
            expiries: true,
          }),
        ).clock,
      );
    return {
      searches,
      search: async (globs) =>
        CoreCallResultSchema.parse(
          await opened.controller.request(REMOTE_METHODS.coreCall, {
            operation: 'worker.filesystem.search',
            version: 1,
            params: {
              scope: { chatId: 'chat-1' },
              fileRootId: 'project',
              query: '',
              mode: 'name',
              ...globs,
            },
            expiry: {
              at: clock.reading + 60_000,
              generation: clock.generation,
            },
          }),
        ),
    };
  }

  it('serves bounded include and exclude patterns to a browser', async () => {
    const { search, searches } = await browser();
    const served = [
      {},
      { include: [], exclude: [] },
      {
        include: ['src/**/*.ts', '!**/*.d.ts', 'docs/[a-c]?.md', 'b[^0-9].ts'],
        exclude: ['**/node_modules/**', '*'],
      },
      // At every limit: 16 patterns a list, 1,024 characters in all.
      {
        include: Array.from({ length: 16 }, () => 'x'.repeat(32)),
        exclude: Array.from({ length: 16 }, () => 'y'.repeat(32)),
      },
      { include: ['a'.repeat(256)] },
    ];
    for (const globs of served)
      expect([globs, await search(globs)]).toMatchObject([globs, { ok: true }]);
    // Each dispatched search carries its pattern lists as sent.
    expect(searches).toMatchObject(served);
  });

  it('refuses patterns outside the bounded grammar before dispatch', async () => {
    const { search, searches } = await browser();
    // The first seven backtracked in picomatch on ordinary names (CAN-8398 1c).
    const refused = [
      '**/(a+)+b',
      '**/([^/]+)+x',
      '(a|aa)(a|aa)b',
      '{a,aa}{a,aa}b',
      '**/*.{ts,tsx}',
      '@(a)',
      '[a-z]+',
      'a|b',
      'a\\*',
      '[[:alpha:]]',
      '[!a]',
      '[!a-c]x',
      // picomatch also reads a class with no range or special character as
      // its literal text, so it keeps picomatch locally and is refused here.
      '[id]',
      '[ab]',
      'app/[id]/page.tsx',
      // picomatch unquotes `"`, and compiles these whole patterns through
      // fast paths the bounded matcher doesn't follow.
      'src/"my file.ts"',
      '*.*',
      '**/*.*',
      '!*.*',
      '!**/*.*',
      // picomatch's class matches `/` here, and it escapes only the first of
      // a doubled `+`, `$` or `^`.
      'docs[ -~]README.md',
      '[^.-0]x',
      'C++*.md',
      'a+b',
      'a$$b?',
      '^^*',
      '[]',
      '[a',
      'a]',
      '[z-a]',
      'a**b',
      '***',
      '!!a',
      'a!b',
      '/src',
      'a//b',
      'a/',
      '../x',
      './x',
      '',
    ];
    for (const pattern of refused)
      for (const globs of [{ include: [pattern] }, { exclude: [pattern] }])
        expect([globs, await search(globs)]).toMatchObject([globs, invalid]);
    for (const globs of [
      { include: Array.from({ length: 17 }, () => '*.ts') },
      { exclude: Array.from({ length: 17 }, () => '*.ts') },
      { include: ['a'.repeat(257)] },
      {
        include: Array.from({ length: 16 }, () => 'x'.repeat(32)),
        exclude: Array.from({ length: 16 }, (_, at) =>
          at === 0 ? 'y'.repeat(33) : 'y'.repeat(32),
        ),
      },
    ])
      expect(await search(globs)).toMatchObject(invalid);
    expect(searches).toEqual([]);
  });
});

describe("a paired window's shared-container operations over core.call (CAN-8398 2a)", () => {
  const COMPATIBLE = { version: HOST_VERSION, expiries: true };
  const WORKTREE = { projectId: 'proj-1', worktreeId: 'wt-1' };
  /** The operations, their params and exactly the grants each one holds. */
  const OPERATIONS = {
    'core.publication.preview.get': {
      params: { ...WORKTREE, containerType: 'CODE_WORKTREE' },
      grants: ['core.publication.read', 'core.workspace.read'],
      result: SHARE_PREVIEW,
    },
    'core.publication.fileScope.update': {
      params: { ...WORKTREE, includedPaths: ['src'] },
      grants: ['core.publication.write', 'core.workspace.write'],
      result: SHARE_SCOPE,
    },
    'core.sharedContainer.acceptance.list': {
      params: {},
      grants: ['core.publication.read'],
      result: ACCEPTED,
    },
    'core.sharedContainer.forkProvenance.get': {
      params: WORKTREE,
      grants: ['core.publication.read', 'core.workspace.read'],
      result: PROVENANCE,
    },
  } as const;
  type Operation = keyof typeof OPERATIONS;
  const NAMES: Operation[] = [
    'core.publication.preview.get',
    'core.publication.fileScope.update',
    'core.sharedContainer.acceptance.list',
    'core.sharedContainer.forkProvenance.get',
  ];
  const ClockSchema = z.object({
    reading: z.number(),
    generation: z.number().int(),
  });

  let current: Harness | null = null;
  afterEach(async () => {
    await current?.close();
    current = null;
  });

  async function greeted(
    kind: DeviceKind = 'desktop',
    previewDemands?: CanopyGrantName,
  ): Promise<{ h: Harness; clock: { reading: number; generation: number } }> {
    current = await harness(
      undefined,
      kind,
      undefined,
      0,
      undefined,
      undefined,
      previewDemands,
    );
    const result = HelloResultSchema.parse(
      await current.controller.request(REMOTE_METHODS.hello, COMPATIBLE),
    );
    // A phone's hello carries no session clock: any stamp will do there.
    return {
      h: current,
      clock: ClockSchema.parse(result.clock ?? { reading: 0, generation: 1 }),
    };
  }

  async function stamped(
    h: Harness,
    clock: { reading: number; generation: number },
    operation: string,
    params: unknown,
    extra: Record<string, unknown> = {},
  ): Promise<ReturnType<typeof CoreCallResultSchema.parse>> {
    return CoreCallResultSchema.parse(
      await h.controller.request(REMOTE_METHODS.coreCall, {
        operation,
        version: 1,
        params,
        expiry: { at: clock.reading + 60_000, generation: clock.generation },
        ...extra,
      }),
    );
  }

  it.each(NAMES)(
    'serves %s to a desktop controller with exactly its grants',
    async (operation) => {
      const { h, clock } = await greeted();
      expect(
        await stamped(h, clock, operation, OPERATIONS[operation].params),
      ).toEqual({ ok: true, result: OPERATIONS[operation].result });
      expect(h.seen).toEqual([
        {
          operation,
          principalId: h.principal,
          grants: [...OPERATIONS[operation].grants].sort(),
        },
      ]);
    },
  );

  it('advertises them to a compatible desktop controller', async () => {
    current = await harness();
    const result = HelloResultSchema.parse(
      await current.controller.request(REMOTE_METHODS.hello, COMPATIBLE),
    );
    for (const operation of NAMES)
      expect(result.coreOperations?.[operation]).toBe(1);
  });

  // The host grants from its own table: an operation that demands more than
  // it grants is refused by the dispatcher, and its handler never runs.
  it('is refused without a grant the operation demands', async () => {
    const { h, clock } = await greeted('desktop', 'core.publication.admin');
    expect(
      await stamped(
        h,
        clock,
        'core.publication.preview.get',
        OPERATIONS['core.publication.preview.get'].params,
      ),
    ).toMatchObject({ ok: false, error: { kind: 'permission_denied' } });
    expect(h.seen).toEqual([]);
  });

  it('grants a write to fileScope.update only', async () => {
    const { h, clock } = await greeted();
    for (const operation of NAMES)
      await stamped(h, clock, operation, OPERATIONS[operation].params);
    expect(
      h.seen
        .filter((call) => call.grants.some((grant) => grant.endsWith('.write')))
        .map((call) => call.operation),
    ).toEqual(['core.publication.fileScope.update']);
  });

  it.each(NAMES)(
    'refuses %s with an unknown params field',
    async (operation) => {
      const { h, clock } = await greeted();
      expect(
        await stamped(h, clock, operation, {
          ...OPERATIONS[operation].params,
          hostPath: '/etc',
        }),
      ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
      expect(h.seen).toEqual([]);
    },
  );

  it.each(NAMES)('refuses %s at another version', async (operation) => {
    const { h, clock } = await greeted();
    expect(
      await stamped(h, clock, operation, OPERATIONS[operation].params, {
        version: 2,
      }),
    ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
    expect(h.seen).toEqual([]);
  });

  it.each(NAMES)('keeps %s behind the per-call gate', async (operation) => {
    const { h, clock } = await greeted();
    expect(
      CoreCallResultSchema.parse(
        await h.controller.request(REMOTE_METHODS.coreCall, {
          operation,
          version: 1,
          params: OPERATIONS[operation].params,
        }),
      ),
    ).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument', code: 'expiry_required' },
    });
    expect(
      await stamped(h, clock, operation, OPERATIONS[operation].params, {
        expiry: {
          at: clock.reading + 60_000,
          generation: clock.generation + 1,
        },
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', code: 'stale_clock' },
    });
    expect(h.seen).toEqual([]);
  });

  it('refuses them to a controller that did not announce expiries', async () => {
    current = await harness();
    await current.controller.request(REMOTE_METHODS.hello, {
      version: HOST_VERSION,
    });
    for (const operation of NAMES)
      expect(
        await call(current.controller, operation, OPERATIONS[operation].params),
      ).toMatchObject({
        ok: false,
        error: { kind: 'failed_precondition', code: 'controller_incompatible' },
      });
    expect(current.seen).toEqual([]);
  });

  // A one-window window has no shared-container surface: the host neither
  // lists them nor serves them, so calling without the listing fails too.
  it('neither lists nor serves them to a one-window session', async () => {
    current = await harness();
    const hello = HelloResultSchema.parse(
      await current.controller.request(REMOTE_METHODS.hello, {
        ...COMPATIBLE,
        controller: oneWindowControllerProfile(),
      }),
    );
    expect(hello.features?.oneWindow).toBeDefined();
    for (const operation of NAMES)
      expect(hello.coreOperations?.[operation]).toBeUndefined();
    const clock = ClockSchema.parse(hello.clock);
    for (const operation of NAMES)
      expect(
        await stamped(current, clock, operation, OPERATIONS[operation].params),
      ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
    expect(current.seen).toEqual([]);
  });

  it('serves none of them to a browser controller', async () => {
    const { h, clock } = await greeted('browser');
    for (const operation of NAMES)
      expect(
        await stamped(h, clock, operation, OPERATIONS[operation].params),
      ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
    expect(h.seen).toEqual([]);
  });

  // A phone makes no core calls at all: the method itself is refused.
  it('refuses core.call itself to a mobile controller', async () => {
    const { h, clock } = await greeted('mobile');
    for (const operation of NAMES)
      await expect(
        stamped(h, clock, operation, OPERATIONS[operation].params),
      ).rejects.toBeInstanceOf(RpcRemoteError);
    expect(h.seen).toEqual([]);
  });

  // CAN-8398 4b-1: a browser's directory read meets the per-call gate like
  // any core call beyond updates, refused before it is dispatched.
  it('refuses a browser directory read whose expiry is stale or late, before dispatch', async () => {
    const { h, clock } = await greeted('browser');
    const operation = 'worker.filesystem.directory.list';
    const params = {
      scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' },
      fileRootId: 'repo',
      relativePath: '',
    };
    expect(
      await stamped(h, clock, operation, params, {
        expiry: {
          at: clock.reading + 60_000,
          generation: clock.generation + 1,
        },
      }),
    ).toMatchObject({
      ok: false,
      error: { code: REMOTE_CORE_GATE_CODES.staleClock },
    });
    expect(
      await stamped(h, clock, operation, params, {
        expiry: { at: clock.reading, generation: clock.generation },
      }),
    ).toMatchObject({
      ok: false,
      error: { code: REMOTE_CORE_GATE_CODES.deliveryExpired },
    });
    expect(h.seen).toEqual([]);
  });

  it('keeps fileScope.get local', async () => {
    const { h, clock } = await greeted();
    expect(
      await stamped(h, clock, 'core.publication.fileScope.get', WORKTREE),
    ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
    expect(h.seen).toEqual([]);
  });

  // Run status stays on its channel until run.get answers within the core
  // deadline: measuring a large run copy can take longer.
  it('keeps run.get local', async () => {
    const { h, clock } = await greeted();
    expect(
      await stamped(h, clock, 'core.sharedContainer.run.get', {
        containerId: 'box-1',
        revisionId: 'rev-1',
      }),
    ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
    expect(h.seen).toEqual([]);
  });

  // CAN-8398 2b: a window that declared `coreCalls` reaches these operations
  // over core, so the host refuses their channels for its session.
  const ROUTED = [...SHARED_CONTAINER_CORE_ROUTES.keys()];

  /** The host's answer to invoking `channel`: `bridged`, or its refusal code. */
  async function invoked(h: Harness, channel: string): Promise<string> {
    try {
      await h.controller.request(REMOTE_METHODS.invoke, { channel, args: [] });
      return 'bridged';
    } catch (error) {
      return error instanceof RpcRemoteError
        ? (error.code ?? error.message)
        : String(error);
    }
  }

  async function declaring(params: Record<string, unknown>): Promise<Harness> {
    current = await harness();
    await current.controller.request(REMOTE_METHODS.hello, params);
    return current;
  }

  it('refuses the channels a declaring window reaches over core', async () => {
    const h = await declaring({ ...COMPATIBLE, coreCalls: true });
    for (const channel of ROUTED)
      expect([channel, await invoked(h, channel)]).toEqual([
        channel,
        CHANNEL_UNAVAILABLE_CODE,
      ]);
    expect(h.bridged).toEqual([]);
  });

  it('keeps the channels for a window that did not declare', async () => {
    const h = await declaring(COMPATIBLE);
    for (const channel of ROUTED) await invoked(h, channel);
    expect(h.bridged).toEqual(ROUTED);
  });

  it('keeps run status and every other channel for a declaring window', async () => {
    const h = await declaring({ ...COMPATIBLE, coreCalls: true });
    const kept = [IPC_CHANNELS.sharedContainersRunStatus, 'update:get-state'];
    for (const channel of kept) await invoked(h, channel);
    expect(h.bridged).toEqual(kept);
  });

  it('lifts the refusal when a later hello does not declare', async () => {
    const h = await declaring({ ...COMPATIBLE, coreCalls: true });
    await h.controller.request(REMOTE_METHODS.hello, COMPATIBLE);
    for (const channel of ROUTED) await invoked(h, channel);
    expect(h.bridged).toEqual(ROUTED);
  });

  // CAN-8398 4b-1: a declaring browser lists directories over core, so the
  // host refuses it file-tree:directory. Roots stays a channel: the web's
  // saves, previews and @-mentions still need its host path.
  async function browserDeclaring(
    params: Record<string, unknown>,
  ): Promise<Harness> {
    current = await harness(undefined, 'browser');
    await current.controller.request(REMOTE_METHODS.hello, params);
    return current;
  }

  it('refuses file-tree:directory to a declaring browser and keeps file-tree:roots', async () => {
    const h = await browserDeclaring({ ...COMPATIBLE, coreCalls: true });
    expect(await invoked(h, IPC_CHANNELS.fileTreeDirectory)).toBe(
      CHANNEL_UNAVAILABLE_CODE,
    );
    await invoked(h, IPC_CHANNELS.fileTreeRoots);
    expect(h.bridged).toEqual([IPC_CHANNELS.fileTreeRoots]);
  });

  it('keeps file-tree:directory for a browser that did not declare', async () => {
    const h = await browserDeclaring(COMPATIBLE);
    await invoked(h, IPC_CHANNELS.fileTreeDirectory);
    expect(h.bridged).toEqual([IPC_CHANNELS.fileTreeDirectory]);
  });
});

/** A controller one protocol ahead of the host: the host is the older one. */
const NEW_CONTROLLER = {
  protocolVersion: REMOTE_PROTOCOL_VERSION + 1,
  appVersion: '1.4.0',
};

interface ControllerFixture {
  deviceId: string;
  connection: RemoteHostConnection;
  /**
   * Holds the host through the main window's windowless connections with the
   * one-window policy (CAN-7770), on the same host and connect as
   * `connection`, recording every event they report.
   */
  holdWindowless: () => {
    connections: PairedComputerConnections;
    deviceId: string;
    events: PairedComputerEvent[];
    /** The update phase each state event carried, as a listener reads it. */
    phases: (RemoteHostUpdateStatus['phase'] | null)[];
  };
  setSnapshot: (next: Partial<DesktopUpdateSnapshot>) => void;
  setAllowed: (allowed: boolean) => void;
  /** Turns the switch off without the host's stream reporting it yet. */
  refuseWritesQuietly: () => void;
  installs: string[];
  /** Sessions the host answered, in order. */
  sessions: RemoteHostSession[];
  /** Times the window would reload after a new session. */
  reconnects: { count: number };
  /**
   * The connection drops; the host keeps running. With `offline`, it can't
   * be reached again until `comeBack` is called.
   */
  dropSession: (options?: { offline: boolean }) => { comeBack: () => void };
  /**
   * The host goes away to install; it answers again, on `version`, once
   * `comeBack` is called.
   */
  restartHost: (version: typeof HOST_VERSION) => { comeBack: () => void };
  /** The version the host's next hello reports, without a restart. */
  setHostVersion: (version: typeof HOST_VERSION) => void;
  /** Shared-container handler calls the host ran (CAN-8398 2a). */
  shareCalls: SharedContainerCall[];
  /** Channels the host's bridge was asked to run. */
  bridgeCalls: string[];
  /**
   * The relay toward this computer. `hold` keeps the host's frames from
   * arriving; `outage` drops this computer's relay connection, losing what
   * was held, until the returned `restore`, when the session resumes.
   */
  relay: {
    hold: () => void;
    held: () => number;
    outage: () => { restore: () => void };
  };
  close: () => Promise<void>;
}

/**
 * A real controller connection to a host that serves `core.update` over
 * real handshaken sessions, one per connect, so the host can restart.
 */
async function controllerFixture(
  options: {
    controller?: typeof HOST_VERSION;
    invoke?: HostBridge['invoke'];
    hostPlatform?: 'darwin' | 'win32';
    serveCore?: boolean;
    minIntervalMs?: number;
    /** The host's version until it restarts; the current protocol if absent. */
    hostVersion?: typeof HOST_VERSION;
    /** How long the host takes on a hello before it reads its clock. */
    helloDelayMs?: number;
    /** The host's clocks, which the test moves; the real ones if absent. */
    hostClock?: HostClocks;
    /** Wraps the host's core access, as an older host would answer. */
    wrapCore?: (core: RemoteCoreAccess) => RemoteCoreAccess;
  } = {},
): Promise<ControllerFixture> {
  let snapshot: DesktopUpdateSnapshot = {
    phase: 'idle',
    currentVersion: '1.3.0',
    displayVersion: '1.3.0',
    availableVersion: null,
    availableDisplayVersion: null,
    progressPercent: null,
    message: null,
    restartPending: false,
    targeted: false,
  };
  const listeners = new Set<() => void>();
  const policyListeners = new Set<() => void>();
  const installs: string[] = [];
  const allow = { value: true };
  const setSnapshot = (next: Partial<DesktopUpdateSnapshot>): void => {
    snapshot = { ...snapshot, ...next };
    for (const listener of [...listeners]) listener();
  };
  const host: CoreUpdateHost = {
    releaseFlavor: 'stable',
    support: () => ({ supported: true }),
    snapshot: () => snapshot,
    blockers: () => ({ activeChatWork: true, windowBusy: false }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    check: () => {
      installs.push('check');
      setSnapshot({
        phase: 'available',
        availableVersion: '1.4.0',
        availableDisplayVersion: '1.4.0',
      });
      return Promise.resolve();
    },
    startDownload: () => {
      installs.push('download');
      setSnapshot({ phase: 'downloading', progressPercent: 40 });
      setTimeout(() => setSnapshot({ phase: 'downloaded' }), 5);
      return Promise.resolve();
    },
    installNow: () => {
      installs.push('now');
      return Promise.resolve();
    },
    scheduleRestart: () => {
      installs.push('when_idle');
      setSnapshot({ restartPending: true });
    },
    cancelScheduledRestart: () => setSnapshot({ restartPending: false }),
  };
  // Each run of the host has its own core.update handlers and stream epoch.
  const runs: Array<ReturnType<typeof createCanopyDispatcher>> = [];
  const shareCalls: SharedContainerCall[] = [];
  const startRun = (): ReturnType<typeof createCanopyDispatcher> => {
    const run = sharedContainerDispatcher(
      createCoreUpdateHandlers(host, {
        epoch: `host-epoch-${runs.length + 1}`,
        remote: {
          allowed: (): boolean => allow.value,
          nameOf: () => 'Laptop',
          minIntervalMs: options.minIntervalMs ?? 0,
          subscribe: (listener) => {
            policyListeners.add(listener);
            return (): void => {
              policyListeners.delete(listener);
            };
          },
        },
      }),
      shareCalls,
    );
    runs.push(run);
    return run;
  };
  let dispatcher = startRun();

  const hub = new InMemoryRelayHub();
  const laptop = createTestDevice(hub, 'Laptop');
  const studio = createTestDevice(hub, 'Studio');
  await flushRelay();
  let hostVersion = options.hostVersion ?? HOST_VERSION;
  let offline = false;
  const sessions: RemoteHostSession[] = [];
  const wrapCore = options.wrapCore ?? ((access): RemoteCoreAccess => access);
  const core =
    options.serveCore === false
      ? undefined
      : wrapCore(createRemoteCoreAccess(() => dispatcher));
  const bridgeCalls: string[] = [];
  const reconnects = { count: 0 };
  const bridge: HostBridge = {
    getChatInterest: () => undefined,
    window: null,
    invoke: (channel, args) => {
      bridgeCalls.push(channel);
      return options.invoke?.(channel, args) ?? Promise.resolve(null);
    },
    post: () => undefined,
    onPush: () => () => undefined,
    onClosed: () => () => undefined,
    destroy: () => undefined,
  };
  const connect = async (): Promise<SecureSession> => {
    if (offline) throw new Error('Studio is offline.');
    const { initiator, responder } = await openControlSession(laptop, studio);
    sessions.push(
      new RemoteHostSession({
        session: responder,
        kind: 'desktop',
        attributedDeviceId: responder.peerDeviceId,
        // A compatible session starts its bridge at once.
        createBridge: (): Promise<HostBridge> => Promise.resolve(bridge),
        mainWindowPushes: {
          subscribe: (): (() => void) => (): void => undefined,
        },
        uploads: new RemoteUploadStore(
          join(tmpdir(), 'remote-updates-uploads'),
        ),
        readFile: (): Promise<never> =>
          Promise.reject(new Error('no reads in this test')),
        disposition: (): 'tunnel' => 'tunnel',
        isAuthorized: (): boolean => true,
        version: hostVersion,
        hello: (): { name: string; platform: 'darwin' | 'win32' } => {
          // Spent before the host reads its clock for the reply.
          const until = performance.now() + (options.helloDelayMs ?? 0);
          while (performance.now() < until);
          return {
            name: 'Studio',
            platform: options.hostPlatform ?? 'darwin',
          };
        },
        onClose: (): void => undefined,
        ...(core ? { core } : {}),
        ...(options.hostClock ? { clock: options.hostClock } : {}),
      }),
    );
    return initiator;
  };
  const controllerVersion = options.controller ?? NEW_CONTROLLER;
  const controllerRelease = {
    flavor: 'stable' as const,
    displayVersion: '1.4.0',
  };
  const windowless: PairedComputerConnections[] = [];
  const connection = new RemoteHostConnection({
    version: controllerVersion,
    release: controllerRelease,
    connect,
    onPush: (): void => undefined,
    onDialogOpen: (): Promise<never> => Promise.reject(new Error('unused')),
    onAppAdvisorWindow: (): Promise<never> =>
      Promise.reject(new Error('unused')),
    onStatusChange: (): void => undefined,
    onReconnected: (): void => {
      reconnects.count += 1;
    },
    minRetryDelayMs: 1,
    maxRetryDelayMs: 5,
  });
  return {
    deviceId: studio.identity.deviceId,
    connection,
    shareCalls,
    bridgeCalls,
    holdWindowless: () => {
      const connections = new PairedComputerConnections({
        policy: createOneWindowSessionPolicy(controllerVersion),
        version: controllerVersion,
        release: controllerRelease,
        connect,
        minRetryDelayMs: 1,
        maxRetryDelayMs: 5,
      });
      windowless.push(connections);
      const events: PairedComputerEvent[] = [];
      const phases: (RemoteHostUpdateStatus['phase'] | null)[] = [];
      const deviceId = studio.identity.deviceId;
      connections.addListener((event) => {
        events.push(event);
        if (event.type !== 'state') return;
        const current = connections.connectionState(event.deviceId);
        phases.push(
          current?.status === 'needs-update'
            ? (current.update?.phase ?? null)
            : null,
        );
      });
      connections.hold({ deviceId, publicKey: studio.identity.publicKey });
      return { connections, deviceId, events, phases };
    },
    setSnapshot,
    setAllowed: (allowed) => {
      allow.value = allowed;
      for (const listener of [...policyListeners]) listener();
    },
    refuseWritesQuietly: () => {
      allow.value = false;
    },
    installs,
    sessions,
    reconnects,
    dropSession: (dropOptions) => {
      if (dropOptions?.offline) offline = true;
      sessions.at(-1)?.rpc.close('closed');
      return {
        comeBack: (): void => {
          offline = false;
        },
      };
    },
    setHostVersion: (version) => {
      hostVersion = version;
    },
    relay: {
      hold: () => hub.hold(laptop.identity.deviceId),
      held: () => hub.heldCount(laptop.identity.deviceId),
      outage: () => {
        laptop.endpoint.dropConnection();
        hub.release(laptop.identity.deviceId);
        return {
          restore: (): void =>
            laptop.endpoint.restoreConnection([studio.endpoint]),
        };
      },
    },
    restartHost: (version) => {
      offline = true;
      sessions.at(-1)?.rpc.close('closed');
      dispatcher = startRun();
      // A fresh process: nothing checked, nothing pending.
      setSnapshot({
        phase: 'idle',
        availableVersion: null,
        availableDisplayVersion: null,
        progressPercent: null,
        restartPending: false,
      });
      return {
        comeBack: (): void => {
          hostVersion = version;
          offline = false;
        },
      };
    },
    close: async () => {
      connection.release();
      for (const connections of windowless) connections.closeAll();
      for (const session of sessions) session.rpc.close('closed');
      for (const run of runs) await run.shutdown();
    },
  };
}

async function waitUntil(check: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (check()) return;
    await flushRelay(5);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`Timed out waiting until ${what}.`);
}

describe('updating an older host from the controller (slice 3)', () => {
  let fixture: ControllerFixture | null = null;
  afterEach(async () => {
    await fixture?.close();
    fixture = null;
  });

  it('keeps the session for updates, updates the host and reconnects once it restarts', async () => {
    // Rate-limited between steps: the controller waits as the host says.
    fixture = await controllerFixture({ minIntervalMs: 20 });
    const { connection, installs } = fixture;

    connection.keepConnected();
    await waitUntil(() => connection.update?.phase === 'ready', 'ready');
    expect(connection.update).toMatchObject({
      target: 'host',
      hostVersion: '1.3.0',
      localVersion: '1.4.0',
      hostFlavor: 'stable',
    });
    expect(connection.ended).toBe(false);
    // Nothing but the host's updates goes over the kept session.
    await expect(connection.invoke('update:get-state', [])).rejects.toThrow(
      'Update Studio to connect.',
    );
    expect(fixture.sessions).toHaveLength(1);

    await connection.updateHost('update');
    await waitUntil(() => connection.update?.phase === 'waiting', 'waiting');
    expect(installs).toEqual(['check', 'download', 'when_idle']);
    expect(connection.update).toMatchObject({
      waitingForChats: true,
      canCancel: true,
      requestedBy: null,
    });

    const restart = fixture.restartHost(HOST_VERSION);
    await waitUntil(
      () => connection.update?.phase === 'restarting',
      'restarting',
    );
    restart.comeBack();
    await waitUntil(() => connection.update?.phase === 'ready', 'came back');
    // Back on the same version: the install did not take.
    expect(connection.update?.reason).toBe('restarted-without-updating');

    await connection.updateHost('update');
    await waitUntil(() => connection.update?.phase === 'waiting', 'waiting');
    const updated = fixture.restartHost(NEW_CONTROLLER);
    await waitUntil(
      () => connection.update?.phase === 'restarting',
      'restarting',
    );
    updated.comeBack();
    await waitUntil(() => connection.status === 'connected', 'connected');
    expect(connection.update).toBeNull();
    expect(connection.ended).toBe(false);
    // The window that could not load reloads now.
    expect(fixture.reconnects.count).toBe(1);
  });

  it('updates a computer the main window holds below the one-window floor, and connects once it is back (CAN-7770)', async () => {
    fixture = await controllerFixture({
      hostVersion: {
        protocolVersion: DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION - 1,
        appVersion: '1.3.0',
      },
    });
    const { installs } = fixture;
    const { connections, deviceId, events, phases } = fixture.holdWindowless();
    const state = (): ReturnType<typeof connections.connectionState> =>
      connections.connectionState(deviceId);
    const update = (): RemoteHostUpdateStatus | null => {
      const current = state();
      return current?.status === 'needs-update' ? current.update : null;
    };
    await waitUntil(() => update()?.phase === 'ready', 'ready');
    expect(update()).toMatchObject({
      target: 'host',
      hostVersion: '1.3.0',
      localVersion: '1.4.0',
    });
    // Nothing but its update goes to it.
    await expect(
      connections.invoke(deviceId, 'chat:get-state', []),
    ).rejects.toThrow();

    phases.length = 0;
    await connections.updateComputer(deviceId, 'update');
    await waitUntil(() => update()?.phase === 'waiting', 'waiting');
    expect(installs).toEqual(['check', 'download', 'when_idle']);

    const updated = fixture.restartHost(NEW_CONTROLLER);
    await waitUntil(() => update()?.phase === 'restarting', 'restarting');
    updated.comeBack();
    await waitUntil(() => state()?.status === 'connected', 'connected');
    // Each step reached the window's listener as a state change, in order,
    // then the connected state (no update) once it was back.
    const steps = new Set(['checking', 'downloading', 'waiting', 'restarting']);
    const seen = phases
      .filter((phase) => phase === null || steps.has(phase))
      .filter((phase, index, all) => index === 0 || all[index - 1] !== phase);
    expect(seen).toEqual([
      'checking',
      'downloading',
      'waiting',
      'restarting',
      null,
    ]);
    // The sidebar reads the computer's tasks again.
    expect(events).toContainEqual({ type: 'reconnected', deviceId });
  });

  it('sends no update step for a window that let go of the computer, though the connection stays (CAN-7770)', async () => {
    fixture = await controllerFixture({
      hostVersion: {
        protocolVersion: DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION - 1,
        appVersion: '1.3.0',
      },
    });
    const { installs } = fixture;
    const { connections, deviceId } = fixture.holdWindowless();
    const update = (): RemoteHostUpdateStatus | null => {
      const current = connections.connectionState(deviceId);
      return current?.status === 'needs-update' ? current.update : null;
    };
    await waitUntil(() => update()?.phase === 'ready', 'ready');
    // The window lets go after the check is sent: the download that would
    // follow isn't, and the step leaves no failure behind for other windows.
    let held = true;
    await connections.updateComputer(deviceId, 'update', () => {
      const now = held;
      held = false;
      return now;
    });
    await waitUntil(
      () => installs.length === 1 && update()?.phase === 'ready',
      'the step stopped',
    );
    expect(installs).toEqual(['check']);
    expect(update()?.detail).toBeNull();
    // Nothing is sent once it no longer holds the computer.
    await expect(
      connections.updateComputer(deviceId, 'restart-now', () => false),
    ).rejects.toThrow();
    expect(installs).toEqual(['check']);
  });

  it('gives the main window a Windows computer below the floor to update there, and reads it again on Reconnect (CAN-7770)', async () => {
    fixture = await controllerFixture({
      hostPlatform: 'win32',
      hostVersion: {
        protocolVersion: DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION - 1,
        appVersion: '1.3.0',
      },
    });
    const { connections, deviceId } = fixture.holdWindowless();
    const update = (): RemoteHostUpdateStatus | null => {
      const current = connections.connectionState(deviceId);
      return current?.status === 'needs-update' ? current.update : null;
    };
    await waitUntil(() => update() !== null, 'needs an update');
    expect(update()).toMatchObject({
      target: 'host',
      phase: 'unavailable',
      reason: 'windows-host',
    });
    // No update runs on it from here.
    await expect(
      connections.updateComputer(deviceId, 'update'),
    ).rejects.toThrow("The other computer isn't waiting for an update.");
    expect(fixture.installs).toEqual([]);

    // Reconnect asks it again, on a new session, and it says the same from
    // its new hello. Until it answers, its last status stays, so the
    // window's notice does too.
    fixture.setHostVersion({
      protocolVersion: DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION - 1,
      appVersion: '1.3.1',
    });
    await connections.updateComputer(deviceId, 'reconnect');
    expect(update()).toMatchObject({
      reason: 'windows-host',
      hostVersion: '1.3.0',
    });
    await waitUntil(() => update()?.hostVersion === '1.3.1', 'its new hello');
    expect(update()).toMatchObject({
      phase: 'unavailable',
      reason: 'windows-host',
    });
    expect(fixture.installs).toEqual([]);

    // A computer nothing holds is refused.
    connections.closeAll();
    await expect(
      connections.updateComputer(deviceId, 'update'),
    ).rejects.toThrow('This computer is not connected to that computer.');
  });

  it('keeps a waiting restart through a dropped connection', async () => {
    fixture = await controllerFixture();
    const { connection, installs } = fixture;
    connection.keepConnected();
    await waitUntil(() => connection.update?.phase === 'ready', 'ready');
    await connection.updateHost('update');
    await waitUntil(() => connection.update?.phase === 'waiting', 'waiting');

    fixture.dropSession();
    await waitUntil(() => fixture?.sessions.length === 2, 'reconnected');
    await waitUntil(() => connection.update?.phase === 'waiting', 'waiting');
    // The same run answered: nothing restarted, and the restart is still ours.
    expect(connection.update).toMatchObject({ reason: null, canCancel: true });
    expect(installs).toEqual(['check', 'download', 'when_idle']);
  });

  it('withdraws its own restart, and says when someone at the host did', async () => {
    fixture = await controllerFixture();
    const { connection, setSnapshot } = fixture;
    connection.keepConnected();
    await waitUntil(() => connection.update?.phase === 'ready', 'ready');

    await connection.updateHost('update');
    await waitUntil(() => connection.update?.phase === 'waiting', 'waiting');
    await connection.updateHost('cancel');
    await waitUntil(() => connection.update?.phase === 'ready', 'cancelled');
    expect(connection.update?.reason).toBeNull();

    await connection.updateHost('update');
    await waitUntil(() => connection.update?.phase === 'waiting', 'waiting');
    // The person at the host withdraws it there.
    setSnapshot({ restartPending: false });
    await waitUntil(() => connection.update?.phase === 'ready', 'withdrawn');
    expect(connection.update?.reason).toBe('cancelled-at-host');
  });

  it('never claims a restart someone else asked for', async () => {
    fixture = await controllerFixture();
    const { connection, setSnapshot, installs } = fixture;
    connection.keepConnected();
    await waitUntil(() => connection.update?.phase === 'ready', 'ready');
    // The person at the host already downloaded and scheduled the restart.
    setSnapshot({
      phase: 'downloaded',
      availableVersion: '1.4.0',
      availableDisplayVersion: '1.4.0',
      restartPending: true,
    });
    await waitUntil(() => connection.update?.phase === 'waiting', 'waiting');
    await connection.updateHost('update');
    await waitUntil(() => installs.length === 0, 'joined');
    expect(connection.update).toMatchObject({
      phase: 'waiting',
      canCancel: false,
    });
    await expect(connection.updateHost('cancel')).rejects.toThrow(
      "This computer didn't ask for the other computer's restart",
    );
  });

  it('drops a rate-limited restart request when the host withdraws one meanwhile', async () => {
    fixture = await controllerFixture({ minIntervalMs: 300 });
    const { connection, setSnapshot, installs } = fixture;
    setSnapshot({
      phase: 'downloaded',
      availableVersion: '1.4.0',
      availableDisplayVersion: '1.4.0',
    });
    connection.keepConnected();
    await waitUntil(() => connection.update?.phase === 'ready', 'ready');
    await connection.updateHost('update');
    await waitUntil(() => connection.update?.phase === 'waiting', 'waiting');
    await connection.updateHost('cancel');
    await waitUntil(() => connection.update?.phase === 'ready', 'cancelled');
    expect(installs).toEqual(['when_idle']);

    // Inside the host's rate limit: the next apply waits out its delay.
    await connection.updateHost('update');
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Meanwhile someone at the host schedules a restart and withdraws it.
    setSnapshot({ restartPending: true });
    await waitUntil(() => connection.update?.phase === 'waiting', 'theirs');
    setSnapshot({ restartPending: false });
    await waitUntil(
      () => connection.update?.reason === 'cancelled-at-host',
      'withdrawn',
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
    // The waiting request was never sent: their cancel stands.
    expect(installs).toEqual(['when_idle']);
    expect(connection.update?.phase).toBe('ready');
  });

  it('names a version someone at the host picked, from this side', async () => {
    fixture = await controllerFixture();
    const { connection, setSnapshot, installs } = fixture;
    setSnapshot({ targeted: true });
    connection.keepConnected();
    await waitUntil(() => connection.update?.phase === 'ready', 'ready');
    await connection.updateHost('update');
    await waitUntil(() => connection.update?.phase === 'failed', 'refused');
    expect(connection.update?.reason).toBe('targeted-update-pending');
    expect(installs).toEqual([]);
  });

  it('shows the connection coming back when it drops with nothing pending', async () => {
    fixture = await controllerFixture();
    const { connection } = fixture;
    connection.keepConnected();
    await waitUntil(() => connection.update?.phase === 'ready', 'ready');
    const drop = fixture.dropSession({ offline: true });
    await waitUntil(
      () => connection.update?.phase === 'reconnecting',
      'reconnecting',
    );
    drop.comeBack();
    await waitUntil(() => connection.update?.phase === 'ready', 'back');
    expect(connection.update?.reason).toBeNull();
  });

  it('restarts the host now when asked, instead of waiting for its chats', async () => {
    fixture = await controllerFixture();
    const { connection, installs } = fixture;
    connection.keepConnected();
    await waitUntil(() => connection.update?.phase === 'ready', 'ready');
    await connection.updateHost('update');
    await waitUntil(() => connection.update?.phase === 'waiting', 'waiting');
    await connection.updateHost('restart-now');
    expect(installs.at(-1)).toBe('now');
    await waitUntil(
      () => connection.update?.phase === 'restarting',
      'restarting',
    );
  });

  it('says when the host does not allow updates from other computers', async () => {
    fixture = await controllerFixture();
    const { connection, setAllowed, installs } = fixture;
    setAllowed(false);
    connection.keepConnected();
    await waitUntil(
      () => connection.update?.phase === 'unavailable',
      'unavailable',
    );
    expect(connection.update?.reason).toBe('remote-updates-off');
    setAllowed(true);
    await waitUntil(() => connection.update?.phase === 'ready', 'allowed');
    expect(installs).toEqual([]);

    // A step refused while the switch is off clears once it is back on.
    fixture.refuseWritesQuietly();
    await connection.updateHost('update');
    await waitUntil(
      () => connection.update?.reason === 'remote-updates-off',
      'refused',
    );
    setAllowed(true);
    await waitUntil(() => connection.update?.phase === 'ready', 'on again');
    expect(installs).toEqual([]);
  });

  it('offers this computer’s own update when the controller is the older one', async () => {
    fixture = await controllerFixture({ controller: OLD_CONTROLLER });
    const { connection } = fixture;
    connection.keepConnected();
    await waitUntil(() => connection.ended, 'ended');
    expect(connection.update).toMatchObject({
      target: 'this-computer',
      phase: 'ready',
      hostVersion: '1.4.0',
    });
    // Nothing keeps the session: the host sees it close.
    await waitUntil(
      () => fixture?.sessions[0]?.rpc.isClosed === true,
      'the session closed',
    );
  });

  it('holds Windows hosts and hosts without update operations to the manual message', async () => {
    fixture = await controllerFixture({ hostPlatform: 'win32' });
    fixture.connection.keepConnected();
    await waitUntil(() => fixture?.connection.ended === true, 'ended');
    expect(fixture.connection.update).toMatchObject({
      target: 'host',
      phase: 'unavailable',
      reason: 'windows-host',
    });
    await fixture.close();

    fixture = await controllerFixture({ serveCore: false });
    fixture.connection.keepConnected();
    await waitUntil(() => fixture?.connection.ended === true, 'ended');
    expect(fixture.connection.update).toBeNull();
    expect(fixture.connection.error).toContain('Update Studio to connect.');
  });
});

describe("a paired window's call deadlines (CAN-8536)", () => {
  let fixture: ControllerFixture | null = null;
  afterEach(async () => {
    jest.restoreAllMocks();
    await fixture?.close();
    fixture = null;
  });

  const scope = { projectId: 'proj-1', worktreeId: 'wt-1' };
  const envelope = (command: Record<string, unknown>): unknown => ({
    schemaVersion: 1,
    commandId: 'command-1',
    ...scope,
    command,
  });

  it('waits 30 s for a write, 60 s for any other call, and keeps no deadline on a send', async () => {
    fixture = await controllerFixture();
    const { connections, deviceId } = fixture.holdWindowless();
    await waitUntil(
      () => connections.connectionState(deviceId)?.status === 'connected',
      'connected',
    );
    const request = jest.spyOn(RpcPeer.prototype, 'request');
    const deadlineOf = async (
      channel: string,
      args: unknown[],
    ): Promise<number | null | undefined> => {
      request.mockClear();
      await connections.invoke(deviceId, channel, args);
      const sent = request.mock.calls.find(
        ([method]) => method === REMOTE_METHODS.invoke,
      );
      if (sent === undefined) throw new Error(`${channel} never went out`);
      return sent[2]?.timeoutMs;
    };

    expect(
      await deadlineOf('chat:command', [
        envelope({
          type: 'chat.mark_read',
          chatId: 'chat-1',
          attentionVersion: 1,
          transcriptRevision: 1,
        }),
      ]),
    ).toBe(30_000);
    expect(
      await deadlineOf('chat:cancel', [
        { ...scope, chatId: 'chat-1', expectedUserMessageId: 'user-1' },
      ]),
    ).toBe(30_000);
    // Not on the write list: the default, never none.
    expect(await deadlineOf('chat:get-state', [scope])).toBe(60_000);
    // A send waits as long as it takes, until a timed-out send can wait to
    // be confirmed rather than invite a second one (CAN-8536 part 2).
    expect(
      await deadlineOf('chat:command', [
        envelope({
          type: 'chat.send_message',
          chatId: 'chat-1',
          userMessageId: 'user-2',
          text: 'hello',
        }),
      ]),
    ).toBeNull();
  });

  // A paired spawn carries when its controller stops waiting, on the host's
  // session clock (CAN-9276); the host refuses it before dispatch once that
  // has passed.
  describe("a paired spawn's expiry (CAN-9276)", () => {
    const spawn = { ...scope, cols: 80, rows: 24 };
    const connected = async (
      options: Parameters<typeof controllerFixture>[0] = {},
    ): Promise<ReturnType<ControllerFixture['holdWindowless']>> => {
      fixture = await controllerFixture(options);
      const held = fixture.holdWindowless();
      await waitUntil(
        () =>
          held.connections.connectionState(held.deviceId)?.status ===
          'connected',
        'connected',
      );
      return held;
    };
    /** The invoke sent while `act` ran, and the session it went on. */
    const sentDuring = async (
      act: () => Promise<unknown>,
    ): Promise<{ params: Record<string, unknown>; rpc: RpcPeer }> => {
      const request = jest.spyOn(RpcPeer.prototype, 'request');
      try {
        await act();
        const index = request.mock.calls.findIndex(
          ([method]) => method === REMOTE_METHODS.invoke,
        );
        if (index < 0) throw new Error('never went out');
        return {
          params: request.mock.calls[index][1] as Record<string, unknown>,
          rpc: request.mock.contexts[index] as RpcPeer,
        };
      } finally {
        request.mockRestore();
      }
    };

    it('stamps a spawn, and only a spawn, and none to a host without a session clock', async () => {
      let held = await connected();
      const stamped = await sentDuring(() =>
        held.connections.invoke(held.deviceId, 'terminal:task-spawn', [spawn]),
      );
      expect(stamped.params.expiry).toEqual({
        generation: 1,
        at: expect.any(Number) as number,
      });
      // Any other call keeps only this computer's deadline, so a write the
      // relay held through an outage still runs when it resumes.
      const read = await sentDuring(() =>
        held.connections.invoke(held.deviceId, 'chat:get-state', [scope]),
      );
      expect(read.params.expiry).toBeUndefined();
      await fixture?.close();
      // A host without one, as an older host: nothing is sent.
      held = await connected({ serveCore: false });
      const older = await sentDuring(() =>
        held.connections.invoke(held.deviceId, 'terminal:task-spawn', [spawn]),
      );
      expect(older.params.expiry).toBeUndefined();
    });

    it("errs early, never late: the base is timed from when the host's reading arrived", async () => {
      // The host spends 300 ms on the hello before it reads its clock.
      const held = await connected({ helloDelayMs: 300 });
      const sentAt = performance.now();
      const { params, rpc } = await sentDuring(() =>
        held.connections.invoke(held.deviceId, 'terminal:task-spawn', [spawn]),
      );
      const readAt = performance.now();
      const now: unknown = await rpc.request(REMOTE_METHODS.sessionClock, {});
      const { reading } = now as { reading: number };
      const expiry = params.expiry as { at: number };
      // The host's clock when this computer stops waiting, 60 s after the
      // send: the expiry may come before it, never after.
      expect(expiry.at).toBeLessThanOrEqual(
        reading - (readAt - sentAt) + 60_000 + 50,
      );
    });

    it("sends none on a base this computer's sleep made stale", async () => {
      const held = await connected();
      // The wall clock moves on 10 s the monotonic clock never saw.
      const slept = jest
        .spyOn(Date, 'now')
        .mockReturnValue(Date.now() + 10_000);
      try {
        const { params } = await sentDuring(() =>
          held.connections.invoke(held.deviceId, 'terminal:task-spawn', [
            spawn,
          ]),
        );
        expect(params.expiry).toBeUndefined();
      } finally {
        slept.mockRestore();
      }
    });

    // A session.clock reply the relay held through an outage was read
    // before it (CAN-9335).
    describe('across a relay outage during a clock read', () => {
      /**
       * Starts a clock read whose reply the relay holds, runs `during` while
       * it is pending, then drops the relay while the host's clock moves on
       * 70 s, past a spawn's 60 s, and resumes the session.
       */
      const outageDuringRead = async (
        during: (held: Awaited<ReturnType<typeof connected>>) => unknown = () =>
          undefined,
      ): Promise<Awaited<ReturnType<typeof connected>>> => {
        const time = { wall: 1_000_000, monotonic: 5_000, resumes: 0 };
        const held = await connected({
          hostClock: {
            wall: () => time.wall,
            monotonic: () => time.monotonic,
            resumes: () => time.resumes,
          },
        });
        const outage = fixture as ControllerFixture;
        outage.relay.hold();
        // A base this computer's sleep made stale starts a read; the spawn
        // goes out without an expiry.
        const request = jest.spyOn(RpcPeer.prototype, 'request');
        const slept = jest
          .spyOn(Date, 'now')
          .mockReturnValue(Date.now() + 10_000);
        void held.connections
          .invoke(held.deviceId, 'terminal:task-spawn', [spawn])
          .catch(() => undefined);
        await waitUntil(
          () =>
            request.mock.calls.some(
              ([method]) => method === REMOTE_METHODS.sessionClock,
            ),
          'the clock read went out',
        );
        slept.mockRestore();
        request.mockRestore();
        await during(held);
        // The host answers; its replies wait at the relay.
        await waitUntil(() => outage.relay.held() >= 2, 'the host answered');
        const { restore } = outage.relay.outage();
        await waitUntil(
          () =>
            held.connections.connectionState(held.deviceId)?.status !==
            'connected',
          'suspended',
        );
        time.wall += 70_000;
        time.monotonic += 70_000;
        restore();
        await waitUntil(
          () =>
            held.connections.connectionState(held.deviceId)?.status ===
            'connected',
          'resumed',
        );
        return held;
      };

      it('reads the clock again, so a spawn after the resume is stamped on the host clock as it is now', async () => {
        const held = await outageDuringRead();
        const outcome = await held.connections
          .invoke(held.deviceId, 'terminal:task-spawn', [spawn])
          .then(
            () => 'ran',
            (error: unknown) => String(error),
          );
        expect(outcome).toBe('ran');
      });

      it('refuses a spawn whose wait on the read spanned the suspension', async () => {
        let waited: Promise<unknown> = Promise.resolve();
        await outageDuringRead((held) => {
          waited = held.connections
            .invoke(held.deviceId, 'terminal:task-spawn', [spawn])
            .then(
              () => 'ran',
              (error: unknown) => String(error),
            );
        });
        // Refused here, before it went out, not by the host on a stale clock.
        expect(await waited).toContain('is resuming');
      });
    });

    it('refuses a spawn sent while its session is suspended, as before, and waits on no clock read for other calls', async () => {
      const held = await connected();
      const settled = jest.spyOn(
        RemoteHostConnection.prototype,
        'clockSettled',
      );
      const request = jest.spyOn(RpcPeer.prototype, 'request');
      const sentInvoke = (): boolean =>
        request.mock.calls.some(([method]) => method === REMOTE_METHODS.invoke);
      try {
        await held.connections.invoke(held.deviceId, 'chat:get-state', [scope]);
        expect(settled).not.toHaveBeenCalled();
        request.mockClear();
        // A clock read is under way when each spawn is made (each replaces the
        // last, so the second spawn never sees the first, already-finished read).
        let finish: () => void = () => undefined;
        const pendingRead = (): void => {
          settled.mockReturnValue(
            new Promise<void>((resolve) => {
              finish = resolve;
            }),
          );
        };
        const spawnNow = (): Promise<string> =>
          held.connections
            .invoke(held.deviceId, 'terminal:task-spawn', [spawn])
            .then(
              () => 'sent',
              () => 'refused',
            );

        // Made while suspended: refused at once, without waiting on the read,
        // even though the session resumes as the read finishes.
        pendingRead();
        let status = jest
          .spyOn(RemoteHostConnection.prototype, 'status', 'get')
          .mockReturnValue('connecting');
        let answered = false;
        const whileSuspended = spawnNow().finally(() => {
          answered = true;
        });
        await waitUntil(
          () => answered || settled.mock.calls.length > 0,
          'the spawn checked its session or waited on the read',
        );
        status.mockRestore();
        finish();
        expect(await whileSuspended).toBe('refused');
        expect(settled).not.toHaveBeenCalled();

        // Suspended while it waited on the read: refused once it settles.
        pendingRead();
        const waited = spawnNow();
        await waitUntil(
          () => settled.mock.calls.length > 0,
          'waiting on the read',
        );
        status = jest
          .spyOn(RemoteHostConnection.prototype, 'status', 'get')
          .mockReturnValue('connecting');
        finish();
        expect(await waited).toBe('refused');
        status.mockRestore();
        expect(sentInvoke()).toBe(false);
      } finally {
        request.mockRestore();
        settled.mockRestore();
      }
    });
  });

  it("names a paired call its computer didn't answer in time, and only a paired call", () => {
    const timedOut = new RpcRemoteError(
      'The other computer took too long to answer.',
      'timeout',
    );
    const codeOf = (channel: string): unknown =>
      (
        JSON.parse(toIpcRejection(channel, timedOut).message) as {
          appError?: { code?: string };
        }
      ).appError?.code;
    expect(codeOf(IPC_CHANNELS.remoteControlComputerInvoke)).toBe(
      'external.remote_request_timed_out',
    );
    expect(codeOf(IPC_CHANNELS.chatGetState)).not.toBe(
      'external.remote_request_timed_out',
    );
  });
});

describe("a paired window's shared-container calls from the controller (CAN-8398 2a)", () => {
  let fixture: ControllerFixture | null = null;
  afterEach(async () => {
    jest.restoreAllMocks();
    await fixture?.close();
    fixture = null;
  });

  const WORKTREE = { projectId: 'proj-1', worktreeId: 'wt-1' };
  const PREVIEW_REQUEST = [{ ...WORKTREE, containerType: 'CODE_WORKTREE' }];
  const ClockStampSchema = z.object({ at: z.number(), generation: z.number() });

  /** A host whose clocks the test moves. */
  function movingClock(): {
    clock: HostClocks;
    tick: (ms: number) => void;
    resume: () => void;
  } {
    const time = { wall: 1_000_000, monotonic: 5_000, resumes: 0 };
    return {
      clock: {
        wall: () => time.wall,
        monotonic: () => time.monotonic,
        resumes: () => time.resumes,
      },
      tick: (ms) => {
        time.wall += ms;
        time.monotonic += ms;
      },
      resume: () => {
        time.resumes += 1;
      },
    };
  }

  it('sends a call the host serves over core only, never also on the bridge', async () => {
    fixture = await controllerFixture({ controller: HOST_VERSION });
    expect(
      await fixture.connection.invoke(
        IPC_CHANNELS.sharedContainersPreview,
        PREVIEW_REQUEST,
      ),
    ).toEqual(SHARE_PREVIEW);
    // The channel answers the provenance itself, not its envelope.
    expect(
      await fixture.connection.invoke(
        IPC_CHANNELS.sharedContainersReadForkProvenance,
        [WORKTREE],
      ),
    ).toBeNull();
    expect(fixture.shareCalls.map((call) => call.operation)).toEqual([
      'core.publication.preview.get',
      'core.sharedContainer.forkProvenance.get',
    ]);
    expect(fixture.bridgeCalls).toEqual([]);
  });

  /** A host that lists the operations and refuses every one with `error`. */
  const refusing =
    (
      error: Extract<
        ReturnType<typeof CoreCallResultSchema.parse>,
        { ok: false }
      >['error'],
    ) =>
    (core: RemoteCoreAccess): RemoteCoreAccess => ({
      ...core,
      call: (controllerDeviceId, operation, version, params, context) =>
        operation.startsWith('core.update.')
          ? core.call(controllerDeviceId, operation, version, params, context)
          : Promise.resolve({ ok: false, error }),
    });

  it('falls back to the bridge on an older host that lists none of them', async () => {
    fixture = await controllerFixture({
      controller: HOST_VERSION,
      serveCore: false,
    });
    await fixture.connection.invoke(
      IPC_CHANNELS.sharedContainersPreview,
      PREVIEW_REQUEST,
    );
    expect(fixture.bridgeCalls).toEqual([IPC_CHANNELS.sharedContainersPreview]);
    expect(fixture.shareCalls).toEqual([]);
  });

  // A host that lists an operation serves it: its refusal (here, sharing
  // turned off) is the answer, never a reason to try the bridge. It reaches
  // the window as a channel's refusal does: the host's text and advice.
  it('gives the window the refusal of a host that lists them, never the bridge', async () => {
    fixture = await controllerFixture({
      controller: HOST_VERSION,
      wrapCore: refusing({
        kind: 'capability_unavailable',
        message: 'Shared containers are disabled.',
        retry: { kind: 'never' },
      }),
    });
    const refused = fixture.connection.invoke(
      IPC_CHANNELS.sharedContainersPreview,
      PREVIEW_REQUEST,
    );
    await expect(refused).rejects.toBeInstanceOf(RpcRemoteError);
    await expect(refused).rejects.toMatchObject({
      message: 'Shared containers are disabled.',
      code: undefined,
      operationFailure: {
        status: 'capability_unavailable',
        retry: { kind: 'never' },
      },
    });
    expect(fixture.bridgeCalls).toEqual([]);
  });

  // Advice the session can't carry (here, an older host's refusal with no
  // retry) is left out; the host's text still reaches the window.
  it('passes on a refusal without advice the session can carry', async () => {
    fixture = await controllerFixture({
      controller: HOST_VERSION,
      wrapCore: refusing({
        kind: 'host_specific',
        message: 'This computer refused the call.',
      }),
    });
    const refused = fixture.connection.invoke(
      IPC_CHANNELS.sharedContainersListAccepted,
      [],
    );
    await expect(refused).rejects.toBeInstanceOf(RpcRemoteError);
    await expect(refused).rejects.toMatchObject({
      message: 'This computer refused the call.',
      operationFailure: undefined,
    });
    expect(fixture.bridgeCalls).toEqual([]);
  });

  // A keyed save the handler ran past its deadline may have run: the host
  // says so with same_idempotency_key, as its dispatcher does for a keyed
  // write, and the window gets that advice to read the scope again. It is
  // never sent again, over core or on the channel.
  it('reports a call past its deadline with the host advice, never resent', async () => {
    fixture = await controllerFixture({
      controller: HOST_VERSION,
      wrapCore: refusing({
        kind: 'deadline_exceeded',
        message: 'The operation timed out.',
        retry: { kind: 'same_idempotency_key' },
      }),
    });
    const request = jest.spyOn(RpcPeer.prototype, 'request');
    const save = fixture.connection.invoke(
      IPC_CHANNELS.sharedContainersSaveFileScope,
      [{ ...WORKTREE, includedPaths: ['src'] }],
    );
    // The host's answer, not a `timeout`, which would say it never ran.
    await expect(save).rejects.toBeInstanceOf(RpcRemoteError);
    await expect(save).rejects.toMatchObject({
      message: 'The operation timed out.',
      code: undefined,
      operationFailure: {
        status: 'deadline_exceeded',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(
      request.mock.calls.filter(
        ([method]) => method === REMOTE_METHODS.coreCall,
      ),
    ).toHaveLength(1);
    expect(fixture.bridgeCalls).toEqual([]);
  });

  // CAN-8398 2b: so a host that lists the operations refuses their channels.
  it('declares in its hello that it sends them over core', async () => {
    const request = jest.spyOn(RpcPeer.prototype, 'request');
    fixture = await controllerFixture({ controller: HOST_VERSION });
    await fixture.connection.invoke(
      IPC_CHANNELS.sharedContainersListAccepted,
      [],
    );
    const hellos = request.mock.calls.filter(
      ([method]) => method === REMOTE_METHODS.hello,
    );
    expect(hellos.length).toBeGreaterThan(0);
    for (const [, params] of hellos)
      expect(params).toMatchObject({ coreCalls: true });
  });

  it('reads run status over its channel, even from a host that lists the others', async () => {
    fixture = await controllerFixture({ controller: HOST_VERSION });
    await fixture.connection.invoke(IPC_CHANNELS.sharedContainersRunStatus, [
      { containerId: 'box-1', revisionId: 'rev-1' },
    ]);
    expect(fixture.bridgeCalls).toEqual([
      IPC_CHANNELS.sharedContainersRunStatus,
    ]);
    expect(fixture.shareCalls).toEqual([]);
  });

  it('reads a stale clock again and resends once over core, never on the bridge', async () => {
    const host = movingClock();
    fixture = await controllerFixture({
      controller: HOST_VERSION,
      hostClock: host.clock,
    });
    await fixture.connection.invoke(
      IPC_CHANNELS.sharedContainersListAccepted,
      [],
    );
    // The host slept: its clock is on a new generation the controller's
    // stamp does not carry.
    host.resume();
    // The clock read takes 600 ms, which the resend's deadline must not get
    // back: one deadline covers the call.
    const connection = fixture.connection;
    const settle = connection.clockSettled.bind(connection);
    jest.spyOn(connection, 'clockSettled').mockImplementation(async () => {
      await settle();
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    const request = jest.spyOn(RpcPeer.prototype, 'request');
    expect(
      await fixture.connection.invoke(
        IPC_CHANNELS.sharedContainersListAccepted,
        [],
      ),
    ).toEqual(ACCEPTED);
    const stamps = request.mock.calls
      .filter(([method]) => method === REMOTE_METHODS.coreCall)
      .map(([, params]) =>
        z.object({ expiry: ClockStampSchema }).parse(params),
      );
    expect(stamps).toHaveLength(2);
    expect(stamps[1].expiry.at - stamps[0].expiry.at).toBeLessThan(300);
    expect(fixture.shareCalls).toHaveLength(2);
    expect(fixture.bridgeCalls).toEqual([]);
  });

  it('refuses a call that arrives late as retryable, never on the bridge', async () => {
    const host = movingClock();
    fixture = await controllerFixture({
      controller: HOST_VERSION,
      hostClock: host.clock,
    });
    await fixture.connection.invoke(
      IPC_CHANNELS.sharedContainersListAccepted,
      [],
    );
    // The host's clock runs past any budget before the call arrives, on the
    // same generation.
    host.tick(10 * 60_000);
    const late = fixture.connection.invoke(
      IPC_CHANNELS.sharedContainersPreview,
      PREVIEW_REQUEST,
    );
    await expect(late).rejects.toBeInstanceOf(RpcRemoteError);
    await expect(late).rejects.toMatchObject({ code: 'timeout' });
    expect(fixture.shareCalls.map((call) => call.operation)).toEqual([
      'core.sharedContainer.acceptance.list',
    ]);
    expect(fixture.bridgeCalls).toEqual([]);
  });

  it('gives up on a clock read that never answers once the deadline passes', async () => {
    const host = movingClock();
    fixture = await controllerFixture({
      controller: HOST_VERSION,
      hostClock: host.clock,
    });
    await fixture.connection.invoke(
      IPC_CHANNELS.sharedContainersListAccepted,
      [],
    );
    host.resume();
    // The host refuses the stale call but never answers the clock read, so
    // the controller has no fresh clock to stamp a resend with.
    const request: unknown = Reflect.get(RpcPeer.prototype, 'request');
    const isRequest = (value: unknown): value is RpcPeer['request'] =>
      typeof value === 'function';
    if (!isRequest(request)) throw new Error('RpcPeer has no request.');
    jest.spyOn(RpcPeer.prototype, 'request').mockImplementation(function (
      this: RpcPeer,
      method,
      params,
      options,
    ) {
      return method === REMOTE_METHODS.sessionClock
        ? new Promise<unknown>(() => undefined)
        : request.call(this, method, params, options);
    });
    const call = fixture.connection.invokeOnOpenSession(
      IPC_CHANNELS.sharedContainersListAccepted,
      [],
      300,
    );
    const outcome = await Promise.race([
      call.then(
        () => 'answered',
        (error: unknown) =>
          error instanceof RpcRemoteError ? error.code : 'other',
      ),
      new Promise((resolve) =>
        setTimeout(() => resolve('still waiting'), 2_000),
      ),
    ]);
    expect(outcome).toBe('timeout');
    expect(fixture.bridgeCalls).toEqual([]);
  });

  // A remote window's call passes no deadline of its own; the call's still
  // bounds the wait for the host, so a host that never answers can't hold it.
  it('bounds the wait for the host by the deadline when the window passes none', async () => {
    fixture = await controllerFixture({ controller: HOST_VERSION });
    const request = jest.spyOn(RpcPeer.prototype, 'request');
    await fixture.connection.invoke(
      IPC_CHANNELS.sharedContainersListAccepted,
      [],
    );
    const timeouts = request.mock.calls
      .filter(([method]) => method === REMOTE_METHODS.coreCall)
      .map(([, , options]) => options?.timeoutMs);
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]).toEqual(expect.any(Number));
    expect(timeouts[0]).toBeLessThanOrEqual(60_000);
  });
});

describe('installed package updates visible to the host and paired computer (CAN-6999)', () => {
  it.each([
    {
      outcome: 'notifies once',
      focused: false,
      preference: 'enabled',
      notices: 1,
    },
    {
      outcome: 'suppresses notifications when off',
      focused: false,
      preference: 'disabled',
      notices: 0,
    },
    {
      outcome: 'suppresses notifications when unreadable',
      focused: false,
      preference: 'unreadable',
      notices: 0,
    },
    {
      outcome: 'suppresses notifications while focused',
      focused: true,
      preference: 'enabled',
      notices: 0,
    },
  ])(
    '$outcome after the real package watcher publishes the installed update',
    async ({ focused, preference, notices }) => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      const root = mkdtempSync(join(tmpdir(), 'paired-installed-update-'));
      const previousAppImage = process.env.APPIMAGE;
      const previousAppDir = process.env.APPDIR;
      const previousFlavor: unknown = Reflect.get(
        globalThis,
        '__CANOPY_RELEASE_FLAVOR__',
      );
      delete process.env.APPIMAGE;
      delete process.env.APPDIR;

      Reflect.set(globalThis, '__CANOPY_RELEASE_FLAVOR__', 'stable');
      let updater: typeof Updater | undefined;
      let host: CoreUpdateHost | undefined;
      let session: Harness | undefined;
      let observed: InstalledPackage.InstalledPackageReadResult | undefined;
      let packageWatch: InstalledPackage.InstalledPackageWatch | undefined;
      const show = jest.fn(() => ({ shown: true }));
      const close = jest.fn();
      let generation = 0;
      const writeStatus = (version: string): void => {
        const next = join(root, 'status-new');
        writeFileSync(
          next,
          `Package: unstoppable-code-desktop\nStatus: install ok installed\nVersion: ${version}\n\n`,
        );
        const modified = new Date(1_800_000_000_000 + generation++ * 1000);
        utimesSync(next, modified, modified);
        renameSync(next, join(root, 'status'));
      };
      const drainUntil = async (predicate: () => boolean): Promise<void> => {
        let expired = false;
        const timeout = realTimeout(() => {
          expired = true;
        }, 2000);
        try {
          while (!predicate() && !expired) {
            await new Promise<void>(realImmediate);
            await jest.advanceTimersByTimeAsync(2000);
          }
        } finally {
          clearRealTimeout(timeout);
        }
        expect(predicate()).toBe(true);
        await Promise.resolve();
      };
      try {
        const execPath = join(root, 'installed-app');
        mkdirSync(join(root, 'info'));
        writeFileSync(
          join(root, 'info', 'unstoppable-code-desktop.list'),
          `${execPath}\n`,
        );
        writeStatus('1.22.0');
        jest.doMock('electron', () => {
          const electron = jest.requireActual<typeof Electron>('electron');
          return {
            ...electron,
            app: {
              ...electron.app,
              getVersion: (): string => '1.22.0',
              isPackaged: true,
            },
          };
        });
        jest.doMock('@canopy/brand/current', () => {
          const brand = jest.requireActual<typeof CurrentBrand>(
            '@canopy/brand/current',
          );
          return {
            ...brand,
            BRAND: {
              ...brand.BRAND,
              id: 'unstoppable-code',
              cliName: 'unstoppable-code',
            },
          };
        });
        jest.doMock('@canopy/core-platform', () => {
          const platform = jest.requireActual<typeof CorePlatform>(
            '@canopy/core-platform',
          );
          return {
            ...platform,
            hostPlatformOperatingSystem: (): ReturnType<
              typeof CorePlatform.hostPlatformOperatingSystem
            > => 'linux',
          };
        });
        jest.doMock('../../agents/session-manager', () => ({
          hasActiveChatWork: (): boolean => false,
          subscribeChatSessionActivity: (): (() => void) => () => undefined,
        }));
        jest.doMock('../../lib/github-auth', () => ({
          resolveGitHubToken: jest.fn(),
        }));
        jest.doMock('../../lib/preferences-store', () => ({
          readPreferencesFile: (): Promise<{
            automaticUpdateChecks: boolean;
            autoDownloadUpdates: boolean;
          }> =>
            Promise.resolve({
              automaticUpdateChecks: false,
              autoDownloadUpdates: false,
            }),
        }));

        jest.isolateModules(() => {
          const { BRAND } = jest.requireMock<typeof CurrentBrand>(
            '@canopy/brand/current',
          );
          const { getCanopyReleaseFlavor } = jest.requireActual<
            typeof AppIdentity
          >('../../lib/app-identity');
          const { linuxUpdateCopy } = jest.requireActual<
            typeof LinuxUpdateCopy
          >('@canopy/desktop-shared/lib/linux-update-copy');
          const { createInstalledUpdateNotifier } = jest.requireActual<
            typeof InstalledNotification
          >('../../updater/installed-update-notification');
          const notifier = createInstalledUpdateNotifier({
            isAppFocused: () => focused,
            isRelaunchReady: () =>
              updater?.isInstalledUpdateRelaunchReady() === true,
            readOsNotificationsEnabled: (): Promise<boolean> =>
              preference === 'unreadable'
                ? Promise.reject(new Error('preference authority unreadable'))
                : Promise.resolve(preference === 'enabled'),
            show,
            close,
            log: () => undefined,
            copy: linuxUpdateCopy(BRAND, getCanopyReleaseFlavor()).installed,
          });
          const backend = jest.requireActual<typeof InstalledPackage>(
            '../../updater/linux-installed-package',
          );
          const watch = backend.watchInstalledPackage;
          jest
            .spyOn(backend, 'watchInstalledPackage')
            .mockImplementation((options) => {
              packageWatch = watch({
                ...options,
                onReadinessChange: (result) => {
                  observed = result;
                  options.onReadinessChange?.(result);
                },
              });
              return packageWatch;
            });
          updater = jest.requireActual<typeof Updater>('../../updater');
          updater.startUpdater(() => null, undefined, {
            isWorkflowDirty: () => false,
            linuxRoots: { dpkgDir: root, execPath },
            installedUpdateNotifier: notifier,
          });
          host = jest
            .requireActual<typeof UpdateHost>('../../updater/core-update-host')
            .createDesktopCoreUpdateHost();
        });
        await drainUntil(() => observed === 'baseline');
        if (!packageWatch || !host)
          throw new Error('Installed update host did not start');
        await packageWatch.readNow();
        session = await harness(
          undefined,
          'desktop',
          undefined,
          0,
          undefined,
          host,
        );
        await session.controller.request(REMOTE_METHODS.hello, {
          version: OLD_CONTROLLER,
        });
        await session.controller.request(REMOTE_METHODS.coreSubscribe, {
          subscriptionKey: 'installed-update',
          operation: 'core.update.events',
          version: 1,
          params: {},
        });
        writeStatus('1.23.0');
        await jest.advanceTimersByTimeAsync(62_000);
        await drainUntil(() => observed === 'installed-changed');
        // Drain reads queued by both fs.watch and the stat poll before asserting readiness.
        await packageWatch.readNow();
        expect(updater?.isInstalledUpdateRelaunchReady()).toBe(true);
        expect(updater?.getUpdateState()).toMatchObject({
          phase: 'downloaded',
          info: { version: '1.23.0', installedByPackageManager: true },
        });
        expect(
          await call(session.controller, 'core.update.status.get', {}),
        ).toMatchObject({
          ok: true,
          result: {
            components: [{ component: 'desktop', availableVersion: '1.23.0' }],
          },
        });
        await flushRelay();
        expect(session.events.at(-1)).toMatchObject({
          subscriptionKey: 'installed-update',
          frame: {
            kind: 'item',
            item: { component: 'desktop', availableVersion: '1.23.0' },
          },
        });
        expect(show).toHaveBeenCalledTimes(notices);
        await jest.advanceTimersByTimeAsync(62_000);
        await packageWatch.readNow();
        expect(show).toHaveBeenCalledTimes(notices);
        updater?.stopUpdater();
        expect(close).toHaveBeenCalledTimes(notices);
      } finally {
        await session?.close();
        updater?.stopUpdater();
        await packageWatch?.readNow();
        jest.restoreAllMocks();
        jest.useRealTimers();
        for (const name of [
          'electron',
          '@canopy/brand/current',
          '@canopy/core-platform',
          '../../agents/session-manager',
          '../../lib/github-auth',
          '../../lib/preferences-store',
        ])
          jest.dontMock(name);
        if (previousFlavor === undefined)
          Reflect.deleteProperty(globalThis, '__CANOPY_RELEASE_FLAVOR__');
        else
          Reflect.set(globalThis, '__CANOPY_RELEASE_FLAVOR__', previousFlavor);
        if (previousAppImage === undefined) delete process.env.APPIMAGE;
        else process.env.APPIMAGE = previousAppImage;
        if (previousAppDir === undefined) delete process.env.APPDIR;
        else process.env.APPDIR = previousAppDir;
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

// CAN-4735: a build before v1.24.0 reads version 2 annotation files as empty
// and replaces them on its first write, so a targeted update never goes below
// it. internal-514 is the first internal build with v1.24.0's code.
const TargetVersionListSchema = z.object({
  items: z.array(z.object({ tag: z.string() })),
  nextCursor: z.string().nullable(),
});

describe('targeted updates below the support floor (CAN-4735)', () => {
  const FLOOR_REFUSAL =
    "Couldn't switch to internal-513. Versions before internal-514 can lose your file comments, so choose internal-514 or newer.";

  const UpdateApiSchema = z.object({
    update: z.object({
      checkForVersion: z.custom<
        NonNullable<CanopyApi['update']['checkForVersion']>
      >((value) => typeof value === 'function'),
      listVersions: z.custom<NonNullable<CanopyApi['update']['listVersions']>>(
        (value) => typeof value === 'function',
      ),
    }),
  });

  /**
   * Loads the real updater as an internal build on `platform` and runs
   * `run` with the window's real preload API over the real update IPC
   * handlers, a fake electron-updater and every GitHub request recorded.
   * The release list serves `releasePages` in order, linking each page to
   * the next; a `null` page fails with HTTP 503.
   */
  async function withInternalUpdater(
    platform: 'darwin' | 'linux',
    run: (context: {
      api: z.infer<typeof UpdateApiSchema>;
      invoked: string[];
      autoUpdater: {
        allowDowngrade: boolean;
        setFeedURL: jest.Mock;
      };
      requested: string[];
    }) => Promise<void>,
    releasePages: (string[] | null)[] = [
      ['internal-513', 'internal-514', 'internal-600'],
    ],
  ): Promise<void> {
    const previousFlavor: unknown = Reflect.get(
      globalThis,
      '__CANOPY_RELEASE_FLAVOR__',
    );
    Reflect.set(globalThis, '__CANOPY_RELEASE_FLAVOR__', 'internal');
    const autoUpdater = {
      allowDowngrade: false,
      allowPrerelease: false,
      setFeedURL: jest.fn(),
      checkForUpdates: jest.fn(() => Promise.resolve(null)),
    };
    const requested: string[] = [];
    const handlers = new Map<
      string,
      (event: unknown, ...args: unknown[]) => unknown
    >();
    const exposed = new Map<string, unknown>();
    const invoked: string[] = [];
    const transport = {
      invoke: (channel: string, ...args: unknown[]): Promise<unknown> => {
        if (channel === '__ELECTRON_LOG__') return Promise.resolve();
        invoked.push(channel);
        const handler = handlers.get(channel);
        return handler
          ? Promise.resolve(handler({ sender: { id: 1 } }, ...args))
          : Promise.reject(new Error(`No handler for ${channel}`));
      },
      send: (): void => undefined,
      sendSync: (): unknown => undefined,
      on: (): void => undefined,
      once: (): void => undefined,
      removeListener: (): void => undefined,
      removeAllListeners: (): void => undefined,
    };
    const contextIsolated = Object.getOwnPropertyDescriptor(
      process,
      'contextIsolated',
    );
    let updater: typeof Updater | undefined;
    try {
      Object.defineProperty(process, 'contextIsolated', {
        configurable: true,
        value: true,
      });
      // The window reaches the updater through its preload and ipcMain.
      jest.doMock('electron', () => {
        const electron = jest.requireActual<typeof Electron>('electron');
        return {
          ...electron,
          app: {
            ...electron.app,
            getVersion: (): string => '9999.0.0-internal.600',
            isPackaged: true,
          },
          ipcMain: {
            ...electron.ipcMain,
            removeHandler: (channel: string): void => {
              handlers.delete(channel);
            },
            handle: (
              channel: string,
              handler: (event: unknown, ...args: unknown[]) => unknown,
            ): void => {
              handlers.set(channel, handler);
            },
          },
          ipcRenderer: transport,
          contextBridge: {
            exposeInMainWorld: (name: string, value: unknown): void => {
              exposed.set(name, value);
            },
          },
        };
      });
      jest.doMock('@electron-toolkit/preload', () => ({
        electronAPI: { ipcRenderer: transport },
      }));
      jest.doMock('@canopy/core-platform', () => ({
        ...jest.requireActual<typeof CorePlatform>('@canopy/core-platform'),
        hostPlatformOperatingSystem: (): ReturnType<
          typeof CorePlatform.hostPlatformOperatingSystem
        > => platform,
      }));
      jest.doMock('electron-updater', () => ({
        __esModule: true,
        default: { autoUpdater },
        autoUpdater,
      }));
      // A supported Linux install: an x64 Debian package.
      jest.doMock('../../updater/linux-manual-update', () => ({
        ...jest.requireActual<typeof LinuxManualUpdate>(
          '../../updater/linux-manual-update',
        ),
        detectLinuxInstallSource: (): ReturnType<
          typeof LinuxManualUpdate.detectLinuxInstallSource
        > =>
          Promise.resolve({
            kind: 'deb',
            packageName: 'unstoppable-code-desktop',
          }),
        installedLinuxPackageArchitecture: (): ReturnType<
          typeof LinuxManualUpdate.installedLinuxPackageArchitecture
        > => Promise.resolve('x64'),
      }));
      jest.doMock('../../agents/session-manager', () => ({
        hasActiveChatWork: (): boolean => false,
        subscribeChatSessionActivity: (): (() => void) => () => undefined,
      }));
      jest.doMock('../../lib/github-auth', () => ({
        resolveGitHubToken: (): Promise<string> =>
          Promise.resolve('test-token'),
      }));
      jest.isolateModules(() => {
        updater = jest.requireActual<typeof Updater>('../../updater');
        jest
          .requireActual<typeof UpdateIpc>('../../ipc/update')
          .registerUpdateHandlers(
            {
              query: () => Promise.reject(new Error('Unused core query')),
              instruction: () =>
                Promise.reject(new Error('Unused core instruction')),
            },
            () => ({
              principalId: 'local-user',
              clientInstanceId: 'local-window',
              authorityId: 'local-desktop',
              interfaceKind: 'desktop',
              grants: [],
            }),
          );
        jest.requireActual('../../../preload/index');
      });
      // Every platform's feed file, so each release offers this host's.
      const { BRAND } = jest.requireActual<typeof CurrentBrand>(
        '@canopy/brand/current',
      );
      const { getBrandUpdateChannelFilename, getBrandUpdateChannelName } =
        jest.requireActual<typeof BrandProvider>(
          '../../updater/brand-github-provider',
        );
      const assets = (['darwin', 'win32', 'linux'] as const).map(
        (feedPlatform) => ({
          name: getBrandUpdateChannelFilename(
            getBrandUpdateChannelName(BRAND),
            feedPlatform,
          ),
        }),
      );
      const release = (tag: string): Record<string, unknown> => ({
        tag_name: tag,
        draft: false,
        prerelease: true,
        assets,
      });
      jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation((input): Promise<Response> => {
          const url =
            input instanceof Request
              ? input.url
              : input instanceof URL
                ? input.href
                : input;
          requested.push(url);
          const tag = /\/releases\/tags\/([^/?]+)/.exec(url)?.[1];
          if (tag)
            return Promise.resolve(
              new Response(JSON.stringify(release(decodeURIComponent(tag))), {
                status: 200,
              }),
            );
          const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? '1');
          const tags = releasePages[page - 1];
          if (!tags) return Promise.resolve(new Response('', { status: 503 }));
          return Promise.resolve(
            new Response(JSON.stringify(tags.map(release)), {
              status: 200,
              headers:
                page < releasePages.length
                  ? {
                      link: `<https://api.github.com/repositories/1/releases?per_page=100&page=${page + 1}>; rel="next"`,
                    }
                  : {},
            }),
          );
        });
      if (!updater) throw new Error('The updater did not load');
      // A local window: the preload loaded with no paired-window context.
      expect(exposed.get('localPlatform')).toBeTruthy();
      expect(exposed.get('platform')).toBe(exposed.get('localPlatform'));
      await run({
        api: UpdateApiSchema.parse(exposed.get('api')),
        invoked,
        autoUpdater,
        requested,
      });
    } finally {
      updater?.stopUpdater();
      jest.restoreAllMocks();
      if (contextIsolated)
        Object.defineProperty(process, 'contextIsolated', contextIsolated);
      else Reflect.deleteProperty(process, 'contextIsolated');
      for (const name of [
        'electron',
        '@electron-toolkit/preload',
        '@canopy/core-platform',
        'electron-updater',
        '../../updater/linux-manual-update',
        '../../agents/session-manager',
        '../../lib/github-auth',
      ])
        jest.dontMock(name);
      if (previousFlavor === undefined)
        Reflect.deleteProperty(globalThis, '__CANOPY_RELEASE_FLAVOR__');
      else Reflect.set(globalThis, '__CANOPY_RELEASE_FLAVOR__', previousFlavor);
    }
  }

  it('refuses a release below the floor before any request or feed change, and the picker leaves it out', () =>
    withInternalUpdater(
      'darwin',
      async ({ api, invoked, autoUpdater, requested }) => {
        await expect(
          api.update.checkForVersion({ tag: 'internal-513' }),
        ).rejects.toThrow(FLOOR_REFUSAL);
        expect(requested).toEqual([]);
        expect(autoUpdater.allowDowngrade).toBe(false);
        expect(autoUpdater.setFeedURL).not.toHaveBeenCalled();

        const listed = TargetVersionListSchema.parse(
          await api.update.listVersions({}),
        );
        expect(listed.items.map((item) => item.tag)).toEqual([
          'internal-514',
          'internal-600',
        ]);

        // The floor itself is still a valid target.
        await api.update.checkForVersion({ tag: 'internal-514' });
        expect(autoUpdater.allowDowngrade).toBe(true);
        expect(autoUpdater.setFeedURL).toHaveBeenCalledTimes(1);
        expect(
          invoked.filter((channel) => channel.startsWith('update:')),
        ).toEqual([
          IPC_CHANNELS.updateCheckVersion,
          IPC_CHANNELS.updateListVersions,
          IPC_CHANNELS.updateCheckVersion,
        ]);
      },
    ));

  const listedPages = (requested: string[]): number[] =>
    requested.flatMap((url) => {
      const page = /\/releases\?.*[?&]page=(\d+)/.exec(url)?.[1];
      return page ? [Number(page)] : [];
    });

  it('keeps the releases it found when a later page fails, and retries from that page', () =>
    withInternalUpdater(
      'darwin',
      async ({ api, requested }) => {
        const listed = TargetVersionListSchema.parse(
          await api.update.listVersions({}),
        );
        expect(listed.items.map((item) => item.tag)).toEqual([
          'internal-600',
          'internal-599',
        ]);
        expect(listed.nextCursor).toBe('2');
        expect(listedPages(requested)).toEqual([1, 2]);
      },
      [['internal-600', 'internal-599', 'internal-513'], null],
    ));

  it('stops its scan at a page wholly below the floor and keeps the cursor', () =>
    withInternalUpdater(
      'darwin',
      async ({ api, requested }) => {
        const listed = TargetVersionListSchema.parse(
          await api.update.listVersions({}),
        );
        expect(listed.items.map((item) => item.tag)).toEqual([
          'internal-600',
          'internal-514',
        ]);
        expect(listed.nextCursor).toBe('3');
        expect(listedPages(requested)).toEqual([1, 2]);
      },
      [
        ['internal-600', 'internal-514'],
        ['internal-513', 'internal-512'],
        ['internal-511'],
      ],
    ));

  // An empty search page with a cursor would read as "no matching releases".
  it('keeps a search scanning past a page wholly below the floor to a later match', () =>
    withInternalUpdater(
      'darwin',
      async ({ api, requested }) => {
        const listed = TargetVersionListSchema.parse(
          await api.update.listVersions({ query: '550' }),
        );
        expect(listed.items.map((item) => item.tag)).toEqual(['internal-550']);
        expect(listed.nextCursor).toBeNull();
        expect(listedPages(requested)).toEqual([1, 2, 3]);
      },
      [['internal-600'], ['internal-513', 'internal-512'], ['internal-550']],
    ));

  // An old-line release published late can fill a page below the floor.
  it('reaches a supported release after an old-line page with the returned cursor', () =>
    withInternalUpdater(
      'darwin',
      async ({ api, requested }) => {
        const first = TargetVersionListSchema.parse(
          await api.update.listVersions({}),
        );
        expect(first.items.map((item) => item.tag)).toEqual(['internal-600']);
        expect(first.nextCursor).toBe('3');
        const more = TargetVersionListSchema.parse(
          await api.update.listVersions({ cursor: first.nextCursor ?? '' }),
        );
        expect(more.items.map((item) => item.tag)).toEqual(['internal-550']);
        expect(more.nextCursor).toBeNull();
        expect(listedPages(requested)).toEqual([1, 2, 3]);
      },
      [['internal-600'], ['internal-513', 'internal-512'], ['internal-550']],
    ));

  // A page of other flavors' releases says nothing about the floor.
  it('keeps paging past a page with none of its flavor', () =>
    withInternalUpdater(
      'darwin',
      async ({ api, requested }) => {
        const listed = TargetVersionListSchema.parse(
          await api.update.listVersions({}),
        );
        expect(listed.items.map((item) => item.tag)).toEqual([
          'internal-600',
          'internal-550',
        ]);
        expect(listedPages(requested)).toEqual([1, 2, 3]);
      },
      [['internal-600'], ['v1.30.0-rc.2', 'v1.30.0-rc.1'], ['internal-550']],
    ));

  // Linux reports its own failures; the floor's reason must survive them.
  it('keeps the floor refusal on a Linux package install', () =>
    withInternalUpdater('linux', async ({ api, invoked, requested }) => {
      await expect(
        api.update.checkForVersion({ tag: 'internal-513' }),
      ).rejects.toThrow(FLOOR_REFUSAL);
      expect(requested).toEqual([]);
      expect(
        invoked.filter((channel) => channel.startsWith('update:')),
      ).toEqual([IPC_CHANNELS.updateCheckVersion]);
    }));
});

describe('local updater actions in a handshaken paired window', () => {
  it('reads local package status and starts only the local Pamac while the paired route works', async () => {
    const pairedRequests: string[] = [];
    const fixture = await controllerFixture({
      controller: HOST_VERSION,
      invoke: (channel) => {
        pairedRequests.push(channel);
        return channel === IPC_CHANNELS.preferencesLoad
          ? Promise.resolve({ theme: 'dark' })
          : Promise.reject(new Error(`Unexpected paired request: ${channel}`));
      },
    });
    const localRequests: string[] = [];
    const handlers = new Map<
      string,
      (event: { sender: { id: number } }) => Promise<unknown>
    >();
    const exposed = new Map<string, unknown>();
    const child = Object.assign(new EventEmitter(), { unref: jest.fn() });
    const spawn = jest.fn(() => {
      queueMicrotask(() => child.emit('spawn'));
      return child;
    });
    const transport = {
      invoke: (channel: string, ...args: unknown[]): Promise<unknown> => {
        if (channel === '__ELECTRON_LOG__') return Promise.resolve();
        if (channel === IPC_CHANNELS.remoteControlInvoke) {
          const [remoteChannel, remoteArgs] = z
            .tuple([z.string(), z.array(z.unknown())])
            .parse(args);
          return fixture.connection.invoke(remoteChannel, remoteArgs);
        }
        localRequests.push(channel);
        const handler = handlers.get(channel);
        return handler
          ? handler({ sender: { id: 33 } })
          : Promise.reject(new Error(`No local handler: ${channel}`));
      },
      send: (): void => undefined,
      sendSync: (): unknown => undefined,
      on: (): void => undefined,
      once: (): void => undefined,
      removeListener: (): void => undefined,
      removeAllListeners: (): void => undefined,
    };
    const argv = process.argv;
    const contextIsolated = Object.getOwnPropertyDescriptor(
      process,
      'contextIsolated',
    );
    const mockedModules = [
      'electron',
      '@electron-toolkit/preload',
      '@canopy/brand/current',
      '@canopy/core-platform',
      'node:fs/promises',
      'node:child_process',
      '../../updater',
      '../../updater/linux-manual-update',
    ];
    try {
      fixture.connection.keepConnected();
      await waitUntil(
        () => fixture.connection.status === 'connected',
        'paired handshake',
      );
      expect(fixture.sessions).toHaveLength(1);
      expect(fixture.sessions[0]?.rpc.isClosed).toBe(false);
      process.argv = [
        ...argv,
        encodeRemoteWindowArgument({
          deviceId: fixture.deviceId,
          name: 'Studio',
          platform: 'darwin',
        }),
      ];
      Object.defineProperty(process, 'contextIsolated', {
        configurable: true,
        value: true,
      });
      jest.isolateModules(() => {
        jest.doMock('electron', () => {
          const electron = jest.requireActual<typeof Electron>('electron');
          return {
            ...electron,
            app: { ...electron.app, isPackaged: true },
            ipcMain: {
              ...electron.ipcMain,
              removeHandler: (channel: string): void => {
                handlers.delete(channel);
              },
              handle: (
                channel: string,
                handler: (event: {
                  sender: { id: number };
                }) => Promise<unknown>,
              ): void => {
                handlers.set(channel, handler);
              },
            },
            ipcRenderer: transport,
            contextBridge: {
              exposeInMainWorld: (name: string, value: unknown): void => {
                exposed.set(name, value);
              },
            },
          };
        });
        jest.doMock('@electron-toolkit/preload', () => ({
          electronAPI: { ipcRenderer: transport },
        }));
        jest.doMock('@canopy/brand/current', () => {
          const brand = jest.requireActual<typeof CurrentBrand>(
            '@canopy/brand/current',
          );
          return {
            ...brand,
            BRAND: {
              ...brand.BRAND,
              id: 'unstoppable-code',
              cliName: 'unstoppable-code',
            },
          };
        });
        jest.doMock('@canopy/core-platform', () => ({
          ...jest.requireActual<typeof CorePlatform>('@canopy/core-platform'),
          hostPlatformOperatingSystem: (): 'linux' => 'linux',
        }));
        jest.doMock('node:fs/promises', () => {
          const fs = jest.requireActual<typeof Fs>('node:fs/promises');
          return {
            ...fs,
            stat: (
              path: Parameters<typeof Fs.stat>[0],
            ): Promise<{ isFile(): boolean }> =>
              path === '/usr/bin/pamac-manager'
                ? Promise.resolve({ isFile: (): boolean => true })
                : fs.stat(path),
            access: (
              path: Parameters<typeof Fs.access>[0],
              mode?: number,
            ): Promise<void> =>
              path === '/usr/bin/pamac-manager'
                ? Promise.resolve()
                : fs.access(path, mode),
          };
        });
        jest.doMock('node:child_process', () => ({
          ...jest.requireActual<typeof ChildProcess>('node:child_process'),
          spawn,
        }));
        jest.doMock('../../updater', () => ({
          getUpdateState: (): UpdateState => ({ phase: 'idle' }),
          checkForVersion: jest.fn(),
          listTargetUpdateVersions: jest.fn(),
          reportRendererBusyState: jest.fn(),
        }));
        jest.doMock('../../updater/linux-manual-update', () => ({
          ...jest.requireActual<typeof LinuxManualUpdate>(
            '../../updater/linux-manual-update',
          ),
          probeLinuxInstallSource: (): ReturnType<
            typeof LinuxManualUpdate.probeLinuxInstallSource
          > =>
            Promise.resolve({
              kind: 'pacman',
              packageName: 'unstoppable-code-desktop',
              version: '1.2.5-1',
              ownedPath: process.execPath,
            }),
          detectLinuxInstallSource: (): ReturnType<
            typeof LinuxManualUpdate.detectLinuxInstallSource
          > =>
            Promise.resolve({
              kind: 'pacman',
              packageName: 'unstoppable-code-desktop',
              version: '1.2.5-1',
            }),
        }));
        const { registerUpdateHandlers } =
          jest.requireActual<typeof UpdateIpc>('../../ipc/update');
        registerUpdateHandlers(
          {
            query: () => Promise.reject(new Error('Unused local core query')),
            instruction: () =>
              Promise.reject(new Error('Unused local core instruction')),
          },
          () => ({
            principalId: 'local-user',
            clientInstanceId: 'local-window',
            authorityId: 'local-desktop',
            interfaceKind: 'desktop',
            grants: [],
          }),
        );
        jest.requireActual('../../../preload/index');
      });
      const api = z
        .object({
          loadPreferences: z.custom<CanopyApi['loadPreferences']>(
            (value) => typeof value === 'function',
          ),
          update: z.object({
            getLinuxPackageStatus: z.custom<
              CanopyApi['update']['getLinuxPackageStatus']
            >((value) => typeof value === 'function'),
            openSystemUpdater: z.custom<
              CanopyApi['update']['openSystemUpdater']
            >((value) => typeof value === 'function'),
          }),
        })
        .parse(exposed.get('api'));
      expect(exposed.get('platform')).toBe('darwin');
      await expect(api.loadPreferences()).resolves.toMatchObject({
        theme: 'dark',
      });
      await expect(api.update.getLinuxPackageStatus()).resolves.toMatchObject({
        state: 'pacman',
        status: { manager: 'pacman', systemUpdater: 'pamac-manager' },
      });
      await expect(api.update.openSystemUpdater()).resolves.toEqual({
        opened: true,
      });
      expect(localRequests).toEqual([
        IPC_CHANNELS.updateGetLinuxPackageStatus,
        IPC_CHANNELS.updateOpenSystemUpdater,
      ]);
      expect(pairedRequests).toEqual([IPC_CHANNELS.preferencesLoad]);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(spawn).toHaveBeenCalledWith(
        '/usr/bin/pamac-manager',
        ['--updates'],
        expect.objectContaining({ detached: true, stdio: 'ignore' }),
      );
      expect(child.unref).toHaveBeenCalledTimes(1);
      expect(fixture.connection.status).toBe('connected');
    } finally {
      process.argv = argv;
      if (contextIsolated)
        Object.defineProperty(process, 'contextIsolated', contextIsolated);
      else Reflect.deleteProperty(process, 'contextIsolated');
      for (const module of mockedModules) jest.dontMock(module);
      await fixture.close();
    }
  });
});
