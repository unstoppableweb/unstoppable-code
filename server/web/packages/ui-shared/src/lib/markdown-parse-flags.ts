import type { MarkdownToJSX } from 'markdown-to-jsx';

export const MARKDOWN_PARSE_FLAGS = {
  forceBlock: true,
  disableFrontmatter: true,
  disableParsingRawHTML: true,
  enforceAtxHeadings: true,
} as const satisfies MarkdownToJSX.Options;
