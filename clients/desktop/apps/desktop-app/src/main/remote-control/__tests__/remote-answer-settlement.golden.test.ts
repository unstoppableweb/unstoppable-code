/**
 * CAN-7865 golden: what this computer agrees to settle when another device
 * answers an approval or a question here, whatever kind of controller it is.
 *
 * Approvals go through the real `approval:respond` and `approval:dismiss`
 * handlers, the desktop approval broker and its prompt bridge, from a remote
 * controller's bridge (which acts as the main window) and from the main
 * window itself. A remote answer settles only an approval that belongs to a
 * chat; a "for this session" rule is built from the request, never from the
 * caller; project and global rules are refused; and a secret prompt takes
 * only a Deny once, which a dismissal also is.
 *
 * Questions go through the real chat state service (`chat.answer_question`
 * and `chat.dismiss_question` with `remoteController`) and the legacy
 * `mcp:answer-user` / `mcp:dismiss-user` settlement: a remote answer or
 * dismissal of a provider's secret prompt, a RequestSecrets form or a
 * question only a person here may answer is refused with a reason, and the
 * question stays open. A hosted controller answers as an agent, so
 * settlement refuses it a person-only question; its secret prompts are
 * refused by the hosted dispatcher (host-authorization golden).
 */
import { EventEmitter } from 'node:events';
import type { ApprovalRevalidation } from '@canopy/core-runtime/node/agent/approvals';
import {
  IPC_CHANNELS,
  type ApprovalRequestEvent,
  type ApprovalRuleTarget,
  type McpQuestion,
  type McpQuestionAnswer,
} from '@canopy/desktop-shared/types';
import {
  createChatStateServiceFixture,
  type ChatStateServiceFixture,
} from '../../__tests__/helpers/chat-state-service-fixture';
import { resetDesktopApprovalBrokerForTests } from '../../approvals/approval-broker';
import { rejectAllApprovalsForSession } from '../../approvals/pending-approvals';
import { requestApprovalDecision } from '../../approvals/prompt-bridge';
import {
  getDesktopChatWaits,
  resetDesktopChatWaitsForTest,
  setDesktopChatWaitPresence,
} from '../../chat-waits/desktop-chat-waits';
import {
  markPersonOnlyChatQuestion,
  REMOTE_QUESTION_ANSWER_REFUSAL,
} from '../../chat-questions/remote-answers';
import {
  answerChatQuestionFromRenderer,
  dismissChatQuestionFromRenderer,
  respondToChatQuestion,
  respondToLiveChatQuestion,
  trackSettledChatQuestions,
} from '../../chat-questions/respond';
import {
  registerApprovalHandlers,
  setApprovalOwnerResolver,
} from '../../ipc/approvals';
import { toIpcRejection } from '../../ipc/app-error-rejection';
import { setChatStateCommandPort } from '../../ipc/chat-state';
import { createPendingRequest } from '../../mcp/pending-requests';

const mockAppEvents = new EventEmitter();
jest.mock('electron', (): unknown => ({
  app: {
    on: (event: string, listener: () => void): void => {
      mockAppEvents.on(event, listener);
    },
    removeListener: (event: string, listener: () => void): void => {
      mockAppEvents.removeListener(event, listener);
    },
  },
  BrowserWindow: {},
}));

type Handler = (event: { sender: object }, request: unknown) => unknown;
const mockHandlers = new Map<string, Handler>();
jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    mockHandlers.set(channel, handler);
  },
}));

/** The web contents IDs of remote controllers' bridges. */
const mockBridgeIds = new Set<number>();
/** Whether each bridge's session still holds its pairing. */
const mockPairingHolds = { value: true };
jest.mock('../host/bridge-window', () => ({
  isRemoteBridgeSender: (sender: { id: number }): boolean =>
    mockBridgeIds.has(sender.id),
  remoteBridgeCommitGuard: (sender: {
    id: number;
  }): (() => boolean) | undefined =>
    mockBridgeIds.has(sender.id) ? () => mockPairingHolds.value : undefined,
}));

jest.mock('../../observability', () => ({
  getObservabilityService: (): unknown => ({
    observeSteeringInput: jest.fn(),
    recordUsageMetricEvent: jest.fn(),
  }),
}));
jest.mock('../../observability/ingest', (): unknown => ({
  getExecutionObservabilityIngest: () => ({
    pauseChatTurn: jest.fn(),
    resumeChatTurn: jest.fn(),
    recordSessionDiagnostic: jest.fn(),
  }),
}));
jest.mock('../../services/attention-tracker', (): unknown => ({
  getAttentionTracker: () => ({ mark: jest.fn(), clear: jest.fn() }),
}));

