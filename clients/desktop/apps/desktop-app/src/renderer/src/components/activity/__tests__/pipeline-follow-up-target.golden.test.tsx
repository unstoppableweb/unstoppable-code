/** @jest-environment jsdom */
/**
 * CAN-8042: a workflow's plan or report follow-up goes to its run's own
 * worktree, to the chat last written in there, never to whatever is on
 * screen when it sends (a paired computer's task, say) and never to a file
 * tab.
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { useChatStore } from '@/stores/chatStore';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import {
  usePipelineExecutionActions,
  type PipelineExecutionActions,
} from '../usePipelineExecutionActions';

const PAIRED = {
  projectId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:proj-1',
  worktreeId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:wt-1',
};

async function sendPlanFollowUp(
  localScope: Record<string, unknown>,
): Promise<unknown[]> {
  const sendMessage = jest.fn((): Promise<void> => Promise.resolve());
  useChatStore.setState({
    sendMessage,
    // The run's worktree can't be selected right now, so the paired task
    // stays on screen.
    selectWorktree: jest.fn(),
    selectedWorktree: null,
    pairedChatSelection: PAIRED,
    worktreeChats: {
      ...useChatStore.getState().worktreeChats,
      'local-proj/local-wt': localScope,
      [`${PAIRED.projectId}/${PAIRED.worktreeId}`]: {
        tabs: [],
        activeTabId: 'computer-Mb8kQz3Vh2xN0pRt5LwY7a:chat-1',
      },
    } as never,
  });
  usePipelineRunsStore.setState({
    statesById: {
      exec: {
        project_id: 'local-proj',
        worktree_id: 'local-wt',
        event_data: { plan_ready: { plan_path: '/local/plan.md' } },
      },
    } as never,
  });
  let actions: PipelineExecutionActions | undefined;
  const Probe = (): null => {
    actions = usePipelineExecutionActions();
    return null;
  };
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(createElement(Probe)));
  await act(async () => {
    await actions?.chatFollowUp('exec');
  });
  act(() => root.unmount());
  expect(sendMessage).toHaveBeenCalledTimes(1);
  return sendMessage.mock.calls[0] ?? [];
}

describe("Workflow follow-ups go to their run's own chat (CAN-8042)", () => {
  it("sends to the run's worktree even when a paired computer's task is on screen", async () => {
    const call = await sendPlanFollowUp({
      tabs: [{ id: 'chat-local' }],
      activeTabId: 'chat-local',
    });
    expect(call[0]).toBe('Review this plan: /local/plan.md');
    expect(call[2]).toEqual({
      projectId: 'local-proj',
      worktreeId: 'local-wt',
      chatId: 'chat-local',
    });
  });

  it('sends to a writable chat in the run worktree when a file tab is active and no chat is remembered', async () => {
    const call = await sendPlanFollowUp({
      tabs: [
        { id: 'file-tab-plan', kind: 'file' },
        { id: 'chat-a' },
        { id: 'chat-b' },
      ],
      activeTabId: 'file-tab-plan',
    });
    expect(call[2]).toEqual({
      projectId: 'local-proj',
      worktreeId: 'local-wt',
      chatId: 'chat-a',
    });
  });

  it('sends to the chat last written in when a file tab is active', async () => {
    const call = await sendPlanFollowUp({
      tabs: [
        { id: 'file-tab-plan', kind: 'file' },
        { id: 'chat-first' },
        { id: 'chat-local' },
      ],
      activeTabId: 'file-tab-plan',
      // Not the first writable chat, so only the remembered preference
      // picks it.
      lastActiveEditableChatId: 'chat-local',
    });
    expect(call[2]).toEqual({
      projectId: 'local-proj',
      worktreeId: 'local-wt',
      chatId: 'chat-local',
    });
  });
});
