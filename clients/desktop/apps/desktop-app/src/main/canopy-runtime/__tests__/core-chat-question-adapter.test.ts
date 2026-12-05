import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type {
  McpQuestion,
  McpQuestionAnswer,
} from '@canopy/desktop-shared/types';
import {
  createChatStateServiceFixture,
  type ChatStateServiceFixture,
} from '../../__tests__/helpers/chat-state-service-fixture';
import {
  getDesktopChatWaits,
  resetDesktopChatWaitsForTest,
} from '../../chat-waits/desktop-chat-waits';
import {
  answerChatQuestionFromRenderer,
  dismissChatQuestionFromRenderer,
  respondToChatQuestion,
  respondToLiveChatQuestion,
  trackSettledChatQuestions,
} from '../../chat-questions/respond';
import {
  createPendingRequest,
  rejectRequest,
} from '../../mcp/pending-requests';
import { setChatStateCommandPort } from '../../ipc/chat-state';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
} from '@canopy/desktop-shared/types';
import { LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE } from '../../lib/retired-chat-scope-guard';
import {
  setWorkflowScopeOwnerSourcesForTesting,
  setWorkflowScopeSelectedOwnerReader,
} from '../../pipeline-editor/workflow-scope-access';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  createCoreChatQuestionAdapter,
  QUESTION_ANSWER_SHAPE_MESSAGE,
  type CoreChatQuestionHost,
} from '../core-chat-question-adapter';

jest.mock('../../observability', () => ({
  getObservabilityService: (): unknown => ({
    observeSteeringInput: jest.fn(),
    recordUsageMetricEvent: jest.fn(),
  }),
}));

const SCOPE = { projectId: 'workspace-1', worktreeId: 'worktree-1' };
const QUESTIONS: McpQuestion[] = [
  { id: 'colour', question: 'Pick a colour', options: ['Red', 'Blue'] },
  { id: 'size', question: 'Pick a size', options: ['Small', 'Large'] },
];
const context: CanopyHandlerContext = {
  requestId: 'question',
  caller: {
    principalId: 'local-user',
    clientInstanceId: 'test',
    authorityId: 'local',
    interfaceKind: 'desktop',
    grants: ['core.chat.write'],
  },
  metadata: {},
  signal: new AbortController().signal,
};

const containing = (expected: object): unknown =>
  expect.objectContaining(expected);

let fixture: ChatStateServiceFixture;
let readFails = false;

function host(): CoreChatQuestionHost {
  const target = fixture.service;
  return {
    scopesForChat: (chatId) => Promise.resolve([{ ...SCOPE, chatId }]),
    getState: (scope) =>
      readFails
        ? Promise.reject(new Error('unreadable'))
        : target.getState(scope),
    liveScope: (questionId) => {
      const live = getDesktopChatWaits().scopeOf(questionId);
      return live
        ? {
            projectId: live.workspaceId,
            worktreeId: live.worktreeId,
            chatId: live.chatId,
          }
        : null;
    },
    respond: (request) => respondToChatQuestion({ ...request, port: target }),
  };
}

function respond(params: {
  questionId: string;
  answers?: Record<string, unknown>;
  dismissed?: boolean;
}): Promise<unknown> {
  const handler =
    createCoreChatQuestionAdapter(host())['core.chat.question.respond'];
  return Promise.resolve(
    handler({ chatId: 'chat-1', ...params } as never, context),
  );
}

async function ask(
  requestId: string,
  questions: McpQuestion[] = QUESTIONS,
  options: { timeoutMs?: number; onTimeout?: () => void } = {},
): Promise<{ answers: Promise<McpQuestionAnswer[]>; settled: jest.Mock }> {
  const settled = jest.fn();
  const answers = createPendingRequest(requestId, 'session-A', {
    scope: { ...SCOPE, chatId: 'chat-1' },
    ...options,
  });
  answers.then(settled, () => undefined);
  await fixture.service.upsertPendingQuestion(SCOPE, {
    requestId,
    chatId: 'chat-1',
    questions,
  });
  return { answers, settled };
}

async function revision(): Promise<number> {
  return (await fixture.service.getState(SCOPE)).revision;
}

