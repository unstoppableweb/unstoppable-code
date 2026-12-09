/**
 * The shared Bot install gate (CAN-9523, Rule A): a document is accepted or
 * installed only when every routine it carries is one the recipient's app
 * would accept when creating it, using only what the document carries plus
 * the copy's new id.
 *
 * `validateSharedBotDocument` checks the shape, including the references a
 * routine may not make; shared Bots carry chat routines only (workflow
 * routines are CAN-9550). This adds the desktop scheduler's own next-run
 * check, so a schedule with no future run (such as `0 9 31 2 *`) is refused
 * with the message the desktop shows. The server's create and update, the
 * desktop import and update, and the share builder all call this one
 * function.
 */
import {
  validateSharedBotDocument,
  type SharedBotValidationResult,
} from '@canopy/protocol/bots';
import { cronScheduleError } from './cron-schedule';

/**
 * The only install gate for a shared Bot document: validates its shape, then
 * checks that every routine's schedule has a future run. Returns the rebuilt
 * document, or the first reason it can't be installed. It returns a promise
 * so a later check may be asynchronous (CAN-9550) without changing callers.
 */
export function checkSharedBotDocumentInstallable(
  raw: unknown,
): Promise<SharedBotValidationResult> {
  return Promise.resolve(sharedBotInstallProblem(raw));
}

function sharedBotInstallProblem(raw: unknown): SharedBotValidationResult {
  const validated = validateSharedBotDocument(raw);
  if (!validated.ok) return validated;
  for (const routine of validated.document.routines) {
    const problem = cronScheduleError(routine.schedule.expression);
    if (problem !== null) {
      return { ok: false, error: `Routine "${routine.name}": ${problem}` };
    }
  }
  return validated;
}
