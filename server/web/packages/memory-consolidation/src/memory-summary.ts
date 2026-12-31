export const MEMORY_SUMMARY_PROBE_BYTES = 4 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function memorySummaryProbeHead(content: string): string {
  const bytes = encoder.encode(content.slice(0, MEMORY_SUMMARY_PROBE_BYTES));
  return decoder.decode(bytes.subarray(0, MEMORY_SUMMARY_PROBE_BYTES));
}

const INBOX_TITLE_MAX_CHARS = 80;

function skipFrontMatter(lines: string[]): string[] {
  const start = lines.findIndex((line) => line.trim() !== '');
  if (start === -1 || lines[start].trim() !== '---') return lines;
  const end = lines.findIndex(
    (line, index) => index > start && line.trim() === '---',
  );
  return end === -1 ? [] : lines.slice(end + 1);
}

function isSpaceOrTab(character: string | undefined): boolean {
  return character === ' ' || character === '\t';
}

function stripClosingHashes(text: string): string | undefined {
  let end = text.length;
  while (end > 0 && text[end - 1] === '#') end -= 1;
  if (end === text.length) return text.trim() || undefined;
  if (end === 0) return undefined;
  if (!isSpaceOrTab(text[end - 1])) return text.trim() || undefined;
  const stripped = text.slice(0, end).trim();
  return stripped === '' ? undefined : stripped;
}

function atxLevelOneTitle(line: string): string | undefined {
  let indent = 0;
  while (indent < 4 && line[indent] === ' ') indent += 1;
  if (indent === 4) return undefined;
  const marker = line.slice(indent);
  if (marker[0] !== '#' || marker[1] === '#' || !isSpaceOrTab(marker[1]))
    return undefined;
  let start = 2;
  while (isSpaceOrTab(marker[start])) start += 1;
  let end = marker.length;
  while (end > start && isSpaceOrTab(marker[end - 1])) end -= 1;
  return stripClosingHashes(marker.slice(start, end));
}

function stripListMarker(text: string): string {
  const first = text[0];
  if (
    (first === '-' || first === '*' || first === '+') &&
    isSpaceOrTab(text[1])
  )
    return text.slice(2).trimStart();
  let digits = 0;
  while (digits < text.length && text[digits] >= '0' && text[digits] <= '9')
    digits += 1;
  const delimiter = text[digits];
  if (
    digits > 0 &&
    (delimiter === '.' || delimiter === ')') &&
    isSpaceOrTab(text[digits + 1])
  )
    return text.slice(digits + 2).trimStart();
  return text;
}

function stripHeadingMarker(text: string): string {
  let hashes = 0;
  while (hashes < text.length && text[hashes] === '#') hashes += 1;
  if (hashes >= 1 && hashes <= 6) {
    if (hashes === text.length) return '';
    if (isSpaceOrTab(text[hashes])) return text.slice(hashes + 1).trimStart();
  }
  return text;
}

function inboxLineTitle(line: string): string | undefined {
  const text = stripHeadingMarker(stripListMarker(line.trim())).trim();
  if (!text) return undefined;
  const characters = Array.from(text);
  return characters.length > INBOX_TITLE_MAX_CHARS
    ? `${characters.slice(0, INBOX_TITLE_MAX_CHARS).join('').trimEnd()}…`
    : text;
}

export function titleFromProbeHead(
  probeHead: string,
  options: { inbox: boolean },
): string | undefined {
  const head = probeHead.replace(/^\uFEFF/, '');
  const firstLine = skipFrontMatter(head.split(/\r?\n/)).find(
    (line) => line.trim() !== '',
  );
  if (firstLine === undefined) return undefined;
  const heading = atxLevelOneTitle(firstLine);
  if (heading !== undefined) return heading;
  return options.inbox ? inboxLineTitle(firstLine) : undefined;
}

const EXCERPT_MAX_CHARS = 160;

function clip(text: string, max: number): string {
  const characters = Array.from(text);
  return characters.length > max
    ? `${characters.slice(0, max).join('').trimEnd()}…`
    : text;
}

function nextIndexOf(
  text: string,
  character: string,
): (from: number) => number {
  let found = -1;
  return (from: number): number => {
    if (found !== Infinity && found < from) {
      const at = text.indexOf(character, from);
      found = at === -1 ? Infinity : at;
    }
    return found;
  };
}

function linkText(text: string): string {
  const closeBracket = nextIndexOf(text, ']');
  const closeParen = nextIndexOf(text, ')');
  const parts: string[] = [];
  let copied = 0;
  let at = 0;
  while (at < text.length) {
    const open = text[at] === '!' && text[at + 1] === '[' ? at + 1 : at;
    if (text[open] !== '[') {
      at += 1;
      continue;
    }
    const close = closeBracket(open + 1);
    const end =
      close !== Infinity && text[close + 1] === '('
        ? closeParen(close + 2)
        : Infinity;
    if (end === Infinity) {
      at += 1;
      continue;
    }
    parts.push(text.slice(copied, at), text.slice(open + 1, close));
    copied = end + 1;
    at = end + 1;
  }
  parts.push(text.slice(copied));
  return parts.join('');
}

function plainInline(text: string): string {
  return linkText(text)
    .replace(/(\*\*|__|`)/g, '')
    .trim();
}

export function excerptFromProbeHead(
  probeHead: string,
  options: { titled: boolean },
): string | undefined {
  const lines = skipFrontMatter(
    probeHead.replace(/^\uFEFF/, '').split(/\r?\n/),
  );
  const first = lines.findIndex((line) => line.trim() !== '');
  if (first === -1) return undefined;
  let fenced = false;
  for (const line of lines.slice(options.titled ? first + 1 : first)) {
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || trimmed === '' || /^(---|\*\*\*|___)$/.test(trimmed))
      continue;
    const text = plainInline(stripHeadingMarker(stripListMarker(trimmed)));
    if (text) return clip(text, EXCERPT_MAX_CHARS);
  }
  return undefined;
}
