export { containsSecretMaterial } from '@canopy/protocol/capability-files';
export {
  redactSecrets,
  SECRET_ASSIGNMENT_KEYS_SOURCE,
} from '@canopy/protocol/secret-redaction';

export function extendMatchToFurthestOverlap(
  values: readonly string[],
  match: { start: number; end: number },
  nextIndexAtOrAfter: (value: string, from: number) => number,
): { start: number; end: number } {
  const nextOccurrence = new Map<string, number>();
  for (const value of values) {
    nextOccurrence.set(value, nextIndexAtOrAfter(value, match.start));
  }
  for (;;) {
    let extended = false;
    for (const value of values) {
      let start = nextOccurrence.get(value) ?? -1;
      while (
        start !== -1 &&
        start < match.end &&
        start + value.length <= match.end
      ) {
        start = nextIndexAtOrAfter(value, start + 1);
      }
      nextOccurrence.set(value, start);
      if (start === -1 || start >= match.end) continue;
      const end = start + value.length;
      if (end > match.end) {
        match = { start: match.start, end };
        extended = true;
      }
    }
    if (!extended) break;
  }
  return match;
}

export function withJsonEscapedVariants(values: readonly string[]): string[] {
  const forms = new Set<string>();
  for (const value of values) {
    forms.add(value);
    const once = JSON.stringify(value).slice(1, -1);
    forms.add(once);
    forms.add(JSON.stringify(once).slice(1, -1));
  }
  return Array.from(forms);
}

export type JsonDocumentStart = 'json' | 'other' | 'undecided';

export function classifyJsonDocumentStart(text: string): JsonDocumentStart {
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? '';
    if (character === ' ' || character === '\t') continue;
    if (character === '\r' || character === '\n') continue;
    return character === '{' || character === '[' ? 'json' : 'other';
  }
  return 'undecided';
}

export function looksLikeJsonDocument(text: string): boolean {
  return classifyJsonDocumentStart(text) === 'json';
}

export const redactionWorkCounters = {
  offsetMapsBuilt: 0,
  scopeScans: 0,
  recordPasses: 0,
  maskedKeyCandidatesProbed: 0,
  reset(): void {
    redactionWorkCounters.offsetMapsBuilt = 0;
    redactionWorkCounters.scopeScans = 0;
    redactionWorkCounters.recordPasses = 0;
    redactionWorkCounters.maskedKeyCandidatesProbed = 0;
  },
};

export class MaskedKeyAllocator {
  private readonly scopes = new Map<number, Set<string>>();
  private readonly nextSuffix = new Map<string, number>();

  reserveIn(scopeId: number, decodedName: string): void {
    const scope = this.scopes.get(scopeId) ?? new Set<string>();
    if (!this.scopes.has(scopeId)) this.scopes.set(scopeId, scope);
    scope.add(decodedName);
  }

  allocateIn(scopeId: number, serialized: string, decoded: string): string {
    const scope = this.scopes.get(scopeId);
    if (!scope?.has(decoded)) {
      this.reserveIn(scopeId, decoded);
      return serialized;
    }
    const hintKey = `${scopeId}\u0000${decoded}`;
    for (let counter = this.nextSuffix.get(hintKey) ?? 1; ; counter += 1) {
      redactionWorkCounters.maskedKeyCandidatesProbed += 1;
      const candidateDecoded = `${decoded}__${counter}`;
      if (scope.has(candidateDecoded)) continue;
      this.reserveIn(scopeId, candidateDecoded);
      this.nextSuffix.set(hintKey, counter + 1);
      return `${serialized}__${counter}`;
    }
  }
}

export function decodeJsonKeyIdentity(content: string): string {
  return decodeJsonStringToken(`"${content}"`, 1, content.length + 1).decoded;
}

