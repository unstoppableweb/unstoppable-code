import { parseBoundedFrontmatterRecord } from './plugin-read-storage';

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/;

export function parseFrontmatter(
  content: string,
): Record<string, unknown> | null {
  const match = content.match(FRONTMATTER_RE);
  const source = match?.[1];
  if (source === undefined) return null;
  try {
    return parseBoundedFrontmatterRecord(source);
  } catch {
    return null;
  }
}

export function parseFrontmatterAndBody(raw: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const match = raw.match(FRONTMATTER_RE);
  const source = match?.[1];
  if (source === undefined || match === null) {
    return { frontmatter: {}, body: raw };
  }
  let frontmatter: Record<string, unknown> = {};
  try {
    const parsed = parseBoundedFrontmatterRecord(source);
    if (parsed) frontmatter = parsed;
  } catch {}
  return {
    frontmatter,
    body: raw.slice(match[0].length).replace(/^\r?\n/, ''),
  };
}
