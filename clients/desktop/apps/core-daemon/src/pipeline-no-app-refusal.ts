import {
  pairedRunRefusal,
  type PairedDeviceProjects,
  type PairedRunRefusal,
} from '@canopy/core-runtime/node/automation/paired-schedule';
import type { WorkerPipelineHostResult } from '@canopy/protocol/canopy-core';
import type { loadExecutionState } from './pipeline-execution-reads';

type SavedRun = NonNullable<Awaited<ReturnType<typeof loadExecutionState>>>;

export class PipelineNoAppRefusal extends Error {
  constructor(
    readonly reason: Extract<
      WorkerPipelineHostResult,
      { status: 'failure' }
    >['failureReason'],
    message: string,
  ) {
    super(message);
    this.name = 'PipelineNoAppRefusal';
  }
}

export const SAVED_RUN_UNREADABLE: PairedRunRefusal = {
  reason: 'owner_context_unavailable',
  message: "The saved state of this workflow run couldn't be read.",
};

export const RUN_INITIATOR_UNREADABLE: PairedRunRefusal = {
  reason: 'not_found',
  message:
    "The saved state of this workflow run doesn't show what started it. Start the workflow again.",
};

function causeOf(error: unknown): string {
  const code: unknown = Reflect.get(Object(error), 'code');
  if (typeof code === 'string' && /^E[A-Z0-9]{1,30}$/.test(code)) return code;
  const name: unknown = Reflect.get(Object(error), 'name');
  return typeof name === 'string' ? name : typeof error;
}

export function pairedRunCheck(
  loadRun: (
    executionId: string,
  ) => Promise<Pick<SavedRun, 'initiator' | 'initiator_unreadable'> | null>,
  projects: PairedDeviceProjects,
): (
  executionId: string,
  projectId: string,
) => Promise<PairedRunRefusal | null> {
  let lastLoggedLine: string | undefined;
  const unread = (executionId: string, cause: string): PairedRunRefusal => {
    const line = `${JSON.stringify({
      level: 'warn',
      message: "A workflow run's saved state couldn't be read for its step",
      executionId,
      error: cause,
    })}\n`;
    if (line !== lastLoggedLine) process.stderr.write(line);
    lastLoggedLine = line;
    return SAVED_RUN_UNREADABLE;
  };
  return async (executionId, projectId) => {
    let run: Awaited<ReturnType<typeof loadRun>>;
    try {
      run = await loadRun(executionId);
    } catch (error) {
      return unread(executionId, causeOf(error));
    }
    if (run === null) return unread(executionId, 'missing');
    lastLoggedLine = undefined;
    if (run.initiator_unreadable) return RUN_INITIATOR_UNREADABLE;
    const { initiator } = run;
    return initiator?.kind === 'automation' &&
      initiator.pairedDeviceId !== undefined
      ? pairedRunRefusal(initiator.pairedDeviceId, projectId, projects)
      : null;
  };
}
