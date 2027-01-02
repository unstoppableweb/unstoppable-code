import { utf8ByteLength } from './text';

export const LOCAL_MEMORY_MORE_MARKER =
  '[More is saved; use SearchMemory or ReadMemory to see it.]';

export interface BoundaryLimits {
  maxBytes?: number;
  maxChars?: number;
  maxLines?: number;
}

export interface BoundaryClipOptions {
  marker?: string;
  sentences?: boolean;
}

export interface BoundaryClip {
  text: string;
  truncated: boolean;
}

const HEADING = /^#{1,6}\s/;
const FENCE = /^\s*(```|~~~)/;
const SENTENCE_END = /(?<=[.!?])\s+/;

export function countMemoryLines(text: string): number {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\n+$/g, '');
  return normalized.length === 0 ? 0 : normalized.split('\n').length;
}

function fits(text: string, limits: BoundaryLimits): boolean {
  return (
    (limits.maxBytes === undefined ||
      utf8ByteLength(text) <= limits.maxBytes) &&
    (limits.maxChars === undefined || text.length <= limits.maxChars) &&
    (limits.maxLines === undefined || countMemoryLines(text) <= limits.maxLines)
  );
}

function splitSections(lines: string[]): string[][] {
  const sections: string[][] = [[]];
  let inFence = false;
  for (const line of lines) {
    if (FENCE.test(line)) inFence = !inFence;
    else if (
      !inFence &&
      HEADING.test(line) &&
      sections[sections.length - 1]?.length
    )
      sections.push([]);
    sections[sections.length - 1]?.push(line);
  }
  return sections;
}

function hasBody(lines: string[]): boolean {
  return lines.some((line) => line.trim() !== '' && !HEADING.test(line));
}

function tidyCut(lines: string[]): string[] {
  const kept = [...lines];
  let openFence = -1;
  kept.forEach((line, index) => {
    if (FENCE.test(line)) openFence = openFence === -1 ? index : -1;
  });
  if (openFence !== -1) kept.length = openFence;
  while (
    kept.length > 0 &&
    (kept[kept.length - 1]?.trim() === '' ||
      HEADING.test(kept[kept.length - 1] ?? ''))
  ) {
    kept.pop();
  }
  return kept;
}

function leadingSentences(
  line: string,
  limitsFit: (text: string) => boolean,
): string {
  let kept = '';
  for (const sentence of line.split(SENTENCE_END)) {
    const candidate = kept ? `${kept} ${sentence}` : sentence;
    if (!/[.!?]$/.test(sentence) || !limitsFit(candidate)) break;
    kept = candidate;
  }
  return kept;
}

export function clipAtBoundaries(
  text: string,
  limits: BoundaryLimits,
  options: BoundaryClipOptions = {},
): BoundaryClip {
  if (fits(text, limits)) return { text, truncated: false };
  const marker =
    options.marker !== undefined && fits(options.marker, limits)
      ? options.marker
      : undefined;
  const suffix = marker ? `\n${marker}` : '';
  const withinLimits = (lines: string[]): boolean =>
    fits(`${lines.join('\n')}${suffix}`, limits);
  const kept: string[] = [];
  for (const section of splitSections(text.split('\n'))) {
    if (withinLimits([...kept, ...section])) {
      kept.push(...section);
      continue;
    }
    if (!hasBody(kept)) {
      kept.push(...leadingPartOf(section, kept, withinLimits, options));
    }
    break;
  }
  const body = tidyCut(kept).join('\n').trimEnd();
  const clipped = marker ? (body ? `${body}\n${marker}` : marker) : body;
  return { text: clipped, truncated: true };
}

function leadingPartOf(
  section: string[],
  kept: string[],
  withinLimits: (lines: string[]) => boolean,
  options: BoundaryClipOptions,
): string[] {
  const lines: string[] = [];
  for (const line of section) {
    if (!withinLimits([...kept, ...lines, line])) break;
    lines.push(line);
  }
  if (hasBody(lines) || !options.sentences) return lines;
  const firstLine = section.find(
    (line) => line.trim() !== '' && !HEADING.test(line),
  );
  const sentences =
    firstLine === undefined
      ? ''
      : leadingSentences(firstLine, (candidate) =>
          withinLimits([...kept, ...lines, candidate]),
        );
  return sentences ? [...lines, sentences] : lines;
}
