/**
 * The shared Bot install gate (CAN-9523, Rule A): a document is accepted or
 * installed only when every routine it carries is one the recipient's app
 * would accept when creating it, using only what the document carries plus
 * the copy's new id.
 *
 * `validateSharedBotDocument` checks the shape, including the references a
 * chat routine may not make. This adds the desktop scheduler's own next-run
 * check, so a schedule with no future run (such as `0 9 31 2 *`) is refused
 * with the message the desktop shows, and judges each workflow routine with
 * `checkSharedBotWorkflowRoutine` (CAN-9550), its one place. The server's
 * create and update, the desktop import and the share builder all call this
 * one function.
 *
 * A refusal names the routine by its 1-based position, never by its name or
 * any other text the document carries.
 */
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
      /**
       * For a refused routine: its reason without the position, for a view
       * that already names the routine.
       */
      routineProblem?: string;
    };

/**
 * The only install gate for a shared Bot document: validates its shape, then
 * checks that every routine's schedule has a future run and that every
 * workflow routine passes its gate. Returns the rebuilt document, or the
 * first reason it can't be installed.
 */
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
