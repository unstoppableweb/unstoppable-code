import {
  createCoreCoworkStore,
  type CoreCoworkInvoker,
  type CoreCoworkStoreOptions,
} from '@canopy/app-state/core-cowork';
import { recordSidebarWorktreeRow } from '@/components/remote-control/sidebar/sidebar-worktree-rows';
import { pinWebCoreCloudChatThread } from '@/lib/web-core-client/cloud-chat-threads';
import {
  activeBindingChatIds,
  boundCloudChatIds,
  collapsedGroupWorktreeIds,
  createWebCoreBackgroundChats,
  cloudBindingSets,
  listedV2ChatIds,
  parkedWorkReads,
  webCoreActiveTaskChatIds,
  webCoreStreamingChatIds,
  WORKING_TASK_READ_INTERVAL_MS,
  type WebCoreBackgroundChatsState,
} from '../web-core-background-chats';

// With `canopy-web-core-client` on, only the chats that need a REST binding
// keep one; a background cowork chat's rail state comes from the web core's
// task list instead (CAN-6092).

const summary = (
  chatId: string,
  worktreeLocalId: string,
): {
  chatId: string;
  workspaceLocalId: string;
  worktreeLocalId: string;
} => ({ chatId, workspaceLocalId: 'cloud:ws:ws-1', worktreeLocalId });

/** 26 cowork chats, as on the staging account; one repo worktree's two. */
const COWORK = Array.from({ length: 26 }, (_, index) =>
  summary(`cloud:chat-${index}`, `cloud:task:chat-${index}`),
);
const REPO = [
  summary('cloud:repo-a', 'cloud:wt:repo-1'),
  summary('cloud:repo-b', 'cloud:wt:repo-2'),
];
const SUMMARIES = [...COWORK, ...REPO];
const V2 = new Set(SUMMARIES.map((each) => each.chatId));

