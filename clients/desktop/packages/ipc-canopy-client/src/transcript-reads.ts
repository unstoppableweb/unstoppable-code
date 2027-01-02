import type {
  CanopyCapabilities,
  DelegationBlocksPage,
  DelegationPage,
  TranscriptContentRange,
  TranscriptReadClient,
  TranscriptReadResult,
  TranscriptReadSource,
} from '@canopy/app-core';
import {
  CoreChatContentReadResultSchema,
  CoreChatTranscriptBoundedBlocksPageResultSchema,
} from '@canopy/protocol/canopy-core/core/chat/content';
import { parseCoreChatChildPage } from '@canopy/protocol/canopy-core/core/chat/child-page';
import { CHANNEL_UNAVAILABLE_CODE } from '@canopy/protocol/remote-control';
import { RemoteControlTranscriptReadReplySchema } from '@canopy/protocol/remote-control/delegation-reads';
import type { RemoteIpcChannel } from '@canopy/protocol/remote-control/channels';
import { REMOTE_IPC_CHANNELS } from '@canopy/protocol/remote-control/channels';
import {
  REMOTE_IPC_UNAUTHORIZED_CODE,
  type ChannelClient,
} from './channel-client';
import { anyReply } from './decoders';

const C = REMOTE_IPC_CHANNELS;

const CANCELLED = { ok: false, kind: 'cancelled' } as const;
const UNAVAILABLE = { ok: false, kind: 'unavailable' } as const;
const FAILED = { ok: false, kind: 'failed' } as const;

function isRefused(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return false;
  return (
    error.code === CHANNEL_UNAVAILABLE_CODE ||
    error.code === REMOTE_IPC_UNAUTHORIZED_CODE
  );
}

function wireScope(source: TranscriptReadSource): Record<string, unknown> {
  return {
    projectId: source.scope.workspaceId,
    worktreeId: source.scope.worktreeId,
    chatId: source.scope.chatId,
    ...(source.archivedContainerId === undefined
      ? {}
      : { archivedContainerId: source.archivedContainerId }),
  };
}

function readPage(value: unknown): TranscriptReadResult<DelegationPage> {
  const page = parseCoreChatChildPage(value);
  return page ? { ok: true, value: page } : FAILED;
}

const CONTENT_TEXT_LIMIT = 65_536 + 22;

function readContent(
  value: unknown,
): TranscriptReadResult<TranscriptContentRange> {
  const parsed = CoreChatContentReadResultSchema.safeParse(value);
  return parsed.success && parsed.data.text.length <= CONTENT_TEXT_LIMIT
    ? { ok: true, value: parsed.data }
    : FAILED;
}

function readBlocks(
  value: unknown,
): TranscriptReadResult<DelegationBlocksPage> {
  const parsed =
    CoreChatTranscriptBoundedBlocksPageResultSchema.safeParse(value);
  if (!parsed.success) return FAILED;
  const { projection, ...page } = parsed.data;
  void projection;
  return { ok: true, value: page };
}

async function read<T>(
  channels: Pick<ChannelClient, 'invoke'>,
  channel: RemoteIpcChannel,
  source: TranscriptReadSource,
  request: Record<string, unknown>,
  signal: AbortSignal,
  validate: (value: unknown) => TranscriptReadResult<T>,
): Promise<TranscriptReadResult<T>> {
  if (signal.aborted) return CANCELLED;
  if (source.standaloneHistory === true) return UNAVAILABLE;
  let reply: unknown;
  try {
    reply = await channels.invoke(channel, anyReply<unknown>(), request);
  } catch (error) {
    if (signal.aborted) return CANCELLED;
    return isRefused(error) ? UNAVAILABLE : FAILED;
  }
  if (signal.aborted) return CANCELLED;
  const envelope = RemoteControlTranscriptReadReplySchema.safeParse(reply);
  if (!envelope.success) return FAILED;
  if (!envelope.data.ok) return { ok: false, kind: envelope.data.reason };
  return validate(envelope.data.value);
}

export function createChannelTranscriptReadClient(
  channels: Pick<ChannelClient, 'invoke'>,
  capabilities: () => Pick<CanopyCapabilities, 'delegationBlockReads'>,
): TranscriptReadClient {
  return {
    delegationPage: (request, signal) =>
      read(
        channels,
        C.chatReadDelegationPage,
        request,
        {
          ...wireScope(request),
          target: request.target,
          ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
        },
        signal,
        readPage,
      ),
    content: (request, signal) => {
      if (signal.aborted) return Promise.resolve(CANCELLED);
      const target = request.target;
      if (target.kind !== 'delegation') return Promise.resolve(UNAVAILABLE);
      return read(
        channels,
        C.chatReadDelegationContent,
        request,
        {
          ...wireScope(request),
          target,
          messageId: request.messageId,
          blockOrdinal: request.blockOrdinal,
          field: request.field,
          ...(request.fieldSource === undefined
            ? {}
            : { fieldSource: request.fieldSource }),
          offset: request.offset,
          limit: request.limit,
        },
        signal,
        readContent,
      );
    },
    blocks: (request, signal) => {
      if (signal.aborted) return Promise.resolve(CANCELLED);
      if (capabilities().delegationBlockReads !== true)
        return Promise.resolve(UNAVAILABLE);
      return read(
        channels,
        C.chatReadDelegationBlocks,
        request,
        {
          ...wireScope(request),
          target: request.target,
          messageId: request.messageId,
          ...(request.firstBlockOrdinal === undefined
            ? {}
            : { firstBlockOrdinal: request.firstBlockOrdinal }),
          ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
          limit: request.limit,
        },
        signal,
        readBlocks,
      );
    },
  };
}
