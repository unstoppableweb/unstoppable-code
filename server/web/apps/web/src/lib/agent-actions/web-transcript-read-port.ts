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
type Read<Name extends keyof ViewerReads> = (
  host: WebAgentActionHost,
  params: Parameters<ViewerReads[Name]>[1],
  signal: AbortSignal | undefined,
) => ReturnType<ViewerReads[Name]>;

export interface WebTranscriptReadSource {
  ownedChat(
    host: WebAgentActionHost,
    workspaceId: string,
    chatId: string,
  ): Promise<{ readonly chatId: string; readonly taskId: string } | null>;
  page: Read<'page'>;
  content: Read<'content'>;
  blocks: Read<'blocks'>;
}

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

export function createWebTranscriptReadPort(
  source: WebTranscriptReadSource = CLOUD_TRANSCRIPT_READ_SOURCE,
): AgentTranscriptReadPort<WebAgentActionHost> {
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
