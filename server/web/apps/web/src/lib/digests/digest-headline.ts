import type { DigestRollup } from './digest-rollup';
import {
  buildCompletedWorkInventory,
  type CompletedTopic,
  type CompletedWorkInventory,
} from './completed-work';
import { selectHighImpactTopic } from './high-impact';
import { sanitizeModelText } from './model-text';

export interface DigestHeadlineSelectionInput {
  candidates: readonly string[];
  rollup: DigestRollup;
  inventory: CompletedWorkInventory;
  topics: readonly CompletedTopic[];
}

export interface DigestHeadlineSelection {
  headline: string;
  source: 'model-candidate' | 'model-topic' | 'deterministic-fact' | 'metrics';
}

const MAX_HEADLINE_LENGTH = 72;
const MIN_CANDIDATE_WORDS = 4;
const MAX_CANDIDATE_WORDS = 12;
const MIN_CANDIDATE_TOKENS = 3;
const MIN_TOPIC_TOKENS = 2;
const UNAMBIGUOUS_MONTH_PATTERN =
  /\b(?:january|february|march|april|june|july|august|september|october|november|december|jan|feb|apr|jun|jul|aug|oct|nov)\b/i;
const AMBIGUOUS_MONTH_PATTERN =
  /\b(?:may|mar|sept?|dec)\b\.?[\s,]*\d{1,4}\b|\b\d{1,2}(?:st|nd|rd|th)?[\s,]+(?:may|mar|sept?|dec)\b/i;
const DATE_PATTERN =
  /\b(?:\d{4}-\d{1,2}(?:-\d{1,2})?|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}\/\d{1,2}(?:\/\d{1,2})?|(?:19|20)\d{2})\b/;
const RELATIVE_DATE_PATTERN =
  /\b(?:today|yesterday|tomorrow|(?:this|last|past|previous|next|coming|prior)\s+(?:week|month|quarter|year|period|cycle|sprint))\b/i;
const REPORT_METADATA_PATTERNS = [
  /\b(?:daily|weekly|monthly|quarterly|yearly|annual)\b/i,
  /\bon[\s_\p{Pd}]?demand\b/iu,
  /\b(?:this|current|last|previous|next)\s+(?:digests?|reports?|periods?|cycles?)\b/i,
  /\breporting\s+periods?\b/i,
  /\bwork\s+digests?\b/i,
  /\bdigests?\s+(?:emails?|subjects?|reports?|summar(?:y|ies))\b/i,
  /^(?:(?:a|the)\s+)?(?:digests?|reports?)\s+(?:on|about|covering)\b/i,
  /\b(?:digests?|reports?)\s+(?:covers?|highlights?|summari[sz]es?|includes?)\b/i,
  /\bcadences?\b/i,
] as const;
const TICKET_PREFIX_PATTERN = /^[A-Z][A-Z0-9]{1,9}-\d+\s*[:–—]\s*/;
const GENERIC_LANGUAGE_PATTERNS = [
  /\bproductive\s+week\b/i,
  /\bfocused\s+(?:week|period)\b/i,
  /\bsteady\s+progress\b/i,
  /\bbusy\s+period\b/i,
  /\bstrong\s+progress\b/i,
  /\bwork\s+across\s+projects\b/i,
  /\bprogress\s+and\s+improvements\b/i,
] as const;
const CONVENTIONAL_COMMIT_PREFIX =
  /^(?:feat|fix|docs|chore|refactor|perf|test|build|ci|style|revert)(?:\([^)]*\))?!?:\s*/i;
