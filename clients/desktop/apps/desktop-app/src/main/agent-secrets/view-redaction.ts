import { readFile, realpath, stat } from 'node:fs/promises';
import {
  AGENT_SECRET_REDACTION_MIN_LENGTH,
  agentSecretValueForms,
} from '@canopy/protocol/agent-secrets';
import { MergedSecretRedactor } from './merged-redactor';
import { getChatSecretStore } from './chat-secret-store';

/*
 * Content-based protection for what Canopy shows of a worktree: file views,
 * previews, document bytes, the Portal's file reads, diffs and patches.
 * Every view goes through {@link secretSafeView}, the one place the check
 * happens (`check:secret-view-boundary` keeps it that way). It looks at the
 * exact text or bytes the view is about to show, never a second read of the
 * file, and either redacts them whole or withholds the view.
 *
 * Its values are every agent secret value the app has recorded (each chat's
 * live, revoked and replaced values, and the values written to secrets
 * files), whatever path holds them, so a renamed or copied file reads
 * redacted too. Every worktree's values apply to every view: work entries can
 * share one folder under different ids, and masking another worktree's value
 * costs nothing.
 *
 * It covers Canopy's own views only. A command an agent runs, or a native
 * read of the file, sees the plain text; WriteSecretsFile's warning says so.
 *
 * Every kind finds values the same way, through one {@link SecretDetector}:
 * each value whole, with LF or CRLF line endings, without the whitespace
 * that ends it, and each line of a value spanning lines; each in every
 * encoded form the redactor matches.
 *
 * Fails closed: when the store can't be read, or a value can't be read back,
 * the view is refused rather than shown unredacted.
 */

/** What a withheld view shows instead. */
export const SECRET_VIEW_HIDDEN_NOTICE =
  'Hidden: this file contains agent secrets.';

/** Thrown when a view can't be shown without risking a secret. */
export class SecretViewUnavailableError extends Error {
  constructor(
    message = "This may show secrets an agent was given, and they couldn't be hidden, so it is not shown.",
  ) {
    super(message);
    this.name = 'SecretViewUnavailableError';
  }
}

/** A view withheld because what it shows holds agent secrets. */
export class SecretViewHiddenError extends SecretViewUnavailableError {
  constructor() {
    super(SECRET_VIEW_HIDDEN_NOTICE);
    this.name = 'SecretViewHiddenError';
  }
}

/** A marker the redactor puts in place of a value. */
const SECRET_MARKER = /\[secret:[A-Z_][A-Z0-9_]{0,63}\]/g;

/** The largest file a save reads whole to check. */
const SAVE_CHECK_MAX_BYTES = 16 * 1024 * 1024;

interface SecretViewBase {
  /**
   * The files the view shows, when known: a secrets file whose values a
   * damaged store lost is withheld, and a diff or patch of any secrets file
   * is withheld.
   */
  readonly paths?: readonly string[];
}

/**
 * What a Canopy view is about to show:
 * - `text`: a file's text, whole or (`cut`) its start only. Redacted whole;
 *   a cut text also loses any end that could be the start of a value.
 * - `texts`: many `text` views at once, redacted the same way with one
 *   detector, for a view that shows many strings (a live-share payload).
 * - `bytes`: an image, document or binary view, as raw bytes, base64 or a
 *   base64 data URL. Can't be redacted, so withheld when it holds a value.
 * - `diff`: both sides of a file and its image preview. Withheld when either
 *   side holds a value, or when a side was cut while any value is recorded.
 * - `patch`: a unified diff. Withheld when it, or either side it shows,
 *   holds a value.
 * "Holds a value" means the same for every kind: what {@link SecretDetector}
 * finds.
 */
export type SecretView =
  | (SecretViewBase & {
      readonly kind: 'text';
      readonly text: string;
      readonly cut: boolean;
    })
  | (SecretViewBase & {
      readonly kind: 'texts';
      readonly texts: readonly {
        readonly text: string;
        readonly cut: boolean;
      }[];
    })
  | (SecretViewBase & {
      readonly kind: 'bytes';
      readonly bytes: Uint8Array | string;
    })
  | (SecretViewBase & {
      readonly kind: 'diff';
      readonly oldValue: string;
      readonly newValue: string;
      readonly truncated: boolean;
      readonly imagePreview?: {
        readonly oldDataUrl?: string;
        readonly newDataUrl?: string;
      };
    })
  | (SecretViewBase & { readonly kind: 'patch'; readonly patch: string });

/**
 * The view to show in place of `view`: a `text` view with every recorded
 * value replaced by `[secret:NAME]`, any other kind unchanged. Throws
 * {@link SecretViewHiddenError} when the view must be withheld, and
 * {@link SecretViewUnavailableError} when the values can't be read.
 */
