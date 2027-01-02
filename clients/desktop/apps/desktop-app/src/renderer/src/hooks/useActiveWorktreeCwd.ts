import { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useChatStore } from '@/stores/chatStore';

export function useActiveWorktreeCwd(): string | undefined {
  const selectedWorktree = useChatStore(useShallow((s) => s.selectedWorktree));
  const [cwd, setCwd] = useState<string | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    if (!selectedWorktree) {
      setCwd(undefined);
      return undefined;
    }
    setCwd(undefined);
    void (async (): Promise<void> => {
      try {
        const nextCwd = await window.api.getWorktreePath({
          projectId: selectedWorktree.projectId,
          worktreeId: selectedWorktree.worktreeId,
        });
        if (!cancelled) {
          setCwd(nextCwd);
        }
      } catch {
        if (!cancelled) {
          setCwd(undefined);
        }
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [selectedWorktree]);
  return cwd;
}
