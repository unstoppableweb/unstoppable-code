import * as yaml from 'js-yaml';

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/;

function isFrontmatterRecord(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === '[object Object]';
}

/**
 * Front matter and body, as Electron main's `parseFrontmatterAndBody` splits
 * them: malformed metadata reads as none, its block still stripped.
 */
function parseFrontmatterAndBody(raw: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const match = raw.match(FRONTMATTER_RE);
  if (!match) return { frontmatter: {}, body: raw };
  let frontmatter: Record<string, unknown> = {};
  try {
    const parsed: unknown = yaml.load(match[1] ?? '');
    if (isFrontmatterRecord(parsed)) frontmatter = parsed;
  } catch {
    // Keep the body-stripping behavior, but ignore malformed metadata.
  }
  return {
    frontmatter,
    body: raw.slice(match[0].length).replace(/^\r?\n/, ''),
  };
}

export interface RoutedMemoryContent {
  scope: 'user' | 'workspace';
  modified: string;
  content: string;
}

function frontmatterModified(value: unknown, fallback: Date): string {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString();
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }
  return fallback.toISOString();
}

export function routeClaudeMemoryContent(
  raw: string,
  fileMtime: Date,
): RoutedMemoryContent {
  const parsed = parseFrontmatterAndBody(raw);
  return {
    scope: parsed.frontmatter.type === 'user' ? 'user' : 'workspace',
    modified: frontmatterModified(parsed.frontmatter.modified, fileMtime),
    content: parsed.body,
  };
}

export function routeCodexMemoryContent(
  raw: string,
  fileMtime: Date,
): RoutedMemoryContent {
  return {
    scope: 'user',
    modified: fileMtime.toISOString(),
    content: raw,
  };
}
