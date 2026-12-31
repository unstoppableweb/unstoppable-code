import {
  REDACTION_PASSES,
  type RedactionPass,
} from '@canopy/protocol/secret-redaction';

export interface HiddenRange {
  readonly start: number;
  readonly end: number;
  readonly label: string;
}

const LABEL =
  /^(?::? ?<(?:redacted(?:-(?:private-key|jwt|token|aws-key|email|ip))?|user-home)>)+$/;

export function writeHiddenRanges(text: string): string {
  return JSON.stringify(
    rangesHiddenByPasses(text).map(({ start, end, label }) => [
      start,
      end,
      label,
    ]),
  );
}

export function parseHiddenRanges(
  written: string | undefined,
  textLength: number,
): HiddenRange[] {
  const entries: unknown = JSON.parse(written ?? 'null');
  if (!Array.isArray(entries)) throw new Error('Unreadable hidden ranges.');
  let shownFrom = 0;
  return entries.map((entry: unknown) => {
    if (!isWrittenRange(entry)) throw new Error('Unreadable hidden ranges.');
    const start = entry[0];
    const end = entry[1];
    if (start < shownFrom || end <= start || end > textLength)
      throw new Error('Unreadable hidden ranges.');
    shownFrom = end;
    return { start, end, label: entry[2] };
  });
}

function isWrittenRange(entry: unknown): entry is [number, number, string] {
  return (
    Array.isArray(entry) &&
    entry.length === 3 &&
    Number.isInteger(entry[0]) &&
    Number.isInteger(entry[1]) &&
    typeof entry[2] === 'string' &&
    LABEL.test(entry[2])
  );
}

export function hideRanges(
  text: string,
  hidden: readonly HiddenRange[],
  heldRanges: ReadonlyArray<readonly [number, number]>,
): string {
  return hide(text, widenedOver(heldRanges, hidden));
}

function rangesHiddenByPasses(text: string): HiddenRange[] {
  let hidden: HiddenRange[] = [];
  let shown = text;
  for (const pass of REDACTION_PASSES) {
    const matched = rangesHiddenByPass(shown, pass);
    if (matched.length === 0) continue;
    hidden = addedToHidden(hidden, matched);
    shown = hide(text, hidden);
  }
  return hidden;
}

function rangesHiddenByPass(
  shown: string,
  { pattern, replacement, secretGroup = 0 }: RedactionPass,
): HiddenRange[] {
  const ranges: HiddenRange[] = [];
  for (const match of shown.matchAll(pattern)) {
    const [whole, group] = match;
    const replaced =
      typeof replacement === 'string'
        ? replacement.replace('$1', () => group ?? '')
        : replacement(whole, group);
    if (replaced === whole) continue;
    const beforeSecret = whole.length - (match[secretGroup] ?? whole).length;
    let same = 0;
    while (same < beforeSecret && whole[same] === replaced[same]) same += 1;
    ranges.push({
      start: match.index + same,
      end: match.index + whole.length,
      label: replaced.slice(same),
    });
  }
  return ranges;
}

function addedToHidden(
  hidden: readonly HiddenRange[],
  matchedInShown: readonly HiddenRange[],
): HiddenRange[] {
  const all: HiddenRange[] = [];
  let next = 0;
  let shownAhead = 0;
  const pass = (shownEnd: number, keep: boolean): void => {
    for (
      let range = hidden[next];
      range !== undefined && range.start + shownAhead < shownEnd;
      range = hidden[next]
    ) {
      if (keep) all.push(range);
      shownAhead += range.label.length - (range.end - range.start);
      next += 1;
    }
  };
  const inText = (shownAt: number): number =>
    Math.max(shownAt - shownAhead, hidden[next - 1]?.end ?? 0);
  const labelAfter = (shownAt: number): string => {
    const last = hidden[next - 1];
    if (last === undefined) return '';
    const left = Math.max(0, last.end + shownAhead - shownAt);
    return last.label.slice(last.label.length - left);
  };
  for (const { start, end, label } of matchedInShown) {
    pass(start, true);
    const textStart = inText(start);
    pass(end, false);
    all.push({
      start: textStart,
      end: inText(end),
      label: label + labelAfter(end),
    });
  }
  pass(Infinity, true);
  return all;
}

function widenedOver(
  heldRanges: ReadonlyArray<readonly [number, number]>,
  hidden: readonly HiddenRange[],
): HiddenRange[] {
  const widened: HiddenRange[] = [];
  let next = 0;
  for (const range of hidden) {
    while ((heldRanges[next]?.[1] ?? Infinity) <= range.start) next += 1;
    let { start, end } = range;
    for (
      let at = next;
      (heldRanges[at]?.[0] ?? Infinity) < range.end;
      at += 1
    ) {
      start = Math.min(start, heldRanges[at]?.[0] ?? start);
      end = Math.max(end, heldRanges[at]?.[1] ?? end);
    }
    const last = widened[widened.length - 1];
    const joinsLast = last !== undefined && start < last.end;
    if (joinsLast) widened.pop();
    const whole = start === range.start && end === range.end && !joinsLast;
    widened.push({
      start: joinsLast ? last.start : start,
      end: joinsLast ? Math.max(last.end, end) : end,
      label: whole ? range.label : '<redacted>',
    });
  }
  return widened;
}

function hide(text: string, ranges: readonly HiddenRange[]): string {
  const parts: string[] = [];
  let shownTo = 0;
  for (const { start, end, label } of ranges) {
    parts.push(text.slice(shownTo, start), label);
    shownTo = end;
  }
  parts.push(text.slice(shownTo));
  return parts.join('');
}
