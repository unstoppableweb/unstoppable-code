import { createHash } from 'node:crypto';
import { screenWakeCheckCommand } from '@canopy/protocol/bot-wake-check';
import { MAX_AUTOMATION_IF_COMMAND_CHARS } from '@canopy/desktop-shared/lib/automations';

/**
 * CAN-9816: a Bot's wake check on one of its own routines, proposed with
 * bots.propose and applied only by the person's accept. The routine's
 * If Command gate keeps its run-time meaning (`automations/if-command-gate`).
 */

/**
 * A wake check change as the person's Apply writes it: the proposed check
 * verbatim (null removes it) and `base`, the routine as the host read it
 * when the proposal was made. `base` keeps digests only: SHA-256 of the
 * routine's check then (null when it had none) and of its definition
 * without the check.
 */
export interface BotWakeCheckChange {
  botId: string;
  automationId: string;
  ifCommand: string | null;
  base: { ifCommandSha256: string | null; definitionSha256: string };
}

/** A routine as a wake check proposal sees it, read inside main. */
export interface BotWakeCheckRoutine {
  automationId: string;
  name: string;
  /** The CAN-8174 rule: the Bot made the routine or the routine runs it. */
  ownedByBot: boolean;
  /** False for a routine this computer doesn't run (a cloud schedule). */
  local: boolean;
  /** The routine's check now; null when it has none. */
  ifCommand: string | null;
  /** SHA-256 of the routine's definition, without its check. */
  definitionSha256: string;
}

/** What a wake check write found at the moment it wrote. */
export type BotWakeCheckWriteOutcome =
  /** The check was written. */
  | 'applied'
  /** The routine already has the proposed check: an earlier accept landed. */
  | 'already_applied'
  /** Deleted, or this computer no longer runs it. */
  | 'unknown_routine'
  | 'not_own_routine'
  /** Its definition or its check changed since the proposal. */
  | 'routine_changed'
  /** Rule V′: empty or only whitespace; only null removes a check. */
  | 'wake_check_blank'
  /** Longer than a routine's If Command may be. */
  | 'wake_check_too_long'
  /** Rule W: the command fails the current screen (rule S⁗ or D). */
  | 'wake_check_secret'
  | 'wake_check_invisible';

/**
 * Main's routines, as wake check proposals read and write them. `write`
 * re-reads the routine inside the routine store's own write queue and writes
 * only while it is still the Bot's, local, and as `base` describes.
 */
export interface BotWakeCheckIo {
  read(
    automationId: string,
    botId: string,
  ): Promise<BotWakeCheckRoutine | null>;
  /**
   * `admit` is the Apply's admission (rule A): called inside the write
   * queue before the routine is read, on every attempt, it throws when the
   * Bot may no longer take the change. Nothing is written unless it
   * returns; its error is the write's.
   */
  write(
    change: Pick<
      BotWakeCheckChange,
      'automationId' | 'botId' | 'ifCommand' | 'base'
    >,
    admit: () => Promise<void>,
  ): Promise<BotWakeCheckWriteOutcome>;
}

/**
 * A wake check as a proposal keeps it for its staleness check: a SHA-256
 * digest, never the text, so a routine's check is not copied into
 * proposals or their history. Null when the routine has no check.
 */
export function wakeCheckCommandSha256(command: string | null): string | null {
  return command === null
    ? null
    : createHash('sha256').update(command).digest('hex');
}

/**
 * The write outcome for a routine read now against the proposal's base:
 * the one rule both the accept's first check and the write itself apply,
 * on every attempt, a retry of an interrupted Apply included. Rule W: the
 * command is screened again here, so a record stored before the screen
 * tightened (or edited on disk) is never installed; a write that already
 * landed still finishes as `already_applied`. Rule V′: a blank command is
 * refused, never stored as a removal; only `null` removes the check.
 */
export function wakeCheckWriteOutcome(
  routine: BotWakeCheckRoutine | null,
  change: Pick<BotWakeCheckChange, 'ifCommand' | 'base'>,
): BotWakeCheckWriteOutcome {
  if (routine === null || !routine.local) return 'unknown_routine';
  if (!routine.ownedByBot) return 'not_own_routine';
  // Nothing left to write, whatever else changed: a lost reply's retry.
  if (routine.ifCommand === change.ifCommand) return 'already_applied';
  if (change.ifCommand !== null && change.ifCommand.trim() === '')
    return 'wake_check_blank';
  if (
    change.ifCommand !== null &&
    change.ifCommand.length > MAX_AUTOMATION_IF_COMMAND_CHARS
  )
    return 'wake_check_too_long';
  const screen =
    change.ifCommand === null ? null : screenWakeCheckCommand(change.ifCommand);
  if (screen?.allowed === false)
    return screen.reason === 'secret'
      ? 'wake_check_secret'
      : 'wake_check_invisible';
  if (
    routine.definitionSha256 !== change.base.definitionSha256 ||
    wakeCheckCommandSha256(routine.ifCommand) !== change.base.ifCommandSha256
  )
    return 'routine_changed';
  return 'applied';
}
