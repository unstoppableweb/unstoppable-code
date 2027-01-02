const INVOCATION_PATTERN =
  /(?:^|[^A-Za-z0-9_-])(\/[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)*|\$[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)*)(?=$|[^A-Za-z0-9._-])/g;

export interface InvocationToken {
  value: string;
  before: string;
  after: string;
  start: number;
}

export type InvocationTokenContext = Pick<
  InvocationToken,
  'value' | 'before' | 'after'
>;

export function extractInvocationTokens(value: string): InvocationToken[] {
  return Array.from(value.matchAll(INVOCATION_PATTERN)).flatMap((match) => {
    const rawInvocation = match[1];
    if (typeof rawInvocation !== 'string') return [];
    const invocationOffset = match[0].indexOf(rawInvocation);
    const invocationStart = (match.index ?? 0) + invocationOffset;
    if (
      rawInvocation.startsWith('/') &&
      value.slice(Math.max(0, invocationStart - 2), invocationStart) === ':/'
    ) {
      return [];
    }
    const invocation = rawInvocation.replace(/[.,;:!?]+$/, '');
    return [
      {
        value: invocation,
        start: invocationStart,
        before: value.slice(Math.max(0, invocationStart - 1), invocationStart),
        after: value.slice(
          invocationStart + rawInvocation.length,
          invocationStart + rawInvocation.length + 1,
        ),
      },
    ];
  });
}

export function isPathShapedInvocationToken(
  token: InvocationTokenContext,
): boolean {
  if (isExplicitPathInvocationToken(token)) return true;
  if (!token.value.startsWith('/')) return false;
  return /\.[A-Za-z0-9]{1,10}$/.test(token.value);
}

export function isExplicitPathInvocationToken(
  token: InvocationTokenContext,
): boolean {
  if (token.after === '/') return true;
  if (!token.value.startsWith('/')) return false;
  return ['/', '=', '.', '~'].includes(token.before);
}

export interface PipelineReferenceToken {
  kind: 'uuid' | 'name';
  text: string;
  start: number;
}

const UUID_REFERENCE_PATTERN =
  /(?<![A-Za-z0-9_-])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9_-])/gi;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

export function extractPipelineReferenceTokens(
  text: string,
  names: readonly string[],
): PipelineReferenceToken[] {
  const tokens: PipelineReferenceToken[] = [];
  for (const match of Array.from(text.matchAll(UUID_REFERENCE_PATTERN))) {
    tokens.push({ kind: 'uuid', text: match[0], start: match.index ?? 0 });
  }
  const uniqueNames = Array.from(new Set(names)).filter(
    (name) => name.trim().length > 0,
  );
  for (const name of uniqueNames) {
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}_])${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`,
      'gu',
    );
    for (const match of Array.from(text.matchAll(pattern))) {
      tokens.push({ kind: 'name', text: match[0], start: match.index ?? 0 });
    }
  }
  return tokens.sort(
    (left, right) =>
      left.start - right.start ||
      Number(left.kind === 'name') - Number(right.kind === 'name'),
  );
}
