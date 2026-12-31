function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

const REDACTION_MARKER = /<[A-Za-z_-]+>/g;

function cutWithin(line: string, budget: number): number {
  let bytes = 0;
  let end = 0;
  for (const character of line) {
    const size = utf8Bytes(character);
    if (bytes + size > budget) break;
    bytes += size;
    end += character.length;
  }
  for (const marker of line.matchAll(REDACTION_MARKER)) {
    const start = marker.index;
    if (start >= end) break;
    if (start > 0 && end < start + marker[0].length) return start;
  }
  return end;
}

function lines(text: string): string[] {
  return text.split(/(?<=\n)/);
}

export function splitWithinBudget(text: string, budget: number): string[] {
  const parts: string[] = [];
  let part = '';
  const flush = (): void => {
    if (part.length > 0) parts.push(part);
    part = '';
  };
  for (const line of lines(text)) {
    if (utf8Bytes(part) + utf8Bytes(line) <= budget) {
      part += line;
      continue;
    }
    flush();
    let rest = line;
    while (utf8Bytes(rest) > budget) {
      const cut = cutWithin(rest, budget);
      parts.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    part = rest;
  }
  flush();
  return parts;
}

export function splitOnLinesWithinBudget(
  text: string,
  budget: number,
): string[] | null {
  const parts: string[] = [];
  let part = '';
  for (const line of lines(text)) {
    if (utf8Bytes(line) > budget) return null;
    if (utf8Bytes(part) + utf8Bytes(line) <= budget) {
      part += line;
      continue;
    }
    if (part.length > 0) parts.push(part);
    part = line;
  }
  if (part.length > 0) parts.push(part);
  return parts;
}