const SESSION = 'session-1';
const SCOPE = { projectId: 'project-1', worktreeId: 'worktree-1' };
const CHAT = { ...SCOPE, chatId: 'chat-1' };
const SUGGESTED: ApprovalRuleTarget = { kind: 'command', pattern: 'ls *' };

const main = {
  isDestroyed: (): boolean => false,
  webContents: {
    id: 1,
    isDestroyed: (): boolean => false,
    isCrashed: (): boolean => false,
    send: jest.fn<void, [string, ...unknown[]]>(),
    mainFrame: { detached: false, isDestroyed: (): boolean => false },
    once: (): void => undefined,
    removeListener: (): void => undefined,
  },
};
/** A paired computer's bridge, which acts as the main window it mirrors. */
const bridge = { id: 500 };

function handler(channel: string): Handler {
  const registered = mockHandlers.get(channel);
  if (!registered) throw new Error(`${channel} is not registered`);
  return registered;
}

describe('remote approval answers settle only what this computer agrees to (CAN-7865)', () => {
  beforeAll(() => {
    registerApprovalHandlers();
  });

  beforeEach(() => {
    mockBridgeIds.clear();
    mockBridgeIds.add(bridge.id);
    mockPairingHolds.value = true;
    main.webContents.send.mockClear();
    resetDesktopChatWaitsForTest();
    setDesktopChatWaitPresence({
      getMainWindow: () => main,
      remoteControllerAttached: () => false,
    });
    setApprovalOwnerResolver((sender) =>
      sender === bridge ? main.webContents : sender,
    );
  });

  afterEach(() => {
    rejectAllApprovalsForSession(SESSION);
    resetDesktopApprovalBrokerForTests();
    setDesktopChatWaitPresence(null);
    setApprovalOwnerResolver(null);
    mockAppEvents.removeAllListeners();
  });

  /** Opens an approval in the main window and returns its delivered card. */
  function open(event: Partial<Omit<ApprovalRequestEvent, 'requestId'>> = {}): {
    settled: ReturnType<typeof requestApprovalDecision>;
    card: ApprovalRequestEvent;
  } {
    const settled = requestApprovalDecision({
      sessionKey: SESSION,
      event: {
        ...CHAT,
        provider: 'claude',
        title: 'Run ls',
        details: { kind: 'tool', toolName: 'Bash' },
        suggestedTarget: SUGGESTED,
        ...event,
      },
      getWindow: () => main,
      revalidate: (): Promise<ApprovalRevalidation> =>
        Promise.resolve('prompt'),
    });
    settled.catch(() => undefined);
    const cards = main.webContents.send.mock.calls
      .filter(([channel]) => channel === IPC_CHANNELS.approvalRequest)
      .map(([, payload]) => payload as ApprovalRequestEvent);
    const card = cards[cards.length - 1];
    if (!card) throw new Error('no card delivered');
    return { settled, card };
  }

  function respond(
    sender: object,
    card: ApprovalRequestEvent,
    decision: unknown,
  ): unknown {
    return handler(IPC_CHANNELS.approvalRespond)(
      { sender },
      {
        requestId: card.requestId,
        projectId: card.projectId,
        worktreeId: card.worktreeId,
        chatId: card.chatId,
        decision,
        policyRevision: card.policyRevision,
      },
    );
  }

  function dismiss(sender: object, card: ApprovalRequestEvent): unknown {
    return handler(IPC_CHANNELS.approvalDismiss)(
      { sender },
      {
        requestId: card.requestId,
        projectId: card.projectId,
        worktreeId: card.worktreeId,
        chatId: card.chatId,
      },
    );
  }

  /** The request is still waiting; this computer's window then ends it. */
  async function stillOpen(
    card: ApprovalRequestEvent,
    settled: ReturnType<typeof requestApprovalDecision>,
  ): Promise<void> {
    expect(getDesktopChatWaits().isOpen(card.requestId)).toBe(true);
    expect(
      respond(main.webContents, card, { behavior: 'deny', scope: 'once' }),
    ).toBe(true);
    await expect(settled).resolves.toMatchObject({
      decision: { behavior: 'deny', scope: 'once' },
    });
  }

  it("answers a chat's approval once from another device, and dismisses one", async () => {
    const allowed = open();
    expect(
      respond(bridge, allowed.card, { behavior: 'allow', scope: 'once' }),
    ).toBe(true);
    await expect(allowed.settled).resolves.toEqual({
      kind: 'decision',
      decision: { behavior: 'allow', scope: 'once' },
      by: 'client',
    });
    const dismissed = open();
    expect(dismiss(bridge, dismissed.card)).toBe(true);
    await expect(dismissed.settled).resolves.toMatchObject({
      decision: { behavior: 'deny', scope: 'once' },
    });
  });

  it('saves a session rule built from the request, never the one the caller sends', async () => {
    const built = open();
    expect(
      respond(bridge, built.card, { behavior: 'allow', scope: 'session' }),
    ).toBe(true);
    await expect(built.settled).resolves.toMatchObject({
      decision: { behavior: 'allow', scope: 'session', target: SUGGESTED },
    });

    const same = open();
    expect(
      respond(bridge, same.card, {
        behavior: 'deny',
        scope: 'session',
        target: { ...SUGGESTED },
      }),
    ).toBe(true);
    await expect(same.settled).resolves.toMatchObject({
      decision: { behavior: 'deny', scope: 'session', target: SUGGESTED },
    });

    const other = open();
    expect(
      respond(bridge, other.card, {
        behavior: 'allow',
        scope: 'session',
        target: { kind: 'command', pattern: '*' },
      }),
    ).toBe(false);
    await stillOpen(other.card, other.settled);

    // No rule to offer: a session answer is refused.
    const ruleless = open({ suggestedTarget: undefined });
    expect(
      respond(bridge, ruleless.card, { behavior: 'allow', scope: 'session' }),
    ).toBe(false);
    await stillOpen(ruleless.card, ruleless.settled);
  });

  it("never cancels an approval through a question dismissal from another device, such as a cloud MCP reach-back's", async () => {
    const { settled, card } = open({
      projectId: 'cloud-reach-back',
      worktreeId: 'cloud-reach-back',
      chatId: 'cloud-reach-back',
      surface: 'non-chat',
    });
    // Whatever the question settlement answers, the approval's wait is not
    // cancelled.
    await dismissChatQuestionFromRenderer(card.requestId, {
      remoteController: true,
    }).catch(() => undefined);
    await stillOpen(card, settled);
  });

  it('settles nothing once the pairing is gone, while the answer was in flight', async () => {
    const { settled, card } = open();
    mockPairingHolds.value = false;
    expect(respond(bridge, card, { behavior: 'allow', scope: 'once' })).toBe(
      false,
    );
    expect(dismiss(bridge, card)).toBe(false);
    await stillOpen(card, settled);
  });

  it('refuses project and global rules from another device', async () => {
    for (const scope of ['project', 'global'] as const) {
      const { settled, card } = open();
      expect(
        respond(bridge, card, { behavior: 'allow', scope, target: SUGGESTED }),
      ).toBe(false);
      await stillOpen(card, settled);
    }
  });

  it('refuses an answer or dismissal of an approval that belongs to no chat, such as a cloud MCP reach-back', async () => {
    const reachBack = {
      projectId: 'cloud-reach-back',
      worktreeId: 'cloud-reach-back',
      chatId: 'cloud-reach-back',
      surface: 'non-chat' as const,
    };
    for (const answer of [
      (card: ApprovalRequestEvent): unknown =>
        respond(bridge, card, { behavior: 'allow', scope: 'once' }),
      (card: ApprovalRequestEvent): unknown =>
        respond(bridge, card, { behavior: 'deny', scope: 'once' }),
      (card: ApprovalRequestEvent): unknown => dismiss(bridge, card),
    ]) {
      const { settled, card } = open(reachBack);
      expect(answer(card)).toBe(false);
      await stillOpen(card, settled);
    }
  });

  it('takes only a Deny once of a secret prompt from another device, and a dismissal is one', async () => {
    const secretInput = {
      kind: 'secret-input' as const,
      bindingId: '6f0d1a8e-4c3b-4b7e-9a51-2f8c2d0b7c11',
      label: 'API key' as const,
    };
    for (const decision of [
      { behavior: 'allow', scope: 'once' },
      { behavior: 'allow', scope: 'session' },
      { behavior: 'deny', scope: 'session' },
    ]) {
      const { settled, card } = open({ secretInput });
      expect(respond(bridge, card, decision)).toBe(false);
      await stillOpen(card, settled);
    }
    const denied = open({ secretInput });
    expect(
      respond(bridge, denied.card, { behavior: 'deny', scope: 'once' }),
    ).toBe(true);
    await expect(denied.settled).resolves.toMatchObject({
      decision: { behavior: 'deny', scope: 'once' },
    });
    const dismissed = open({ secretInput });
    expect(dismiss(bridge, dismissed.card)).toBe(true);
    await expect(dismissed.settled).resolves.toMatchObject({
      decision: { behavior: 'deny', scope: 'once' },
    });
  });

  it("leaves this computer's own window as it was: its rule target and wider scopes stand", async () => {
    const own: ApprovalRuleTarget = { kind: 'command', pattern: 'ls -la' };
    const session = open();
    expect(
      respond(main.webContents, session.card, {
        behavior: 'allow',
        scope: 'session',
        target: own,
      }),
    ).toBe(true);
    await expect(session.settled).resolves.toMatchObject({
      decision: { scope: 'session', target: own },
    });
    const project = open();
    expect(
      respond(main.webContents, project.card, {
        behavior: 'allow',
        scope: 'project',
        target: own,
      }),
    ).toBe(true);
    await expect(project.settled).resolves.toMatchObject({
      decision: { scope: 'project', target: own },
    });
    // This computer's window still names the rule it saves.
    const missing = open();
    expect(() =>
      respond(main.webContents, missing.card, {
        behavior: 'allow',
        scope: 'session',
      }),
    ).toThrow('Invalid approval decision');
    await stillOpen(missing.card, missing.settled);
  });
});

