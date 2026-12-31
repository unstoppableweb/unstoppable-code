import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import { buildChatSessionKey } from '@canopy/core-runtime/node/agent/session';
import { openCodeHostPort } from '@canopy/core-runtime/node/agent/providers/opencode';

/** Keep native forks and ordinary turns on the same canonical private profile. */
export function getOpenCodeSessionProfile(scope: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  cwd: string;
}): string {
  const host = openCodeHostPort();
  const target =
    (scope.projectId === STANDALONE_CHAT_PROJECT_ID
      ? host.workspace.resolveWorktreeTargetIds(
          scope.projectId,
          scope.worktreeId,
        )
      : null) ?? scope;
  const key = buildChatSessionKey(
    scope.projectId,
    scope.worktreeId,
    scope.chatId,
  );
  return join(
    host.workspace.getWorktreeDataDir(target.projectId, target.worktreeId),
    'opencode-sessions',
    createHash('sha256')
      .update(JSON.stringify([key, scope.cwd]))
      .digest('hex'),
  );
}