describe('web core background chats (CAN-6092)', () => {
  it('flag off: every chat keeps its REST binding, as today', () => {
    expect(
      boundCloudChatIds({
        summaries: SUMMARIES,
        webCore: false,
        openChatIds: new Set(['cloud:chat-0']),
        v2ChatIds: V2,
      }).size,
    ).toBe(28);
    // Every chat is bound, so no background work is read from the web core.
    expect(
      parkedWorkReads({
        summaries: SUMMARIES,
        bound: new Set(V2),
        tasksByProject: {
          'web-core:ws-1': [
            { worktreeId: 'chat-2', state: 'running', updatedAt: 'v1' },
            { worktreeId: 'repo-a', state: 'idle', updatedAt: 'v1' },
          ],
        },
        shownWorktreeIds: new Set(['cloud:task:chat-2', 'cloud:wt:repo-1']),
        openChatIds: new Set(),
      }),
    ).toEqual([]);
  });

  // A git project's worktree root chats are web core tasks (CAN-6106), so a
  // shown repository row no longer needs a REST stream (CAN-6509).
  it('flag on: only open chats and chats not known as v2 keep one, not a shown repository row', () => {
    const bound = boundCloudChatIds({
      summaries: SUMMARIES,
      webCore: true,
      openChatIds: new Set(['cloud:chat-0', 'cloud:chat-5']),
      // A chat whose protocol is not known yet keeps its binding.
      v2ChatIds: new Set([...V2].filter((id) => id !== 'cloud:chat-9')),
    });
    expect([...bound].sort()).toEqual([
      'cloud:chat-0',
      'cloud:chat-5',
      'cloud:chat-9',
    ]);
  });

  // A chat bound only to learn its protocol stops at a v2 discovery answer,
  // with no snapshot. A chat that needs live updates must never be one.
  it('flag on: only a background chat of unknown protocol is discovery-only', () => {
    const input = {
      summaries: [
        ...SUMMARIES,
        summary('cloud:chat-2-tab', 'cloud:task:chat-2'),
      ],
      webCore: true,
      // Open: chat-0. Delivering: chat-5 (the hook adds in-flight chats here).
      openChatIds: new Set(['cloud:chat-0', 'cloud:chat-5']),
      // No protocol known for any of them, nor for background chats chat-2
      // and chat-2-tab (a working task's), chat-9 and repo-a (a shown
      // repository row's).
      v2ChatIds: new Set(
        [...V2].filter(
          (id) =>
            ![
              'cloud:chat-0',
              'cloud:chat-2',
              'cloud:chat-5',
              'cloud:chat-9',
              'cloud:repo-a',
            ].includes(id),
        ),
      ),
    };
    const sets = cloudBindingSets({ ...input, discoveringChatIds: new Set() });
    expect([...sets.discoveryOnly].sort()).toEqual([
      'cloud:chat-2',
      'cloud:chat-2-tab',
      'cloud:chat-9',
      'cloud:repo-a',
    ]);
    expect(
      cloudBindingSets({
        ...input,
        webCore: false,
        discoveringChatIds: new Set(),
      }).discoveryOnly.size,
    ).toBe(0);
  });

  // The list names each chat's protocol (CAN-6744): a background chat it
  // names v2 is never bound to learn it, so it sends no discovery read.
  it('flag on: a background chat the list names v2 keeps no binding, and one it names nothing for is discovered as before', () => {
    const listed = listedV2ChatIds([
      {
        chats: [
          { externalId: 'chat-1', protocolVersion: 2 },
          { externalId: 'chat-2', protocolVersion: 1 },
          // An older server's summary: protocol unknown.
          { externalId: 'chat-3' },
        ],
      },
    ]);
    expect(listed).toEqual(['cloud:chat-1']);
    const sets = cloudBindingSets({
      summaries: [
        summary('cloud:chat-0', 'cloud:task:chat-0'),
        summary('cloud:chat-1', 'cloud:task:chat-1'),
        summary('cloud:chat-2', 'cloud:task:chat-2'),
        summary('cloud:chat-3', 'cloud:task:chat-3'),
      ],
      webCore: true,
      openChatIds: new Set(['cloud:chat-0']),
      v2ChatIds: new Set(listed),
      discoveringChatIds: new Set(),
    });
    expect([...sets.bound].sort()).toEqual([
      'cloud:chat-0',
      'cloud:chat-2',
      'cloud:chat-3',
    ]);
    // A v1 chat's REST binding still discovers it, as today.
    expect([...sets.discoveryOnly].sort()).toEqual([
      'cloud:chat-2',
      'cloud:chat-3',
    ]);
  });

  // Its binding's own 'discovering' view holds a chat bound; that hold must
  // not turn it into a full binding, or the resource rebuilds mid-discovery
  // and the snapshot is fetched after all.
  it('a discovery-only chat stays one while its own binding discovers', () => {
    const sets = cloudBindingSets({
      summaries: SUMMARIES,
      webCore: true,
      // chat-5 also has a delivery in flight.
      openChatIds: new Set(['cloud:chat-5']),
      v2ChatIds: new Set(
        [...V2].filter((id) => id !== 'cloud:chat-9' && id !== 'cloud:chat-5'),
      ),
      // chat-12 is known v2 and still discovering: a binding mounted for it
      // now stops at discovery. One already mounted full stays full, as the
      // binding reads this only when it mounts as discovery-only.
      discoveringChatIds: new Set([
        'cloud:chat-5',
        'cloud:chat-9',
        'cloud:chat-12',
      ]),
    });
    expect([...sets.bound].sort()).toEqual([
      'cloud:chat-12',
      'cloud:chat-5',
      'cloud:chat-9',
    ]);
    expect([...sets.discoveryOnly].sort()).toEqual([
      'cloud:chat-12',
      'cloud:chat-9',
    ]);
  });

  it('the rail shows a cowork task as working while it runs, queues or waits on the user', () => {
    expect(
      webCoreActiveTaskChatIds({
        'web-core:ws-1': [
          { worktreeId: 'chat-1', state: 'running' },
          { worktreeId: 'chat-2', state: 'queued' },
          { worktreeId: 'chat-3', state: 'awaiting_user' },
          { worktreeId: 'chat-4', state: 'idle' },
          { worktreeId: 'chat-5', state: 'completed' },
          { worktreeId: 'chat-6', state: 'failed' },
        ],
      }),
    ).toEqual(['cloud:chat-1', 'cloud:chat-2', 'cloud:chat-3']);
  });
});

