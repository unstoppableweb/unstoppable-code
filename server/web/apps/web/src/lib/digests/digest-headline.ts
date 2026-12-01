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
// Month names that cannot be confused with ordinary prose.
const UNAMBIGUOUS_MONTH_PATTERN =
  /\b(?:january|february|march|april|june|july|august|september|october|november|december|jan|feb|apr|jun|jul|aug|oct|nov)\b/i;
// `may` is also a modal verb, and `mar`/`sep`/`dec` collide with ordinary words
// and abbreviations (decimal, decrement, separator). Rejecting them bare made
// factual headlines like "users may now export drafts" look like dates, so they
// only count as months when an adjacent day or year number makes the date
// reading unambiguous.
const AMBIGUOUS_MONTH_PATTERN =
  /\b(?:may|mar|sept?|dec)\b\.?[\s,]*\d{1,4}\b|\b\d{1,2}(?:st|nd|rd|th)?[\s,]+(?:may|mar|sept?|dec)\b/i;
// A bare four-digit run is NOT a date. `CAN-1234` and `ECW-8728` both tripped
// an earlier `\d{4}` alternative, which threw away exactly the ticket-prefixed
// titles this repo produces most. Only four-digit runs inside the 1900-2099
// window count as years on their own — so a genuine quantity in that range
// ("2000 concurrent sessions") is still read as a year, deliberately, since
// distinguishing it from a year needs context this check does not have.
//
// Slash forms require three components or an explicit four-digit year. A bare
// `\d{1,4}/\d{1,2}` swallowed ordinary technical notation — `24/7 incident
// coverage`, `HTTP 3/2 negotiation`, `Support 4/5 of the new routes`,
// `Ratio 16/9 video export` — and because `safeFactText` applies the same
// policy, an affected title was removed from EVERY factual tier and the subject
// degraded to the metrics form. The residual hole is the reverse: a bare `M/D`
// such as `the 8/14 outage` no longer reads as a date. The ISO form, the month
// patterns, and the bare-year rule all still apply, so that was the better
// trade than rejecting every ratio.
const DATE_PATTERN =
  /\b(?:\d{4}-\d{1,2}(?:-\d{1,2})?|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}\/\d{1,2}(?:\/\d{1,2})?|(?:19|20)\d{2})\b/;
// Relative period references are report metadata restated as prose, so they are
// rejected in every direction (`last`/`past`/`previous`/`this`/`next`) rather
// than only the handful of present-tense forms.
const RELATIVE_DATE_PATTERN =
  /\b(?:today|yesterday|tomorrow|(?:this|last|past|previous|next|coming|prior)\s+(?:week|month|quarter|year|period|cycle|sprint))\b/i;
// Cadence adjectives really are report metadata wherever they appear. The bare
// nouns `report`/`period`/`digest`/`cycle` are NOT — they name ordinary work
// (`Crash reports gain automatic symbolication`, `Retention periods become
// configurable`), and blanket-rejecting them filtered concrete titles out of the
// candidate, topic, AND deterministic-fact tiers. They only count as metadata in
// a construction that actually refers to this report.
const REPORT_METADATA_PATTERNS = [
  /\b(?:daily|weekly|monthly|quarterly|yearly|annual)\b/i,
  /\bon[\s_\p{Pd}]?demand\b/iu,
  // `the` is deliberately absent: "The reports API gains pagination" is a
  // product noun phrase, while "this report" is genuinely self-referential.
  /\b(?:this|current|last|previous|next)\s+(?:digests?|reports?|periods?|cycles?)\b/i,
  // Only `reporting period` — a "reporting window" is as often a product
  // feature as report metadata, and rejecting it contradicted the rationale
  // that keeps "Retention periods become configurable".
  /\breporting\s+periods?\b/i,
  /\bwork\s+digests?\b/i,
  /\bdigests?\s+(?:emails?|subjects?|reports?|summar(?:y|ies))\b/i,
  // Self-reference: the headline talking ABOUT the report it heads. `for` is
  // excluded because "Reports for admins gain CSV export" is product work, and
  // only VERBS follow the noun here — `details` is a noun in "Report details
  // page gains filters".
  /^(?:(?:a|the)\s+)?(?:digests?|reports?)\s+(?:on|about|covering)\b/i,
  /\b(?:digests?|reports?)\s+(?:covers?|highlights?|summari[sz]es?|includes?)\b/i,
  /\bcadences?\b/i,
] as const;
// Ticket keys are provenance metadata, not headline content. `sanitizeHeadline`
// already strips conventional-commit prefixes; without this the numeric portion
// also collided with the date policy above.
//
// The separator is REQUIRED and the key must be upper-case. Accepting an
// optional separator matched any leading `Word-Digits` token, so `SHA-256
// hashing…` lost its subject and `GPT-5.6 model routing…` shipped as
// `.6 model routing…`. It also silently degraded the grounding corpus, since
// `safeCorpusFacts` runs the same `sanitizeHeadline`.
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
// Low-information words are excluded from BOTH sides of the grounding ratio.
// Counting auxiliaries and adverbs in the denominator made phrasing decide
// grounding: with the fact "Authentication hardening", the candidate
// "Authentication hardening is now complete" scored 2/5 and was rejected purely
// because `is` and `now` were treated as substantive claims.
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
  // Auxiliaries and copulas.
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
  // Determiners and pronouns.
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
  // Common adverbs and connectives.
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

