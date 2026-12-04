import {
  TurnHeldForBackgroundWorkError,
  type TurnSessionReuseDecision,
} from '../../lib/turn-session-reuse';
// A credit-held prompt resent after funding (CAN-7488). Runs the real queue
// (drain, dispatch, Run now, credit hold) and the real chat-service send, whose
// accepted-prompt check completes a resend that carries no new attempt.
// Faked: the provider turn, chat-state storage, and auth/gateway preflights.
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import type { ChatQueueService } from '../chat-queue-service';
import { activeProviderDeferredToolsAllowed } from '../chat-queue-service';
import type * as AuthPreflightErrorModule from '../../lib/auth-preflight-error';

let mockNativeBackground = false;
let mockNativeRestartRequired = false;
const mockLivePlugins = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: [],
};
const mockAuthPlugins: unknown[] = [];
// The live session's plugins and deferred tools, and the chat's committed
// ones (CAN-8630); no committed tab leaves a queued row's own.
let mockLivePluginSelections: object = mockLivePlugins;
let mockLiveDeferredTools: boolean | undefined;
let mockCommittedPlugins:
  | Pick<ChatSendMessageRequest, 'pluginSelections' | 'deferredToolsAllowed'>
  | undefined;
// The plugins on the chat tab chat-service reads after Auto routing, and
// how many of those reads fail next.
let mockTabPlugins: object | undefined;
// The tab's deferred-tools setting chat-service reads after Auto routing.
let mockTabDeferredTools: boolean | undefined;
// The registered session's own deferred-tools setting (CAN-8830).
let mockSessionDeferredTools: boolean | undefined;
let mockTabReadFailures = 0;
// Auth preflight refuses a connector while set.
let mockAuthRefusal = false;
// Replaces the queue's next committed-plugins read, once.
let mockCommittedRead: (() => Promise<typeof mockCommittedPlugins>) | undefined;
// The live provider session, present only where a case needs one.
let mockLiveSession = false;
let mockLiveModel = 'gpt-6.1-sol';
const mockLiveModelSwitches: { model: string; turnsBefore: number }[] = [];
function mockReuseDecision(
  request: ChatSendMessageRequest,
): Promise<TurnSessionReuseDecision> {
  return Promise.resolve(
    mockNativeBackground &&
      mockNativeRestartRequired &&
      request.useLiveSessionSettings !== true
      ? { kind: 'recycle', changedOptions: ['model'], recreateReasons: [] }
      : { kind: 'reuse' },
  );
}

interface ProviderTurn {
  userMessageId: string;
  providerEventSequenceNamespace: string | undefined;
  eventMutationIds: string[];
  planMode: boolean | undefined;
  useLiveSessionSettings: true | undefined;
  pluginSelections?: unknown;
  executionContext?: string;
}

interface QueueDispatch {
  userMessageId: string;
  creditRetryAttemptId: string | undefined;
  outcome: 'resolved' | 'rejected';
  /** The chat-service send has returned or thrown. */
  settled?: true;
}

const mockState: {
  service: ChatQueueService | undefined;
  mutations: Set<string>;
  providerTurns: ProviderTurn[];
  /** What the queue passed to the chat-service send. */
  dispatches: QueueDispatch[];
  /** Turn terminals reaching the queue, as `<status>:<turn id>`. */
  terminals: string[];
  /** Makes the Run now receipt write fail after a native delivery. */
  failReceiptWrite: boolean;
  /** Mutation ids whose write throws. */
  failingMutations: Set<string>;
  /** Mutation ids whose next write throws once. */
  failOnceMutations: Set<string>;
  /** Makes the provider turn end before accepting the prompt, as a Stop does. */
  stopBeforeAcceptance: boolean;
  /** Provider events each turn emits. */
  eventsPerTurn: number;
  /** The queued send's turn preparation, which a Stop cancels. */
  preparation: { cancelled: boolean; finish(): void };
  /** Run now receipts written outside an acceptance, by command id. */
  receipts: string[];
  /** Prompts the App Advisor provider received. */
  advisorDeliveries: string[];
  /** Tabs chat-service wrote back after a send. */
  tabWrites: Array<{ id?: string; pluginSelections?: unknown }>;
} = {
  service: undefined,
  mutations: new Set(),
  providerTurns: [],
  dispatches: [],
  terminals: [],
  failReceiptWrite: false,
  failingMutations: new Set(),
  failOnceMutations: new Set(),
  stopBeforeAcceptance: false,
  eventsPerTurn: 1,
  preparation: { cancelled: false, finish: (): void => undefined },
  receipts: [],
  advisorDeliveries: [],
  tabWrites: [],
};

function mockPartially(
  path: string,
  overrides: Record<string, unknown>,
): object {
  return new Proxy(overrides, {
    get: (target, property): unknown =>
      typeof property === 'string' && property in target
        ? target[property]
        : jest.requireActual<Record<string | symbol, unknown>>(path)[property],
    has: (target, property): boolean =>
      property in target ||
      property in jest.requireActual<Record<string | symbol, unknown>>(path),
  });
}

jest.mock('../chat-queue-service', () =>
  mockPartially('../chat-queue-service', {
    getChatQueueService: (): ChatQueueService => {
      if (!mockState.service) throw new Error('queue not wired');
      return mockState.service;
    },
  }),
);

jest.mock('../chat-state-service', () => {
  const ingest = (input: { mutationId: string }): boolean => {
    if (
      mockState.failingMutations.has(input.mutationId) ||
      mockState.failOnceMutations.delete(input.mutationId)
    )
      throw new Error('acceptance write failed');
    if (mockState.mutations.has(input.mutationId)) return false;
    mockState.mutations.add(input.mutationId);
    return true;
  };
  const fake: Record<string, unknown> = {
    runWithScopeActivity: (_scope: unknown, run: () => Promise<unknown>) =>
      run(),
    commitTurnOverrideModelFor: () => Promise.resolve(),
    ensureChatForTrustedSend: () => Promise.resolve(),
    // A thrown write reaches the caller as a rejected promise.
    ingestProviderEvent: (input: { mutationId: string }) =>
      Promise.resolve().then(() => ingest(input)),
    ingestProviderEventWithResult: (input: { mutationId: string }) =>
      Promise.resolve().then(() => ({
        outcome: ingest(input) ? 'applied' : 'not-applied',
      })),
    hasMutation: (_scope: unknown, mutationId: string) =>
      Promise.resolve(mockState.mutations.has(mutationId)),
    recordCommandReceipt: (
      _target: unknown,
      receipt: { commandId: string },
    ) => {
      if (mockState.failReceiptWrite)
        return Promise.reject(new Error('receipt write failed'));
      mockState.receipts.push(receipt.commandId);
      return Promise.resolve();
    },
    replaceCompatibilityTabs: (
      _scope: unknown,
      file: { tabs: Array<{ id?: string; pluginSelections?: unknown }> },
    ) => {
      mockState.tabWrites.push(...file.tabs);
      return Promise.resolve();
    },
    cancelRetainedTerminalAgentInput: () => Promise.resolve('not_found'),
    editRetainedTerminalAgentInput: () => Promise.resolve('not_found'),
  };
  return {
    getChatStateService: (): object =>
      new Proxy(fake, {
        get: (target, property): unknown => {
          if (typeof property === 'string' && property in target)
            return target[property];
          if (property === 'then') return undefined;
          return (): Promise<undefined> => Promise.resolve(undefined);
        },
      }),
  };
});

// The provider turn records what reaches it, accepts the turn, and ingests one
// provider event under the turn's event namespace.
jest.mock('../../lib/worktree-chat-turn', () =>
  mockPartially('../../lib/worktree-chat-turn', {
    dispatchWorktreeChatTurn: async (options: {
      userMessageId: string;
      projectId: string;
      worktreeId: string;
      chatId: string;
      useLiveSessionSettings?: true;
      planMode?: boolean;
      pluginSelections?: unknown;
      executionContext?: string;
      providerEventSequenceNamespace?: string;
      onTurnAccepted?: () => void;
      onBeforeChatEvent?: (event: Record<string, unknown>) => Promise<unknown>;
    }): Promise<void> => {
      // A native provider with live tasks cannot accept replacing its
      // settings. Keep this external session refusal separate from the host
      // queue under test; no real provider process is needed.
      if (
        mockNativeBackground &&
        mockNativeRestartRequired &&
        options.useLiveSessionSettings !== true
      )
        throw new TurnHeldForBackgroundWorkError();
      const turn: ProviderTurn = {
        userMessageId: options.userMessageId,
        providerEventSequenceNamespace: options.providerEventSequenceNamespace,
        eventMutationIds: [],
        planMode: options.planMode,
        useLiveSessionSettings: options.useLiveSessionSettings,
        pluginSelections: options.pluginSelections,
        executionContext: options.executionContext,
      };
      mockState.providerTurns.push(turn);
      if (mockState.stopBeforeAcceptance) {
        // Stop cancels the preparation; the provider never takes the prompt.
        mockState.preparation.cancelled = true;
        return;
      }
      options.onTurnAccepted?.();
      const before = new Set(mockState.mutations);
      for (let sequence = 0; sequence < mockState.eventsPerTurn; sequence++)
        await options.onBeforeChatEvent?.({
          projectId: options.projectId,
          worktreeId: options.worktreeId,
          chatId: options.chatId,
          data: { type: 'assistant', text: 'hello' },
          sequenceNamespace:
            options.providerEventSequenceNamespace ?? 'initial',
          sequence,
          turnUserMessageId: options.userMessageId,
        });
      turn.eventMutationIds = [...mockState.mutations].filter(
        (id) => !before.has(id),
      );
    },
  }),
);

