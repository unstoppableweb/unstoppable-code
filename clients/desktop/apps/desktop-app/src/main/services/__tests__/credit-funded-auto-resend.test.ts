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

let mockNativeBackground = false;
let mockNativeRestartRequired = false;
const mockLivePlugins = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: [],
};
const mockAuthPlugins: unknown[] = [];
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
}

interface QueueDispatch {
  userMessageId: string;
  creditRetryAttemptId: string | undefined;
  outcome: 'resolved' | 'rejected';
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
      return Promise.resolve();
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
            pluginSelections: mockLivePlugins,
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
      Promise.resolve({
        version: 1,
        activeTabId: 'chat-1',
        tabs: [
          {
            id: 'chat-1',
            title: 'Chat',
            createdAt: '2026-01-01T00:00:00.000Z',
            messages: [],
            kind: 'chat',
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
  const harness = createQueueHarness({
    readCreditFunding: () => Promise.resolve(funding.funded),
    hasNativeBackgroundWork: () => mockNativeBackground,
    readPersistedTabOptions: () => Promise.resolve({}),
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