export function redactJsonPreservingFormat(
  text: string,
  secretValues: readonly string[],
): string | null {
  if (!looksLikeJsonDocument(text)) return null;
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  const values = Array.from(
    new Set(
      withJsonEscapedVariants(
        secretValues.filter((value) => value.length >= 6),
      ),
    ),
  ).sort((left, right) => right.length - left.length);
  if (values.length === 0) return text;

  const splices: Array<{ start: number; end: number; replacement: string }> =
    [];
  const tokens = scanJsonTokens(text);
  const stringRanges = new Map<
    number,
    ReturnType<typeof findMergedMatchRanges>
  >();
  const numericTokens = new Set<number>();
  const identityOffsetTokens = new Set<number>();
  let anyKeyMatched = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    if (token.kind === 'string') {
      const raw = text.slice(token.start + 1, token.end);
      const escaped = raw.includes('\\');
      const searchable = escaped
        ? decodeJsonStringToken(text, token.start + 1, token.end, false).decoded
        : raw;
      const ranges = findMergedMatchRanges(searchable, values);
      if (ranges.length === 0) continue;
      stringRanges.set(index, ranges);
      if (!escaped) identityOffsetTokens.add(index);
      if (isJsonObjectKey(text, token.end)) anyKeyMatched = true;
      continue;
    }
    if (
      findMergedMatchRanges(text.slice(token.start, token.end), values).length >
      0
    )
      numericTokens.add(index);
  }
  if (stringRanges.size === 0 && numericTokens.size === 0) return text;
  const scopeIds = anyKeyMatched
    ? scopeIdsForTokens(text, tokens)
    : ([] as number[]);
  const allocator = new MaskedKeyAllocator();
  if (anyKeyMatched) {
    tokens.forEach((token, index) => {
      if (token.kind !== 'string') return;
      if (!isJsonObjectKey(text, token.end)) return;
      const identity = decodeJsonStringToken(
        text,
        token.start + 1,
        token.end,
        false,
      ).decoded;
      allocator.reserveIn(scopeIds[index] ?? 0, identity);
    });
  }
  for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
    const token = tokens[tokenIndex];
    if (!token) continue;
    if (token.kind === 'string') {
      const ranges = stringRanges.get(tokenIndex);
      if (!ranges) continue;
      const contentStart = token.start + 1;
      const offsets: number[] | undefined = identityOffsetTokens.has(tokenIndex)
        ? undefined
        : decodeJsonStringToken(text, contentStart, token.end).offsets;
      const offsetAt = (decodedIndex: number): number =>
        offsets === undefined
          ? contentStart + decodedIndex
          : (offsets[decodedIndex] ?? token.end);
      if (isJsonObjectKey(text, token.end)) {
        let content = '';
        let cursor = token.start + 1;
        for (const range of ranges) {
          content += text.slice(cursor, offsetAt(range.start)) + '***';
          cursor = offsetAt(range.end);
        }
        content += text.slice(cursor, token.end);
        const scopeId = scopeIds[tokenIndex] ?? 0;
        splices.push({
          start: token.start + 1,
          end: token.end,
          replacement: allocator.allocateIn(
            scopeId,
            content,
            decodeJsonKeyIdentity(content),
          ),
        });
        continue;
      }
      for (const range of ranges) {
        splices.push({
          start: offsetAt(range.start),
          end: offsetAt(range.end),
          replacement: '***',
        });
      }
      continue;
    }
    if (numericTokens.has(tokenIndex)) {
      splices.push({
        start: token.start,
        end: token.end,
        replacement: '"***"',
      });
    }
  }
  if (splices.length === 0) return text;

  redactionWorkCounters.recordPasses += 1;
  let output = '';
  let cursor = 0;
  for (const splice of splices) {
    output += text.slice(cursor, splice.start) + splice.replacement;
    cursor = splice.end;
  }
  return output + text.slice(cursor);
}

function scopeIdsForTokens(
  text: string,
  tokens: readonly JsonToken[],
): number[] {
  redactionWorkCounters.scopeScans += 1;
  const stringSpans = tokens
    .filter((token) => token.kind === 'string')
    .map((token) => ({ start: token.start, end: token.end + 1 }));
  const scopeIds: number[] = [];
  const stack: number[] = [];
  let nextScopeId = 0;
  let tokenIndex = 0;
  let spanIndex = 0;
  let index = 0;
  while (index < text.length) {
    while (
      tokenIndex < tokens.length &&
      (tokens[tokenIndex]?.start ?? Infinity) === index
    ) {
      scopeIds.push(stack[stack.length - 1] ?? 0);
      tokenIndex += 1;
    }
    const span = stringSpans[spanIndex];
    if (span && span.start === index) {
      index = span.end;
      spanIndex += 1;
      continue;
    }
    const character = text[index] ?? '';
    if (character === '{') {
      nextScopeId += 1;
      stack.push(nextScopeId);
    } else if (character === '}') {
      stack.pop();
    }
    index += 1;
  }
  while (tokenIndex < tokens.length) {
    scopeIds.push(stack[stack.length - 1] ?? 0);
    tokenIndex += 1;
  }
  return scopeIds;
}

function isJsonObjectKey(text: string, closingQuote: number): boolean {
  for (let index = closingQuote + 1; index < text.length; index += 1) {
    const character = text[index] ?? '';
    if (
      character === ' ' ||
      character === '\t' ||
      character === '\r' ||
      character === '\n'
    )
      continue;
    return character === ':';
  }
  return false;
}

interface JsonToken {
  readonly kind: 'string' | 'number';
  readonly start: number;
  readonly end: number;
}

