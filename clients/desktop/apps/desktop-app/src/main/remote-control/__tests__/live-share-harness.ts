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
import { filterLiveShareLayoutChats } from '../../live-share/layout-forwarding';
import { secretCheckedRange } from '../../live-share/range-check';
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

/*
 * Test harness for the live-share host golden (host-authorization.golden.test.ts).
 * Live share end to end on the host (CAN-10120): two viewers on an
 * account-aware in-memory relay, real handshakes and sessions, the real
 * core-runtime grant list, file scope and transcript projection over a real
 * worktree on disk. Viewers follow one chat and its files, see a newly
 * saved uncommitted edit, lose access one at a time, are rechecked on
 * reconnect, and never reach anything outside their one entry.
 */

export const SHARE_ID = '11111111-1111-4111-8111-111111111111';
export const GRANT_A = '22222222-2222-4222-8222-222222222222';
export const GRANT_B = '33333333-3333-4333-8333-333333333333';
/** The account that shares on the owner's computer. */
export const OWNER_ACCOUNT = 'owner-account';
export const SHARED = '7a5c0b3e-1d2f-4e6a-8b9c-0d1e2f3a4b5c';
export const NEIGHBOR = '8b6d1c4f-2e3a-4f7b-9c0d-1e2f3a4b5c6d';
export const CANARY = 'recorded-agent-secret-canary-9d1f';
/** The emails the owner entered for each grant: the names comments carry. */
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
  // A token in an ordinarily named file: shown, with the token masked.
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
  // Another root of the same scope: the worktree's chat attachments.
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
  // The shared entry's chat, until the owner hides or archives it.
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
  /** The data root the grant store writes under, for a restarted store. */
  readonly dataRoot: string;
  /** The real `core.liveShareHost.*` module over `store`. */
  readonly hostModule: ReturnType<typeof createLiveShareHostModule>;
  readonly admitted: LiveShareViewerIdentity[];
  readonly emitWatch: (item: LiveShareHostFileWatchItem) => void;
  readonly pushChat: (item: CoreChatEventsItem) => void;
  readonly watching: () => number;
  readonly chatListeners: () => number;
  readonly worktree: string;
  /** The real `core.liveShareComment.*` module, for the owner's calls. */
  readonly comments: RuntimeModule;
  /** Chats the owner's windows were told to read comments of again. */
  readonly commentChanges: string[];
  readonly ownerContext: () => CanopyHandlerContext;
  /** The owner hides the shared chat: viewers no longer see it. */
  readonly hideSharedChat: () => void;
  /** Times the owner's windows were told who is here changed (CAN-10563). */
  readonly presenceChanges: () => number;
  /**
   * The owner's own feed of the entry's chat events, the one `pushChat`
   * drives: what the owner's activity reports read (CAN-10740).
   */
  readonly subscribeChats: LiveShareChatSource['subscribe'];
}

export interface HarnessOptions {
  /** The file scope's own disk checks, to stand in for a racing change. */
  readonly fileScopeIo?: LiveShareFileScopeIo;
  /** How often open streams are admitted again (core's default otherwise). */
  readonly readmitIntervalMs?: number;
  /** Whether the host is hosting now (the transport's gate), per grant. */
  readonly active?: (grantId: string) => boolean;
  /** An error admission throws while set, as core-daemon unreachable does. */
  readonly admitFault?: () => Error | null;
  /** Every file watch fails right after it opens, as a broken watcher does. */
  readonly failWatchOnOpen?: boolean;
  /** Held while it returns false, as a slow `secretSafeView` is. */
  readonly secretSafeReady?: () => boolean;
  /** The shared entry's own name, for viewers whose hello asks for it. */
  readonly entryName?: (
    scope: LiveShareHostScope,
  ) => Promise<string | undefined>;
  /**
   * Serves the dev-server tunnel (CAN-10565): the shown ports, as the
   * owner's layout publish records them, with the real dialer and the real
   * listener checks.
   */
  readonly tunnel?: { readonly shown: LiveShareShownDevServers };
  /** The share's accepted people, for viewers whose hello asks for them. */
  readonly people?: (
    scope: LiveShareHostScope,
  ) => Promise<readonly LiveShareHelloPerson[]>;
  /** The shared entry has a second chat, `chat-2` (CAN-10563). */
  readonly secondChat?: boolean;
  /** The transport's own presence callback, as hosting passes it on. */
  readonly onPresenceChange?: () => void;
  /** A viewer reached the host or was refused (CAN-10738). */
  readonly onViewerSeen?: () => void;
  /** How long an entry stays gone before its share ends (CAN-10738). */
  readonly missingConfirmMs?: number;
}

