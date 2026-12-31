import {
  normalizeSlackInterestText,
  SLACK_INTEREST_CANDIDATE_MIN_SUM,
  SLACK_INTEREST_TERM_WEIGHTS,
  type SlackInterestTerm,
} from '@canopy/protocol/canopy-core';

export const INTEREST_MATCH_TEXT_MAX = 4_000;

const MIN_TERM_LENGTH: Readonly<Record<SlackInterestTerm['kind'], number>> = {
  id: 3,
  name: 4,
  phrase: 4,
};

export interface PreparedInterestTerm {
  readonly keys: readonly string[];
  readonly firstWords: readonly string[];
  readonly weight: number;
}

export interface PreparedPost {
  readonly padded: string;
  readonly words: ReadonlySet<string>;
}

export interface InterestCandidate<P> {
  readonly person: P;
  readonly sum: number;
}

function firstWord(normalized: string): string {
  const space = normalized.indexOf(' ');
  return space < 0 ? normalized : normalized.slice(0, space);
}

const IDENTIFIER = /^(?:#\d+|[A-Z][A-Z0-9]*-\d+)$/u;

function countedKind(
  kind: SlackInterestTerm['kind'],
  text: string,
): SlackInterestTerm['kind'] {
  return kind === 'id' && !IDENTIFIER.test(text.trim()) ? 'phrase' : kind;
}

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

export function preparePost(text: string): PreparedPost {
  const normalized = normalizeSlackInterestText(
    Array.from(text).slice(0, INTEREST_MATCH_TEXT_MAX).join(''),
  );
  return {
    padded: ` ${normalized} `,
    words: new Set(normalized.split(' ')),
  };
}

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