export async function secretSafeView<View extends SecretView>(
  view: View,
): Promise<View> {
  const store = getChatSecretStore();
  let groups: Array<Record<string, string>>;
  try {
    await store.ensureLoaded();
    groups = store.viewRedactionGroups();
  } catch {
    throw new SecretViewUnavailableError();
  }
  for (const path of view.paths ?? []) {
    const target = await realpath(path).catch(() => path);
    // Nothing can redact a file whose values the store lost.
    if (store.secretFileValuesLost(target)) throw new SecretViewHiddenError();
    if (
      (view.kind === 'diff' || view.kind === 'patch') &&
      store.isSecretFile(target)
    )
      throw new SecretViewHiddenError();
  }
  if (!groups.length) return view;
  const detector = new SecretDetector(groups);
  switch (view.kind) {
    case 'text': {
      const text = view.cut
        ? redactedCut(view.text, detector)
        : detector.redact(view.text);
      return text === view.text ? view : { ...view, text };
    }
    case 'texts':
      return {
        ...view,
        texts: view.texts.map((entry) => ({
          text: entry.cut
            ? redactedCut(entry.text, detector)
            : detector.redact(entry.text),
          cut: entry.cut,
        })),
      };
    case 'bytes':
      if (detector.holdsBytes(view.bytes)) throw new SecretViewHiddenError();
      return view;
    case 'diff':
      for (const url of [
        view.imagePreview?.oldDataUrl,
        view.imagePreview?.newDataUrl,
      ])
        if (url && detector.holdsBytes(url)) throw new SecretViewHiddenError();
      // A cut side isn't the whole file and can end inside a value.
      if (view.truncated) throw new SecretViewHiddenError();
      if (detector.holds(view.oldValue) || detector.holds(view.newValue))
        throw new SecretViewHiddenError();
      return view;
    case 'patch': {
      // The patch itself holds each line it shows; its sides hold a value
      // spanning lines, which the line markers split.
      const sides = patchSides(view.patch);
      if (
        detector.holds(view.patch) ||
        detector.holds(sides.old) ||
        detector.holds(sides.new)
      )
        throw new SecretViewHiddenError();
      return view;
    }
  }
}

/**
 * True when a view must not save `saving` over the file: the file holds a
 * recorded value, or is a secrets file whose values a damaged store lost,
 * so its view is redacted and a save would write markers over the values;
 * or `saving` holds more `[secret:NAME]` markers than the file does, so it
 * was shown redacted (by values since removed, perhaps) and saving it would
 * write those markers over whatever the file holds. Call it only once the
 * path is known to be allowed. A regular file too large to read whole, or
 * one that can't be read, counts as holding one; anything else isn't a file
 * a view shows, so holds none.
 */
export async function secretViewFileHoldsSecrets(
  absolutePath: string,
  saving = '',
): Promise<boolean> {
  const store = getChatSecretStore();
  let groups: Array<Record<string, string>>;
  try {
    await store.ensureLoaded();
    groups = store.viewRedactionGroups();
  } catch {
    throw new SecretViewUnavailableError();
  }
  const target = await realpath(absolutePath).catch(() => absolutePath);
  if (store.secretFileValuesLost(target)) return true;
  const markers = secretMarkers(saving);
  if (!groups.length && !markers.size) return false;
  const stats = await stat(target).catch(() => null);
  if (!stats?.isFile()) return false;
  if (stats.size > SAVE_CHECK_MAX_BYTES) return true;
  const text = await readFile(target, 'utf8').catch(() => null);
  if (text === null) return true;
  const kept = secretMarkers(text);
  for (const [marker, count] of markers)
    if (count > (kept.get(marker) ?? 0)) return true;
  return groups.length > 0 && new SecretDetector(groups).holds(text);
}

/** How many times each `[secret:NAME]` marker occurs in `text`. */
function secretMarkers(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [marker] of text.matchAll(SECRET_MARKER))
    counts.set(marker, (counts.get(marker) ?? 0) + 1);
  return counts;
}

/**
 * `text` for a Canopy view with every recorded value, in any of its forms,
 * replaced by `[secret:NAME]`. For tests and {@link secretSafeView} only.
 */
export async function redactSecretView(text: string): Promise<string> {
  return (await secretSafeView({ kind: 'text', text, cut: false })).text;
}

/**
 * The old and new text a unified diff's hunks show, without their line
 * markers: what a patch reveals of each side, so a value it shows (one
 * spanning lines too) can be matched.
 */
