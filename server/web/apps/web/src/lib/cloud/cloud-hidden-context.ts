import { visibleMessageParts } from '@canopy/agent-transcript';
import type { ChatWatcherFiredInfo } from '@canopy/protocol/remote-control/shell';

// ---------------------------------------------------------------------------
// Context Canopy writes for the model alone. A cloud chat turn carries it as
// Core `additionalContext` items of a `canopy-` kind beside the visible
// content: Core gives `modelContent` to the model for that turn only and
// stores it apart from the message text, so no transcript, title, routing
// prompt, or agent read of the content sees it. Browser-safe: the transcript
// projection reads the stored kinds to present the message.
// ---------------------------------------------------------------------------

/** A fired watcher's event block (REG-3117). */
export const CLOUD_WATCHER_EVENT_CONTEXT_KIND = 'canopy-watcher-event';
/** StartForkedAgent's follow-up instruction to the fork (REG-3117). */
export const CLOUD_SPLIT_FOLLOW_UP_CONTEXT_KIND = 'canopy-split-follow-up';
/** The note naming the agent that sent a turn (REG-3118). */
export const CLOUD_AGENT_SENDER_CONTEXT_KIND = 'canopy-agent-sender';
/** The chat's own project, task and chat IDs, as the agent actions take them. */
export const CLOUD_CHAT_ADDRESS_CONTEXT_KIND = 'canopy-chat-address';

/**
 * The chat-address note, worded as desktop states a chat's address in its
 * system prompt. Each turn carries it, since a cloud chat's instructions are
 * fixed before the chat has an ID.
 */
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

/** Core's per-item bound on `modelContent`, in UTF-16 code units. */
export const CLOUD_HIDDEN_CONTEXT_MAX_CHARS = 8_000;

/**
 * One item of hidden context. `instruction` asks for the item to reach the
 * model verbatim before the user's text, as desktop composes hidden
 * instructions; a Core without context-item placement fences it after the
 * text instead, or, for an `instructionOnly` item, does not get it.
 */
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

/** The first item of `kind` in a stored message's `additionalContext`. */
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

/** Whether a stored message carries any user-visible context item. */
export function hasVisibleContextItems(additionalContext: unknown): boolean {
  return (
    Array.isArray(additionalContext) &&
    additionalContext.some(
      (item) => !isRecord(item) || !isCloudHiddenContextKind(item.kind),
    )
  );
}

/**
 * The watcher marker of a turn a fired watcher delivered, read from the
 * stored event item Canopy alone writes, never from the message text. The
 * title names the watcher by its label, as desktop does.
 */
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
