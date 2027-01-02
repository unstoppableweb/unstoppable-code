import type {
  ChatStateChange,
  ChatStateChangedEvent,
  PersistedChatBlock,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import {
  CANOPY_TOOL_VISUALS_FIELD,
  type RuntimeToolVisual,
} from '@canopy/agent-transcript/remote-control/runtime-chat-projection';

export interface CommittedChatEvent {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly committed: true;
  readonly data: Readonly<Record<string, unknown>>;
}

const ENDED: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);

function streamedBlock(
  block: PersistedChatBlock,
): Record<string, unknown> | null {
  switch (block.type) {
    case 'text':
    case 'thinking':
      return { type: block.type, text: block.text };
    case 'tool_use':
      return {
        type: 'tool_use',
        toolUseId: block.toolUseId,
        toolName: block.toolName,
        input: block.input,
        ...(block.display === undefined ? {} : { display: block.display }),
      };
    case 'tool_result':
      return {
        type: 'tool_result',
        toolUseId: block.toolUseId,
        toolName: block.toolName,
        output: block.output,
        isError: block.isError,
      };
    default:
      return null;
  }
}

function ownEvent(
  message: PersistedChatMessage,
  block: PersistedChatBlock,
): Record<string, unknown> | null {
  switch (block.type) {
    case 'text':
      if (block.modelAccessFailure !== undefined)
        return {
          type: 'result',
          is_error: true,
          message_id: message.id,
          result: block.text,
          canopy_model_access_failure: block.modelAccessFailure,
        };
      return block.sessionResumeFailure !== undefined ||
        block.providerErrorDetails !== undefined ||
        block.antigravityVerification !== undefined
        ? {
            type: 'error',
            is_error: true,
            message_id: message.id,
            error: block.text,
            canopy_provider_error_details: block.providerErrorDetails,
            canopy_session_recovery: block.sessionResumeFailure,
            canopy_antigravity_verification: block.antigravityVerification,
          }
        : null;
    case 'delegated_agent_call':
      return {
        type: 'canopy_delegation',
        delegation: {
          delegationId: block.delegationId,
          runGeneration: block.runGeneration,
          sequence: block.sequence,
          parentHarnessId: block.parentHarnessId,
          parentTurnId: block.parentTurnId,
          parentToolCallId: block.parentToolCallId,
          createdAt: block.createdAt,
          transcriptStore: block.transcriptStore,
          task: {
            description: block.description,
            prompt: block.prompt,
            executionMode: block.executionMode,
          },
          snapshot: block,
          transcript: [],
        },
      };
    case 'account_proxy_switch':
      return { ...block, type: 'canopy_account_proxy_switch' };
    case 'claude_mods_skipped':
      return { ...block, type: 'canopy_claude_mods_skipped' };
    default:
      return null;
  }
}

function messageEvents(
  message: PersistedChatMessage,
  revision: number,
): Record<string, unknown>[] {
  if (
    message.role === 'user' ||
    message.hidden === true ||
    message.parentBlockId?.startsWith('delegated-agent-') === true
  )
    return [];
  const own: Record<string, unknown>[] = [];
  const patches: Record<string, unknown>[] = [];
  const visuals: RuntimeToolVisual[] = [];
  for (const block of message.blocks) {
    const event = ownEvent(message, block);
    if (event) {
      own.push(event);
      continue;
    }
    const streamed = streamedBlock(block);
    if (!streamed) continue;
    if (block.type === 'tool_result' && block.visualRef)
      visuals.push({
        sourceToken: String(patches.length),
        messageId: message.id,
        visual: block.visualRef,
      });
    patches.push({ index: patches.length, block: streamed });
  }
  if (patches.length === 0) return own;
  return [
    {
      type: 'canopy_assistant_patch',
      provider: 'cursor',
      messageId: message.id,
      role: message.role,
      timestamp: message.timestamp,
      revision,
      patches,
      ...(visuals.length === 0 ? {} : { [CANOPY_TOOL_VISUALS_FIELD]: visuals }),
    },
    ...own,
  ];
}

function messagesOf(change: ChatStateChange): readonly PersistedChatMessage[] {
  switch (change.type) {
    case 'message.upserted':
      return [change.message];
    case 'messages.replaced':
      return change.messages;
    default:
      return [];
  }
}

export function webChatEvents(
  event: ChatStateChangedEvent,
): readonly CommittedChatEvent[] {
  const latest = new Map<
    string,
    { readonly chatId: string; readonly message: PersistedChatMessage }
  >();
  const ended = new Set<string>();
  for (const change of event.changes) {
    if (change.type === 'runtime.patched') {
      if (ENDED.has(change.runtime.status)) ended.add(change.chatId);
      else ended.delete(change.chatId);
      continue;
    }
    if (
      change.type !== 'message.upserted' &&
      change.type !== 'messages.replaced'
    )
      continue;
    for (const message of messagesOf(change)) {
      const key = JSON.stringify([change.chatId, message.id]);
      latest.delete(key);
      latest.set(key, { chatId: change.chatId, message });
    }
  }
  const envelope = (
    chatId: string,
    data: Record<string, unknown>,
  ): CommittedChatEvent => ({
    projectId: event.projectId,
    worktreeId: event.worktreeId,
    chatId,
    committed: true,
    data,
  });
  return [
    ...Array.from(latest.values()).flatMap(({ chatId, message }) =>
      messageEvents(message, event.revision).map((data) =>
        envelope(chatId, data),
      ),
    ),
    ...Array.from(ended).map((chatId) =>
      envelope(chatId, { type: 'result', subtype: 'success', is_error: false }),
    ),
  ];
}
