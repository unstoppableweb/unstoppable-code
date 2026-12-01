import type { Query } from './types';

/**
 * Hard cap on the text lexical lanes may score against. Per-row lexical
 * scoring (trigram `similarity()`, `word_similarity()`) is O(corpus × query
 * length), so the only scale-independent contract is that lexical lanes never
 * see more than a short, bounded string.
 */
const MAX_LEXICAL_TEXT_CHARS = 300;

/** Upper bound on distinct terms `selectiveTerms` returns. */
const MAX_SELECTIVE_TERMS = 12;

/**
 * Sanitized-term charset shared with the store's defensive re-filter: safe to
 * interpolate into `to_tsquery('simple', ...)` joined with `|` and to compare
 * against `normalized_name`/`aliases`.
 */
const SANITIZED_TERM_PATTERN = /^[a-z0-9_][a-z0-9_.-]*$/;

/**
 * Length at which a plain word (no separators/case/digits) still counts as
 * selective, and the minimum length for a camelCase fragment to be emitted on
 * its own.
 */
const MIN_LONG_TOKEN_CHARS = 5;

/**
 * The ONLY text lexical lanes may score against.
 *
 * Returns `query.lexicalText` trimmed when non-empty, otherwise the first
 * non-empty line of `query.text` (the enriched multi-line query puts the
 * human-typed `repo — worktree — userMessage` summary on line one, followed by
 * "Earlier requests: ..." and "Task: ..." context lines that only semantic
 * stages should see). Either source is capped at 300 characters.
 */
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

/** Split a camelCase/PascalCase token into its lowercase word parts. */
function camelParts(token: string): string[] {
  return token
    .split(/(?=[A-Z])/)
    .map((part) => part.toLowerCase())
    .filter((part) => part !== '');
}

/**
 * Extract up to 12 distinct lowercase identifier-ish tokens from short query
 * text for exact/FTS matching.
 *
 * Heuristics (deterministic, first-occurrence order):
 * - The text is split on whitespace; each raw token is stripped of leading and
 *   trailing non-alphanumeric characters (so `"config.ts",` yields
 *   `config.ts`) while interior `_`, `-`, and `.` survive.
 * - A token is selective when it looks identifier-ish: it contains camelCase
 *   (a lowercase letter followed by an uppercase one), snake_case (`_`),
 *   kebab-case (`-` between alphanumerics), a dot between alphanumerics, any
 *   digit, or is at least 5 characters long.
 * - Tokens are lowercased and must match `/^[a-z0-9_][a-z0-9_.-]*$/` after
 *   lowercasing; tokens that do not (unicode, apostrophes, etc.) are dropped.
 * - Stop-ish short words are dropped: anything shorter than 3 characters.
 * - camelCase tokens additionally contribute their lowercase parts (only
 *   parts of length >= 5) after the joined original, e.g.
 *   `workspaceWorktreesUpdated` → `workspaceworktreesupdated`, `workspace`,
 *   `worktrees`, `updated`.
 */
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
