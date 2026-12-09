import type { ConversationHostIdentity } from '@canopy/app-core/conversation';
import type { CloudChatSession } from '@canopy/app-state/core-cowork';
import type {
  ConversationV2CacheRecord,
  ConversationV2Persistence,
} from '@/lib/cloud-client/persistence/conversation-v2-persistence';
import {
  AWAIT_SESSION_MS,
  CONVERSATION_OFFLINE,
  CONVERSATION_UNSCOPED,
  createConversationHostBindingResource,
} from '@/lib/cloud-client/session-v2/host-binding';
import { conversationHistoryNotice } from '@/components/chat/conversation-history-notice';
import type { WebCoreConnectionSnapshot } from '@/lib/web-core-client/web-core-connection';
import {
  CONVERSATION_NOT_LOADED,
  ConversationCommandRecoveredError,
  type ConversationQueueRoute,
} from '@/lib/cloud-client/session-v2/store';
import {
  createConversationV2QueueCommands,
  executionStateOfView,
  queueCommandStateOf,
} from '@/components/chat/conversation-v2-host-commands';
import { CloudRequestError } from '@/components/chat/cloud-request-error';
import { reportQueueCommandFailure } from '@/components/chat/queue-read-notice';
import { QUEUE_COMMAND_UNREADABLE_NOTICE } from '@/lib/cloud-client/session-v2/send-failure-notices';
import { createConversationHostClientBridge } from '@canopy/app-state/conversation';
import { v2Message } from '@/lib/cloud-client/transport/fixtures/conversation-v2';
import {
  awaitListedRevision,
  settleListingWaiters,
  type ListingWaiter,
} from '@/components/chat/listing-waiters';
import {
  ConversationTransportError,
  type ConversationBinding,
} from '@/lib/cloud-client/transport/conversation-v2-transport-contract';

// CAN-6509 S5b2: an open cloud chat's store binds the Core session its web
// core thread names, with no discovery and no stream: it reads its snapshot
// over the web core, and a runtime change the thread reports re-reads one.
// Sends, the outbox and queue commands go over the web core. CAN-7248,
// CAN-6924: a chat bound from the listing while its thread is to come opens
// no stream, however long the thread's read takes or fails; the thread
// takes it over once it names a session.

const CHAT = 'chat-1';
const IDENTITY: ConversationHostIdentity = {
  accountKey: 'account-1',
  authGeneration: 'generation-1',
  localChatId: `cloud:${CHAT}`,
  externalChatId: CHAT,
  workspaceLocalId: 'cloud:ws:ws-1',
  worktreeLocalId: 'cloud:task:chat-1',
};

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 0));
};

function receipt(binding: ConversationBinding, clientRequestId: string) {
  return {
    binding,
    value: {
      protocolVersion: 2 as const,
      sessionId: binding.sessionId,
      acceptedStateVersion: '2',
      replayed: false,
      turn: { turnId: 'turn-1', clientRequestId, userMessageId: 'message-1' },
      message: { id: 'message-1', clientRequestId, role: 'USER' as const },
    },
  };
}

/** A durable store: Jest has no IndexedDB, and the store posts only what is durable. */
function memoryPersistence(
  activation: () => Promise<void> = async () => undefined,
  hydration: () => Promise<void> = async () => undefined,
): ConversationV2Persistence {
  const records = new Map<string, ConversationV2CacheRecord>();
  return {
    get: async (_accountKey, _authGeneration, chatId) => {
      await hydration();
      return structuredClone(records.get(chatId) ?? null);
    },
    put: async (record) => {
      records.set(record.chatId, structuredClone(record));
      return structuredClone(record);
    },
    activateAccountGeneration: () => activation(),
    uncached: () => false,
    revokeAccount: async () => undefined,
    close: () => undefined,
  };
}

/** The chat as Core answers it: its session and the snapshot's state. */
interface CoreChat {
  sessionId: string;
  sessionStatus: string;
  turns: readonly unknown[];
  activeExecution: unknown;
  capabilities: Record<string, unknown>;
  /** The next read answers only once this settles, with the state it was asked in. */
  gate: Promise<void> | null;
  /** The next read fails, as one on a dropped connection does. */
  failNext: boolean;
  /** The next read is refused for good: one message is too large. */
  tooLarge: boolean;
  /** The rows the read reports; none unless set. */
  messages?: readonly unknown[];
  /** Paused wake turns and background work, when the read reports them. */
  wakeParked?: unknown;
  backgroundWork?: unknown;
}

const snapshotOf = (
  sessionId: string,
  core: CoreChat,
  stateVersion: number,
) => ({
  protocolVersion: 2,
  sessionId,
  sessionStatus: core.sessionStatus,
  stateVersion: String(stateVersion),
  streamResume: 'resume-1',
  eventAfter: '0',
  messages: core.messages ?? [],
  turns: core.turns,
  pendingTurnCount: 0,
  hasMoreHistory: false,
  historyCursor: null,
  activeExecution: core.activeExecution,
  capabilities: core.capabilities,
  ...(core.wakeParked === undefined ? {} : { wakeParked: core.wakeParked }),
  ...(core.backgroundWork === undefined
    ? {}
    : { backgroundWork: core.backgroundWork }),
});

const resources: { dispose(): void }[] = [];
afterEach(() => {
  for (const resource of resources.splice(0)) resource.dispose();
});

interface HarnessOptions {
  /** Each activation waits on this, when given. */
  readonly activation?: () => Promise<void>;
  /** Each outbox read waits on this, when given. */
  readonly hydration?: () => Promise<void>;
  /** Replaces the page's continuation (which rediscovers at once). */
  readonly continueSession?: (sourceSessionId: string) => Promise<void>;
  /** A shared chat's recipient: a not-found revokes it (CAN-6924). */
  readonly recipient?: boolean;
  /** The page's answer: does its refreshed listing still share the chat? */
  readonly recheckShare?: () => Promise<boolean>;
  /** A chat created in this tab: no listing names its session yet. */
  readonly unlisted?: boolean;
  /** The page's connection, when the binding is told it. */
  readonly connection?: ReturnType<typeof fakeConnection>;
  /** A recipient's chat the web core does not scope yet: no thread session. */
  readonly sessionless?: boolean;
}

/** The page's connection, by its state alone. */
function fakeConnection(initial: WebCoreConnectionSnapshot['state']) {
  let snapshot: WebCoreConnectionSnapshot = {
    state: initial,
    authorityId: null,
    generation: 0,
    error: null,
  };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(state: WebCoreConnectionSnapshot['state']) {
      snapshot = { ...snapshot, state };
      for (const listener of [...listeners]) listener();
    },
  };
}