// Token -> "is this token asserted under a negation?".
type PolarizedTokens = ReadonlyMap<string, boolean>;

interface GroundingFact {
  tokens: ReadonlySet<string>;
  completedWorkPoints: number;
  // Which corpus value this claim came from. `factSpan` counts distinct
  // sources, not segments — otherwise one verbose multi-sentence summary would
  // outrank a candidate genuinely supported by three separate pull requests.
  sourceIndex: number;
  // Polarity travels WITH the fact. A corpus-wide "does anything negate?"
  // boolean meant one unrelated "without downtime" anywhere in the period
  // re-opened the inversion hole for every candidate.
  negated: boolean;
}

function words(value: string): string[] {
  return value.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? [];
}

// Only stems that genuinely end in a sibilant take the `-es` plural. Matching a
// bare `s` before `es` also caught `cases`/`bases`/`sizes`, whose stems end in a
// silent `e`, and reduced them to `cas`/`bas`/`siz`.
const SIBILANT_PLURAL_PATTERN = /(?:x|z|ch|sh)es$/;
// Words whose trailing `s` is part of the stem. Stripping it turned `status`
// into `statu` (while `statuses` reduced to `status`) and, worse, collapsed
// `news` onto `new` so "news service" and "new service" falsely matched.
//
// This is an explicit list rather than a `(?:us|is|ias)$` pattern: that pattern
// also froze ordinary bare-`s` plurals whose stem ends in `i`/`u`, so
// `api`/`apis`, `kpi`/`kpis`, `uri`/`uris`, and `menu`/`menus` never met. Only
// `-ss` is safe to match by shape, since no English plural ends that way.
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
  // Single-`s` stems: without these, `lens`/`lenses`, `canvas`/`canvases`, and
  // `gas`/`gases` each reduced to two different stems and never met.
  'lens',
  'canvas',
  'gas',
  'bus',
  'plus',
  'atlas',
  'iris',
]);
// Plurals that LOOK sibilant but whose stem ends in a silent `e`. `sizes` ends
// in `zes`, so the sibilant rule reduced it to `siz` while the 4-letter
// singular `size` stayed whole (the silent-`e` pass starts at 5). Telling
// `sizes` from `boxes` needs a dictionary, so the handful that matter here are
// listed rather than guessed at.
const SIBILANT_LOOKALIKE_PLURALS = new Set([
  'sizes',
  'mazes',
  'aches',
  'gazes',
  'hazes',
]);
// `plan` is a first-class digest concept, so letting the silent-`e` pass fold
// `plane` onto it would let a "control plane" fact ground a headline about
// plans. This is the same collision class the `>= 5` bound prevents below it.
const SILENT_E_KEEP_WORDS = new Set(['plane']);

// `-sis` is safe to match by shape: no English plural ends that way, and it
// makes the whole family invariant instead of enumerating each singular, so
// `hypothesis`/`hypotheses` and `parenthesis`/`parentheses` converge alongside
// `thesis`/`theses`.
const INVARIANT_SIS_PATTERN = /sis$/;

function keepsTrailingS(value: string): boolean {
  return (
    INVARIANT_S_WORDS.has(value) ||
    INVARIANT_SS_PATTERN.test(value) ||
    INVARIANT_SIS_PATTERN.test(value)
  );
}
// `-ing`/`-ed` stripping leaves the doubled consonant behind (`running` ->
// `runn`, `shipped` -> `shipp`), so the inflected form never met its base.
// `s`/`l`/`f`/`z` are excluded because they double in ordinary base words
// (`pass`, `call`, `off`, `buzz`).
const DOUBLED_CONSONANT_PATTERN = /([bcdgkmnprt])\1$/;

