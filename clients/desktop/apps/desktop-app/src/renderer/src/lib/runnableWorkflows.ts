import { useEffect, useState } from 'react';
import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';
import type { ActionSetupOption } from '@canopy/ui-app/workflows';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { loadDisabledPipelineIdsBestEffort } from '@/lib/pipelineEnablement';
import { savedWorkflowChoices } from '@/lib/runWorkflowStepProblems';

const MAX_LABEL = 200;

export function useReturnCount(): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const bump = (): void => {
      if (document.visibilityState === 'visible')
        setCount((current) => current + 1);
    };
    window.addEventListener('focus', bump);
    document.addEventListener('visibilitychange', bump);
    return (): void => {
      window.removeEventListener('focus', bump);
      document.removeEventListener('visibilitychange', bump);
    };
  }, []);
  return count;
}

export interface RunnableWorkflows {
  readonly pipelines: readonly PipelineInfo[];
  readonly disabled: ReadonlySet<string>;
  readonly loading: boolean;
}

export function useRunnableWorkflows(
  returns: number,
  enabled = true,
): RunnableWorkflows {
  const [state, setState] = useState<RunnableWorkflows>({
    pipelines: [],
    disabled: new Set(),
    loading: true,
  });
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    const read = async (): Promise<RunnableWorkflows> => {
      const [stored, disabled] = await Promise.all([
        window.pipelines.list(),
        loadDisabledPipelineIdsBestEffort(),
      ]);
      return {
        pipelines: stored.success ? (stored.data ?? []) : [],
        disabled,
        loading: false,
      };
    };
    void read()
      .then((next) => {
        if (live) setState(next);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (live)
          setState({ pipelines: [], disabled: new Set(), loading: false });
      });
    return (): void => {
      live = false;
    };
  }, [returns, enabled]);
  return state;
}

export function runnableWorkflowOptions(
  runnable: readonly { readonly ref: string; readonly info: PipelineInfo }[],
): readonly ActionSetupOption[] {
  const names = runnable.map(({ ref, info }) =>
    typeof info.name === 'string' && info.name.trim() !== ''
      ? info.name.slice(0, MAX_LABEL)
      : ref,
  );
  return runnable.map(({ ref }, index) => {
    const name = names[index] ?? ref;
    const shared = names.filter((other) => other === name).length > 1;
    return { value: ref, label: shared ? `${name} (${ref})` : name };
  });
}

export function runWorkflowCardNames(
  runnable: RunnableWorkflows,
  rules: { readonly packaged: boolean; readonly ownersDecide: boolean },
): (reference: string) => string | null {
  if (rules.packaged || rules.ownersDecide) return () => null;
  const names = new Map(
    runnableWorkflowOptions(
      savedWorkflowChoices(runnable.pipelines, runnable.disabled),
    ).map((option) => [option.value, option.label]),
  );
  return (reference) => names.get(reference) ?? null;
}
