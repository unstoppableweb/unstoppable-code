import type { Query } from './types';

const MAX_LEXICAL_TEXT_CHARS = 300;

const MAX_SELECTIVE_TERMS = 12;

const SANITIZED_TERM_PATTERN = /^[a-z0-9_][a-z0-9_.-]*$/;

const MIN_LONG_TOKEN_CHARS = 5;

export function lexicalQueryText(query: Query): string {
  const explicit = (query.lexicalText ?? '').trim();
  if (explicit !== '') return explicit.slice(0, MAX_LEXICAL_TEXT_CHARS);
  for (const line of query.text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed !== '') return trimmed.slice(0, MAX_LEXICAL_TEXT_CHARS);
  }
  return '';
}

function isCamelCase(token: string): boolean {
  return /[a-z][A-Z]/.test(token);
}

function camelParts(token: string): string[] {
  return token
    .split(/(?=[A-Z])/)
    .map((part) => part.toLowerCase())
    .filter((part) => part !== '');
}

export function selectiveTerms(text: string): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string): void => {
    if (terms.length >= MAX_SELECTIVE_TERMS) return;
    if (candidate.length < 3) return;
    if (!SANITIZED_TERM_PATTERN.test(candidate)) return;
    if (seen.has(candidate)) return;
    seen.add(candidate);
    terms.push(candidate);
  };
  for (const raw of text.split(/\s+/)) {
    if (terms.length >= MAX_SELECTIVE_TERMS) break;
    const token = raw
      .replace(/^[^a-zA-Z0-9]+/, '')
      .replace(/[^a-zA-Z0-9]+$/, '');
    if (token === '') continue;
    const selective =
      isCamelCase(token) ||
      token.includes('_') ||
      /[a-zA-Z0-9]-[a-zA-Z0-9]/.test(token) ||
      /[a-zA-Z0-9]\.[a-zA-Z0-9]/.test(token) ||
      /[0-9]/.test(token) ||
      token.length >= MIN_LONG_TOKEN_CHARS;
    if (!selective) continue;
    push(token.toLowerCase());
    if (isCamelCase(token)) {
      for (const part of camelParts(token)) {
        if (part.length >= MIN_LONG_TOKEN_CHARS) push(part);
      }
    }
  }
  return terms;
}
