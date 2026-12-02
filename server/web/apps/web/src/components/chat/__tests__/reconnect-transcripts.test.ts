import {
  recordSidebarWorktreeRow,
  watchShownSidebarWorktreeRows,
} from '@/components/remote-control/sidebar/sidebar-worktree-rows';
import type { CoreMessage } from '@/lib/agentic-core/types';
import { cloudChatLocalId } from '@/lib/cloud-client/cloud-snapshot';
import type {
  CloudChatSummary,
  CloudWorkspaceSummary,
} from '@/lib/cloud/cloud-service';
import {
  createReloadRequests,
  fetchBootstrapTranscripts,
  hidesCloudSidebarLeg,
} from '../use-cloud-workspaces';

// A web core reconnect's reload (CAN-6278), with canopy-web-core-client on:
// it re-reads the listing and the open chats, and holds every other chat on
// its last transcript, not authoritative, until it is opened. Any other
// reload folded into it reads every chat, as before. Every read discovers the
// chat's protocol; only a v2 chat has a transcript to show (CAN-6924).

const reads: string[] = [];
const messagesOf = new Map<string, CoreMessage[]>();
/** A chat whose read answers only when its test settles it. */
const pendingReads = new Map<string, Promise<Response>>();
/** The protocol REST discovery answers for a chat; v1 when unset. */
const discoveredProtocolOf = new Map<string, 1 | 2>();
/** A chat whose bootstrap reports a turn streaming on another client. */
const activeStreamOf = new Map<string, string>();
jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: (path: string): Promise<Response> => {
    reads.push(path);
    const discovered = /\/cloud\/chats\/([^/]+)\/conversation\/discovery$/.exec(
      path,
    )?.[1];
    const pendingDiscovery =
      discovered === undefined ? undefined : pendingReads.get(discovered);
    if (pendingDiscovery !== undefined) return pendingDiscovery;
    if (discovered !== undefined)
      return Promise.resolve(
        Response.json({
          sessionId: `session-${discovered}`,
          protocolVersion: discoveredProtocolOf.get(discovered) ?? 1,
        }),
      );
    const chatId = /\/cloud\/chats\/([^/]+)\/messages$/.exec(path)?.[1] ?? '';
    const pending = pendingReads.get(chatId);
    if (pending !== undefined) return pending;
    const after = activeStreamOf.get(chatId);
    return Promise.resolve(
      Response.json({
        messages: messagesOf.get(chatId) ?? [],
        ...(after === undefined ? {} : { activeStream: { after } }),
      }),
    );
  },
}));

function message(id: string, text: string): CoreMessage {
  return {
    id,
    role: 'USER',
    text,
    cost: { kind: 'zero' },
    costBilledViaLlmProxy: false,
    createdAtMs: 1,
    artifacts: [],
  };
}

function chat(externalId: string): CloudChatSummary {
  return {
    externalId,
    title: externalId,
    taskChatExternalId: null,
    modelDefinitionId: null,
    thinkingLevel: null,
    coreAgentSessionId: `session-${externalId}`,
    createdAtMs: 1,
  };
}

const workspace: CloudWorkspaceSummary = {
  externalId: 'project',
  name: 'Project',
  description: null,
  color: null,
  coreSandboxId: null,
  createdAtMs: 1,
  retainedChatCount: 0,
  deletionRetentionDays: 30,
  chats: ['open', 'held', 'other'].map(chat),
};

const shell = {
  models: [],
  modelHarnesses: {},
  defaultModelId: null,
  defaultModelBlocked: false,
  hasRetainedItems: false,
  retainedEvidenceUnavailable: false,
  cloudChatSharingEnabled: false,
  ownerSharedChatsById: {},
  workspaces: [workspace],
  realtimeCursor: null,
  realtimeStream: false,
};

/** The last full bootstrap: every chat read, one with a live stream. */
async function fullBootstrap(): Promise<
  Awaited<ReturnType<typeof fetchBootstrapTranscripts>>
> {
  for (const id of ['open', 'held', 'other']) discoveredProtocolOf.set(id, 2);
  const data = await fetchBootstrapTranscripts(
    shell,
    null,
    new AbortController().signal,
    undefined,
    shell.workspaces,
    { selectedChatId: 'open' },
  );
  return {
    ...data,
    activeStreamsByChat: { held: 'cursor-before-the-outage' },
  };
}

