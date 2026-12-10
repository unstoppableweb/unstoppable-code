// ---------------------------------------------------------------------------
// Which linked people an untagged post concerns (CAN-9803): the post's text
// against each person's interest profile, the derived terms their computer
// says they work on. Pure and channel-neutral; the weights and the cutoff are
// the protocol's (`SLACK_INTEREST_*`), the one place they are tuned.
//
// A term matches when its normalized form appears in the post's at word
// boundaries. A pull request number (`#12544`) also matches as `pr 12544` or
// `pull 12544`, so a pasted pull request link counts. Each distinct term
// counts once, at its kind's weight. A person whose matched terms sum to at
// least the cutoff is a candidate; candidates rank by that sum, highest
// first, and keep the profiles' order on a tie.
// ---------------------------------------------------------------------------

import {
  normalizeSlackInterestText,
  SLACK_INTEREST_CANDIDATE_MIN_SUM,
  SLACK_INTEREST_TERM_WEIGHTS,
  type SlackInterestTerm,
} from '@canopy/protocol/canopy-core';

/** The most of a post the match reads. */
export const INTEREST_MATCH_TEXT_MAX = 4_000;

/**
 * A normalized term shorter than this never matches: too common. A name or
 * a phrase needs 4 characters ("web" or "api" never counts); an identifier
 * such as `#42` needs 3.
 */
const MIN_TERM_LENGTH: Readonly<Record<SlackInterestTerm['kind'], number>> = {
  id: 3,
  name: 4,
  phrase: 4,
};

/** One term, ready to match: its keys and its weight. */
export interface PreparedInterestTerm {
  /** The normalized forms that count as the term, each padded with spaces. */
  readonly keys: readonly string[];
  /** Each key's first word, so most terms are ruled out without a search. */
  readonly firstWords: readonly string[];
  readonly weight: number;
}

/** A post, ready to match: its normalized text, padded, and its words. */
export interface PreparedPost {
  readonly padded: string;
  readonly words: ReadonlySet<string>;
}

export interface InterestCandidate<P> {
  readonly person: P;
  /** The matched terms' weights, summed. */
  readonly sum: number;
}

function firstWord(normalized: string): string {
  const space = normalized.indexOf(' ');
  return space < 0 ? normalized : normalized.slice(0, space);
}

/**
 * What an identifier looks like as the computer sends it: a pull request
 * number (`#12544`) or an issue identifier, an uppercase team key and a
 * number (`CAN-9803`), never an ordinary hyphenated word (`utf-8`).
 */
const IDENTIFIER = /^(?:#\d+|[A-Z][A-Z0-9]*-\d+)$/u;

/**
 * The kind a term counts as: its own, except that an `id` must look like an
 * identifier, or it counts as a phrase. The client names the kind, and an
 * ordinary word marked `id` would otherwise weigh 1.0 and match nearly
 * every post.
 */
function countedKind(
  kind: SlackInterestTerm['kind'],
  text: string,
): SlackInterestTerm['kind'] {
  return kind === 'id' && !IDENTIFIER.test(text.trim()) ? 'phrase' : kind;
}

/**
 * A profile's terms, ready to match: normalized, the too short dropped, and
 * each distinct normalized term once, at the highest weight it came with.
 */
export function prepareInterestTerms(
  terms: readonly SlackInterestTerm[],
): readonly PreparedInterestTerm[] {
  const byText = new Map<string, number>();
  for (const term of terms) {
    const normalized = normalizeSlackInterestText(term.text);
    const kind = countedKind(term.kind, term.text);
    if (normalized.length < MIN_TERM_LENGTH[kind]) continue;
    const weight = SLACK_INTEREST_TERM_WEIGHTS[kind];
    byText.set(normalized, Math.max(byText.get(normalized) ?? 0, weight));
  }
  return [...byText].map(([normalized, weight]) => {
    const forms = [normalized];
    const pullRequest = /^#(\d+)$/.exec(normalized)?.[1];
    if (pullRequest !== undefined) {
      forms.push(`pr ${pullRequest}`, `pull ${pullRequest}`);
    }
    return {
      keys: forms.map((form) => ` ${form} `),
      firstWords: forms.map(firstWord),
      weight,
    };
  });
}

/** A post's text, ready to match against any number of profiles. */
export function preparePost(text: string): PreparedPost {
  const normalized = normalizeSlackInterestText(
    Array.from(text).slice(0, INTEREST_MATCH_TEXT_MAX).join(''),
  );
  return {
    padded: ` ${normalized} `,
    words: new Set(normalized.split(' ')),
  };
}

/** The sum of the weights of a profile's terms the post contains. */
export function interestMatchSum(
  post: PreparedPost,
  terms: readonly PreparedInterestTerm[],
): number {
  let sum = 0;
  for (const term of terms) {
    const matched = term.keys.some(
      (key, index) =>
        post.words.has(term.firstWords[index] ?? '') &&
        post.padded.includes(key),
    );
    if (matched) sum += term.weight;
  }
  return sum;
}

/**
 * The people a post concerns: those whose matched terms sum to at least the
 * cutoff, highest sum first, at most `limit`. A tie keeps the profiles'
 * order.
 */
export function rankInterestCandidates<P>(
  post: PreparedPost,
  profiles: readonly {
    readonly person: P;
    readonly terms: readonly PreparedInterestTerm[];
  }[],
  limit: number,
): readonly InterestCandidate<P>[] {
  const candidates: InterestCandidate<P>[] = [];
  for (const profile of profiles) {
    const sum = interestMatchSum(post, profile.terms);
    // Floating-point sums of 0.3 steps: compare with a small tolerance.
    if (sum + 1e-9 >= SLACK_INTEREST_CANDIDATE_MIN_SUM) {
      candidates.push({ person: profile.person, sum });
    }
  }
  return candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => b.candidate.sum - a.candidate.sum || a.index - b.index)
    .slice(0, limit)
    .map(({ candidate }) => candidate);
}
