const REDACTED = '<redacted>';

export const CANOPY_ISSUED_TOKEN_SOURCE =
  '(?<![A-Za-z0-9])(?:csk|cwc|camcp_(?:at|rt|ac))_(?=[a-z0-9_-]{0,42}[A-Z])[A-Za-z0-9_-]{20}[A-Za-z0-9_-]*';

export const SECRET_ASSIGNMENT_KEYS_SOURCE =
  'api[_-]?key|access[_-]?key|secret[_-]?access[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|pwd';

export const CREDENTIAL_HEADER_NAMES = [
  'Authorization',
  'Proxy-Authorization',
  'Cookie',
  'Set-Cookie',
  'X-Api-Key',
  'X-Auth-Token',
  'X-Amz-Security-Token',
] as const;

const LATER_PLACEHOLDERS = [
  REDACTED,
  '<redacted-email>',
  '<redacted-ip>',
  '<user-home>',
  '<CONNECTION_STRING>',
  '<API_KEY>',
  '<SECRET>',
  '<TOKEN>',
] as const;

export const LATER_PLACEHOLDER_SOURCE = LATER_PLACEHOLDERS.join('|');

function notPlaceholdersBefore(end: string, lead = ''): string {
  return `(?!${lead}(?:${LATER_PLACEHOLDER_SOURCE})+(?:${end}|$))`;
}

export interface RedactionPass {
  readonly pattern: RegExp;
  readonly replacement:
    | string
    | ((match: string, target: string | undefined) => string);
  readonly secretGroup?: number;
}

function replaceTarget(
  replacement: string,
): (match: string, target: string | undefined) => string {
  return (match, target) => (target === undefined ? match : replacement);
}

const SECRET_REDACTION_PASSES: ReadonlyArray<RedactionPass> = [
  {
    pattern:
      /(-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----)|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*/g,
    replacement: replaceTarget('<redacted-private-key>'),
    secretGroup: 1,
  },
  {
    pattern:
      /(\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)|\beyJ[A-Za-z0-9_-]*/g,
    replacement: replaceTarget('<redacted-jwt>'),
    secretGroup: 1,
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20}[A-Za-z0-9_]*/g,
    replacement: '<redacted-token>',
  },
  {
    pattern: /\bgh[opusr]_[A-Za-z0-9]{20}[A-Za-z0-9]*/g,
    replacement: '<redacted-token>',
  },
  {
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10}[A-Za-z0-9-]*/g,
    replacement: '<redacted-token>',
  },
  {
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: '<redacted-aws-key>',
  },
  {
    pattern: /\bsk-[A-Za-z0-9_-]{16}[A-Za-z0-9_-]*/g,
    replacement: '<redacted-token>',
  },
  {
    pattern: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16}[A-Za-z0-9]*/g,
    replacement: '<redacted-token>',
  },
  {
    pattern: new RegExp(CANOPY_ISSUED_TOKEN_SOURCE, 'g'),
    replacement: '<redacted-token>',
  },
  {
    pattern: new RegExp(
      `\\b(${CREDENTIAL_HEADER_NAMES.join('|')})\\s*:${notPlaceholdersBefore('[\\r\\n]', '\\s*')}\\s*([^\\r\\n]+)`,
      'gi',
    ),
    replacement: `$1: ${REDACTED}`,
    secretGroup: 2,
  },
  {
    pattern: /\bBearer\s+([A-Za-z0-9._~+/-]+=*)/g,
    replacement: `Bearer ${REDACTED}`,
    secretGroup: 1,
  },
  {
    pattern: new RegExp(
      `(["']?(?:${SECRET_ASSIGNMENT_KEYS_SOURCE})["']?\\s*:\\s*["']?)${notPlaceholdersBefore(`["',}\\]\\s]`)}([^"',}\\]\\s]+)`,
      'gi',
    ),
    replacement: `$1${REDACTED}`,
    secretGroup: 2,
  },
  {
    pattern: new RegExp(
      `\\b(${SECRET_ASSIGNMENT_KEYS_SOURCE})=${notPlaceholdersBefore(`[\\s&"']`)}([^\\s&"']+)`,
      'gi',
    ),
    replacement: `$1=${REDACTED}`,
    secretGroup: 2,
  },
];

const PII_REDACTION_PASSES: ReadonlyArray<RedactionPass> = [
  {
    pattern:
      /(\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b)|\b[A-Za-z0-9._%+-]{16}[A-Za-z0-9._%+-]*/g,
    replacement: replaceTarget('<redacted-email>'),
  },
  {
    pattern:
      /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g,
    replacement: '<redacted-ip>',
  },
  {
    pattern: /\/Users\/(?!<)[^/\s)]+/g,
    replacement: '<user-home>',
  },
  {
    pattern: /\/home\/(?!<)[^/\s)]+/g,
    replacement: '<user-home>',
  },
  {
    pattern:
      /([A-Za-z0-9]*[A-Za-z]:\\Users\\(?!<)[^\\\s)]+)|[A-Za-z0-9]{16}[A-Za-z0-9]*/g,
    replacement: replaceTarget('<user-home>'),
  },
];

export const REDACTION_PASSES: ReadonlyArray<RedactionPass> = [
  ...SECRET_REDACTION_PASSES,
  ...PII_REDACTION_PASSES,
];

export function redactSecrets(text: string): string {
  if (text.length === 0) {
    return text;
  }
  return REDACTION_PASSES.reduce(
    (current, { pattern, replacement }) =>
      typeof replacement === 'string'
        ? current.replace(pattern, replacement)
        : current.replace(pattern, replacement),
    text,
  );
}

export interface SecretSpan {
  readonly start: number;
  readonly end: number;
}

export function findSecretSpans(text: string): SecretSpan[] {
  if (text.length === 0) return [];
  const spans: SecretSpan[] = [];
  for (const { pattern, secretGroup = 0 } of SECRET_REDACTION_PASSES) {
    if (text.search(pattern) < 0) continue;
    const scan = new RegExp(pattern.source, pattern.flags);
    for (const match of text.matchAll(scan)) {
      const secret = match[secretGroup];
      if (secret === undefined || secret.length === 0) continue;
      const end = (match.index ?? 0) + match[0].length;
      spans.push({ start: end - secret.length, end });
    }
  }
  spans.sort((left, right) => left.start - right.start || right.end - left.end);
  const merged: SecretSpan[] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.start < last.end) {
      merged[merged.length - 1] = {
        start: last.start,
        end: Math.max(last.end, span.end),
      };
      continue;
    }
    merged.push(span);
  }
  return merged;
}

export function looksLikeSecret(text: string): boolean {
  return findSecretSpans(text).length > 0;
}
