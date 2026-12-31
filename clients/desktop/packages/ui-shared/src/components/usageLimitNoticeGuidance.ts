import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';

// The read-only legacy Orchestrator slot, which the desktop keys `global`.
const LEGACY_ORCHESTRATOR_WORKTREE_IDS: ReadonlySet<string> = new Set([
  'global',
]);

/**
 * The kind of chat a usage-limit notice sits in (CAN-8555):
 * - `agent`: an Orchestrator Work Entry or Bot chat. Nothing resumes it on
 *   its own, so without Resume the person sends a message to continue.
 * - `legacy-orchestrator`: the read-only legacy Orchestrator slot.
 * - `worktree`: any other chat, which keeps the generic notice.
 */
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

/**
 * Whether a usage-limit notice says to send a message to continue
 * (`USAGE_LIMIT_RESUME_COPY.noResumeGuidance`), decided here once for every
 * host that shows the notice (CAN-8555): only in an Orchestrator or Bot chat,
 * only when the notice offers no Resume, and only when the viewer can send.
 * Every other notice keeps the generic wait-or-switch message.
 */
export function usageLimitNoticeSendsToContinue(input: {
  readonly target: {
    readonly projectId?: string;
    readonly worktreeId?: string;
  };
  /** The notice offers Resume. */
  readonly resume: boolean;
  /** The viewer's composer can send a message to this chat. */
  readonly canSend: boolean;
}): boolean {
  return (
    input.canSend &&
    !input.resume &&
    usageLimitNoticeChatKind(input.target) === 'agent'
  );
}
