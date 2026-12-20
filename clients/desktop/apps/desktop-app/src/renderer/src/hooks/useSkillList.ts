import {
  artifactInventoryScope,
  observeArtifactSkills,
} from '@/stores/agentArtifactInventoryStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useState, useEffect, useCallback, useRef } from 'react';
import type { InstalledSkillInfo } from '@canopy/desktop-shared/types/skills';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';

interface UseSkillListReturn {
  skills: InstalledSkillInfo[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  refreshOrThrow: () => Promise<void>;
}

type Waiter = {
  scope: number;
  resolve: () => void;
  reject?: (err: unknown) => void;
};

function settleWaiters(
  ref: { current: Waiter[] },
  target?: number,
  failure?: { err: unknown },
): void {
  const done: Waiter[] = [];
  ref.current = ref.current.filter((w) =>
    target === undefined || w.scope === target ? (done.push(w), false) : true,
  );
  for (const w of done)
    if (failure && w.reject) w.reject(failure.err);
    else w.resolve();
}

export function useSkillList(): UseSkillListReturn {
  const contextEnabled = useCanopyOrgProjectsEnabled();
  const contextGeneration = useWorkspaceContextStore((state) =>
    contextEnabled ? state.appliedGeneration : 0,
  );
  const scope = contextEnabled ? contextGeneration : -1;
  const [skills, setSkills] = useState<InstalledSkillInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const waitersRef = useRef<Waiter[]>([]);

  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      settleWaiters(waitersRef);
    };
  }, []);

  const load = useCallback(
    (throwOnError = false): Promise<void> => {
      const cur = (): boolean =>
        mountedRef.current &&
        (!contextEnabled ||
          useWorkspaceContextStore.getState().appliedGeneration ===
            contextGeneration);
      if (!cur()) return Promise.resolve();
      const seq = ++loadSeqRef.current;
      const live = (): boolean => cur() && loadSeqRef.current === seq;
      const done = new Promise<void>((resolve, reject) =>
        waitersRef.current.push(
          throwOnError ? { scope, resolve, reject } : { scope, resolve },
        ),
      );
      const artifactScope = artifactInventoryScope();
      observeArtifactSkills(null);
      if (contextEnabled) setSkills([]);
      setLoading(true);
      setError(null);
      const finish = (failure?: { err: unknown }): void => {
        if (live()) {
          setLoading(false);
          settleWaiters(waitersRef, scope, failure);
        } else if (!cur()) settleWaiters(waitersRef, scope);
      };
      const onError = (err: unknown): void => {
        if (live()) setError(err instanceof Error ? err.message : String(err));
        finish(live() ? { err } : undefined);
      };
      type LoadResult = Awaited<ReturnType<typeof window.skills.loadSkills>>;
      const onResult = (result: LoadResult): void => {
        if (!live()) return finish();
        if (result.success && result.data) {
          observeArtifactSkills(result.data, artifactScope);
          setSkills(result.data);
          finish();
        } else {
          const message = result.error || 'Failed to load skills';
          setError(message);
          finish({ err: new Error(message) });
        }
      };
      void new Promise<LoadResult>((resolve) => {
        resolve(window.skills.loadSkills());
      })
        .then(onResult)
        .then(undefined, onError);
      return done;
    },
    [contextEnabled, contextGeneration, scope],
  );

  const refresh = useCallback(async () => {
    await load();
  }, [load]);
  const refreshOrThrow = useCallback(async () => {
    await load(true);
  }, [load]);

  useEffect(() => {
    void load();
    const reload = (): void => void load();
    const offItems = window.installedItems?.onChanged(reload);
    const offSkills = window.skills?.onChanged?.(reload);
    return (): void => {
      offItems?.();
      offSkills?.();
      loadSeqRef.current += 1;
      settleWaiters(waitersRef, scope);
    };
  }, [load, scope]);

  return { skills, loading, error, refresh, refreshOrThrow };
}
