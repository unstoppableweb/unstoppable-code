import {
  DiscoveryError,
  TaskChatSettingsUnservedError,
} from '@canopy/core-runtime/node/chat/host/turn-edges/discovery-errors';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import { readHostedTurnSettings } from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import { isMainHostedForwardRoute } from '../canopy-runtime/daemon-chat-provider-event-route';
import {
  answerTabFields,
  isChatTabFieldUnread,
  refuseUnreadTabFields,
} from '../canopy-runtime/daemon-chat-tab-fields';
import { SERVICE_BUSY_READ_MESSAGE } from '../canopy-runtime/service-overload-repeat';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { readSessionChatScope } from './session-chat-scope-reads';

interface ServedChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type ServedChatDispatch =
  | {
      readonly kind: 'read';
      readonly tab: PersistedChatTab;
      readonly claudeForkResumeAt?: string;
    }
  | { readonly kind: 'missing' }
  | { readonly kind: 'read_only' };

export function mainSendsIntoServedChats(projectId: string): boolean {
  return (
    isMainHostedForwardRoute({ send: {} }) &&
    classifyChatScopeProject(projectId) === 'workspace' &&
    !isCoworkWorkspace(projectId)
  );
}

export const AUTOMATION_RUN_BOT_CHAT_READ: unique symbol = Symbol(
  'CAN-9908 row 225: an automation run reads a Bot chat',
);

export interface ServedChatReadOptions {
  readonly automationRun?: typeof AUTOMATION_RUN_BOT_CHAT_READ;
}

function readsServedChatSettings(
  projectId: string,
  { automationRun }: ServedChatReadOptions,
): boolean {
  const scope = classifyChatScopeProject(projectId);
  return (
    isMainHostedForwardRoute({ send: {} }) &&
    (scope === 'workspace' ||
      (scope === 'bot' && automationRun === AUTOMATION_RUN_BOT_CHAT_READ))
  );
}

function unreadable(serviceBusy = false): DiscoveryError {
  return new DiscoveryError(
    'execution_failed',
    serviceBusy ? SERVICE_BUSY_READ_MESSAGE : 'Chat state could not be read.',
  );
}

export async function readServedChatDispatch(
  target: ServedChatTarget,
  options: ServedChatReadOptions = {},
): Promise<ServedChatDispatch> {
  const { projectId, worktreeId, chatId } = target;
  if (!readsServedChatSettings(projectId, options))
    throw new TaskChatSettingsUnservedError();
  const { tabsFile } = await readSessionChatScope(projectId, worktreeId);
  const row = tabsFile.tabs.find(
    (tab) => tab.id === chatId && (tab.kind ?? 'chat') === 'chat',
  );
  if (!row) return { kind: 'missing' };
  if (row.readOnly) return { kind: 'read_only' };
  if (
    !row.model &&
    (row.providerType === 'claude' || row.providerType === 'codex') &&
    row.executionHarness !== undefined &&
    row.executionHarness !== row.providerType &&
    isCoworkWorkspace(projectId)
  )
    throw new TaskChatSettingsUnservedError();
  const read = await readHostedTurnSettings(target);
  if (read.status === 'missing') return { kind: 'missing' };
  if (
    read.status !== 'read' ||
    read.stored.providerType !== row.providerType ||
    (read.model !== undefined && read.model !== (row.model ?? null))
  )
    throw unreadable(read.status === 'unread' && read.busy);
  return {
    kind: 'read',
    tab: refuseUnreadTabFields(
      answerTabFields(row, read.stored, read.answered, read.unreadable),
    ),
    ...(read.claudeForkResumeAt === undefined
      ? {}
      : { claudeForkResumeAt: read.claudeForkResumeAt }),
  };
}

export async function withServedSettings<Result>(
  use: () => Result | Promise<Result>,
): Promise<Result> {
  try {
    return await use();
  } catch (error) {
    if (isChatTabFieldUnread(error)) throw new TaskChatSettingsUnservedError();
    throw error;
  }
}
