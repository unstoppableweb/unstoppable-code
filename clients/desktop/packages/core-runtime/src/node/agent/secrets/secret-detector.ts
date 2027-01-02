import { Buffer } from 'node:buffer';
import {
  AGENT_SECRET_REDACTION_MIN_LENGTH,
  agentSecretValueForms,
} from '@canopy/protocol/agent-secrets';
import { MergedSecretRedactor } from './merged-redactor';

export class SecretDetector {
  private readonly groups: Array<Record<string, string>> = [];
  private readonly redactor: MergedSecretRedactor;
  readonly forms: readonly string[];
  private readonly longestForm: number;

  constructor(groups: ReadonlyArray<Readonly<Record<string, string>>>) {
    for (const group of groups)
      for (const [name, value] of Object.entries(group))
        for (const piece of valuePieces(value))
          addPiece(this.groups, name, piece);
    const forms = new Set<string>();
    for (const group of this.groups)
      for (const piece of Object.values(group))
        for (const form of agentSecretValueForms(piece)) forms.add(form);
    this.forms = [...forms];
    this.longestForm = this.forms.reduce(
      (longest, form) => Math.max(longest, form.length),
      0,
    );
    this.redactor = new MergedSecretRedactor(this.groups);
  }

  redact(text: string): string {
    if (!this.holdsJoined(text)) return this.redactor.redact(text);
    let [redacted, at] = ['', 0];
    for (const [start, end, names] of this.hiddenRuns(text)) {
      redacted += this.redactor.redact(text.slice(at, start)) + names;
      at = Math.max(at, end);
    }
    return redacted + this.redactor.redact(text.slice(at));
  }

  private *hiddenRuns(text: string): Generator<[number, number, string]> {
    let open: [number, number, string] | undefined;
    for (const [start, end] of this.heldRuns(text)) {
      const run = text.slice(start, end);
      const joined = this.redactor.redact(joinWrapped(run));
      if (shownLength(joined) >= shownLength(this.redactor.redact(run)))
        continue;
      const [from, right] = this.widened(text, start, end);
      const escape = escapeStart(text, from);
      const left = escape >= 0 ? escape : from;
      const span = text.slice(left, right);
      const names = placeholders(
        this.redactor.redact(span) + this.redactor.redact(joinWrapped(span)),
      );
      if (open && left <= open[1])
        open = [
          Math.min(open[0], left),
          Math.max(open[1], right),
          placeholders(open[2] + names),
        ];
      else {
        if (open) yield open;
        open = [left, right, names];
      }
    }
    if (open) yield open;
  }

  widened(text: string, start: number, end: number): [number, number] {
    for (let [from, to] = [-1, -1]; from !== start || to !== end;) {
      [from, to] = [start, end];
      for (const edge of new Set([from, to]))
        for (const [left, right] of this.occurrences(text, edge))
          if (left < edge && right > edge)
            [start, end] = [Math.min(start, left), Math.max(end, right)];
    }
    return [start, end];
  }

