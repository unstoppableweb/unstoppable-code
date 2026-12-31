import { lazy, Suspense, useState, type JSX, type ReactNode } from 'react';
import {
  CostActivityScopeContext,
  type CostActivityScopeValue,
} from './CostActivityScopeContext';

const LazyCostActivityScopeSource = lazy(() =>
  import('./CostActivityScopeSource').then((module) => ({
    default: module.CostActivityScopeSource,
  })),
);

export interface CostActivityScopeHostProps {
  readonly projectId: string | null;
  readonly worktreeId: string | null;
  readonly children: ReactNode;
}

export function CostActivityScopeHost({
  projectId,
  worktreeId,
  children,
}: CostActivityScopeHostProps): JSX.Element {
  const [reported, setReported] = useState<CostActivityScopeValue | null>(null);
  const value =
    reported !== null &&
    reported.scope.kind === 'entry' &&
    reported.scope.projectId === projectId &&
    reported.scope.worktreeId === worktreeId
      ? reported
      : null;

  return (
    <CostActivityScopeContext.Provider value={value}>
      {projectId !== null && worktreeId !== null ? (
        <Suspense fallback={null}>
          <LazyCostActivityScopeSource
            projectId={projectId}
            worktreeId={worktreeId}
            onChange={setReported}
          />
        </Suspense>
      ) : null}
      {children}
    </CostActivityScopeContext.Provider>
  );
}
