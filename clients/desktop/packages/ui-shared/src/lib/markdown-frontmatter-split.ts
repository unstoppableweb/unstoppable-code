const FRONTMATTER_RE = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?=\r?\n|$)/;

export interface MarkdownFrontmatterSplit {
  /** The text between the fences, or null when the text opens without one. */
  readonly frontmatter: string | null;
  /** What renders as markdown: everything after the closing fence. */
  readonly body: string;
}

/**
 * Splits a leading `---` fenced frontmatter block from the markdown body.
 * Without an opening fence the whole text is the body. This is the one
 * splitter for skill text: the file and skill views parse its frontmatter,
 * and the shared-skill byte screen reads the same body they render.
 */
export function splitMarkdownFrontmatter(
  raw: string,
): MarkdownFrontmatterSplit {
  const match = FRONTMATTER_RE.exec(raw);
  if (!match) return { frontmatter: null, body: raw };
  return {
    frontmatter: match[1] ?? '',
    body: raw.slice(match[0].length).replace(/^\r?\n/, ''),
  };
}
