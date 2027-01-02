import type { TurnOutcomeStepDetail } from '@canopy/protocol/remote-control/shell';
import { toolInterruptionDetail } from './ToolCallCard';
import {
  classifyToolDenial,
  stripHookErrorPrefix,
  toolDenialHeading,
} from './tool-denial';

export const TOOL_ERROR_FALLBACK_REASON = 'Ran into an error';

export const TOOL_BLOCKED_FALLBACK_REASON = 'Blocked by a safety check';

const MAX_REASON_LENGTH = 120;

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

const ANSI_ESCAPE = new RegExp(
  `${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)?)`,
  'g',
);

const EXIT_CODE_LINE = /^exit code\b/i;
const EXIT_CODE_ANYWHERE = /\bexit code\b/i;

const PUNCTUATION_ONLY = /^[\p{P}\p{S}\s]*$/u;

export function summarizeToolError(output: string | undefined): string {
  if (output == null) return TOOL_ERROR_FALLBACK_REASON;
  const lines = stripHookErrorPrefix(output)
    .replace(ANSI_ESCAPE, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '');
  const first = lines[0];
  if (first === undefined) return TOOL_ERROR_FALLBACK_REASON;
  const chosen = EXIT_CODE_LINE.test(first) ? lines.slice(1).at(-1) : first;
  if (
    chosen === undefined ||
    EXIT_CODE_ANYWHERE.test(chosen) ||
    PUNCTUATION_ONLY.test(chosen)
  ) {
    return TOOL_ERROR_FALLBACK_REASON;
  }
  const characters = Array.from(chosen);
  return characters.length > MAX_REASON_LENGTH
    ? `${characters
        .slice(0, MAX_REASON_LENGTH - 1)
        .join('')
        .trimEnd()}…`
    : chosen;
}

export function summarizeToolOutcome(
  step: Pick<TurnOutcomeStepDetail, 'outcome' | 'output' | 'interruption'>,
  brandAppName?: string,
): string {
  if (step.outcome === 'interrupted') {
    return step.interruption
      ? toolInterruptionDetail(step.interruption, brandAppName)
      : 'Interrupted';
  }
  if (step.outcome === 'blocked') {
    const denial = step.output == null ? null : classifyToolDenial(step.output);
    return denial ? toolDenialHeading(denial) : TOOL_BLOCKED_FALLBACK_REASON;
  }
  return summarizeToolError(step.output);
}
