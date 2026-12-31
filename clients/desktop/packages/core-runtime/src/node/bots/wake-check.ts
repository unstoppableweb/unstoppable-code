import { createHash } from 'node:crypto';
import { screenWakeCheckCommand } from '@canopy/protocol/bot-wake-check';
import { BOT_WAKE_CHECK_MAX_LENGTH } from '@canopy/protocol/canopy-core';

export interface BotWakeCheckChange {
  botId: string;
  automationId: string;
  ifCommand: string | null;
  base: { ifCommandSha256: string | null; definitionSha256: string };
}

export interface BotWakeCheckRoutine {
  automationId: string;
  name: string;
  ownedByBot: boolean;
  local: boolean;
  ifCommand: string | null;
  definitionSha256: string;
}

export type BotWakeCheckWriteOutcome =
  | 'applied'
  | 'already_applied'
  | 'unknown_routine'
  | 'not_own_routine'
  | 'routine_changed'
  | 'wake_check_blank'
  | 'wake_check_too_long'
  | 'wake_check_secret'
  | 'wake_check_invisible';

export interface BotWakeCheckIo {
  read(
    automationId: string,
    botId: string,
  ): Promise<BotWakeCheckRoutine | null>;
  write(
    change: Pick<
      BotWakeCheckChange,
      'automationId' | 'botId' | 'ifCommand' | 'base'
    >,
    admit: () => Promise<void>,
  ): Promise<BotWakeCheckWriteOutcome>;
}

export function wakeCheckCommandSha256(command: string | null): string | null {
  return command === null
    ? null
    : createHash('sha256').update(command).digest('hex');
}

export function wakeCheckWriteOutcome(
  routine: BotWakeCheckRoutine | null,
  change: Pick<BotWakeCheckChange, 'ifCommand' | 'base'>,
): BotWakeCheckWriteOutcome {
  if (routine === null || !routine.local) return 'unknown_routine';
  if (!routine.ownedByBot) return 'not_own_routine';
  if (routine.ifCommand === change.ifCommand) return 'already_applied';
  if (change.ifCommand !== null && change.ifCommand.trim() === '')
    return 'wake_check_blank';
  if (
    change.ifCommand !== null &&
    change.ifCommand.length > BOT_WAKE_CHECK_MAX_LENGTH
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
