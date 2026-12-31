import {
  AgentPortError,
  TRANSCRIPT_READ_ACTION_TYPES,
  createTranscriptReadActionFamily,
  type AgentActionCall,
  type AgentActionErrorCode,
  type TranscriptReadAction,
} from '@canopy/agent-actions';
import type { AppAdvisorActionResponse } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import type { AppAdvisorDispatchAction } from './definitions';

export function isTranscriptReadActionType(
  action: AppAdvisorDispatchAction,
): action is TranscriptReadAction {
  return TRANSCRIPT_READ_ACTION_TYPES.some((type) => type === action.type);
}

function advisorReadErrorCode(code: string): AgentActionErrorCode {
  switch (code) {
    case 'invalid_payload':
    case 'invalid_target':
    case 'not_found':
    case 'unsupported_action':
    case 'stale_ui_state':
    case 'surface_unavailable':
    case 'execution_failed':
    case 'timeout':
    case 'read_only_source':
    case 'missing_capability':
    case 'authentication_failed':
    case 'authorization_conflict':
    case 'validation_failed':
    case 'quota_exceeded':
    case 'in_progress':
    case 'idempotency_conflict':
    case 'stale_content_hash':
    case 'navigation_failed':
      return code;
    default:
      return 'execution_failed';
  }
}

export async function dispatchAdvisorTranscriptRead(
  action: TranscriptReadAction,
  host: CanopyInjectedToolRuntime,
  requestId: string,
  signal?: AbortSignal,
): Promise<AppAdvisorActionResponse> {
  const call: AgentActionCall<CanopyInjectedToolRuntime> = {
    host,
    toolUseId: requestId,
    signal,
  };
  const failure = (
    code: 'not_found' | 'timeout' | 'execution_failed',
  ): AppAdvisorActionResponse => ({
    requestId,
    ok: false,
    error: {
      code,
      message:
        code === 'timeout'
          ? 'Transcript read was cancelled.'
          : 'Transcript owner is unavailable.',
    },
  });
  if (signal?.aborted) return failure('timeout');
  try {
    const {
      agentActionCaller,
      createDesktopChatMetadataLookup,
      desktopEnvironmentPortDeps,
    } = await import('../agent-actions/desktop-environment-port');
    const { desktopAgentActionPorts } =
      await import('../agent-actions/desktop-host');
    const deps = desktopEnvironmentPortDeps();
    const lookup = createDesktopChatMetadataLookup(deps);
    let cursor: string | undefined;
    do {
      if (signal?.aborted) return failure('timeout');
      const page = await deps
        .runtime()
        .query(
          'core.workspace.list',
          { pageSize: 100, ...(cursor ? { cursor } : {}) },
          { caller: agentActionCaller(call, ['core.workspace.read']), signal },
        );
      for (const workspace of page.items) {
        if (signal?.aborted) return failure('timeout');
        if (isBotProjectId(workspace.workspaceId)) continue;
        const owner = await lookup.findChat(
          workspace.workspaceId,
          action.target.chatId,
          call,
        );
        if (
          !owner ||
          owner.workspaceId !== workspace.workspaceId ||
          !owner.worktreeId
        )
          continue;
        if (signal?.aborted) return failure('timeout');
        const family = createTranscriptReadActionFamily({
          port: desktopAgentActionPorts().transcriptRead,
        });
        const parsed = family.parse(action);
        if (!parsed?.ok) return failure('execution_failed');
        const response = await parsed.dispatch({
          ...call,
          scope: {
            workspaceId: owner.workspaceId,
            worktreeId: owner.worktreeId,
            chatId: owner.chatId,
          },
        });
        if ('text' in response) return failure('execution_failed');
        return {
          ...response,
          ...(response.error
            ? {
                error: {
                  ...response.error,
                  code: advisorReadErrorCode(response.error.code),
                },
              }
            : { error: undefined }),
        };
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return failure('not_found');
  } catch (error) {
    if (signal?.aborted) return failure('timeout');
    return failure(
      error instanceof AgentPortError && error.code === 'not_found'
        ? 'not_found'
        : 'execution_failed',
    );
  }
}
