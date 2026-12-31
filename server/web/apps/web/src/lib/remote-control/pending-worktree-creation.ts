export interface PendingWorktreeCreation<TSubmission> {
  requestId: number;
  workspaceLocalId: string;
  existingWorktreeIds: string[];
  canonicalChatId?: string;
  commandId?: string;
  createdWorktreeId?: string;
  ambiguousCreateError?: string;
  submission?: TSubmission;
  autoSelect: boolean;
  createError?: string;
  refreshingOverview?: boolean;
  refreshCommandId?: string;
  refreshError?: string;
  refreshRetryable?: boolean;
  restored?: boolean;
  firstMessageHeld?: boolean;
}

export function projectWorktreeCreationFailure<TSubmission>(
  current: PendingWorktreeCreation<TSubmission> | null,
  requestId: number,
  error: string,
): PendingWorktreeCreation<TSubmission> | null {
  if (current?.requestId !== requestId) return current;
  if (!current.submission) return null;
  return {
    ...current,
    commandId: undefined,
    createdWorktreeId: undefined,
    ambiguousCreateError: undefined,
    createError: error,
    refreshingOverview: false,
    refreshCommandId: undefined,
    refreshError: undefined,
  };
}
