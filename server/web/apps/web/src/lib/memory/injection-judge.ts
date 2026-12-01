/**
 * Version tag for the injection-relevance rubric below. Bump whenever the
 * label definitions, few-shot anchors, or output contract change, so
 * judgments from different rubric generations are never pooled as if the
 * labels meant the same thing. Persisted on every
 * `memory_injection_judgments` row as `rubricVersion`.
 */
export const MEMORY_JUDGE_RUBRIC_VERSION = 'v1-2026-08-05';

export type JudgeLabel = 'relevant' | 'tangential' | 'irrelevant';

/** Max query characters shown to the judge; longer queries are truncated. */
export const JUDGE_QUERY_MAX_CHARS = 1200;
/** Max fact characters shown to the judge; longer facts are truncated. */
export const JUDGE_FACT_MAX_CHARS = 600;
/**
 * A candidate whose rerank score sits within this margin of the configured
 * tauRerank is a decision-boundary case: one flipped label there moves the
 * calibration curves where tau selection actually happens, so those
 * candidates get {@link JUDGE_BOUNDARY_VOTES} majority votes. Everywhere else
 * a single vote is cheap and accurate enough.
 */
export const JUDGE_BOUNDARY_MARGIN = 0.05;
export const JUDGE_BOUNDARY_VOTES = 3;

/**
 * Rubric v1 (see MEMORY_JUDGE_RUBRIC_VERSION). The label definitions and the
 * three anchored examples are the contract; editing either requires a version
 * bump. Determinism is left to the model configuration behind the gateway —
 * the shared LlmJson plumbing does not expose a temperature knob, which is
 * exactly why boundary candidates get majority votes instead.
 */
const INJECTION_JUDGE_SYSTEM_PROMPT = `You judge whether a fact from an organizational memory system would help the
teammate who typed a search request. Label the candidate fact with exactly one
of:
- relevant: directly helps answer or execute this specific request.
- tangential: topically related but would not actually help.
- irrelevant: unrelated.

Anchored examples:

Query: "How do I run the staging database migrations for the billing service?"
Fact: "Billing service migrations are run with npm run db:migrate -- --env
staging and require the Cloud SQL proxy listening on port 5433."
Label: relevant

Query: "Why is the desktop CI build failing with an out-of-memory error?"
Fact: "The marketing site moved its bundler from webpack to Vite last
quarter."
Label: tangential

Query: "How do I rotate the Datadog API key for the web pods?"
Fact: "Priya prefers TypeScript over Go for new backend services."
Label: irrelevant

Respond with JSON matching the schema.`;

const INJECTION_JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    label: {
      type: 'string',
      enum: ['relevant', 'tangential', 'irrelevant'],
    },
  },
  required: ['label'],
  additionalProperties: false,
} as const;

interface InjectionJudgeVerdict {
  label: JudgeLabel;
}

/**
 * The narrow JSON-completion surface required by the injection judge. Keeping
 * the concrete verdict in this port lets tests implement a type-safe scripted
 * judge without pretending they can return an arbitrary generic `T`.
 */
export interface InjectionJudgeLlm {
  complete(p: {
    model: string;
    system: string;
    user: string;
    schema: object;
    signal?: AbortSignal;
  }): Promise<{
    value: InjectionJudgeVerdict;
    inputTokens: number;
    outputTokens: number;
  }>;
}

function truncateForPrompt(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(0, maxChars);
}

/**
 * Number of judge votes a candidate earns: majority-of-N only within
 * ±{@link JUDGE_BOUNDARY_MARGIN} of the configured tauRerank (the decision
 * boundary, where votes matter); a single vote otherwise, including when
 * either score is unavailable.
 */
export function votesRequired(
  rerankScore: number | null,
  tauRerank: number | null,
): number {
  if (rerankScore === null || tauRerank === null) return 1;
  // The band is INCLUSIVE at exactly ±JUDGE_BOUNDARY_MARGIN; the epsilon
  // absorbs float subtraction noise (|0.45 - 0.50| is 0.050000000000000044)
  // so a score sitting exactly on the margin still earns majority votes.
  return Math.abs(rerankScore - tauRerank) <= JUDGE_BOUNDARY_MARGIN + 1e-9
    ? JUDGE_BOUNDARY_VOTES
    : 1;
}

// Tie-break order: lower = stricter. Ties (including a 1-1-1 three-way split)
// resolve to the STRICTEST tied label so judge ambiguity can only deflate the
// measured precision at a tau, never inflate it into a lower recommendation.
const LABEL_LENIENCY: Record<JudgeLabel, number> = {
  irrelevant: 0,
  tangential: 1,
  relevant: 2,
};

/** Majority label across votes; ties resolve to the strictest tied label. */
export function resolveMajorityLabel(votes: JudgeLabel[]): JudgeLabel {
  if (votes.length === 0) {
    throw new Error('Cannot resolve a majority label from zero votes');
  }
  const counts = new Map<JudgeLabel, number>();
  for (const vote of votes) {
    counts.set(vote, (counts.get(vote) ?? 0) + 1);
  }
  let winner: JudgeLabel = 'irrelevant';
  let winnerCount = -1;
  for (const [label, count] of counts) {
    if (
      count > winnerCount ||
      (count === winnerCount && LABEL_LENIENCY[label] < LABEL_LENIENCY[winner])
    ) {
      winner = label;
      winnerCount = count;
    }
  }
  return winner;
}

/**
 * One judge vote: schema-forced JSON via the shared gateway LlmJson plumbing
 * (which already retries one malformed completion). Throws when the verdict
 * cannot be parsed even after repair; callers skip the candidate.
 */
export async function judgeCandidate(
  llm: InjectionJudgeLlm,
  judgeModel: string,
  queryText: string,
  factText: string,
  signal?: AbortSignal,
): Promise<JudgeLabel> {
  signal?.throwIfAborted();
  const verdict = await llm.complete({
    signal,
    model: judgeModel,
    system: INJECTION_JUDGE_SYSTEM_PROMPT,
    user: [
      `Search query:\n${truncateForPrompt(queryText, JUDGE_QUERY_MAX_CHARS)}`,
      `Candidate fact:\n${truncateForPrompt(factText, JUDGE_FACT_MAX_CHARS)}`,
    ].join('\n\n'),
    schema: INJECTION_JUDGE_SCHEMA,
  });
  signal?.throwIfAborted();
  return verdict.value.label;
}

export interface JudgedVerdict {
  label: JudgeLabel;
  /** Votes actually cast (1, or {@link JUDGE_BOUNDARY_VOTES} at the boundary). */
  votes: number;
}

/**
 * Judge one candidate with the boundary votes rule: majority-of-3 only when
 * the candidate's rerank score is within ±{@link JUDGE_BOUNDARY_MARGIN} of the
 * configured tauRerank, a single vote otherwise. Any vote failing to produce
 * a parseable label rejects the whole verdict (callers skip the candidate
 * rather than persist a partial majority).
 */
export async function judgeCandidateWithVotes(
  llm: InjectionJudgeLlm,
  judgeModel: string,
  queryText: string,
  factText: string,
  rerankScore: number | null,
  tauRerank: number | null,
  signal?: AbortSignal,
): Promise<JudgedVerdict> {
  const votes = votesRequired(rerankScore, tauRerank);
  const labels = await Promise.all(
    Array.from({ length: votes }, () =>
      judgeCandidate(llm, judgeModel, queryText, factText, signal),
    ),
  );
  return { label: resolveMajorityLabel(labels), votes };
}
