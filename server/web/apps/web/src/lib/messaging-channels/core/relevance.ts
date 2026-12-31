import {
  SLACK_INTEREST_RELEVANCE_MIN_SCORE,
  SLACK_INTEREST_TRIAGE_MAX,
} from '@canopy/protocol/canopy-core/core/slack/interest-profile';

export const RELEVANCE_WINDOW_MS = 15_000;

export interface RelevanceCandidate<P> {
  readonly person: P;
  readonly sum: number;
}

export type RelevanceAsk = () => Promise<number | null>;

export interface RelevanceCompetitionDeps<P> {
  reach(person: P): Promise<RelevanceAsk | null>;
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  readonly windowMs?: number;
}

export interface RelevanceAnswer {
  readonly rank: number;
  readonly sum: number;
  readonly score: number;
  readonly arrival: number;
}

export interface RelevanceOutcome<P> {
  readonly winner: RelevanceCandidate<P> | null;
  readonly contacted: number;
  readonly answered: number;
  readonly latencyMs: number;
}

export function pickRelevanceWinner(
  answers: readonly RelevanceAnswer[],
): RelevanceAnswer | null {
  let best: RelevanceAnswer | null = null;
  for (const answer of answers) {
    if (answer.score < SLACK_INTEREST_RELEVANCE_MIN_SCORE) continue;
    if (
      best === null ||
      answer.score > best.score ||
      (answer.score === best.score && answer.sum > best.sum) ||
      (answer.score === best.score &&
        answer.sum === best.sum &&
        answer.arrival < best.arrival)
    ) {
      best = answer;
    }
  }
  return best;
}

function isScore(value: number | null): value is number {
  return (
    value !== null && Number.isInteger(value) && value >= 0 && value <= 100
  );
}

export async function runRelevanceCompetition<P>(
  candidates: readonly RelevanceCandidate<P>[],
  deps: RelevanceCompetitionDeps<P>,
): Promise<RelevanceOutcome<P>> {
  const startedAt = deps.now();
  const deadline = startedAt + (deps.windowMs ?? RELEVANCE_WINDOW_MS);
  let closed = false;
  const ended = new AbortController();
  const timer = deps
    .sleep(Math.max(0, deadline - deps.now()), ended.signal)
    .then(() => {
      closed = true;
    });

  type Place =
    | { readonly kind: 'resolving' }
    | { readonly kind: 'unreachable' }
    | { readonly kind: 'reachable'; readonly ask: RelevanceAsk }
    | { readonly kind: 'asked' };
  const places: Place[] = candidates.map(() => ({ kind: 'resolving' }));
  const answers: RelevanceAnswer[] = [];
  let arrival = 0;
  let contacted = 0;
  let pendingAsks = 0;
  let settle: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const settleIfDecided = (): void => {
    if (pendingAsks > 0) return;
    let placesLeft = SLACK_INTEREST_TRIAGE_MAX;
    for (const place of places) {
      if (placesLeft === 0) break;
      if (place.kind === 'resolving') return;
      if (place.kind !== 'unreachable') placesLeft -= 1;
    }
    settle();
  };

  const ask = (rank: number, call: RelevanceAsk): void => {
    contacted += 1;
    pendingAsks += 1;
    void call()
      .then(
        (score) => {
          const candidate = candidates[rank];
          if (closed || !isScore(score) || candidate === undefined) return;
          answers.push({ rank, sum: candidate.sum, score, arrival: arrival++ });
        },
        () => undefined,
      )
      .finally(() => {
        pendingAsks -= 1;
        settleIfDecided();
      });
  };

  const advance = (): void => {
    if (closed) return;
    let placesLeft = SLACK_INTEREST_TRIAGE_MAX;
    for (const [rank, place] of places.entries()) {
      if (placesLeft === 0) return;
      switch (place.kind) {
        case 'unreachable':
          break;
        case 'resolving':
        case 'asked':
          placesLeft -= 1;
          break;
        case 'reachable':
          places[rank] = { kind: 'asked' };
          placesLeft -= 1;
          ask(rank, place.ask);
          break;
      }
    }
  };

  for (const [rank, candidate] of candidates.entries()) {
    void deps
      .reach(candidate.person)
      .catch((): RelevanceAsk | null => null)
      .then((call) => {
        places[rank] =
          call === null
            ? { kind: 'unreachable' }
            : { kind: 'reachable', ask: call };
        advance();
        settleIfDecided();
      });
  }
  settleIfDecided();

  await Promise.race([done, timer]);
  closed = true;
  ended.abort();

  const best = pickRelevanceWinner(answers);
  return {
    winner: best === null ? null : (candidates[best.rank] ?? null),
    contacted,
    answered: answers.length,
    latencyMs: deps.now() - startedAt,
  };
}
