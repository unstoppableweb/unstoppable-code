/** Host-independent projection of the task create that a shell is following. */
export interface PendingWorktreeCreation<TSubmission> {
  requestId: number;
  workspaceLocalId: string;
  existingWorktreeIds: string[];
  /** The chat id this create claimed for the created row's first chat. */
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
  /**
   * The cloud server holds the create's first message (REG-3094): the shell
   * opens the row at once and never sends the submission itself.
   */
  firstMessageHeld?: boolean;
}

/**
 * A terminal outcome owns its error even after the caller's wait has expired.
 * Retain the saved submission for either presentation; a header-only create
 * has no submission to retry. Outcomes from older requests cannot change it.
 */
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
