import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

interface PlainTextNode {
  readonly type: string;
  readonly value?: unknown;
  readonly alt?: unknown;
  readonly children?: readonly PlainTextNode[];
}

const BLOCK_CONTAINER_TYPES: ReadonlySet<string> = new Set([
  'blockquote',
  'list',
  'listItem',
  'root',
]);

const TABLE_CONTAINER_TYPES: ReadonlySet<string> = new Set([
  'table',
  'tableRow',
]);

const MARKDOWN_SYNTAX = /[\r\n\\`*_#[\]!<>|~&]|^\s*(?:[-+=]|\d+[.)])/;

const BLOCK_END_PUNCTUATION = /[.!?:;,…–—]["')\]]*$/;

const SILENT_NODE_TYPES: ReadonlySet<string> = new Set([
  'definition',
  'footnoteDefinition',
  'footnoteReference',
  'thematicBreak',
  'yaml',
]);

const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const HTML_TAG = /<[^>]*>/g;

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function nodeText(node: PlainTextNode): string {
  if (SILENT_NODE_TYPES.has(node.type)) return '';
  if (node.type === 'break') return ' ';
  if (node.type === 'html' && typeof node.value === 'string') {
    return node.value.replace(HTML_COMMENT, ' ').replace(HTML_TAG, ' ');
  }
  if (node.type === 'image' || node.type === 'imageReference') {
    return typeof node.alt === 'string' ? node.alt : '';
  }
  if (typeof node.value === 'string') return node.value;
  if (!node.children) return '';
  if (BLOCK_CONTAINER_TYPES.has(node.type)) {
    return joinBlocks(node.children.map(nodeText));
  }
  const separator = TABLE_CONTAINER_TYPES.has(node.type) ? ' ' : '';
  return node.children.map(nodeText).join(separator);
}

function joinBlocks(blocks: readonly string[]): string {
  let text = '';
  for (const block of blocks) {
    const trimmed = collapseWhitespace(block);
    if (trimmed.length === 0) continue;
    if (text.length === 0) {
      text = trimmed;
    } else {
      text += BLOCK_END_PUNCTUATION.test(text) ? ` ${trimmed}` : `. ${trimmed}`;
    }
  }
  return text;
}

export const MAX_PLAIN_TEXT_SOURCE_CHARS = 1000;

export function boundedMarkdownSource(markdown: string, limit: number): string {
  if (markdown.length <= limit) return markdown;
  const prefix = markdown.slice(0, limit + 1);
  const lastSpace = prefix.search(/\s\S*$/);
  return lastSpace > 0 ? prefix.slice(0, lastSpace) : prefix.slice(0, limit);
}

function parseToPlainText(markdown: string): string {
  if (!MARKDOWN_SYNTAX.test(markdown)) return collapseWhitespace(markdown);
  try {
    const tree = fromMarkdown(markdown, {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    });
    return collapseWhitespace(nodeText(tree));
  } catch {
    return collapseWhitespace(markdown);
  }
}

const PLAIN_TEXT_CACHE_LIMIT = 500;
const plainTextCache = new Map<string, string>();

export function markdownToPlainText(markdown: string): string {
  const source = boundedMarkdownSource(markdown, MAX_PLAIN_TEXT_SOURCE_CHARS);
  const cached = plainTextCache.get(source);
  if (cached !== undefined) {
    plainTextCache.delete(source);
    plainTextCache.set(source, cached);
    return cached;
  }
  const text = parseToPlainText(source);
  if (plainTextCache.size >= PLAIN_TEXT_CACHE_LIMIT) {
    const oldest = plainTextCache.keys().next();
    if (!oldest.done) plainTextCache.delete(oldest.value);
  }
  plainTextCache.set(source, text);
  return text;
}

export function markdownDescriptionToPlainText(
  markdown: string | null | undefined,
): string | undefined {
  if (!markdown) return undefined;
  const text = markdownToPlainText(markdown);
  return text.length > 0 ? text : undefined;
}

export function hasMarkdownDescriptionText(
  markdown: string | null | undefined,
): markdown is string {
  if (!markdown) return false;
  if (markdownToPlainText(markdown).length > 0) return true;
  return markdown.length > MAX_PLAIN_TEXT_SOURCE_CHARS;
}

const FIRST_LINE_SCAN_LIMIT = 50;

export function firstMarkdownLine(markdown: string): string {
  const lines = markdown.split(/\r?\n/, FIRST_LINE_SCAN_LIMIT);
  for (const line of lines) {
    if (line.trim() === '') continue;
    const text = markdownToPlainText(line);
    if (text.length > 0) return text;
  }
  return '';
}
