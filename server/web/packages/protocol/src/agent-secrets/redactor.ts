import {
  AhoCorasickAutomaton,
  NONE,
  type PatternOccurrenceSink,
} from './aho-corasick';
import { HeldText } from './held-text';
import { AGENT_SECRET_REDACTION_MIN_LENGTH, isAgentSecretName } from './names';

/*
 * Output redaction for agent secret requests. RunWithSecrets and
 * WriteSecretsFile results, and the storage backstops for chats that hold
 * secrets, pass through this before anything reaches the model, a
 * transcript or a log. Agentic Core implements the same rules for cloud
 * chats, so the rules here are a cross-repository contract:
 *
 * - every held value of at least 4 characters is active;
 * - each value is matched raw and as its base64 (standard and URL-safe,
 *   with and without padding), percent-encoded, lower- and upper-case hex
 *   and JSON-escaped forms, the encodings taken over its UTF-8 bytes;
 * - each match becomes `[secret:NAME]`;
 * - where matches overlap, the leftmost wins, the longest of those starting
 *   there names it, and every overlapping occurrence is covered by the same
 *   replacement, so no part of a value is left behind;
 * - a stream keeps a carry of (longest form - 1) characters between chunks,
 *   so a value split across chunks is still caught, and flushes at the end.
 *
 * Encoded forms are matched where they start at the encoding's own
 * boundary: a value base64-encoded inside a longer string at an offset that
 * is not a multiple of three bytes produces different characters and is
 * not caught. That is the documented limit of value-based redaction.
 *
 * This is distinct from the pipeline executor's `SecretValueRedactor`
 * (`execution-engine`), which masks pipeline secrets with `***` and also
 * handles process byte streams and JSON records. Both merge overlaps the way
 * `extendMatchToFurthestOverlap` (`../value-redaction`) defines.
 *
 * Occurrences are found as text arrives, not by searching the buffer again
 * on every chunk: one automaton reads each pushed code unit once and finds
 * every form's first ANCHOR_LENGTH units (the whole form when shorter).
 * Once an anchor shared by longer forms is found, a second automaton over
 * just those forms follows the text that arrives after it, until no start
 * holding the whole anchor remains. The first automaton stays small however
 * long the values are, so building a redactor stays cheap, and each
 * group's automaton is built only when its anchor first appears. Forms
 * sharing an anchor, such as keys of one type, are followed in one pass
 * whatever their number. Occurrences merge
 * into the spans they overlap as they are found, so a dense run of them
 * costs one span, not one record each.
 */

/** The text that replaces a matched secret value. */
export function agentSecretRedactionPlaceholder(name: string): string {
  return `[secret:${name}]`;
}

/**
 * Every form of `value` the redactor matches, longest first. Empty when the
 * value is too short to redact.
 */