// The wiring the rail runs with the flag on: the task list on each new
// connection, pane pins and on-screen rows moving bindings, and the marks.
describe('web core background chats wiring (CAN-6092)', () => {
  type Entry = { readonly target: object; readonly isIntersecting: boolean };
  let report: (entries: readonly Entry[]) => void = () => {};
  class FakeIntersectionObserver {
    constructor(callback: (entries: readonly Entry[]) => void) {
      report = callback;
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  const repoRow = { id: 'repo-row' } as unknown as HTMLDivElement;
  const connect = jest.fn(async (_invoker: CoreCoworkInvoker) => {});
  const disconnect = jest.fn();
  const store = createCoreCoworkStore();
  const invoker = {} as CoreCoworkInvoker;
  let wiring = createWebCoreBackgroundChats(() => store);
  let stop: () => void = () => {};
  const settle = (): Promise<void> => Promise.resolve();
  /** The bound set the rail derives from the wiring, as in render. */
  const bound = (
    state: WebCoreBackgroundChatsState,
    extraShown: readonly string[] = [],
  ): ReadonlySet<string> =>
    boundCloudChatIds({
      summaries: SUMMARIES,
      webCore: true,
      openChatIds: new Set(['cloud:chat-0', ...state.shownChatIds]),
      v2ChatIds: V2,
    });
  /** Core's background work report, with this many live tasks. */
  const agentWork = (liveTaskCount: number) => ({
    ok: true as const,
    value: {
      controls: { stop: true, stopAll: true },
      backgroundWork: {
        liveTaskCount,
        capExpiresAt: '2026-11-11T02:00:00.000Z',
        warnAt: '2026-11-11T01:45:00.000Z',
        extendable: true,
      },
      wakeParked: null,
    },
  });
  const task = (worktreeId: string, state: string) => ({
    key: `task-${worktreeId}`,
    workspaceId: 'ws-1',
    worktreeId,
    title: worktreeId,
    state,
    updatedAt: '2026-11-11T00:00:00.000Z',
  });

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    Object.defineProperty(globalThis, 'IntersectionObserver', {
      configurable: true,
      value: FakeIntersectionObserver,
    });
    connect.mockClear();
    disconnect.mockClear();
    store.setState({ connect, disconnect, tasksByProject: {} });
    wiring = createWebCoreBackgroundChats(() => store);
    stop = wiring.start();
  });
  afterEach(() => {
    stop();
    recordSidebarWorktreeRow('cloud:ws:ws-1', 'cloud:wt:repo-1', null);
    jest.useRealTimers();
  });

  it('reads the task list again on each new connection and drops it offline', () => {
    wiring.setConnection(invoker, 1);
    wiring.setConnection(invoker, 1);
    expect(connect).toHaveBeenCalledTimes(1);
    wiring.setConnection(invoker, 2);
    expect(connect).toHaveBeenCalledTimes(2);
    disconnect.mockClear();
    wiring.setConnection(invoker, null);
    expect(disconnect).toHaveBeenCalledWith('offline');
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('lets a task list that lost a request reconnect on the connection that still stands (CAN-6442)', () => {
    // One request with no response leaves the connection open, so no new
    // generation reconnects the store: it reconnects itself on this one.
    let options: CoreCoworkStoreOptions | undefined;
    const own = createWebCoreBackgroundChats((given) => {
      options = given;
      return store;
    });
    expect(options?.reconnect?.()).toBeNull();
    own.setConnection(invoker, 1);
    expect(options?.reconnect?.()).toBe(invoker);
    own.setConnection(invoker, null);
    expect(options?.reconnect?.()).toBeNull();
  });

  it("binds a pane's chat while it is pinned, and not a repository chat whose row is on screen", async () => {
    const listener = jest.fn();
    wiring.subscribe(listener);
    expect(bound(wiring.getSnapshot()).has('cloud:chat-7')).toBe(false);
    const release = pinWebCoreCloudChatThread('cloud:chat-7');
    await settle();
    expect(listener).toHaveBeenCalled();
    expect(bound(wiring.getSnapshot()).has('cloud:chat-7')).toBe(true);
    release();
    await settle();
    expect(bound(wiring.getSnapshot()).has('cloud:chat-7')).toBe(false);

    recordSidebarWorktreeRow('cloud:ws:ws-1', 'cloud:wt:repo-1', repoRow);
    report([{ target: repoRow, isIntersecting: true }]);
    jest.advanceTimersByTime(400);
    expect(wiring.getSnapshot().shownWorktreeIds.has('cloud:wt:repo-1')).toBe(
      true,
    );
    expect(bound(wiring.getSnapshot()).has('cloud:repo-a')).toBe(false);
  });

  it("marks a git project's worktree working from its task row, with no REST binding (CAN-6509)", async () => {
    // A web core with one git project: its worktree's task is its root chat
    // repo-a (CAN-6106), in the state the test sets.
    let state = 'running';
    const gitCore = {
      request: async (method: string) =>
        method === 'core.workspace.list'
          ? {
              ok: true,
              value: {
                items: [
                  {
                    workspaceId: 'ws-1',
                    name: 'Repo',
                    kind: 'git',
                    ownerOrganizationId: null,
                    repositorySources: [],
                    settings: {},
                  },
                ],
                nextCursor: null,
              },
            }
          : {
              ok: true,
              value: {
                items: [
                  {
                    workspaceId: 'ws-1',
                    worktreeId: 'repo-a',
                    title: 'repo-a',
                    state,
                    updatedAt: '2026-11-11T00:00:00.000Z',
                    revision: 1,
                  },
                ],
                nextCursor: null,
              },
            },
      openStream: async () => ({
        next: () => new Promise<never>(() => {}),
        close: async () => {},
      }),
    } as unknown as CoreCoworkInvoker;
    // The wiring's own store, as the rail runs it.
    const own = createWebCoreBackgroundChats();
    const stopOwn = own.start();
    own.setConnection(gitCore, 1);
    await jest.advanceTimersByTimeAsync(0);
    let snapshot = own.getSnapshot();
    expect(snapshot.activeTaskChatIds).toEqual(['cloud:repo-a']);
    const set = bound(snapshot, ['cloud:wt:repo-1']);
    expect(set.has('cloud:repo-a')).toBe(false);
    expect(
      webCoreStreamingChatIds(set, snapshot.activeTaskChatIds, [
        'cloud:repo-a',
      ]),
    ).toContain('cloud:repo-a');
    // Idle: its stale bootstrap mark has no binding to settle it.
    state = 'idle';
    own.setConnection(gitCore, 2);
    await jest.advanceTimersByTimeAsync(0);
    snapshot = own.getSnapshot();
    expect(
      webCoreStreamingChatIds(
        bound(snapshot, ['cloud:wt:repo-1']),
        snapshot.activeTaskChatIds,
        ['cloud:repo-a'],
      ),
    ).toEqual([]);
    stopOwn();
  });

  it("reads a collapsed group's repository chats' background work, with no REST binding: its header shows their activity", () => {
    const collapsed = collapsedGroupWorktreeIds([
      {
        itemGroups: [
          { collapsed: true, memberIds: ['cloud:wt:repo-2'] },
          { collapsed: false, memberIds: ['cloud:wt:repo-1'] },
        ],
      },
    ]);
    const set = bound(wiring.getSnapshot(), collapsed);
    expect(set.has('cloud:repo-b')).toBe(false);
    expect(
      parkedWorkReads({
        summaries: SUMMARIES,
        bound: set,
        tasksByProject: {
          'web-core:ws-1': [task('repo-a', 'idle'), task('repo-b', 'idle')],
        },
        shownWorktreeIds: new Set(collapsed),
        openChatIds: new Set(),
      }),
    ).toEqual([
      {
        chatId: 'cloud:repo-b',
        version: '2026-11-11T00:00:00.000Z',
        state: 'idle',
      },
    ]);
  });

  it('marks a working task even when its root chat is bound, and never trusts an unbound bootstrap mark', () => {
    store.setState({
      tasksByProject: {
        'web-core:ws-1': [
          task('chat-0', 'running'),
          task('chat-2', 'running'),
          task('chat-3', 'idle'),
        ],
      },
    });
    const state = wiring.getSnapshot();
    // chat-0 is open and bound but idle; another chat of its task runs, so
    // only the task can say so. chat-4's bootstrap mark has no binding to
    // settle it.
    expect(
      webCoreStreamingChatIds(bound(state), state.activeTaskChatIds, [
        'cloud:chat-4',
        'cloud:chat-5',
      ]).sort(),
    ).toEqual(['cloud:chat-0', 'cloud:chat-2']);
    // Flag off: every bootstrap mark stands.
    expect(webCoreStreamingChatIds(null, [], ['cloud:chat-4'])).toEqual([
      'cloud:chat-4',
    ]);
  });

  it('marks a chat working while its web core thread runs a turn, with no REST stream (CAN-6509)', () => {
    // A repository chat has no cowork task; its open pane's thread says so.
    expect(
      webCoreStreamingChatIds(new Set(), [], [], ['cloud:repo-a']),
    ).toEqual(['cloud:repo-a']);
    // Flag off no thread binds; the marks stand as before.
    expect(webCoreStreamingChatIds(null, [], ['cloud:chat-4'], [])).toEqual([
      'cloud:chat-4',
    ]);
  });

  // A working task's hidden chats keep today's subagent count badge
  // (CAN-4050), from Core's background work report, with no REST stream.
  it("binds no hidden chat of a working task's worktree: its badge comes from Core (CAN-6509)", async () => {
    const request = jest.fn(async (_method: string, _params: unknown) =>
      agentWork(2),
    );
    wiring.setConnection({ request } as unknown as CoreCoworkInvoker, 1);
    store.setState({
      tasksByProject: { 'web-core:ws-1': [task('chat-2', 'running')] },
    });
    const state = wiring.getSnapshot();
    const summaries = [
      ...SUMMARIES,
      summary('cloud:chat-2-tab', 'cloud:task:chat-2'),
    ];
    const set = boundCloudChatIds({
      summaries,
      webCore: true,
      openChatIds: new Set(),
      v2ChatIds: new Set([...V2, 'cloud:chat-2-tab']),
    });
    expect(set.size).toBe(0);
    const reads = parkedWorkReads({
      summaries,
      bound: set,
      tasksByProject: state.tasksByProject,
      shownWorktreeIds: new Set(['cloud:task:chat-2']),
      openChatIds: new Set(),
    });
    expect(reads).toEqual(
      ['cloud:chat-2', 'cloud:chat-2-tab'].map((chatId) => ({
        chatId,
        version: '2026-11-11T00:00:00.000Z',
        state: 'running',
      })),
    );
    wiring.readParkedWork(reads);
    await settle();
    await settle();
    expect(request.mock.calls.map(([, params]) => params)).toEqual([
      { chatId: 'chat-2' },
      { chatId: 'chat-2-tab' },
    ]);
    expect(wiring.getSnapshot().parkedCounts.get('cloud:chat-2-tab')).toBe(2);
  });

  // Each message moves a working task's updatedAt; reading Core on each one
  // would load the web core's pool as the REST streams did.
  it("reads a working task's chat at once, then at most once per interval while it works, and at once on a state change", async () => {
    const request = jest.fn(async (_method: string, _params: unknown) =>
      agentWork(1),
    );
    wiring.setConnection({ request } as unknown as CoreCoworkInvoker, 1);
    const read = (version: string, state = 'running'): void =>
      wiring.readParkedWork([{ chatId: 'cloud:chat-2-tab', version, state }]);
    read('v0');
    expect(request).toHaveBeenCalledTimes(1);
    for (let index = 1; index <= 9; index += 1) {
      jest.advanceTimersByTime(400);
      read(`v${index}`);
    }
    expect(request).toHaveBeenCalledTimes(1);
    // The interval ends: one read for the latest change.
    jest.advanceTimersByTime(WORKING_TASK_READ_INTERVAL_MS - 9 * 400);
    expect(request).toHaveBeenCalledTimes(2);
    read('v9');
    expect(request).toHaveBeenCalledTimes(2);
    // A state change reads at once.
    read('v10', 'awaiting_user');
    expect(request).toHaveBeenCalledTimes(3);
    // A state change while a read waits reads at once and restarts the
    // interval: the waiting read is dropped.
    jest.advanceTimersByTime(1_000);
    read('v10a', 'awaiting_user');
    jest.advanceTimersByTime(1_000);
    read('v10b', 'running');
    expect(request).toHaveBeenCalledTimes(4);
    // Past the dropped read's deadline, just short of the new one.
    jest.advanceTimersByTime(WORKING_TASK_READ_INTERVAL_MS - 1);
    read('v10c', 'running');
    expect(request).toHaveBeenCalledTimes(4);
    jest.advanceTimersByTime(1);
    expect(request).toHaveBeenCalledTimes(5);
    // A chat no longer read drops its pending read.
    read('v11', 'running');
    wiring.readParkedWork([]);
    jest.advanceTimersByTime(WORKING_TASK_READ_INTERVAL_MS);
    expect(request).toHaveBeenCalledTimes(5);
    // An idle task reads on each change, as before.
    read('v12', 'idle');
    read('v13', 'idle');
    expect(request).toHaveBeenCalledTimes(7);
    await settle();
    await settle();
    expect(wiring.getSnapshot().parkedCounts.get('cloud:chat-2-tab')).toBe(1);
  });

  it("reads a parked chat's live background tasks once per task change", async () => {
    const request = jest.fn(async (_method: string, _params: unknown) => ({
      ok: true as const,
      value: {
        controls: { stop: true, stopAll: true },
        backgroundWork: {
          liveTaskCount: 2,
          capExpiresAt: '2026-11-11T02:00:00.000Z',
          warnAt: '2026-11-11T01:45:00.000Z',
          extendable: true,
        },
        wakeParked: null,
      },
    }));
    const live = { request } as unknown as CoreCoworkInvoker;
    wiring.setConnection(live, 1);
    const tasks = { 'web-core:ws-1': [task('chat-3', 'idle')] };
    const reads = parkedWorkReads({
      summaries: SUMMARIES,
      bound: new Set(['cloud:chat-0']),
      tasksByProject: tasks,
      shownWorktreeIds: new Set(['cloud:task:chat-2', 'cloud:task:chat-3']),
      openChatIds: new Set(['cloud:chat-0']),
    });
    expect(reads).toEqual([
      {
        chatId: 'cloud:chat-3',
        version: '2026-11-11T00:00:00.000Z',
        state: 'idle',
      },
    ]);
    wiring.readParkedWork(reads);
    await settle();
    await settle();
    expect(request).toHaveBeenCalledWith('core.chat.agentWork.get', {
      chatId: 'chat-3',
    });
    expect(wiring.getSnapshot().parkedCounts.get('cloud:chat-3')).toBe(2);
    wiring.readParkedWork(reads);
    expect(request).toHaveBeenCalledTimes(1);
    // A new connection reads again; a chat no longer parked drops its count.
    wiring.setConnection(live, 2);
    wiring.readParkedWork(reads);
    expect(request).toHaveBeenCalledTimes(2);
    wiring.readParkedWork([]);
    expect(wiring.getSnapshot().parkedCounts.size).toBe(0);
  });

  it('reads parked work only for rows on screen or an open chat, and an off-screen one once its row shows (CAN-6096)', async () => {
    // A reload with 26 idle cowork tasks read every one at once, starving
    // the web core's pool; only the rail's shown rows and the open chat's
    // worktree, whose tab strip shows each tab's badge, need one.
    const request = jest.fn(async (_method: string, _params: unknown) => ({
      ok: true as const,
      value: {
        controls: { stop: true, stopAll: true },
        backgroundWork: null,
        wakeParked: null,
      },
    }));
    wiring.setConnection({ request } as unknown as CoreCoworkInvoker, 1);
    const tasks = {
      'web-core:ws-1': COWORK.map((_, index) => task(`chat-${index}`, 'idle')),
    };
    const rows = new Map(
      [1, 2, 9].map((index) => [
        index,
        { id: `row-${index}` } as unknown as HTMLDivElement,
      ]),
    );
    const rowOf = (index: number): HTMLDivElement =>
      rows.get(index) as HTMLDivElement;
    for (const index of [1, 2, 9])
      recordSidebarWorktreeRow(
        'cloud:ws:ws-1',
        `cloud:task:chat-${index}`,
        rowOf(index),
      );
    const readShown = (): void =>
      wiring.readParkedWork(
        parkedWorkReads({
          // chat-0 is open, its row off screen: its thread counts its work,
          // and its unbound tab is still read.
          summaries: [
            ...SUMMARIES,
            summary('cloud:chat-0-tab', 'cloud:task:chat-0'),
          ],
          bound: bound(wiring.getSnapshot()),
          tasksByProject: tasks,
          shownWorktreeIds: wiring.getSnapshot().shownWorktreeIds,
          openChatIds: new Set(['cloud:chat-0']),
        }),
      );
    report([
      { target: rowOf(1), isIntersecting: true },
      { target: rowOf(2), isIntersecting: true },
    ]);
    jest.advanceTimersByTime(400);
    readShown();
    expect(request.mock.calls.map(([, params]) => params)).toEqual([
      { chatId: 'chat-0-tab' },
      { chatId: 'chat-1' },
      { chatId: 'chat-2' },
    ]);
    report([{ target: rowOf(9), isIntersecting: true }]);
    jest.advanceTimersByTime(400);
    readShown();
    expect(request).toHaveBeenCalledTimes(4);
    expect(request).toHaveBeenLastCalledWith('core.chat.agentWork.get', {
      chatId: 'chat-9',
    });
    for (const index of [1, 2, 9])
      recordSidebarWorktreeRow(
        'cloud:ws:ws-1',
        `cloud:task:chat-${index}`,
        null,
      );
  });

  it('a parked read answers only the entry that asked, not one recreated at the same task version', async () => {
    const answers: ((count: number) => void)[] = [];
    const request = jest.fn(
      (_method: string, _params: unknown) =>
        new Promise((resolve) => {
          answers.push((liveTaskCount) =>
            resolve({
              ok: true,
              value: {
                controls: { stop: true, stopAll: true },
                backgroundWork: {
                  liveTaskCount,
                  capExpiresAt: '2026-11-11T02:00:00.000Z',
                  warnAt: '2026-11-11T01:45:00.000Z',
                  extendable: true,
                },
                wakeParked: null,
              },
            }),
          );
        }),
    );
    wiring.setConnection({ request } as unknown as CoreCoworkInvoker, 1);
    const reads = [
      {
        chatId: 'cloud:chat-3',
        version: '2026-11-11T00:00:00.000Z',
        state: 'idle',
      },
    ];
    wiring.readParkedWork(reads);
    // The chat stops being parked, then parks again at the same version.
    wiring.readParkedWork([]);
    wiring.readParkedWork(reads);
    expect(request).toHaveBeenCalledTimes(2);
    answers[1]?.(1);
    await settle();
    await settle();
    answers[0]?.(5);
    await settle();
    await settle();
    expect(wiring.getSnapshot().parkedCounts.get('cloud:chat-3')).toBe(1);
  });

  // Unbinding mid-turn or mid-delivery would leave the chat's marks unsettled
  // and cancel its delivery retry, so activity keeps the binding.
  it('keeps a chat bound while its send, turn or delivery is in flight', () => {
    const active = activeBindingChatIds({
      optimisticPendingChatIds: ['cloud:chat-4'],
      liveMessages: [
        { chatId: 'cloud:chat-5', message: { status: 'streaming' } },
        { chatId: 'cloud:chat-6', message: { status: 'complete' } },
      ],
      deliveringChatIds: new Set(['cloud:chat-9']),
    });
    expect(active).toEqual(['cloud:chat-4', 'cloud:chat-5', 'cloud:chat-9']);
    const set = boundCloudChatIds({
      summaries: SUMMARIES,
      webCore: true,
      openChatIds: new Set(active),
      v2ChatIds: V2,
    });
    expect(['cloud:chat-4', 'cloud:chat-9'].every((id) => set.has(id))).toBe(
      true,
    );
    expect(set.has('cloud:chat-6')).toBe(false);
    // In a working task, its bound chat is not read from Core.
    expect(
      parkedWorkReads({
        summaries: SUMMARIES,
        bound: set,
        tasksByProject: { 'web-core:ws-1': [task('chat-4', 'running')] },
        shownWorktreeIds: new Set(['cloud:task:chat-4']),
        openChatIds: new Set(),
      }),
    ).toEqual([]);
  });
});