// Stemming runs as three ordered passes rather than one if/else chain. The
// chain form let a word take only ONE branch, so `settings` stopped at
// `setting` while `setting` reduced to `sett`, and `releases` reached `releas`
// while `release` stayed whole — the singular and plural of the same word
// landed on different stems and never matched. Since grounding is a set
// intersection, that silently defeated the mechanism the whole module rests on.
function normalizeToken(token: string): string {
  let normalized = token.toLocaleLowerCase('en-US').replace(/[’']/g, '');

  // 1. Plural. The invariant check comes FIRST: `series` and `species` are
  //    caught by the `-ies` branch otherwise, which made their entries in
  //    `INVARIANT_S_WORDS` unreachable.
  if (keepsTrailingS(normalized)) {
    // Leave as-is.
  } else if (normalized.length > 5 && normalized.endsWith('yses')) {
    // Greek plurals: `analyses` -> `analysis`, matching the singular form.
    normalized = `${normalized.slice(0, -4)}ysis`;
  } else if (normalized.endsWith('theses')) {
    // `theses`/`hypotheses` otherwise reduce to `these`, which is a stop-word,
    // so the token vanished entirely. `axes`/`bases` are left alone: they are
    // genuinely ambiguous (`axe`/`axis`, `base`/`basis`) and the commoner
    // reading is the one the ordinary plural rule already produces.
    normalized = `${normalized.slice(0, -2)}is`;
  } else if (normalized.length > 5 && normalized.endsWith('ies')) {
    normalized = `${normalized.slice(0, -3)}y`;
  } else if (SIBILANT_LOOKALIKE_PLURALS.has(normalized)) {
    // Stem ends in a silent `e`, so take the ordinary plural: `sizes` -> `size`.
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
    // `-es` on a stem that keeps its own `s`: `passes` -> `pass`,
    // `statuses` -> `status`, `aliases` -> `alias`.
    normalized = normalized.slice(0, -2);
  } else if (normalized.length > 3 && normalized.endsWith('s')) {
    // Ordinary plural, including `cases` -> `case` and `apis` -> `api`.
    normalized = normalized.slice(0, -1);
  }

  // 2. Derivational, applied AFTER the plural strip so `settings` and
  //    `setting` converge instead of stopping one pass apart.
  if (normalized.length > 5 && normalized.endsWith('ing')) {
    normalized = normalized.slice(0, -3);
  } else if (normalized.length > 4 && normalized.endsWith('ed')) {
    normalized = normalized.slice(0, -2);
  }

  // 3. Collapse the consonant doubled before `-ing`/`-ed`, so `running` and
  //    `shipped` reduce to `run` and `ship` rather than `runn` and `shipp`.
  if (normalized.length > 3 && DOUBLED_CONSONANT_PATTERN.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }

  // 4. Silent trailing `e`, which reconciles the e-dropping verbs: `improve`
  //    survives step 2 whole while `improved` becomes `improv`, and `share`
  //    likewise meets `shared`.
  //
  //    The `>= 5` bound is load-bearing. Applying this to 4-letter words
  //    collided ordinary vocabulary with unrelated words — `note`/`not`
  //    (and `not` is a stop word, so "release notes" vanished entirely),
  //    `mode`/`mod`, `site`/`sit`, `rate`/`rat` — letting a candidate ground
  //    against a materially different fact. Plurals no longer need it:
  //    step 1 now reduces `cases` to `case`, not `cas`.
  //
  //    `SILENT_E_KEEP_WORDS` covers the same hazard one length up, where the
  //    bound alone cannot help: `plane` would fold onto `plan`.
  if (
    normalized.length >= 5 &&
    normalized.endsWith('e') &&
    !SILENT_E_KEEP_WORDS.has(normalized)
  ) {
    normalized = normalized.slice(0, -1);
  }

  return normalized;
}

// `STOP_WORDS` is written in surface form but the filter runs on NORMALIZED
// tokens, so entries the stemmer rewrites (`were` -> `wer`, `have` -> `hav`,
// `these` -> `thes`, `during` -> `dur`, …) would never match and would keep
// inflating the grounding denominator — the exact false negative the stop-word
// list exists to remove. Test the surface form as well as the stem.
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

// Negations are excluded from the grounding ratio as low-information, but they
// invert the claim. Without this guard the fact "Authentication required"
// grounded the candidate "Authentication is not required now" — the ratio saw
// two of three tokens match and never noticed the headline asserted the
// opposite. A candidate may only negate if the corpus does.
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
// `words()` keeps the apostrophe, so contractions arrive whole. Without this,
// `isn't` / `doesn't` / `won't` slipped past the guard entirely.
//
// The apostrophe is REQUIRED. Making it optional matched every word ending in
// `nt` — `deployment`, `component`, `account`, `event`, `payment`, `current` —
// which marked most real facts as negated and re-opened the very inversion hole
// this guard exists to close, while also rejecting grounded candidates on a
// spelling coincidence.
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

// A candidate is only "grounded" when most of what it asserts traces back to
// real work. Requiring a single shared token let a model keep one true word and
// invent the rest — "Authentication hardening" in the corpus was enough to
// admit "Authentication launches cryptocurrency payments" — so a fabricated
// outcome could become the stored heading and the email subject.
const MIN_GROUNDED_TOKEN_RATIO = 0.6;
// Coverage alone can still be satisfied by scavenging one token each from many
// unrelated facts. At least one fact must supply a real cluster of the
// candidate's tokens, so the headline reflects a coherent piece of work.
const MIN_COHERENT_FACT_TOKENS = 2;
// Scaling the requirement without a ceiling made long candidates structurally
// harder to ground than short ones, which rejected exactly the cross-item
// synthesis a digest headline wants ("Organization credit billing plus Slack
// run notifications ship" — 75% grounded, evenly split across two real facts).
const MAX_COHERENT_FACT_TOKENS = 3;

function isGrounded(
  tokens: PolarizedTokens,
  factTokens: FactTokensByPolarity,
  facts: readonly GroundingFact[],
): boolean {
  if (tokens.size === 0) return false;

  // Grounding is evaluated PER TOKEN against facts of the token's own polarity.
  // Splitting facts by claim moved negated material into its own fact but left
  // its tokens in a corpus-wide grounding set, so an affirmative candidate
  // could still satisfy the ratio using tokens that exist only under a
  // negation — "Plugin discovery ships without marketplace sync" grounded
  // "Plugin discovery ships marketplace sync", which asserts the opposite.
  let grounded = 0;
  for (const [token, negated] of tokens) {
    const matching = negated ? factTokens.negated : factTokens.affirmative;
    const opposite = negated ? factTokens.affirmative : factTokens.negated;
    if (matching.has(token)) {
      grounded += 1;
      continue;
    }
    // A token the corpus states ONLY under the opposite polarity is an
    // inversion, not merely an unsupported word. Refuse outright.
    if (opposite.has(token)) return false;
  }
  if (grounded === 0) return false;
  if (grounded / tokens.size < MIN_GROUNDED_TOKEN_RATIO) return false;

  // The candidate must be anchored in real work rather than assembled from one
  // token scavenged out of each of many unrelated facts. `safeCorpusFacts`
  // makes an entire plan or worktree summary a single fact, so a flat floor was
  // nearly free for verbose prose.
  //
  // A headline may legitimately name two outcomes, so the top TWO facts can
  // jointly satisfy the requirement — but each must contribute a real cluster,
  // which is what stops the scavenging case.
  const anchor = Math.min(MIN_COHERENT_FACT_TOKENS, tokens.size);
  const required = Math.min(
    tokens.size,
    MAX_COHERENT_FACT_TOKENS,
    Math.max(MIN_COHERENT_FACT_TOKENS, Math.ceil(tokens.size / 2)),
  );

  // A cluster only counts the tokens whose polarity matches the fact's, so a
  // fact cannot anchor a candidate through material it states the other way.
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

// Summaries are paragraphs, and ellipsizing one at 72 characters cut it
// mid-thought — "…for large attachment payloads. No…". Trimming to the first
// sentence produces a headline rather than a truncated paragraph, and this tier
// is where every rejected candidate lands, so its output quality matters.
// A terminator only counts when whitespace or end-of-string follows it, so the
// period in a version number is not a sentence break — `/^[^.!?]+/` truncated
// "GPT-5.6 model routing lands in the gateway" to "GPT-5".
//
// It also must not be the trailing period of an abbreviation: `U.S.` and `e.g.`
// both end in `letter + period + space`, which reduced "U.S. authentication
// rollout shipped" to the content-free "U.S".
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
  // Validate the sentence that will actually be EMITTED, before ellipsizing it.
  // Validating the whole paragraph instead threw away a perfectly good first
  // sentence whenever a later one mentioned a date — and this tier is the main
  // defense against a metrics-only subject. The ordering that matters is
  // validate-before-truncate: `ellipsizeHeadline` must never be able to cut a
  // noncompliant suffix away and leave an eligible-looking prefix. Injection
  // and control characters are handled separately by `sanitizeModelText`.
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

// Polarity has to be scoped to the claim it modifies, not to a whole blob of
// text. Plan and worktree summaries arrive as multi-sentence prose, and a
// single fact-level `negated` flag failed in BOTH directions:
//
//   - False reject: "Implemented streaming uploads for large attachment
//     payloads. No database migration was required." flagged the whole fact
//     negated, so it could no longer anchor its own affirmative candidate.
//   - False accept: "Authentication required for exports without passwords"
//     also flagged negated, which let the inverted candidate "Authentication is
//     not required for exports" match polarity and ground.
//
// Splitting on sentence terminators and on the connectives that introduce a
// separate claim gives each claim its own polarity, which fixes both. A
// conjunction or punctuation boundary only splits when its next claim starts
// with an explicit negator. A parenthetical is a boundary when it contains a
// negator anywhere before its closing parenthesis, so emphasis and connectives
// may precede it. The lookaheads keep the negator in the tail for `negates()`.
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

// The connective is consumed by the split, so a trailing "without passwords"
// segment would read as affirmative. Re-derive polarity from the original text
// for any segment that followed an EXCLUDING connective.
//
// `without` and `except` exclude their object, so the tail is negated.
// `but`/`however`/`although`/`though`/`whereas` merely contrast: "Desktop
// releases sped up but Windows lags" states two things, the second of which is
// its own affirmative claim, so those tails keep whatever polarity their own
// words give them.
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
      // One fact per claim, so polarity and cluster anchoring are both scoped
      // to the sentence that actually makes the claim. Single-sentence PR
      // titles — which are what carry `completedWorkPoints` — yield exactly one
      // segment, so impact ranking is unchanged for them.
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

// Tag each of a headline's tokens with the polarity of the claim it sits in,
// using the same segmentation the corpus uses so both sides are comparable.
function polarizedTokens(value: string): PolarizedTokens {
  const result = new Map<string, boolean>();
  for (const { text, negated } of segmentPolarities(value)) {
    for (const token of meaningfulTokens(text)) {
      // An affirmative occurrence wins: a word the headline also states
      // positively is not an inverted claim.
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
  // The word gate counts every word, including the ~90 stop-words. Once those
  // are excluded a 4-word candidate can carry a single meaningful token, which
  // is trivially 1/1 grounded — "Our users can do this and that now" is the
  // same filler class this selector exists to reject.
  if (tokens.size < MIN_CANDIDATE_TOKENS) return null;
  // The candidate is split by claim exactly like the corpus is, so a headline
  // that reproduces a fact verbatim matches it token for token. Tagging the
  // whole headline with one polarity instead meant "Migrate shards without
  // downtime for exports" could not ground against itself.
  return isGrounded(polarizedTokens(headline), factTokens, facts)
    ? { headline, tokens }
    : null;
}

function deterministicFactHeadline(
  rollup: DigestRollup,
  inventory: CompletedWorkInventory,
): string | null {
  // Every completed title is a fallback candidate, in impact order. Testing
  // only the top-ranked one meant a single rejected title (a ticket key, a
  // month name) skipped the entire completed-work inventory and dropped
  // straight to plans — discarding the best evidence the digest has.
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
    // Topic titles are model-authored too, so they get the same grounding AND
    // polarity bar as candidates. Omitting the polarity argument here let a
    // rejected inverted candidate degrade into the identical inverted topic one
    // tier down and ship as the stored heading and email subject.
    //
    // The token floor is lower than `MIN_CANDIDATE_TOKENS`: a topic is a terse
    // title ("Authentication hardening"), not a sentence padded with
    // stop-words, so 3 would reject legitimate ones. Two still blocks the
    // single-token topic that grounds trivially at 1/1.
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

// Returns the selection, not a bare string. Callers need to distinguish a real
// factual title from the metrics fallback, and the only way to do that from a
// string was to test for the `Completed ` prefix — which silently rewrote a
// genuine fact titled "Completed API migration" into "You completed API
// migration", changing a headline that was supposed to render verbatim.
export function generateDeterministicDigestHeadline(
  rollup: DigestRollup,
  // Callers with an inventory already in hand avoid recomputing impact points.
  // Standalone deterministic generation uses the same identity-free builder
  // as the narrative path.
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