const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'as',
  'at',
  'by',
  'for',
  'from',
  'in',
  'into',
  'of',
  'on',
  'or',
  'the',
  'to',
  'with',
  'across',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'has',
  'have',
  'had',
  'do',
  'does',
  'did',
  'will',
  'would',
  'can',
  'could',
  'may',
  'might',
  'should',
  'must',
  'it',
  'its',
  'this',
  'that',
  'these',
  'those',
  'we',
  'our',
  'you',
  'your',
  'they',
  'their',
  'all',
  'any',
  'both',
  'each',
  'some',
  'such',
  'other',
  'now',
  'then',
  'also',
  'again',
  'still',
  'just',
  'only',
  'very',
  'more',
  'most',
  'not',
  'no',
  'but',
  'so',
  'than',
  'when',
  'while',
  'after',
  'before',
  'during',
  'via',
  'per',
  'up',
  'out',
  'over',
  'under',
  'down',
]);

interface FactTokensByPolarity {
  affirmative: ReadonlySet<string>;
  negated: ReadonlySet<string>;
}

type PolarizedTokens = ReadonlyMap<string, boolean>;

interface GroundingFact {
  tokens: ReadonlySet<string>;
  completedWorkPoints: number;
  sourceIndex: number;
  negated: boolean;
}

function words(value: string): string[] {
  return value.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? [];
}

const SIBILANT_PLURAL_PATTERN = /(?:x|z|ch|sh)es$/;
const INVARIANT_SS_PATTERN = /ss$/;
const INVARIANT_S_WORDS = new Set([
  'news',
  'series',
  'species',
  'status',
  'focus',
  'bonus',
  'corpus',
  'census',
  'campus',
  'virus',
  'basis',
  'axis',
  'alias',
  'bias',
  'analysis',
  'thesis',
  'lens',
  'canvas',
  'gas',
  'bus',
  'plus',
  'atlas',
  'iris',
]);
const SIBILANT_LOOKALIKE_PLURALS = new Set([
  'sizes',
  'mazes',
  'aches',
  'gazes',
  'hazes',
]);
const SILENT_E_KEEP_WORDS = new Set(['plane']);

const INVARIANT_SIS_PATTERN = /sis$/;

function keepsTrailingS(value: string): boolean {
  return (
    INVARIANT_S_WORDS.has(value) ||
    INVARIANT_SS_PATTERN.test(value) ||
    INVARIANT_SIS_PATTERN.test(value)
  );
}
const DOUBLED_CONSONANT_PATTERN = /([bcdgkmnprt])\1$/;

