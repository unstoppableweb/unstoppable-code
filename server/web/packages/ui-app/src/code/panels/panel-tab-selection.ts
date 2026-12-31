export type PanelTabSelectionHandler = (
  groupId: string,
  panelId: string,
) => void;

const handlers = new Map<string, PanelTabSelectionHandler>();

export function registerPanelTabSelectionHandler(
  worktreeKey: string,
  handler: PanelTabSelectionHandler,
): () => void {
  handlers.set(worktreeKey, handler);
  return (): void => {
    if (handlers.get(worktreeKey) === handler) {
      handlers.delete(worktreeKey);
    }
  };
}

export function getPanelTabSelectionHandler(
  worktreeKey: string,
): PanelTabSelectionHandler | undefined {
  return handlers.get(worktreeKey);
}
