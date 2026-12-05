import {
  IPC_CHANNELS,
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
  type McpQuestionAnswer,
} from '@canopy/desktop-shared/types';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { resetDesktopChatWaitsForTest } from '../../chat-waits/desktop-chat-waits';
import {
  isPendingRequestOpen,
  rejectAllForSession,
  resolveRequest,
} from '../../mcp/pending-requests';
import { sendToWindow, sendToWindowDetailed } from '../../lib/window-send';
import { requestAnswersFromRenderer } from '../session-runtime';
import {
  bindPipelineEditorTurn,
  resetPipelineEditorTurnsForTesting,
  setChatRunningTurnReader,
} from '../../pipeline-editor/editor-turns';
import {
  setWorkflowScopeOwnerSourcesForTesting,
  setWorkflowScopeSelectedOwnerReader,
  WorkflowTurnOwnerChangedError,
} from '../../pipeline-editor/workflow-scope-access';

const upsertPendingQuestion = jest.fn((): Promise<void> => Promise.resolve());
const consumePendingQuestion = jest.fn((): Promise<void> => Promise.resolve());

jest.mock('../../services/chat-state-service', () => ({
  getChatStateService: (): unknown => ({
    upsertPendingQuestion,
    consumePendingQuestion,
  }),
}));
jest.mock('../../lib/window-send', () => ({
  sendToAllWindows: jest.fn(),
  sendToWindow: jest.fn(),
  sendToWindowDetailed: jest.fn(() => ({ delivered: true })),
}));
jest.mock('../../observability', () => ({
  getObservabilityService: (): unknown => ({
    recordSessionDiagnostic: jest.fn(),
    pauseChatTurn: jest.fn(),
    resumeChatTurn: jest.fn(),
  }),
}));
jest.mock('../../services/attention-tracker', () => ({
  getAttentionTracker: (): unknown => ({ mark: jest.fn(), clear: jest.fn() }),
}));

const sendToWindowMock = jest.mocked(sendToWindow);
const sendToWindowDetailedMock = jest.mocked(sendToWindowDetailed);
const ANSWERS: McpQuestionAnswer[] = [
  { question: 'Pick one', selectedOptions: ['A'] },
];

function ask(options: {
  signal?: AbortSignal;
  askUserTimeoutMs?: number;
}): Promise<McpQuestionAnswer[]> {
  return requestAnswersFromRenderer({
    sessionKey: 'session-A',
    projectId: 'project-1',
    worktreeId: 'worktree-1',
    chatId: 'chat-1',
    questions: [{ question: 'Pick one', options: ['A'] }],
    getWindow: () => null,
    ...options,
  });
}

async function untilDelivered(): Promise<string> {
  for (
    let i = 0;
    i < 100 && sendToWindowDetailedMock.mock.calls.length === 0;
    i++
  ) {
    await Promise.resolve();
  }
  const [, request] = upsertPendingQuestion.mock.calls[0] as unknown as [
    unknown,
    { requestId: string },
  ];
  return request.requestId;
}

function expiredRequestIds(): unknown[] {
  return sendToWindowMock.mock.calls
    .filter(([, channel]) => channel === IPC_CHANNELS.mcpExpireAskUser)
    .map(([, , payload]) => payload);
}