function harness(options: HarnessOptions = {}) {
  const calls: string[] = [];
  const core: CoreChat = {
    sessionId: 'session-1',
    sessionStatus: 'OPEN',
    turns: [],
    activeExecution: null,
    capabilities: {},
    gate: null,
    failNext: false,
    tooLarge: false,
  };
  /** Each read is a later state, as Core's is once anything changed. */
  let stateVersion = 0;
  let sessionListener: ((session: CloudChatSession | null) => void) | null =
    null;
  /** The session the thread last named. */
  let named: CloudChatSession | null | undefined;
  let notFoundListener: ((scope: string, thread: object) => void) | null = null;
  /** The chat's current web core thread, as the registry holds it. */
  let thread: object = {};
  const revoke = jest.fn();
  const rebind = jest.fn((refused: object): object | null =>
    refused === thread ? (thread = {}) : null,
  );
  const pendingSends: (() => void)[] = [];
  const sends: string[] = [];
  /** The session each send went out on. */
  const sendSessions: string[] = [];
  /** The session the thread's next re-read names, once a continuation ran. */
  let renamed: CloudChatSession | null = null;
  const sendInputs: { readonly deliveryRetry?: boolean }[] = [];
  /** The web core's answers to the next sends, before any is accepted. */
  const refusals: Error[] = [];
  const routeCommands: unknown[] = [];
  /** The web core's answers to the next queue commands. */
  const commandRefusals: Error[] = [];
  const queueRoute: ConversationQueueRoute = {
    send: ({ binding, input }) => {
      sends.push(input.clientRequestId);
      sendSessions.push(binding.sessionId);
      sendInputs.push(input);
      const refusal = refusals.shift();
      if (refusal !== undefined) return Promise.reject(refusal);
      return new Promise((resolve) => {
        pendingSends.push(() =>
          resolve(receipt(binding, input.clientRequestId)),
        );
      });
    },
    command: async ({ turnId, operation, input }) => {
      const refusal = commandRefusals.shift();
      if (refusal !== undefined) throw refusal;
      routeCommands.push({
        turnId,
        operation,
        interruptTurnId: input.interruptTurnId,
      });
    },
    editHold: () => Promise.reject(new Error('No hold here')),
    releaseHold: () => Promise.resolve(),
  };
  const nameSession = (session: CloudChatSession | null): void => {
    named = session;
    sessionListener?.(session);
  };
  const continued: string[] = [];
  const create = (
    input: Parameters<typeof createConversationHostBindingResource>[0],
  ) =>
    createConversationHostBindingResource(
      options.sessionless === true
        ? { ...input, webCoreSession: undefined }
        : input,
    );
  const resource = create({
    identity: IDENTITY,
    persistence: memoryPersistence(options.activation, options.hydration),
    legacyAdapter: () => {
      throw new Error('No v1 chat here');
    },
    queueRoute,
    // The chat's session as the listing names it, until its thread does.
    listedSession: () => {
      if (options.unlisted === true) return undefined;
      calls.push(`listed ${core.sessionId}`);
      return { sessionId: core.sessionId, protocolVersion: 2 };
    },
    ...(options.recipient === true ? { notFoundMeansRevoked: true } : {}),
    ...(options.recheckShare === undefined
      ? {}
      : { recheckShare: options.recheckShare }),
    // As the page does: Core continues the chat on a new session, then the
    // binding follows the thread's re-read there.
    continueSession: async (sourceSessionId) => {
      continued.push(sourceSessionId);
      if (options.continueSession !== undefined)
        return options.continueSession(sourceSessionId);
      core.sessionId = `continued-${sourceSessionId}`;
      core.sessionStatus = 'OPEN';
      // The thread still names the old session until its re-read runs.
      if (named != null) renamed = { ...named, sessionId: core.sessionId };
      await resource.rediscover();
    },
    webCoreSession: {
      observe: (listener) => {
        sessionListener = listener;
        return () => {
          sessionListener = null;
        };
      },
      refresh: () => undefined,
      ...(options.connection === undefined
        ? {}
        : { connection: () => options.connection ?? null }),
      // The thread's snapshot reads: the conversation comes paged.
      conversation: {
        hold: () => () => undefined,
        latest: () => null,
        // The re-read names the session a continuation moved the chat to.
        reread: async () => {
          const next = renamed;
          renamed = null;
          if (next !== null) nameSession(next);
          return null;
        },
        page: async () => {
          calls.push('snapshot');
          const value = snapshotOf(core.sessionId, core, ++stateVersion);
          const { gate, failNext, tooLarge } = core;
          core.gate = null;
          core.failNext = false;
          core.tooLarge = false;
          if (tooLarge) return { tooLarge: true };
          if (failNext) return null;
          if (gate !== null) await gate;
          return { page: value };
        },
      },
      current: () => thread,
      rebind,
      revoke,
      notFound: (listener) => {
        notFoundListener = listener;
        return () => {
          notFoundListener = null;
        };
      },
    },
  });
  resources.push(resource);
  return {
    resource,
    core,
    routeCommands,
    commandRefusals,
    calls,
    sends,
    sendSessions,
    sendInputs,
    refusals,
    continued,
    name: (
      session:
        | (Omit<CloudChatSession, 'activeTurnId'> & {
            readonly activeTurnId?: string | null;
          })
        | null,
    ) =>
      nameSession(session === null ? null : { activeTurnId: null, ...session }),
    accept: () => pendingSends.shift()?.(),
    /** The thread (the current one unless named), under `scope`, is refused as not found. */
    lose: (scope = 'ws-1/task-1', refused: object = thread) =>
      notFoundListener?.(scope, refused),
    /** A reconnect binds a fresh thread; returns the replaced one. */
    replace: (): object => {
      const replaced = thread;
      thread = {};
      return replaced;
    },
    /** Rebinds of the chat's web core thread. */
    rebind,
    revoke,
  };
}

const deliveries = (h: ReturnType<typeof harness>) =>
  h.resource
    .getSnapshot()
    .localDeliveries.map(({ status, acceptedMessageId }) => ({
      status,
      ...(acceptedMessageId === undefined ? {} : { acceptedMessageId }),
    }));