async function record(requestId: string): Promise<unknown> {
  return (
    await fixture.service.getState(SCOPE)
  ).tabsFile.pendingQuestions?.find(
    (question) => question.requestId === requestId,
  );
}

const KEYED = {
  colour: { selectedOptions: ['Red'] },
  size: { selectedOptions: ['Large'] },
};
const STORED: McpQuestionAnswer[] = [
  { questionId: 'colour', question: 'Pick a colour', selectedOptions: ['Red'] },
  { questionId: 'size', question: 'Pick a size', selectedOptions: ['Large'] },
];
// Main stamps who settled the question on the answers the waiting tool gets:
// a person only through the window's question card, the window's renderer
// relay or a Portal user session; this file's core caller is neither.
const RESOLVED: McpQuestionAnswer[] = STORED.map((answer) => ({
  ...answer,
  answeredBy: 'person',
}));
const RESOLVED_BY_AGENT: McpQuestionAnswer[] = STORED.map((answer) => ({
  ...answer,
  answeredBy: 'agent',
}));
const invalidState = {
  payload: containing({
    kind: 'failed_precondition',
    code: 'core.chat.question.invalidState',
  }),
};

beforeEach(async () => {
  resetDesktopChatWaitsForTest({ noClientMode: 'wait' });
  trackSettledChatQuestions();
  readFails = false;
  fixture = createChatStateServiceFixture();
  // The renderer IPC path settles through the installed port.
  setChatStateCommandPort(fixture.service);
  await fixture.createChat(SCOPE);
});
afterEach(async () => {
  setChatStateCommandPort(null);
  await fixture.dispose();
});

it('answers a live question through core.chat.question.respond and resumes the waiting provider once', async () => {
  const { answers, settled } = await ask('q-live');
  const result = await respond({ questionId: 'q-live', answers: KEYED });
  await expect(answers).resolves.toEqual(RESOLVED_BY_AGENT);
  expect(settled).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({
    chatId: 'chat-1',
    workspaceId: SCOPE.projectId,
    worktreeId: SCOPE.worktreeId,
    revision: await revision(),
  });
});

