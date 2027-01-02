import * as path from 'node:path';
import type {
  ExecutionState,
  PipelineExecutionInitiator,
} from '@canopy/execution-engine/types/pipeline';
import { PAIRED_SCHEDULE_UNREADABLE_MESSAGE } from '@canopy/protocol/automations/schedule-manage';
import type { ResolvedActionRuntime } from '../action-resolver';
import { loadExecutionState } from './execution-state';
import type { ExecutionRuntime } from './types';

const SESSION_STEPS: ReadonlySet<string | undefined> = new Set([
  'builtin/agent-prompt',
  'builtin/agent-resume',
]);

export function resumesAgentSession(action: ResolvedActionRuntime): boolean {
  return path.basename(action.actionDir) === 'agent-resume';
}

function startedSession(state: ExecutionState, sessionId: string): boolean {
  return Object.entries(state.job_definitions).some(([jobId, job]) =>
    job.steps.some(
      ({ id, uses }) =>
        SESSION_STEPS.has(uses) &&
        state.jobs[jobId]?.steps[id]?.outputs?.session_id === sessionId,
    ),
  );
}

export async function pairedSessionRefusal(
  run: {
    readonly executionId: string;
    readonly initiator?: PipelineExecutionInitiator | undefined;
    readonly runtime: Pick<ExecutionRuntime, 'executionsDir'>;
  },
  sessionId: string,
): Promise<string | null> {
  const { initiator, runtime } = run;
  if (
    initiator?.kind !== 'automation' ||
    initiator.pairedDeviceId === undefined
  )
    return null;
  const seen = new Set<string>();
  let id: string | undefined = run.executionId;
  while (id !== undefined && !seen.has(id)) {
    seen.add(id);
    const state: ExecutionState | null = await loadExecutionState(
      id,
      runtime.executionsDir,
    );
    if (state && startedSession(state, sessionId)) return null;
    id = state?.parent_execution_id;
  }
  return PAIRED_SCHEDULE_UNREADABLE_MESSAGE;
}