function normalizeToken(token: string): string {
  let normalized = token.toLocaleLowerCase('en-US').replace(/[’']/g, '');

  if (keepsTrailingS(normalized)) {
  } else if (normalized.length > 5 && normalized.endsWith('yses')) {
    normalized = `${normalized.slice(0, -4)}ysis`;
  } else if (normalized.endsWith('theses')) {
    normalized = `${normalized.slice(0, -2)}is`;
  } else if (normalized.length > 5 && normalized.endsWith('ies')) {
    normalized = `${normalized.slice(0, -3)}y`;
  } else if (SIBILANT_LOOKALIKE_PLURALS.has(normalized)) {
    normalized = normalized.slice(0, -1);
  } else if (
    normalized.length > 4 &&
    SIBILANT_PLURAL_PATTERN.test(normalized)
  ) {
    normalized = normalized.slice(0, -2);
  } else if (
    normalized.length > 4 &&
    normalized.endsWith('es') &&
    keepsTrailingS(normalized.slice(0, -2))
  ) {
    normalized = normalized.slice(0, -2);
  } else if (normalized.length > 3 && normalized.endsWith('s')) {
    normalized = normalized.slice(0, -1);
  }

  if (normalized.length > 5 && normalized.endsWith('ing')) {
    normalized = normalized.slice(0, -3);
  } else if (normalized.length > 4 && normalized.endsWith('ed')) {
    normalized = normalized.slice(0, -2);
  }

  if (normalized.length > 3 && DOUBLED_CONSONANT_PATTERN.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }

  if (
    normalized.length >= 5 &&
    normalized.endsWith('e') &&
    !SILENT_E_KEEP_WORDS.has(normalized)
  ) {
    normalized = normalized.slice(0, -1);
  }

  return normalized;
}

function isStopWord(raw: string, normalized: string): boolean {
  return STOP_WORDS.has(raw) || STOP_WORDS.has(normalized);
}

function meaningfulTokens(value: string): Set<string> {
  const collected = new Set<string>();
  for (const word of words(value)) {
    const raw = word.toLocaleLowerCase('en-US').replace(/[’']/g, '');
    const normalized = normalizeToken(word);
    if (normalized.length > 1 && !isStopWord(raw, normalized)) {
      collected.add(normalized);
    }
  }
  return collected;
}

const NEGATION_WORDS = new Set([
  'not',
  'no',
  'never',
  'none',
  'without',
  'cannot',
  'nor',
  'neither',
]);
const CONTRACTED_NEGATION_PATTERN = /n[’']t$/;

function negates(value: string): boolean {
  return words(value).some((word) => {
    const lowered = word.toLocaleLowerCase('en-US');
    return (
      NEGATION_WORDS.has(lowered) || CONTRACTED_NEGATION_PATTERN.test(lowered)
    );
  });
}

function overlapCount(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): number {
  let count = 0;
  for (const token of left) {
    if (right.has(token)) count += 1;
  }
  return count;
}

function sanitizeHeadline(value: string): string {
  return sanitizeModelText(value)
    .replace(CONVENTIONAL_COMMIT_PREFIX, '')
    .replace(TICKET_PREFIX_PATTERN, '')
    .trim();
}

const MIN_GROUNDED_TOKEN_RATIO = 0.6;
const MIN_COHERENT_FACT_TOKENS = 2;
const MAX_COHERENT_FACT_TOKENS = 3;

function isGrounded(
  tokens: PolarizedTokens,
  factTokens: FactTokensByPolarity,
  facts: readonly GroundingFact[],
): boolean {
  if (tokens.size === 0) return false;

  let grounded = 0;
  for (const [token, negated] of tokens) {
    const matching = negated ? factTokens.negated : factTokens.affirmative;
    const opposite = negated ? factTokens.affirmative : factTokens.negated;
    if (matching.has(token)) {
      grounded += 1;
      continue;
    }
    if (opposite.has(token)) return false;
  }
  if (grounded === 0) return false;
  if (grounded / tokens.size < MIN_GROUNDED_TOKEN_RATIO) return false;

  const anchor = Math.min(MIN_COHERENT_FACT_TOKENS, tokens.size);
  const required = Math.min(
    tokens.size,
    MAX_COHERENT_FACT_TOKENS,
    Math.max(MIN_COHERENT_FACT_TOKENS, Math.ceil(tokens.size / 2)),
  );

  const clusters = facts
    .map((fact) => ({
      shared: [...tokens]
        .filter(([token, negated]) => negated === fact.negated)
        .map(([token]) => token)
        .filter((token) => fact.tokens.has(token)),
    }))
    .filter((cluster) => cluster.shared.length >= anchor)
    .sort((left, right) => right.shared.length - left.shared.length);
  if (clusters.length === 0) return false;

  const joined = new Set([
    ...clusters[0].shared,
    ...(clusters[1]?.shared ?? []),
  ]);
  return joined.size >= required;
}

function ellipsizeHeadline(value: string): string {
  if (value.length <= MAX_HEADLINE_LENGTH) return value;
  const bounded = value.slice(0, MAX_HEADLINE_LENGTH - 1);
  const lastWhitespace = bounded.lastIndexOf(' ');
  const prefix =
    lastWhitespace >= Math.floor(MAX_HEADLINE_LENGTH / 2)
      ? bounded.slice(0, lastWhitespace)
      : bounded;
  return `${prefix.trimEnd()}…`;
}

function mentionsMonth(value: string): boolean {
  return (
    UNAMBIGUOUS_MONTH_PATTERN.test(value) || AMBIGUOUS_MONTH_PATTERN.test(value)
  );
}

function passesContentSafety(value: string): boolean {
  return (
    value.length > 0 &&
    !mentionsMonth(value) &&
    !DATE_PATTERN.test(value) &&
    !RELATIVE_DATE_PATTERN.test(value) &&
    !REPORT_METADATA_PATTERNS.some((pattern) => pattern.test(value)) &&
    !GENERIC_LANGUAGE_PATTERNS.some((pattern) => pattern.test(value))
  );
}

function passesContentPolicy(value: string): boolean {
  return value.length <= MAX_HEADLINE_LENGTH && passesContentSafety(value);
}

const ABBREVIATION_TAIL_PATTERN =
  /\.[A-Za-z]$|(?:^|[\s(])[A-Za-z]$|\b(?:etc|vs|approx|est|fig|dept|inc|ltd|corp|jr|sr|mr|mrs|ms|dr|st|no)$/i;

function firstSentence(value: string): string {
  const terminator = /[.!?](?:\s|$)/g;
  let match = terminator.exec(value);
  while (match !== null) {
    const preceding = value.slice(0, match.index);
    if (
      preceding.trim().length > 0 &&
      !ABBREVIATION_TAIL_PATTERN.test(preceding)
    ) {
      return preceding.trim();
    }
    match = terminator.exec(value);
  }
  return value;
}

function safeFactText(value: string): string | null {
  const sanitized = sanitizeHeadline(value);
  const sentence = firstSentence(sanitized);
  if (!passesContentSafety(sentence)) return null;
  if (meaningfulTokens(sentence).size === 0) return null;
  return ellipsizeHeadline(sentence);
}

function safeModelTopicText(value: string): string | null {
  const headline = sanitizeHeadline(value);
  if (!passesContentPolicy(headline)) return null;
  if (meaningfulTokens(headline).size === 0) return null;
  return headline;
}

const EXPLICIT_NEGATOR_START_PATTERN = String.raw`(?:(?:not|no|never|none|without|cannot|nor|neither)\b|[\p{L}\p{N}]+n[’']t\b)`;
const FACT_SEGMENT_SEPARATOR = new RegExp(
  String.raw`[.!?;]+\s+|\s+(?:without|but|however|although|though|except|whereas)\s+|(?:\s+and\s+|[,\p{Pd}:]\s*)(?=${EXPLICIT_NEGATOR_START_PATTERN})|\s+\(\s*(?=[^)]*${EXPLICIT_NEGATOR_START_PATTERN})`,
  'iu',
);

function factSegments(value: string): string[] {
  return value
    .split(FACT_SEGMENT_SEPARATOR)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

const EXCLUDING_CONNECTIVE_PATTERN = /\b(?:without|except)\s*$/i;
function segmentPolarities(value: string): Array<{
  text: string;
  negated: boolean;
}> {
  const segments = factSegments(value);
  const results: Array<{ text: string; negated: boolean }> = [];
  let cursor = 0;
  for (const segment of segments) {
    const index = value.indexOf(segment, cursor);
    const preceding = index > 0 ? value.slice(0, index) : '';
    cursor = index >= 0 ? index + segment.length : cursor;
    const introducedByNegation = EXCLUDING_CONNECTIVE_PATTERN.test(preceding);
    results.push({
      text: segment,
      negated: introducedByNegation || negates(segment),
    });
  }
  return results;
}

function corpusValues(
  rollup: DigestRollup,
  inventory: CompletedWorkInventory,
): Array<{ text: string; completedWorkPoints: number }> {
  return [
    ...inventory.items.map((item) => ({
      text: item.title,
      completedWorkPoints: item.points,
    })),
    ...rollup.qualitative.plans.flatMap((plan) => [
      { text: plan.title, completedWorkPoints: 0 },
      ...(plan.summary ? [{ text: plan.summary, completedWorkPoints: 0 }] : []),
    ]),
    ...rollup.qualitative.worktrees.flatMap((worktree) =>
      worktree.summary
        ? [{ text: worktree.summary, completedWorkPoints: 0 }]
        : [],
    ),
    ...rollup.qualitative.worktreeSummaries.map((summary) => ({
      text: summary.summary,
      completedWorkPoints: 0,
    })),
    ...rollup.qualitative.pullRequests.map((pullRequest) => ({
      text: pullRequest.title,
      completedWorkPoints: 0,
    })),
    ...rollup.metrics.pipelines.flatMap((pipeline) =>
      pipeline.pipelineName
        ? [{ text: pipeline.pipelineName, completedWorkPoints: 0 }]
        : [],
    ),
  ];
}

function safeCorpusFacts(
  rollup: DigestRollup,
  inventory: CompletedWorkInventory,
): GroundingFact[] {
  return corpusValues(rollup, inventory).flatMap(
    ({ text, completedWorkPoints }, sourceIndex) => {
      const sanitized = sanitizeHeadline(text);
      return segmentPolarities(sanitized).flatMap(
        ({ text: segment, negated }) => {
          const tokens = meaningfulTokens(segment);
          return tokens.size > 0
            ? [{ tokens, completedWorkPoints, negated, sourceIndex }]
            : [];
        },
      );
    },
  );
}

function factTokensByPolarity(
  facts: readonly GroundingFact[],
): FactTokensByPolarity {
  const affirmative = new Set<string>();
  const negated = new Set<string>();
  for (const fact of facts) {
    const target = fact.negated ? negated : affirmative;
    for (const token of fact.tokens) target.add(token);
  }
  return { affirmative, negated };
}

function polarizedTokens(value: string): PolarizedTokens {
  const result = new Map<string, boolean>();
  for (const { text, negated } of segmentPolarities(value)) {
    for (const token of meaningfulTokens(text)) {
      if (!result.has(token) || result.get(token) === true) {
        result.set(token, negated);
      }
    }
  }
  return result;
}

function candidateHeadline(
  value: string,
  factTokens: FactTokensByPolarity,
  facts: readonly GroundingFact[],
): { headline: string; tokens: ReadonlySet<string> } | null {
  const headline = sanitizeHeadline(value);
  const wordCount = words(headline).length;
  if (
    !passesContentPolicy(headline) ||
    wordCount < MIN_CANDIDATE_WORDS ||
    wordCount > MAX_CANDIDATE_WORDS
  ) {
    return null;
  }
  const tokens = meaningfulTokens(headline);
  if (tokens.size < MIN_CANDIDATE_TOKENS) return null;
  return isGrounded(polarizedTokens(headline), factTokens, facts)
    ? { headline, tokens }
    : null;
}

function deterministicFactHeadline(
  rollup: DigestRollup,
  inventory: CompletedWorkInventory,
): string | null {
  const completedTitles = [...inventory.items]
    .sort(
      (left, right) => right.points - left.points || left.index - right.index,
    )
    .map((item) => item.title);
  const implementedPlans = rollup.qualitative.plans
    .filter((plan) => plan.implemented)
    .map((plan) => plan.title);
  const otherPlans = rollup.qualitative.plans
    .filter((plan) => !plan.implemented)
    .map((plan) => plan.title);
  const worktreeSummaries = [
    ...rollup.qualitative.worktrees.flatMap((worktree) =>
      worktree.summary ? [worktree.summary] : [],
    ),
    ...rollup.qualitative.worktreeSummaries.map((summary) => summary.summary),
  ];
  const qualitativePullRequests = rollup.qualitative.pullRequests.map(
    (pullRequest) => pullRequest.title,
  );
  const pipelineNames = rollup.metrics.pipelines.flatMap((pipeline) =>
    pipeline.pipelineName ? [pipeline.pipelineName] : [],
  );
  for (const value of [
    ...completedTitles,
    ...implementedPlans,
    ...otherPlans,
    ...worktreeSummaries,
    ...qualitativePullRequests,
    ...pipelineNames,
  ]) {
    const headline = safeFactText(value);
    if (headline !== null) return headline;
  }
  return null;
}

function metricsHeadline(rollup: DigestRollup): string {
  return `Completed ${rollup.metrics.mergedPullRequestCount.toLocaleString('en-US')} pull requests across ${rollup.metrics.worktreeCount.toLocaleString('en-US')} worktrees`;
}

export function selectDigestHeadline(
  input: DigestHeadlineSelectionInput,
): DigestHeadlineSelection {
  const facts = safeCorpusFacts(input.rollup, input.inventory);
  const factTokens = factTokensByPolarity(facts);
  const highImpact = selectHighImpactTopic(input.inventory, input.topics);
  const highImpactTokens = meaningfulTokens(
    highImpact
      ? [
          highImpact.topic.title,
          highImpact.topic.blurb,
          ...highImpact.items.map((item) => item.title),
        ].join(' ')
      : '',
  );
  const rankedCandidates = input.candidates.flatMap((value, index) => {
    const candidate = candidateHeadline(value, factTokens, facts);
    if (candidate === null) return [];
    const overlappingFacts = facts.filter(
      (fact) => overlapCount(candidate.tokens, fact.tokens) > 0,
    );
    const weightedImpact = overlappingFacts.reduce(
      (total, fact) =>
        total +
        fact.completedWorkPoints * overlapCount(candidate.tokens, fact.tokens),
      0,
    );
    return [
      {
        ...candidate,
        index,
        highImpactOverlap:
          overlapCount(candidate.tokens, highImpactTokens) > 0 ? 1 : 0,
        factSpan: new Set(overlappingFacts.map((fact) => fact.sourceIndex))
          .size,
        weightedImpact,
        distinctOverlap: new Set(
          overlappingFacts.flatMap((fact) =>
            [...candidate.tokens].filter((token) => fact.tokens.has(token)),
          ),
        ).size,
      },
    ];
  });
  rankedCandidates.sort((left, right) => {
    if (right.highImpactOverlap !== left.highImpactOverlap)
      return right.highImpactOverlap - left.highImpactOverlap;
    if (right.weightedImpact !== left.weightedImpact)
      return right.weightedImpact - left.weightedImpact;
    if (right.factSpan !== left.factSpan) return right.factSpan - left.factSpan;
    if (right.distinctOverlap !== left.distinctOverlap)
      return right.distinctOverlap - left.distinctOverlap;
    return left.index - right.index;
  });
  if (rankedCandidates[0]) {
    return {
      headline: rankedCandidates[0].headline,
      source: 'model-candidate',
    };
  }

  const orderedTopics = [
    ...(highImpact ? [highImpact.topic] : []),
    ...input.topics.filter((topic) => topic !== highImpact?.topic),
  ];
  for (const topic of orderedTopics) {
    const headline = safeModelTopicText(topic.title);
    if (headline === null) continue;
    const topicTokens = meaningfulTokens(headline);
    if (
      topicTokens.size >= MIN_TOPIC_TOKENS &&
      isGrounded(polarizedTokens(headline), factTokens, facts)
    ) {
      return { headline, source: 'model-topic' };
    }
  }

  const factual = deterministicFactHeadline(input.rollup, input.inventory);
  if (factual !== null)
    return { headline: factual, source: 'deterministic-fact' };
  return { headline: metricsHeadline(input.rollup), source: 'metrics' };
}

export function generateDeterministicDigestHeadline(
  rollup: DigestRollup,
  inventory: CompletedWorkInventory = buildCompletedWorkInventory({
    mergedPullRequests: rollup.metrics.mergedPullRequests,
    coworkDeliveryEntries: rollup.metrics.coworkDeliveryEntries ?? [],
  }),
): DigestHeadlineSelection {
  const factual = deterministicFactHeadline(rollup, inventory);
  if (factual !== null)
    return { headline: factual, source: 'deterministic-fact' };
  return { headline: metricsHeadline(rollup), source: 'metrics' };
}