describe('remote question answers leave secret and person-only questions open (CAN-7865)', () => {
  const QUESTION: McpQuestion = {
    id: 'colour',
    question: 'Pick a colour',
    options: ['Red', 'Blue'],
  };
  const ANSWERS: McpQuestionAnswer[] = [
    {
      questionId: 'colour',
      question: 'Pick a colour',
      selectedOptions: ['Red'],
    },
  ];
  let fixture: ChatStateServiceFixture;

  beforeEach(async () => {
    resetDesktopChatWaitsForTest({ noClientMode: 'wait' });
    trackSettledChatQuestions();
    fixture = createChatStateServiceFixture();
    setChatStateCommandPort(fixture.service);
    await fixture.createChat(SCOPE);
  });

  afterEach(async () => {
    setChatStateCommandPort(null);
    await fixture.dispose();
  });

  async function ask(
    requestId: string,
    question: McpQuestion = QUESTION,
  ): Promise<{ settled: jest.Mock }> {
    const settled = jest.fn();
    createPendingRequest(requestId, SESSION, { scope: CHAT }).then(
      settled,
      () => undefined,
    );
    await fixture.service.upsertPendingQuestion(SCOPE, {
      requestId,
      chatId: CHAT.chatId,
      questions: [question],
    });
    return { settled };
  }

  async function answeredAt(requestId: string): Promise<unknown> {
    return (
      await fixture.service.getState(SCOPE)
    ).tabsFile.pendingQuestions?.find(
      (question) => question.requestId === requestId,
    )?.answeredAt;
  }

  function command(requestId: string, dismiss: boolean): Promise<unknown> {
    return fixture.service.command(
      {
        schemaVersion: 1,
        commandId: `${dismiss ? 'dismiss' : 'answer'}-${requestId}`,
        ...SCOPE,
        command: dismiss
          ? {
              type: 'chat.dismiss_question',
              chatId: CHAT.chatId,
              questionId: requestId,
            }
          : {
              type: 'chat.answer_question',
              chatId: CHAT.chatId,
              questionId: requestId,
              answers: ANSWERS,
            },
      },
      { remoteController: true },
    );
  }

  async function expectOpen(
    requestId: string,
    settled: jest.Mock,
  ): Promise<void> {
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    expect(getDesktopChatWaits().isOpen(requestId)).toBe(true);
    expect(await answeredAt(requestId)).toBeUndefined();
  }

  const refused: Array<[string, string, (requestId: string) => McpQuestion]> = [
    [
      "a provider's secret prompt",
      'secret',
      () => ({
        ...QUESTION,
        secret: true,
      }),
    ],
    [
      'a question only a person here may answer, such as consent to load a Mod',
      'person',
      (requestId) => {
        markPersonOnlyChatQuestion(requestId);
        return QUESTION;
      },
    ],
    [
      'a RequestSecrets form',
      'form',
      () => ({
        ...QUESTION,
        secretRequest: {
          reason: 'Deploy',
          agentName: 'Claude',
          accessMode: 'ask',
          storage: 'encrypted',
          secrets: [{ name: 'API_KEY' }],
        },
      }),
    ],
  ];

  it.each(refused)(
    'refuses a remote chat.answer_question and chat.dismiss_question of %s',
    async (_label, key, question) => {
      for (const dismiss of [false, true]) {
        const requestId = `q-command-${key}-${dismiss ? 'dismiss' : 'answer'}`;
        const { settled } = await ask(requestId, question(requestId));
        await expect(command(requestId, dismiss)).resolves.toMatchObject({
          outcome: 'rejected',
          reason: REMOTE_QUESTION_ANSWER_REFUSAL,
        });
        await expectOpen(requestId, settled);
      }
    },
  );

  it.each(refused)(
    'refuses a remote mcp:answer-user and mcp:dismiss-user of %s, and says why',
    async (_label, key, question) => {
      const answered = `q-card-${key}-answer`;
      const answer = await ask(answered, question(answered));
      const refusal: unknown = await answerChatQuestionFromRenderer(
        answered,
        ANSWERS,
        { remoteController: true },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      // The IPC error policy passes the refusal through as is, so the
      // controlling window says why instead of showing reload copy.
      expect(toIpcRejection(IPC_CHANNELS.mcpAnswerUser, refusal)).toBe(refusal);
      expect(String(Reflect.get(Object(refusal), 'message'))).toContain(
        REMOTE_QUESTION_ANSWER_REFUSAL,
      );
      await expectOpen(answered, answer.settled);

      const dismissed = `q-card-${key}-dismiss`;
      const dismiss = await ask(dismissed, question(dismissed));
      await expect(
        respondToLiveChatQuestion(
          dismissed,
          { kind: 'dismiss' },
          { remoteController: true },
        ),
      ).resolves.toEqual({
        status: 'invalid',
        message: REMOTE_QUESTION_ANSWER_REFUSAL,
      });
      await expectOpen(dismissed, dismiss.settled);
    },
  );

  it("never cancels a secret question from another device when its chat state can't be read", async () => {
    const { settled } = await ask('q-unreadable', {
      ...QUESTION,
      secret: true,
    });
    setChatStateCommandPort(null);
    await expect(
      dismissChatQuestionFromRenderer('q-unreadable', {
        remoteController: true,
      }),
    ).rejects.toThrow('The chat state service is temporarily unavailable.');
    setChatStateCommandPort(fixture.service);
    await expectOpen('q-unreadable', settled);
  });

  it('answers an ordinary question from another device on both paths', async () => {
    const viaCommand = await ask('q-ordinary-command');
    await expect(command('q-ordinary-command', false)).resolves.toMatchObject({
      outcome: 'applied',
    });
    await Promise.resolve();
    expect(viaCommand.settled).toHaveBeenCalledTimes(1);

    const viaCard = await ask('q-ordinary-card');
    await expect(
      answerChatQuestionFromRenderer('q-ordinary-card', ANSWERS, {
        remoteController: true,
      }),
    ).resolves.toEqual({ accepted: true });
    await Promise.resolve();
    expect(viaCard.settled).toHaveBeenCalledTimes(1);
  });

  it('tells another device an ordinary answer was not accepted, without the host-only refusal, so it can correct it', async () => {
    // A required question answered with nothing fails ordinary validation.
    const { settled } = await ask('q-remote-invalid', {
      ...QUESTION,
      required: true,
    });
    await expect(
      answerChatQuestionFromRenderer(
        'q-remote-invalid',
        [{ ...ANSWERS[0], selectedOptions: [] }],
        { remoteController: true },
      ),
    ).resolves.toEqual({ accepted: false });
    await expectOpen('q-remote-invalid', settled);
    await expect(
      answerChatQuestionFromRenderer('q-remote-invalid', ANSWERS, {
        remoteController: true,
      }),
    ).resolves.toEqual({ accepted: true });
  });

  it("leaves this computer's own question card as it was: a person here answers a person-only question", async () => {
    markPersonOnlyChatQuestion('q-local-person');
    const { settled } = await ask('q-local-person');
    await expect(
      answerChatQuestionFromRenderer('q-local-person', ANSWERS),
    ).resolves.toEqual({ accepted: true });
    await Promise.resolve();
    expect(settled).toHaveBeenCalledWith([
      { ...ANSWERS[0], answeredBy: 'person' },
    ]);
  });

  it('refuses a hosted controller, which answers as an agent, a person-only question', async () => {
    markPersonOnlyChatQuestion('q-hosted-person');
    const { settled } = await ask('q-hosted-person');
    await expect(
      respondToChatQuestion({
        scope: SCOPE,
        chatId: CHAT.chatId,
        questionId: 'q-hosted-person',
        response: { kind: 'answer', answers: ANSWERS },
        commandId: 'hosted-answer',
        origin: 'portal',
        port: fixture.service,
        executionOptions: {
          agentSent: { kind: 'agent', agentId: 'portal' } as never,
        },
      }),
    ).resolves.toEqual({
      status: 'invalid',
      message: 'Only a person can answer this question.',
    });
    await expectOpen('q-hosted-person', settled);
  });
});