  heldRanges(text: string, cut: boolean): Array<[number, number]> {
    const cutStart = cut ? cutValueStart(text, this) : text.length;
    const found: Array<[number, number]> =
      cutStart < text.length ? [[cutStart, text.length]] : [];
    for (const range of this.redactor.occurrences(text)) found.push(range);
    if (this.holdsJoined(text))
      for (const [start, end] of this.heldRuns(text))
        for (const range of this.joinedOccurrences(text.slice(start, end)))
          found.push([start + range[0], start + range[1]]);
    found.sort(([left], [right]) => left - right);
    const merged: Array<[number, number]> = [];
    for (const [start, end] of found) {
      const last = merged[merged.length - 1];
      if (last && start < last[1]) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    return merged;
  }

  private *joinedOccurrences(text: string): Generator<[number, number]> {
    const lines: Array<{ joinedStart: number; removed: number }> = [];
    let [joined, from] = ['', 0];
    for (const match of text.matchAll(LINE_BREAK)) {
      lines.push({ joinedStart: joined.length, removed: from - joined.length });
      joined += text.slice(from, match.index);
      from = match.index + match[0].length;
    }
    lines.push({ joinedStart: joined.length, removed: from - joined.length });
    joined += text.slice(from);
    let line = 0;
    const inText = (at: number): number => {
      while ((lines[line + 1]?.joinedStart ?? Infinity) <= at) line += 1;
      return at + (lines[line]?.removed ?? 0);
    };
    for (const [start, end] of this.redactor.occurrences(joined))
      yield [inText(start), inText(end - 1) + 1];
  }

  private *occurrences(text: string, at: number): Generator<[number, number]> {
    const reach = 5 * this.longestForm;
    const [near, far] = [
      Math.max(0, at - reach),
      Math.min(text.length, at + reach),
    ];
    const index: number[] = [];
    const breaks = new RegExp(LINE_BREAK);
    breaks.lastIndex = near;
    for (let i = near; i < far;) {
      const match = breaks.exec(text);
      const stop = Math.min(far, match?.index ?? far);
      while (i < stop) index.push(i++);
      if (!match || match.index >= far) break;
      i = match.index + match[0].length;
    }
    const joined = index.map((i) => text[i] ?? '').join('');
    const printed = text.slice(near, far);
    for (const form of this.forms) {
      for (
        let i = printed.indexOf(form);
        i >= 0;
        i = printed.indexOf(form, i + 1)
      )
        yield [near + i, near + i + form.length];
      for (
        let i = joined.indexOf(form);
        i >= 0;
        i = joined.indexOf(form, i + 1)
      )
        yield [index[i] ?? 0, (index[i + form.length - 1] ?? 0) + 1];
    }
  }

  holds(text: string): boolean {
    if (!text) return false;
    return (
      this.holdsLine(text) ||
      (this.holdsJoined(text) && !this.heldRuns(text).next().done)
    );
  }

  private holdsJoined(text: string): boolean {
    const before = this.redactor.redactions;
    const breaks = new RegExp(LINE_BREAK);
    let chunk = '';
    for (let from = 0; ;) {
      const match = breaks.exec(text);
      chunk += text.slice(from, match ? match.index : text.length);
      if (chunk.length >= 65_536 || !match) {
        this.redactor.push(chunk);
        chunk = '';
      }
      if (!match) break;
      from = match.index + match[0].length;
    }
    this.redactor.flush();
    return this.redactor.redactions > before;
  }

  private *heldRuns(text: string): Generator<[number, number]> {
    let batch: Array<[number, number]> = [];
    for (const run of wrappedRuns(text)) {
      batch.push(run);
      if (batch.length < 4_096) continue;
      yield* this.halved(text, batch);
      batch = [];
    }
    yield* this.halved(text, batch);
  }

  private halved(
    text: string,
    runs: Array<[number, number]>,
  ): Array<[number, number]> {
    if (!this.holdsAnyRun(text, runs)) return [];
    if (runs.length === 1) return runs;
    const half = runs.length >> 1;
    return [
      ...this.halved(text, runs.slice(0, half)),
      ...this.halved(text, runs.slice(half)),
    ];
  }

  private holdsAnyRun(text: string, runs: Array<[number, number]>): boolean {
    const joined = runs.map(([start, end]) => text.slice(start, end));
    return this.holdsLine(joinWrapped(joined.join('\0')));
  }

  private holdsLine(text: string): boolean {
    const before = this.redactor.redactions;
    this.redactor.redact(text);
    return this.redactor.redactions > before;
  }

  holdsBytes(content: Uint8Array | string): boolean {
    const buffer =
      typeof content === 'string'
        ? Buffer.from(
            content.startsWith('data:')
              ? content.slice(content.indexOf(',') + 1)
              : content,
            'base64',
          )
        : Buffer.from(content.buffer, content.byteOffset, content.byteLength);
    return this.forms.some((form) =>
      buffer.includes(Buffer.from(form, 'utf8')),
    );
  }
}

const shownLength = (redacted: string): number =>
  joinWrapped(redacted).replace(/\[secret:[A-Z_][A-Z0-9_]*\]/g, '').length;

const placeholders = (redacted: string): string =>
  [...new Set(redacted.match(/\[secret:[A-Z_][A-Z0-9_]*\]/g) ?? [])].join('') ||
  '[secret:SECRET]';

const LINE_BREAK = /\r?\n|\\r\\n|\\n/g;
const BASE64_CHAR = /^[A-Za-z0-9+/_-]$/;
const joinWrapped = (run: string): string => run.replace(LINE_BREAK, '');

function base64TailStart(text: string, from: number, end: number): number {
  let at = end;
  while (at > from && end - at < 2 && text[at - 1] === '=') at--;
  const padded = at;
  while (at > from && BASE64_CHAR.test(text[at - 1] ?? '')) at--;
  return at === padded ? end : at;
}

function escapeStart(text: string, at: number): number {
  for (let slash = at - 1; slash >= Math.max(0, at - 5); slash--) {
    let run = 0;
    while (text[slash - run] === '\\') run++;
    if (run % 2 === 1 && at < slash + escapeLength(text, slash)) return slash;
  }
  return -1;
}

const escapeLength = (text: string, slash: number): number =>
  text[slash + 1] === 'u' ? 6 : 2;

function* wrappedRuns(text: string): Generator<[number, number]> {
  const breaks = new RegExp(LINE_BREAK);
  let [start, end, whole] = [-1, 0, 0];
  for (let from = 0; ;) {
    const match = breaks.exec(text);
    const to = match ? match.index : text.length;
    const head = base64HeadEnd(text, from, to);
    if (start >= 0 && to > from && head === to) [end, whole] = [to, whole + 1];
    else {
      if (start >= 0 && head > from) yield [start, head];
      else if (whole > 0) yield [start, end];
      const tail = base64TailStart(text, from, to);
      [start, end, whole] = tail < to ? [tail, to, 0] : [-1, 0, 0];
    }
    if (!match) break;
    from = match.index + match[0].length;
  }
  if (whole > 0) yield [start, end];
}

function base64HeadEnd(text: string, from: number, to: number): number {
  let at = from;
  while (at < to && BASE64_CHAR.test(text[at] ?? '')) at++;
  for (let pad = 0; at > from && pad < 2 && text[at] === '='; pad++) at++;
  return at;
}

export function redactedCut(text: string, detector: SecretDetector): string {
  return detector.redact(text.slice(0, cutValueStart(text, detector)));
}

function cutValueStart(text: string, detector: SecretDetector): number {
  const kept = withoutCutValue(text, detector.forms);
  const start = cutRunStart(kept, detector.forms);
  return detector.widened(kept, start, start)[0];
}

function cutRunStart(text: string, forms: readonly string[]): number {
  let end = text.length;
  for (;;) {
    if ('\r\n\\'.includes(text[end - 1] ?? 'x')) end -= 1;
    else if (text.endsWith('\\n', end) || text.endsWith('\\r', end)) end -= 2;
    else break;
  }
  let last: [number, number] | undefined;
  for (const run of wrappedRuns(text.slice(0, end))) last = run;
  const start = last?.[1] === end ? last[0] : base64TailStart(text, 0, end);
  const run = joinWrapped(text.slice(start, end));
  return start < end && withoutCutValue(run, forms) !== run
    ? start
    : text.length;
}

function valuePieces(value: string): string[] {
  const pieces = new Set<string>([value]);
  const trimmed = value.trimEnd();
  if (trimmed.length >= AGENT_SECRET_REDACTION_MIN_LENGTH) pieces.add(trimmed);
  const lf = value.replace(/\r\n/g, '\n');
  if (lf.includes('\n')) {
    pieces.add(lf);
    pieces.add(lf.replace(/\n/g, '\r\n'));
    for (const line of lf.split('\n')) {
      const piece = line.trim();
      if (piece.length >= AGENT_SECRET_REDACTION_MIN_LENGTH) pieces.add(piece);
    }
  }
  return [...pieces];
}

function addPiece(
  groups: Array<Record<string, string>>,
  name: string,
  piece: string,
): void {
  if (groups.some((group) => group[name] === piece)) return;
  const group = groups.find((candidate) => !(name in candidate));
  if (group) group[name] = piece;
  else groups.push({ [name]: piece });
}

function withoutCutValue(text: string, forms: readonly string[]): string {
  let cut = text.replace(/�+$/, '');
  for (;;) {
    let longest = 0;
    for (const form of forms)
      for (
        let length = Math.min(form.length, cut.length);
        length > longest;
        length--
      )
        if (cut.endsWith(form.slice(0, length))) {
          longest = length;
          break;
        }
    if (!longest) return cut;
    cut = cut.slice(0, cut.length - longest);
  }
}
