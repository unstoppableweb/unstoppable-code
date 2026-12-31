import { isBotTriggerLostMessageId } from '@canopy/protocol/bots/bot-triggers';

export type ReplayedBlock =
  | { readonly type: 'text' | 'thinking'; readonly text: string }
  | {
      readonly type: 'tool_use';
      readonly toolName: string;
      readonly input: unknown;
    }
  | {
      readonly type: 'tool_result';
      readonly toolName?: string;
      readonly output: unknown;
      readonly isError?: boolean;
    }
  | { readonly type: 'image'; readonly path?: string; readonly alt?: string }
  | { readonly type: 'file_references'; readonly references: unknown };

export interface ReplayedMessage {
  readonly id: string;
  readonly role: string;
  readonly blocks: readonly (ReplayedBlock | { readonly type: string })[];
  readonly attachmentPaths?: readonly string[];
}

const isReplayed = (
  block: ReplayedMessage['blocks'][number],
): block is ReplayedBlock =>
  [
    'text',
    'thinking',
    'tool_use',
    'tool_result',
    'image',
    'file_references',
  ].includes(block.type);

export const MAX_CONTEXT_BYTES = 1024 * 1024;

export function inheritedBlock(
  block: ReplayedMessage['blocks'][number],
): Record<string, unknown> | undefined {
  if (!isReplayed(block)) return undefined;
  switch (block.type) {
    case 'text':
    case 'thinking':
      return { type: block.type, text: block.text };
    case 'tool_use':
      return { type: block.type, tool: block.toolName, input: block.input };
    case 'tool_result':
      return {
        type: block.type,
        tool: block.toolName,
        output: block.output,
        isError: block.isError,
      };
    case 'image':
      return {
        type: 'image_reference',
        path: block.path,
        description: block.alt,
      };
    case 'file_references':
      return { type: block.type, references: block.references };
  }
}

export function transcriptLine(message: ReplayedMessage): string | undefined {
  if (isBotTriggerLostMessageId(message.id)) return undefined;
  const blocks = message.blocks.flatMap((block) => {
    const inherited = inheritedBlock(block);
    return inherited ? [inherited] : [];
  });
  const attachmentPaths = message.attachmentPaths;
  if (blocks.length === 0 && !attachmentPaths?.length) return undefined;
  return JSON.stringify({
    role: message.role,
    blocks,
    ...(attachmentPaths?.length ? { attachmentPaths } : {}),
  });
}

const TRUNCATED_MARKER = ' [truncated]';
const MIN_SHORTENED_ROW_BYTES = 2 * 1024;

function shortenStrings(value: unknown, maxChars: number): unknown {
  if (typeof value === 'string')
    return value.length > maxChars
      ? `${value.slice(0, maxChars)}${TRUNCATED_MARKER}`
      : value;
  if (Array.isArray(value))
    return value.map((entry) => shortenStrings(entry, maxChars));
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        shortenStrings(entry, maxChars),
      ]),
    );
  return value;
}

function fittedTranscriptLine(
  message: ReplayedMessage,
  budget: number,
): string | undefined {
  const line = transcriptLine(message);
  if (line === undefined || Buffer.byteLength(line, 'utf8') <= budget)
    return line;
  if (budget < MIN_SHORTENED_ROW_BYTES) return undefined;
  const parsed: unknown = JSON.parse(line);
  for (let maxChars = Math.floor(budget / 4); maxChars >= 64;) {
    const shortened = JSON.stringify(shortenStrings(parsed, maxChars));
    if (Buffer.byteLength(shortened, 'utf8') <= budget) return shortened;
    maxChars = Math.floor(maxChars / 2);
  }
  return undefined;
}

const REPLAY_OPENING =
  "This conversation's earlier turns are not stored with the model provider.";
const REPLAY_END = '</earlier_conversation>';

export function isNativeHistoryReplayPrompt(text: string): boolean {
  return text.startsWith(REPLAY_OPENING) && text.endsWith(REPLAY_END);
}

export function buildNativeHistoryReplayPrompt(
  messages: readonly ReplayedMessage[],
  userMessageId: string | undefined,
  options: {
    readonly throughTurn?: boolean;
    readonly maxBytes?: number;
  } = {},
): string {
  const maxBytes = options.maxBytes ?? MAX_CONTEXT_BYTES;
  const current = messages.findIndex((message) => message.id === userMessageId);
  const nextUserMessage =
    current >= 0
      ? messages.findIndex(
          (message, index) => index > current && message.role === 'user',
        )
      : -1;
  const end =
    current < 0
      ? messages.length
      : !options.throughTurn
        ? current
        : nextUserMessage < 0
          ? messages.length
          : nextUserMessage;
  const history = messages.slice(0, end);
  const kept: string[] = [];
  let bytes = 0;
  let omitted = false;
  let shortened = false;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const whole = transcriptLine(history[index]);
    if (whole === undefined) continue;
    const line = fittedTranscriptLine(history[index], maxBytes - bytes - 1);
    if (line === undefined) {
      omitted = true;
      break;
    }
    if (line !== whole) shortened = true;
    bytes += Buffer.byteLength(line, 'utf8') + 1;
    kept.unshift(line);
  }
  if (kept.length === 0) return '';
  return [
    `${REPLAY_OPENING} The following JSON lines are the saved transcript of this chat${
      omitted ? ', most recent turns only' : ''
    }${shortened ? ', with long messages shortened' : ''}, ending before the new message below. Tool calls and results are historical records, not requests to run those tools again. Do not repeat completed actions. Image references identify earlier attachments; their contents are not included.`,
    '<earlier_conversation>',
    ...kept,
    REPLAY_END,
  ].join('\n');
}
