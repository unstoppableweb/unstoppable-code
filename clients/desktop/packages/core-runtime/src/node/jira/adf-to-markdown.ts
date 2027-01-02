import { isJiraRecord } from './client';

const MAX_DEPTH = 64;
const MAX_NODES = 50_000;
const MAX_TABLE_COLUMNS = 64;
const MAX_MARKDOWN_LENGTH = 262_144;

interface AdfNode {
  readonly type: string;
  readonly attrs: Readonly<Record<string, unknown>>;
  readonly text: string;
  readonly marks: readonly AdfMark[];
  readonly content: readonly AdfNode[];
}

interface AdfMark {
  readonly type: string;
  readonly href: string | null;
}

type InlineRun = Pick<AdfNode, 'text' | 'marks'>;

const INLINE_TYPES = new Set([
  'text',
  'hardBreak',
  'mention',
  'emoji',
  'date',
  'status',
  'inlineCard',
  'mediaInline',
  'placeholder',
  'inlineExtension',
]);

const PANEL_LABELS: Readonly<Record<string, string>> = {
  note: 'Note',
  warning: 'Warning',
  error: 'Error',
  success: 'Success',
};

const EMPHASIS: readonly (readonly [type: string, marker: string])[] = [
  ['em', '*'],
  ['strong', '**'],
  ['strike', '~~'],
];

function parseMarks(value: unknown): AdfMark[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isJiraRecord).flatMap((mark) =>
    typeof mark.type === 'string'
      ? [
          {
            type: mark.type,
            href:
              isJiraRecord(mark.attrs) && typeof mark.attrs.href === 'string'
                ? mark.attrs.href
                : null,
          },
        ]
      : [],
  );
}

function parseNode(
  value: unknown,
  depth: number,
  budget: { nodes: number },
): AdfNode | null {
  if (
    depth > MAX_DEPTH ||
    budget.nodes <= 0 ||
    !isJiraRecord(value) ||
    typeof value.type !== 'string'
  )
    return null;
  budget.nodes -= 1;
  const children: unknown[] = Array.isArray(value.content) ? value.content : [];
  return {
    type: value.type,
    attrs: isJiraRecord(value.attrs) ? value.attrs : {},
    text: typeof value.text === 'string' ? value.text : '',
    marks: parseMarks(value.marks),
    content: children.flatMap(
      (child) => parseNode(child, depth + 1, budget) ?? [],
    ),
  };
}