describe("a Pipeline Editor turn's question (CAN-8244 phase 01f3b)", () => {
  const ORG_A: WorkspaceContext = {
    kind: 'organization',
    organizationId: '3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
  };
  const ORG_A_KEY = 'org:3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718';
  let selected: WorkspaceContext;
  beforeEach(() => {
    selected = { kind: 'personal' };
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: () => Promise.resolve(null),
      selectedOwner: () => Promise.resolve(selected),
    });
    setWorkflowScopeSelectedOwnerReader(() => selected);
  });
  afterEach(() => {
    setWorkflowScopeOwnerSourcesForTesting(null);
    setWorkflowScopeSelectedOwnerReader(null);
  });
  const askForOrgA = async (
    requestId: string,
  ): Promise<{ answers: Promise<McpQuestionAnswer[]>; settled: jest.Mock }> => {
    const settled = jest.fn();
    const answers = createPendingRequest(requestId, 'session-A', {
      scope: { ...SCOPE, chatId: 'chat-1' },
    });
    answers.then(settled, () => undefined);
    await fixture.service.upsertPendingQuestion(SCOPE, {
      requestId,
      chatId: 'chat-1',
      questions: QUESTIONS,
      questionOwner: ORG_A_KEY,
    });
    return { answers, settled };
  };
  const OWNER_MESSAGE =
    'This question was asked for another owner. Select that owner to answer it.';

  it('CAN-8244 phase 01g3: a retired scope refuses an answer for good, not as a retryable failure', async () => {
    const outcome = await respondToChatQuestion({
      port: {
        getState: () => Promise.resolve({ tabsFile: { pendingQuestions: [] } }),
        command: () => Promise.reject(new Error('unused')),
      } as never,
      scope: {
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: PIPELINE_EDITOR_WORKTREE_ID,
      },
      chatId: 'legacy-chat',
      questionId: 'question-1',
      response: { kind: 'dismiss' },
      commandId: 'legacy-dismiss',
      dispatch: () =>
        Promise.resolve({
          commandId: 'legacy-dismiss',
          revision: 0,
          outcome: 'rejected',
          reason: LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE,
        }),
    });
    expect(outcome).toEqual({
      status: 'invalid',
      message: LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE,
    });
  });

  it('settles only while the owner it was asked for is selected', async () => {
    const { answers, settled } = await askForOrgA('q-owner');
    const refused = {
      payload: containing({ kind: 'invalid_argument', message: OWNER_MESSAGE }),
    };
    // Personal is selected: neither an answer nor a dismissal settles it.
    await expect(
      respond({ questionId: 'q-owner', answers: KEYED }),
    ).rejects.toMatchObject(refused);
    await expect(
      respond({ questionId: 'q-owner', dismissed: true }),
    ).rejects.toMatchObject(refused);
    // Nor does a chat command, which reaches the chat state directly.
    for (const command of [
      {
        type: 'chat.answer_question' as const,
        chatId: 'chat-1',
        questionId: 'q-owner',
        answers: STORED,
      },
      {
        type: 'chat.dismiss_question' as const,
        chatId: 'chat-1',
        questionId: 'q-owner',
      },
    ]) {
      await expect(
        fixture.service.command({
          schemaVersion: 1,
          commandId: `cmd-${command.type}`,
          ...SCOPE,
          command,
        }),
      ).resolves.toMatchObject({ outcome: 'rejected', reason: OWNER_MESSAGE });
    }
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    expect(await record('q-owner')).toMatchObject({ questionOwner: ORG_A_KEY });
    expect(await record('q-owner')).not.toHaveProperty('answeredAt');
    expect(await record('q-owner')).not.toHaveProperty('dismissedAt');
    // Its owner is selected again: the answer settles it.
    selected = ORG_A;
    await respond({ questionId: 'q-owner', answers: KEYED });
    await expect(answers).resolves.toEqual(RESOLVED_BY_AGENT);
  });

  it('the question card keeps a refused answer or dismissal and the provider keeps waiting', async () => {
    const { settled } = await askForOrgA('q-owner-card');
    await expect(
      answerChatQuestionFromRenderer('q-owner-card', STORED),
    ).rejects.toThrow(OWNER_MESSAGE);
    await expect(
      dismissChatQuestionFromRenderer('q-owner-card'),
    ).rejects.toThrow(OWNER_MESSAGE);
    expect(getDesktopChatWaits().isOpen('q-owner-card')).toBe(true);
    expect(settled).not.toHaveBeenCalled();
    expect(await record('q-owner-card')).not.toHaveProperty('answeredAt');
  });

  it('a question refused as it is written is neither stored nor published', async () => {
    const before = await revision();
    await expect(
      fixture.service.upsertPendingQuestion(
        SCOPE,
        {
          requestId: 'q-owner-write',
          chatId: 'chat-1',
          questions: QUESTIONS,
          questionOwner: ORG_A_KEY,
        },
        () => {
          throw new Error('owner changed');
        },
      ),
    ).rejects.toThrow('owner changed');
    expect(await record('q-owner-write')).toBeUndefined();
    expect(await revision()).toBe(before);
  });
});

it('the renderer IPC and core.chat.question.respond settle the same question once', async () => {
  const { answers, settled } = await ask('q-shared');
  await expect(
    respondToLiveChatQuestion('q-shared', { kind: 'answer', answers: STORED }),
  ).resolves.toMatchObject({ status: 'applied' });
  await expect(
    respond({
      questionId: 'q-shared',
      answers: {
        colour: { selectedOptions: ['Blue'] },
        size: { selectedOptions: ['Small'] },
      },
    }),
  ).rejects.toMatchObject(invalidState);
  await expect(answers).resolves.toEqual(RESOLVED_BY_AGENT);
  expect(settled).toHaveBeenCalledTimes(1);
});

it('a renderer answer after another client answered is accepted without resuming the provider again', async () => {
  const { settled } = await ask('q-renderer-late');
  await respond({ questionId: 'q-renderer-late', answers: KEYED });
  const before = await revision();
  await expect(
    respondToLiveChatQuestion('q-renderer-late', {
      kind: 'answer',
      answers: STORED,
    }),
  ).resolves.toMatchObject({ status: 'already_settled' });
  await Promise.resolve();
  expect(settled).toHaveBeenCalledTimes(1);
  expect(await revision()).toBe(before);
});

