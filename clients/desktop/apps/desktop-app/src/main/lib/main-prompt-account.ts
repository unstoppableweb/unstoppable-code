import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
} from '@canopy/protocol/workspace-context';

interface MainPromptAccountChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly tab: Pick<PersistedChatTab, 'id' | 'executionContext'>;
}

function accountUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      "This chat's work belongs to an organization that can't be used with this account.",
    details: { reason: 'account_unavailable', operation: 'core.chat.create' },
    retry: { kind: 'never' },
  });
}

export function namesUnknownAccount({
  executionContext,
}: Pick<PersistedChatTab, 'executionContext'>): boolean {
  return (
    executionContext !== undefined &&
    parseWorkspaceContext(executionContext) === null
  );
}

export async function readWorkOwner({
  projectId,
  worktreeId,
  tab: { executionContext },
}: MainPromptAccountChat): Promise<WorkOwner | undefined> {
  if (executionContext === undefined) return undefined;
  const named = parseWorkspaceContext(executionContext);
  if (!named) return undefined;
  const [
    { resolveWorkOwner },
    { accountMayRunIn },
    { getWorkspaceContextService },
    { isDaemonOutage },
  ] = await Promise.all([
    import('../agents/work-owner'),
    import('../services/background-execution-context'),
    import('./workspace-context-service'),
    import('../terminal/daemon-claude-terminal-chat-record'),
  ]);
  let owner: WorkOwner;
  try {
    owner = await resolveWorkOwner({ projectId, worktreeId }, named);
  } catch (error) {
    const passes =
      isDaemonOutage(error) ||
      (typeof error === 'object' &&
        error !== null &&
        'transient' in error &&
        error.transient === true);
    if (passes)
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          message: "Who this chat's work belongs to can't be checked now.",
          details: { reason: 'account_unread', operation: 'core.chat.create' },
          retry: { kind: 'same_request' },
        },
        error,
      );
    if (named.kind === 'organization') throw accountUnavailable();
    return undefined;
  }
  if (named.kind === 'organization' && owner.kind === 'organization') {
    const member =
      (await accountMayRunIn(owner)) ||
      getWorkspaceContextService().accountId() === null;
    if (!member) throw accountUnavailable();
  }
  return owner;
}

export async function bindWorkOwner(
  { projectId, worktreeId, tab }: MainPromptAccountChat,
  checked: WorkOwner | undefined,
  acceptContext?: () => Promise<void>,
): Promise<void> {
  const { id: chatId, executionContext } = tab;
  if (executionContext === undefined) return;
  const { prepareSessionWorkOwner } = await import('../agents/work-owner');
  const candidate = prepareSessionWorkOwner({
    projectId,
    worktreeId,
    chatId,
    executionContext,
  });
  const bound = await candidate.owner;
  const unchanged =
    bound && checked
      ? isSameWorkspaceContext(bound, checked)
      : bound === checked;
  if (unchanged && acceptContext) await acceptContext();
  if (!unchanged || !candidate.commit())
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message:
        "This chat's prompt wasn't sent, because the account its work belongs to changed or couldn't be confirmed.",
      details: {
        reason: 'account_changed',
        operation: 'core.chat.create',
        unread: checked !== undefined && bound === undefined,
      },
      retry: { kind: 'never' },
    });
}
