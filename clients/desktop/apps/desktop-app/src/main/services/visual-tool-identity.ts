export interface VisualToolTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

interface LedgerEntry {
  targetKey: string;
  toolUseIds: Set<string>;
}
const openLedgers = new Map<number, LedgerEntry>();

function targetKey(target: VisualToolTarget): string {
  return JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
}

export function hasTrustedVisualToolUse(
  target: VisualToolTarget,
  toolUseId: string,
): boolean {
  if (!toolUseId) return false;
  const key = targetKey(target);
  let found = false;
  openLedgers.forEach((entry: LedgerEntry): void => {
    if (entry.targetKey === key && entry.toolUseIds.has(toolUseId))
      found = true;
  });
  return found;
}
