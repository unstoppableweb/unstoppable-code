import { BOT_DESCRIPTION_MAX_LENGTH } from '@canopy/protocol/canopy-core/core';

export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function jobDescription(text: string): string {
  const line = oneLine(text);
  return line.length > BOT_DESCRIPTION_MAX_LENGTH
    ? `${line.slice(0, BOT_DESCRIPTION_MAX_LENGTH - 1).trimEnd()}…`
    : line;
}

export function fullJob(
  description: string | null,
  answer: string | null,
): string {
  if (answer === null) return description ?? '';
  return description === null || description === jobDescription(answer)
    ? answer
    : description;
}
