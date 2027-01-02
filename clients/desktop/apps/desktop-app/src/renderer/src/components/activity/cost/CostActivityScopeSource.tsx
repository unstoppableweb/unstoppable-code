import { useEffect, useMemo } from 'react';
import { useShallow } from 'zustand/shallow';
import {
  costScopeHasContent,
  useCostScopeStore,
  useCostScopeTotalText,
} from '@canopy/ui-app/cost';
import type { CostScopeRef } from '@canopy/protocol/cost-view';
import { desktopCostClient } from '@/lib/cost/ipc-cost-client';
import type { CostActivityScopeValue } from './CostActivityScopeContext';

export interface CostActivityScopeSourceProps {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly onChange: (value: CostActivityScopeValue | null) => void;
}

export function CostActivityScopeSource({
  projectId,
  worktreeId,
  onChange,
}: CostActivityScopeSourceProps): null {
  const scope = useMemo<CostScopeRef>(
    () => ({ kind: 'entry', projectId, worktreeId }),
    [projectId, worktreeId],
  );
  const store = useCostScopeStore(desktopCostClient, scope);
  const { value, problem } = store(
    useShallow((state) => ({ value: state.value, problem: state.problem })),
  );
  const hasContent =
    value !== null && problem === null && costScopeHasContent(value);
  const totalText = useCostScopeTotalText(store);
  const contextValue = useMemo(
    () => ({ scope, store, value, hasContent, totalText }),
    [scope, store, value, hasContent, totalText],
  );

  useEffect(() => {
    onChange(contextValue);
  }, [contextValue, onChange]);
  useEffect(() => (): void => onChange(null), [onChange]);

  return null;
}
