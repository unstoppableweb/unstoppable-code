import type { MarkdownToJSX } from 'markdown-to-jsx';

/**
 * The markdown-to-jsx flags that decide how user-authored markdown parses,
 * and so which link destinations a document renders. The renderer's
 * `DEFAULT_MARKDOWN_OPTIONS` and the shared-skill byte screen both spread
 * this one object, so the screen can never parse differently from what
 * people see.
 */
export const MARKDOWN_PARSE_FLAGS = {
  forceBlock: true,
  disableFrontmatter: true,
  disableParsingRawHTML: true,
  enforceAtxHeadings: true,
} as const satisfies MarkdownToJSX.Options;