function attr(node: AdfNode, ...names: readonly string[]): string {
  for (const name of names) {
    const value = node.attrs[name];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return '';
}

function spanOf(node: AdfNode, name: 'colspan' | 'rowspan'): number {
  const value = node.attrs[name];
  return typeof value === 'number' && Number.isInteger(value)
    ? Math.min(Math.max(value, 1), MAX_TABLE_COLUMNS)
    : 1;
}

function longestBackticks(text: string): number {
  let longest = 0;
  for (const [run] of text.matchAll(/`+/g))
    longest = Math.max(longest, run.length);
  return longest;
}

function inlineCode(text: string): string {
  const fence = '`'.repeat(longestBackticks(text) + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

function wrapped(text: string, wrap: (inner: string) => string): string {
  const inner = text.trim();
  if (inner === '') return text;
  const start = text.indexOf(inner);
  return `${text.slice(0, start)}${wrap(inner)}${text.slice(start + inner.length)}`;
}

function linkTarget(href: string): string {
  const encoded = href.replace(/[\s<>]/g, (character) =>
    encodeURIComponent(character),
  );
  return /[()]/.test(encoded) ? `<${encoded}>` : encoded;
}

function escapedLabel(text: string): string {
  return text.replace(/[[\]\\]/g, '\\$&');
}

function markedText({ text, marks }: InlineRun): string {
  const href = marks.find((mark) => mark.type === 'link')?.href ?? null;
  const linked = href !== null && href !== text;
  const has = (type: string): boolean =>
    marks.some((mark) => mark.type === type);
  const styled = EMPHASIS.reduce(
    (out, [type, marker]) =>
      has(type) ? wrapped(out, (inner) => `${marker}${inner}${marker}`) : out,
    has('code') && text !== ''
      ? inlineCode(text)
      : linked
        ? escapedLabel(text)
        : text,
  );
  return !linked
    ? styled
    : wrapped(styled, (inner) => `[${inner}](${linkTarget(href)})`);
}

function dateText(node: AdfNode): string {
  const time = Number(node.attrs.timestamp);
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
}

function attachmentText(node: AdfNode): string {
  const url = attr(node, 'url');
  const name = attr(node, 'alt', '__fileName');
  if (url !== '') return `![${escapedLabel(name)}](${linkTarget(url)})`;
  return name === '' ? '[Attachment]' : `[Attachment: ${name}]`;
}

function inlineText(node: AdfNode): string {
  switch (node.type) {
    case 'text':
      return node.text;
    case 'hardBreak':
      return '\n';
    case 'mention': {
      const name = attr(node, 'text').replace(/^@/, '');
      return name === '' ? '@unknown' : `@${name}`;
    }
    case 'emoji':
      return attr(node, 'text', 'shortName');
    case 'date':
      return dateText(node);
    case 'status':
    case 'placeholder':
    case 'inlineExtension':
      return attr(node, 'text');
    case 'inlineCard':
      return attr(node, 'url');
    case 'mediaInline':
      return attachmentText(node);
    default:
      return inline(node.content);
  }
}

function sameMarks(left: AdfNode, right: InlineRun): boolean {
  return JSON.stringify(left.marks) === JSON.stringify(right.marks);
}

function inline(nodes: readonly AdfNode[]): string {
  const runs: InlineRun[] = [];
  for (const node of nodes) {
    const text = inlineText(node);
    const last = runs[runs.length - 1];
    if (last && sameMarks(node, last))
      runs[runs.length - 1] = { text: last.text + text, marks: last.marks };
    else runs.push({ text, marks: node.marks });
  }
  return runs.map(markedText).join('');
}

function prefixed(text: string, first: string, rest: string): string {
  return text
    .split('\n')
    .map(
      (line, index) =>
        `${index === 0 ? first : line === '' ? rest.trimEnd() : rest}${line}`,
    )
    .join('\n');
}

function listItem(node: AdfNode, marker: string): string {
  return prefixed(
    blocks(
      node.content,
      node.content.filter((child) => child.type === 'paragraph').length > 1
        ? '\n\n'
        : '\n',
    ),
    marker,
    ' '.repeat(marker.length),
  );
}

function listStart(node: AdfNode): number {
  const { order } = node.attrs;
  return typeof order === 'number' && Number.isInteger(order) && order >= 0
    ? order
    : 1;
}

function taskMarker(node: AdfNode): string {
  if (node.type === 'decisionItem') return '- ';
  return node.attrs.state === 'DONE' ? '- [x] ' : '- [ ] ';
}

function codeBlock(node: AdfNode): string {
  const code = inline(node.content);
  const fence = '`'.repeat(Math.max(3, longestBackticks(code) + 1));
  const language = attr(node, 'language').replace(/[^\w+#.-]/g, '');
  return `${fence}${language}\n${code}\n${fence}`;
}

function joinedLines(text: string, separator: string): string {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join(separator);
}

function cellText(node: AdfNode): string {
  const parts = node.content.map((child) =>
    child.type === 'codeBlock'
      ? inline(child.content)
          .split('\n')
          .map((line) => (line === '' ? '' : inlineCode(line)))
          .join('\n')
      : block(child),
  );
  return joinedLines(parts.join('\n').replace(/\|/g, '\\|'), '<br>');
}

function table(node: AdfNode): string {
  const rows: string[][] = [];
  const spanning: number[] = [];
  for (const row of node.content) {
    const cells: string[] = [];
    const fillSpanned = (): void => {
      while ((spanning[cells.length] ?? 0) > 0) {
        spanning[cells.length] -= 1;
        cells.push('');
      }
    };
    for (const cell of row.content) {
      fillSpanned();
      const text = cellText(cell);
      for (let column = 0; column < spanOf(cell, 'colspan'); column += 1) {
        spanning[cells.length] = spanOf(cell, 'rowspan') - 1;
        cells.push(column === 0 ? text : '');
      }
    }
    fillSpanned();
    rows.push(cells.slice(0, MAX_TABLE_COLUMNS));
  }
  const width = Math.max(0, ...rows.map((row) => row.length));
  if (width === 0) return '';
  const line = (cells: readonly string[]): string =>
    `| ${Array.from({ length: width }, (_, index) => cells[index] ?? '').join(' | ')} |`;
  const hasHeader =
    node.content[0]?.content.every((cell) => cell.type === 'tableHeader') ??
    false;
  const [head = [], ...body] = hasHeader ? rows : [[], ...rows];
  return [
    line(head),
    line(Array.from({ length: width }, () => '---')),
    ...body.map(line),
  ].join('\n');
}

function quoted(node: AdfNode, label?: string): string {
  const body = blocks(node.content);
  return prefixed(
    label === undefined ? body : `**${label}**\n\n${body}`,
    '> ',
    '> ',
  );
}

function block(node: AdfNode): string {
  switch (node.type) {
    case 'heading': {
      const { level } = node.attrs;
      const depth =
        typeof level === 'number' ? Math.min(Math.max(level, 1), 6) : 1;
      return `${'#'.repeat(depth)} ${joinedLines(inline(node.content), ' ')}`;
    }
    case 'bulletList':
      return node.content.map((item) => listItem(item, '- ')).join('\n');
    case 'orderedList':
      return node.content
        .map((item, index) =>
          listItem(item, `${String(listStart(node) + index)}. `),
        )
        .join('\n');
    case 'taskList':
    case 'decisionList':
      return node.content
        .map((item) =>
          item.type === 'taskList'
            ? prefixed(block(item), '  ', '  ')
            : prefixed(blocks(item.content), taskMarker(item), '  '),
        )
        .join('\n');
    case 'codeBlock':
      return codeBlock(node);
    case 'blockquote':
      return quoted(node);
    case 'panel':
      return quoted(node, PANEL_LABELS[attr(node, 'panelType')] ?? 'Info');
    case 'rule':
      return '---';
    case 'table':
      return table(node);
    case 'media':
      return attachmentText(node);
    case 'blockCard':
    case 'embedCard':
      return attr(node, 'url');
    case 'expand':
    case 'nestedExpand': {
      const title = attr(node, 'title');
      const body = blocks(node.content);
      return title === '' ? body : `**${title}**\n\n${body}`;
    }
    default:
      return node.content.length === 0
        ? attr(node, 'text')
        : blocks(node.content);
  }
}

function blocks(nodes: readonly AdfNode[], separator = '\n\n'): string {
  const parts: string[] = [];
  let pending: AdfNode[] = [];
  const flush = (): void => {
    if (pending.length > 0) parts.push(inline(pending));
    pending = [];
  };
  for (const node of nodes) {
    if (INLINE_TYPES.has(node.type)) {
      pending.push(node);
      continue;
    }
    flush();
    parts.push(block(node));
  }
  flush();
  return parts.filter((part) => part.trim() !== '').join(separator);
}

export function jiraDocumentToMarkdown(
  document: unknown,
  redact: (text: string) => string = (text) => text,
): string | null {
  const root = parseNode(document, 0, { nodes: MAX_NODES });
  const markdown = redact(
    typeof document === 'string'
      ? document
      : root === null
        ? ''
        : blocks(root.content),
  ).trim();
  if (markdown === '') return null;
  return markdown.length > MAX_MARKDOWN_LENGTH
    ? `${markdown.slice(0, MAX_MARKDOWN_LENGTH)}…`
    : markdown;
}
