/**
 * The New Bot setup's job text (CAN-10617): a typed job as the Bot's
 * one-line description, and the whole job the setup says back.
 */
import { BOT_DESCRIPTION_MAX_LENGTH } from '@canopy/protocol/canopy-core/core';

export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** A typed job as the Bot's one-line description. */
export function jobDescription(text: string): string {
  const line = oneLine(text);
  return line.length > BOT_DESCRIPTION_MAX_LENGTH
    ? `${line.slice(0, BOT_DESCRIPTION_MAX_LENGTH - 1).trimEnd()}…`
    : line;
}

/**
 * The job as the person wrote it when the Bot's description is only its
 * clipped line (no helper description), else the description. The summary
 * line and step 4's new routine say the whole job, never the clip.
 */
export function fullJob(
  description: string | null,
  answer: string | null,
): string {
  if (answer === null) return description ?? '';
  return description === null || description === jobDescription(answer)
    ? answer
    : description;
}
