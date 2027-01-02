import { standIn } from '@canopy/core-runtime/platform/testing';
import {
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as paths from 'node:path';
import {
  CORE_LIVE_SHARE_HOST_INSTRUCTION_DEFINITIONS,
  CORE_LIVE_SHARE_HOST_QUERY_DEFINITIONS,
  LiveShareHostScopeSchema,
  LiveShareViewerHereItemSchema,
  type CoreChatEventsItem,
  type LiveShareHostFileWatchItem,
  type LiveShareHostScope,
  type LiveShareSharedWithMe,
  type LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import type {
  DeviceRelayDeviceInfo,
  DeviceRelayTokenResponse,
} from '@canopy/protocol/device-relay';
import type {
  LiveShareSharedWithMeRow,
  LiveShareViewerEvent,
  LiveShareViewerStatus,
} from '@canopy/protocol/live-share';
import type {
  LiveShareHelloPerson,
  LiveShareHelloResult,
} from '@canopy/protocol/remote-control';
import {
  createFilesystemScopeResolver,
  readNativeRootIdentity,
} from '@canopy/core-runtime/node';
import {
  createLiveShareCommentModule,
  createLiveShareCommentStore,
  createLiveShareFileScope,
  createLiveShareHostGrantStore,
  createLiveShareHostModule,
  createLiveShareTranscriptHandlers,
  type LiveShareChatSource,
  type LiveShareFileScopeIo,
} from '@canopy/core-runtime/node/live-share';
import type { RuntimeModule } from '@canopy/core-runtime';
import {
  filterLiveShareCommentEvents,
  forwardLiveShareCommentCall,
  openLiveShareViewerHere,
  type LiveShareCommentForwardingPorts,
} from '../../live-share/comment-forwarding';
import {
  LiveShareOwnerService,
  type LiveShareOwnerServiceOptions,
} from '../../live-share/owner-service';
import { filterLiveShareLayoutChats } from '../../live-share/layout-forwarding';
import { secretCheckedRange } from '../../live-share/range-check';
import type { SecretSafe } from '../../agent-secrets/secret-safe-view';
import type {
  CanopyHandlerContext,
  CanopyStreamSink,
} from '@canopy/core-runtime';
import {
  generateDeviceKeyPair,
  type DeviceKeyPair,
} from '../crypto/device-key';
import {
  LiveShareHostTransport,
  type LiveShareHostCore,
} from '../live-share/host-transport';
import { LiveShareViewerConnection } from '../live-share/viewer-connection';
import {
  createLiveShareTunnelOpen,
  type LiveShareShownDevServers,
} from '../../live-share/dev-servers';
import type {
  RelayFrameSendFailure,
  RelayFrameSendOptions,
} from '../transport/session-manager';
import type {
  RelayClientOptions,
  RemoteRelay,
} from '../transport/relay-client';
import {
  LiveShareViewerService,
  type LiveShareViewerServiceOptions,
} from '../../live-share/viewer-service';
import type { LiveShareWebCore } from '../../live-share/web-core-calls';
import {
  flushRelay,
  InMemoryLiveShareHost,
  InMemoryLiveShareRoutes,
  InMemoryLiveShareViewer,
  InMemoryRelayEndpoint,
  InMemoryRelayHub,
} from './in-memory-relay';

export const SHARE_ID = '11111111-1111-4111-8111-111111111111';
export const GRANT_A = '22222222-2222-4222-8222-222222222222';
export const GRANT_B = '33333333-3333-4333-8333-333333333333';
export const OWNER_ACCOUNT = 'owner-account';
export const SHARED = '7a5c0b3e-1d2f-4e6a-8b9c-0d1e2f3a4b5c';
export const NEIGHBOR = '8b6d1c4f-2e3a-4f7b-9c0d-1e2f3a4b5c6d';
export const CANARY = 'recorded-agent-secret-canary-9d1f';
export const LABEL_A = 'priya@example.com';
export const LABEL_B = 'sam@example.com';

const context = (): CanopyHandlerContext => ({
  requestId: 'test',
  caller: {
    principalId: 'test',
    clientInstanceId: 'test',
    authorityId: 'local',
    interfaceKind: 'desktop',
    grants: [],
  },
  metadata: {},
  signal: new AbortController().signal,
});

function sinkFor(
  onItem: (item: unknown) => void,
  onEnd: (failure: { code?: string } | null) => void,
): CanopyStreamSink<unknown> {
  return {
    emit: (item) => {
      onItem(item);
      return null;
    },
    emitAt: (_cursor, item) => {
      onItem(item);
      return null;
    },
    end: (_outcome, error) => onEnd(error ?? null),
    endAt: (_cursor, _outcome, error) => onEnd(error ?? null),
  };
}

let dataRoot: string;

async function json(relative: string, document: unknown): Promise<void> {
  const target = paths.join(dataRoot, relative);
  await mkdir(paths.dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(document));
}

async function seedWorkspace(): Promise<{ shared: string; neighbor: string }> {
  await json('workspaces/index.json', {
    version: 1,
    workspaces: [
      { id: 'project', name: 'Project', type: 'single-repo', color: '#fff' },
    ],
  });
  await json('workspaces/project/workspace.json', {
    version: 1,
    type: 'single-repo',
    repos: [],
  });
  await json('workspaces/project/worktrees.json', {
    version: 1,
    worktrees: [
      { id: 'shared', uuid: SHARED, branchName: 'a', createdAt: 'now' },
      { id: 'neighbor', uuid: NEIGHBOR, branchName: 'b', createdAt: 'now' },
    ],
  });
  const shared = paths.join(dataRoot, 'workspaces/project/worktrees/shared');
  const neighbor = paths.join(
    dataRoot,
    'workspaces/project/worktrees/neighbor',
  );
  await mkdir(paths.join(shared, 'src'), { recursive: true });
  await mkdir(paths.join(shared, '.git'), { recursive: true });
  await mkdir(neighbor, { recursive: true });
  await writeFile(paths.join(shared, 'src/retry.ts'), 'export const v = 1;\n');
  await writeFile(paths.join(shared, 'notes.md'), `token ${CANARY}\n`);
  await writeFile(paths.join(shared, '.env'), 'API_KEY=hunter2\n');
  await writeFile(
    paths.join(shared, 'config.json'),
    `{"github": "ghp_${'A1b2C3d4E5f6G7h8I9j0'}K1l2M3n4O5p6Q7r8"}\n`,
  );
  await writeFile(paths.join(shared, 'id_ed25519'), 'PRIVATE\n');
  await writeFile(paths.join(shared, '.git/config'), '[core]\n');
  await writeFile(paths.join(neighbor, 'secret.txt'), 'neighbor only\n');
  await writeFile(paths.join(dataRoot, 'outside.txt'), 'outside\n');
  await link(
    paths.join(neighbor, 'secret.txt'),
    paths.join(shared, 'linked.txt'),
  );
  await symlink(
    paths.join(neighbor, 'secret.txt'),
    paths.join(shared, 'escape.txt'),
  );
  await symlink(neighbor, paths.join(shared, 'escape-dir'));
  await symlink(
    paths.join(shared, 'src/retry.ts'),
    paths.join(shared, 'alias.ts'),
  );
  const attachments = paths.join(
    dataRoot,
    'workspaces/project/attachments/shared',
  );
  await mkdir(attachments, { recursive: true });
  await writeFile(paths.join(attachments, 'attached.txt'), 'attachment\n');
  await symlink(
    paths.join(attachments, 'attached.txt'),
    paths.join(shared, 'cross-root.txt'),
  );
  return { shared, neighbor };
}

function chatSource(options: { readonly secondChat?: boolean } = {}): {
  source: LiveShareChatSource;
  push: (item: CoreChatEventsItem) => void;
  count: () => number;
  hideSharedChat: () => void;
} {
  const listeners = new Set<(item: CoreChatEventsItem) => void>();
  let sharedChatListed = true;
  const message = (
    id: string,
    role: 'user' | 'assistant',
    text: string,
    extra = {},
  ): unknown => ({
    id,
    role,
    blocks: [{ type: 'text', text }],
    timestamp: 1,
    ...extra,
  });
  return {
    source: {
      listChats: (scope) =>
        Promise.resolve(
          scope.entryId === SHARED && !sharedChatListed
            ? []
            : scope.entryId === SHARED
              ? [
                  {
                    chatId: 'chat-1',
                    title: 'Fix retry backoff',
                    state: 'running',
                    createdAt: 'now',
                  },
                  ...(options.secondChat
                    ? [
                        {
                          chatId: 'chat-2',
                          title: 'Fix flaky checkout test',
                          state: 'idle',
                          createdAt: 'now',
                        },
                      ]
                    : []),
                ]
              : [
                  {
                    chatId: 'chat-neighbor',
                    title: 'Neighbor',
                    state: 'idle',
                    createdAt: 'now',
                  },
                ],
        ),
      page: () =>
        Promise.resolve({
          messages: [
            message('m1', 'user', 'Make retries back off', {
              inputDelivery: { hiddenContext: 'hidden-send-context-canary' },
              attachmentPaths: ['/Users/owner/secret.png'],
            }),
            message('m2', 'user', 'host-only orchestration canary', {
              hidden: true,
            }),
            message(
              'm3',
              'assistant',
              `Ran STRIPE_KEY=sk_live_51HxyzABCDEFGHIJKLMNOP and ${CANARY}`,
            ),
          ],
          totalMessages: 3,
          transcriptRevision: 3,
        }),
      subscribe: (_scope, onItem) => {
        listeners.add(onItem);
        return Promise.resolve((): void => {
          listeners.delete(onItem);
        });
      },
      pendingApprovals: () =>
        Promise.resolve([
          {
            requestId: 'req-1',
            chatId: 'chat-1',
            toolName: 'Bash',
            summary: 'git push origin can-9912',
          },
        ]),
    },
    push: (item) => {
      for (const listener of listeners) listener(item);
    },
    count: () => listeners.size,
    hideSharedChat: () => {
      sharedChatListed = false;
    },
  };
}

export interface Harness {
  readonly routes: InMemoryLiveShareRoutes;
  readonly host: InMemoryLiveShareHost;
  readonly transport: LiveShareHostTransport;
  readonly store: ReturnType<typeof createLiveShareHostGrantStore>;
  readonly dataRoot: string;
  readonly hostModule: ReturnType<typeof createLiveShareHostModule>;
  readonly admitted: LiveShareViewerIdentity[];
  readonly emitWatch: (item: LiveShareHostFileWatchItem) => void;
  readonly pushChat: (item: CoreChatEventsItem) => void;
  readonly watching: () => number;
  readonly chatListeners: () => number;
  readonly worktree: string;
  readonly comments: RuntimeModule;
  readonly commentChanges: string[];
  readonly ownerContext: () => CanopyHandlerContext;
  readonly hideSharedChat: () => void;
  readonly presenceChanges: () => number;
  readonly subscribeChats: LiveShareChatSource['subscribe'];
}

export interface HarnessOptions {
  readonly fileScopeIo?: LiveShareFileScopeIo;
  readonly readmitIntervalMs?: number;
  readonly active?: (grantId: string) => boolean;
  readonly admitFault?: () => Error | null;
  readonly failWatchOnOpen?: boolean;
  readonly secretSafeReady?: () => boolean;
  readonly hostQuery?: LiveShareHostCore['query'];
  readonly secretSafe?: (value: unknown) => Promise<SecretSafe<unknown>>;
  readonly entryName?: (
    scope: LiveShareHostScope,
  ) => Promise<string | undefined>;
  readonly tunnel?: { readonly shown: LiveShareShownDevServers };
  readonly people?: (
    scope: LiveShareHostScope,
  ) => Promise<readonly LiveShareHelloPerson[]>;
  readonly secondChat?: boolean;
  readonly onPresenceChange?: () => void;
  readonly onViewerSeen?: () => void;
  readonly missingConfirmMs?: number;
}

export async function createHarness(
  options: HarnessOptions = {},
): Promise<Harness> {
  dataRoot = paths.join(
    await realpath(await mkdtemp(paths.join(tmpdir(), 'live-share-'))),
    '.canopy',
  );
  await mkdir(dataRoot);
  const { shared } = await seedWorkspace();
  const store = createLiveShareHostGrantStore({ dataRoot });
  await store.putShare({
    shareId: SHARE_ID,
    kind: 'worktree',
    projectId: 'project',
    entryId: SHARED,
    title: 'can-9912-billing-retry',
    ownerAccountId: OWNER_ACCOUNT,
  });
  await store.putViewer(SHARE_ID, GRANT_A, LABEL_A);
  await store.putViewer(SHARE_ID, GRANT_B, LABEL_B);
  const watchSinks = new Set<CanopyStreamSink<never>>();
  const resolveScope = await createFilesystemScopeResolver({
    canonicalDataRoot: dataRoot,
    authorityId: 'local',
    targetId: 'worker',
    coworkManagedDirName: '.canopy',
    paths,
    rootIdentity: readNativeRootIdentity,
  });
  const files = createLiveShareFileScope({
    resolveScope,
    directoryInputs: {
      readOptions: () =>
        Promise.resolve({
          matchingRules: { isIndexExcluded: (): boolean => false },
          gitIgnore: {
            checkIgnoredPaths: (): Promise<Set<string>> =>
              Promise.resolve(new Set<string>()),
          },
        }),
      searchOptions: () => Promise.reject(new Error('not used')),
    },
    watch: (_params, _context, sink) => {
      watchSinks.add(sink);
      if (options.failWatchOnOpen)
        setImmediate(() =>
          sink.end('error', {
            kind: 'unavailable',
            message: 'The watcher failed.',
            retry: { kind: 'same_request', delayMs: 5_000 },
          }),
        );
      return Promise.resolve((): void => {
        watchSinks.delete(sink);
      });
    },
    coworkManagedDirName: '.canopy',
    ...(options.fileScopeIo && { io: options.fileScopeIo }),
  });
  const readmit = options.readmitIntervalMs;
  const hostModule = createLiveShareHostModule({
    store,
    files,
    ...(readmit !== undefined && { readmitIntervalMs: readmit }),
    missingConfirmMs: options.missingConfirmMs ?? 0,
  });
  const chats = chatSource({ secondChat: options.secondChat === true });
  const admitted: LiveShareViewerIdentity[] = [];
  const admit = async (
    viewer: LiveShareViewerIdentity,
  ): Promise<LiveShareHostScope> => {
    admitted.push(viewer);
    const fault = options.admitFault?.();
    if (fault) throw fault;
    return LiveShareHostScopeSchema.parse(
      await hostModule.handlers.queries['core.liveShareHost.viewer.admit'](
        { viewer },
        context(),
      ),
    );
  };
  const transcript = createLiveShareTranscriptHandlers({
    admit,
    chats: chats.source,
    ...(readmit !== undefined && { readmitIntervalMs: readmit }),
  });
  const commentModule = createLiveShareCommentModule({
    admit,
    grants: store,
    comments: createLiveShareCommentStore({ dataRoot }),
    ...(readmit !== undefined && { readmitIntervalMs: readmit }),
  });
  const commentChanges: string[] = [];
  const commentPorts: LiveShareCommentForwardingPorts = {
    sharedChatIds: async (viewer) => {
      const list = await transcript.queries[
        'core.liveShareTranscript.chats.list'
      ]({ viewer }, context());
      return new Set(list.chats.map((chat) => chat.chatId));
    },
    call: (viewer, call) => {
      const { operation, ...params } = call;
      const handlers = commentModule.handlers as {
        queries: Record<string, (p: unknown, c: unknown) => unknown>;
        instructions: Record<string, (p: unknown, c: unknown) => unknown>;
      };
      const handler =
        handlers.queries[operation] ?? handlers.instructions[operation];
      return Promise.resolve(handler?.({ ...params, viewer }, context()));
    },
    changed: (chatId) => {
      commentChanges.push(chatId);
    },
    here: async (viewer, chatId, onItem, onEnd) => {
      const stop = await commentModule.handlers.streams[
        'core.liveShareComment.viewer.here'
      ](
        { viewer, chatId },
        context(),
        sinkFor(
          (item) => onItem(LiveShareViewerHereItemSchema.parse(item)),
          onEnd,
        ),
      );
      return (): void => stop?.();
    },
    presenceChanged: () => {
      presenceChanges += 1;
    },
  };
  let presenceChanges = 0;
  const core: LiveShareHostCore = {
    admit,
    query: (viewer, operation, params, features) =>
      operation === 'core.liveShareHost.files.readRange'
        ? Promise.resolve(
            hostModule.handlers.queries[operation](
              { ...params, viewer },
              context(),
            ),
          ).then((value) =>
            secretCheckedRange(value, (bytes) =>
              Buffer.from(bytes, 'base64').includes(CANARY)
                ? Promise.reject(new Error('The bytes hold a recorded secret.'))
                : Promise.resolve(),
            ),
          )
        : operation === 'core.liveShareComment.viewer.list' ||
            operation === 'core.liveShareComment.viewer.create' ||
            operation === 'core.liveShareComment.viewer.delete'
          ? forwardLiveShareCommentCall(
              commentPorts,
              viewer,
              operation,
              params,
              features,
            )
          : Promise.resolve(
              operation.startsWith('core.liveShareHost.')
                ? hostModule.handlers.queries[operation](
                    { ...params, viewer },
                    context(),
                  )
                : transcript.queries[
                    operation as keyof typeof transcript.queries
                  ](standIn({ ...params, viewer }), context()),
            ),
    subscribe: async (viewer, operation, params, onItem, onEnd, features) => {
      if (operation === 'core.liveShareComment.viewer.here') {
        const close = await openLiveShareViewerHere(
          commentPorts,
          viewer,
          params,
          onItem,
          onEnd,
        );
        return (): void => {
          close();
          onEnd({ code: 'cancelled' });
        };
      }
      const stop =
        operation === 'core.liveShareHost.files.watch'
          ? await hostModule.handlers.streams[operation](
              { ...params, viewer },
              context(),
              sinkFor(onItem, onEnd),
            )
          : operation === 'core.liveShareHost.layout.watch'
            ? await hostModule.handlers.streams[operation](
                { viewer },
                context(),
                sinkFor(
                  filterLiveShareLayoutChats(
                    commentPorts.sharedChatIds,
                    viewer,
                    onItem,
                    () =>
                      onEnd({ code: 'core.liveShareHost.storeUnavailable' }),
                    features,
                  ),
                  onEnd,
                ),
              )
            : operation === 'core.liveShareComment.viewer.events'
              ? await commentModule.handlers.streams[operation](
                  { viewer },
                  context(),
                  sinkFor(
                    filterLiveShareCommentEvents(
                      commentPorts,
                      viewer,
                      onItem,
                      () =>
                        onEnd({
                          code: 'core.liveShareComment.storeUnavailable',
                        }),
                      features,
                    ),
                    onEnd,
                  ),
                )
              : await transcript.streams[operation](
                  { viewer },
                  context(),
                  sinkFor(onItem, onEnd),
                );
      return (): void => {
        stop?.();
        onEnd({ code: 'cancelled' });
      };
    },
  };
  const hub = new InMemoryRelayHub();
  const routes = new InMemoryLiveShareRoutes(hub);
  const identity = generateDeviceKeyPair();
  const info = (): DeviceRelayDeviceInfo => ({
    deviceId: identity.deviceId,
    name: 'Owner',
    platform: 'darwin',
    appVersion: '1.0.0',
    publicKey: identity.publicKey,
    acceptsRemoteControl: false,
  });
  const endpoint = new InMemoryRelayEndpoint(hub, info, () => undefined);
  endpoint.start();
  const host = new InMemoryLiveShareHost(routes, endpoint);
  function sendFrame(
    peer: string,
    payload: Uint8Array,
    options: RelayFrameSendOptions,
  ): boolean | RelayFrameSendFailure;
  function sendFrame(peer: string, payload: Uint8Array): boolean;
  function sendFrame(peer: string, payload: Uint8Array): boolean {
    return endpoint.sendFrame(peer, payload);
  }
  const relay: RemoteRelay = {
    connectionStatus: 'connected',
    peers: [],
    features: [],
    start: () => undefined,
    stop: () => undefined,
    announce: () => undefined,
    reconnectNow: () => undefined,
    sendFrame,
    onFrame: (listener) => endpoint.onFrame(listener),
    onPeerOffline: (listener) => endpoint.onPeerOffline(listener),
    onPeerOnline: (listener) => endpoint.onPeerOnline(listener),
    onUndeliverable: () => endpoint.onUndeliverable(),
    onLiveShareFrame: (listener) => host.onLiveShareFrame(listener),
    onLiveSharePresence: (listener) => host.onLiveSharePresence(listener),
    sendLiveShareFrame: (grantId, deviceId, payload) =>
      host.sendLiveShareFrame(grantId, deviceId, payload),
  };
  const transport = new LiveShareHostTransport({
    relay,
    identity: (): DeviceKeyPair => identity,
    core: options.hostQuery ? { ...core, query: options.hostQuery } : core,
    active: options.active ?? ((): boolean => true),
    ...(options.entryName && { entryName: options.entryName }),
    ...(options.tunnel && {
      tunnelOpen: createLiveShareTunnelOpen({
        admit,
        shown: options.tunnel.shown,
        entryRoots: () => Promise.resolve([shared]),
        active: options.active ?? ((): boolean => true),
      }),
    }),
    ...(options.people && { people: options.people }),
    ...(options.onPresenceChange && {
      onPresenceChange: options.onPresenceChange,
    }),
    ...(options.onViewerSeen && { onViewerSeen: options.onViewerSeen }),
    secretSafe: async (value): Promise<SecretSafe<unknown>> => {
      if (options.secretSafe) return options.secretSafe(value);
      const ready = options.secretSafeReady;
      if (ready) await waitFor(ready, 60_000);
      const json = JSON.stringify(value);
      const bytes = /"content":"([A-Za-z0-9+/=]*)"/.exec(json);
      if (
        json.includes('"encoding":"base64"') &&
        bytes?.[1] !== undefined &&
        Buffer.from(bytes[1], 'base64').includes(CANARY)
      )
        throw new Error('The bytes hold a recorded secret.');
      const safe: unknown = JSON.parse(
        json.split(CANARY).join('[secret:TOKEN]'),
      );
      return safe as SecretSafe<unknown>;
    },
  });
  host.announce(['live-share']);
  return {
    routes,
    host,
    transport,
    store,
    dataRoot,
    hostModule,
    admitted,
    emitWatch: (item) => {
      for (const sink of watchSinks)
        sink.emit(standIn({ changeId: 'c', eventCount: 1, ...item }));
    },
    pushChat: chats.push,
    watching: () => watchSinks.size,
    chatListeners: chats.count,
    worktree: shared,
    comments: commentModule,
    commentChanges,
    ownerContext: context,
    hideSharedChat: chats.hideSharedChat,
    presenceChanges: () => presenceChanges,
    subscribeChats: chats.source.subscribe,
  };
}

export interface Viewer {
  readonly connection: LiveShareViewerConnection;
  readonly relay: () => InMemoryLiveShareViewer | null;
  readonly statuses: LiveShareViewerStatus[];
  readonly frames: Array<{ subscriptionId: string; frame: unknown }>;
  readonly hellos: LiveShareHelloResult[];
  readonly online: boolean[];
}

export function createViewer(
  harness: Harness,
  grantId: string,
  userId: string,
  options: { readonly helloFeatures?: readonly string[] } = {},
): Viewer {
  const identity = generateDeviceKeyPair();
  const statuses: LiveShareViewerStatus[] = [];
  const hellos: LiveShareHelloResult[] = [];
  const frames: Array<{ subscriptionId: string; frame: unknown }> = [];
  const online: boolean[] = [];
  let relay: InMemoryLiveShareViewer | null = null;
  const info = (): DeviceRelayDeviceInfo => ({
    deviceId: identity.deviceId,
    name: userId,
    platform: 'linux',
    appVersion: '1.0.0',
    publicKey: identity.publicKey,
    acceptsRemoteControl: false,
  });
  const connection = new LiveShareViewerConnection({
    grantId,
    hostDeviceId: harness.host.endpoint.deviceId,
    identity,
    deviceInfo: info,
    fetchToken: (): Promise<never> => Promise.reject(new Error('not used')),
    isRemoval: (): boolean => false,
    createRelay: (options): InMemoryLiveShareViewer => {
      relay = new InMemoryLiveShareViewer(
        harness.routes,
        info,
        userId,
        { grantId, hostDeviceId: harness.host.endpoint.deviceId },
        (peers) => options.onPeersChange?.(peers),
      );
      return relay;
    },
    onStatus: (status, hello): void => {
      statuses.push(status);
      if (hello) hellos.push(hello);
    },
    onOwnerOnline: (value): void => {
      online.push(value);
    },
    onFrame: (subscriptionId, frame): void => {
      frames.push({ subscriptionId, frame });
    },
    ...(options.helloFeatures && { helloFeatures: options.helloFeatures }),
  });
  connection.start();
  return { connection, relay: () => relay, statuses, frames, hellos, online };
}

export function viewerServiceRelay(
  harness: Harness,
  grantId: string,
  userId: string,
): (options: RelayClientOptions) => RemoteRelay {
  return (options) => {
    const info = (): DeviceRelayDeviceInfo => options.deviceInfo();
    return new InMemoryLiveShareViewer(
      harness.routes,
      info,
      userId,
      { grantId, hostDeviceId: harness.host.endpoint.deviceId },
      (peers) => options.onPeersChange?.(peers),
    );
  };
}

export async function waitFor(
  condition: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting.');
    await flushRelay(5);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export async function saveFile(
  harness: Harness,
  relativePath: string,
  content: string,
): Promise<void> {
  await writeFile(paths.join(harness.worktree, relativePath), content);
}

export { flushRelay };

const relayChecks: Array<() => void> = [];

export async function disposeLiveShareHarness(): Promise<void> {
  if (dataRoot)
    await rm(paths.dirname(dataRoot), { recursive: true, force: true });
  for (const check of relayChecks.splice(0)) check();
}

function idleRelay(
  options: RelayClientOptions,
  errors: unknown[],
): RemoteRelay {
  function sendFrame(
    peer: string,
    payload: Uint8Array,
    options: RelayFrameSendOptions,
  ): boolean | RelayFrameSendFailure;
  function sendFrame(peer: string, payload: Uint8Array): boolean;
  function sendFrame(): boolean {
    return false;
  }
  const none = (): (() => void) => () => undefined;
  return {
    connectionStatus: 'connecting',
    peers: [],
    features: [],
    start: () => {
      void options.fetchToken().catch((error: unknown): void => {
        errors.push(error);
      });
    },
    stop: () => undefined,
    announce: () => undefined,
    reconnectNow: () => undefined,
    sendFrame,
    onFrame: none,
    onPeerOffline: none,
    onPeerOnline: none,
    onUndeliverable: none,
  };
}

export function sharedWithMe(
  grantId: string,
  title: string,
): LiveShareSharedWithMe {
  return {
    shareId: SHARE_ID,
    grantId,
    kind: 'worktree',
    title,
    owner: { userId: '44444444-4444-4444-8444-444444444444', name: 'Aaron' },
    organization: null,
    hostDeviceId: 'a'.repeat(22),
    sharedAt: '2026-12-21T10:00:00.000Z',
  };
}

export interface ViewerServiceHarness {
  readonly service: LiveShareViewerService;
  shares: LiveShareSharedWithMe[];
  dismissable: boolean;
  readonly reads: number[];
  readonly dismissed: string[];
  readonly events: LiveShareViewerEvent[];
  readonly banners: string[];
  signal: (() => void) | null;
  hold: () => () => void;
  refuseTokens: boolean;
}

export function webCore(
  served: Partial<LiveShareWebCore> = {},
): LiveShareWebCore {
  const unused = (): Promise<never> => Promise.reject(new Error('not used'));
  return {
    createShare: unused,
    deleteShare: unused,
    addViewer: unused,
    removeViewer: unused,
    listViewers: unused,
    touchShare: unused,
    sharedWithMe: unused,
    openSharedWithMe: unused,
    dismissSharedWithMe: unused,
    ...served,
  };
}

export async function asOwner(
  harness: Harness,
  name: string,
  params: unknown,
): Promise<unknown> {
  const { hostModule, comments } = harness;
  const handler: unknown = Reflect.get(
    {
      ...hostModule.handlers.queries,
      ...hostModule.handlers.instructions,
      ...comments.handlers.queries,
      ...comments.handlers.instructions,
    },
    name,
  );
  if (typeof handler !== 'function') throw new Error(`no handler ${name}`);
  const answer: unknown = await Reflect.apply(handler, undefined, [
    params,
    harness.ownerContext(),
  ]);
  return answer;
}

export function ownerService(
  harness: Harness,
  web: Partial<LiveShareWebCore>,
  options: Partial<LiveShareOwnerServiceOptions> = {},
): LiveShareOwnerService {
  const { transport, store } = harness;
  const ends = CORE_LIVE_SHARE_HOST_INSTRUCTION_DEFINITIONS;
  const end = 'core.liveShareHost.share.end';
  const endMissing = 'core.liveShareHost.shares.endMissing';
  const settle = 'core.liveShareHost.endedShares.settle';
  const ended = 'core.liveShareHost.endedShares.list';
  return new LiveShareOwnerService({
    web: webCore(web),
    hosting: {
      refresh: () => Promise.resolve(),
      endGrant: (grantId) => transport.endGrant(grantId),
      viewingNow: (shareId) => transport.viewingNow(shareId),
    },
    hostList: {
      ...store,
      endShare: async (params) =>
        ends[end].result.parse(await asOwner(harness, end, params)).ended,
      endMissing: async () =>
        ends[endMissing].result.parse(await asOwner(harness, endMissing, {})),
      endedShares: async () =>
        CORE_LIVE_SHARE_HOST_QUERY_DEFINITIONS[ended].result.parse(
          await asOwner(harness, ended, {}),
        ).endedShares,
      settleEndedShare: async (shareId) =>
        ends[settle].result.parse(await asOwner(harness, settle, { shareId }))
          .settled,
    },
    ownerAccountId: () => OWNER_ACCOUNT,
    flagEnabled: () => true,
    hostDeviceId: () => Promise.resolve('a'.repeat(22)),
    ...options,
  });
}

export async function connectViewer(
  harness: Harness,
  grantId: string,
  helloFeatures?: readonly string[],
): Promise<Viewer> {
  const users: Record<string, string> = {
    [GRANT_A]: 'user-a',
    [GRANT_B]: 'user-b',
  };
  const viewer = createViewer(
    harness,
    grantId,
    users[grantId] ?? 'user-c',
    helloFeatures && { helloFeatures },
  );
  viewer.connection.open();
  await waitFor(() => viewer.statuses.at(-1) === 'connected');
  return viewer;
}

export function createViewerService(
  options: Partial<LiveShareViewerServiceOptions> = {},
): ViewerServiceHarness {
  const identity = generateDeviceKeyPair();
  let held: Promise<void> | null = null;
  const harness: Omit<ViewerServiceHarness, 'service'> = {
    shares: [],
    dismissable: true,
    reads: [],
    dismissed: [],
    events: [],
    banners: [],
    signal: null,
    refuseTokens: false,
    hold: () => {
      let release = (): void => undefined;
      held = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        held = null;
        release();
      };
    },
  };
  const web = webCore({
    openSharedWithMe: () => Promise.resolve(true),
    dismissSharedWithMe: (grantId) => {
      harness.dismissed.push(grantId);
      harness.shares = harness.shares.filter(
        (share) => share.grantId !== grantId,
      );
      return Promise.resolve(true);
    },
    sharedWithMe: async () => {
      const snapshot = [...harness.shares];
      harness.reads.push(snapshot.length);
      if (held) await held;
      return {
        shares: snapshot,
        nextCursor: null,
        dismissable: harness.dismissable,
      };
    },
  });
  const errors: unknown[] = [];
  relayChecks.push((): void => {
    if (harness.refuseTokens) {
      expect(errors).not.toHaveLength(0);
      for (const error of errors)
        expect(error).toEqual(new Error('live_share_unavailable'));
    } else expect(errors).toEqual([]);
  });
  const service = new LiveShareViewerService({
    web,
    identity: (): ReturnType<LiveShareViewerServiceOptions['identity']> =>
      Promise.resolve({
        identity,
        deviceInfo: (): DeviceRelayDeviceInfo => ({
          deviceId: identity.deviceId,
          name: 'Viewer',
          platform: 'linux',
          appVersion: '1.0.0',
          publicKey: identity.publicKey,
          acceptsRemoteControl: false,
        }),
      }),
    fetchToken: (): Promise<DeviceRelayTokenResponse> =>
      harness.refuseTokens
        ? Promise.reject(new Error('live_share_unavailable'))
        : new Promise<never>(() => undefined),
    isRemoval: (): boolean => harness.refuseTokens,
    createRelay: (options): RemoteRelay => idleRelay(options, errors),
    emit: (event): void => {
      harness.events.push(event);
    },
    notify: (share): void => {
      harness.banners.push(share.title);
    },
    signedIn: (): boolean => true,
    signals: (onSignal): (() => void) => {
      harness.signal = onSignal;
      return (): void => {
        harness.signal = null;
      };
    },
    ...options,
  });
  return Object.assign(harness, { service });
}

export function lastRows(
  harness: ViewerServiceHarness,
): readonly LiveShareSharedWithMeRow[] {
  for (let i = harness.events.length - 1; i >= 0; i -= 1) {
    const event = harness.events[i];
    if (event?.type === 'sharedWithMe') return event.shares;
  }
  return [];
}
