import type { CoreCoworkStream } from '@canopy/app-state/core-cowork';
import { CANOPY_CONNECTION_DEFAULTS } from '@canopy/core-client';
import {
  CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MARKETPLACE_QUERY_DEFINITIONS,
  CORE_CHAT_LIVE_STREAM_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  CORE_SHARING_QUERIES,
  CORE_STREAM_DEFINITIONS,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';

import {
  CANONICAL_DEFINITIONS,
  CanonicalCoreError,
} from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import { createCloudCanopyClient } from '@/lib/canopy-client/cloud-canopy-client';
import { createAccountCanopyClient } from '@/lib/canopy-client/account-canopy-client';
import { createWorkspacesCanopyClient } from '@/lib/canopy-client/workspaces-canopy-client';
import {
  buildCloudShellState,
  cloudWorkspaceLocalId,
  cloudWorktreeLocalId,
} from '@/lib/cloud-client/cloud-snapshot';
import { readWorkspaceListingOverWebCore } from '@/lib/cloud-client/web-core-workspace-listing';
import { closeWebCoreConnectionLater } from '@/components/chat/use-web-core-connection';
import {
  createWebCoreConnection,
  createWebCoreRecommendedConnectorsClient,
  webCoreOnlineOrEnded,
  webCoreRefused,
  webCoreServesRecommendedConnectors,
  webCoreUnlessRefused,
  type WebCoreConnection,
  type WebCoreConnectionSnapshot,
} from '../web-core-connection';

// The browser's web core connection over the real POST plus SSE binding
// (connectCanopyHttp, createCanopyClient, the client lease) against a test
// web core that keeps leases across its connections, as the Postgres store
// does. The fixtures stand in for the routes and their store.

const AUTHORITY = 'web-core-authority-from-handshake';
const LIST = 'core.catalog.recommendedConnectors.list';
const DISMISS = 'core.catalog.recommendedConnectors.dismiss';

interface RecommendationFixture {
  readonly operations: readonly string[];
  readonly reads: Record<string, unknown>[];
  readonly writes: Record<string, unknown>[];
  readonly holdList?: boolean;
}

interface Harness {
  readonly core: FakeLeaseCore;
  readonly http: ReturnType<typeof createHttpTestServer>;
  /** While true, every request fails as a dropped network does. */
  down: boolean;
  /** Settles a held `core.test.echo` reply, and a marketplace add. */
  readonly release: () => void;
  /** Resolves once the core received a marketplace add. */
  readonly addReached: Promise<void>;
  /** Every `core.events.ack` the core received. */
  readonly acks: Record<string, unknown>[];
  /** How many of the next acks fail as a transient outage. */
  failAcks: number;
  /** While set, every handshake is refused with it, as a misconfigured web core does. */
  refuse: CanopyErrorPayload | null;
  open(): WebCoreConnection;
}

const owners: WebCoreConnection[] = [];

function harness(
  /** A live reply stream the core serves, and the revisions it advertises. */
  live?: {
    readonly opens: Record<string, unknown>[];
    readonly schemaRevisions?: Record<string, number>;
  },
  recommendations?: RecommendationFixture,
): Harness {
  const core = new FakeLeaseCore();
  // The protocol floor, so a few renewals fit in one test.
  core.renewAfterMs = 1_000;
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reachAdd = (): void => {};
  const addReached = new Promise<void>((resolve) => {
    reachAdd = resolve;
  });
  const http = createHttpTestServer((server) => {
    const refusal = h.refuse;
    core.serve(server, {
      handlers: {
        ...(refusal === null
          ? {}
          : {
              'core.runtime.initialize': () => {
                throw new CanonicalCoreError(refusal);
              },
            }),
        'core.test.echo': async (params) => {
          if (params.text === 'held') await held;
          return { text: String(params.text), length: 1 };
        },
        ...(recommendations === undefined
          ? {}
          : {
              [LIST]: async (params: Record<string, unknown>) => {
                recommendations.reads.push(params);
                if (recommendations.holdList) await held;
                return { items: [] };
              },
              [DISMISS]: (params: Record<string, unknown>) => {
                recommendations.writes.push(params);
                const { scope, serverKey, dismissed } = params;
                return { scope, serverKey, dismissed };
              },
            }),
        'core.events.ack': (params) => {
          h.acks.push(params);
          if (h.failAcks > 0) {
            h.failAcks -= 1;
            throw new CanonicalCoreError({
              kind: 'unavailable',
              message: 'Try again.',
              retry: { kind: 'same_request' },
            });
          }
          return { acknowledgedCursor: params.cursor };
        },
        ...(live === undefined
          ? {}
          : {
              'core.chat.live.events': (params: Record<string, unknown>) => {
                live.opens.push(params);
                return { subscriptionId: 'live-1', acceptedCursor: null };
              },
              'core.chat.events': (params: Record<string, unknown>) => {
                live.opens.push(params);
                return { subscriptionId: 'events-1', acceptedCursor: null };
              },
              'core.chat.snapshot.get': (params: Record<string, unknown>) => {
                live.opens.push(params);
                return { revision: 1 };
              },
              'core.sharing.chats.sharedWithMe.list': (
                params: Record<string, unknown>,
              ) => {
                live.opens.push(params);
                return { chats: [], nextCursor: null };
              },
              'core.catalog.marketplace.sync': (
                params: Record<string, unknown>,
              ) => {
                live.opens.push(params);
                return { status: 'failed', syncError: 'x', syncGeneration: 1 };
              },
              'core.catalog.marketplace.list': () => ({ marketplaces: [] }),
              // Registers a staged marketplace once released.
              'core.catalog.marketplace.add': async (
                params: Record<string, unknown>,
              ) => {
                live.opens.push(params);
                reachAdd();
                await held;
                return {
                  created: true,
                  marketplace: {
                    marketplaceId: 'm-1',
                    displayName: 'Acme plugins',
                    owner: { type: 'user', id: 'u-7', name: null },
                    source: {
                      type: 'github',
                      owner: 'acme',
                      repo: 'plugins',
                      ref: 'main',
                      skill: null,
                    },
                    pinnedRevision: null,
                    syncStatus: 'pending',
                    lastSyncAt: null,
                    lastSyncError: null,
                    plugins: [],
                    actions: { update: true, remove: true },
                  },
                  sync: {
                    status: 'preview',
                    applied: false,
                    revision: 'a'.repeat(40),
                    diff: { added: [], removed: [], changed: [] },
                    plugins: [],
                    syncGeneration: 4,
                  },
                };
              },
              'core.catalog.marketplace.delete': (
                params: Record<string, unknown>,
              ) => {
                live.opens.push(params);
                return { marketplaceId: params.marketplaceId, deleted: true };
              },
            }),
      },
      initialize: {
        capabilities: {
          operations: [
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            'core.test.echo',
            'core.events.ack',
            ...(recommendations?.operations ?? []),
            ...(live === undefined
              ? []
              : [
                  'core.chat.snapshot.get',
                  'core.sharing.chats.sharedWithMe.list',
                  'core.catalog.marketplace.sync',
                  'core.catalog.marketplace.list',
                  'core.catalog.marketplace.add',
                  'core.catalog.marketplace.delete',
                ]),
          ],
          events: [],
          streams: [
            'core.test.ticks',
            ...(live === undefined
              ? []
              : ['core.chat.live.events', 'core.chat.events']),
          ],
          ...(live?.schemaRevisions === undefined
            ? {}
            : { schemaRevisions: live.schemaRevisions }),
        },
        runtime: {
          runtimeId: 'helm-release',
          hostId: 'cluster',
          authorityId: AUTHORITY,
          profile: 'core+worker',
          daemonEpoch: 'web-core-cursor-1',
          protocolVersions: [1],
          state: 'ready',
          buildVersion: 'test',
        },
      },
    });
    return true;
  });
  const h: Harness = {
    core,
    http,
    down: false,
    release: () => release(),
    addReached,
    acks: [],
    failAcks: 0,
    refuse: null,
    open: () => {
      const owner = createWebCoreConnection({
        // fetchBackendUrl takes the path after `/api`.
        fetch: (path, init) =>
          h.down
            ? Promise.reject(new TypeError('Failed to fetch'))
            : http.fetch(`/api${path}`, init),
        ...(recommendations === undefined
          ? {
              definitions:
                live === undefined
                  ? CANONICAL_DEFINITIONS
                  : {
                      ...CANONICAL_DEFINITIONS,
                      queries: {
                        ...CANONICAL_DEFINITIONS.queries,
                        'core.chat.snapshot.get':
                          CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'],
                        'core.sharing.chats.sharedWithMe.list':
                          CORE_SHARING_QUERIES[
                            'core.sharing.chats.sharedWithMe.list'
                          ],
                        ...CORE_CATALOG_MARKETPLACE_QUERY_DEFINITIONS,
                      },
                      instructions: {
                        ...CANONICAL_DEFINITIONS.instructions,
                        ...CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS,
                      },
                      streams: {
                        ...CANONICAL_DEFINITIONS.streams,
                        ...CORE_CHAT_LIVE_STREAM_DEFINITIONS,
                        'core.chat.events':
                          CORE_STREAM_DEFINITIONS['core.chat.events'],
                      },
                    },
            }
          : {}),
      });
      owners.push(owner);
      return owner;
    },
  };
  return h;
}

/** Resolves with the first snapshot that passes `check`. */
function until(
  owner: WebCoreConnection,
  check: (snapshot: WebCoreConnectionSnapshot) => boolean,
): Promise<WebCoreConnectionSnapshot> {
  return new Promise((resolve) => {
    const test = (): boolean => {
      if (!check(owner.getSnapshot())) return false;
      resolve(owner.getSnapshot());
      return true;
    };
    if (test()) return;
    const stop = owner.subscribe(() => {
      if (test()) stop();
    });
  });
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

describe('browser web core connection (CAN-6091)', () => {
  it('serves the signed-in account recommendation read and keyed dismissal over the browser web core', async () => {
    const fixture: RecommendationFixture = {
      operations: [LIST, DISMISS],
      reads: [],
      writes: [],
    };
    const owner = harness(undefined, fixture).open();
    await until(owner, (snapshot) => snapshot.state === 'online');
    expect(webCoreServesRecommendedConnectors(owner)).toBe(true);
    const recommendedConnectors = createWebCoreRecommendedConnectorsClient(
      owner,
      () => true,
    );
    const account = createAccountCanopyClient({ recommendedConnectors });
    expect(account.capabilities.recommendedConnectors).toBe(true);
    const port = account.recommendedConnectors;
    if (port === undefined) throw new Error('No account recommendation port.');
    await expect(port.list({ projectId: 'project-1' })).resolves.toEqual({
      items: [],
    });
    expect(fixture.reads).toEqual([{ projectId: 'project-1' }]);
    const intent = {
      scope: { kind: 'project' as const, projectId: 'project-1' },
      serverKey: 'linear',
      dismissed: true,
    };
    await expect(
      port.dismiss({ ...intent, idempotencyKey: 'not-now-1' }),
    ).resolves.toEqual(intent);
    expect(fixture.writes).toEqual([
      { ...intent, _meta: { idempotencyKey: 'not-now-1' } },
    ]);
  });

  it('discards recommendation replies from an earlier auth generation of the same account', async () => {
    const oldFixture: RecommendationFixture = {
      operations: [LIST, DISMISS],
      reads: [],
      writes: [],
      holdList: true,
    };
    const h = harness(undefined, oldFixture);
    const old = h.open();
    await until(old, (snapshot) => snapshot.state === 'online');
    let authGeneration = 'first-session';
    const previous = createWebCoreRecommendedConnectorsClient(
      old,
      () => authGeneration === 'first-session',
    );
    const result = expect(previous.list()).rejects.toMatchObject({
      payload: { kind: 'cancelled' },
    });
    await waitFor(() => oldFixture.reads.length === 1);
    authGeneration = 'renewed-session';
    h.release();
    await result;
    await expect(previous.list()).rejects.toMatchObject({
      payload: { kind: 'cancelled' },
    });
    expect(oldFixture.reads).toHaveLength(1);
    await old.close();
    const current = h.open();
    await until(current, (snapshot) => snapshot.state === 'online');
    const next = createWebCoreRecommendedConnectorsClient(
      current,
      () => authGeneration === 'renewed-session',
    );
    await expect(next.list()).resolves.toEqual({ items: [] });
  });

  it('keeps recommendations unavailable offline or when the manifest lacks dismissal', async () => {
    const fixture: RecommendationFixture = {
      operations: [LIST],
      reads: [],
      writes: [],
    };
    const h = harness(undefined, fixture);
    const owner = h.open();
    await until(owner, (snapshot) => snapshot.state === 'online');
    expect(webCoreServesRecommendedConnectors(owner)).toBe(false);
    expect(
      createAccountCanopyClient({}).capabilities.recommendedConnectors,
    ).toBe(false);
    const port = createWebCoreRecommendedConnectorsClient(owner, () => true);
    await expect(
      port.dismiss({
        scope: { kind: 'organization', organizationId: 'org-1' },
        serverKey: 'linear',
        dismissed: true,
        idempotencyKey: 'not-now-1',
      }),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    expect(fixture.writes).toEqual([]);

    h.down = true;
    h.http.end('c-1');
    await until(owner, (snapshot) => snapshot.state === 'offline');
    expect(webCoreServesRecommendedConnectors(owner)).toBe(false);
    await expect(port.list()).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(fixture.reads).toEqual([]);
  });

  it('connects under the handshake authority and keeps its lease renewed', async () => {
    const h = harness();
    const owner = h.open();
    expect(owner.getSnapshot().state).toBe('connecting');

    const online = await until(owner, (s) => s.state === 'online');
    expect(online).toEqual({
      state: 'online',
      authorityId: AUTHORITY,
      generation: 1,
      error: null,
    });
    expect(owner.signal.aborted).toBe(false);
    const [acquire] = h.core.callsOf('core.client.lease.acquire');
    expect(acquire.params).toMatchObject({
      interfaceKind: 'http',
      renewalIntervalMs: 30_000,
    });

    // Renewals follow each reply's renewAfterMs, on the same connection.
    await waitFor(() => h.core.callsOf('core.client.lease.renew').length >= 2);
    expect(
      h.core
        .callsOf('core.client.lease.renew')
        .every((call) => call.connection === 0),
    ).toBe(true);
    expect(h.http.connectionIds()).toEqual(['c-1']);

    await expect(
      owner.invoker.request('core.test.echo', { text: 'hi' }),
    ).resolves.toEqual({ ok: true, value: { text: 'hi', length: 1 } });
    // The connection's own operations are not the invoker's.
    await expect(
      owner.invoker.request('core.client.lease.release', {
        reason: 'normal_shutdown',
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
  });

  it('replays a lost acquire with its key after a drop, so one lease results', async () => {
    const h = harness();
    // The core commits the first acquire, but its reply never arrives.
    let lose = (): void => {};
    h.core.script('core.client.lease.acquire', {
      deliver: new Promise<void>((resolve) => {
        lose = resolve;
      }),
      fail: {
        kind: 'unavailable',
        message: 'Reply lost.',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    const owner = h.open();
    await waitFor(
      () => h.core.callsOf('core.client.lease.acquire').length === 1,
    );
    // A deploy or lapse ends the connection mid-reply.
    h.http.end('c-1');
    lose();

    await until(owner, (s) => s.state === 'online');
    const acquires = h.core.callsOf('core.client.lease.acquire');
    const keys = new Set(acquires.map((call) => JSON.stringify(call.params)));
    expect(acquires.length).toBeGreaterThanOrEqual(2);
    expect(keys.size).toBe(1);
    expect(h.core.leases.size).toBe(1);
    expect(owner.getSnapshot().generation).toBe(1);
  });

  it('is offline with no cached data while the network is down, and a reconnect is a new generation', async () => {
    const h = harness();
    const owner = h.open();
    await until(owner, (s) => s.state === 'online');
    await expect(
      owner.invoker.request('core.test.echo', { text: 'before' }),
    ).resolves.toMatchObject({ ok: true });
    const firstSignal = owner.signal;

    h.down = true;
    h.http.end('c-1');
    const offline = await until(owner, (s) => s.state === 'offline');
    expect(offline.authorityId).toBe(AUTHORITY);
    expect(offline.error?.kind).toBe('unavailable');
    expect(firstSignal.aborted).toBe(true);
    expect(owner.signal.aborted).toBe(true);
    // Nothing is served from a cache: calls fail, streams refuse to open.
    await expect(
      owner.invoker.request('core.test.echo', { text: 'before' }),
    ).resolves.toMatchObject({ ok: false, error: { kind: 'unavailable' } });
    await expect(
      owner.invoker.openStream('core.test.ticks', { count: 1 }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });

    h.down = false;
    const back = await until(owner, (s) => s.state === 'online');
    expect(back).toEqual({
      state: 'online',
      authorityId: AUTHORITY,
      generation: 2,
      error: null,
    });
    expect(owner.signal.aborted).toBe(false);
    await expect(
      owner.invoker.request('core.test.echo', { text: 'after' }),
    ).resolves.toEqual({ ok: true, value: { text: 'after', length: 1 } });
    const stream = await owner.invoker.openStream('core.test.ticks', {
      count: 1,
    });
    await expect(stream.next()).resolves.toMatchObject({
      done: false,
      value: { kind: 'item', item: { tick: 0 } },
    });
  });

  it('retries a failed stream acknowledgement with one loop per stream, so the stream never stalls', async () => {
    const h = harness();
    h.failAcks = 2;
    const owner = h.open();
    await until(owner, (s) => s.state === 'online');
    const stream = await owner.invoker.openStream('core.test.ticks', {
      count: 2,
      hold: true,
    });
    await expect(stream.next()).resolves.toMatchObject({ done: false });
    const second = await stream.next();
    const cursor =
      !second.done &&
      typeof second.value === 'object' &&
      second.value !== null &&
      'cursor' in second.value
        ? second.value.cursor
        : undefined;
    if (cursor === undefined) throw new Error('The stream sent no item.');
    // Acks are cumulative: a second item joins the failing ack's loop
    // instead of starting another one against a struggling core.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(h.acks).toHaveLength(1);
    await waitFor(() => h.acks.length >= 3);
    expect(h.acks.slice(1)).toEqual([
      expect.objectContaining({ cursor }),
      expect.objectContaining({ cursor }),
    ]);
    await stream.close();
  });

  it('asks for the highest live reply revision both it and the web core read (CAN-6116, CAN-6924)', async () => {
    const scope = { workspaceId: 'ws-1', worktreeId: 'task-1', chatId: 'c-1' };
    for (const [schemaRevisions, expected] of [
      [undefined, { scope }],
      [{ 'core.chat.live.events': 2 }, { scope, revision: 2 }],
      [{ 'core.chat.live.events': 3 }, { scope, revision: 3 }],
    ] as const) {
      const opens: Record<string, unknown>[] = [];
      const owner = harness({
        opens,
        ...(schemaRevisions === undefined ? {} : { schemaRevisions }),
      }).open();
      await until(owner, (s) => s.state === 'online');
      const stream = await owner.invoker.openStream('core.chat.live.events', {
        scope,
      });
      expect(opens).toEqual([expect.objectContaining(expected)]);
      expect(Object.keys(opens[0] ?? {}).sort()).toEqual(
        Object.keys(expected).sort(),
      );
      await stream.close();
    }
  });

  it('asks for the highest chat events revision both it and the web core read, so a revision 3 web core still sends meters (CAN-6746)', async () => {
    const scope = { projectId: 'ws-1', worktreeId: 'task-1' };
    for (const [advertised, expected] of [
      [undefined, { scope }],
      [2, { scope, revision: 2 }],
      [3, { scope, revision: 3 }],
      [5, { scope, revision: 5 }],
      [6, { scope, revision: 5 }],
    ] as const) {
      const opens: Record<string, unknown>[] = [];
      const owner = harness({
        opens,
        ...(advertised === undefined
          ? {}
          : { schemaRevisions: { 'core.chat.events': advertised } }),
      }).open();
      await until(owner, (s) => s.state === 'online');
      const stream = await owner.invoker.openStream('core.chat.events', {
        scope,
      });
      expect(opens).toEqual([expect.objectContaining(expected)]);
      expect(Object.keys(opens[0] ?? {}).sort()).toEqual(
        Object.keys(expected).sort(),
      );
      await stream.close();
    }
  });

  it("asks for chat events revision 6 when a shared chat's recipient names their chat, and the shared-with-me list's tasks at revision 2 (CAN-6924)", async () => {
    const scope = { projectId: 'ws-1', worktreeId: 'task-1', chatId: 'c-1' };
    const opens: Record<string, unknown>[] = [];
    const owner = harness({
      opens,
      schemaRevisions: {
        'core.chat.events': 6,
        'core.sharing.chats.sharedWithMe.list': 2,
      },
    }).open();
    await until(owner, (s) => s.state === 'online');
    const stream = await owner.invoker.openStream('core.chat.events', {
      scope,
    });
    await owner.invoker.request('core.sharing.chats.sharedWithMe.list', {
      organizationId: '00000000-0000-4000-8000-0000000000e1',
    });
    expect(opens).toEqual([
      { scope, revision: 6 },
      { organizationId: '00000000-0000-4000-8000-0000000000e1', revision: 2 },
    ]);
    await stream.close();
  });

  it("lets /chat's add in flight land when the page unmounts, and its staged cleanup go out (CAN-6924)", async () => {
    const opens: Record<string, unknown>[] = [];
    const h = harness({
      opens,
      schemaRevisions: { 'core.catalog.marketplace.sync': 2 },
    });
    const owner = h.open();
    await until(owner, (s) => s.state === 'online');
    const context = { isCurrent: () => true, canCleanup: () => true };
    const sources = createCloudCanopyClient({
      shellState: buildCloudShellState([], [], {}),
      marketplaceSourcesSupported: true,
      marketplaceSourceAddContext: context,
      webCoreEnabled: true,
      webCore: () => owner,
    }).marketplaceSources;
    if (!sources?.createAddSession) throw new Error('no marketplace add');
    const add = sources.createAddSession(context);
    const running = add.submit('acme/plugins@main');
    await h.addReached;
    // Leaving /chat closes its dialog, then its connection.
    await add.cancel();
    const closing = closeWebCoreConnectionLater(owner);
    h.release();
    await running;
    await closing;
    expect(opens).toContainEqual({
      marketplaceId: 'm-1',
      staged: true,
      expectedSyncGeneration: 4,
    });
    expect(owner.getSnapshot().state).toBe('closed');
  });

  it("closes once the cap passes, though a held write never settles, and a sign-out or a close with nothing held doesn't wait (CAN-6924)", async () => {
    const never = (): Promise<never> => new Promise<never>(() => undefined);
    const capped = harness().open();
    await until(capped, (s) => s.state === 'online');
    void capped.keepOpen?.(never);
    await closeWebCoreConnectionLater(capped, undefined, 50);
    expect(capped.getSnapshot().state).toBe('closed');
    // A sign-out closes at once, held or not (the cap here is 30 s).
    const signedOut = harness().open();
    await until(signedOut, (s) => s.state === 'online');
    void signedOut.keepOpen?.(never);
    await closeWebCoreConnectionLater(signedOut, 'sign_out');
    expect(signedOut.getSnapshot().state).toBe('closed');
    // Nothing held: closed one microtask later, as before.
    const idle = harness().open();
    await until(idle, (s) => s.state === 'online');
    void closeWebCoreConnectionLater(idle);
    await Promise.resolve();
    expect(idle.getSnapshot().state).toBe('closed');
    expect(typeof capped.keepOpen).toBe('function');
  });

  it("asks for marketplace sync revision 2, each plugin's audit, only when the web core advertises it (CAN-6924)", async () => {
    // An older web core's strict params would refuse an unadvertised revision.
    const params = {
      marketplaceId: '00000000-0000-4000-8000-0000000000d1',
      mode: 'preview',
      expectedRevision: null,
    };
    for (const [schemaRevisions, expected] of [
      [undefined, params],
      [{ 'core.catalog.marketplace.sync': 1 }, params],
      [{ 'core.catalog.marketplace.sync': 2 }, { ...params, revision: 2 }],
    ] as const) {
      const opens: Record<string, unknown>[] = [];
      const owner = harness({
        opens,
        ...(schemaRevisions === undefined ? {} : { schemaRevisions }),
      }).open();
      await until(owner, (s) => s.state === 'online');
      expect(
        await owner.invoker.request('core.catalog.marketplace.sync', params),
      ).toMatchObject({ ok: true });
      expect(opens).toEqual([expected]);
    }
  });

  it("asks for snapshot revision 2, the chat's Core session, only when the web core advertises it (CAN-6509)", async () => {
    const scope = { workspaceId: 'ws-1', worktreeId: 'task-1' };
    for (const [schemaRevisions, expected] of [
      [undefined, { scope, chatId: 'c-1' }],
      [{ 'core.chat.snapshot.get': 2 }, { scope, chatId: 'c-1', revision: 2 }],
    ] as const) {
      const opens: Record<string, unknown>[] = [];
      const owner = harness({
        opens,
        ...(schemaRevisions === undefined ? {} : { schemaRevisions }),
      }).open();
      await until(owner, (s) => s.state === 'online');
      await owner.invoker.request('core.chat.snapshot.get', {
        scope,
        chatId: 'c-1',
      });
      expect(opens).toEqual([expect.objectContaining(expected)]);
      expect(Object.keys(opens[0] ?? {}).sort()).toEqual(
        Object.keys(expected).sort(),
      );
    }
  });

  it('asks for the conversation, at snapshot revision 3, only when the web core advertises it, and otherwise reads as before (CAN-6863)', async () => {
    const scope = { workspaceId: 'ws-1', worktreeId: 'task-1' };
    for (const [schemaRevisions, expected] of [
      [undefined, { scope, chatId: 'c-1' }],
      [{ 'core.chat.snapshot.get': 2 }, { scope, chatId: 'c-1', revision: 2 }],
      [
        { 'core.chat.snapshot.get': 3 },
        { scope, chatId: 'c-1', revision: 3, conversation: true },
      ],
    ] as const) {
      const opens: Record<string, unknown>[] = [];
      const owner = harness({
        opens,
        ...(schemaRevisions === undefined ? {} : { schemaRevisions }),
      }).open();
      await until(owner, (s) => s.state === 'online');
      await owner.invoker.request('core.chat.snapshot.get', {
        scope,
        chatId: 'c-1',
        conversation: true,
      });
      expect(opens).toEqual([expect.objectContaining(expected)]);
      expect(Object.keys(opens[0] ?? {}).sort()).toEqual(
        Object.keys(expected).sort(),
      );
    }
  });

  it('drops the previous account on close: its lease is released and late replies and frames are ignored', async () => {
    const h = harness();
    const previous = h.open();
    await until(previous, (s) => s.state === 'online');
    const late = previous.invoker.request('core.test.echo', { text: 'held' });
    const stream: CoreCoworkStream = await previous.invoker.openStream(
      'core.test.ticks',
      { count: 0, hold: true },
    );
    const pending = stream.next();
    const seen: string[] = [];
    previous.subscribe(() => seen.push(previous.getSnapshot().state));
    await waitFor(() =>
      h.core
        .callsOf('core.client.lease.renew')
        .some((call) => call.connection === 0),
    );

    // The reply lands while the lease is being released, before the
    // connection ends: it still belongs to the previous account.
    const closing = previous.close('sign_out');
    h.release();
    await closing;
    await expect(late).resolves.toMatchObject({
      ok: false,
      error: { kind: 'cancelled' },
    });
    await expect(pending).resolves.toEqual({ done: true });
    await expect(stream.next()).resolves.toEqual({ done: true });
    expect(previous.getSnapshot().state).toBe('closed');
    expect(seen).toEqual(['closed']);
    expect(h.core.callsOf('core.client.lease.release')).toEqual([
      expect.objectContaining({ params: { reason: 'sign_out' } }),
    ]);
    await expect(
      previous.invoker.request('core.test.echo', { text: 'x' }),
    ).resolves.toMatchObject({ ok: false, error: { kind: 'cancelled' } });

    // The next account's connection starts from nothing.
    const next = h.open();
    await expect(until(next, (s) => s.state === 'online')).resolves.toEqual({
      state: 'online',
      authorityId: AUTHORITY,
      generation: 1,
      error: null,
    });
  });

  it('registers in the /chat composite under the handshake authority, failing closed while offline', async () => {
    const h = harness();
    const owner = h.open();
    const composite = createWorkspacesCanopyClient({
      cloud: null,
      remote: null,
      isRemoteCommandEligible: () => false,
    });
    // Flag off: nothing is registered.
    expect(composite.webCoreConnection()).toBeNull();
    composite.setWebCore(owner);
    await until(owner, (s) => s.state === 'online');
    expect(composite.webCoreConnection()).toBe(owner);

    h.down = true;
    h.http.end('c-1');
    await until(owner, (s) => s.state === 'offline');
    expect(composite.webCoreConnection()).toBeNull();
    h.down = false;
    await until(owner, (s) => s.state === 'online');
    expect(composite.webCoreConnection()).toBe(owner);

    composite.setWebCore(null);
    expect(composite.webCoreConnection()).toBeNull();
    composite.dispose();
  });

  const PROJECT = '11111111-1111-4111-8111-111111111111';
  const CHAT = '22222222-2222-4222-8222-222222222222';
  /** The /chat composite over a real cloud child holding one project. */
  function cloudComposite() {
    const shellState = buildCloudShellState(
      [
        {
          externalId: PROJECT,
          name: 'Notes',
          description: null,
          color: null,
          coreSandboxId: null,
          createdAtMs: 1,
          retainedChatCount: 0,
          deletionRetentionDays: 30,
          executionKind: 'COWORK',
          chats: [
            {
              externalId: CHAT,
              title: 'Task',
              taskChatExternalId: null,
              modelDefinitionId: null,
              thinkingLevel: null,
              coreAgentSessionId: `session-${CHAT}`,
              createdAtMs: 1,
            },
          ],
        },
      ],
      [],
      {},
    );
    const composite = createWorkspacesCanopyClient({
      cloud: createCloudCanopyClient({ shellState }),
      remote: null,
      isRemoteCommandEligible: () => false,
    });
    const roots = () =>
      composite.query('file.roots', {
        projectId: cloudWorkspaceLocalId(PROJECT),
        worktreeId: cloudWorktreeLocalId(CHAT),
      });
    const listed = async () =>
      (await composite.query('session.snapshot', {})).workspaces.map(
        (workspace) => workspace.localId,
      );
    return { composite, roots, listed };
  }

  it('serves the cloud child under the handshake authority, with no placeholder and the last rows kept offline (CAN-6092)', async () => {
    const h = harness();
    const owner = h.open();
    const { composite, roots, listed } = cloudComposite();
    // Flag off: the placeholder serves the cloud child.
    await expect(roots()).resolves.toHaveLength(1);

    composite.setWebCore(owner);
    await until(owner, (s) => s.state === 'online');
    await expect(roots()).resolves.toHaveLength(1);
    expect(composite.webCoreConnection()).toBe(owner);

    // Offline: no placeholder answers for the connection, so cloud calls
    // fail closed, while the rows last confirmed stay listed (CAN-6093).
    h.down = true;
    h.http.end('c-1');
    await until(owner, (s) => s.state === 'offline');
    await expect(roots()).rejects.toThrow('cloud workspaces are unavailable');
    await expect(listed()).resolves.toEqual([cloudWorkspaceLocalId(PROJECT)]);

    h.down = false;
    await until(owner, (s) => s.state === 'online');
    await expect(roots()).resolves.toHaveLength(1);

    // Without the connection the placeholder serves the child again.
    composite.setWebCore(null);
    await expect(roots()).resolves.toHaveLength(1);
    composite.dispose();
  });

  it('serves no cloud call and lists no cloud row on an offline start, until the connection is first online (CAN-6092)', async () => {
    const h = harness();
    h.down = true;
    const owner = h.open();
    const { composite, roots, listed } = cloudComposite();
    composite.setWebCore(owner);
    await until(owner, (s) => s.state === 'offline');
    // The placeholder stops serving once the connection first settles.
    await expect(roots()).rejects.toThrow('cloud workspaces are unavailable');
    await expect(listed()).resolves.toEqual([]);

    h.down = false;
    await until(owner, (s) => s.state === 'online');
    await expect(roots()).resolves.toHaveLength(1);
    await expect(listed()).resolves.toEqual([cloudWorkspaceLocalId(PROJECT)]);
    composite.dispose();
  });

  // What a deployment missing the web core's identity inputs answers every
  // handshake with (CAN-6859).
  const MISCONFIGURED: CanopyErrorPayload = {
    kind: 'unavailable',
    message: 'The web core identity is not configured.',
    retry: { kind: 'never' },
  };

  it('ends on a refusal it must not retry, so readers take the routes and the REST rows stay listed in either order (CAN-6859)', async () => {
    for (const order of ['refusal first', 'rows first'] as const) {
      const h = harness();
      h.refuse = MISCONFIGURED;
      const { composite, roots, listed } = cloudComposite();
      const owner = h.open();
      if (order === 'rows first') composite.setWebCore(owner);
      await webCoreOnlineOrEnded(owner);
      if (order === 'refusal first') composite.setWebCore(owner);
      const refused = owner.getSnapshot();
      expect(refused).toMatchObject({
        state: 'offline',
        generation: 0,
        error: { kind: 'unavailable', retry: { kind: 'never' } },
      });
      expect(webCoreRefused(refused)).toBe(true);
      // Project and worktree actions take their routes, as with the flag off.
      expect(webCoreUnlessRefused(owner)).toBeNull();
      // The listing reads the route instead, and the cloud child serves its rows.
      await expect(readWorkspaceListingOverWebCore(owner)).resolves.toBeNull();
      await expect(roots()).resolves.toHaveLength(1);
      await expect(listed()).resolves.toEqual([cloudWorkspaceLocalId(PROJECT)]);
      // No retry: one handshake, however long the page stays open.
      await new Promise((resolve) =>
        setTimeout(resolve, 3 * CANOPY_CONNECTION_DEFAULTS.retryInitialDelayMs),
      );
      expect(h.core.servers).toHaveLength(1);
      composite.dispose();
    }
  });

  it('serves the REST rows again once a start that failed retryably is then refused for good (CAN-6859)', async () => {
    const h = harness();
    h.refuse = { ...MISCONFIGURED, retry: { kind: 'same_request' } };
    const { composite, roots, listed } = cloudComposite();
    const owner = h.open();
    composite.setWebCore(owner);
    await until(owner, (s) => s.state === 'offline');
    // An offline start fences the placeholder, as before.
    await expect(listed()).resolves.toEqual([]);
    h.refuse = MISCONFIGURED;
    await webCoreOnlineOrEnded(owner);
    expect(webCoreRefused(owner.getSnapshot())).toBe(true);
    await expect(roots()).resolves.toHaveLength(1);
    await expect(listed()).resolves.toEqual([cloudWorkspaceLocalId(PROJECT)]);
    composite.dispose();
  });

  it('is not refused for good while a refusal is retryable or the session is gone, so the offline state stays (CAN-6859)', async () => {
    const h = harness();
    h.refuse = { ...MISCONFIGURED, retry: { kind: 'same_request' } };
    const retrying = h.open();
    const outage = await until(retrying, (s) => s.state === 'offline');
    expect(webCoreRefused(outage)).toBe(false);
    // A retrying outage keeps the connection, so its actions fail closed.
    expect(webCoreUnlessRefused(retrying)).toBe(retrying);
    await waitFor(() => h.core.servers.length >= 2);
    h.refuse = null;
    await until(retrying, (s) => s.state === 'online');

    // The connections route answers a lost session 401: unauthenticated, ended.
    const signedOut = createWebCoreConnection({
      fetch: async () =>
        Response.json(
          { error: { kind: 'unauthenticated', message: 'Log in.' } },
          { status: 401 },
        ),
    });
    owners.push(signedOut);
    await webCoreOnlineOrEnded(signedOut);
    expect(signedOut.getSnapshot()).toMatchObject({
      state: 'offline',
      error: { kind: 'unauthenticated' },
    });
    expect(webCoreRefused(signedOut.getSnapshot())).toBe(false);
  });
});
