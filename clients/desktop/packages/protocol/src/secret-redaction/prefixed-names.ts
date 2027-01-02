import {
  LATER_PLACEHOLDER_SOURCE,
  SECRET_ASSIGNMENT_KEYS_SOURCE,
} from './index';

const KEYS = SECRET_ASSIGNMENT_KEYS_SOURCE.toUpperCase();
const NAME = `(?:(?<![A-Za-z0-9_])|(?<=\\\\[nrt]))(?!OLDPWD=)[A-Z0-9_]*(?:${KEYS})[\\d_]*=`;
const PREFIXED_VALUE = new RegExp(
  `(${NAME})(?!(?:${LATER_PLACEHOLDER_SOURCE})+(?:[\\s&"']|$))[^\\s&"']+`,
  'g',
);
const EQUALS_OR_ESCAPE = /=|\\u/;
const JSON_CLOSERS = new Map([
  ['"', '"'],
  ['[', ']'],
  ['{', '}'],
]);
const KEPT_TAG = /(<\/[A-Za-z][\w:-]*>|<local_memory\b)/;

function parsesAsJson(text: string): boolean {
  const trimmed = text.trim();
  const closer = JSON_CLOSERS.get(trimmed.charAt(0));
  if (closer === undefined || !trimmed.endsWith(closer)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function hideInJson(json: string): string {
  let result = '';
  let copied = 0;
  let start: number | undefined;
  for (const { 0: token, index } of json.matchAll(/\\.|"/g)) {
    if (token !== '"') continue;
    if (start === undefined) {
      start = index;
      continue;
    }
    const literal = json.slice(start, index + 1);
    const text: unknown = EQUALS_OR_ESCAPE.test(literal)
      ? JSON.parse(literal)
      : '';
    const hidden = typeof text === 'string' ? hidePrefixedValues(text) : text;
    if (hidden !== text) {
      result += json.slice(copied, start) + JSON.stringify(hidden);
      copied = index + 1;
    }
    start = undefined;
  }
  return result + json.slice(copied);
}

export function hidePrefixedValues(text: string): string {
  if (!EQUALS_OR_ESCAPE.test(text)) return text;
  if (parsesAsJson(text)) return hideInJson(text);
  if (text.includes('\n'))
    return text.split('\n').map(hidePrefixedValues).join('\n');
  return text
    .split(KEPT_TAG)
    .map((part) => part.replace(PREFIXED_VALUE, '$1<redacted>'))
    .join('');
}
