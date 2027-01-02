import type { WriteSecretsFileFormat } from '@canopy/agent-actions';

export class SecretsFileFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretsFileFormatError';
  }
}

export function quoteDotenvValue(value: string): string {
  if (value.includes('\r'))
    throw new SecretsFileFormatError(
      'A secret holds a carriage return, which a .env file cannot hold exactly. Use format json or raw.',
    );
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('`')) return `\`${value}\``;
  throw new SecretsFileFormatError(
    'A secret holds both a single quote and a backtick, which a .env file cannot hold exactly. Use format json or raw.',
  );
}

interface DotenvLine {
  key?: string;
  text: string;
  eol: string;
}

const ASSIGNMENT = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/;

function physicalLines(text: string): Array<{ line: string; eol: string }> {
  const lines: Array<{ line: string; eol: string }> = [];
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    if (newline === -1) {
      lines.push({ line: text.slice(start), eol: '' });
      break;
    }
    const crlf = newline > start && text[newline - 1] === '\r';
    lines.push({
      line: text.slice(start, crlf ? newline - 1 : newline),
      eol: crlf ? '\r\n' : '\n',
    });
    start = newline + 1;
  }
  return lines;
}

function closesQuote(text: string, quote: string): boolean {
  if (quote !== '"') return text.includes(quote);
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '\\') index += 1;
    else if (text[index] === '"') return true;
  }
  return false;
}

export function splitDotenv(text: string): DotenvLine[] {
  const lines = physicalLines(text);
  const result: DotenvLine[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const { line, eol } = lines[index] ?? { line: '', eol: '' };
    const match = ASSIGNMENT.exec(line);
    if (!match) {
      result.push({ text: line, eol });
      continue;
    }
    const [, key, rest = ''] = match;
    const quote = rest[0];
    let group = line;
    let groupEol = eol;
    if (
      (quote === '"' || quote === "'" || quote === '`') &&
      !closesQuote(rest.slice(1), quote)
    ) {
      let end = index + 1;
      while (end < lines.length && !closesQuote(lines[end]?.line ?? '', quote))
        end += 1;
      if (end < lines.length) {
        group = lines
          .slice(index, end + 1)
          .map((part, offset) =>
            offset === end - index ? part.line : part.line + part.eol,
          )
          .join('');
        groupEol = lines[end]?.eol ?? '';
        index = end;
      }
    }
    result.push({ ...(key ? { key } : {}), text: group, eol: groupEol });
  }
  return result;
}

function dotenvText(
  existing: string | null,
  entries: ReadonlyArray<readonly [string, string]>,
): string {
  const assignments = new Map(
    entries.map(([key, value]) => [key, `${key}=${quoteDotenvValue(value)}`]),
  );
  const lines = existing === null ? [] : splitDotenv(existing);
  const newline = lines.find((line) => line.eol)?.eol ?? '\n';
  let text = '';
  const written = new Set<string>();
  for (const line of lines) {
    const replacement = line.key ? assignments.get(line.key) : undefined;
    if (replacement === undefined || !line.key) {
      text += line.text + (line.eol || newline);
      continue;
    }
    if (!written.has(line.key)) text += replacement + (line.eol || newline);
    written.add(line.key);
  }
  for (const [key, line] of assignments)
    if (!written.has(key)) text += line + newline;
  return text;
}

function jsonText(
  existing: string | null,
  entries: ReadonlyArray<readonly [string, string]>,
): string {
  let object: Record<string, unknown> = {};
  if (existing !== null && existing.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch {
      throw new SecretsFileFormatError(
        'The existing file is not valid JSON, so it cannot be merged. Use mode replace.',
      );
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      throw new SecretsFileFormatError(
        'The existing file is not a JSON object, so it cannot be merged. Use mode replace.',
      );
    object = { ...parsed };
  }
  for (const [key, value] of entries) object[key] = value;
  return `${JSON.stringify(object, null, 2)}\n`;
}

export function secretsFileText(
  format: WriteSecretsFileFormat,
  entries: ReadonlyArray<readonly [string, string]>,
  existing: string | null,
): string {
  switch (format) {
    case 'dotenv':
      return dotenvText(existing, entries);
    case 'json':
      return jsonText(existing, entries);
    case 'raw': {
      const [entry] = entries;
      if (!entry || entries.length !== 1)
        throw new SecretsFileFormatError('raw writes exactly one secret.');
      return entry[1];
    }
  }
}