it('a renderer answer while chat state is unavailable rejects and keeps the question waiting', async () => {
  const { settled } = await ask('q-renderer-unavailable');
  setChatStateCommandPort(null);
  await expect(
    answerChatQuestionFromRenderer('q-renderer-unavailable', STORED),
  ).rejects.toThrow('The chat state service is temporarily unavailable.');
  expect(getDesktopChatWaits().isOpen('q-renderer-unavailable')).toBe(true);
  expect(settled).not.toHaveBeenCalled();
  expect(await record('q-renderer-unavailable')).not.toHaveProperty(
    'answeredAt',
  );
  setChatStateCommandPort(fixture.service);
  await expect(
    answerChatQuestionFromRenderer('q-renderer-unavailable', STORED),
  ).resolves.toEqual({ accepted: true });
});

it('a failed answer write is unavailable and keeps the question waiting', async () => {
  const { answers, settled } = await ask('q-write-fails');
  const transact = jest
    .spyOn(fixture.repository, 'transactWith')
    .mockRejectedValueOnce(new Error('disk full'));
  await expect(
    respond({ questionId: 'q-write-fails', answers: KEYED }),
  ).rejects.toMatchObject({
    payload: containing({
      kind: 'unavailable',
      retry: { kind: 'same_request', delayMs: 1_000 },
    }),
  });
  transact.mockRejectedValueOnce(new Error('disk full'));
  await expect(
    answerChatQuestionFromRenderer('q-write-fails', STORED),
  ).rejects.toThrow('The chat state service is temporarily unavailable.');
  expect(getDesktopChatWaits().isOpen('q-write-fails')).toBe(true);
  expect(settled).not.toHaveBeenCalled();
  expect(await record('q-write-fails')).not.toHaveProperty('answeredAt');
  await expect(
    answerChatQuestionFromRenderer('q-write-fails', STORED),
  ).resolves.toEqual({ accepted: true });
  await expect(answers).resolves.toEqual(RESOLVED);
});

it('a second answer gets invalidState and never resumes the provider again', async () => {
  const { settled } = await ask('q-twice');
  await respond({ questionId: 'q-twice', answers: KEYED });
  await expect(
    respond({
      questionId: 'q-twice',
      answers: {
        colour: { selectedOptions: ['Blue'] },
        size: { selectedOptions: ['Small'] },
      },
    }),
  ).rejects.toMatchObject(invalidState);
  await Promise.resolve();
  expect(settled).toHaveBeenCalledTimes(1);
  expect(await record('q-twice')).toMatchObject({
    answers: STORED,
  });
});

it('a late answer after cancellation is refused and writes nothing', async () => {
  const { answers } = await ask('q-cancelled');
  rejectRequest('q-cancelled', 'ask_user_cancelled');
  await expect(answers).rejects.toThrow('ask_user_cancelled');
  const before = await revision();
  await expect(
    respond({ questionId: 'q-cancelled', answers: KEYED }),
  ).rejects.toMatchObject(invalidState);
  expect(await revision()).toBe(before);
});

it('a late answer after timeout is not found', async () => {
  let consumed: Promise<void> = Promise.resolve();
  const { answers } = await ask('q-timeout', QUESTIONS, {
    timeoutMs: 5,
    onTimeout: () => {
      consumed = fixture.service.consumePendingQuestion(
        SCOPE,
        'chat-1',
        'q-timeout',
      );
    },
  });
  await expect(answers).rejects.toThrow('ask_user_timeout');
  await consumed;
  await expect(
    respond({ questionId: 'q-timeout', answers: KEYED }),
  ).rejects.toMatchObject({
    payload: containing({
      kind: 'not_found',
      code: 'core.chat.question.notFound',
    }),
  });
});

it('an answer to a question whose provider stopped waiting is refused before any write', async () => {
  const { answers } = await ask('q-stopped');
  rejectRequest('q-stopped', 'ask_user_persistence_failed');
  await expect(answers).rejects.toThrow('ask_user_persistence_failed');
  const before = await revision();
  await expect(
    respond({ questionId: 'q-stopped', answers: KEYED }),
  ).rejects.toMatchObject(invalidState);
  expect(await revision()).toBe(before);
  expect(await record('q-stopped')).not.toHaveProperty('answeredAt');
});

