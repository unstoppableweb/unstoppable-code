import {
  BROWSER_PAGE_READ_LIMITS,
  type BrowserReadElementContent,
  type BrowserReadElementsField,
  type BrowserReadElementsItem,
} from '@canopy/execution-engine/types/browser';
import { sanitizeNavigationUrl } from '../actions/effects';
import type { NodeIdentity } from './frame-registry';
import type { BrowserPageModel, PageModelNode } from './model-types';
import { REDACTED_ATTRIBUTE_VALUE } from './model-semantics';

export interface ReadElementsFieldMatches {
  name: string;
  attributes: readonly string[];
  matches: readonly NodeIdentity[];
}

export interface ReadElementsPage {
  offset: number;
  limit: number;
  attributes: readonly string[];
}

export interface ReadElementsProjection {
  total: number;
  returned: number;
  truncated: boolean;
  nextOffset?: number;
  stoppedBy?: 'limit' | 'size';
  items: BrowserReadElementsItem[];
}

interface Budget {
  left: number;
}

const UNBOUNDED = (): Budget => ({ left: Number.POSITIVE_INFINITY });

function identityKey(identity: NodeIdentity): string {
  return `${identity.sessionId}\u0000${identity.frameId}\u0000${identity.loaderId}\u0000${identity.backendNodeId}`;
}

function sameDocument(left: PageModelNode, right: PageModelNode): boolean {
  return (
    left.identity.sessionId === right.identity.sessionId &&
    left.identity.frameId === right.identity.frameId &&
    left.identity.loaderId === right.identity.loaderId
  );
}

function subtree(
  model: BrowserPageModel,
  start: number,
): { members: Set<number>; order: number[]; end: number } {
  const root = model.nodes[start];
  const members = new Set<number>([start]);
  const order: number[] = [start];
  let index = start + 1;
  for (; root && index < model.nodes.length; index += 1) {
    const node = model.nodes[index];
    if (!node || !sameDocument(node, root)) continue;
    if (node.parentIndex === undefined || !members.has(node.parentIndex)) break;
    members.add(index);
    order.push(index);
  }
  return { members, order, end: index };
}

type Separator = '' | ' ' | '\n';

function separatorFor(node: PageModelNode): Separator {
  if (node.nodeType !== 1) return '';
  if (node.tagName === 'br') return '\n';
  const display = node.computedStyles.display ?? '';
  if (display === '' || display === 'inline' || display === 'contents')
    return '';
  if (
    display.startsWith('inline') ||
    display === 'table-cell' ||
    display === 'ruby'
  )
    return ' ';
  return '\n';
}

class TextBuilder {
  private text = '';
  private pending: Separator = '';
  truncated = false;

  constructor(private readonly limit: number) {}

  separate(separator: Separator): void {
    if (separator === '\n' || (separator === ' ' && this.pending === ''))
      this.pending = separator;
  }

  append(raw: string): void {
    if (this.truncated) return;
    const collapsed = raw.replace(/\s+/g, ' ');
    if (collapsed.startsWith(' ')) this.separate(' ');
    const words = collapsed.trim();
    if (words.length > 0) {
      if (this.text.length > 0 && this.pending !== '')
        this.text += this.pending;
      this.pending = '';
      this.text += words;
      if (this.text.length > this.limit) {
        this.text = cut(this.text, this.limit);
        this.truncated = true;
        return;
      }
    }
    if (collapsed.endsWith(' ')) this.separate(' ');
  }

  value(): string {
    return this.text;
  }
}

function cut(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const end =
    limit > 0 && /[\uD800-\uDBFF]/.test(value.charAt(limit - 1))
      ? limit - 1
      : limit;
  return value.slice(0, Math.max(0, end));
}

function readText(
  model: BrowserPageModel,
  order: readonly number[],
  limit: number,
): { text: string; truncated: boolean } {
  const builder = new TextBuilder(limit);
  const open: number[] = [];
  for (const index of order) {
    const node = model.nodes[index];
    if (!node) continue;
    while (open.length > 0 && open[open.length - 1] !== node.parentIndex) {
      const closed = model.nodes[open.pop() ?? -1];
      if (closed) builder.separate(separatorFor(closed));
    }
    if (node.nodeType === 3) {
      if (node.secret || node.insideSecretSelect) continue;
      if (node.fullText !== undefined) builder.append(node.fullText);
      else if (node.text === '') builder.separate(' ');
      if (builder.truncated) break;
      continue;
    }
    builder.separate(separatorFor(node));
    open.push(index);
  }
  return { text: builder.value(), truncated: builder.truncated };
}

function ownAttribute(node: PageModelNode, name: string): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(node.attributes, name))
    return undefined;
  const value = node.attributes[name];
  return typeof value === 'string' ? value : undefined;
}

function readAttribute(node: PageModelNode, name: string): string | undefined {
  const value =
    ownAttribute(node, name) ?? ownAttribute(node, name.toLowerCase());
  if (value === undefined) return undefined;
  const lower = name.toLowerCase();
  if (
    node.insideSecretSelect ||
    (node.secret &&
      (lower === 'value' ||
        (lower === 'label' &&
          (node.tagName === 'option' || node.tagName === 'optgroup'))))
  )
    return REDACTED_ATTRIBUTE_VALUE;
  return value;
}

