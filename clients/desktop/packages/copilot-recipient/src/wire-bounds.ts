import { createHash } from 'node:crypto';
import { COPILOT_RECIPIENT_LIMITS } from '@canopy/protocol/copilot-recipient';
import { CUT_MARK, cutText } from './shortened-text';

export const COPILOT_WIRE_BYTES = COPILOT_RECIPIENT_LIMITS.frameBytes - 4096;
export const COPILOT_WIRE_TEXT = 65_536;
const WIRE_ID = 120;
const WIRE_NAME = 256;
const TEXT_PART = 40_000;

export interface CopilotWireBounds {
  id(value: string): string;
  name(value: string): string;
  input(value: unknown): string;
}

export function copilotWireId(value: string): string {
  return value.length <= WIRE_ID
    ? value
    : createHash('sha256').update(value).digest('hex');
}

export function fitsCopilotWireText(value: string): boolean {
  return (
    value.length <= COPILOT_WIRE_TEXT &&
    Buffer.byteLength(JSON.stringify(value), 'utf8') <= COPILOT_WIRE_BYTES
  );
}

export function splitCopilotWireText(value: string): string[] {
  const parts: string[] = [];
  let start = 0;
  do {
    let end = Math.min(start + TEXT_PART, value.length);
    if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1])) end--;
    parts.push(value.slice(start, end));
    start = end;
  } while (start < value.length);
  return parts;
}

export function copilotPromptParts(prompt: string): string[] {
  return Buffer.byteLength(JSON.stringify(prompt), 'utf8') <= COPILOT_WIRE_BYTES
    ? [prompt]
    : splitCopilotWireText(prompt);
}

function shortenStrings(value: unknown, maxChars: number): unknown {
  if (typeof value === 'string') return cutText(value, maxChars);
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

function boundedToolInput(value: unknown): string {
  const whole = JSON.stringify(value);
  if (whole.length <= COPILOT_WIRE_TEXT) return whole;
  for (let maxChars = 32_768; maxChars >= 64; maxChars /= 2) {
    const shortened = JSON.stringify(shortenStrings(value, maxChars));
    if (shortened.length <= COPILOT_WIRE_TEXT) return shortened;
  }
  return JSON.stringify({ input: cutText(whole, 16_384) });
}

export const COPILOT_WIRE_BOUNDS: CopilotWireBounds = Object.freeze({
  id: copilotWireId,
  name: (value: string): string => cutText(value, WIRE_NAME),
  input: boundedToolInput,
});

export interface CopilotOfferedChoices {
  readonly labels: string[];
  readonly all: boolean;
  answer(reply: string): string;
}

export function offeredCopilotChoices(
  choices: readonly string[],
): CopilotOfferedChoices {
  const wanted = Array.from(new Set(choices.filter(Boolean)));
  const offered = new Map<string, string>();
  for (const choice of wanted.slice(0, 64)) {
    let label = choice;
    for (let copy = 1; label.length > WIRE_NAME || offered.has(label); copy++) {
      const suffix = copy === 1 ? CUT_MARK : `${CUT_MARK} (${copy})`;
      label = `${choice.slice(0, WIRE_NAME - suffix.length)}${suffix}`;
    }
    offered.set(label, choice);
  }
  return {
    labels: Array.from(offered.keys()),
    all: offered.size === wanted.length,
    answer: (reply) => {
      for (const [label, choice] of offered)
        if (reply === label || reply.startsWith(`${label}, `))
          return `${choice}${reply.slice(label.length)}`;
      return reply;
    },
  };
}
