import { visibleMessageParts } from '@canopy/agent-transcript';
import type { ChatWatcherFiredInfo } from '@canopy/protocol/remote-control/shell';

export const CLOUD_WATCHER_EVENT_CONTEXT_KIND = 'canopy-watcher-event';
export const CLOUD_SPLIT_FOLLOW_UP_CONTEXT_KIND = 'canopy-split-follow-up';
export const CLOUD_AGENT_SENDER_CONTEXT_KIND = 'canopy-agent-sender';
export const CLOUD_CHAT_ADDRESS_CONTEXT_KIND = 'canopy-chat-address';

export function cloudChatAddressContext(address: {
  projectId: string;
  taskId: string;
  chatId: string;
}): CloudHiddenContextItem {
  return {
    kind: CLOUD_CHAT_ADDRESS_CONTEXT_KIND,
    modelContent: `This chat's own address: projectId ${JSON.stringify(address.projectId)}, taskId ${JSON.stringify(address.taskId)}, chatId ${JSON.stringify(address.chatId)}. Use these IDs when an action needs this chat's project, task or chat. This address is current: it replaces any different address for this chat named earlier in the conversation.`,
    placement: 'instruction',
    instructionOnly: true,
  };
}

export type CloudHiddenContextKind = `canopy-${string}`;

export const CLOUD_HIDDEN_CONTEXT_MAX_CHARS = 8_000;

export interface CloudHiddenContextItem {
  readonly kind: CloudHiddenContextKind;
  readonly modelContent: string;
  readonly placement?: 'instruction';
  readonly instructionOnly?: true;
}

export function isCloudHiddenContextKind(
  kind: unknown,
): kind is CloudHiddenContextKind {
  return typeof kind === 'string' && kind.startsWith('canopy-');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function contextItemOfKind(
  additionalContext: unknown,
  kind: CloudHiddenContextKind,
): Record<string, unknown> | undefined {
  if (!Array.isArray(additionalContext)) return undefined;
  for (const item of additionalContext) {
    if (isRecord(item) && item.kind === kind) return item;
  }
  return undefined;
}

export function hasVisibleContextItems(additionalContext: unknown): boolean {
  return (
    Array.isArray(additionalContext) &&
    additionalContext.some(
      (item) => !isRecord(item) || !isCloudHiddenContextKind(item.kind),
    )
  );
}

export function cloudWatcherFiredFromContext(
  additionalContext: unknown,
): ChatWatcherFiredInfo | undefined {
  const item = contextItemOfKind(
    additionalContext,
    CLOUD_WATCHER_EVENT_CONTEXT_KIND,
  );
  if (item === undefined) return undefined;
  const modelContent =
    typeof item.modelContent === 'string' ? item.modelContent : '';
  for (const part of visibleMessageParts(modelContent)) {
    if (part.kind === 'watcher') return part.watcherFired;
  }
  return { kind: 'Watcher' };
}