beforeEach(() => {
  reads.length = 0;
  messagesOf.clear();
  pendingReads.clear();
  discoveredProtocolOf.clear();
  activeStreamOf.clear();
});

describe("the chat list names each chat's protocol (CAN-6744)", () => {
  /** A full bootstrap of `chats`, recording each protocol it reports. */
  async function bootstrapOf(
    chats: readonly CloudChatSummary[],
    refusedListedV2: readonly string[] = [],
    trustListedProtocol = true,
  ) {
    const reported: [string, 1 | 2][] = [];
    const listed = { ...shell, workspaces: [{ ...workspace, chats }] };
    const data = await fetchBootstrapTranscripts(
      listed,
      null,
      new AbortController().signal,
      undefined,
      listed.workspaces,
      {
        selectedChatId: chats[0]?.externalId,
        trustListedProtocol,
        refusedListedV2: new Set(refusedListedV2),
        onProtocolDiscovered: (chatId, version) =>
          reported.push([chatId, version]),
      },
    );
    return { data, reported: reported.sort() };
  }

  it('flag off: discovers every chat as before, whatever the list names', async () => {
    discoveredProtocolOf.set('v2', 2);
    const { data } = await bootstrapOf(
      [
        { ...chat('v2'), protocolVersion: 2 },
        { ...chat('v1'), protocolVersion: 1 },
      ],
      [],
      false,
    );
    expect(reads.filter((path) => path.endsWith('/discovery')).sort()).toEqual([
      '/cloud/chats/v1/conversation/discovery',
      '/cloud/chats/v2/conversation/discovery',
    ]);
    expect(data.v2ChatsByExternalId).toEqual({ v2: true });
  });

  it('discovers a chat whose listed v2 Core refused, and reads no v1 transcript', async () => {
    messagesOf.set('refused', [message('refused-1', 'kept on v1')]);
    const { data, reported } = await bootstrapOf(
      [{ ...chat('refused'), protocolVersion: 2 }],
      ['refused'],
    );
    expect(reads).toEqual(['/cloud/chats/refused/conversation/discovery']);
    expect(data.v2ChatsByExternalId).toEqual({});
    expect(data.messagesByChat.refused).toEqual([]);
    expect(reported).toEqual([['refused', 1]]);
  });

  it('takes each chat protocol from the list, with no discovery read', async () => {
    const { data, reported } = await bootstrapOf([
      { ...chat('v2'), protocolVersion: 2 },
      { ...chat('v1'), protocolVersion: 1 },
    ]);
    // Neither chat reads /messages: a v1 chat shows no history (CAN-6924).
    expect(reads).toEqual([]);
    expect(data.messagesByChat).toEqual({ v1: [], v2: [] });
    expect(data.v2ChatsByExternalId).toEqual({ v2: true });
    expect(reported).toEqual([
      ['v1', 1],
      ['v2', 2],
    ]);
  });

  it('discovers a chat whose summary names no protocol (an older server), as before', async () => {
    discoveredProtocolOf.set('unknown', 2);
    const { data, reported } = await bootstrapOf([chat('unknown')]);
    expect(reads).toEqual(['/cloud/chats/unknown/conversation/discovery']);
    expect(data.v2ChatsByExternalId).toEqual({ unknown: true });
    expect(reported).toEqual([['unknown', 2]]);
  });
});

// CAN-7747: a v1 chat is read-only on the web, and since CAN-6924 its history
// isn't read: it shows the older-format notice over an empty transcript.
describe('v1 chats are read-only on the web (CAN-7747)', () => {
  async function bootstrapOf() {
    const reported: [string, 1 | 2][] = [];
    messagesOf.set('legacy', [message('legacy-1', 'an older turn')]);
    // A v1 turn another client started before this page loaded.
    activeStreamOf.set('legacy', 'cursor-elsewhere');
    const listed = {
      ...shell,
      workspaces: [{ ...workspace, chats: [chat('legacy')] }],
    };
    const data = await fetchBootstrapTranscripts(
      listed,
      null,
      new AbortController().signal,
      undefined,
      listed.workspaces,
      {
        selectedChatId: 'legacy',
        onProtocolDiscovered: (chatId, version) =>
          reported.push([chatId, version]),
      },
    );
    return { data, reported };
  }

  it('names a discovered v1 chat v1 and reads no transcript (CAN-6924)', async () => {
    const { data, reported } = await bootstrapOf();
    expect(reported).toEqual([['legacy', 1]]);
    expect(reads).toEqual(['/cloud/chats/legacy/conversation/discovery']);
    expect(data.messagesByChat.legacy).toEqual([]);
    expect(data.v2ChatsByExternalId).toEqual({});
    // Read-only: no stream is resumed, so none is marked live to block
    // archive or delete with nothing to clear it.
    expect(data.activeStreamsByChat).toEqual({});
    expect(data.unknownStreamLivenessByChat).toEqual({});
  });
});