export function patchSides(patch: string): { old: string; new: string } {
  const old: string[] = [];
  const next: string[] = [];
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) {
      inHunk = true;
      old.push('');
      next.push('');
      continue;
    }
    if (line.startsWith('diff --git ')) inHunk = false;
    if (!inHunk) continue;
    if (line.startsWith(' ')) {
      old.push(line.slice(1));
      next.push(line.slice(1));
    } else if (line.startsWith('-')) old.push(line.slice(1));
    else if (line.startsWith('+')) next.push(line.slice(1));
  }
  return { old: old.join('\n'), new: next.join('\n') };
}

/**
 * What a view finds of the recorded values, the one routine every kind
 * uses: each value whole; with its line endings as LF and as CRLF; without
 * the whitespace that ends it (git output loses it); and, for a value
 * spanning lines, each of its lines of at least the redaction minimum, since
 * a view can show part of such a value. Each piece is matched in every
 * encoded form the redactor knows, under its secret's name.
 */
class SecretDetector {
  private readonly groups: Array<Record<string, string>> = [];
  /** Built once: building one encodes every piece in every form. */
  private readonly redactor: MergedSecretRedactor;
  /** Every encoded form of every piece, for bytes and cut ends. */
  readonly forms: readonly string[];
  /** The length of the longest form. */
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
    // A loop, not a spread: an inventory can have more forms than a call
    // takes arguments.
    this.longestForm = this.forms.reduce(
      (longest, form) => Math.max(longest, form.length),
      0,
    );
    this.redactor = new MergedSecretRedactor(this.groups);
  }

  /**
   * `text` with every piece replaced by `[secret:NAME]`. A Base64 run
   * wrapped across lines that holds a value only once joined is hidden
   * whole (CAN-9638): joining or splitting one in part has left parts of a
   * value shown, so it fails closed instead.
   */
  redact(text: string): string {
    if (!this.holdsJoined(text)) return this.redactor.redact(text);
    let [redacted, at] = ['', 0];
    for (const [start, end, names] of this.hiddenRuns(text)) {
      redacted += this.redactor.redact(text.slice(at, start)) + names;
      at = Math.max(at, end);
    }
    return redacted + this.redactor.redact(text.slice(at));
  }

  /**
   * The spans to hide, in order and apart: each run that holds a value only
   * once joined, widened over every value crossing it, with the placeholders
   * of the values found there.
   */
  private *hiddenRuns(text: string): Generator<[number, number, string]> {
    let open: [number, number, string] | undefined;
    for (const [start, end] of this.heldRuns(text)) {
      const run = text.slice(start, end);
      const joined = this.redactor.redact(joinWrapped(run));
      if (shownLength(joined) >= shownLength(this.redactor.redact(run)))
        continue;
      const [from, right] = this.widened(text, start, end);
      // From a JSON escape's backslash, not its letter or `\u` digits: a
      // backslash left before the placeholder would break the JSON.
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

  /**
   * [start, end) widened over every value's occurrence that crosses either
   * end, as printed or with its breaks removed, until none does, so that no
   * value is left in part outside it.
   */
  widened(text: string, start: number, end: number): [number, number] {
    for (let [from, to] = [-1, -1]; from !== start || to !== end; ) {
      [from, to] = [start, end];
      for (const edge of new Set([from, to]))
        for (const [left, right] of this.occurrences(text, edge))
          if (left < edge && right > edge)
            [start, end] = [Math.min(start, left), Math.max(end, right)];
    }
    return [start, end];
  }

  /**
   * Every value's occurrences that could cross `at`, as spans of `text`:
   * as printed, and with the breaks removed. A value broken by an escaped
   * CRLF at every character spans five times its length.
   */
  private *occurrences(text: string, at: number): Generator<[number, number]> {
    const reach = 5 * this.longestForm;
    const [near, far] = [
      Math.max(0, at - reach),
      Math.min(text.length, at + reach),
    ];
    // The window without its breaks, and each character's index in `text`.
    const index: number[] = [];
    const breaks = new RegExp(LINE_BREAK);
    breaks.lastIndex = near;
    for (let i = near; i < far; ) {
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

  /** True when `text` holds any piece, a wrapped Base64 run's included. */
  holds(text: string): boolean {
    if (!text) return false;
    return (
      this.holdsLine(text) ||
      (this.holdsJoined(text) && !this.heldRuns(text).next().done)
    );
  }

  /**
   * Whether `text` joined across every break holds a piece, which each
   * joined run is part of: a cheap first check, since most text has a run
   * per line or nearly every line a break. The text is streamed through the
   * redactor in bounded chunks, which holds back a match spanning two,
   * rather than joined into one copy.
   */
  private holdsJoined(text: string): boolean {
    const before = this.redactor.redactions;
    const breaks = new RegExp(LINE_BREAK);
    let chunk = '';
    for (let from = 0; ; ) {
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

  /**
   * The runs that hold a piece, checked in bounded batches as the scan
   * finds them, so a line-dense text never lists all its runs at once.
   */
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

  /** A batch's runs that hold a piece, found by halving: few hold one. */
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

  /** One pass over every run joined: most text has a run per line. */
  private holdsAnyRun(text: string, runs: Array<[number, number]>): boolean {
    const joined = runs.map(([start, end]) => text.slice(start, end));
    return this.holdsLine(joinWrapped(joined.join('\0')));
  }

  private holdsLine(text: string): boolean {
    const before = this.redactor.redactions;
    this.redactor.redact(text);
    return this.redactor.redactions > before;
  }

  /** True when raw bytes, base64 or a base64 data URL hold any piece. */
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

/** How much of a redacted text is shown: all but its breaks and placeholders. */
const shownLength = (redacted: string): number =>
  joinWrapped(redacted).replace(/\[secret:[A-Z_][A-Z0-9_]*\]/g, '').length;

/** The distinct placeholders in a redacted text, in order, as one string. */
const placeholders = (redacted: string): string =>
  [...new Set(redacted.match(/\[secret:[A-Z_][A-Z0-9_]*\]/g) ?? [])].join('') ||
  '[secret:SECRET]';

/** A line break, or one escaped in a JSON string as a JSONL record has it. */
const LINE_BREAK = /\r?\n|\\r\\n|\\n/g;
const BASE64_CHAR = /^[A-Za-z0-9+/_-]$/;
const joinWrapped = (run: string): string => run.replace(LINE_BREAK, '');

/** Where the Base64 that ends `text` before `end` starts (`end` if none). */
function base64TailStart(text: string, from: number, end: number): number {
  let at = end;
  while (at > from && end - at < 2 && text[at - 1] === '=') at--;
  const padded = at;
  while (at > from && BASE64_CHAR.test(text[at - 1] ?? '')) at--;
  return at === padded ? end : at;
}

/**
 * Where the JSON escape that `text[at]` is the letter or a `\u` digit of
 * starts (its backslash, after an even run of others), or -1.
 */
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

/**
 * Base64 runs that go on across line breaks (CAN-9638), such as `base64`
 * output or a PEM body, as [start, end]: the Base64 end of one line, any
 * whole Base64 lines, then the Base64 start of the next, so any wrap width
 * and split point is covered. One streaming pass over the lines, keeping
 * only the open run: a backtracking pattern is quadratic on a long unbroken
 * run, and a list of every line is large for text of mostly breaks.
 */
function* wrappedRuns(text: string): Generator<[number, number]> {
  const breaks = new RegExp(LINE_BREAK);
  // The open run: where it starts (-1 for none), where its last whole
  // line ends, and how many whole lines follow its first.
  let [start, end, whole] = [-1, 0, 0];
  for (let from = 0; ; ) {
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

/** Where the Base64 that starts `text` at `from` ends, with its padding. */
function base64HeadEnd(text: string, from: number, to: number): number {
  let at = from;
  while (at < to && BASE64_CHAR.test(text[at] ?? '')) at++;
  for (let pad = 0; at > from && pad < 2 && text[at] === '='; pad++) at++;
  return at;
}

/**
 * A cut text, redacted, without any end that could start a value: the rest
 * of the value lies past the cut. A single line's end goes while it is still
 * the text as read; so does a wrapped Base64 run it ends in (CAN-9638), from
 * the run's start and any value crossing that start, since part of a value
 * left before it would show.
 */
function redactedCut(text: string, detector: SecretDetector): string {
  const kept = withoutCutValue(text, detector.forms);
  const start = cutRunStart(kept, detector.forms);
  const [from] = detector.widened(kept, start, start);
  return detector.redact(kept.slice(0, from));
}

/**
 * Where the wrapped Base64 run that `text` ends in (or ends just after the
 * break of) starts, when it could start a value, or `text.length`.
 */
function cutRunStart(text: string, forms: readonly string[]): number {
  let end = text.length;
  // Breaks, whole or cut inside (a lone CR, or a JSON escape's backslash).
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

/** Adds a piece under `name`; each group takes a name at most once. */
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

/**
 * A cut text, as read, without any end that could be the start of a value
 * form: the rest of the value lies past the cut, so its start is dropped
 * rather than shown. A byte cut can also end inside a character, which
 * decodes as U+FFFD; that goes too.
 */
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
