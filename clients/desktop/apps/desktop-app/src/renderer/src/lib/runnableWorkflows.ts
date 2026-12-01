import { useEffect, useState } from 'react';
import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';
import type { ActionSetupOption } from '@canopy/ui-app/workflows';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { loadDisabledPipelineIdsBestEffort } from '@/lib/pipelineEnablement';
import { savedWorkflowChoices } from '@/lib/runWorkflowStepProblems';

/** The longest workflow name a choice shows. */
const MAX_LABEL = 200;

/**
 * A count that goes up each time this window comes back (focused, or shown
 * again): a workflow edited elsewhere meanwhile is read again, so a child
 * changed under the same ID shows as it is now. The save reads it again
 * too (`firstRunWorkflowProblem`).
 */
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

/**
 * This computer's saved and bundled workflows, read once through the
 * existing list call. Not the Workflows page's list hook: that one also
 * reads shared workflows and reports the list to the agent inventory,
 * neither of which a step's picker does.
 */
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
    // A host that has no Run another workflow step lists nothing.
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
    // Listed again when the window comes back; the last list shows meanwhile.
  }, [returns, enabled]);
  return state;
}

/**
 * The saved and bundled workflows Run another workflow's picker offers, by
 * the reference each writes (`savedWorkflowChoices`), with the name it
 * shows (CAN-7836 phase 05b).
 * The step's card names its workflow the same way (phase 08).
 */
export function runnableWorkflowOptions(
  runnable: readonly { readonly ref: string; readonly info: PipelineInfo }[],
): readonly ActionSetupOption[] {
  // A name is read from the workflow's own file, whatever it holds.
  const names = runnable.map(({ ref, info }) =>
    typeof info.name === 'string' && info.name.trim() !== ''
      ? info.name.slice(0, MAX_LABEL)
      : ref,
  );
  return runnable.map(({ ref }, index) => {
    const name = names[index] ?? ref;
    // Workflows that share a name are told apart by the reference each
    // writes.
    const shared = names.filter((other) => other === name).length > 1;
    return { value: ref, label: shared ? `${name} (${ref})` : name };
  });
}

/**
 * A Run another workflow card's name for its reference, by the picker's
 * own rules (CAN-7836 phase 08). Where the picker works by reference
 * alone, for a packaged workflow (its runs read the package's own
 * workflows first) or once workflows have owners (the org-projects flag),
 * no local name is sure to be the one that runs, so the card shows the
 * reference as written. Otherwise it's the name the picker lists, or the
 * reference for one it doesn't.
 */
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