function scanJsonTokens(text: string): JsonToken[] {
  const tokens: JsonToken[] = [];
  let index = 0;
  while (index < text.length) {
    const character = text[index] ?? '';
    if (character === '"') {
      const start = index;
      index += 1;
      while (index < text.length) {
        const inner = text[index] ?? '';
        if (inner === '\\') {
          index += 2;
          continue;
        }
        if (inner === '"') break;
        index += 1;
      }
      tokens.push({ kind: 'string', start, end: index });
      index += 1;
      continue;
    }
    if (character === '-' || (character >= '0' && character <= '9')) {
      const start = index;
      index += 1;
      while (index < text.length) {
        const inner = text[index] ?? '';
        const isNumeric =
          (inner >= '0' && inner <= '9') ||
          inner === '.' ||
          inner === 'e' ||
          inner === 'E' ||
          inner === '+' ||
          inner === '-';
        if (!isNumeric) break;
        index += 1;
      }
      tokens.push({ kind: 'number', start, end: index });
      continue;
    }
    index += 1;
  }
  return tokens;
}

function decodeJsonStringToken(
  text: string,
  contentStart: number,
  contentEnd: number,
  withOffsets = true,
): { decoded: string; offsets: number[] } {
  if (withOffsets) redactionWorkCounters.offsetMapsBuilt += 1;
  let decoded = '';
  const offsets: number[] = [];
  let index = contentStart;
  while (index < contentEnd) {
    if (withOffsets) offsets.push(index);
    const character = text[index] ?? '';
    if (character !== '\\') {
      decoded += character;
      index += 1;
      continue;
    }
    const escape = text[index + 1] ?? '';
    if (escape === 'u') {
      decoded += String.fromCharCode(
        Number.parseInt(text.slice(index + 2, index + 6), 16),
      );
      index += 6;
      continue;
    }
    const simple: Record<string, string> = {
      n: '\n',
      t: '\t',
      r: '\r',
      b: '\b',
      f: '\f',
      '"': '"',
      '\\': '\\',
      '/': '/',
    };
    decoded += simple[escape] ?? escape;
    index += 2;
  }
  offsets.push(contentEnd);
  return { decoded, offsets };
}

export function redactSerializedJsonLine(
  line: string,
  secretValues: readonly string[],
): string {
  if (secretValues.length === 0) return line;
  return (
    redactJsonPreservingFormat(line, secretValues) ??
    redactValuesUnfiltered(
      line,
      withJsonEscapedVariants(
        secretValues.filter((value) => value.length >= 6),
      ),
    )
  );
}

export function redactValues(
  text: string,
  secretValues: readonly string[],
): string {
  const values = Array.from(
    new Set(
      withJsonEscapedVariants(
        secretValues.filter((value) => value.length >= 6),
      ),
    ),
  ).sort((left, right) => right.length - left.length);
  return redactValuesUnfiltered(text, values);
}

export function redactValuesUnfiltered(
  text: string,
  values: readonly string[],
): string {
  const ranges = findMergedMatchRanges(text, values);
  if (ranges.length === 0) return text;
  let cursor = 0;
  let output = '';
  for (const range of ranges) {
    output += text.slice(cursor, range.start) + '***';
    cursor = range.end;
  }
  return output + text.slice(cursor);
}

export function findMergedMatchRanges(
  text: string,
  values: readonly string[],
): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  if (values.length === 0) return ranges;
  let cursor = 0;
  const nextIndexCache = new Map<
    string,
    { index: number; searchedFrom: number }
  >();
  const nextIndexAtOrAfter = (value: string, from: number): number => {
    const cached = nextIndexCache.get(value);
    if (cached && from >= cached.searchedFrom) {
      if (cached.index === -1) return -1;
      if (cached.index >= from) return cached.index;
    }
    const found = text.indexOf(value, from);
    nextIndexCache.set(value, { index: found, searchedFrom: from });
    return found;
  };
  for (;;) {
    let match: { start: number; end: number } | null = null;
    for (const value of values) {
      const start = nextIndexAtOrAfter(value, cursor);
      if (start === -1) continue;
      if (match === null || start < match.start) {
        match = { start, end: start + value.length };
      }
    }
    if (match === null) break;
    match = extendMatchToFurthestOverlap(values, match, nextIndexAtOrAfter);
    ranges.push(match);
    cursor = match.end;
  }
  return ranges;
}

export function redactStructuredValue(
  value: unknown,
  secretValues: readonly string[],
): unknown {
  if (value === undefined) return undefined;
  const values = Array.from(
    new Set(secretValues.filter((candidate) => candidate.length >= 6)),
  );
  if (values.length === 0) return value;
  return redactStructuredNode(value, values);
}

