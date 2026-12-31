import { useEffect, useRef } from 'react';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

export function useWorkspaceContextReset(reset: () => void): void {
  const scoped = useSidebarScopingContext() !== undefined;
  const generation = useWorkspaceContextStore(
    (state) => state.appliedGeneration,
  );
  const seenGeneration = useRef(generation);
  useEffect(() => {
    if (seenGeneration.current === generation) return;
    seenGeneration.current = generation;
    if (scoped) reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [generation]);
}
