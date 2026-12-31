/**
 * CAN-10204: the "Mode changed to … by you" row main writes into a Bot's
 * Primary chat when the person changes the Bot's mode. One reader for the
 * stored marker, validated at read time: a garbled marker is not a mode row.
 */
import { parseBotMode, type BotMode } from '@canopy/protocol/bots/bot-mode';

export interface BotModeChangeMarker {
  /** The saved mode; `null` when the Bot went back to the default. */
  readonly mode: BotMode | null;
  /** 1 + the highest sequence stored before it in the same chat. */
  readonly sequence: number;
}

/** The marker on a system text block, or `null` when absent or garbled. */
export function readBotModeChangeMarker(
  value: unknown,
): BotModeChangeMarker | null {
  if (typeof value !== 'object' || value === null) return null;
  const record: Record<string, unknown> = { ...value };
  const sequence = record.sequence;
  if (
    typeof sequence !== 'number' ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1
  )
    return null;
  if (record.mode === null) return { mode: null, sequence };
  const mode = parseBotMode(record.mode);
  return mode === undefined ? null : { mode, sequence };
}

/** The row's id in the transcript: one per stored sequence. */
export function botModeChangeMessageId(sequence: number): string {
  return `bot-mode-change:${sequence}`;
}