describe('requestAnswersFromRenderer on the chat wait lifecycle', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetDesktopChatWaitsForTest({ noClientMode: 'wait' });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('abort, timeout and session teardown each remove the pending record exactly once', async () => {
    const controller = new AbortController();
    const aborted = ask({ signal: controller.signal });
    const abortedId = await untilDelivered();
    const abortRejection =
      expect(aborted).rejects.toThrow('ask_user_cancelled');
    controller.abort();
    await abortRejection;
    await Promise.resolve();
    await Promise.resolve();
    expect(consumePendingQuestion).toHaveBeenCalledTimes(1);
    expect(consumePendingQuestion.mock.calls[0]).toContain(abortedId);
    expect(expiredRequestIds()).toEqual([{ requestId: abortedId }]);

    jest.clearAllMocks();
    jest.useFakeTimers();
    const timedOut = ask({ askUserTimeoutMs: 1000 });
    const timedOutId = await untilDelivered();
    const timeoutRejection =
      expect(timedOut).rejects.toThrow('ask_user_timeout');
    await jest.advanceTimersByTimeAsync(1000);
    await timeoutRejection;
    expect(consumePendingQuestion).toHaveBeenCalledTimes(1);
    expect(consumePendingQuestion.mock.calls[0]).toContain(timedOutId);
    expect(expiredRequestIds()).toEqual([{ requestId: timedOutId }]);
    jest.useRealTimers();

    jest.clearAllMocks();
    const torndown = ask({});
    const torndownId = await untilDelivered();
    rejectAllForSession('session-A');
    await expect(torndown).rejects.toThrow('session_destroyed');
    expect(consumePendingQuestion).toHaveBeenCalledTimes(1);
    expect(consumePendingQuestion.mock.calls[0]).toContain(torndownId);
  });

  it('a question with no window still waits', async () => {
    sendToWindowDetailedMock.mockReturnValueOnce({
      delivered: false,
      reason: 'no_window',
    });
    const pending = ask({});
    const requestId = await untilDelivered();
    expect(sendToWindowDetailedMock).toHaveBeenCalledWith(
      null,
      IPC_CHANNELS.mcpAskUser,
      expect.objectContaining({ requestId }),
    );
    expect(isPendingRequestOpen(requestId)).toBe(true);
    expect(resolveRequest(requestId, ANSWERS)).toBe(true);
    await expect(pending).resolves.toEqual(ANSWERS);
  });

  describe("a Pipeline Editor turn's question (CAN-8244 phase 01f3b)", () => {
    const ORG_A: WorkspaceContext = {
      kind: 'organization',
      organizationId: '3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
    };
    const editorChat = {
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: PIPELINE_EDITOR_WORKTREE_ID,
      chatId: 'chat-1',
    };
    let selected: WorkspaceContext;
    const askInEditor = (): Promise<McpQuestionAnswer[]> =>
      requestAnswersFromRenderer({
        sessionKey: 'session-A',
        ...editorChat,
        questions: [{ question: 'Pick one', options: ['A'] }],
        getWindow: () => null,
      });
    const asked = (): unknown[] =>
      sendToWindowDetailedMock.mock.calls.filter(
        ([, channel]) => channel === IPC_CHANNELS.mcpAskUser,
      );

    beforeEach(async () => {
      selected = ORG_A;
      setWorkflowScopeOwnerSourcesForTesting({
        pinnedOwner: () => Promise.resolve(null),
        selectedOwner: () => Promise.resolve(selected),
      });
      setWorkflowScopeSelectedOwnerReader(() => selected);
      await bindPipelineEditorTurn(editorChat, 'turn-1', 'new');
      setChatRunningTurnReader(() => 'turn-1');
    });
    afterEach(() => {
      setWorkflowScopeOwnerSourcesForTesting(null);
      setWorkflowScopeSelectedOwnerReader(null);
      resetPipelineEditorTurnsForTesting();
    });

    it("is stored with the turn's owner and asked while that owner is selected", async () => {
      const pending = askInEditor();
      const requestId = await untilDelivered();
      expect(upsertPendingQuestion).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          requestId,
          questionOwner: 'org:3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
        }),
        expect.any(Function),
      );
      expect(asked()).toHaveLength(1);
      // The write itself is checked as it commits: once another owner is
      // selected the question is neither stored nor published.
      const [, , beforePublish] = upsertPendingQuestion.mock
        .calls[0] as unknown as [unknown, unknown, () => void];
      expect(beforePublish).not.toThrow();
      selected = { kind: 'personal' };
      expect(beforePublish).toThrow(WorkflowTurnOwnerChangedError);
      expect(resolveRequest(requestId, ANSWERS)).toBe(true);
      await expect(pending).resolves.toEqual(ANSWERS);
    });

    it('is never asked once another owner is selected', async () => {
      selected = { kind: 'personal' };
      await expect(askInEditor()).rejects.toBeInstanceOf(
        WorkflowTurnOwnerChangedError,
      );
      expect(upsertPendingQuestion).not.toHaveBeenCalled();

      // Selected while the question is stored: it is removed, never shown.
      selected = ORG_A;
      upsertPendingQuestion.mockImplementationOnce((): Promise<void> => {
        selected = { kind: 'personal' };
        return Promise.resolve();
      });
      await expect(askInEditor()).rejects.toBeInstanceOf(
        WorkflowTurnOwnerChangedError,
      );
      expect(asked()).toHaveLength(0);
      expect(consumePendingQuestion).toHaveBeenCalledTimes(1);
      expect(expiredRequestIds()).toHaveLength(1);

      // Refused as it is written: the missing question is consumed, which
      // closes the pause its write opened.
      jest.clearAllMocks();
      selected = ORG_A;
      upsertPendingQuestion.mockImplementationOnce(
        (): Promise<void> =>
          Promise.reject(new WorkflowTurnOwnerChangedError()),
      );
      await expect(askInEditor()).rejects.toBeInstanceOf(
        WorkflowTurnOwnerChangedError,
      );
      expect(asked()).toHaveLength(0);
      const [, request] = upsertPendingQuestion.mock.calls[0] as unknown as [
        unknown,
        { requestId: string },
      ];
      expect(consumePendingQuestion).toHaveBeenCalledTimes(1);
      expect(consumePendingQuestion.mock.calls[0]).toContain(request.requestId);
    });
  });

  it('in fail mode a question with no client is refused before anything is persisted', async () => {
    resetDesktopChatWaitsForTest({ noClientMode: 'fail' });
    await expect(ask({})).rejects.toThrow('ask_user_no_client');
    expect(upsertPendingQuestion).not.toHaveBeenCalled();
  });
});