function redactStructuredNode(
  node: unknown,
  values: readonly string[],
): unknown {
  if (typeof node === 'string') {
    return redactValues(node, values);
  }
  if (typeof node === 'number') {
    const text = String(node);
    const masked = redactValues(text, values);
    return masked === text ? node : masked;
  }
  if (Array.isArray(node)) {
    return node.map((item) => redactStructuredNode(item, values));
  }
  if (node !== null && typeof node === 'object') {
    const original = Object.entries(node);
    const reserved = new Set<string>(
      original
        .map(([key]) => key)
        .filter((key) => redactValues(key, values) === key),
    );
    const nextSuffix = new Map<string, number>();
    const entries: [string, unknown][] = [];
    for (const [key, entryValue] of original) {
      const candidateKey = redactValues(key, values);
      let redactedKey = candidateKey;
      if (candidateKey !== key) {
        let suffix = nextSuffix.get(candidateKey) ?? 1;
        while (reserved.has(redactedKey)) {
          redactionWorkCounters.maskedKeyCandidatesProbed += 1;
          redactedKey = `${candidateKey}__${suffix}`;
          suffix += 1;
        }
        nextSuffix.set(candidateKey, suffix);
        reserved.add(redactedKey);
      }
      entries.push([redactedKey, redactStructuredNode(entryValue, values)]);
    }
    return Object.fromEntries(entries);
  }
  return node;
}

export function describeJsonParseFailure(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const lineColumn = /line (\d+) column (\d+)/.exec(raw);
  if (lineColumn?.[1] !== undefined && lineColumn[2] !== undefined)
    return `invalid JSON at line ${lineColumn[1]} column ${lineColumn[2]}`;
  const position = /at position (\d+)/.exec(raw);
  if (position?.[1] !== undefined)
    return `invalid JSON at position ${position[1]}`;
  if (raw.startsWith('Unexpected end of JSON input'))
    return 'invalid JSON: unexpected end of input';
  if (/^Unexpected (token|non-whitespace character)/.test(raw))
    return 'invalid JSON: unexpected token';
  return 'invalid JSON';
}

export function normalizeSingleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function normalizedSecretRanges(
  text: string,
  secretValues: readonly string[],
): ReadonlyArray<{ start: number; end: number }> {
  const eligible = withJsonEscapedVariants(
    Array.from(new Set(secretValues.filter((value) => value.length >= 6))),
  );
  if (eligible.length === 0) return [];
  const expanded = Array.from(
    new Set([
      ...eligible,
      ...eligible
        .map((value) => normalizeSingleLine(value))
        .filter((value) => value.length > 0),
    ]),
  ).sort((left, right) => right.length - left.length);
  const projection = projectNormalizedOffsets(text);
  const projected = findMergedMatchRanges(projection.normalized, expanded);
  const whitespaceOnly = eligible.filter(
    (value) => normalizeSingleLine(value).length === 0,
  );
  const spans = [
    ...projected.map((range) => ({
      start: projection.starts[range.start] ?? text.length,
      end: projection.ends[range.end - 1] ?? text.length,
    })),
    ...findMergedMatchRanges(text, whitespaceOnly),
  ].sort((left, right) => left.start - right.start);
  if (spans.length === 0) return [];
  const merged: Array<{ start: number; end: number }> = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span.start < last.end) {
      if (span.end > last.end) last.end = span.end;
      continue;
    }
    merged.push({ start: span.start, end: span.end });
  }
  return merged;
}

export function redactNormalizedPreservingFormat(
  text: string,
  secretValues: readonly string[],
): string {
  const merged = normalizedSecretRanges(text, secretValues);
  let output = '';
  let cursor = 0;
  for (const span of merged) {
    output += text.slice(cursor, span.start) + '***';
    cursor = span.end;
  }
  return output + text.slice(cursor);
}

function projectNormalizedOffsets(text: string): {
  normalized: string;
  starts: number[];
  ends: number[];
} {
  const isWhitespace = (character: string): boolean => /\s/.test(character);
  let normalized = '';
  const starts: number[] = [];
  const ends: number[] = [];
  let index = 0;
  while (index < text.length && isWhitespace(text[index] ?? '')) index += 1;
  while (index < text.length) {
    if (isWhitespace(text[index] ?? '')) {
      const runStart = index;
      while (index < text.length && isWhitespace(text[index] ?? '')) index += 1;
      if (index >= text.length) break;
      normalized += ' ';
      starts.push(runStart);
      ends.push(index);
      continue;
    }
    normalized += text[index];
    starts.push(index);
    ends.push(index + 1);
    index += 1;
  }
  return { normalized, starts, ends };
}