export function agentSecretValueForms(value: string): string[] {
  if (value.length < AGENT_SECRET_REDACTION_MIN_LENGTH) return [];
  const forms = new Set<string>([value]);
  const escapedOnce = JSON.stringify(value).slice(1, -1);
  forms.add(escapedOnce);
  forms.add(JSON.stringify(escapedOnce).slice(1, -1));
  const bytes = new TextEncoder().encode(value);
  const base64 = encodeBase64(bytes);
  const unpadded = base64.replace(/=+$/, '');
  forms.add(base64);
  forms.add(unpadded);
  forms.add(base64.replace(/\+/g, '-').replace(/\//g, '_'));
  forms.add(unpadded.replace(/\+/g, '-').replace(/\//g, '_'));
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  forms.add(hex);
  forms.add(hex.toUpperCase());
  const percent = percentEncode(value);
  if (percent !== null) {
    forms.add(percent);
    forms.add(
      percent.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase()),
    );
  }
  return Array.from(forms).sort(compareForms);
}

/** The secrets a redactor matches: secret name to value. */
export type AgentSecretValues = Readonly<Record<string, string>>;

interface SecretForm {
  form: string;
  name: string;
}

/**
 * Occurrences that overlap one another, in stream positions, kept as the
 * one span they cover: the match they become, named by the longest form at
 * its start. Shorter forms at that start, and occurrences inside the span,
 * change neither its name nor how far it reaches.
 */
interface MatchSpan {
  start: number;
  end: number;
  /** The longest form starting at `start`, and where it ends. */
  form: number;
  formEnd: number;
}

/** The forms starting with one anchor. */
interface AnchorGroup {
  text: string;
  /** The form the anchor is in full, or NONE. */
  exactForm: number;
  /** The forms longer than the anchor. */
  longerForms: readonly number[];
}

/** The forms longer than one anchor, matched together once it appears. */
interface GroupAutomaton {
  automaton: AhoCorasickAutomaton;
  anchorLength: number;
  /** The automaton's state after reading the anchor. */
  afterAnchor: number;
  /** The form, and its text, each of the automaton's patterns is. */
  forms: readonly number[];
  texts: readonly string[];
}

/**
 * Follows an anchor group's forms through the text after the anchor was
 * found, so overlapping starts of them share one pass over the text.
 */
interface GroupTracker {
  group: number;
  compiled: GroupAutomaton;
  state: number;
}

/**
 * A longer form of a group over the automaton budget, whose anchor was
 * found: compared with the text as it arrives, a code unit at a time.
 */
interface FormCandidate {
  start: number;
  form: number;
  text: string;
}

/** What a {@link SecretValueMatcher} compiles its values into. */
interface CompiledSecretValues {
  forms: readonly SecretForm[];
  /** The longest form's length - 1: what a stream holds back. */
  carry: number;
  /** Null when no value is long enough to match. */
  automaton: AhoCorasickAutomaton | null;
  /** What each anchor the automaton finds stands for. */
  anchors: readonly AnchorGroup[];
  /**
   * Each anchor group's automaton, built when its anchor first appears,
   * or null for a group whose forms did not fit GROUP_AUTOMATON_BUDGET.
   */
  groupAutomata: Map<number, GroupAutomaton | null>;
  /** The code units of every group automaton built so far. */
  builtUnits: number;
}

interface PendingMatch {
  start: number;
  end: number;
  name: string;
  /** True for a match that began in text already released. */
  open: boolean;
}

/** The most raw text of one open match a redactor keeps for `takeHeld`. */
const OPEN_RAW_LIMIT = 64 * 1024;

/** How much of each form the automaton reads; the rest is compared. */
const ANCHOR_LENGTH = 32;

/**
 * The most form code units a matcher builds group automata over, in all:
 * they are kept with the matcher, about 22 bytes per unit. A group that
 * would go past it is followed by comparing its forms instead, which keeps
 * nothing beyond the forms themselves.
 */
const GROUP_AUTOMATON_BUDGET = 1024 * 1024;

const compiledValues = new WeakMap<SecretValueMatcher, CompiledSecretValues>();

/**
 * A set of secret values compiled for redaction: their forms, the automaton
 * that finds their anchors and, built the first time each anchor appears,
 * the automaton for the longer forms sharing it. None of it changes once
 * built, so redactors over the same values can share one matcher, each
 * keeping its own stream state: a caller that redacts many short-lived
 * streams over the same values compiles them once.
 */
export class SecretValueMatcher {
  /** How many distinct forms of the values are matched. */
  readonly formCount: number;

  /**
   * @param secrets secret name to value. Names must be valid secret names;
   *   values shorter than 4 characters are not matched.
   */
  constructor(secrets: AgentSecretValues) {
    const compiled = compileSecretValues(secrets);
    compiledValues.set(this, compiled);
    this.formCount = compiled.forms.length;
  }
}

function compileSecretValues(secrets: AgentSecretValues): CompiledSecretValues {
  const byForm = new Map<string, string>();
  // Sorted names, so two secrets sharing a value always resolve alike.
  for (const name of Object.keys(secrets).sort()) {
    if (!isAgentSecretName(name)) {
      throw new TypeError('Secret names must match the secret name pattern.');
    }
    for (const form of agentSecretValueForms(secrets[name] ?? '')) {
      if (!byForm.has(form)) byForm.set(form, name);
    }
  }
  const forms = Array.from(byForm, ([form, name]) => ({ form, name })).sort(
    (left, right) => compareForms(left.form, right.form),
  );
  const anchors = new Map<
    string,
    { text: string; exactForm: number; longerForms: number[] }
  >();
  forms.forEach(({ form }, index) => {
    const text = form.slice(0, ANCHOR_LENGTH);
    let group = anchors.get(text);
    if (group === undefined) {
      group = { text, exactForm: NONE, longerForms: [] };
      anchors.set(text, group);
    }
    // Forms are distinct, so at most one of them is the anchor in full.
    if (form.length === text.length) group.exactForm = index;
    else group.longerForms.push(index);
  });
  return {
    forms,
    carry: Math.max(0, (forms[0]?.form.length ?? 0) - 1),
    automaton:
      anchors.size === 0
        ? null
        : new AhoCorasickAutomaton(Array.from(anchors.keys())),
    anchors: Array.from(anchors.values()),
    groupAutomata: new Map(),
    builtUnits: 0,
  };
}

/**
 * The automaton for an anchor group's longer forms, built once, or null
 * when it does not fit the budget; either answer is kept, so a group over
 * the budget is not tried again.
 */
function groupAutomaton(
  compiled: CompiledSecretValues,
  index: number,
  group: AnchorGroup,
): GroupAutomaton | null {
  const cached = compiled.groupAutomata.get(index);
  if (cached !== undefined) return cached;
  const forms = group.longerForms;
  const texts = forms.map((form) => compiled.forms[form]?.form ?? '');
  let units = 0;
  for (const text of texts) units += text.length;
  if (compiled.builtUnits + units > GROUP_AUTOMATON_BUDGET) {
    compiled.groupAutomata.set(index, null);
    return null;
  }
  compiled.builtUnits += units;
  const automaton = new AhoCorasickAutomaton(texts);
  const built: GroupAutomaton = {
    automaton,
    anchorLength: group.text.length,
    afterAnchor: automaton.walk(group.text),
    forms,
    texts,
  };
  compiled.groupAutomata.set(index, built);
  return built;
}

/**
 * Streaming redactor for agent secret values. Feed output through
 * {@link push} as it arrives and call {@link flush} at the end of the
 * stream; {@link redactions} counts the replacements made so far.
 *
 * Memory stays bounded by the carry plus one chunk: once a match is known
 * to start, the confirmed part of it is dropped and only the fact that a
 * match is open is kept, since it becomes one placeholder whatever its
 * length.
 */
export class SecretValueRedactor {
  private readonly values: CompiledSecretValues;
  private state = AhoCorasickAutomaton.START;
  /** Text pushed and not yet released, in stream positions. */
  private held = new HeldText();
  /**
   * The occurrences that lie wholly in the held text, merged where they
   * overlap: disjoint spans sorted by start. Occurrences are found in order
   * of where they end, so a new one can only overlap the last spans, and a
   * run of overlapping occurrences stays one span however long it grows.
   */
  private spans: MatchSpan[] = [];
  /**
   * The active trackers, one per anchor group. They read the text
   * together, so the occurrences they find, like the automaton's, come in
   * order of where they end.
   */
  private trackers: GroupTracker[] = [];
  private readonly trackedGroups = new Set<number>();
  /** Longer forms of over-budget groups, compared as their text arrives. */
  private candidates: FormCandidate[] = [];
  /** Where every active tracker has read up to. */
  private trackedTo = 0;
  /** The group automaton the trackers are reading for, while they read. */
  private following: GroupAutomaton | null = null;
  /** The chunk being pushed, and where it starts in the stream. */
  private chunk = '';
  private chunkStart = 0;
  /** The name of a match that began in text already released. */
  private openName: string | null = null;
  /** Where that open match's confirmed span ends. */
  private openEnd = 0;
  /**
   * The raw text of the open match before the held text: neither released nor
   * held, owed as its placeholder. Kept up to OPEN_RAW_LIMIT characters, for
   * {@link takeHeld}; past that (a long self-overlapping run) only the fact
   * that it overflowed is kept.
   */
  private openRaw = '';
  private openRawOverflowed = false;
  private count = 0;

  /**
   * @param source secret name to value, or a matcher compiled from them to
   *   share between redactors. Names must be valid secret names; values
   *   shorter than 4 characters are not matched.
   */
  constructor(source: AgentSecretValues | SecretValueMatcher) {
    const matcher =
      source instanceof SecretValueMatcher
        ? source
        : new SecretValueMatcher(source);
    const values = compiledValues.get(matcher);
    if (values === undefined) {
      throw new TypeError('A secret value matcher must be built by its class.');
    }
    this.values = values;
  }

  /** Replacements made so far. */
  get redactions(): number {
    return this.count;
  }

  /**
   * True when an open match outgrew OPEN_RAW_LIMIT: {@link takeHeld} can
   * then give back only its placeholder, not the text a new value might
   * overlap, so a caller handing off to another redactor must withhold what
   * follows instead.
   */
  get heldOverflowed(): boolean {
    return this.openName !== null && this.openRawOverflowed;
  }

  /** Redacts `chunk`, returning what is safe to release now. */
  push(chunk: string): string {
    const { automaton } = this.values;
    if (automaton === null) return chunk;
    this.chunk = chunk;
    this.chunkStart = this.held.end;
    this.held.append(chunk);
    this.state = automaton.scan(
      chunk,
      this.state,
      this.chunkStart,
      this.foundAnchor,
    );
    this.advanceTrackers(this.held.end);
    this.chunk = '';
    return this.drain(false);
  }

  /** Releases everything held back, redacted. The redactor can be reused. */
  flush(): string {
    if (this.values.automaton === null) return '';
    return this.drain(true);
  }

  /**
   * Takes back everything pushed but not yet released, as it was pushed and
   * unredacted (an open match's whole text included), and resets, so
   * another redactor can carry on from it when the values change
   * mid-stream.
   */
  takeHeld(): string {
    // An open match too long to keep can't be matched again: it goes as its
    // placeholder alone, rather than in part (see heldOverflowed).
    const text = this.openRawOverflowed
      ? agentSecretRedactionPlaceholder(this.openName ?? 'SECRET')
      : this.openRaw + this.held.slice(this.held.start, this.held.end);
    this.held.clear();
    this.spans = [];
    this.trackers = [];
    this.trackedGroups.clear();
    this.candidates = [];
    this.state = AhoCorasickAutomaton.START;
    this.openRaw = '';
    this.openRawOverflowed = false;
    this.openName = null;
    return text;
  }

  /** Redacts a whole text in one call, continuing the redaction count. */
  redact(text: string): string {
    return this.push(text) + this.flush();
  }

  private drain(final: boolean): string {
    const held = this.held;
    const spans = this.spans;
    // An occurrence that has not fully arrived can only start at or after
    // `safeEnd`: one starting earlier would already end in the held text.
    const safeEnd = final
      ? held.end
      : Math.max(held.start, held.end - this.values.carry);
    let output = '';
    let cursor = held.start;
    // The first span not yet made into a match: every earlier one starts
    // before `cursor`.
    let next = 0;
    let pending: PendingMatch | null = null;
    if (this.openName !== null) {
      const merged = mergeOverlaps(spans, 0, this.openEnd);
      next = merged.next;
      pending = {
        start: held.start,
        end: merged.end,
        name: this.openName,
        open: true,
      };
      this.openName = null;
    }
    for (;;) {
      if (pending === null) {
        // The leftmost match at or after `cursor`, named by the longest
        // form starting there, merged with every occurrence it overlaps.
        const seed = spans[next];
        if (seed === undefined) break;
        const merged = mergeOverlaps(spans, next, seed.end);
        next = merged.next;
        pending = {
          start: seed.start,
          end: merged.end,
          name: this.values.forms[seed.form]?.name ?? '',
          open: false,
        };
      }
      if (!final && pending.end > safeEnd) {
        if (!pending.open && pending.start >= safeEnd) {
          // A longer form starting here, or an earlier occurrence starting
          // in the carry, may not have fully arrived: decide it later.
          break;
        }
        // The match starts in released text, so every form starting there
        // has arrived and its name is final; only its end can still grow.
        // Keep the unconfirmed window and remember that a match is open.
        output += held.slice(cursor, pending.start);
        const keepFrom = Math.max(pending.start, safeEnd);
        const openRaw =
          (pending.open ? this.openRaw : '') +
          held.slice(pending.start, keepFrom);
        if (!pending.open) this.openRawOverflowed = false;
        if (openRaw.length > OPEN_RAW_LIMIT) {
          this.openRawOverflowed = true;
          this.openRaw = '';
        } else if (!this.openRawOverflowed) this.openRaw = openRaw;
        this.release(keepFrom);
        this.openName = pending.name;
        this.openEnd = pending.end;
        return output;
      }
      output +=
        held.slice(cursor, pending.start) +
        agentSecretRedactionPlaceholder(pending.name);
      if (pending.open) {
        this.openRaw = '';
        this.openRawOverflowed = false;
      }
      this.count += 1;
      cursor = pending.end;
      pending = null;
    }
    const releaseEnd = final
      ? held.end
      : Math.max(cursor, retreatFromSurrogateSplit(held, safeEnd));
    output += held.slice(cursor, releaseEnd);
    this.release(releaseEnd);
    return output;
  }

  /**
   * Notes the forms starting with an anchor that ends at `end`. One that
   * starts before the held text began in text already released or handed
   * back, which a search of the held text would not find, so it is dropped.
   */
  private readonly foundAnchor = (anchor: number, end: number): void => {
    // Bring the trackers up to here first, so occurrences keep arriving in
    // order of where they end.
    this.advanceTrackers(end);
    const group = this.values.anchors[anchor];
    if (group === undefined) return;
    // Every form sharing an anchor starts where the anchor does.
    const start = end - group.text.length;
    if (start < this.held.start) return;
    if (group.exactForm !== NONE) {
      this.addOccurrence(start, end, group.exactForm);
    }
    // An active tracker, read up to here, still holds this start: it
    // stands for at least the anchor this start has matched.
    if (group.longerForms.length === 0 || this.trackedGroups.has(anchor)) {
      return;
    }
    const compiled = groupAutomaton(this.values, anchor, group);
    if (compiled === null) {
      // Each start is compared on its own; a group this large is rare
      // enough that keeping no automaton for it is the better trade.
      for (const form of group.longerForms) {
        const text = this.values.forms[form]?.form ?? '';
        this.candidates.push({ start, form, text });
      }
      return;
    }
    this.trackedGroups.add(anchor);
    this.trackers.push({
      group: anchor,
      compiled,
      state: compiled.afterAnchor,
    });
  };

  /**
   * Reads the pushed chunk from where the trackers stopped up to `to`, all
   * trackers a code unit at a time, noting each whole occurrence of their
   * forms. Once the text read no longer ends with a group's anchor or more
   * of one of its forms, no start found so far can still become an
   * occurrence, and any later one sets off the first automaton again, so
   * that tracker stops.
   */
  private advanceTrackers(to: number): void {
    const trackers = this.trackers;
    let at = this.trackedTo;
    this.trackedTo = to;
    // Usually one group is being followed: read it on its own.
    const only = trackers.length === 1 ? trackers[0] : undefined;
    if (only !== undefined && this.candidates.length === 0) {
      if (!this.follow(only, at, to)) {
        trackers.length = 0;
        this.trackedGroups.delete(only.group);
      }
      return;
    }
    for (
      ;
      at < to && (trackers.length > 0 || this.candidates.length > 0);
      at += 1
    ) {
      let kept = 0;
      for (const tracker of trackers) {
        if (this.follow(tracker, at, at + 1)) {
          trackers[kept] = tracker;
          kept += 1;
        } else {
          this.trackedGroups.delete(tracker.group);
        }
      }
      if (kept < trackers.length) trackers.length = kept;
      if (this.candidates.length > 0) this.compareCandidates(at);
    }
  }

  /**
   * Compares every candidate with the code unit at `at`, noting each one
   * whose form it completes and dropping it, and any that differs.
   */
  private compareCandidates(at: number): void {
    const candidates = this.candidates;
    const code = this.chunk.charCodeAt(at - this.chunkStart);
    let kept = 0;
    for (const candidate of candidates) {
      const { start, text } = candidate;
      if (text.charCodeAt(at - start) !== code) continue;
      if (at + 1 - start === text.length) {
        if (start >= this.held.start) {
          this.addOccurrence(start, at + 1, candidate.form);
        }
        continue;
      }
      candidates[kept] = candidate;
      kept += 1;
    }
    if (kept < candidates.length) candidates.length = kept;
  }

  /** Reads the pushed chunk from `from` to `to` for one tracker. */
  private follow(tracker: GroupTracker, from: number, to: number): boolean {
    const { automaton, anchorLength } = tracker.compiled;
    this.following = tracker.compiled;
    const state = automaton.follow(
      this.chunk,
      from - this.chunkStart,
      to - this.chunkStart,
      tracker.state,
      this.chunkStart,
      anchorLength,
      this.foundLonger,
    );
    this.following = null;
    if (state === NONE) return false;
    tracker.state = state;
    return true;
  }

  /** Notes a longer form a tracker found, ending at `end`. */
  private readonly foundLonger: PatternOccurrenceSink = (pattern, end) => {
    const group = this.following;
    if (group === null) return;
    const start = end - (group.texts[pattern]?.length ?? 0);
    if (start >= this.held.start) {
      this.addOccurrence(start, end, group.forms[pattern] ?? 0);
    }
  };

  /**
   * Adds an occurrence, which ends no earlier than any found before it.
   * Every span starting after it then ends inside it, so it overlaps them
   * all, and of the spans starting at or before it only the last can reach
   * past its start: it merges with spans taken off the end of the list.
   */
  private addOccurrence(start: number, end: number, form: number): void {
    const spans = this.spans;
    const merged: MatchSpan = { start, end, form, formEnd: end };
    for (
      let last = spans[spans.length - 1];
      last !== undefined && last.end > start;
      last = spans[spans.length - 1]
    ) {
      spans.pop();
      if (last.end > merged.end) merged.end = last.end;
      if (
        last.start < merged.start ||
        (last.start === merged.start && last.formEnd > merged.formEnd)
      ) {
        merged.start = last.start;
        merged.form = last.form;
        merged.formEnd = last.formEnd;
      }
    }
    spans.push(merged);
  }

  /**
   * Releases the held text before `position`, and the spans starting
   * there. A span reaching past `position` only does so as part of an open
   * match, whose end already covers it.
   */
  private release(position: number): void {
    this.held.release(position);
    const spans = this.spans;
    let released = 0;
    while ((spans[released]?.start ?? position) < position) released += 1;
    if (released > 0) spans.splice(0, released);
  }
}

/**
 * Extends a match ending at `end` over every span from index `from` that
 * starts before its end, as far as they reach: the span
 * `extendMatchToFurthestOverlap` produces, where an occurrence starting
 * exactly at the end does not overlap. Spans are sorted by start, so one
 * pass reaches the furthest overlap. Returns the end and the index of the
 * first span left out.
 */
function mergeOverlaps(
  spans: readonly MatchSpan[],
  from: number,
  end: number,
): { end: number; next: number } {
  let reach = end;
  let index = from;
  for (
    let span = spans[index];
    span !== undefined && span.start < reach;
    span = spans[index]
  ) {
    if (span.end > reach) reach = span.end;
    index += 1;
  }
  return { end: reach, next: index };
}

/**
 * Redacts every held secret value in `text` in one call.
 */
export function redactAgentSecretValues(
  text: string,
  secrets: AgentSecretValues,
): { text: string; redactions: number } {
  const redactor = new SecretValueRedactor(secrets);
  const redacted = redactor.redact(text);
  return { text: redacted, redactions: redactor.redactions };
}

function compareForms(left: string, right: string): number {
  if (left.length !== right.length) return right.length - left.length;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Moves a cut back by one unit rather than split a surrogate pair. */
function retreatFromSurrogateSplit(held: HeldText, index: number): number {
  if (index <= held.start || index >= held.end) return index;
  const before = held.charCodeAt(index - 1);
  const at = held.charCodeAt(index);
  const highBefore = before >= 0xd800 && before <= 0xdbff;
  const lowAt = at >= 0xdc00 && at <= 0xdfff;
  return highBefore && lowAt ? index - 1 : index;
}

/** `encodeURIComponent`, or null for text with a lone surrogate. */
function percentEncode(value: string): string | null {
  try {
    return encodeURIComponent(value);
  } catch {
    return null;
  }
}

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeBase64(bytes: Uint8Array): string {
  let output = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0;
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    const triple = (first << 16) | ((second ?? 0) << 8) | (third ?? 0);
    output += BASE64_ALPHABET[(triple >> 18) & 63];
    output += BASE64_ALPHABET[(triple >> 12) & 63];
    output += second === undefined ? '=' : BASE64_ALPHABET[(triple >> 6) & 63];
    output += third === undefined ? '=' : BASE64_ALPHABET[triple & 63];
  }
  return output;
}
