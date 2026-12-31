import { CODE_REVIEW_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';

const visibleCodeReviewChatKeys = new Set<string>();

const codeReviewOrigins = new Map<
  string,
  { projectId: string; worktreeId: string }
>();

export function getCodeReviewOrigin(
  scopeKey: string,
): { projectId: string; worktreeId: string } | undefined {
  return codeReviewOrigins.get(scopeKey);
}

export function findCodeReviewTarget(
  scopeKey: string,
): { projectId: string; worktreeId: string } | null {
  const registered = getCodeReviewOrigin(scopeKey);
  if (registered) {
    return registered;
  }
  return null;
}

export function isVisibleCodeReviewChat(
  projectId: string,
  _worktreeId: string,
): boolean {
  void _worktreeId;
  if (projectId !== CODE_REVIEW_CHAT_PROJECT_ID) {
    return false;
  }
  return false;
}

export function setCodeReviewChatVisibility(
  scopeKey: string,
  visible: boolean,
): void {
  if (visible) {
    visibleCodeReviewChatKeys.add(scopeKey);
  } else {
    visibleCodeReviewChatKeys.delete(scopeKey);
  }
}

export function recordCodeReviewOrigin(
  scopeKey: string,
  origin: { projectId: string; worktreeId: string },
): void {
  codeReviewOrigins.set(scopeKey, origin);
}
