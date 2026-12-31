import { useEffect } from 'react';
import { useProjectsStore } from '@/stores/projectsStore';

export function useWorktreeEffective(
  projectId: string | null | undefined,
  worktreeId: string | null | undefined,
): void {
  const loadCount = useProjectsStore((state) => state.projectsLoadCount);
  const ensure = useProjectsStore((state) => state.ensureWorktreeEffective);
  useEffect(() => {
    if (projectId && worktreeId) void ensure(projectId, [worktreeId]);
  }, [projectId, worktreeId, loadCount, ensure]);
}
