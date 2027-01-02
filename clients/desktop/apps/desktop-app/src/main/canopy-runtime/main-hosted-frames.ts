import * as ingestEngine from '@canopy/core-runtime/node/chat/state/services/provider-event-ingest';
import {
  isSetAutoArchiveRequestedEventData,
  ORG_MEMORY_USED_EVENT_TYPE,
} from '@canopy/desktop-shared/types';
import { isMainHostedDelivery } from './daemon-chat-main-hosted-input-route';
import type {
  MainHostedProviderFrame,
  MainHostedDroppedKind,
} from './main-hosted-turn-types';
import { isWakeEnd } from '../agent-runs/hosted-turn-link';
import {
  getProviderRunDescriptor,
  getAnsweredMessageId,
} from '@canopy/desktop-shared/node/lib/provider-run-reconciliation';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const FORWARDED_FRAME_TYPES: ReadonlySet<string> = new Set([
  'assistant',
  'user',
  'result',
  'system',
  'stream_event',
  'tool_progress',
  'tool_use_summary',
  'auth_status',
  'rate_limit_event',
  'prompt_suggestion',
  'conversation_reset',
  'command_lifecycle',
  'codex',
  'thread.started',
  'turn.started',
  'turn.completed',
  'turn.failed',
  'item.started',
  'item.updated',
  'item.completed',
  'error',
  'phase',
]);

export const REPLY_PATCH_TYPE = 'canopy_assistant_patch';

const peerEngine: typeof ingestEngine & {
  readonly isHostOnlyPeerProviderEvent?: (
    frame: Pick<MainHostedProviderFrame, 'data' | 'providerType'>,
  ) => boolean;
} = ingestEngine;

export const peerMaySend = (
  frame: Pick<MainHostedProviderFrame, 'data' | 'providerType'>,
): boolean =>
  peerEngine.isHostOnlyPeerProviderEvent?.({
    data: frame.data,
    providerType: frame.providerType,
  }) === false;

export const frameType = (data: unknown): string | undefined =>
  isRecord(data) && typeof data.type === 'string' ? data.type : undefined;

export function takesPatchedReply(
  providerType: NonNullable<MainHostedProviderFrame['providerType']>,
): boolean {
  return peerMaySend({
    data: { type: REPLY_PATCH_TYPE, provider: providerType },
    providerType,
  });
}

export const DAEMON_WRITTEN_TYPES: ReadonlySet<string> = new Set([
  'canopy_user_prompt',
  'canopy_user_prompt_accepted',
  ORG_MEMORY_USED_EVENT_TYPE,
  'turn_diff',
]);

export function droppedFrameKind(
  frame: MainHostedProviderFrame,
  acceptedMessageId?: string,
): MainHostedDroppedKind | undefined {
  if (frame.explicitStop !== undefined) return 'explicit_stop';
  const data = frame.data;
  const type = frameType(data);
  if (!isRecord(data) || type === undefined) return 'unlisted';
  if (FORWARDED_FRAME_TYPES.has(type) || type === REPLY_PATCH_TYPE)
    return undefined;
  if (type === 'turn_diff') return 'turn_diff';
  if (type === 'canopy_delegation') return 'delegation';
  if (type === 'canopy_input_delivery')
    return isMainHostedDelivery(data) ? undefined : 'input_delivery';
  if (isSetAutoArchiveRequestedEventData(data)) return 'auto_archive';
  if (type === 'canopy_user_prompt_accepted') {
    if (
      acceptedMessageId !== undefined &&
      isPromptAcceptance(data, acceptedMessageId)
    )
      return undefined;
    const claims = data.canopy_claims_chat_start;
    if (claims === true || claims === 'defer') return 'chat_start';
    if (data.canopy_staged_user_prompt !== undefined) return 'staged_prompt';
  }
  if (type.startsWith('canopy_') && peerMaySend(frame)) return undefined;
  return type.startsWith('canopy_') ||
    type === ORG_MEMORY_USED_EVENT_TYPE ||
    type === 'claude_terminal_transcript_sync'
    ? 'host_only'
    : 'unlisted';
}

export function isPromptAcceptance(
  data: Record<string, unknown>,
  messageId: string,
): boolean {
  return (
    data.canopy_turn_user_message_id === messageId &&
    Object.keys(data).length === 2
  );
}

export const BEFORE_PROMPT_TYPES: ReadonlySet<string> = new Set([
  'system',
  'thread.started',
  'error',
  'canopy_claude_mods_skipped',
  'canopy_account_proxy_switch',
  'canopy_child_tools_ended',
  'canopy_session_restart',
  'canopy_input_delivery',
]);

export function goesBeforePrompt({ data }: MainHostedProviderFrame): boolean {
  if (!isRecord(data) || isWakeEnd(data)) return false;
  if (data.type === 'result') return data.is_error === true;
  if (typeof data.parent_tool_use_id === 'string')
    return data.type !== REPLY_PATCH_TYPE;
  const type =
    data.type === 'codex' && frameType(data.event) === 'thread.started'
      ? 'thread.started'
      : frameType(data);
  return type !== undefined && BEFORE_PROMPT_TYPES.has(type);
}

export function tookPrompt(
  { data, providerType }: MainHostedProviderFrame,
  messageId: string,
): boolean {
  if (!isRecord(data) || data.canopy_turn_user_message_id !== messageId)
    return false;
  if (data.type === 'codex') {
    const run = getProviderRunDescriptor(data);
    return (
      frameType(data.event) === 'turn.started' &&
      run?.origin === 'dispatched' &&
      run.executionUserMessageId === messageId
    );
  }
  return (
    providerType === 'claude' &&
    data.parent_tool_use_id == null &&
    getAnsweredMessageId(data) === messageId &&
    (data.type === 'stream_event' ||
      data.type === 'assistant' ||
      (data.type === 'system' && data.subtype === 'thinking_tokens'))
  );
}

export function isAgentReply(data: unknown): boolean {
  return (
    isRecord(data) &&
    ((data.type === REPLY_PATCH_TYPE && data.role !== 'system') ||
      (data.type === 'assistant' &&
        typeof data.parent_tool_use_id !== 'string') ||
      (data.type === 'result' &&
        data.subtype === 'success' &&
        data.is_error === false))
  );
}

const FORWARDED_PROVIDER_TYPES: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'ollama',
  'cursor',
  'opencode',
  'copilot',
  'antigravity',
]);

export function frameWithoutHostFields(
  frame: MainHostedProviderFrame,
): MainHostedProviderFrame {
  return {
    data: JSON.parse(JSON.stringify(frame.data ?? null)) as unknown,
    source: frame.source ?? 'provider',
    mutationId: frame.mutationId,
    ...(frame.providerType && FORWARDED_PROVIDER_TYPES.has(frame.providerType)
      ? { providerType: frame.providerType }
      : {}),
    ...(frame.turnUserMessageId
      ? { turnUserMessageId: frame.turnUserMessageId }
      : {}),
    ...(frame.botTurnOpeningMessageId
      ? { botTurnOpeningMessageId: frame.botTurnOpeningMessageId }
      : {}),
  };
}