jest.mock('../../lib/auth-preflight', () =>
  mockPartially('../../lib/auth-preflight', {
    assertTurnAuthDependencies: (input: {
      pluginSelections?: unknown;
    }): Promise<void> => {
      mockAuthPlugins.push(input.pluginSelections);
      if (!mockAuthRefusal) return Promise.resolve();
      const { TurnAuthPreflightBlockedError } = jest.requireActual<
        typeof AuthPreflightErrorModule
      >('../../lib/auth-preflight-error');
      return Promise.reject(
        new TurnAuthPreflightBlockedError([
          {
            dependencyClass: 'mcp',
            dependencyId: 'connector-a',
            displayName: 'Connector A',
            failureClass: 'expired',
            recovery: { kind: 'none' },
          },
        ]),
      );
    },
  }),
);
jest.mock('../../lib/model-gateway-turn', () =>
  mockPartially('../../lib/model-gateway-turn', {
    assertTurnModelGatewayRoute: (): Promise<void> => Promise.resolve(),
  }),
);
jest.mock('../../lib/retired-chat-scope-guard', () =>
  mockPartially('../../lib/retired-chat-scope-guard', {
    assertChatScopeAcceptsTurns: (): void => undefined,
  }),
);
jest.mock('../stopped-turn-resume-service', () =>
  mockPartially('../stopped-turn-resume-service', {
    getStoppedTurnResumeService: (): object => ({
      recordTurnContext: (): void => undefined,
    }),
  }),
);
jest.mock('../../lib/transient-error-retry-service', () =>
  mockPartially('../../lib/transient-error-retry-service', {
    cancelTransientRetryForChat: (): boolean => false,
  }),
);
jest.mock('../../agents/session-manager', () =>
  mockPartially('../../agents/session-manager', {
    chatHasNativeBackgroundWork: (): boolean => mockNativeBackground,
    getSessionDeferredToolsAllowed: (): boolean | undefined =>
      mockSessionDeferredTools,
    getSession: (): object | undefined =>
      mockLiveSession
        ? {
            setModel: (model: string): Promise<void> => {
              mockLiveModelSwitches.push({
                model,
                turnsBefore: mockState.providerTurns.length,
              });
              return Promise.resolve();
            },
          }
        : undefined,
    updateSessionModel: (_key: string, model: string): void => {
      mockLiveModel = model;
    },
    getSessionSystemPromptAppend: (): string | undefined =>
      mockLiveSession ? 'live instructions' : undefined,
    getSessionTurnSettings: (): object | undefined =>
      mockNativeBackground
        ? {
            model: mockLiveModel,
            providerType: 'codex',
            executionHarness: 'codex',
            planMode: false,
            codexProposalMode: 'optional',
            pluginSelections: mockLivePluginSelections,
            deferredToolsAllowed: mockLiveDeferredTools,
          }
        : undefined,
  }),
);

// The model catalog is not loaded here; the turn's runtime keeps its prompt.
jest.mock('../../agents/agent-model-runtime', () => ({
  resolveAgentModelRuntime: (options: {
    model: string;
    systemPromptAppend?: string;
  }): Promise<object> =>
    Promise.resolve({
      selectedModel: options.model,
      runtimeModel: options.model,
      providerType: 'codex',
      executionHarness: 'codex',
      systemPromptAppend: options.systemPromptAppend,
    }),
}));

// Session reuse is an external provider dependency here. Keep its decision
// deterministic rather than discovering accounts or launching a real provider.
jest.mock('../../lib/turn-session-reuse', () =>
  mockPartially('../../lib/turn-session-reuse', {
    decideTurnSessionReuse: mockReuseDecision,
  }),
);

jest.mock('../../lib/cowork-work-entries', () =>
  mockPartially('../../lib/cowork-work-entries', {
    listWorkEntryIds: (): Promise<string[]> => Promise.resolve(['wt-1']),
  }),
);
jest.mock('../../lib/chat-tabs-reader', () =>
  mockPartially('../../lib/chat-tabs-reader', {
    readChatTabsFile: (): Promise<object> =>
      mockTabReadFailures > 0 && mockTabReadFailures-- > 0
        ? Promise.reject(new Error('Tab read failed'))
        : Promise.resolve({
            version: 1,
            activeTabId: 'chat-1',
            tabs: [
              {
                id: 'chat-1',
                title: 'Chat',
                createdAt: '2026-01-01T00:00:00.000Z',
                messages: [],
                kind: 'chat',
                ...(mockTabPlugins ? { pluginSelections: mockTabPlugins } : {}),
                ...(mockTabDeferredTools === undefined
                  ? {}
                  : { deferredToolsAllowed: mockTabDeferredTools }),
              },
            ],
          }),
  }),
);
// The App Advisor provider takes the prompt and reports it accepted.
jest.mock('../../app-advisor/chat-service', () => ({
  dispatchAppAdvisorChatMessage: (
    req: { userMessageId: string },
    options: { onTurnAccepted?: () => void },
  ): Promise<void> => {
    mockState.advisorDeliveries.push(req.userMessageId);
    options.onTurnAccepted?.();
    return Promise.resolve();
  },
}));

// eslint-disable-next-line import/first
import {
  dispatchHostQueuedWorktreeChatMessage,
  sendWorktreeChatMessage,
  setAutoModelRoutingDispatcher,
  setSpecialNativeChatDispatcher,
} from '../chat-service';
// eslint-disable-next-line import/first
import { createQueueHarness, type QueueHarness } from './helpers/queue-harness';
// eslint-disable-next-line import/first
import { prepareWorktreeTurnSession } from '../../lib/worktree-chat-turn';

jest.setTimeout(30_000);

