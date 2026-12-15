// ---------------------------------------------------------------------------
// Whose agent answers a post several linked people's work matches (CAN-9803).
// After the ack, the dispatch worker asks the computers of the best-matched
// candidates how relevant the post is to their owner, and gives the reply to
// one of them, or to nobody.
//
// - Candidates come ranked by their match sum. All are resolved to their
//   computers at once; one that can't be asked (no usable link, a refused
//   connection, offline) is skipped. A candidate is asked as soon as it is
//   reachable and is sure to be among the first `SLACK_INTEREST_TRIAGE_MAX`
//   reachable ones in rank order: every better-ranked candidate still being
//   resolved holds a place, so a slow resolve delays only the candidates
//   below it, and at most `SLACK_INTEREST_TRIAGE_MAX` are asked.
// - Each answers a score from 0 to 100, or none. A score below
//   `SLACK_INTEREST_RELEVANCE_MIN_SCORE` means "don't reply".
// - The highest score wins; a tie goes to the higher match sum, then to the
//   first answer. Answers after the window are ignored.
// - The caller checks that nobody answered in the thread meanwhile before it
//   gives the winner the message.
//
// Pure policy over injected calls; logs nothing (the caller logs counts and
// timings only).
// ---------------------------------------------------------------------------

import {
  SLACK_INTEREST_RELEVANCE_MIN_SCORE,
  SLACK_INTEREST_TRIAGE_MAX,
} from '@canopy/protocol/canopy-core/core/slack/interest-profile';

/** How long the worker waits for relevance scores, reaching included. */
export const RELEVANCE_WINDOW_MS = 15_000;

export interface RelevanceCandidate<P> {
  readonly person: P;
  /** The person's match sum, which breaks a tie in scores. */
  readonly sum: number;
}

/** One computer's relevance check; null when it can't score. */
export type RelevanceAsk = () => Promise<number | null>;

export interface RelevanceCompetitionDeps<P> {
  /**
   * The candidate's computer's relevance check, or null when it can't be
   * asked: no usable link, a refused connection, or offline. Never rejects.
   */
  reach(person: P): Promise<RelevanceAsk | null>;
  now(): number;
  /** Resolves after `ms`, or at once when `signal` fires. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  readonly windowMs?: number;
}

export interface RelevanceAnswer {
  /** The candidate's place in the ranked list. */
  readonly rank: number;
  readonly sum: number;
  readonly score: number;
  /** The order the answers arrived in. */
  readonly arrival: number;
}

export interface RelevanceOutcome<P> {
  readonly winner: RelevanceCandidate<P> | null;
  /** Computers asked. */
  readonly contacted: number;
  /** Computers that answered a score within the window. */
  readonly answered: number;
  /** From the start of the competition to its end. */
  readonly latencyMs: number;
}

/**
 * The answer that wins, or null when none reaches the cutoff: the highest
 * score, then the higher match sum, then the first to arrive.
 */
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

/**
 * Asks the best-matched candidates' computers, within the window, and picks
 * the winner. Never rejects: a reach or an ask that fails counts as no
 * answer.
 */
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
  /**
   * Settles once the outcome can't change: every ask has answered and no
   * candidate still resolving could take one of the first few places. A
   * resolve below them holds nothing.
   */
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

  /** Asks every reachable candidate sure to be within the first few. */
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
