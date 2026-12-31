export interface SplitWorkspaceGates {
  readonly hasActiveSession: boolean;
  readonly hasActivePipelines: boolean;
  readonly isDone: boolean;
  readonly isPendingGitSetup: boolean;
  readonly isRunningSetup: boolean;
}

export interface SplitWorkspaceMenuState {
  readonly disabled: boolean;
  readonly tooltip: string | undefined;
}

export function getSplitWorkspaceMenuState(
  gates: SplitWorkspaceGates,
): SplitWorkspaceMenuState {
  const tooltip = gates.hasActiveSession
    ? 'Wait for active agent chats to finish'
    : gates.hasActivePipelines
      ? 'Wait for active workflows to finish'
      : gates.isDone
        ? 'Done worktrees cannot be split'
        : gates.isPendingGitSetup || gates.isRunningSetup
          ? 'Wait for setup to finish before splitting the project'
          : undefined;
  return { disabled: tooltip !== undefined, tooltip };
}