export async function createHarness(
  options: HarnessOptions = {},
): Promise<Harness> {
  // Stable builds keep their data under `~/.canopy`, the same name as the
  // managed Cowork folder, so the data root here does too.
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
      // The owner's window check on a range read, as host-core runs it,
      // with the canary standing in for a recorded secret.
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
                  ]({ ...params, viewer } as never, context()),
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
      // As the dispatcher does: closing a stream ends it with a cancelled
      // frame, delivered at once to the same listener.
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
    onUndeliverable: (listener) => endpoint.onUndeliverable(listener),
    onLiveShareFrame: (listener) => host.onLiveShareFrame(listener),
    onLiveSharePresence: (listener) => host.onLiveSharePresence(listener),
    sendLiveShareFrame: (grantId, deviceId, payload) =>
      host.sendLiveShareFrame(grantId, deviceId, payload),
  };
  const transport = new LiveShareHostTransport({
    relay,
    identity: (): DeviceKeyPair => identity,
    core,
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
    // Stands in for secretSafeView: the recorded value never leaves.
    secretSafe: async (value): Promise<unknown> => {
      const ready = options.secretSafeReady;
      if (ready) await waitFor(ready, 60_000);
      // Bytes can't be redacted: a read whose bytes hold the value fails.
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
      return safe;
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
        sink.emit({ changeId: 'c', eventCount: 1, ...item } as never);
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
  /** Each hello the host answered, as the viewer read it. */
  readonly hellos: LiveShareHelloResult[];
  /** Each owner's dot the connection reported (CAN-10738). */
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

/**
 * A relay for the viewer's own `LiveShareViewerService` (CAN-10740): the
 * in-memory relay to this harness's host, attested as `userId`.
 */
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

/** Waits for real I/O (the grant list and files are on disk), not only the relay. */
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

/** Saves a file in the shared worktree, as the owner's editor does. */
export async function saveFile(
  harness: Harness,
  relativePath: string,
  content: string,
): Promise<void> {
  await writeFile(paths.join(harness.worktree, relativePath), content);
}

export { flushRelay };

/** Removes the harness's data root; call from `afterEach`. */
export async function disposeLiveShareHarness(): Promise<void> {
  if (dataRoot)
    await rm(paths.dirname(dataRoot), { recursive: true, force: true });
}

/** A relay that never connects; it asks for its token once when started. */
function idleRelay(options: RelayClientOptions): RemoteRelay {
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
      void options.fetchToken().catch(() => undefined);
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

/** A "Shared with you" row as the web lists it, for a viewer service. */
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
  /** What the web lists now; change it, then signal or poll. */
  shares: LiveShareSharedWithMe[];
  /** Whether the web serves `sharedWithMe.dismiss`. */
  dismissable: boolean;
  /** Reads of the list, in order. */
  readonly reads: number[];
  readonly dismissed: string[];
  readonly events: LiveShareViewerEvent[];
  readonly banners: string[];
  /** The web's push, once the service holds it. */
  signal: (() => void) | null;
  /** Holds the next list read until released. */
  hold: () => () => void;
  /** Whether the relay refuses each share a token, as for a removed grant. */
  refuseTokens: boolean;
}

/** A viewer service over a fake web and relays that never connect. */
export function createViewerService(): ViewerServiceHarness {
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
  const web: LiveShareWebCore = {
    createShare: () => Promise.reject(new Error('not used')),
    deleteShare: () => Promise.reject(new Error('not used')),
    addViewer: () => Promise.reject(new Error('not used')),
    removeViewer: () => Promise.reject(new Error('not used')),
    listViewers: () => Promise.reject(new Error('not used')),
    touchShare: () => Promise.reject(new Error('not used')),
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
  };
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
    createRelay: idleRelay,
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
  });
  return Object.assign(harness, { service });
}

/** The rows the service last told its windows. */
export function lastRows(
  harness: ViewerServiceHarness,
): readonly LiveShareSharedWithMeRow[] {
  for (let i = harness.events.length - 1; i >= 0; i -= 1) {
    const event = harness.events[i];
    if (event?.type === 'sharedWithMe') return event.shares;
  }
  return [];
}
