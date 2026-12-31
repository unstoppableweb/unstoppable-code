import type { RetrievedFact } from '../types';

export type JudgeVerdict = 'DUPLICATE' | 'UPDATES' | 'CONTRADICTS' | 'NEW';
export interface JudgeResponse {
  verdict: JudgeVerdict;
  targetIndex: number | null;
}

export const JUDGE_SYSTEM_PROMPT = `You compare a NEW candidate fact against EXISTING stored facts and classify the
relationship. Definitions:
- DUPLICATE: an existing fact states the same knowledge (same meaning; wording
  may differ). Prefer DUPLICATE over NEW when in doubt about novelty. Two facts
  about the same subject describing the same underlying behavior are DUPLICATE
  even when one adds detail the other lacks; choose UPDATES only when the newer
  fact changes a value or supersedes the old claim.
- UPDATES: an existing fact covers the same subject and the new fact supersedes
  it with newer/changed information (e.g. a config value changed).
- CONTRADICTS: an existing fact makes a claim the new fact shows is false, and
  it is not a simple value update.
- NEW: none of the above apply to any listed fact.
UPDATES and CONTRADICTS both invalidate the existing fact; choose UPDATES when
the new fact replaces the old knowledge, CONTRADICTS when it refutes it.
Respond with JSON matching the schema.`;

function date(value: Date | null): string {
  return value?.toISOString().slice(0, 10) ?? 'unknown';
}

export function buildJudgeUserPrompt(
  factText: string,
  validAt: Date | null,
  candidates: RetrievedFact[],
): string {
  const existing = candidates
    .map(
      (fact, index) =>
        `[${index}] ${fact.factText} (validAt: ${date(fact.validAt)}, recorded: ${date(fact.createdAt)})`,
    )
    .join('\n');
  return `NEW candidate fact:
${factText} (validAt: ${date(validAt)})

EXISTING facts:
${existing}`;
}