it('dismissal removes the card and rejects the waiting provider with cancelled', async () => {
  const { answers } = await ask('q-dismiss');
  await respond({ questionId: 'q-dismiss', dismissed: true });
  await expect(answers).rejects.toThrow('cancelled');
  expect(await record('q-dismiss')).toBeUndefined();
});

it('malformed answers are invalid_argument', async () => {
  await ask('q-malformed');
  const before = await revision();
  for (const params of [
    { answers: { colour: KEYED.colour } },
    { answers: { ...KEYED, extra: { selectedOptions: [] } } },
    { answers: KEYED, dismissed: true },
    { answers: { ...KEYED, colour: { selectedOptions: 'x' } } },
  ])
    await expect(
      respond({ questionId: 'q-malformed', ...params }),
    ).rejects.toMatchObject({
      payload: containing({
        kind: 'invalid_argument',
        message: QUESTION_ANSWER_SHAPE_MESSAGE,
      }),
    });
  expect(await revision()).toBe(before);
  expect(getDesktopChatWaits().isOpen('q-malformed')).toBe(true);
});

it('questions without ids are keyed by index', async () => {
  const { answers } = await ask('q-index', [
    { question: 'Pick a colour', options: ['Red', 'Blue'] },
    { question: 'Pick a size', options: ['Small', 'Large'] },
  ]);
  await respond({
    questionId: 'q-index',
    answers: {
      '0': { selectedOptions: ['Blue'] },
      '1': { selectedOptions: ['Small'] },
    },
  });
  await expect(answers).resolves.toEqual([
    {
      question: 'Pick a colour',
      selectedOptions: ['Blue'],
      answeredBy: 'agent',
    },
    {
      question: 'Pick a size',
      selectedOptions: ['Small'],
      answeredBy: 'agent',
    },
  ]);
});

it("an answer through the main window's renderer relay reaches the waiting tool as a person's (CAN-6024)", async () => {
  const { answers } = await ask('q-window-relay');
  const handler =
    createCoreChatQuestionAdapter(host())['core.chat.question.respond'];
  await handler(
    { chatId: 'chat-1', questionId: 'q-window-relay', answers: KEYED },
    {
      ...context,
      caller: {
        ...context.caller,
        principalId: 'local-desktop-renderer:main',
        clientInstanceId: 'renderer-relay:1',
      },
    },
  );
  await expect(answers).resolves.toEqual(RESOLVED);
});

it.each(['mcp', 'cli', 'http', 'daemon'] as const)(
  'an answer from a %s caller reaches the waiting tool as an agent answer (CAN-6024)',
  async (interfaceKind) => {
    const { answers } = await ask(`q-agent-${interfaceKind}`);
    const handler =
      createCoreChatQuestionAdapter(host())['core.chat.question.respond'];
    await handler(
      {
        chatId: 'chat-1',
        questionId: `q-agent-${interfaceKind}`,
        answers: KEYED,
      },
      { ...context, caller: { ...context.caller, interfaceKind } },
    );
    await expect(answers).resolves.toEqual(
      STORED.map((answer) => ({ ...answer, answeredBy: 'agent' })),
    );
  },
);

it('a client cannot claim a person answered: without a trusted entry point the answer is an agent (CAN-6024)', async () => {
  const { answers } = await ask('q-claimed');
  await respondToChatQuestion({
    scope: SCOPE,
    chatId: 'chat-1',
    questionId: 'q-claimed',
    response: {
      kind: 'answer',
      answers: STORED.map((answer) => ({ ...answer, answeredBy: 'person' })),
    },
    commandId: 'claimed',
    port: fixture.service,
  });
  await expect(answers).resolves.toEqual(
    STORED.map((answer) => ({ ...answer, answeredBy: 'agent' })),
  );
});

it('a failed scope read is unavailable, never not_found', async () => {
  await ask('q-unreadable');
  readFails = true;
  await expect(
    respond({ questionId: 'q-unreadable', answers: KEYED }),
  ).rejects.toMatchObject({
    payload: containing({
      kind: 'unavailable',
      retry: { kind: 'same_request', delayMs: 1_000 },
    }),
  });
});