function readContent(
  model: BrowserPageModel,
  start: number,
  order: readonly number[],
  attributes: readonly string[],
  budget: Budget,
): BrowserReadElementContent {
  const node = model.nodes[start];
  const textLimit = Math.min(
    BROWSER_PAGE_READ_LIMITS.textCharacters,
    Math.max(0, budget.left),
  );
  const { text, truncated } = readText(model, order, textLimit);
  budget.left -= text.length;
  const content: BrowserReadElementContent = { text };
  if (truncated) content.textTruncated = true;
  if (!node || attributes.length === 0) return content;
  const values: Array<[string, string]> = [];
  const cutNames: string[] = [];
  for (const name of attributes) {
    const value = readAttribute(node, name);
    if (value === undefined) continue;
    const limit = Math.min(
      BROWSER_PAGE_READ_LIMITS.attributeCharacters,
      Math.max(0, budget.left),
    );
    const kept = cut(value, limit);
    budget.left -= kept.length;
    values.push([name, kept]);
    if (kept.length < value.length) cutNames.push(name);
  }
  if (values.length > 0) content.attributes = Object.fromEntries(values);
  if (cutNames.length > 0) content.attributesTruncated = cutNames;
  return content;
}

function withoutFragment(url: string): string {
  if (!URL.canParse(url)) return url;
  const parsed = new URL(url);
  parsed.hash = '';
  return parsed.href;
}

function linkBaseOf(
  model: BrowserPageModel,
  node: PageModelNode,
): Pick<BrowserReadElementsItem, 'baseUrl' | 'baseQueryRemoved'> {
  const base = withoutFragment(
    model.frames.find((frame) => frame.frameRef === node.frameRef)?.baseURL ??
      '',
  );
  if (base === withoutFragment(model.page.url)) return {};
  const baseUrl = sanitizeNavigationUrl(base);
  if (baseUrl === undefined) return {};
  return URL.canParse(base) && new URL(base).search !== ''
    ? { baseUrl, baseQueryRemoved: true }
    : { baseUrl };
}

function contentSize(content: BrowserReadElementContent): number {
  let size = content.text.length;
  for (const value of Object.values(content.attributes ?? {}))
    size += value.length;
  return size;
}

function itemSize(item: BrowserReadElementsItem): number {
  let size = contentSize(item) + (item.baseUrl?.length ?? 0);
  for (const field of Object.values(item.fields ?? {}))
    if (!('missing' in field)) size += contentSize(field);
  return size;
}

function firstAfter(sorted: readonly number[], after: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((sorted[middle] ?? 0) <= after) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function projectReadElements(
  model: BrowserPageModel,
  page: ReadElementsPage,
  matches: readonly NodeIdentity[],
  fields: readonly ReadElementsFieldMatches[],
): ReadElementsProjection {
  const indexByKey = new Map<string, number>();
  model.nodes.forEach((node, index) => {
    indexByKey.set(identityKey(node.identity), index);
  });
  const toIndexes = (identities: readonly NodeIdentity[]): number[] =>
    identities
      .map((identity) => indexByKey.get(identityKey(identity)))
      .filter((index): index is number => index !== undefined)
      .sort((left, right) => left - right);
  const itemIndexes = toIndexes(matches);
  const fieldIndexes = fields.map((field) => ({
    field,
    indexes: toIndexes(field.matches),
  }));
  const rootFrameRef = model.frames.find(
    (frame) => frame.parentFrameId === undefined,
  )?.frameRef;

  const readsLinks = [page, ...fields].some(({ attributes }) =>
    attributes.some((name) => name.toLowerCase() === 'href'),
  );

  const buildItem = (
    position: number,
    budget: Budget,
  ): BrowserReadElementsItem => {
    const start = itemIndexes[position] ?? -1;
    const node = model.nodes[start];
    const tree = subtree(model, start);
    const item: BrowserReadElementsItem = {
      index: position,
      ...readContent(model, start, tree.order, page.attributes, budget),
    };
    if (node && rootFrameRef !== undefined && node.frameRef !== rootFrameRef)
      item.frameRef = node.frameRef;
    if (node && readsLinks) Object.assign(item, linkBaseOf(model, node));
    if (fieldIndexes.length === 0) return item;
    const read: Record<string, BrowserReadElementsField> = {};
    for (const { field, indexes } of fieldIndexes) {
      const inside: number[] = [];
      for (
        let cursor = firstAfter(indexes, start);
        cursor < indexes.length && (indexes[cursor] ?? tree.end) < tree.end;
        cursor += 1
      ) {
        const index = indexes[cursor];
        if (index !== undefined && tree.members.has(index)) inside.push(index);
      }
      const first = inside[0];
      if (first === undefined) {
        read[field.name] = { missing: true };
        continue;
      }
      const fieldTree = subtree(model, first);
      read[field.name] = {
        ...readContent(model, first, fieldTree.order, field.attributes, budget),
        ...(inside.length > 1 ? { matchCount: inside.length } : {}),
      };
    }
    item.fields = read;
    return item;
  };

  const total = itemIndexes.length;
  const items: BrowserReadElementsItem[] = [];
  let left: number = BROWSER_PAGE_READ_LIMITS.resultCharacters;
  let stoppedBySize = false;
  for (
    let position = page.offset;
    position < total && items.length < page.limit;
    position += 1
  ) {
    const item = buildItem(position, UNBOUNDED());
    const size = itemSize(item);
    if (size <= left) {
      items.push(item);
      left -= size;
      continue;
    }
    if (items.length === 0) {
      items.push(buildItem(position, { left }));
      left = 0;
    }
    stoppedBySize = true;
    break;
  }
  const next = page.offset + items.length;
  const truncated = next < total;
  return {
    total,
    returned: items.length,
    truncated,
    ...(truncated
      ? { nextOffset: next, stoppedBy: stoppedBySize ? 'size' : 'limit' }
      : {}),
    items,
  };
}