/** A turn Core reports running, with the execution Stop and Send now interrupt. */
const RUNNING = {
  turn: {
    turnId: 'turn-9',
    queueOrder: '1',
    clientRequestId: 'request-9',
    userMessageId: 'message-9',
    inferenceRunId: 'run-9',
    assistantMessageId: null,
    status: 'RUNNING',
  },
  execution: {
    sourceKey: 'source-9',
    turnId: 'turn-9',
    userMessageId: 'message-9',
    inferenceRunId: 'run-9',
    executionGeneration: 1,
  },
};

describe("an open cloud chat's store bound from its web core thread (CAN-6509)", () => {
  it("revokes a shared chat's recipient whose thread the web core no longer finds, and nobody else's (CAN-6924)", async () => {
    for (const recipient of [true, false]) {
      const h = harness({ recipient });
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await flush();
      expect(h.resource.getSnapshot().hostStatus).toBe('ready');
      h.lose();
      await flush();
      expect(h.resource.getSnapshot().hostStatus).toBe(
        recipient ? 'revoked' : 'ready',
      );
      // Revoked stays revoked: a later open reads nothing.
      if (recipient) {
        await h.resource.open();
        expect(h.resource.getSnapshot().hostStatus).toBe('revoked');
        expect(h.calls).toEqual(['snapshot']);
      }
    }
  });

  it("keeps a recipient whose chat's task moved, as the refreshed listing still shares it, and revokes one it no longer does (CAN-6924)", async () => {
    for (const shared of [true, false]) {
      const recheckShare = jest.fn(async () => shared);
      const h = harness({ recipient: true, recheckShare });
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await flush();
      // The task's root closed: its surviving tabs moved to a new task.
      h.lose();
      await flush();
      expect(recheckShare).toHaveBeenCalledTimes(1);
      expect(h.resource.getSnapshot().hostStatus).toBe(
        shared ? 'ready' : 'revoked',
      );
      // Its account generation stays usable: the chat opens again.
      await h.resource.open();
      await flush();
      expect(h.resource.getSnapshot().hostStatus).toBe(
        shared ? 'ready' : 'revoked',
      );
    }
  });

  it('hears a refusal only once opened, so a binding built in a render React dropped never rechecks (CAN-6924)', async () => {
    const recheckShare = jest.fn(async () => true);
    const h = harness({ recipient: true, recheckShare });
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    // Built, as a render does, and never opened: Strict Mode's second render.
    h.lose();
    await flush();
    expect(recheckShare).not.toHaveBeenCalled();
    expect(h.rebind).not.toHaveBeenCalled();
    // The committed binding opens, and a refusal is rechecked once.
    await h.resource.open();
    await flush();
    h.lose();
    await flush();
    expect(recheckShare).toHaveBeenCalledTimes(1);
    expect(h.resource.getSnapshot().hostStatus).toBe('ready');
  });

  it("closes a recipient's thread once their share is revoked, and keeps it when the recheck confirms it (CAN-6924)", async () => {
    for (const shared of [false, true]) {
      const h = harness({
        recipient: true,
        recheckShare: jest.fn(async () => shared),
      });
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await flush();
      h.lose();
      await flush();
      expect(h.revoke).toHaveBeenCalledTimes(shared ? 0 : 1);
      // A later refusal of a revoked binding closes nothing more.
      if (!shared) {
        h.lose();
        await flush();
        expect(h.revoke).toHaveBeenCalledTimes(1);
      }
      expect(h.resource.getSnapshot().hostStatus).toBe(
        shared ? 'ready' : 'revoked',
      );
    }
  });

  it('revokes a recipient when the listing refresh after their not_found fails or never lands, whatever the earlier listing said (CAN-6924)', async () => {
    for (const outcome of ['failed', 'timed out'] as const) {
      const waiters: ListingWaiter[] = [];
      // The rows from before the refresh still list the chat as shared.
      const listedBefore = true;
      const recheckShare = jest.fn(
        async () =>
          (await awaitListedRevision(
            (waiter) => waiters.push(waiter),
            1,
            20,
          )) && listedBefore,
      );
      const h = harness({ recipient: true, recheckShare });
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await flush();
      h.lose();
      await flush();
      if (outcome === 'failed') settleListingWaiters(waiters, 1, false);
      else await new Promise((resolve) => setTimeout(resolve, 30));
      await flush();
      expect(recheckShare).toHaveBeenCalledTimes(1);
      expect(h.resource.getSnapshot().hostStatus).toBe('revoked');
    }
  });

  it('rechecks a recipient once per scope, rebinding their refused thread when still shared, so a server that keeps refusing it revokes it (CAN-6924)', async () => {
    const recheckShare = jest.fn(async () => true);
    const h = harness({ recipient: true, recheckShare });
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await h.resource.open();
    await flush();
    h.lose('ws-1/task-1');
    await flush();
    expect(h.resource.getSnapshot().hostStatus).toBe('ready');
    // Still shared under the same scope: a fresh thread, or the feed stays dead.
    expect(h.rebind).toHaveBeenCalledTimes(1);
    // Refused again under the scope the recheck kept it listed in.
    h.lose('ws-1/task-1');
    await flush();
    expect(recheckShare).toHaveBeenCalledTimes(1);
    expect(h.rebind).toHaveBeenCalledTimes(1);
    expect(h.resource.getSnapshot().hostStatus).toBe('revoked');
  });

  it('drops a share recheck whose thread a reconnect replaced: a late refusal never revokes, a late confirmation never rebinds (CAN-6924)', async () => {
    for (const outcome of ['refused', 'failed', 'confirmed'] as const) {
      let settle = (): void => undefined;
      const recheckShare = jest.fn(
        () =>
          new Promise<boolean>((resolve, reject) => {
            settle = () =>
              outcome === 'failed'
                ? reject(new Error('The listing read failed.'))
                : resolve(outcome === 'confirmed');
          }),
      );
      const h = harness({ recipient: true, recheckShare });
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await flush();
      h.lose();
      await flush();
      // A reconnect binds a healthy thread while the listing refresh runs.
      h.replace();
      settle();
      await flush();
      expect(h.resource.getSnapshot().hostStatus).toBe('ready');
      expect(h.rebind).not.toHaveBeenCalled();
    }
  });

  it("rechecks a replacement refused while the old thread's recheck is pending, and drops the old result (CAN-6924)", async () => {
    const settles: ((shared: boolean) => void)[] = [];
    const recheckShare = jest.fn(
      () =>
        new Promise<boolean>((resolve) => {
          settles.push(resolve);
        }),
    );
    const h = harness({ recipient: true, recheckShare });
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await h.resource.open();
    await flush();
    h.lose();
    await flush();
    h.replace();
    // The replacement is refused under the same scope before the old recheck lands.
    h.lose();
    await flush();
    expect(recheckShare).toHaveBeenCalledTimes(2);
    expect(h.resource.getSnapshot().hostStatus).toBe('ready');
    settles[0]?.(false);
    await flush();
    expect(h.resource.getSnapshot().hostStatus).toBe('ready');
    settles[1]?.(true);
    await flush();
    expect(h.rebind).toHaveBeenCalledTimes(1);
    expect(h.resource.getSnapshot().hostStatus).toBe('ready');
  });

  it('binds from the named session with no discovery or stream, reads its snapshot, and sends over the web core', async () => {
    const h = harness();
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await h.resource.open();
    await flush();
    expect(h.calls).toEqual(['snapshot']);
    const view = h.resource.getSnapshot();
    expect(view.binding?.coreSessionId).toBe('session-1');
    expect(view.attachment).toBe('attached');
    const requestId = h.resource.send({ content: 'Hello' });
    await flush();
    expect(h.sends).toEqual([requestId]);
    h.accept();
    await flush();
    expect(deliveries(h)).toEqual([
      { status: 'accepted', acceptedMessageId: 'message-1' },
    ]);
    // Accepted sends retire once the thread's transcript holds them (S3).
    h.resource.observeTranscriptMessageIds?.(new Set(['message-1']));
    expect(deliveries(h)).toEqual([]);
    expect(h.calls).toEqual(['snapshot']);
  });

  it('keeps a send made during a worktree rebuild queued and resends it under its key, with no failure (REG-3119)', async () => {
    // Before the store reads its clock, so the Retry-After runs on these.
    jest.useFakeTimers();
    try {
      const h = harness();
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await jest.advanceTimersByTimeAsync(0);
      // As the queue route reads the web core's refusal of a 503 send.
      h.refusals.push(
        new ConversationTransportError(
          'This worktree is being rebuilt. Check again in a moment.',
          {
            status: 503,
            retryable: true,
            uncertain: true,
            code: 'cloud-worktree-recovery-in-progress',
            retryAfterMs: 50,
          },
        ),
      );
      const requestId = h.resource.send({ content: 'Hello' });
      // The refusal is read at once; its Retry-After holds the resend.
      await jest.advanceTimersByTimeAsync(49);
      expect(h.sends).toEqual([requestId]);
      expect(deliveries(h)).toEqual([{ status: 'queued' }]);
      // Resent under its key once the Retry-After passes.
      await jest.advanceTimersByTimeAsync(1);
      expect(h.sends).toEqual([requestId, requestId]);
      expect(h.sendInputs.map((input) => input.deliveryRetry)).toEqual([
        undefined,
        true,
      ]);
      h.accept();
      await jest.advanceTimersByTimeAsync(0);
      expect(deliveries(h)).toEqual([
        { status: 'accepted', acceptedMessageId: 'message-1' },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps a rebuild-refused send queued when its session ends mid-wait and the rebuild refuses the continuation too, resending it once under its key (REG-3119)', async () => {
    jest.useFakeTimers();
    try {
      let rebuilding = true;
      const h = harness({
        continueSession: async (sourceSessionId) => {
          // As the page's fork route reads a rebuild's 503 (Retry-After: 1).
          if (rebuilding)
            throw new CloudRequestError(
              503,
              'cloud-worktree-recovery-in-progress',
              null,
              'This worktree is being rebuilt. Check again in a moment.',
              1,
            );
          h.core.sessionId = `continued-${sourceSessionId}`;
          h.core.sessionStatus = 'OPEN';
          // The thread's re-read names the session the chat moved to.
          h.name({ sessionId: h.core.sessionId, runtimeStatus: 'idle' });
          await h.resource.rediscover();
        },
      });
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await jest.advanceTimersByTimeAsync(0);
      h.refusals.push(
        new ConversationTransportError(
          'This worktree is being rebuilt. Check again in a moment.',
          {
            status: 503,
            retryable: true,
            uncertain: true,
            code: 'cloud-worktree-recovery-in-progress',
            retryAfterMs: 50,
          },
        ),
      );
      const requestId = h.resource.send({ content: 'Hello' });
      await jest.advanceTimersByTimeAsync(0);
      // The bound session ends during the Retry-After wait.
      h.core.sessionStatus = 'FAILED';
      h.name({ sessionId: 'session-1', runtimeStatus: 'failed' });
      await jest.advanceTimersByTimeAsync(50);
      // The rebuild refuses the continuation: still queued, nothing failed.
      expect(h.continued).toEqual(['session-1']);
      expect(deliveries(h)).toEqual([{ status: 'queued' }]);
      rebuilding = false;
      await jest.advanceTimersByTimeAsync(1_000);
      expect(h.continued).toEqual(['session-1', 'session-1']);
      expect(h.resource.getSnapshot().binding?.coreSessionId).toBe(
        'continued-session-1',
      );
      expect(h.sends).toEqual([requestId, requestId]);
      expect(deliveries(h)).toEqual([{ status: 'posting' }]);
      h.accept();
      await jest.advanceTimersByTimeAsync(0);
      // Accepted on the new session, whose later snapshot retires it.
      expect(deliveries(h)).toEqual([]);
      expect(h.sends).toEqual([requestId, requestId]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('moves a chat bound from the listing at load once its thread names the session, opening no stream', async () => {
    const h = harness();
    await h.resource.open();
    await flush();
    // Bound from the listing and read; the thread takes it once it names it.
    expect(h.calls).toEqual(['listed session-1', 'snapshot']);
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await flush();
    expect(h.calls).toEqual(['listed session-1', 'snapshot', 'snapshot']);
    expect(h.resource.getSnapshot().attachment).toBe('attached');
  });

  it('opens no stream while the thread names no session or is slow to read, and moves once it names the session', async () => {
    const named = harness();
    named.name(null);
    await named.resource.open();
    await flush();
    expect(named.calls).toEqual(['listed session-1', 'snapshot']);
    jest.useFakeTimers();
    try {
      const h = harness();
      const opened = h.resource.open();
      await jest.advanceTimersByTimeAsync(10);
      await opened;
      // A healthy thread that answers only after 5 s (CAN-7248).
      await jest.advanceTimersByTimeAsync(5_000);
      expect(h.calls).toEqual(['listed session-1', 'snapshot']);
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await jest.advanceTimersByTimeAsync(10);
      expect(h.calls).toEqual(['listed session-1', 'snapshot', 'snapshot']);
      expect(h.resource.getSnapshot().attachment).toBe('attached');
    } finally {
      jest.useRealTimers();
    }
  });

  it('stays detached across its outbox read when the thread names none', async () => {
    let hydrated = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      hydrated = resolve;
    });
    const h = harness({ hydration: () => gate });
    const opened = h.resource.open();
    await flush();
    // The thread names none while the outbox is still being read.
    h.name(null);
    await flush();
    // The snapshot read is out alongside the outbox read (CAN-6863), and
    // nothing attaches before the outbox is read, or after.
    expect(h.calls).toEqual(['listed session-1', 'snapshot']);
    expect(h.resource.getSnapshot().attachment).not.toBe('attached');
    hydrated();
    await opened;
    await flush();
    expect(h.calls).toEqual(['listed session-1', 'snapshot']);
    expect(h.resource.getSnapshot().attachment).not.toBe('attached');
  });

  it('re-reads the snapshot when the thread reports a runtime change', async () => {
    const h = harness();
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await h.resource.open();
    await flush();
    h.core.turns = [RUNNING.turn];
    h.core.activeExecution = RUNNING.execution;
    h.name({
      sessionId: 'session-1',
      runtimeStatus: 'streaming',
      activeTurnId: 'turn-9',
    });
    await flush();
    expect(h.calls).toEqual(['snapshot', 'snapshot']);
    expect(h.resource.getSnapshot().activeExecution?.turnId).toBe('turn-9');
    // The same session and runtime again reads nothing more.
    h.name({
      sessionId: 'session-1',
      runtimeStatus: 'streaming',
      activeTurnId: 'turn-9',
    });
    await flush();
    expect(h.calls).toEqual(['snapshot', 'snapshot']);
  });

  it("re-reads the snapshot when the thread's agent tasks change, as background work can end with the runtime unchanged", async () => {
    const h = harness();
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await h.resource.open();
    await flush();
    h.resource.readWebCoreSnapshot?.();
    await flush();
    expect(h.calls).toEqual(['snapshot', 'snapshot']);
  });

  // The thread hands over each batch's agent work; the store reads only for
  // what it does not show, or may not show once a read still out lands
  // (CAN-6746).
  describe('agent work the thread reports (CAN-6746)', () => {
    const parked = {
      reason: 'wake_limit',
      since: '2026-11-18T12:00:00.000Z',
    };
    const none = { wakeParked: null, backgroundWork: null };
    async function opened(): Promise<ReturnType<typeof harness>> {
      const h = harness();
      h.core.wakeParked = null;
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await flush();
      return h;
    }

    it('reads nothing for agent work it shows, and once for agent work it does not', async () => {
      const h = await opened();
      for (let batch = 0; batch < 5; batch += 1)
        h.resource.readWebCoreSnapshot?.(none);
      await flush();
      expect(h.calls).toEqual(['snapshot']);
      h.core.wakeParked = parked;
      h.resource.readWebCoreSnapshot?.({ ...none, wakeParked: parked });
      await flush();
      expect(h.calls).toEqual(['snapshot', 'snapshot']);
      expect(h.resource.getSnapshot().wakeParked).toEqual(parked);
    });

    it('compares agent work reported while it hydrates with its first snapshot, reading once when that snapshot shows it', async () => {
      let hydrated = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        hydrated = resolve;
      });
      const h = harness({ hydration: () => gate });
      h.core.wakeParked = parked;
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      const opening = h.resource.open();
      await flush();
      h.resource.readWebCoreSnapshot?.({ ...none, wakeParked: parked });
      hydrated();
      await opening;
      await new Promise((resolve) => setTimeout(resolve, 300)); // a backoff
      await flush();
      expect(h.calls).toEqual(['snapshot']);
      expect(h.resource.getSnapshot().wakeParked).toEqual(parked);
    });

    it('compares background work as it reads it, so a report it cannot fully read costs no read per batch', async () => {
      const h = harness();
      const unreadable = {
        liveTaskCount: 1,
        capExpiresAt: 'soon',
        warnAt: 'soon',
        extendable: true,
      };
      h.core.wakeParked = null;
      // As the REST wire reads Core's report: its unreadable times as none.
      h.core.backgroundWork = {
        ...unreadable,
        capExpiresAt: null,
        warnAt: null,
      };
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await flush();
      for (let batch = 0; batch < 5; batch += 1)
        h.resource.readWebCoreSnapshot?.({
          wakeParked: null,
          backgroundWork: unreadable,
        });
      await flush();
      expect(h.calls).toEqual(['snapshot']);
    });

    it('ends unpaused when a resume it already shows arrives while a read that will answer parked is out', async () => {
      const h = await opened();
      let answer: () => void = () => undefined;
      h.core.gate = new Promise<void>((resolve) => {
        answer = resolve;
      });
      h.core.wakeParked = parked;
      h.resource.readWebCoreSnapshot?.({ ...none, wakeParked: parked });
      await flush();
      h.core.wakeParked = null;
      h.resource.readWebCoreSnapshot?.(none);
      answer();
      await new Promise((resolve) => setTimeout(resolve, 300)); // its backoff
      await flush();
      expect(h.resource.getSnapshot().wakeParked).toBeNull();
      expect(h.calls).toEqual(['snapshot', 'snapshot', 'snapshot']);
    });

    it('reads once for a batch whose runtime change starts a read before its agent work is handed over', async () => {
      const h = await opened();
      h.core.wakeParked = parked;
      h.core.turns = [RUNNING.turn];
      h.core.activeExecution = RUNNING.execution;
      h.name({
        sessionId: 'session-1',
        runtimeStatus: 'streaming',
        activeTurnId: 'turn-9',
      });
      h.resource.readWebCoreSnapshot?.({ ...none, wakeParked: parked });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await flush();
      expect(h.calls).toEqual(['snapshot', 'snapshot']);
      expect(h.resource.getSnapshot().wakeParked).toEqual(parked);
    });
  });

  it('reads again when the runtime changes during a read, so an ended turn does not linger', async () => {
    const h = harness();
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await h.resource.open();
    await flush();
    let answer: () => void = () => undefined;
    h.core.gate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    h.core.turns = [RUNNING.turn];
    h.core.activeExecution = RUNNING.execution;
    h.name({
      sessionId: 'session-1',
      runtimeStatus: 'streaming',
      activeTurnId: 'turn-9',
    });
    await flush();
    // The turn ends while that read is still out.
    h.core.turns = [];
    h.core.activeExecution = null;
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await flush();
    answer();
    await new Promise((resolve) => setTimeout(resolve, 300)); // its backoff
    await flush();
    expect(h.calls).toEqual(['snapshot', 'snapshot', 'snapshot']);
    expect(h.resource.getSnapshot().running).toBe(false);
    expect(h.resource.getSnapshot().activeExecution).toBeNull();
  });

  it('retries a re-read that failed, so the runtime change it was for still lands', async () => {
    const h = harness();
    h.core.turns = [RUNNING.turn];
    h.core.activeExecution = RUNNING.execution;
    h.name({
      sessionId: 'session-1',
      runtimeStatus: 'streaming',
      activeTurnId: 'turn-9',
    });
    await h.resource.open();
    await flush();
    expect(h.resource.getSnapshot().running).toBe(true);
    h.core.turns = [];
    h.core.activeExecution = null;
    h.core.failNext = true;
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await flush();
    expect(h.resource.getSnapshot().running).toBe(true); // the read failed
    await new Promise((resolve) => setTimeout(resolve, 400));
    await flush();
    expect(h.calls).toEqual(['snapshot', 'snapshot', 'snapshot']);
    expect(h.resource.getSnapshot().running).toBe(false);
  });

  it('stops re-reading after a re-read that cannot be retried: one message too large (CAN-6924)', async () => {
    const h = harness();
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await h.resource.open();
    await flush();
    h.core.tooLarge = true;
    h.name({ sessionId: 'session-1', runtimeStatus: 'streaming' });
    await new Promise((resolve) => setTimeout(resolve, 600));
    await flush();
    expect(h.calls).toEqual(['snapshot', 'snapshot']);
  });

  it("continues a failed session once, follows the chat to the session the thread's re-read names, and sends there (CAN-6924)", async () => {
    const h = harness();
    h.core.sessionStatus = 'FAILED';
    h.name({ sessionId: 'session-1', runtimeStatus: 'failed' });
    await h.resource.open();
    await flush();
    const requestId = h.resource.send({ content: 'Hello again' });
    await flush();
    // The thread's re-read names where the chat is now (CAN-6924).
    expect(h.continued).toEqual(['session-1']);
    // No discovery: the binding adopts the session the thread now names.
    expect(h.calls).toEqual(['snapshot', 'snapshot']);
    expect(h.resource.getSnapshot().binding?.coreSessionId).toBe(
      'continued-session-1',
    );
    expect(h.sends).toEqual([requestId]);
    // Queued on the ended session, it goes out on the one the re-read named.
    expect(h.sendSessions).toEqual(['continued-session-1']);
    h.accept();
    await flush();
    // The thread names it again: nothing moves, and nothing is re-sent.
    h.name({ sessionId: 'continued-session-1', runtimeStatus: 'idle' });
    await flush();
    expect(h.resource.getSnapshot().attachment).toBe('attached');
    expect(h.resource.getSnapshot().binding?.coreSessionId).toBe(
      'continued-session-1',
    );
    expect(h.continued).toEqual(['session-1']);
    expect(h.sends).toEqual([requestId]);
    // The new binding's snapshot is later than the accepted state: retired.
    expect(deliveries(h)).toEqual([]);
  });

  it('keeps a chat on its listed session while its continuation runs, so it continues once', async () => {
    let continuing = true;
    const h = harness({
      continueSession: () =>
        new Promise<void>((resolve) => {
          if (!continuing) resolve();
        }),
    });
    h.core.sessionStatus = 'FAILED';
    h.name(null); // At load the thread names none: bound from the listing.
    await h.resource.open();
    await flush();
    h.resource.send({ content: 'Hello again' });
    await flush();
    expect(h.continued).toEqual(['session-1']);
    // The thread's first read names the ended session mid-continuation.
    h.name({ sessionId: 'session-1', runtimeStatus: 'failed' });
    await flush();
    continuing = false;
    expect(h.calls).toEqual(['listed session-1', 'snapshot']);
    expect(h.continued).toEqual(['session-1']);
  });

  it('keeps a chat on its listed session while a queued prompt is being edited, posting nothing until the edit ends', async () => {
    const h = harness();
    h.name(null); // At load the thread names none: bound from the listing.
    await h.resource.open();
    await flush();
    const requestId = h.resource.send({ content: 'Draft' });
    h.resource.setDeliveryEditLock(requestId, true);
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await flush();
    expect(h.calls).toEqual(['listed session-1', 'snapshot']);
    expect(h.sends).toEqual([]);
    h.resource.setDeliveryEditLock(requestId, false);
    await flush();
    expect(h.sends).toEqual([requestId]);
    h.accept();
    await flush();
    expect(h.resource.getSnapshot().attachment).toBe('attached');
    expect(h.resource.getSnapshot().binding?.coreSessionId).toBe('session-1');
    expect(h.sends).toEqual([requestId]);
  });

  it('backs off a move when a send starts while the account generation activates, delivering it once', async () => {
    let activations = 0;
    let activated: () => void = () => undefined;
    const h = harness({
      activation: () => {
        activations += 1;
        // Only the move's first activation is slow.
        return activations !== 2
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              activated = resolve;
            });
      },
    });
    h.name(null); // At load the thread names none: bound from the listing.
    await h.resource.open();
    await flush();
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await flush();
    expect(activations).toBe(2); // the move is activating
    const requestId = h.resource.send({ content: 'Hello' });
    await flush();
    expect(h.sends).toEqual([requestId]);
    activated();
    await flush();
    expect(h.calls).toEqual(['listed session-1', 'snapshot']);
    h.accept();
    await flush();
    // Idle again, the move completes: the send was not repeated, and the new
    // binding's later snapshot retires it rather than leaving it uncertain.
    expect(h.resource.getSnapshot().attachment).toBe('attached');
    expect(h.resource.getSnapshot().binding?.coreSessionId).toBe('session-1');
    expect(h.sends).toEqual([requestId]);
    expect(deliveries(h)).toEqual([]);
  });

  describe('Send now on a chat bound from its thread', () => {
    const queued = {
      turnId: 'turn-q',
      clientRequestId: 'request-q',
      messageId: 'message-q',
      queueOrder: '2',
      revision: 1,
      enqueuedAtMs: 0,
      text: 'Next',
      promptSource: 'human' as const,
      hasAttachments: false,
    };
    const sendNow = (h: ReturnType<typeof harness>) => {
      const view = () => h.resource.getSnapshot();
      return createConversationV2QueueCommands({
        commands: h.resource,
        getState: () => queueCommandStateOf(view()),
        getExecutionState: () => executionStateOfView(view()),
        uuid: () => 'command-1',
      }).force('conversation-v2-request:request-q');
    };
    const running = async () => {
      const h = harness();
      h.core.turns = [RUNNING.turn];
      h.core.activeExecution = RUNNING.execution;
      h.name({
        sessionId: 'session-1',
        runtimeStatus: 'streaming',
        activeTurnId: 'turn-9',
      });
      await h.resource.open();
      await flush();
      h.resource.observeWebCoreQueue?.({
        sessionId: 'session-1',
        stateVersion: '5',
        entries: [queued],
      });
      return h;
    };

    it("interrupts the running execution by Core's source key", async () => {
      const h = await running();
      await expect(sendNow(h)).resolves.toEqual({ kind: 'submitted' });
      expect(h.routeCommands).toEqual([
        { turnId: 'turn-q', operation: 'promote', interruptTurnId: 'source-9' },
      ]);
    });

    it('promotes with no interrupt once the thread reports the turn ended', async () => {
      const h = await running();
      h.core.turns = [];
      h.core.activeExecution = null;
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await flush();
      expect(h.resource.getSnapshot().activeExecution).toBeNull();
      await expect(sendNow(h)).resolves.toEqual({ kind: 'submitted' });
      expect(h.routeCommands).toEqual([
        { turnId: 'turn-q', operation: 'promote', interruptTurnId: undefined },
      ]);
    });
  });

  it('reads an adopted chat from a fresh snapshot, not the turns its listed binding read, and keeps its edit-hold support', async () => {
    const h = harness();
    h.core.turns = [RUNNING.turn];
    h.core.capabilities = { queuedEditHold: true };
    await h.resource.open();
    await flush();
    expect(h.resource.getSnapshot().running).toBe(true);
    // The turn ends before the thread's first read names the session.
    h.core.turns = [];
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await flush();
    expect(h.resource.getSnapshot().attachment).toBe('attached');
    expect(h.resource.getSnapshot().binding?.coreSessionId).toBe('session-1');
    const view = h.resource.getSnapshot();
    expect(view.activeExecution).toBeNull();
    expect(view.running).toBe(false);
    expect(view.queuedEditHoldSupported).toBe(true);
  });

  it('moves a chat bound from the listing once its thread names a session, only after a send in flight lands, delivering it once', async () => {
    const h = harness();
    h.name(null); // At load the thread names none: bound from the listing.
    await h.resource.open();
    await flush();
    expect(h.calls).toEqual(['listed session-1', 'snapshot']);
    const requestId = h.resource.send({ content: 'Hello' });
    await flush();
    expect(h.sends).toEqual([requestId]);
    // The thread names the session while the send is still posting: the
    // listed binding keeps the chat until it lands.
    h.name({ sessionId: 'session-1', runtimeStatus: 'streaming' });
    await flush();
    expect(h.calls).toEqual(['listed session-1', 'snapshot']);
    h.accept();
    await flush();
    expect(h.calls).toEqual(['listed session-1', 'snapshot', 'snapshot']);
    expect(h.sends).toEqual([requestId]);
    // Delivered once and settled: the new binding's snapshot is later than
    // its accepted state, so it is retired, not left uncertain.
    expect(deliveries(h)).toEqual([]);
    expect(h.resource.getSnapshot().attachment).toBe('attached');
  });

  it('reopens on the next session the thread names, and detaches when the thread closes', async () => {
    const h = harness();
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await h.resource.open();
    await flush();
    // Core moved the chat: its reads answer for the session the thread names.
    h.core.sessionId = 'session-2';
    h.name({ sessionId: 'session-2', runtimeStatus: 'idle' });
    await flush();
    expect(h.calls).toEqual(['snapshot', 'snapshot']);
    expect(h.resource.getSnapshot().binding?.coreSessionId).toBe('session-2');
    expect(h.resource.getSnapshot().snapshotError).toBeNull();
    // A thread that closes leaves the binding detached, not rediscovered.
    h.name(null);
    await flush();
    expect(h.resource.getSnapshot().attachment).toBe('detached');
    expect(h.calls).toEqual(['snapshot', 'snapshot']);
  });
  it('binds a chat created in this tab, which no listing names, within one snapshot read once its thread names the session (CAN-6924)', async () => {
    const h = harness({ unlisted: true });
    await h.resource.open();
    await flush();
    expect(h.resource.getSnapshot().hostStatus).toBe('discovering');
    expect(h.calls).toEqual([]);
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await flush();
    expect(h.calls).toEqual(['snapshot']);
    expect(h.resource.getSnapshot().hostStatus).toBe('ready');
  });

  it('sends the first message of a chat created in an already-loaded project over the web core at once, with no wait (CAN-6924)', async () => {
    jest.useFakeTimers();
    try {
      const h = harness({
        unlisted: true,
        connection: fakeConnection('online'),
      });
      const opened = h.resource.open();
      // The create's answer names the chat v2: its thread binds and names it.
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await jest.advanceTimersByTimeAsync(10);
      await opened;
      const requestId = h.resource.send({ content: 'First message' });
      await jest.advanceTimersByTimeAsync(10);
      expect(h.sends).toEqual([requestId]);
      expect(h.sendSessions).toEqual(['session-1']);
      h.accept();
      await jest.advanceTimersByTimeAsync(10);
      expect(h.resource.getSnapshot().snapshotError).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('fails an open whose thread names no session in time, offline only when the connection is not online, and still binds once it does (CAN-6924)', async () => {
    for (const state of ['online', 'offline'] as const) {
      jest.useFakeTimers();
      try {
        const h = harness({
          unlisted: true,
          connection: fakeConnection(state),
        });
        await h.resource.open();
        await jest.advanceTimersByTimeAsync(AWAIT_SESSION_MS - 1);
        expect(h.resource.getSnapshot().snapshotError).toBeNull();
        await jest.advanceTimersByTimeAsync(1);
        expect(h.resource.getSnapshot().snapshotError).toEqual({
          message:
            state === 'online' ? CONVERSATION_NOT_LOADED : CONVERSATION_OFFLINE,
          retryable: true,
        });
        h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
        await jest.advanceTimersByTimeAsync(10);
        expect(h.resource.getSnapshot().hostStatus).toBe('ready');
        expect(h.resource.getSnapshot().snapshotError).toBeNull();
        // A binding that goes, or found its session, leaves no wait behind.
        h.resource.dispose();
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    }
  });

  it("shows a recipient's chat the web core does not scope yet as not loaded, never offline, and its Try again reloads the listing without rechecking the share (CAN-6924)", async () => {
    const recheckShare = jest.fn(async () => true);
    const h = harness({ recipient: true, sessionless: true, recheckShare });
    await h.resource.open();
    await flush();
    const failure = h.resource.getSnapshot().snapshotError;
    expect(failure).toEqual({
      message: CONVERSATION_UNSCOPED,
      retryable: true,
    });
    // The notice's Try again is the plain listing reload, which never revokes.
    expect(
      conversationHistoryNotice({
        loadError: failure?.message,
        olderError: null,
        authoritative: undefined,
      }),
    ).toEqual({ message: null, retry: 'reload' });
    expect(recheckShare).not.toHaveBeenCalled();
  });

  it('shows no error while the connection first connects, and reads once it is online (CAN-6924)', async () => {
    jest.useFakeTimers();
    try {
      const connection = fakeConnection('connecting');
      const h = harness({ connection });
      const opened = h.resource.open();
      await jest.advanceTimersByTimeAsync(5_000);
      expect(h.calls).toEqual(['listed session-1']);
      expect(h.resource.getSnapshot().snapshotError).toBeNull();
      connection.set('online');
      await jest.advanceTimersByTimeAsync(10);
      await opened;
      expect(h.calls).toEqual(['listed session-1', 'snapshot']);
      expect(h.resource.getSnapshot().hostStatus).toBe('ready');
    } finally {
      jest.useRealTimers();
    }
  });

  it('reads a failed snapshot again at once on Try again, over the web core (CAN-6924)', async () => {
    jest.useFakeTimers();
    try {
      // Online, as a page read is only sent then: the first one fails.
      const h = harness({ connection: fakeConnection('online') });
      h.core.failNext = true;
      const opened = h.resource.open();
      await jest.advanceTimersByTimeAsync(10);
      await opened;
      expect(h.resource.getSnapshot().snapshotError).toEqual({
        message: CONVERSATION_NOT_LOADED,
        retryable: true,
      });
      h.resource.retrySnapshot?.();
      await jest.advanceTimersByTimeAsync(1);
      expect(h.calls).toEqual(['listed session-1', 'snapshot', 'snapshot']);
      expect(h.resource.getSnapshot().hostStatus).toBe('ready');
    } finally {
      jest.useRealTimers();
    }
  });
  it('reads at once on Try again while a failed recovery read waits out its backoff (CAN-6924)', async () => {
    jest.useFakeTimers();
    try {
      const h = harness();
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      const opened = h.resource.open();
      await jest.advanceTimersByTimeAsync(10);
      await opened;
      // A queue command finds the queue moved: the store recovers, and that
      // read fails, so the next one waits on its backoff.
      h.commandRefusals.push(
        new ConversationCommandRecoveredError('TURN_NOT_QUEUED', '5'),
      );
      h.core.failNext = true;
      await h.resource
        .command('turn-q', 'cancel', {
          commandId: 'command-1',
          expectedStateVersion: '5',
        })
        .catch(() => undefined);
      await jest.advanceTimersByTimeAsync(1);
      expect(h.resource.getSnapshot().snapshotError?.retryable).toBe(true);
      const reads = h.calls.filter((call) => call === 'snapshot').length;
      h.resource.retrySnapshot?.();
      await jest.advanceTimersByTimeAsync(1);
      expect(h.calls.filter((call) => call === 'snapshot')).toHaveLength(
        reads + 1,
      );
    } finally {
      jest.useRealTimers();
    }
  });
  it("ends a lost queue command's re-read when the conversation is too large to read, with no repeated reads (CAN-6924)", async () => {
    jest.useFakeTimers();
    try {
      const h = harness();
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      const opened = h.resource.open();
      await jest.advanceTimersByTimeAsync(10);
      await opened;
      // The command's answer is lost, and its queue re-read is refused for
      // good: one message is over the page ceiling.
      h.commandRefusals.push(
        new ConversationTransportError('The answer was lost.', {
          uncertain: true,
          retryable: true,
        }),
      );
      h.core.tooLarge = true;
      const reads = h.calls.filter((call) => call === 'snapshot').length;
      const error: unknown = await h.resource
        .command('turn-q', 'cancel', {
          commandId: 'command-1',
          expectedStateVersion: '1',
        })
        .catch((caught: unknown) => caught);
      let shown: boolean | undefined;
      if (error instanceof ConversationTransportError)
        void error.queueRead?.shown.then((installed) => {
          shown = installed;
        });
      // The composer's line, as the page keeps it.
      let line: string | null = null;
      reportQueueCommandFailure(error, 'cancel', (next) => {
        line = typeof next === 'function' ? next(line) : next;
      });
      await jest.advanceTimersByTimeAsync(30_000);
      // Let go, still unconfirmed, after the one refused read, and never
      // said to show the queue: no read of it is in.
      expect(error).toBeInstanceOf(ConversationTransportError);
      expect(shown).toBe(false);
      expect(line).toBe(QUEUE_COMMAND_UNREADABLE_NOTICE);
      expect(h.calls.filter((call) => call === 'snapshot')).toHaveLength(
        reads + 1,
      );
    } finally {
      jest.useRealTimers();
    }
  });
  it('passes a mid-turn rediscover through to the client bridge with no transcript replace, and the running turn neither ends nor starts again (CAN-6924)', async () => {
    const h = harness();
    h.core.turns = [RUNNING.turn];
    h.core.activeExecution = RUNNING.execution;
    h.core.messages = [
      {
        ...v2Message,
        id: 'message-9',
        clientRequestId: 'request-9',
        turnId: 'turn-9',
        content: 'Keep going.',
        artifacts: [],
      },
    ];
    h.name({
      sessionId: 'session-1',
      runtimeStatus: 'streaming',
      activeTurnId: 'turn-9',
    });
    // The page's bridge, fed every view the binding publishes.
    const calls: string[] = [];
    const bridge = createConversationHostClientBridge(
      {
        emitChatMessage: () => calls.push('emit'),
        startTurn: () => calls.push('start'),
        settleTurn: () => calls.push('settle'),
        resetStream: () => calls.push('reset'),
      },
      { onTranscriptReplaced: () => calls.push('replace') },
    );
    const stop = h.resource.subscribe(() =>
      bridge.apply(h.resource.getSnapshot()),
    );
    await h.resource.open();
    await flush();
    expect(calls).toEqual(['emit', 'start']);
    calls.length = 0;
    // The chat rebinds where it is while its turn runs.
    await h.resource.rediscover();
    await flush();
    expect(h.calls).toEqual(['snapshot', 'snapshot']);
    expect(calls).toEqual([]);
    stop();
  });
});
