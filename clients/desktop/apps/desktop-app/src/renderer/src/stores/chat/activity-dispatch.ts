import type {
  ChatTurnDiffEvent,
  TurnDiffData,
} from '@canopy/desktop-shared/types';
import {
  codexMcpToolName,
  previewCodexMcpToolResult,
} from '@canopy/agent-transcript';
import { previewCodexDynamicToolContent } from '@/lib/codex-dynamic-tool-results';
import { useActivityStore } from '../activityStore';
import type { WorktreeChatState } from './types';
import { isRecord } from './utils';

export function applyTurnDiffEventToWorktree(
  wc: WorktreeChatState,
  chatId: string,
  rawData: ChatTurnDiffEvent,
): WorktreeChatState | null {
  const tab = wc.tabs.find((candidate) => candidate.id === chatId);
  if (!tab) return null;

  const matchingUserMessage = tab.messages.find(
    (message) =>
      message.id === rawData.userMessageId && message.role === 'user',
  );
  if (!matchingUserMessage) return null;

  const turnDiffData: TurnDiffData = {
    files: rawData.files,
    totalInsertions: rawData.totalInsertions,
    totalDeletions: rawData.totalDeletions,
    capturedAt: rawData.capturedAt,
    ...(rawData.treeRefs ? { treeRefs: rawData.treeRefs } : {}),
  };

  const updatedTabs = wc.tabs.map((candidate) =>
    candidate.id === chatId
      ? {
          ...candidate,
          turnDiffs: {
            ...candidate.turnDiffs,
            [rawData.userMessageId]: turnDiffData,
          },
        }
      : candidate,
  );
  return { ...wc, tabs: updatedTabs };
}

export function dispatchCodexActivityEvent(
  projectId: string,
  worktreeId: string,
  chatId: string,
  data: Record<string, unknown>,
): boolean {
  const activity = useActivityStore.getState();
  const innerEvent = isRecord(data.event) ? data.event : null;
  const innerType =
    innerEvent && typeof innerEvent.type === 'string' ? innerEvent.type : '';
  if (innerType !== 'item.started' && innerType !== 'item.completed') {
    return true;
  }
  const item = innerEvent && isRecord(innerEvent.item) ? innerEvent.item : null;
  if (!item || typeof item.id !== 'string') {
    return true;
  }
  const itemType = typeof item.type === 'string' ? item.type : '';
  if (itemType === 'command_execution' || itemType === 'file_change') {
    const codexToolId = `codex-${item.id}`;
    if (innerType === 'item.started') {
      activity.handleToolUseBlock(
        projectId,
        worktreeId,
        chatId,
        codexToolId,
        itemType,
        item,
      );
    } else {
      activity.handleToolResultBlock(
        projectId,
        worktreeId,
        chatId,
        codexToolId,
        typeof item.aggregated_output === 'string'
          ? item.aggregated_output
          : JSON.stringify(item),
        item.status === 'failed',
      );
    }
    return true;
  }
  if (itemType === 'mcp_tool_call') {
    const codexToolId = `codex-${item.id}`;
    const server = typeof item.server === 'string' ? item.server : '';
    const tool = typeof item.tool === 'string' ? item.tool : '';
    if (innerType === 'item.started') {
      activity.handleToolUseBlock(
        projectId,
        worktreeId,
        chatId,
        codexToolId,
        codexMcpToolName(server, tool),
        JSON.stringify(item.arguments ?? {}),
      );
    } else {
      const { output, isError } = previewCodexMcpToolResult({
        status: typeof item.status === 'string' ? item.status : '',
        result: item.result,
        error: item.error,
      });
      activity.handleToolResultBlock(
        projectId,
        worktreeId,
        chatId,
        codexToolId,
        output,
        isError,
      );
    }
    return true;
  }
  if (itemType === 'dynamic_tool_call') {
    const codexToolId = `codex-${item.id}`;
    const rawToolName = typeof item.tool === 'string' ? item.tool : '';
    if (innerType === 'item.started') {
      activity.handleToolUseBlock(
        projectId,
        worktreeId,
        chatId,
        codexToolId,
        rawToolName,
        item.arguments ?? {},
      );
    } else {
      const itemSuccess =
        typeof item.success === 'boolean' ? item.success : null;
      const output = previewCodexDynamicToolContent({
        contentItems: item.content_items,
        success: itemSuccess,
      });
      activity.handleToolResultBlock(
        projectId,
        worktreeId,
        chatId,
        codexToolId,
        output,
        itemSuccess === false || item.status === 'failed',
      );
    }
    return true;
  }
  return true;
}

export function dispatchActivityEvent(
  projectId: string,
  worktreeId: string,
  chatId: string,
  data: Record<string, unknown>,
): void {
  const activity = useActivityStore.getState();
  const eventType = typeof data.type === 'string' ? data.type : '';

  if (eventType === 'codex') {
    dispatchCodexActivityEvent(projectId, worktreeId, chatId, data);
    return;
  }

  if (eventType === 'system') {
    activity.handleSdkSystemEvent(projectId, worktreeId, chatId, data);
    return;
  }

  if (eventType === 'assistant') {
    const message = isRecord(data.message) ? data.message : null;
    const content = Array.isArray(message?.content) ? message.content : [];

    for (const block of content) {
      if (!isRecord(block)) continue;
      const toolBlock = block;
      if (
        toolBlock.type === 'tool_use' &&
        typeof toolBlock.id === 'string' &&
        typeof toolBlock.name === 'string'
      ) {
        activity.handleToolUseBlock(
          projectId,
          worktreeId,
          chatId,
          toolBlock.id,
          toolBlock.name,
          toolBlock.input,
        );
      }
    }

    return;
  }

  if (eventType !== 'user') {
    return;
  }

  const message = isRecord(data.message) ? data.message : null;
  const content = Array.isArray(message?.content) ? message.content : [];

  for (const block of content) {
    if (!isRecord(block)) continue;
    const resultBlock = block;
    if (resultBlock.type !== 'tool_result') continue;
    if (typeof resultBlock.tool_use_id !== 'string') continue;

    activity.handleToolResultBlock(
      projectId,
      worktreeId,
      chatId,
      resultBlock.tool_use_id,
      resultBlock.content,
      resultBlock.is_error === true,
    );
  }
}

export function shouldReconcileBackgroundProcessesAfterTurn(
  data: Record<string, unknown>,
): boolean {
  if (data.type === 'codex') {
    const event = isRecord(data.event) ? data.event : null;
    return event?.type === 'turn.completed';
  }

  return data.type === 'result' && data.canopy_session_continues !== true;
}
