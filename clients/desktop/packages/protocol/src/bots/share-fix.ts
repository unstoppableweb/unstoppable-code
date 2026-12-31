import { z } from 'zod';
import { findSharedTextCredentialRule } from '../shared-containers/capability-definitions';
import { screenSharedBotLine } from './screening';

export const BOT_SHARE_FIX_MAX_LINES = 25;
export const BOT_SHARE_FIX_LINE_MAX_CHARS = 2_000;

export const BotShareFixRequestSchema = z.strictObject({
  requestId: z.string().min(1).max(100),
  botId: z.string().min(1).max(200),
  lines: z
    .array(z.number().int().min(1).max(1_000_000))
    .max(BOT_SHARE_FIX_MAX_LINES),
});
export type BotShareFixRequest = z.input<typeof BotShareFixRequestSchema>;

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

export type BotShareFixResponse =
  | {
      readonly ok: true;
      readonly revision: string;
      readonly proposals: readonly BotShareFixProposal[];
    }
  | { readonly ok: false; readonly reason: BotShareFixFailure };

function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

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

function oneLine(text: string, indent: string): string {
  const flat = text
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim();
  return `${indent}${flat}`.slice(0, BOT_SHARE_FIX_LINE_MAX_CHARS);
}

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

export function applyBotShareFixes(
  content: string,
  proposals: readonly BotShareFixProposal[],
): string | null {
  const parts = content.split(/(\r\n|\r|\n)/);
  for (const { line, before, after } of proposals) {
    if (after === null) continue;
    const index = (line - 1) * 2;
    if (parts[index] !== before) return null;
    parts[index] = after;
  }
  return parts.join('');
}
