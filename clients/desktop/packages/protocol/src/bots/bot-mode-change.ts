import { BOT_MODE_LABELS, parseBotMode, type BotMode } from './bot-mode';

export interface BotModeChangeMarker {
  readonly mode: BotMode | null;
  readonly sequence: number;
}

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

export function botModeChangeMessageId(sequence: number): string {
  return `bot-mode-change:${sequence}`;
}

export function botModeChangeText(mode: BotMode | null): string {
  return `Mode changed to ${mode === null ? 'the default' : BOT_MODE_LABELS[mode]} by you.`;
}

export interface BotModeChangeScanMessage {
  readonly id?: unknown;
  readonly role: string;
  readonly timestamp?: unknown;
  readonly blocks: readonly {
    readonly type: string;
    readonly text?: unknown;
    readonly botModeChange?: unknown;
  }[];
}

export interface BotModeChangeMessage {
  id: string;
  role: 'system';
  timestamp: number;
  blocks: [
    {
      type: 'text';
      text: string;
      verbatim: true;
      botModeChange: { mode: BotMode | null; sequence: number };
    },
  ];
}

function readStoredRows(messages: readonly BotModeChangeScanMessage[]): {
  readonly latest: BotModeChangeMarker | null;
  readonly maxSequence: number;
} {
  let latest: BotModeChangeMarker | null = null;
  let maxSequence = 0;
  for (const message of messages) {
    if (message.role !== 'system') continue;
    for (const block of message.blocks) {
      if (block.type !== 'text') continue;
      const marker = readBotModeChangeMarker(block.botModeChange);
      if (marker === null) continue;
      latest = marker;
      maxSequence = Math.max(maxSequence, marker.sequence);
    }
  }
  return { latest, maxSequence };
}

export function nextBotModeChangeRow(
  messages: readonly BotModeChangeScanMessage[],
  before: BotMode | null | undefined,
  saved: BotMode | null,
  timestamp: number,
): BotModeChangeMessage | null {
  const { latest, maxSequence } = readStoredRows(messages);
  const changed = before !== undefined && before !== saved;
  if (!changed && (latest === null || latest.mode === saved)) return null;
  const sequence = maxSequence + 1;
  return {
    id: botModeChangeMessageId(sequence),
    role: 'system',
    timestamp,
    blocks: [
      {
        type: 'text',
        text: botModeChangeText(saved),
        verbatim: true,
        botModeChange: { mode: saved, sequence },
      },
    ],
  };
}
