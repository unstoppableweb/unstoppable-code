import {
  AhoCorasickAutomaton,
  NONE,
  type PatternOccurrenceSink,
} from './aho-corasick';
import { HeldText } from './held-text';
import { AGENT_SECRET_REDACTION_MIN_LENGTH, isAgentSecretName } from './names';

export function agentSecretRedactionPlaceholder(name: string): string {
  return `[secret:${name}]`;
}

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

export type AgentSecretValues = Readonly<Record<string, string>>;

interface SecretForm {
  form: string;
  name: string;
}

interface MatchSpan {
  start: number;
  end: number;
  form: number;
  formEnd: number;
}

interface AnchorGroup {
  text: string;
  exactForm: number;
  longerForms: readonly number[];
}

interface GroupAutomaton {
  automaton: AhoCorasickAutomaton;
  anchorLength: number;
  afterAnchor: number;
  forms: readonly number[];
  texts: readonly string[];
}

interface GroupTracker {
  group: number;
  compiled: GroupAutomaton;
  state: number;
}

interface FormCandidate {
  start: number;
  form: number;
  text: string;
}

interface CompiledSecretValues {
  forms: readonly SecretForm[];
  carry: number;
  automaton: AhoCorasickAutomaton | null;
  anchors: readonly AnchorGroup[];
  groupAutomata: Map<number, GroupAutomaton | null>;
  builtUnits: number;
}

interface PendingMatch {
  start: number;
  end: number;
  name: string;
  open: boolean;
}

const OPEN_RAW_LIMIT = 64 * 1024;

const ANCHOR_LENGTH = 32;

const GROUP_AUTOMATON_BUDGET = 1024 * 1024;

const compiledValues = new WeakMap<SecretValueMatcher, CompiledSecretValues>();

export class SecretValueMatcher {
  readonly formCount: number;

  constructor(secrets: AgentSecretValues) {
    const compiled = compileSecretValues(secrets);
    compiledValues.set(this, compiled);
    this.formCount = compiled.forms.length;
  }
}

function compileSecretValues(secrets: AgentSecretValues): CompiledSecretValues {
  const byForm = new Map<string, string>();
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

export class SecretValueRedactor {
  private readonly values: CompiledSecretValues;
  private state = AhoCorasickAutomaton.START;
  private held = new HeldText();
  private spans: MatchSpan[] = [];
  private trackers: GroupTracker[] = [];
  private readonly trackedGroups = new Set<number>();
  private candidates: FormCandidate[] = [];
  private trackedTo = 0;
  private following: GroupAutomaton | null = null;
  private chunk = '';
  private chunkStart = 0;
  private openName: string | null = null;
  private openEnd = 0;
  private openRaw = '';
  private openRawOverflowed = false;
  private count = 0;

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

  get redactions(): number {
    return this.count;
  }

  get heldOverflowed(): boolean {
    return this.openName !== null && this.openRawOverflowed;
  }

  push(chunk: string): string {
    if (this.values.automaton === null) return chunk;
    this.scan(chunk, this.values.automaton);
    return this.drain(false);
  }

  occurrences(text: string): Array<[number, number]> {
    if (this.values.automaton === null) return [];
    this.takeHeld();
    const from = this.held.end;
    this.scan(text, this.values.automaton);
    const found = this.spans.map(({ start, end }): [number, number] => [
      start - from,
      end - from,
    ]);
    this.takeHeld();
    return found;
  }

  private scan(chunk: string, automaton: AhoCorasickAutomaton): void {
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
  }

  flush(): string {
    if (this.values.automaton === null) return '';
    return this.drain(true);
  }

  takeHeld(): string {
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

  redact(text: string): string {
    return this.push(text) + this.flush();
  }

  private drain(final: boolean): string {
    const held = this.held;
    const spans = this.spans;
    const safeEnd = final
      ? held.end
      : Math.max(held.start, held.end - this.values.carry);
    let output = '';
    let cursor = held.start;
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
          break;
        }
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

  private readonly foundAnchor = (anchor: number, end: number): void => {
    this.advanceTrackers(end);
    const group = this.values.anchors[anchor];
    if (group === undefined) return;
    const start = end - group.text.length;
    if (start < this.held.start) return;
    if (group.exactForm !== NONE) {
      this.addOccurrence(start, end, group.exactForm);
    }
    if (group.longerForms.length === 0 || this.trackedGroups.has(anchor)) {
      return;
    }
    const compiled = groupAutomaton(this.values, anchor, group);
    if (compiled === null) {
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

  private advanceTrackers(to: number): void {
    const trackers = this.trackers;
    let at = this.trackedTo;
    this.trackedTo = to;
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

  private readonly foundLonger: PatternOccurrenceSink = (pattern, end) => {
    const group = this.following;
    if (group === null) return;
    const start = end - (group.texts[pattern]?.length ?? 0);
    if (start >= this.held.start) {
      this.addOccurrence(start, end, group.forms[pattern] ?? 0);
    }
  };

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

  private release(position: number): void {
    this.held.release(position);
    const spans = this.spans;
    let released = 0;
    while ((spans[released]?.start ?? position) < position) released += 1;
    if (released > 0) spans.splice(0, released);
  }
}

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

function retreatFromSurrogateSplit(held: HeldText, index: number): number {
  if (index <= held.start || index >= held.end) return index;
  const before = held.charCodeAt(index - 1);
  const at = held.charCodeAt(index);
  const highBefore = before >= 0xd800 && before <= 0xdbff;
  const lowAt = at >= 0xdc00 && at <= 0xdfff;
  return highBefore && lowAt ? index - 1 : index;
}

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
