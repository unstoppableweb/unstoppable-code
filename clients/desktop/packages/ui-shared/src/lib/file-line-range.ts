import type { FileLinkLineLocation } from './file-link-line-suffix';

export interface FileLineRange {
  readonly line: number;
  readonly lineEnd: number;
  readonly start: number;
  readonly end: number;
}

export interface FileLineRangeSegments {
  readonly before: string;
  readonly range: string;
  readonly after: string;
}

function requestedLine(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value)
    ? Math.trunc(value)
    : fallback;
}

export function resolveFileLineRange(
  content: string,
  location: FileLinkLineLocation,
): FileLineRange {
  const wantedLine = requestedLine(location.line, 1);
  let line = 1;
  let start = 0;
  while (line < wantedLine) {
    const newline = content.indexOf('\n', start);
    if (newline === -1) break;
    start = newline + 1;
    line += 1;
  }

  const wantedEnd = Math.max(requestedLine(location.lineEnd, line), line);
  let lineEnd = line;
  let cursor = start;
  let end = content.length;
  for (;;) {
    const newline = content.indexOf('\n', cursor);
    if (newline === -1) break;
    if (lineEnd >= wantedEnd) {
      end = newline + 1;
      break;
    }
    cursor = newline + 1;
    lineEnd += 1;
  }
  return { line, lineEnd, start, end };
}

export function splitFileLineRange(
  content: string,
  range: Pick<FileLineRange, 'start' | 'end'>,
): FileLineRangeSegments {
  return {
    before: content.slice(0, range.start),
    range: content.slice(range.start, range.end),
    after: content.slice(range.end),
  };
}
