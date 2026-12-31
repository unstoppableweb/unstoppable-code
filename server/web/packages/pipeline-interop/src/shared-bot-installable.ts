import {
  validateSharedBotDocument,
  type SharedBotDocument,
  type SharedBotRoutine,
} from '@canopy/protocol/bots';
import { cronScheduleError } from './cron-schedule';
import { checkSharedBotWorkflowRoutine } from './shared-bot-workflow-routine';

export type SharedBotInstallCheck =
  | { ok: true; document: SharedBotDocument }
  | {
      ok: false;
      error: string;
      routineProblem?: string;
    };

export async function checkSharedBotDocumentInstallable(
  raw: unknown,
): Promise<SharedBotInstallCheck> {
  const validated = validateSharedBotDocument(raw);
  if (!validated.ok) return validated;
  for (const [index, routine] of validated.document.routines.entries()) {
    const problem = await routineProblem(routine);
    if (problem !== null)
      return {
        ok: false,
        error: `Routine ${String(index + 1)}: ${problem}`,
        routineProblem: problem,
      };
  }
  return validated;
}

async function routineProblem(
  routine: SharedBotRoutine,
): Promise<string | null> {
  const schedule = cronScheduleError(routine.schedule.expression);
  if (schedule !== null || routine.action.kind === 'chat') return schedule;
  const { rawPipeline, pipelineContentHash } = routine.action.pipeline;
  const checked = await checkSharedBotWorkflowRoutine({
    rawPipeline,
    pipelineContentHash,
    inputNames: routine.action.inputNames,
  });
  return checked.ok ? null : checked.error;
}
