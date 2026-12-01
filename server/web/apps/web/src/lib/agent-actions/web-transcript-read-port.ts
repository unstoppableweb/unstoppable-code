// ---------------------------------------------------------------------------
// The transcript-read family for cloud chat agents (CAN-6309):
// `chat.transcript.page`, `chat.content.read` and
// `chat.transcript.blocks.page`.
//
// The owner of a read is a chat of the calling chat's owner in the calling
// chat's workspace, resolved from metadata only; any other chat, including
// one the owner can see in another workspace or through sharing, reads as
// `not_found`. Each read then runs the web core's own transcript read as that
// owner (`VIEWER_TRANSCRIPT_READS`), which checks the chat again and serves
// what `core.chat.transcript.page`, `core.chat.content.read` and
// `core.chat.transcript.blocks.page` serve: the primary transcript of a cloud
// v2 chat. Cloud chats have no delegation runs yet, so a delegation target
// (every `chat.transcript.page`) is refused as unsupported. Backend messages
// never reach the reply.
// ---------------------------------------------------------------------------

import {
  AgentPortError,
  type AgentActionCall,
  type AgentTranscriptReadOwner,
  type AgentTranscriptReadPort,
} from '@canopy/agent-actions';
import type { VIEWER_TRANSCRIPT_READS } from '@/lib/web-core/transcript';
import { WebCoreError } from '@/lib/web-core/operations';
import type { WebAgentActionHost } from './host-context';

type Call = AgentActionCall<WebAgentActionHost>;
type ViewerReads = typeof VIEWER_TRANSCRIPT_READS;
/** A web core transcript read, as `host`'s owner, stopped by `signal`. */
type Read<Name extends keyof ViewerReads> = (
  host: WebAgentActionHost,
  params: Parameters<ViewerReads[Name]>[1],
  signal: AbortSignal | undefined,
) => ReturnType<ViewerReads[Name]>;

/** The cloud reads the port composes, as the calling chat's owner. */
export interface WebTranscriptReadSource {
  /**
   * The owner's chat `chatId` in `workspaceId` with its canonical id and
   * task, from metadata only, or null when the owner has no such chat there.
   */
  ownedChat(
    host: WebAgentActionHost,
    workspaceId: string,
    chatId: string,
  ): Promise<{ readonly chatId: string; readonly taskId: string } | null>;
  page: Read<'page'>;
  content: Read<'content'>;
  blocks: Read<'blocks'>;
}

// Loaded lazily: the cloud services bring the persistence layer and Core.
const viewerReads = async (): Promise<ViewerReads> =>
  (await import('@/lib/web-core/transcript')).VIEWER_TRANSCRIPT_READS;

export const CLOUD_TRANSCRIPT_READ_SOURCE: WebTranscriptReadSource = {
  ownedChat: async (host, workspaceId, chatId) =>
    (await import('./cloud-agent-backend')).findOwnedChatTask(
      host.user.id,
      workspaceId,
      chatId,
    ),
  page: async (host, params, signal) =>
    (await viewerReads()).page({ user: host.user }, params, signal),
  content: async (host, params, signal) =>
    (await viewerReads()).content({ user: host.user }, params, signal),
  blocks: async (host, params, signal) =>
    (await viewerReads()).blocks({ user: host.user }, params, signal),
};

const UNAVAILABLE = 'Transcript read is unavailable.';

/** Reads with a closed error code; never copies a backend message. */
async function read<T>(
  operation: () => Promise<T>,
  hasCursor = false,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof AgentPortError)
      throw new AgentPortError(error.code, UNAVAILABLE, error.retryable);
    if (!(error instanceof WebCoreError))
      throw new AgentPortError('execution_failed', UNAVAILABLE);
    const refusal = error.payload;
    if (
      refusal.code?.endsWith('.staleCursor') === true ||
      (hasCursor && refusal.kind === 'invalid_argument')
    )
      throw new AgentPortError(
        'invalid_target',
        'Transcript target or cursor is invalid; restart the read.',
      );
    const retryable = refusal.retry.kind !== 'never';
    switch (refusal.kind) {
      case 'not_found':
      case 'permission_denied':
        // A chat the owner cannot read never reveals that it exists.
        throw new AgentPortError(
          'not_found',
          'Transcript owner was not found.',
        );
      case 'invalid_argument':
        throw new AgentPortError('validation_failed', UNAVAILABLE);
      case 'capability_unavailable':
        throw new AgentPortError(
          'unsupported_action',
          'Cloud chats serve only their own transcript, not delegation runs, archives or conversation v1 chats.',
        );
      case 'resource_exhausted':
        throw new AgentPortError('quota_exceeded', UNAVAILABLE);
      case 'cancelled':
      case 'deadline_exceeded':
        throw new AgentPortError('timeout', 'Transcript read was cancelled.');
      case 'unavailable':
        throw new AgentPortError('surface_unavailable', UNAVAILABLE, true);
      default:
        throw new AgentPortError('execution_failed', UNAVAILABLE, retryable);
    }
  }
}

function checkSignal(call: Call): void {
  if (call.signal?.aborted)
    throw new AgentPortError('timeout', 'Transcript read was cancelled.');
}

/** The cloud transcript-read port over `source`. */
export function createWebTranscriptReadPort(
  source: WebTranscriptReadSource = CLOUD_TRANSCRIPT_READ_SOURCE,
): AgentTranscriptReadPort<WebAgentActionHost> {
  // The owner names the chat by its canonical id, so the scope and the
  // target agree however the agent spelled it.
  const targetOf = <Target extends { chatId: string }>(
    target: Target,
    owner: AgentTranscriptReadOwner,
  ): Target => ({ ...target, chatId: owner.scope.chatId });
  return {
    authorizeOwner: (target, call) =>
      read(async (): Promise<AgentTranscriptReadOwner> => {
        checkSignal(call);
        const workspaceId = call.scope?.workspaceId;
        const chat =
          workspaceId === undefined
            ? null
            : await source.ownedChat(call.host, workspaceId, target.chatId);
        checkSignal(call);
        if (workspaceId === undefined || chat === null)
          throw new AgentPortError(
            'not_found',
            'Transcript owner was not found.',
          );
        return {
          scope: { workspaceId, worktreeId: chat.taskId, chatId: chat.chatId },
        };
      }),
    page: (input, owner, call) =>
      read(
        () =>
          source.page(
            call.host,
            {
              scope: owner.scope,
              target: targetOf(input.target, owner),
              ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
            },
            call.signal,
          ),
        input.cursor !== undefined,
      ),
    content: (input, owner, call) =>
      read(() =>
        source.content(
          call.host,
          {
            ...input,
            scope: owner.scope,
            target: targetOf(input.target, owner),
          },
          call.signal,
        ),
      ),
    blocks: (input, owner, call) =>
      read(async () => {
        const page = await source.blocks(
          call.host,
          {
            ...input,
            scope: owner.scope,
            target: targetOf(input.target, owner),
            projection: 'bounded-v1',
          },
          call.signal,
        );
        if (!('projection' in page) || page.projection !== 'bounded-v1')
          throw new AgentPortError('execution_failed', UNAVAILABLE);
        return page;
      }, input.cursor !== undefined),
  };
}
