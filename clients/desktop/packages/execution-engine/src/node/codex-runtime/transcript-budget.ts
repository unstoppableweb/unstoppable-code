import { CODEX_CONTEXT_WINDOW_FLOOR } from '@canopy/protocol/agent-model-config';

type Message = {
  type: 'message';
  role: string;
  content: [{ type: 'input_text' | 'output_text'; text: string }];
};

export type TranscriptItem =
  | Message
  | { type: 'function_call'; name: string; arguments: string; call_id: string }
  | { type: 'function_call_output'; call_id: string; output: string };

const ESTIMATED_BYTES_PER_TOKEN = 2;
const TRANSCRIPT_BYTES =
  Math.floor(CODEX_CONTEXT_WINDOW_FLOOR / 2) * ESTIMATED_BYTES_PER_TOKEN;
const omission: Message = {
  type: 'message',
  role: 'developer',
  content: [
    {
      type: 'input_text',
      text: 'Only part of the saved conversation fits here. Earlier messages and tool calls may be missing, and long messages may be shortened. Ask for missing context if needed.',
    },
  ],
};

function bytesWithSeparator(item: TranscriptItem): number {
  return Buffer.byteLength(JSON.stringify(item)) + 1;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function fitMessage(item: Message, budget: number): Message | undefined {
  if (bytesWithSeparator(item) <= budget) return item;
  const [part] = item.content;
  let best: Message | undefined;
  let low = 1;
  let high = Math.min(part.text.length, budget);
  while (low <= high) {
    const length = Math.floor((low + high) / 2);
    const end = isLowSurrogate(part.text.charCodeAt(length))
      ? length - 1
      : length;
    const candidate: Message = {
      ...item,
      content: [{ ...part, text: part.text.slice(0, end) + '\n[…]' }],
    };
    if (bytesWithSeparator(candidate) <= budget) {
      best = candidate;
      low = length + 1;
    } else {
      high = length - 1;
    }
  }
  return best;
}

const minimumItemBytes = bytesWithSeparator({
  type: 'message',
  role: 'user',
  content: [{ type: 'input_text', text: '' }],
});

export function fitTranscript(items: TranscriptItem[]): TranscriptItem[] {
  const budget = TRANSCRIPT_BYTES - 1;
  let total = 0;
  for (const item of items) {
    total += bytesWithSeparator(item);
    if (total > budget) break;
  }
  if (total <= budget) return items;

  const first = items.findIndex(
    (item) => item.type === 'message' && item.role === 'user',
  );
  const opening = items[first];
  const reserved = opening
    ? Math.min(bytesWithSeparator(opening), Math.floor(budget / 4))
    : 0;
  let remaining = budget - bytesWithSeparator(omission) - reserved;
  const kept = new Map<number, TranscriptItem>();
  const calls = new Map<string, number>();
  for (const [index, item] of items.entries()) {
    if (item.type === 'function_call') calls.set(item.call_id, index);
  }
  for (
    let index = items.length - 1;
    index >= 0 && remaining >= minimumItemBytes;
    index--
  ) {
    const item = items[index];
    if (index === first || item.type === 'function_call') continue;
    if (item.type === 'function_call_output') {
      const call = calls.get(item.call_id);
      if (call === undefined || call >= index || kept.has(call)) continue;
      const pairSize =
        bytesWithSeparator(items[call]) + bytesWithSeparator(item);
      if (pairSize <= remaining) {
        kept.set(call, items[call]);
        kept.set(index, item);
        remaining -= pairSize;
      }
      continue;
    }
    const fitted = fitMessage(item, remaining);
    if (fitted) {
      kept.set(index, fitted);
      remaining -= bytesWithSeparator(fitted);
    }
  }
  if (opening?.type === 'message') {
    const fitted = fitMessage(opening, reserved + remaining);
    if (fitted) kept.set(first, fitted);
  }
  const result: TranscriptItem[] = [omission];
  for (const [index] of items.entries()) {
    const item = kept.get(index);
    if (item) result.push(item);
  }
  return result;
}
