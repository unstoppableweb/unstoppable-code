import { sendPromptSuggestion } from '@canopy/core-runtime/node/agent/session';
import type { WorkerAgentPromptSuggestionRequest } from '@canopy/protocol/canopy-core';
import { windowAgentInterfacePort } from '../agent-host-adapters/window-agent-interface-port';
import type { AgentInterfacePort } from '../agents/agent-interface-port';
import { getWindowOfChat } from '../lib/chat-window';
import { daemonSession } from './daemon-chat-route';

interface ChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface DaemonPromptSuggestionDeps {
  readonly latestUserMessageId: (
    chat: ChatTarget,
    signal: AbortSignal,
  ) => Promise<string | undefined>;
  readonly interfacePort: (
    chat: ChatTarget,
  ) => Pick<
    AgentInterfacePort,
    'publishPromptSuggestion' | 'publishIngestionLag'
  >;
}

async function latestUserMessageId(
  chat: ChatTarget,
  signal: AbortSignal,
): Promise<string | undefined> {
  const client = await daemonSession();
  const page = await client.query(
    'core.chat.transcript.page',
    {
      scope: {
        workspaceId: chat.projectId,
        worktreeId: chat.worktreeId,
        chatId: chat.chatId,
      },
    },
    { signal },
  );
  for (let index = page.messages.length - 1; index >= 0; index -= 1) {
    const message = page.messages[index];
    if (message?.role === 'user') return message.id;
  }
  return page.latestHumanMessage?.id;
}

const electronDeps: DaemonPromptSuggestionDeps = {
  latestUserMessageId,
  interfacePort: (chat) =>
    windowAgentInterfacePort(() => getWindowOfChat(chat)),
};

export async function takeDaemonPromptSuggestion(
  request: WorkerAgentPromptSuggestionRequest,
  signal: AbortSignal,
  given: Partial<DaemonPromptSuggestionDeps> = {},
): Promise<void> {
  const deps = { ...electronDeps, ...given };
  const { projectId, worktreeId, chatId, turnUserMessageId, text } = request;
  const chat = { projectId, worktreeId, chatId };
  try {
    const latest = await deps.latestUserMessageId(chat, signal);
    if (signal.aborted || latest !== turnUserMessageId) return;
    await sendPromptSuggestion(
      deps.interfacePort(chat),
      chat,
      text,
      turnUserMessageId,
    );
  } catch {}
}