describe('web core reconnect reload (CAN-6278)', () => {
  it('reads only the open chat and holds the others on their last transcript', async () => {
    const previous = await fullBootstrap();
    // The full read is each chat's discovery and no transcript: a v2 chat's
    // history comes from its conversation binding.
    expect(reads).toHaveLength(3);
    expect(
      reads.every((path) => path.endsWith('/conversation/discovery')),
    ).toBe(true);
    reads.length = 0;
    const data = await fetchBootstrapTranscripts(
      shell,
      previous,
      new AbortController().signal,
      undefined,
      shell.workspaces,
      { selectedChatId: 'open', lazy: true },
    );
    expect(reads).toEqual(['/cloud/chats/open/conversation/discovery']);
    // Each held chat stays bound to its own conversation, which stays live.
    expect(data.v2ChatsByExternalId).toEqual({
      open: true,
      held: true,
      other: true,
    });
    expect(data.unreadByChat).toEqual({ held: true, other: true });
    // Held, not authoritative: no stream to resume, liveness unknown.
    expect(data.degradedBootstrapByChat).toEqual({ held: true, other: true });
    expect(data.unknownStreamLivenessByChat).toEqual({
      held: true,
      other: true,
    });
    expect(data.activeStreamsByChat).toEqual({});
  });

  // Messages sent while offline reach an opened held chat through its own
  // conversation binding: the read releases the chat from held, so the
  // binding's transcript, not the last one, is what shows.
  it('reads a held chat when it is opened, releasing it to its conversation', async () => {
    const previous = await fullBootstrap();
    reads.length = 0;
    let activate: (chatId: string) => void = () => {};
    const settled: Record<
      string,
      Awaited<ReturnType<typeof fetchBootstrapTranscripts>>
    > = {};
    await fetchBootstrapTranscripts(
      shell,
      previous,
      new AbortController().signal,
      (chatId, progress) => {
        settled[chatId] = progress;
      },
      shell.workspaces,
      {
        selectedChatId: 'open',
        lazy: true,
        registerActivation: (register) => {
          activate = register;
        },
      },
    );
    activate(cloudChatLocalId('held'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reads).toEqual([
      '/cloud/chats/open/conversation/discovery',
      '/cloud/chats/held/conversation/discovery',
    ]);
    expect(settled.held?.v2ChatsByExternalId.held).toBe(true);
    expect(settled.held?.degradedBootstrapByChat.held).toBeUndefined();
    expect(settled.held?.unreadByChat.held).toBeUndefined();
    expect(settled.held?.unknownStreamLivenessByChat.held).toBeUndefined();
  });

  it('keeps a held chat held while its read is in flight, and after it fails', async () => {
    const previous = await fullBootstrap();
    let failRead: (error: Error) => void = () => {};
    pendingReads.set(
      'held',
      new Promise<Response>((_resolve, reject) => {
        failRead = reject;
      }),
    );
    let activate: (chatId: string) => void = () => {};
    const settled: Record<
      string,
      Awaited<ReturnType<typeof fetchBootstrapTranscripts>>
    > = {};
    const done = fetchBootstrapTranscripts(
      shell,
      previous,
      new AbortController().signal,
      (chatId, progress) => {
        settled[chatId] = progress;
      },
      shell.workspaces,
      {
        selectedChatId: 'open',
        lazy: true,
        registerActivation: (register) => {
          activate = register;
        },
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    activate(cloudChatLocalId('held'));
    activate(cloudChatLocalId('other'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // A sibling settles while the held chat's read is still in flight.
    expect(settled.other?.degradedBootstrapByChat.held).toBe(true);
    expect(settled.other?.unknownStreamLivenessByChat.held).toBe(true);
    expect(settled.other?.unreadByChat.held).toBe(true);
    failRead(new Error('offline again'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The failed read, the held chat's discovery, publishes it still held;
    // neither its first read nor this one read a transcript.
    expect(reads.filter((path) => path.includes('/chats/held/'))).toEqual([
      '/cloud/chats/held/conversation/discovery',
      '/cloud/chats/held/conversation/discovery',
    ]);
    expect(settled.held?.degradedBootstrapByChat.held).toBe(true);
    expect(settled.held?.unknownStreamLivenessByChat.held).toBe(true);
    expect(settled.held?.unreadByChat.held).toBe(true);
    await done;
  });

  it('runs the full fan-out when anything else is folded into the reconnect', async () => {
    const requests = createReloadRequests();
    expect(requests.take().fanOut).toBe('full');
    requests.request('reconnect');
    expect(requests.take().fanOut).toBe('lazy');
    expect(requests.take().fanOut).toBe('full');
    requests.request('reconnect');
    requests.request('full');
    requests.request('reconnect');
    expect(requests.take().fanOut).toBe('full');
    // A full reload a reconnect cancels before it finishes stays full.
    requests.request('full');
    requests.take().restore();
    requests.request('reconnect');
    expect(requests.take().fanOut).toBe('full');

    const previous = await fullBootstrap();
    reads.length = 0;
    await fetchBootstrapTranscripts(
      shell,
      previous,
      new AbortController().signal,
      undefined,
      shell.workspaces,
      { selectedChatId: 'open', lazy: false },
    );
    expect([...reads].sort()).toEqual([
      '/cloud/chats/held/conversation/discovery',
      '/cloud/chats/open/conversation/discovery',
      '/cloud/chats/other/conversation/discovery',
    ]);
  });
});

// The rail reads a held chat once its row stays on screen: scrolling to the
// open chat's row passes every row above it, and those are not read.
describe('held rows shown on screen (CAN-6278)', () => {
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
  const row = { id: 'row' } as unknown as HTMLDivElement;
  const shown: string[] = [];
  let stop: () => void = () => {};

  beforeEach(() => {
    jest.useFakeTimers();
    Object.defineProperty(globalThis, 'IntersectionObserver', {
      configurable: true,
      value: FakeIntersectionObserver,
    });
    shown.length = 0;
    recordSidebarWorktreeRow('project', 'cloud:task:held', row);
    stop = watchShownSidebarWorktreeRows((worktree) => shown.push(worktree));
  });
  afterEach(() => {
    stop();
    recordSidebarWorktreeRow('project', 'cloud:task:held', null);
    jest.useRealTimers();
  });

  it('never reads a row that only passes through the screen', () => {
    report([{ target: row, isIntersecting: true }]);
    jest.advanceTimersByTime(399);
    report([{ target: row, isIntersecting: false }]);
    jest.advanceTimersByTime(1000);
    expect(shown).toEqual([]);
  });

  it('reads a row that stays on screen, once', () => {
    report([{ target: row, isIntersecting: true }]);
    jest.advanceTimersByTime(400);
    jest.advanceTimersByTime(5000);
    expect(shown).toEqual(['cloud:task:held']);
  });

  it('does not read a row unmounted before it settles', () => {
    report([{ target: row, isIntersecting: true }]);
    jest.advanceTimersByTime(200);
    recordSidebarWorktreeRow('project', 'cloud:task:held', null);
    jest.advanceTimersByTime(1000);
    expect(shown).toEqual([]);
  });
});

// While the web core is offline or reading the projects again, the rail
// keeps the last rows it confirmed, under the offline row; it lists no cloud
// project only before any listing was confirmed on the page.
describe('cloud rows while the web core is offline', () => {
  it('keeps the rows after a confirmed listing', () => {
    expect(
      hidesCloudSidebarLeg({ offline: true, reading: false, listed: true }),
    ).toBe(false);
    expect(
      hidesCloudSidebarLeg({ offline: false, reading: true, listed: true }),
    ).toBe(false);
  });

  it('shows no cloud project offline on a cold start', () => {
    expect(
      hidesCloudSidebarLeg({ offline: true, reading: false, listed: false }),
    ).toBe(true);
    expect(
      hidesCloudSidebarLeg({ offline: false, reading: true, listed: false }),
    ).toBe(true);
    expect(
      hidesCloudSidebarLeg({ offline: false, reading: false, listed: false }),
    ).toBe(false);
  });
});
