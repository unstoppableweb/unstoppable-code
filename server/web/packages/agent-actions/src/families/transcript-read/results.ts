import {
  CoreChatContentReadResultSchema,
  CoreChatTranscriptBoundedBlocksPageResultSchema,
  CoreChatTranscriptPageResultSchema,
  TRANSCRIPT_READ_WRAPPER_BYTES,
  hasHostAbsolutePath,
  type CoreChatContentReadResult,
  type CoreChatTranscriptBoundedBlocksPageResult,
  type CoreChatTranscriptPageResult,
} from '@canopy/protocol/canopy-core';
import { z } from 'zod';
import { agentActionError } from '../../action-support';
import type { AgentActionResponse, AgentJson } from '../../response';
import type { AgentActionCall } from '../../surface/family';
import type { TranscriptReadActionType } from './actions';

export const TRANSCRIPT_READ_REPLY_BYTES = TRANSCRIPT_READ_WRAPPER_BYTES;
type ReadResult =
  | CoreChatTranscriptPageResult
  | CoreChatContentReadResult
  | CoreChatTranscriptBoundedBlocksPageResult;
const structuralPathFields: ReadonlySet<string> = new Set([
  'absolutePath',
  'attachmentPath',
  'attachmentPaths',
  'attachmentPromptContexts',
  'transcriptPath',
]);
const persistedKeys: Readonly<
  Record<TranscriptReadActionType, ReadonlySet<string>>
> = {
  'chat.transcript.page': new Set(['messages', 'latestHumanMessage']),
  'chat.content.read': new Set(['text']),
  'chat.transcript.blocks.page': new Set(['entries']),
};

function leaksPath(value: AgentJson, persisted: boolean): boolean {
  if (Array.isArray(value))
    return value.some((item) => leaksPath(item, persisted));
  if (value === null || typeof value !== 'object')
    return !persisted && hasHostAbsolutePath(value);
  if (value.type === 'image' && hasHostAbsolutePath(value.path)) return true;
  return Object.entries(value).some(
    ([key, field]) =>
      structuralPathFields.has(key) || leaksPath(field, persisted),
  );
}

function redactVerificationLinks(value: AgentJson): void {
  if (value === null || typeof value !== 'object') return;
  if (
    !Array.isArray(value) &&
    value.type === 'text' &&
    'antigravityVerification' in value
  ) {
    value.antigravityVerification = {};
  }
  for (const child of Object.values(value)) redactVerificationLinks(child);
}

export function transcriptReadResult(
  call: AgentActionCall<unknown>,
  type: TranscriptReadActionType,
  result: ReadResult,
): AgentActionResponse {
  let encoded: unknown;
  try {
    encoded = JSON.parse(JSON.stringify(result));
  } catch {
    encoded = undefined;
  }
  const json = z.json().safeParse(encoded);
  const schema =
    type === 'chat.transcript.page'
      ? CoreChatTranscriptPageResultSchema
      : type === 'chat.content.read'
        ? CoreChatContentReadResultSchema
        : CoreChatTranscriptBoundedBlocksPageResultSchema;
  const root = json.success ? json.data : null;
  if (
    root === null ||
    typeof root !== 'object' ||
    Array.isArray(root) ||
    !schema.safeParse(result).success ||
    Object.entries(root).some(
      ([key, field]) =>
        structuralPathFields.has(key) ||
        leaksPath(field, persistedKeys[type].has(key)),
    )
  ) {
    return agentActionError(
      call,
      'execution_failed',
      'The transcript read returned nonportable metadata or an invalid result.',
    );
  }
  redactVerificationLinks(root);
  const response: AgentActionResponse = {
    requestId: call.toolUseId ?? '',
    ok: true,
    result: root,
  };
  const serialized = JSON.stringify(response, null, 2);
  const wrapper = JSON.stringify({
    content: [{ type: 'text', text: serialized }],
    isError: false,
  });
  const encoder = new TextEncoder();
  if (
    encoder.encode(serialized).byteLength > TRANSCRIPT_READ_REPLY_BYTES ||
    encoder.encode(wrapper).byteLength > TRANSCRIPT_READ_REPLY_BYTES
  ) {
    return agentActionError(
      call,
      'quota_exceeded',
      'The transcript reply exceeds 1 MiB. Read known message blocks or smaller content ranges instead; page selection has no adjustable limit.',
    );
  }
  return response;
}
