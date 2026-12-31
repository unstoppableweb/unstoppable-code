import { useEffect, useState } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  planCopyStateFromMarkdown,
  type PlanCopyState,
} from '@canopy/ui-shared/components';

export interface PinnedPlanTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly planId: string;
  readonly revisionNumber: number;
}

type Loaded = {
  readonly key: string;
  readonly client: ReturnType<typeof useOptionalCanopyClient>;
  readonly state: PlanCopyState;
};

function targetKey(target: PinnedPlanTarget): string {
  return JSON.stringify([
    target.projectId,
    target.worktreeId,
    target.planId,
    target.revisionNumber,
  ]);
}

export function usePinnedPlanCopy(
  target: PinnedPlanTarget | null,
): PlanCopyState | undefined {
  const client = useOptionalCanopyClient();
  const key = target === null ? null : targetKey(target);
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  useEffect((): (() => void) | undefined => {
    if (target === null || key === null || client === null) return undefined;
    let current = true;
    client
      .query('plan.get', {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        planId: target.planId,
        revisionNumber: target.revisionNumber,
      })
      .then(
        (plan): void => {
          if (!current) return;
          const matches =
            plan.workspaceLocalId === target.projectId &&
            plan.worktreeLocalId === target.worktreeId &&
            plan.planId === target.planId &&
            plan.revisionNumber === target.revisionNumber;
          setLoaded({
            key,
            client,
            state: planCopyStateFromMarkdown(matches ? plan.content : null),
          });
        },
        (): void => {
          if (current) {
            setLoaded({ key, client, state: planCopyStateFromMarkdown(null) });
          }
        },
      );
    return (): void => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, key]);

  if (target === null) return undefined;
  if (client === null) return planCopyStateFromMarkdown(null);
  return loaded?.key === key && loaded.client === client
    ? loaded.state
    : planCopyStateFromMarkdown(null, { loading: true });
}
