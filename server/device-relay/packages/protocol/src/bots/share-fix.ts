import { z } from 'zod';
import { findSharedTextCredentialRule } from '../shared-containers/capability-definitions';
import { screenSharedBotLine } from './screening';

/*
 * Fix and Fix all in the Bot Share dialog (CAN-10030): the desktop asks its
 * small-tasks helper model to rewrite the instruction lines that hold a
 * local path or an email address. These are the one call's shapes, the one
 * rule for which lines may be sent, and the pure steps around the model.
 */

/** Most lines one Fix all sends. */
export const BOT_SHARE_FIX_MAX_LINES = 25;
/** Longest proposed line, in characters. */
export const BOT_SHARE_FIX_LINE_MAX_CHARS = 2_000;

export const BotShareFixRequestSchema = z.strictObject({
  requestId: z.string().min(1).max(100),
  botId: z.string().min(1).max(200),
  /** 1-based instruction lines; none only checks that a model can be used. */
  lines: z
    .array(z.number().int().min(1).max(1_000_000))
    .max(BOT_SHARE_FIX_MAX_LINES),
});
export type BotShareFixRequest = z.input<typeof BotShareFixRequestSchema>;

/** One line's rewrite: `after` is null when it couldn't be fixed. */
export interface BotShareFixProposal {
  readonly line: number;
  readonly before: string;
  readonly after: string | null;
}

export const BOT_SHARE_FIX_FAILURES = [
  'cancelled',
  'no_access',
  'policy_blocked',
  'timeout',
  'nothing_to_fix',
  'failed',
] as const;
export type BotShareFixFailure = (typeof BOT_SHARE_FIX_FAILURES)[number];

/** The instructions revision main read, and its proposals (none: a check). */
export type BotShareFixResponse =
  | {
      readonly ok: true;
      readonly revision: string;
      readonly proposals: readonly BotShareFixProposal[];
    }
  | { readonly ok: false; readonly reason: BotShareFixFailure };

/** Splits as the screener does, so line numbers match its findings. */
function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

/**
 * Rule F1: the 1-based lines that may be sent to a model. A line holds a
 * local path or an email address and no secret; and the text without its
 * secret lines trips no secret either, or no line may be sent.
 */
export function botShareFixableLines(instructions: string): Set<number> {
  const lines = splitLines(instructions);
  const kinds = lines.map(screenSharedBotLine);
  const blanked = lines
    .map((line, index) => (kinds[index]?.includes('secret') ? '' : line))
    .join('\n');
  const fixable = new Set<number>();
  if (findSharedTextCredentialRule(blanked) !== null) return fixable;
  for (const [index, found] of kinds.entries()) {
    if (!found.includes('secret') && found.length > 0) fixable.add(index + 1);
  }
  return fixable;
}

/** The model's text as one line: no breaks, no control characters. */
function oneLine(text: string, indent: string): string {
  const flat = text
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    // Control and format characters (zero-width, bidi), which could hide
    // a path or an address from the checks.
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim();
  return `${indent}${flat}`.slice(0, BOT_SHARE_FIX_LINE_MAX_CHARS);
}

/**
 * Rule F2: the model's replies as proposals for the lines that were sent.
 * Each reply is untrusted text: one line, the old indent kept, and checked
 * on its own and in the whole text. One that still trips any check, is
 * missing, or changes nothing, can't be fixed (`after: null`).
 */
export function botShareFixProposals(
  instructions: string,
  sent: readonly number[],
  replies: ReadonlyMap<number, string>,
): BotShareFixProposal[] {
  const lines = splitLines(instructions);
  const proposals = sent.map((line): BotShareFixProposal => {
    const before = lines[line - 1] ?? '';
    const reply = replies.get(line);
    if (reply === undefined) return { line, before, after: null };
    const after = oneLine(reply, /^\s*/.exec(before)?.[0] ?? '');
    const clean = after !== before && screenSharedBotLine(after).length === 0;
    return { line, before, after: clean ? after : null };
  });
  const proposed = [...lines];
  for (const { line, after } of proposals) {
    if (after !== null) proposed[line - 1] = after;
  }
  const blanked = proposed.map((line) =>
    screenSharedBotLine(line).includes('secret') ? '' : line,
  );
  return findSharedTextCredentialRule(blanked.join('\n')) === null
    ? proposals
    : proposals.map((proposal) => ({ ...proposal, after: null }));
}

/**
 * Rule F3: the text with the fixed lines replaced and every separator kept,
 * or null when a line no longer reads as the proposal's `before`.
 */
export function applyBotShareFixes(
  content: string,
  proposals: readonly BotShareFixProposal[],
): string | null {
  // Lines at even indexes, the separators between them at odd ones.
  const parts = content.split(/(\r\n|\r|\n)/);
  for (const { line, before, after } of proposals) {
    if (after === null) continue;
    const index = (line - 1) * 2;
    if (parts[index] !== before) return null;
    parts[index] = after;
  }
  return parts.join('');
}
