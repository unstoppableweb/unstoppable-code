export const MEMORY_JUDGE_RUBRIC_VERSION = 'v1-2026-08-05';

export type JudgeLabel = 'relevant' | 'tangential' | 'irrelevant';

export const JUDGE_QUERY_MAX_CHARS = 1200;
export const JUDGE_FACT_MAX_CHARS = 600;
export const JUDGE_BOUNDARY_MARGIN = 0.05;
export const JUDGE_BOUNDARY_VOTES = 3;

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

export function votesRequired(
  rerankScore: number | null,
  tauRerank: number | null,
): number {
  if (rerankScore === null || tauRerank === null) return 1;
  return Math.abs(rerankScore - tauRerank) <= JUDGE_BOUNDARY_MARGIN + 1e-9
    ? JUDGE_BOUNDARY_VOTES
    : 1;
}

const LABEL_LENIENCY: Record<JudgeLabel, number> = {
  irrelevant: 0,
  tangential: 1,
  relevant: 2,
};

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
  votes: number;
}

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
