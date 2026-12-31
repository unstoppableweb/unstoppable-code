import {
  COWORK_HOME_WORKTREE_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import {
  resolveSendIdentity,
  useWorkspaceContextStore,
} from '@/stores/workspaceContextStore';

export interface ContinueOnAiCreditsTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export const CONTINUE_ON_AI_CREDITS_TTL_MS = 30_000;

type Listener = () => void;

const listeners = new Set<Listener>();
export interface CreditsContinuation extends ContinueOnAiCreditsTarget {
  readonly owner: number;
  readonly at: number;
}

let pending: CreditsContinuation | null = null;
let claimed: CreditsContinuation | null = null;
let revision = 0;

function matches(
  request: CreditsContinuation,
  target: ContinueOnAiCreditsTarget,
): boolean {
  return (
    request.owner === useWorkspaceContextStore.getState().accountEpoch &&
    request.projectId === target.projectId &&
    request.worktreeId === target.worktreeId &&
    request.chatId === target.chatId
  );
}

function notify(): void {
  listeners.forEach((listener) => listener());
}

useWorkspaceContextStore.subscribe((next, previous) => {
  if (next.accountEpoch === previous.accountEpoch) return;
  revision++;
  claimed = null;
  pending = null;
  notify();
});

export async function requestContinueOnAiCredits(
  target: ContinueOnAiCreditsTarget,
  now: number = Date.now(),
): Promise<void> {
  const request = ++revision;
  const owner = useWorkspaceContextStore.getState().accountEpoch;
  claimed = pending = null;
  notify();
  if (
    useWorkspaceContextStore.getState().identityGeneration === null &&
    ((await resolveSendIdentity(owner)) === null || request !== revision)
  )
    return;
  const { chatId } = target;
  let { projectId, worktreeId } = target;
  if (projectId === STANDALONE_CHAT_PROJECT_ID) {
    projectId = worktreeId;
    const entry = await window.api.workEntries.resolveChat({
      projectId,
      chatId,
    });
    worktreeId =
      entry.entryId ?? entry.archivedInEntryId ?? COWORK_HOME_WORKTREE_ID;
  }
  if (request !== revision) return;
  pending = { projectId, worktreeId, chatId, owner, at: now };
  notify();
}

export function peekContinueOnAiCredits(
  target: ContinueOnAiCreditsTarget,
  now: number = Date.now(),
): boolean {
  return (
    pending !== null &&
    matches(pending, target) &&
    now - pending.at <= CONTINUE_ON_AI_CREDITS_TTL_MS
  );
}

export function consumeContinueOnAiCredits(
  target: ContinueOnAiCreditsTarget,
  now: number = Date.now(),
): CreditsContinuation | null {
  if (!pending || !matches(pending, target)) return null;
  const claim = peekContinueOnAiCredits(target, now) ? pending : null;
  claimed = claim;
  pending = null;
  notify();
  return claim;
}

export function runClaimedContinuation(
  claim: CreditsContinuation,
  target: ContinueOnAiCreditsTarget,
  bill: ((owner: number) => void | Promise<boolean>) | undefined,
  resume: ((owner: number) => void) | undefined,
): void {
  if (claimed !== claim || !matches(claim, target)) return;
  claimed = null;
  const expected = revision;
  const finish = (): void => {
    if (expected === revision && matches(claim, target)) resume?.(claim.owner);
  };
  const routing = bill?.(claim.owner);
  if (routing)
    void routing.then(
      (ok) => {
        if (ok) finish();
      },
      () => undefined,
    );
  else finish();
}

export function subscribeContinueOnAiCredits(listener: Listener): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}
