type ScopeCatchUpResetHandler = (projectId: string, worktreeId: string) => void;

let scopeCatchUpResetHandler: ScopeCatchUpResetHandler | null = null;

export function registerStaleChatCatchUpResetHandler(
  handler: ScopeCatchUpResetHandler,
): void {
  scopeCatchUpResetHandler = handler;
}

export function clearFailedStaleChatCatchUpForScope(
  projectId: string,
  worktreeId: string,
): void {
  scopeCatchUpResetHandler?.(projectId, worktreeId);
}