const target = { projectId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1' };
const request = (userMessageId = 'm1'): ChatSendMessageRequest => ({
  ...target,
  userMessageId,
  text: `queued ${userMessageId}`,
  // Codex keeps the send off the Claude terminal-mode branch.
  providerType: 'codex',
});

function setUp(funding: { funded: boolean }): QueueHarness {
  mockAuthPlugins.length = 0;
  mockState.mutations = new Set();
  mockState.providerTurns = [];
  mockState.dispatches = [];
  mockState.terminals = [];
  mockState.failingMutations = new Set();
  mockState.failOnceMutations = new Set();
  mockState.stopBeforeAcceptance = false;
  mockState.eventsPerTurn = 1;
  mockState.preparation = { cancelled: false, finish: (): void => undefined };
  mockState.receipts = [];
  mockState.advisorDeliveries = [];
  mockState.tabWrites = [];
  const harness = createQueueHarness({
    readCreditFunding: () => Promise.resolve(funding.funded),
    hasNativeBackgroundWork: () => mockNativeBackground,
    readPersistedTabOptions: () => Promise.resolve({}),
    readCommittedPluginSelections: () => {
      const read = mockCommittedRead;
      mockCommittedRead = undefined;
      return read ? read() : Promise.resolve(mockCommittedPlugins);
    },
    decideTurnSessionReuse: mockReuseDecision,
    beginTurnPreparation: () => mockState.preparation,
    dispatch: async (req, origin, fromQueue, authorization, options) => {
      const record: QueueDispatch = {
        userMessageId: req.userMessageId,
        creditRetryAttemptId: options?.creditRetryAttemptId,
        outcome: 'resolved',
      };
      mockState.dispatches.push(record);
      try {
        await dispatchHostQueuedWorktreeChatMessage(
          req,
          origin === 'portal' ? 'portal' : 'desktop',
          fromQueue,
          authorization,
          options,
        );
      } catch (error) {
        record.outcome = 'rejected';
        throw error;
      } finally {
        record.settled = true;
      }
    },
  });
  const realTerminal = harness.service.onTurnTerminal.bind(harness.service);
  harness.service.onTurnTerminal = (...args): void => {
    mockState.terminals.push(`${args[1]}:${String(args[2])}`);
    realTerminal(...args);
  };
  mockState.service = harness.service;
  return harness;
}

function queuedRowIds(harness: QueueHarness): string[] {
  return (
    harness.service
      .getWorktreeSnapshots('ws-1', 'wt-1')
      .find((event) => event.chatId === 'chat-1')
      ?.queue?.map((row) => row.id) ?? []
  );
}

/** The provider accepts m1, then its turn ends with no billing source. */
async function refuseFirstAttemptForCredits(
  harness: QueueHarness,
): Promise<void> {
  harness.service.hydratePersistedInput(request(), 'row-1', 'desktop', 1);
  harness.service.releaseInputOwnership(target);
  await harness.flush();
  expect(mockState.providerTurns.map((turn) => turn.userMessageId)).toEqual([
    'm1',
  ]);
  expect(mockState.mutations.has('chat-1:m1:accepted')).toBe(true);
  harness.service.onTurnTerminal(target, 'error', 'm1', 'insufficient_credits');
  await harness.flush();
  expect(queuedRowIds(harness)).toEqual(['row-1']);
}

/** The resend reached the provider as a new attempt with its own events. */
function expectNewAttempt(harness: QueueHarness): void {
  expect(
    mockState.dispatches.map((dispatch) => [
      dispatch.userMessageId,
      dispatch.outcome,
    ]),
  ).toEqual([
    ['m1', 'resolved'],
    ['m1', 'resolved'],
  ]);
  expect(mockState.dispatches[0]?.creditRetryAttemptId).toBeUndefined();
  expect(typeof mockState.dispatches[1]?.creditRetryAttemptId).toBe('string');
  const resend = mockState.providerTurns[1];
  expect(mockState.providerTurns).toHaveLength(2);
  expect(resend?.providerEventSequenceNamespace).toEqual(expect.any(String));
  expect(resend?.eventMutationIds).toEqual([
    `chat-1:m1:provider:${resend?.providerEventSequenceNamespace ?? ''}:0`,
  ]);
  expect(mockState.terminals).toEqual(['error:m1']);
  expect(queuedRowIds(harness)).toEqual([]);
}

describe('credit-held prompt resent after funding (CAN-7488)', () => {
  it('the automatic resend reaches the provider as a new attempt', async () => {
    const funding = { funded: false };
    const harness = setUp(funding);
    await refuseFirstAttemptForCredits(harness);
    // Still unfunded: the hold keeps the prompt queued.
    await harness.flush();
    expect(mockState.dispatches).toHaveLength(1);

    funding.funded = true;
    await harness.flush();
    expectNewAttempt(harness);
  });

  it('Run now on the funded hold sends the same new attempt', async () => {
    const funding = { funded: false };
    const harness = setUp(funding);
    await refuseFirstAttemptForCredits(harness);
    funding.funded = true;
    // No flush first: Run now reaches the hold before a drain releases it.
    await expect(harness.service.force(target, 'row-1')).resolves.toBe(
      'applied',
    );
    await harness.flush();
    expectNewAttempt(harness);
  });

  it("restoring a credit-refused chat's rows through hydratePersistedInput sends the refused prompt once", async () => {
    // Enters at the queue's restore entry point with the saved refusal and accepted prompt supplied directly, so the chat-state save and load path is not covered here.
    const funding = { funded: false };
    const harness = setUp(funding);
    // m1 was accepted, then refused; the restart restores the refused row and
    // a replayed copy of the same prompt, then a prompt never sent.
    mockState.mutations.add('chat-1:m1:user-prompt');
    mockState.mutations.add('chat-1:m1:accepted');
    harness.service.holdDrainsForStartup();
    for (const [rowId, userMessageId] of [
      ['row-1', 'm1'],
      ['row-1-replay', 'm1'],
      ['row-2', 'm2'],
    ] as const)
      harness.service.hydratePersistedInput(
        request(userMessageId),
        rowId,
        'desktop',
        1,
        undefined,
        undefined,
        { creditRefused: true },
      );
    harness.service.releaseInputOwnership(target);
    harness.service.releaseStartupDrainHold();
    await harness.flush();
    expect(mockState.dispatches).toHaveLength(0);

    funding.funded = true;
    await harness.flush();
    expect(mockState.providerTurns.map((turn) => turn.userMessageId)).toEqual([
      'm1',
    ]);
    expect(mockState.providerTurns[0]?.providerEventSequenceNamespace).toEqual(
      expect.any(String),
    );
    harness.service.onTurnTerminal(target, 'complete', 'm1');
    await harness.flush();
    // The replayed copy is taken as already sent; m2 then sends normally.
    expect(mockState.providerTurns.map((turn) => turn.userMessageId)).toEqual([
      'm1',
      'm2',
    ]);
    expect(queuedRowIds(harness)).toEqual([]);
  });
  it('keeps a delivered native Run now sent once when its receipt write fails', async () => {
    const harness = setUp({ funded: true });
    const nativeTarget = { ...target, projectId: 'pipeline-editor' };
    const delivered: string[] = [];
    setSpecialNativeChatDispatcher(
      (req) => {
        delivered.push(req.userMessageId);
        return Promise.resolve();
      },
      {
        getMainWindow: () => null,
        getAppAdvisorWindow: () => null,
        openAppAdvisorWindow: () => Promise.reject(new Error('unused')),
        ensureAppAdvisorWindow: () => Promise.reject(new Error('unused')),
      },
    );
    mockState.failReceiptWrite = true;
    try {
      harness.service.holdDrainsForStartup();
      harness.service.hydratePersistedInput(
        { ...request('native-1'), projectId: 'pipeline-editor' },
        'native-row',
        'desktop',
        1,
      );
      harness.service.releaseInputOwnership(nativeTarget);
      await expect(
        harness.service.force(nativeTarget, 'native-row', {
          commandId: 'run-now-native',
          outcome: 'applied',
        }),
      ).resolves.toBe('applied');
      harness.service.releaseStartupDrainHold();
      await harness.flush();
      // Delivered once; the failed receipt write neither restores the row nor
      // leads queue recovery to send it again.
      expect(delivered).toEqual(['native-1']);
      expect(
        harness.service
          .getWorktreeSnapshots('pipeline-editor', 'wt-1')
          .find((event) => event.chatId === 'chat-1')
          ?.queue?.map((row) => row.id) ?? [],
      ).toEqual([]);
    } finally {
      mockState.failReceiptWrite = false;
    }
  });

  it('commits a Run now acceptance even when a consolidated watcher prompt write fails after handoff', async () => {
    const harness = setUp({ funded: true });
    mockState.failingMutations.add('chat-1:watcher-1:accepted');
    harness.service.holdDrainsForStartup();
    harness.service.hydratePersistedInput(
      { ...request('m1'), consolidatedWatcherUserMessageIds: ['watcher-1'] },
      'row-1',
      'desktop',
      1,
    );
    harness.service.releaseInputOwnership(target);
    await expect(
      harness.service.force(target, 'row-1', {
        commandId: 'run-now-consolidated',
        outcome: 'applied',
      }),
    ).resolves.toBe('applied');
    harness.service.releaseStartupDrainHold();
    await harness.flush();
    expect(mockState.providerTurns.map((turn) => turn.userMessageId)).toEqual([
      'm1',
    ]);
    // The send's own acceptance, which carries its receipt, still commits.
    expect(mockState.mutations.has('chat-1:m1:accepted')).toBe(true);
  });

  it('does not answer applied for a portal Run now that a Stop cancels before the provider accepts it', async () => {
    const harness = setUp({ funded: true });
    mockState.stopBeforeAcceptance = true;
    harness.service.holdDrainsForStartup();
    harness.service.hydratePersistedInput(request('m1'), 'row-1', 'portal', 1);
    harness.service.releaseInputOwnership(target);
    await expect(
      harness.service.force(target, 'row-1', {
        commandId: 'run-now-portal-stopped',
        outcome: 'applied',
      }),
    ).resolves.not.toBe('applied');
    harness.service.releaseStartupDrainHold();
    await harness.flush();
    expect(mockState.mutations.has('chat-1:m1:accepted')).toBe(false);
  });

  it('retries a failed acceptance of an ordinary local send on its next provider event', async () => {
    const harness = setUp({ funded: true });
    mockState.failOnceMutations.add('chat-1:m1:accepted');
    // The first event waits on the failing attempt; the next one retries.
    mockState.eventsPerTurn = 2;
    harness.service.hydratePersistedInput(request('m1'), 'row-1', 'desktop', 1);
    harness.service.releaseInputOwnership(target);
    await harness.flush();
    expect(mockState.providerTurns.map((turn) => turn.userMessageId)).toEqual([
      'm1',
    ]);
    // The first write failed; the provider event retried and committed it.
    expect(mockState.failOnceMutations.size).toBe(0);
    expect(mockState.mutations.has('chat-1:m1:accepted')).toBe(true);
  });

  it('records the Run now receipt of an App Advisor send whose acceptance write fails after handoff', async () => {
    const harness = setUp({ funded: true });
    const advisorTarget = { ...target, projectId: 'app-advisor' };
    setSpecialNativeChatDispatcher(() => Promise.resolve(), {
      getMainWindow: () => null,
      getAppAdvisorWindow: () => null,
      openAppAdvisorWindow: () => Promise.reject(new Error('unused')),
      ensureAppAdvisorWindow: () => Promise.reject(new Error('unused')),
    });
    mockState.failingMutations.add('chat-1:advisor-1:accepted');
    harness.service.holdDrainsForStartup();
    harness.service.hydratePersistedInput(
      { ...request('advisor-1'), projectId: 'app-advisor' },
      'advisor-row',
      'portal',
      1,
    );
    harness.service.releaseInputOwnership(advisorTarget);
    await expect(
      harness.service.force(advisorTarget, 'advisor-row', {
        commandId: 'run-now-advisor',
        outcome: 'applied',
      }),
    ).resolves.toBe('applied');
    harness.service.releaseStartupDrainHold();
    await harness.flush();
    expect(mockState.advisorDeliveries).toEqual(['advisor-1']);
    expect(mockState.receipts).toEqual(['run-now-advisor']);
  });
});

describe('background-only prompt progress (CAN-8030)', () => {
  afterEach(() => {
    mockNativeBackground = false;
    mockNativeRestartRequired = false;
  });
  it('continues an ordinary prompt using live settings without forcing or stopping background work', async () => {
    const harness = setUp({ funded: true });
    mockNativeBackground = true;
    mockNativeRestartRequired = true;
    const pendingRequest = {
      ...request(),
      model: 'gpt-6.2-sol',
      planMode: false,
    };
    await harness.service.submit(pendingRequest, 'desktop');
    await harness.flush();
    expect(mockState.providerTurns.map((turn) => turn.userMessageId)).toEqual([
      'm1',
    ]);
    expect(queuedRowIds(harness)).toEqual([]);
    expect(mockState.providerTurns[0]?.useLiveSessionSettings).toBe(true);
    expect(pendingRequest.model).toBe('gpt-6.2-sol');
    expect(mockNativeBackground).toBe(true);
    expect(harness.cancels).toEqual([]);
  });
});

it('keeps live-applicable Plan mode on a reusable background session', async () => {
  const harness = setUp({ funded: true });
  mockNativeBackground = true;
  try {
    await harness.service.submit({ ...request(), planMode: true }, 'desktop');
    await harness.flush();
    expect(mockState.providerTurns).toHaveLength(1);
    expect(mockState.providerTurns[0]?.planMode).toBe(true);
    expect(mockState.providerTurns[0]?.useLiveSessionSettings).toBeUndefined();
  } finally {
    mockNativeBackground = false;
  }
});

it.each<Partial<ChatSendMessageRequest>>([
  { planMode: true },
  { codexProposalMode: 'required' },
])(
  'preserves a restriction that needs a restart while native work continues: %j',
  async (restriction) => {
    const harness = setUp({ funded: true });
    mockNativeBackground = true;
    mockNativeRestartRequired = true;
    try {
      await harness.service.submit({ ...request(), ...restriction }, 'desktop');
      await harness.flush();
      expect(mockState.providerTurns).toEqual([]);
      expect(queuedRowIds(harness)).toEqual(['entry-1']);
      mockNativeBackground = false;
      harness.service.onNativeBackgroundWorkChanged('ws-1/wt-1/chat-1');
      await harness.flush();
      expect(mockState.providerTurns).toHaveLength(1);
      expect(
        mockState.providerTurns[0]?.useLiveSessionSettings,
      ).toBeUndefined();
      expect(queuedRowIds(harness)).toEqual([]);
    } finally {
      mockNativeBackground = false;
      mockNativeRestartRequired = false;
    }
  },
);

it('preflights the captured live plugins while retaining pending selections', async () => {
  const harness = setUp({ funded: true });
  mockNativeBackground = true;
  mockNativeRestartRequired = true;
  const pendingPlugins = {
    ...mockLivePlugins,
    mcpServerRefs: [{ serverId: 'pending-oauth', configId: 'pending-config' }],
  };
  const pendingRequest = { ...request(), pluginSelections: pendingPlugins };
  try {
    await harness.service.submit(pendingRequest, 'desktop');
    await harness.flush();
    expect(mockState.providerTurns).toHaveLength(1);
    expect(mockAuthPlugins).toEqual([mockLivePlugins]);
    expect(pendingRequest.pluginSelections).toEqual(pendingPlugins);
  } finally {
    mockNativeBackground = false;
    mockNativeRestartRequired = false;
  }
});

describe("live-settings sends keep the person's choices (CAN-8030)", () => {
  beforeEach(() => {
    mockNativeBackground = true;
    mockLiveSession = true;
  });
  afterEach(() => {
    mockNativeBackground = false;
    mockNativeRestartRequired = false;
    mockLiveSession = false;
    mockLiveModel = 'gpt-6.1-sol';
    mockLiveModelSwitches.length = 0;
  });

  it('sends a model chosen during native work on that model, switching the live session in place', async () => {
    const harness = setUp({ funded: true });
    mockNativeRestartRequired = true;
    await harness.service.submit(
      { ...request(), model: 'gpt-6.2-sol' },
      'desktop',
    );
    await harness.flush();
    expect(mockLiveModelSwitches).toEqual([
      { model: 'gpt-6.2-sol', turnsBefore: 0 },
    ]);
    expect(mockLiveModel).toBe('gpt-6.2-sol');
    expect(mockState.providerTurns).toHaveLength(1);
    expect(mockState.providerTurns[0]?.useLiveSessionSettings).toBe(true);
    expect(harness.cancels).toEqual([]);
  });

  it('keeps the live session instructions for a live-settings turn, so an app-side prompt change cannot restart it', async () => {
    const turn = {
      ...request(),
      planMode: false,
      model: 'gpt-5.5',
      getWindow: (): null => null,
      onBeforeChatEvent: (): Promise<void> => Promise.resolve(),
    };
    const fresh = await prepareWorktreeTurnSession(turn, undefined, {
      checkModelAvailability: false,
    });
    expect(fresh.buildSessionOptions().systemPromptAppend).not.toBe(
      'live instructions',
    );
    const live = await prepareWorktreeTurnSession(
      { ...turn, useLiveSessionSettings: true },
      undefined,
      { checkModelAvailability: false },
    );
    expect(live.buildSessionOptions().systemPromptAppend).toBe(
      'live instructions',
    );
  });
});

/**
 * Flushes until every send the harness started has returned, so a slow send
 * neither misses its assertions nor lands in the next case (CAN-8630).
 */
async function flushSettled(harness: QueueHarness): Promise<void> {
  for (let round = 0; round < 200; round += 1) {
    await harness.flush();
    if (mockState.dispatches.every((dispatch) => dispatch.settled)) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

describe('a plugin the chat removed never runs on its live session (CAN-8630)', () => {
  const CONNECTOR_A = {
    ...mockLivePlugins,
    mcpServerRefs: [{ serverId: 'connector-a', configId: 'config-a' }],
  };
  const WITHOUT_A = { ...mockLivePlugins };
  beforeEach(() => {
    // Native work runs on a session that still has connector A.
    mockNativeBackground = true;
    mockNativeRestartRequired = true;
    mockLivePluginSelections = CONNECTOR_A;
  });
  afterEach(() => {
    mockNativeBackground = false;
    mockNativeRestartRequired = false;
    mockLivePluginSelections = mockLivePlugins;
    mockLiveDeferredTools = undefined;
    mockCommittedPlugins = undefined;
    mockTabPlugins = undefined;
    mockCommittedRead = undefined;
    mockAuthRefusal = false;
  });

  /** The held row runs once native work ends, on its own settings. */
  async function expectHeldThenOwnSettings(
    harness: QueueHarness,
  ): Promise<void> {
    expect(mockState.providerTurns).toEqual([]);
    expect(queuedRowIds(harness)).toHaveLength(1);
    mockNativeBackground = false;
    harness.service.onNativeBackgroundWorkChanged('ws-1/wt-1/chat-1');
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    expect(mockState.providerTurns[0]?.useLiveSessionSettings).toBeUndefined();
  }

  it('holds a send without connector A instead of running it on the live session that has A', async () => {
    const harness = setUp({ funded: true });
    await harness.service.submit(
      { ...request(), pluginSelections: WITHOUT_A },
      'desktop',
    );
    await flushSettled(harness);
    await expectHeldThenOwnSettings(harness);
  });

  it('holds a send without deferred tools instead of running it on a live session that allows them', async () => {
    const harness = setUp({ funded: true });
    mockLivePluginSelections = mockLivePlugins;
    await harness.service.submit(
      {
        ...request(),
        pluginSelections: mockLivePlugins,
        deferredToolsAllowed: false,
      },
      'desktop',
    );
    await flushSettled(harness);
    await expectHeldThenOwnSettings(harness);
  });

  it('a Run now on the held row still never runs it on the live session with A', async () => {
    const harness = setUp({ funded: true });
    await harness.service.submit(
      { ...request(), pluginSelections: WITHOUT_A },
      'desktop',
    );
    await flushSettled(harness);
    const [rowId] = queuedRowIds(harness);
    if (!rowId) throw new Error('No held row');
    // Still held: the row goes back to waiting, for the person to choose again.
    await expect(harness.service.force(target, rowId)).rejects.toBeInstanceOf(
      TurnHeldForBackgroundWorkError,
    );
    await flushSettled(harness);
    await expectHeldThenOwnSettings(harness);
  });

  it("a row restored with connector A takes the chat's committed selection, so native work holds it", async () => {
    const harness = setUp({ funded: true });
    mockCommittedPlugins = { pluginSelections: WITHOUT_A };
    harness.service.holdDrainsForStartup();
    harness.service.hydratePersistedInput(
      { ...request(), pluginSelections: CONNECTOR_A },
      'row-1',
      'desktop',
      1,
    );
    harness.service.releaseInputOwnership(target);
    harness.service.releaseStartupDrainHold();
    await flushSettled(harness);
    await expectHeldThenOwnSettings(harness);
  });

  it("a row restored with connector A is sent with the chat's committed selection", async () => {
    const harness = setUp({ funded: true });
    mockNativeBackground = false;
    mockCommittedPlugins = { pluginSelections: WITHOUT_A };
    harness.service.holdDrainsForStartup();
    harness.service.hydratePersistedInput(
      { ...request(), pluginSelections: CONNECTOR_A },
      'row-1',
      'desktop',
      1,
    );
    harness.service.releaseInputOwnership(target);
    harness.service.releaseStartupDrainHold();
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    expect(mockAuthPlugins).toEqual([WITHOUT_A]);
  });

  it('a connector removed while Auto routing runs is neither sent nor written back to the tab', async () => {
    const harness = setUp({ funded: true });
    mockNativeBackground = false;
    // Admitted while A is still selected; A is removed during routing.
    mockCommittedPlugins = { pluginSelections: CONNECTOR_A };
    mockTabPlugins = CONNECTOR_A;
    let releaseRouting: () => void = () => undefined;
    const routing = new Promise<void>((resolve) => {
      releaseRouting = resolve;
    });
    let routed = false;
    setAutoModelRoutingDispatcher(async (routedRequest) => {
      routed = true;
      await routing;
      return { ...routedRequest };
    });
    try {
      harness.service.holdDrainsForStartup();
      harness.service.hydratePersistedInput(
        {
          ...request(),
          modelSelectionMode: 'auto',
          pluginSelections: CONNECTOR_A,
        },
        'row-1',
        'portal',
        1,
      );
      harness.service.releaseInputOwnership(target);
      harness.service.releaseStartupDrainHold();
      for (let tick = 0; tick < 50 && !routed; tick += 1) await harness.flush();
      expect(routed).toBe(true);
      mockTabPlugins = WITHOUT_A;
      releaseRouting();
      await flushSettled(harness);
      expect(mockState.providerTurns).toHaveLength(1);
      expect(mockState.providerTurns[0]?.pluginSelections).toEqual(WITHOUT_A);
      // The Portal send writes the tab back: with the committed selection.
      const written = mockState.tabWrites.filter((tab) => tab.id === 'chat-1');
      expect(written.length).toBeGreaterThan(0);
      for (const tab of written)
        expect(tab.pluginSelections).toEqual(WITHOUT_A);
      // The running turn steers by what it was sent with.
      harness.setProviderTurnActive(target, true);
      await harness.service.submit(
        { ...request('m2'), pluginSelections: WITHOUT_A },
        'desktop',
      );
      const next = harness.service
        .getWorktreeSnapshots('ws-1', 'wt-1')
        .flatMap((snapshot) => snapshot.queue ?? [])
        .find((view) => view.text === 'queued m2');
      expect(next).toBeDefined();
      expect(next?.steerBlockedByCapabilityChange).toBeUndefined();
    } finally {
      releaseRouting();
      setAutoModelRoutingDispatcher((routedRequest) =>
        Promise.resolve(routedRequest),
      );
    }
  });

  it('a funded retry whose plugin read fails after routing goes back to the queue and is sent on the next drain', async () => {
    const funding = { funded: false };
    const harness = setUp(funding);
    mockNativeBackground = false;
    let failReadAfterRouting = 0;
    setAutoModelRoutingDispatcher((routedRequest) => {
      if (failReadAfterRouting > 0) {
        failReadAfterRouting -= 1;
        mockTabReadFailures = 1;
      }
      return Promise.resolve({ ...routedRequest });
    });
    try {
      harness.service.hydratePersistedInput(
        { ...request(), modelSelectionMode: 'auto' },
        'row-1',
        'desktop',
        1,
      );
      harness.service.releaseInputOwnership(target);
      await flushSettled(harness);
      expect(mockState.providerTurns).toHaveLength(1);
      harness.service.onTurnTerminal(
        target,
        'error',
        'm1',
        'insufficient_credits',
      );
      await flushSettled(harness);
      expect(queuedRowIds(harness)).toEqual(['row-1']);
      // The funded retry's read after routing fails once.
      failReadAfterRouting = 1;
      funding.funded = true;
      await flushSettled(harness);
      expect(mockState.dispatches.map((dispatch) => dispatch.outcome)).toEqual([
        'resolved',
        'rejected',
        'resolved',
      ]);
      expect(mockState.providerTurns).toHaveLength(2);
      expect(queuedRowIds(harness)).toEqual([]);
    } finally {
      mockTabReadFailures = 0;
      setAutoModelRoutingDispatcher((routedRequest) =>
        Promise.resolve(routedRequest),
      );
    }
  });

  it.each([
    ['a queued turn', undefined],
    ['a routed turn', 'auto'],
  ] as const)(
    "%s with its own plugin override keeps it, whatever the chat's selection",
    async (_name, modelSelectionMode) => {
      const harness = setUp({ funded: true });
      mockNativeBackground = false;
      const ACCOUNT_B = {
        ...mockLivePlugins,
        mcpServerRefs: [{ serverId: 'connector-a', configId: 'account-b' }],
      };
      mockCommittedPlugins = { pluginSelections: CONNECTOR_A };
      mockTabPlugins = CONNECTOR_A;
      setAutoModelRoutingDispatcher((routedRequest) =>
        Promise.resolve({ ...routedRequest }),
      );
      harness.service.holdDrainsForStartup();
      harness.service.hydratePersistedInput(
        {
          ...request(),
          ...(modelSelectionMode ? { modelSelectionMode } : {}),
          pluginSelections: ACCOUNT_B,
          turnOverride: { version: 1, pluginSelections: ACCOUNT_B },
        },
        'row-1',
        'desktop',
        1,
      );
      harness.service.releaseInputOwnership(target);
      harness.service.releaseStartupDrainHold();
      await flushSettled(harness);
      expect(mockState.providerTurns).toHaveLength(1);
      expect(mockState.providerTurns[0]?.pluginSelections).toEqual(ACCOUNT_B);
    },
  );

  it('a connector removed while a queued Portal send is in flight stays removed: the send writes no plugins over the tab', async () => {
    const harness = setUp({ funded: true });
    mockNativeBackground = false;
    // Admitted with A; A is removed before the send writes the tab.
    mockCommittedPlugins = { pluginSelections: CONNECTOR_A };
    mockTabPlugins = WITHOUT_A;
    harness.service.holdDrainsForStartup();
    harness.service.hydratePersistedInput(
      { ...request(), pluginSelections: CONNECTOR_A },
      'row-1',
      'portal',
      1,
    );
    harness.service.releaseInputOwnership(target);
    harness.service.releaseStartupDrainHold();
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    const written = mockState.tabWrites.filter((tab) => tab.id === 'chat-1');
    expect(written.length).toBeGreaterThan(0);
    for (const tab of written) expect(tab.pluginSelections).toEqual(WITHOUT_A);
  });

  it('a Stop while the plugin read after routing is pending cancels the send, which no later drain sends', async () => {
    const harness = setUp({ funded: true });
    mockNativeBackground = false;
    let routings = 0;
    setAutoModelRoutingDispatcher((routedRequest) => {
      routings += 1;
      if (routings === 1) {
        // Stop cancels this preparation; the read after routing then fails.
        mockState.preparation.cancelled = true;
        mockState.preparation = {
          cancelled: false,
          finish: (): void => undefined,
        };
        mockTabReadFailures = 1;
      }
      return Promise.resolve({ ...routedRequest });
    });
    try {
      harness.service.holdDrainsForStartup();
      harness.service.hydratePersistedInput(
        { ...request(), modelSelectionMode: 'auto' },
        'row-1',
        'desktop',
        1,
      );
      harness.service.releaseInputOwnership(target);
      harness.service.releaseStartupDrainHold();
      await flushSettled(harness);
      expect(routings).toBe(1);
      expect(mockState.providerTurns).toEqual([]);
      expect(queuedRowIds(harness)).toEqual([]);
    } finally {
      mockTabReadFailures = 0;
      setAutoModelRoutingDispatcher((routedRequest) =>
        Promise.resolve(routedRequest),
      );
    }
  });

  it('after a queued send runs on a live session with fewer plugins, a row that needs the missing connector cannot steer into it', async () => {
    const harness = setUp({ funded: true });
    // Native work runs on a session without A; the request has A.
    mockLivePluginSelections = WITHOUT_A;
    harness.service.holdDrainsForStartup();
    harness.service.hydratePersistedInput(
      { ...request(), pluginSelections: CONNECTOR_A },
      'row-1',
      'desktop',
      1,
    );
    harness.service.releaseInputOwnership(target);
    harness.service.releaseStartupDrainHold();
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    expect(mockState.providerTurns[0]?.useLiveSessionSettings).toBe(true);
    harness.setProviderTurnActive(target, true);
    await harness.service.submit(
      { ...request('m2'), pluginSelections: CONNECTOR_A },
      'desktop',
    );
    const next = harness.service
      .getWorktreeSnapshots('ws-1', 'wt-1')
      .flatMap((snapshot) => snapshot.queue ?? [])
      .find((view) => view.text === 'queued m2');
    expect(next).toBeDefined();
    expect(next?.steerBlockedByCapabilityChange).toBe(true);
  });

  it('an immediate Portal send still saves its explicit plugins to the tab', async () => {
    const harness = setUp({ funded: true });
    mockNativeBackground = false;
    mockTabPlugins = WITHOUT_A;
    await harness.service.submit(
      { ...request(), pluginSelections: CONNECTOR_A },
      'portal',
    );
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    const written = mockState.tabWrites.filter((tab) => tab.id === 'chat-1');
    expect(written.length).toBeGreaterThan(0);
    for (const tab of written)
      expect(tab.pluginSelections).toEqual(CONNECTOR_A);
  });

  it('a Stop while the admission plugin read is pending cancels the send, which no later drain sends', async () => {
    const harness = setUp({ funded: true });
    mockNativeBackground = false;
    // Stop cancels this preparation; the admission read then fails.
    mockCommittedRead = (): Promise<typeof mockCommittedPlugins> => {
      mockState.preparation.cancelled = true;
      mockState.preparation = {
        cancelled: false,
        finish: (): void => undefined,
      };
      return Promise.reject(new Error('Committed plugin read failed'));
    };
    harness.service.holdDrainsForStartup();
    harness.service.hydratePersistedInput(request(), 'row-1', 'desktop', 1);
    harness.service.releaseInputOwnership(target);
    harness.service.releaseStartupDrainHold();
    await flushSettled(harness);
    expect(mockState.providerTurns).toEqual([]);
    expect(queuedRowIds(harness)).toEqual([]);
  });

  it('a Stop while the admission plugin read is pending, with the read succeeding, settles the send as stopped', async () => {
    const harness = setUp({ funded: true });
    mockNativeBackground = false;
    // Stop cancels this preparation; the read succeeds, then auth preflight
    // refuses a connector.
    mockCommittedRead = (): Promise<typeof mockCommittedPlugins> => {
      mockState.preparation.cancelled = true;
      mockState.preparation = {
        cancelled: false,
        finish: (): void => undefined,
      };
      mockAuthRefusal = true;
      return Promise.resolve({ pluginSelections: WITHOUT_A });
    };
    harness.service.holdDrainsForStartup();
    harness.service.hydratePersistedInput(request(), 'row-1', 'desktop', 1);
    harness.service.releaseInputOwnership(target);
    harness.service.releaseStartupDrainHold();
    await flushSettled(harness);
    expect(mockState.providerTurns).toEqual([]);
    expect(queuedRowIds(harness)).toEqual([]);
  });

  it('a Stop while the plugin read after routing is pending, with the read succeeding, settles the send as stopped', async () => {
    const harness = setUp({ funded: true });
    mockNativeBackground = false;
    let routings = 0;
    setAutoModelRoutingDispatcher((routedRequest) => {
      routings += 1;
      if (routings === 1) {
        // Stop cancels this preparation; the read after routing succeeds,
        // then auth preflight refuses a connector.
        mockState.preparation.cancelled = true;
        mockState.preparation = {
          cancelled: false,
          finish: (): void => undefined,
        };
        mockAuthRefusal = true;
      }
      return Promise.resolve({ ...routedRequest });
    });
    try {
      harness.service.holdDrainsForStartup();
      harness.service.hydratePersistedInput(
        { ...request(), modelSelectionMode: 'auto' },
        'row-1',
        'desktop',
        1,
      );
      harness.service.releaseInputOwnership(target);
      harness.service.releaseStartupDrainHold();
      await flushSettled(harness);
      expect(routings).toBe(1);
      expect(mockState.providerTurns).toEqual([]);
      expect(queuedRowIds(harness)).toEqual([]);
    } finally {
      setAutoModelRoutingDispatcher((routedRequest) =>
        Promise.resolve(routedRequest),
      );
    }
  });

  it("a send stopped before handoff holds the next row until Stop's own terminal arrives", async () => {
    const harness = setUp({ funded: true });
    mockNativeBackground = false;
    mockCommittedRead = (): Promise<typeof mockCommittedPlugins> => {
      mockState.preparation.cancelled = true;
      mockState.preparation = {
        cancelled: false,
        finish: (): void => undefined,
      };
      return Promise.reject(new Error('Committed plugin read failed'));
    };
    harness.service.holdDrainsForStartup();
    harness.service.hydratePersistedInput(request(), 'row-1', 'desktop', 1);
    harness.service.hydratePersistedInput(request('m2'), 'row-2', 'desktop', 2);
    harness.service.releaseInputOwnership(target);
    harness.service.releaseStartupDrainHold();
    await flushSettled(harness);
    // Row 1 settled as stopped; row 2 waits for Stop's untagged terminal.
    expect(mockState.providerTurns).toEqual([]);
    expect(queuedRowIds(harness)).toEqual(['row-2']);
    harness.service.onTurnTerminal(target, 'cancelled');
    await flushSettled(harness);
    expect(mockState.providerTurns.map((turn) => turn.userMessageId)).toEqual([
      'm2',
    ]);
  });

  it("a special native turn's steering snapshot keeps the plugins it was sent with, not the live session's", async () => {
    const harness = setUp({ funded: true });
    // The live session has fewer plugins than the request's own.
    mockLivePluginSelections = WITHOUT_A;
    const nativeTarget = { ...target, projectId: 'pipeline-editor' };
    setSpecialNativeChatDispatcher(() => Promise.resolve(), {
      getMainWindow: () => null,
      getAppAdvisorWindow: () => null,
      openAppAdvisorWindow: () => Promise.reject(new Error('unused')),
      ensureAppAdvisorWindow: () => Promise.reject(new Error('unused')),
    });
    harness.service.holdDrainsForStartup();
    harness.service.hydratePersistedInput(
      {
        ...request(),
        ...nativeTarget,
        pluginSelections: CONNECTOR_A,
        useLiveSessionSettings: true,
      },
      'native-row',
      'desktop',
      1,
    );
    harness.service.releaseInputOwnership(nativeTarget);
    harness.service.releaseStartupDrainHold();
    await flushSettled(harness);
    expect(mockState.dispatches.map((dispatch) => dispatch.outcome)).toEqual([
      'resolved',
    ]);
    harness.setProviderTurnActive(nativeTarget, true);
    // A follow-up matching only the live session's plugins.
    await harness.service.submit(
      { ...request('m2'), ...nativeTarget, pluginSelections: WITHOUT_A },
      'desktop',
    );
    const next = harness.service
      .getWorktreeSnapshots('pipeline-editor', 'wt-1')
      .flatMap((snapshot) => snapshot.queue ?? [])
      .find((view) => view.text === 'queued m2');
    expect(next).toBeDefined();
    expect(next?.steerBlockedByCapabilityChange).toBe(true);
  });
});

describe("a queued send keeps its caller's options (CAN-8798)", () => {
  // The caller's execution context is a send option only, as a native
  // automation passes it (automations/service.ts); Plan mode keeps the send
  // off the live session, so native work holds it in the queue.
  const callerSend = (): ChatSendMessageRequest => ({
    ...request(),
    planMode: true,
  });
  beforeEach(() => {
    mockNativeBackground = true;
    mockNativeRestartRequired = true;
  });
  afterEach(() => {
    mockNativeBackground = false;
    mockNativeRestartRequired = false;
  });

  async function queueHeldSend(harness: QueueHarness): Promise<string> {
    await sendWorktreeChatMessage(callerSend(), {
      executionContext: 'org:caller',
    });
    await flushSettled(harness);
    const [rowId] = queuedRowIds(harness);
    if (!rowId) throw new Error('No held row');
    expect(mockState.providerTurns).toEqual([]);
    return rowId;
  }

  it('a Run now on the held row runs it in its execution context', async () => {
    const harness = setUp({ funded: true });
    const rowId = await queueHeldSend(harness);
    await harness.service.force(target, rowId);
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    expect(mockState.providerTurns[0]?.useLiveSessionSettings).toBe(true);
    expect(mockState.providerTurns[0]?.executionContext).toBe('org:caller');
  });

  it('a plugin change while it waits keeps its execution context', async () => {
    const harness = setUp({ funded: true });
    await queueHeldSend(harness);
    harness.service.updateQueuedPluginSelections(
      target,
      mockLivePlugins,
      false,
    );
    mockNativeBackground = false;
    harness.service.onNativeBackgroundWorkChanged('ws-1/wt-1/chat-1');
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    expect(mockState.providerTurns[0]?.pluginSelections).toEqual(
      mockLivePlugins,
    );
    expect(mockState.providerTurns[0]?.executionContext).toBe('org:caller');
  });

  it('two plugin changes in a row, then a Run now, still run it in its execution context', async () => {
    const harness = setUp({ funded: true });
    const rowId = await queueHeldSend(harness);
    const withConnector = {
      ...mockLivePlugins,
      mcpServerRefs: [{ serverId: 'connector-b', configId: 'config-b' }],
    };
    harness.service.updateQueuedPluginSelections(
      target,
      withConnector,
      undefined,
    );
    harness.service.updateQueuedPluginSelections(
      target,
      mockLivePlugins,
      undefined,
    );
    // Each change retries the held row, which native work holds again.
    await flushSettled(harness);
    expect(queuedRowIds(harness)).toEqual([rowId]);
    await harness.service.force(target, rowId);
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    expect(mockState.providerTurns[0]?.useLiveSessionSettings).toBe(true);
    expect(mockState.providerTurns[0]?.executionContext).toBe('org:caller');
  });

  it('a plugin change leaves a queue save that is still pending as it was taken', async () => {
    const withConnector = {
      ...mockLivePlugins,
      mcpServerRefs: [{ serverId: 'connector-a', configId: 'config-a' }],
    };
    let holdSaves = false;
    const pending: Array<() => void> = [];
    // What each save wrote, read once it holds its commit position, as the
    // chat state's journal and live index are written.
    const written: unknown[] = [];
    const harness = createQueueHarness({
      persistRuntime: async (_target, _ids, _active, _mutation, queued) => {
        if (holdSaves) await new Promise<void>((go) => pending.push(go));
        written.push(queued?.map((row) => row.request.pluginSelections));
      },
    });
    harness.setProviderTurnActive(target, true);
    await harness.service.submit(
      { ...request(), pluginSelections: withConnector },
      'desktop',
    );
    await harness.flush();
    written.length = 0;
    holdSaves = true;
    // A second prompt's save is pending when the plugins change.
    void harness.service.submit(
      { ...request('m2'), pluginSelections: withConnector },
      'desktop',
    );
    await harness.flush();
    expect(pending).toHaveLength(1);
    harness.service.updateQueuedPluginSelections(
      target,
      mockLivePlugins,
      undefined,
    );
    holdSaves = false;
    for (const go of pending.splice(0)) go();
    await harness.flush();
    expect(written[0]).toEqual([withConnector, withConnector]);
    expect(written.at(-1)).toEqual([mockLivePlugins, mockLivePlugins]);
  });
});

describe('a follow-up with deferred tools off never joins a turn that allows them (CAN-8830)', () => {
  afterEach(() => {
    mockCommittedPlugins = undefined;
    mockTabPlugins = undefined;
    mockTabDeferredTools = undefined;
  });

  /** Whether queued `text` would wait instead of joining the running turn. */
  function steerBlocked(harness: QueueHarness, text: string): boolean {
    const view = harness.service
      .getWorktreeSnapshots('ws-1', 'wt-1')
      .flatMap((snapshot) => snapshot.queue ?? [])
      .find((row) => row.text === text);
    expect(view).toBeDefined();
    return view?.steerBlockedByCapabilityChange === true;
  }

  it('waits when deferred tools were turned off while a turn that allows them runs', async () => {
    const harness = setUp({ funded: true });
    await harness.service.submit(
      { ...request(), deferredToolsAllowed: true },
      'desktop',
    );
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    harness.setProviderTurnActive(target, true);
    // The person turns deferred tools off; the follow-up has the same plugins.
    await harness.service.submit(
      { ...request('m2'), deferredToolsAllowed: false },
      'desktop',
    );
    expect(steerBlocked(harness, 'queued m2')).toBe(true);
  });

  it('joins a turn sent at once with deferred tools off too', async () => {
    const harness = setUp({ funded: true });
    await harness.service.submit(
      { ...request(), deferredToolsAllowed: false },
      'desktop',
    );
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    harness.setProviderTurnActive(target, true);
    await harness.service.submit(
      { ...request('m2'), deferredToolsAllowed: false },
      'desktop',
    );
    expect(steerBlocked(harness, 'queued m2')).toBe(false);
  });

  it('joins a restored turn sent with deferred tools off, with no committed tab to read', async () => {
    const harness = setUp({ funded: true });
    harness.service.holdDrainsForStartup();
    harness.service.hydratePersistedInput(
      { ...request(), deferredToolsAllowed: false },
      'row-1',
      'desktop',
      1,
    );
    harness.service.releaseInputOwnership(target);
    harness.service.releaseStartupDrainHold();
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    harness.setProviderTurnActive(target, true);
    await harness.service.submit(
      { ...request('m2'), deferredToolsAllowed: false },
      'desktop',
    );
    expect(steerBlocked(harness, 'queued m2')).toBe(false);
  });

  it("joins a turn admitted with the chat's committed setting, deferred tools off", async () => {
    const harness = setUp({ funded: true });
    // A restored row still allows them; the chat turned them off meanwhile.
    mockCommittedPlugins = {
      pluginSelections: mockLivePlugins,
      deferredToolsAllowed: false,
    };
    harness.service.holdDrainsForStartup();
    harness.service.hydratePersistedInput(
      {
        ...request(),
        pluginSelections: mockLivePlugins,
        deferredToolsAllowed: true,
      },
      'row-1',
      'desktop',
      1,
    );
    harness.service.releaseInputOwnership(target);
    harness.service.releaseStartupDrainHold();
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    harness.setProviderTurnActive(target, true);
    await harness.service.submit(
      {
        ...request('m2'),
        pluginSelections: mockLivePlugins,
        deferredToolsAllowed: false,
      },
      'desktop',
    );
    expect(steerBlocked(harness, 'queued m2')).toBe(false);
  });

  it('joins a turn adopted from a live session that has deferred tools off too', async () => {
    const harness = createQueueHarness({
      getActiveProviderPluginSelections: () => mockLivePlugins,
      getActiveProviderDeferredToolsAllowed: () => false,
    });
    harness.setProviderTurnActive(target, true);
    await harness.service.submit(
      {
        ...request(),
        pluginSelections: mockLivePlugins,
        deferredToolsAllowed: false,
      },
      'desktop',
    );
    await harness.flush();
    expect(steerBlocked(harness, 'queued m1')).toBe(false);
  });

  it('waits after Auto routing sends a turn with deferred tools the chat turned back on', async () => {
    const harness = setUp({ funded: true });
    // Admitted with deferred tools off; turned back on during routing.
    mockCommittedPlugins = {
      pluginSelections: mockLivePlugins,
      deferredToolsAllowed: false,
    };
    mockTabPlugins = mockLivePlugins;
    mockTabDeferredTools = false;
    let releaseRouting: () => void = () => undefined;
    const routing = new Promise<void>((resolve) => {
      releaseRouting = resolve;
    });
    let routed = false;
    setAutoModelRoutingDispatcher(async (routedRequest) => {
      routed = true;
      await routing;
      return { ...routedRequest };
    });
    try {
      harness.service.holdDrainsForStartup();
      harness.service.hydratePersistedInput(
        {
          ...request(),
          modelSelectionMode: 'auto',
          pluginSelections: mockLivePlugins,
        },
        'row-1',
        'desktop',
        1,
      );
      harness.service.releaseInputOwnership(target);
      harness.service.releaseStartupDrainHold();
      for (let tick = 0; tick < 50 && !routed; tick += 1) await harness.flush();
      expect(routed).toBe(true);
      mockTabDeferredTools = true;
      releaseRouting();
      await flushSettled(harness);
      expect(mockState.providerTurns).toHaveLength(1);
      harness.setProviderTurnActive(target, true);
      await harness.service.submit(
        {
          ...request('m2'),
          pluginSelections: mockLivePlugins,
          deferredToolsAllowed: false,
        },
        'desktop',
      );
      expect(steerBlocked(harness, 'queued m2')).toBe(true);
    } finally {
      releaseRouting();
      setAutoModelRoutingDispatcher((routedRequest) =>
        Promise.resolve(routedRequest),
      );
    }
  });
});

describe("an immediate watcher turn is steered by the live session's settings it ran on (CAN-8830)", () => {
  const CONNECTOR_A = {
    ...mockLivePlugins,
    mcpServerRefs: [{ serverId: 'connector-a', configId: 'config-a' }],
  };
  const watcher = (): ChatSendMessageRequest => ({
    ...request(),
    watcherFired: { kind: 'Wakeup' },
    pluginSelections: mockLivePlugins,
    deferredToolsAllowed: false,
  });
  beforeEach(() => {
    // A live session, idle: the watcher runs on its settings at once.
    mockNativeBackground = true;
  });
  afterEach(() => {
    mockNativeBackground = false;
    mockLivePluginSelections = mockLivePlugins;
    mockLiveDeferredTools = undefined;
  });

  async function runWatcher(harness: QueueHarness): Promise<void> {
    await harness.service.submit(watcher(), 'desktop');
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    expect(mockState.providerTurns[0]?.useLiveSessionSettings).toBe(true);
    harness.setProviderTurnActive(target, true);
  }

  function steerBlocked(harness: QueueHarness, text: string): boolean {
    const view = harness.service
      .getWorktreeSnapshots('ws-1', 'wt-1')
      .flatMap((snapshot) => snapshot.queue ?? [])
      .find((row) => row.text === text);
    expect(view).toBeDefined();
    return view?.steerBlockedByCapabilityChange === true;
  }

  it('a follow-up with deferred tools off waits when the live session allows them', async () => {
    mockLiveDeferredTools = true;
    const harness = setUp({ funded: true });
    await runWatcher(harness);
    await harness.service.submit(
      {
        ...request('m2'),
        pluginSelections: mockLivePlugins,
        deferredToolsAllowed: false,
      },
      'desktop',
    );
    expect(steerBlocked(harness, 'queued m2')).toBe(true);
  });

  it('a follow-up with deferred tools off waits when only the live session has them off, since dispatch may fall back to the request', async () => {
    mockLiveDeferredTools = false;
    const harness = setUp({ funded: true });
    await harness.service.submit(
      { ...watcher(), deferredToolsAllowed: true },
      'desktop',
    );
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    harness.setProviderTurnActive(target, true);
    await harness.service.submit(
      {
        ...request('m2'),
        pluginSelections: mockLivePlugins,
        deferredToolsAllowed: false,
      },
      'desktop',
    );
    expect(steerBlocked(harness, 'queued m2')).toBe(true);
  });

  it('a follow-up waits, with or without the connector, when only the request has it', async () => {
    const harness = setUp({ funded: true });
    await harness.service.submit(
      { ...watcher(), pluginSelections: CONNECTOR_A },
      'desktop',
    );
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    harness.setProviderTurnActive(target, true);
    await harness.service.submit(
      { ...request('m2'), pluginSelections: mockLivePlugins },
      'desktop',
    );
    await harness.service.submit(
      { ...request('m3'), pluginSelections: CONNECTOR_A },
      'desktop',
    );
    // The live session runs without it unless it exits before handoff: both wait.
    expect(steerBlocked(harness, 'queued m2')).toBe(true);
    expect(steerBlocked(harness, 'queued m3')).toBe(true);
  });

  it('a follow-up waits when only the request picks an MCP auth handler for a connector the live session has', async () => {
    mockLivePluginSelections = CONNECTOR_A;
    const providerManaged: ChatSendMessageRequest['pluginSelections'] = {
      ...CONNECTOR_A,
      mcpHttpAuthPreferences: [
        {
          target: {
            kind: 'standalone',
            serverId: 'connector-a',
            configId: 'config-a',
          },
          handler: 'provider',
        },
      ],
    };
    const harness = setUp({ funded: true });
    await harness.service.submit(
      { ...watcher(), pluginSelections: providerManaged },
      'desktop',
    );
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    harness.setProviderTurnActive(target, true);
    await harness.service.submit(
      { ...request('m2'), pluginSelections: providerManaged },
      'desktop',
    );
    expect(steerBlocked(harness, 'queued m2')).toBe(true);
  });

  it('a follow-up waits when the live session and the request pick one connector with different MCP auth handlers', async () => {
    const withHandler = (
      handler: 'canopy' | 'provider',
    ): ChatSendMessageRequest['pluginSelections'] => ({
      ...CONNECTOR_A,
      mcpHttpAuthPreferences: [
        {
          target: {
            kind: 'standalone',
            serverId: 'connector-a',
            configId: 'config-a',
          },
          handler,
        },
      ],
    });
    mockLivePluginSelections = withHandler('provider') ?? {};
    const harness = setUp({ funded: true });
    await harness.service.submit(
      { ...watcher(), pluginSelections: withHandler('canopy') },
      'desktop',
    );
    await flushSettled(harness);
    expect(mockState.providerTurns).toHaveLength(1);
    harness.setProviderTurnActive(target, true);
    // Matches only the request's handler; the live session runs the other.
    await harness.service.submit(
      { ...request('m2'), pluginSelections: withHandler('canopy') },
      'desktop',
    );
    expect(steerBlocked(harness, 'queued m2')).toBe(true);
  });

  it('a follow-up waits, with or without the connector, when the live session has one the request lacks', async () => {
    mockLivePluginSelections = CONNECTOR_A;
    const harness = setUp({ funded: true });
    await runWatcher(harness);
    await harness.service.submit(
      { ...request('m2'), pluginSelections: mockLivePlugins },
      'desktop',
    );
    await harness.service.submit(
      { ...request('m3'), pluginSelections: CONNECTOR_A },
      'desktop',
    );
    // Which set the turn runs with is unknown until handoff: both wait.
    expect(steerBlocked(harness, 'queued m2')).toBe(true);
    expect(steerBlocked(harness, 'queued m3')).toBe(true);
  });
});

describe("a revived turn never keeps the stopped turn's deferred-tools setting (CAN-8830)", () => {
  it('a follow-up with deferred tools off waits after a turn is revived with its session gone', async () => {
    let liveDeferredTools: boolean | undefined = false;
    const harness = createQueueHarness({
      getActiveProviderDeferredToolsAllowed: () => liveDeferredTools,
    });
    await harness.service.submit(
      { ...request(), deferredToolsAllowed: false },
      'desktop',
    );
    await harness.flush();
    expect(harness.dispatches).toHaveLength(1);
    harness.service.onTurnTerminal(target, 'complete', 'm1');
    await harness.flush();
    // Its session is gone; the turn is revived with whatever the tab now has.
    liveDeferredTools = undefined;
    expect(harness.service.onTurnRevived(target, 'm1')).toBe(true);
    harness.setProviderTurnActive(target, true);
    await harness.service.submit(
      { ...request('m2'), deferredToolsAllowed: false },
      'desktop',
    );
    const view = harness.service
      .getWorktreeSnapshots('ws-1', 'wt-1')
      .flatMap((snapshot) => snapshot.queue ?? [])
      .find((row) => row.text === 'queued m2');
    expect(view?.steerBlockedByCapabilityChange).toBe(true);
  });
});

describe("a revived session's own deferred-tools setting steers its follow-ups (CAN-8830)", () => {
  afterEach(() => {
    mockSessionDeferredTools = undefined;
  });

  it('a matching follow-up joins a turn revived on a session with deferred tools off and no settings overlay', async () => {
    // A registered session revived (e.g. by a Cowork pickup) carries its own
    // setting but no turn-settings overlay.
    mockSessionDeferredTools = false;
    const harness = createQueueHarness({
      getActiveProviderDeferredToolsAllowed: activeProviderDeferredToolsAllowed,
    });
    await harness.service.submit(
      { ...request(), deferredToolsAllowed: false },
      'desktop',
    );
    await harness.flush();
    harness.service.onTurnTerminal(target, 'complete', 'm1');
    await harness.flush();
    expect(harness.service.onTurnRevived(target, 'm1')).toBe(true);
    harness.setProviderTurnActive(target, true);
    await harness.service.submit(
      { ...request('m2'), deferredToolsAllowed: false },
      'desktop',
    );
    const view = harness.service
      .getWorktreeSnapshots('ws-1', 'wt-1')
      .flatMap((snapshot) => snapshot.queue ?? [])
      .find((row) => row.text === 'queued m2');
    expect(view).toMatchObject({ text: 'queued m2', canSteer: true });
    expect(view?.steerBlockedByCapabilityChange).toBeUndefined();
  });
});
