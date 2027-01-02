export interface StarterChatScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

interface ProjectHold {
  holders: number;
  readonly owed: Map<string, StarterChatScope>;
}

const holds = new Map<string, ProjectHold>();

export function holdStarterChats(
  projectId: string,
): () => readonly StarterChatScope[] {
  const hold: ProjectHold = holds.get(projectId) ?? {
    holders: 0,
    owed: new Map<string, StarterChatScope>(),
  };
  hold.holders += 1;
  holds.set(projectId, hold);
  let released = false;
  return () => {
    if (released) return [];
    released = true;
    hold.holders -= 1;
    if (hold.holders > 0) return [];
    holds.delete(projectId);
    return Array.from(hold.owed.values());
  };
}

export function deferStarterChat({
  projectId,
  worktreeId,
}: StarterChatScope): boolean {
  const hold = holds.get(projectId);
  if (!hold) return false;
  hold.owed.set(worktreeId, { projectId, worktreeId });
  return true;
}
