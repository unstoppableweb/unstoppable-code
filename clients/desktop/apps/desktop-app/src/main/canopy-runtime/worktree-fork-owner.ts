import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  CoreChatTabsForkWorktreeParamsSchema,
  type CoreChatTabsForkWorktreeResult,
} from '@canopy/protocol/canopy-core';
import { forkWorktreeTabsOnDaemon } from './daemon-chat-worktree-fork-route';
import {
  OPERATION,
  type ChatWorktreeForkRouteOptions,
} from './worktree-fork-route-support';

export function routeChatWorktreeFork(
  options: ChatWorktreeForkRouteOptions = {},
): (
  params: unknown,
  context: CanopyHandlerContext,
) => Promise<CoreChatTabsForkWorktreeResult> {
  return async (params, context) => {
    const result = await forkWorktreeTabsOnDaemon(
      CoreChatTabsForkWorktreeParamsSchema.parse(params),
      options,
      context.signal,
      context,
    );
    if (result === null) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Only the daemon chat host serves this operation.',
        details: { reason: 'unserved', operation: OPERATION },
        retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
      });
    }
    return result;
  };
}
