import { create } from 'zustand';
import type {
  ExecutionEvent,
  ExecutionSummary,
} from '@canopy/execution-engine/types/pipeline';
import { summaryFromState } from '@/stores/pipelineRunsStore';

export interface ExecutionFeedState {
  readonly executions: readonly ExecutionSummary[];
  readonly loaded: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  load: () => Promise<void>;
  applyEvent: (event: ExecutionEvent) => void;
  setHidden: (executionId: string, hidden: boolean) => void;
}

function sameSummary(a: ExecutionSummary, b: ExecutionSummary): boolean {
  return (
    a.status === b.status &&
    a.completed_at === b.completed_at &&
    a.started_at === b.started_at &&
    a.pipeline_name === b.pipeline_name &&
    a.project_id === b.project_id &&
    a.worktree_id === b.worktree_id &&
    a.event_name === b.event_name &&
    a.trigger_source?.kind === b.trigger_source?.kind &&
    a.hidden === b.hidden &&
    a.execution_context === b.execution_context &&
    a.has_report === b.has_report &&
    a.has_plan === b.has_plan &&
    JSON.stringify(a.status_reasons) === JSON.stringify(b.status_reasons)
  );
}

export function patchExecution(
  executions: readonly ExecutionSummary[],
  next: ExecutionSummary,
): readonly ExecutionSummary[] {
  const index = executions.findIndex((entry) => entry.id === next.id);
  if (index === -1) return [next, ...executions];
  const current = executions[index];
  if (current !== undefined && sameSummary(current, next)) return executions;
  const patched = executions.slice();
  patched[index] = next;
  return patched;
}

let loadInFlight: Promise<void> | null = null;
let patchedDuringLoad: Set<string> | null = null;

export const useExecutionFeedStore = create<ExecutionFeedState>((set, get) => ({
  executions: [],
  loaded: false,
  loading: false,
  error: null,
  load: (): Promise<void> => {
    if (loadInFlight) return loadInFlight;
    set({ loading: true });
    const patched = new Set<string>();
    patchedDuringLoad = patched;
    const request = (async (): Promise<void> => {
      try {
        const result = await window.pipelines.listExecutions();
        if (!result.success || !result.data) {
          set({
            loaded: true,
            loading: false,
            error: result.error ?? 'Workflow runs could not be loaded.',
          });
          return;
        }
        const listed = result.data;
        const live = new Map(
          get()
            .executions.filter((entry) => patched.has(entry.id))
            .map((entry) => [entry.id, entry]),
        );
        const seen = new Set(listed.map((entry) => entry.id));
        set({
          executions: [
            ...Array.from(live.values()).filter((entry) => !seen.has(entry.id)),
            ...listed.map((entry) => live.get(entry.id) ?? entry),
          ],
          loaded: true,
          loading: false,
          error: null,
        });
      } catch (error) {
        set({
          loaded: true,
          loading: false,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        loadInFlight = null;
        if (patchedDuringLoad === patched) patchedDuringLoad = null;
      }
    })();
    loadInFlight = request;
    return request;
  },
  applyEvent: (event): void => {
    patchedDuringLoad?.add(event.state.id);
    const executions = patchExecution(
      get().executions,
      summaryFromState(event.state),
    );
    if (executions !== get().executions) set({ executions });
  },
  setHidden: (executionId, hidden): void => {
    set({
      executions: get().executions.map((entry) =>
        entry.id === executionId
          ? { ...entry, hidden: hidden || undefined }
          : entry,
      ),
    });
  },
}));

let retainCount = 0;
let releaseBridge: (() => void) | null = null;

export function retainExecutionFeed(): () => void {
  retainCount += 1;
  if (retainCount === 1) {
    const unsubscribe = window.pipelines.onExecutionEvent((event) => {
      useExecutionFeedStore.getState().applyEvent(event);
    });
    releaseBridge = unsubscribe;
    void useExecutionFeedStore.getState().load();
  }
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    retainCount -= 1;
    if (retainCount === 0) {
      releaseBridge?.();
      releaseBridge = null;
    }
  };
}
