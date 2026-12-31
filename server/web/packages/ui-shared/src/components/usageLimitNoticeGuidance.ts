import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';

const LEGACY_ORCHESTRATOR_WORKTREE_IDS: ReadonlySet<string> = new Set([
  'global',
]);

export type UsageLimitNoticeChatKind =
  | 'agent'
  | 'legacy-orchestrator'
  | 'worktree';

export function usageLimitNoticeChatKind(target: {
  readonly projectId?: string;
  readonly worktreeId?: string;
}): UsageLimitNoticeChatKind {
  const { projectId, worktreeId } = target;
  if (projectId === undefined || !isBotProjectId(projectId)) return 'worktree';
  if (
    projectId === APP_ADVISOR_PROJECT_ID &&
    (worktreeId === undefined ||
      LEGACY_ORCHESTRATOR_WORKTREE_IDS.has(worktreeId))
  ) {
    return 'legacy-orchestrator';
  }
  return 'agent';
}

export function usageLimitNoticeSendsToContinue(input: {
  readonly target: {
    readonly projectId?: string;
    readonly worktreeId?: string;
  };
  readonly resume: boolean;
  readonly canSend: boolean;
}): boolean {
  return (
    input.canSend &&
    !input.resume &&
    usageLimitNoticeChatKind(input.target) === 'agent'
  );
}
