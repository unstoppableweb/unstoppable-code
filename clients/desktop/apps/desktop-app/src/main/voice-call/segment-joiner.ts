export const SEGMENT_JOIN_PLATFORMS: readonly string[] = ['linux', 'darwin'];

const SENTENCE_END = /[.!?…]["'”’)\]»]*$/u;
const LEADING_WORD = /^["'“‘(\[«]*(\p{L}+)/u;
const UPPERCASE = /\p{Lu}/u;

function lowerLeadingCapital(segment: string): string {
  const match = LEADING_WORD.exec(segment);
  const stem = match?.[1];
  if (!match || !stem || stem === 'I') return segment;
  const first = Array.from(stem)[0];
  if (
    !first ||
    !UPPERCASE.test(first) ||
    UPPERCASE.test(stem.slice(first.length))
  )
    return segment;
  const start = match[0].length - stem.length;
  return (
    segment.slice(0, start) +
    first.toLowerCase() +
    segment.slice(start + first.length)
  );
}

export function joinSegments(lines: readonly string[]): string {
  let text = '';
  for (const line of lines) {
    const segment = line.trim();
    if (!segment) continue;
    if (!text) text = segment;
    else
      text +=
        ' ' +
        (SENTENCE_END.test(text) ? segment : lowerLeadingCapital(segment));
  }
  return text;
}
