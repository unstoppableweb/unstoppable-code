import { parse, postprocess, preprocess } from 'micromark';
import { gfm } from 'micromark-extension-gfm';
import { decodeString } from 'micromark-util-decode-string';
import type { BoundaryClip } from './boundary-truncation';
import { CHAT_HISTORY_PROFILE_FILE_KEY } from './chat-history-profile';
import { memoryFileIdentity } from './topic-identity';
import { findTopicReferences } from './topic-reference';

const COMPACT_INDEX_DESCRIPTION_CHARS = 150;

export interface CompactMemoryIndexOptions {
  existingTopics: ReadonlySet<string>;
  isReadableFileKey: (fileKey: string) => boolean;
}

type MarkdownEvent = ReturnType<typeof postprocess>[number];

const LISTS = new Set(['listOrdered', 'listUnordered']);
const CONTAINERS = new Set([...LISTS, 'blockQuote', 'gfmFootnoteDefinition']);
const ITEM_GAP = new Set([
  'lineEnding',
  'lineEndingBlank',
  'linePrefix',
  'listItemIndent',
  'content',
]);
const PLAIN_TEXT = new Set([
  'data',
  'codeTextData',
  'characterEscapeValue',
  'autolinkProtocol',
  'autolinkEmail',
  'literalAutolinkEmail',
  'literalAutolinkHttp',
  'literalAutolinkWww',
]);

function span(event: MarkdownEvent | undefined): {
  start: number;
  end: number;
} {
  const start = event?.[1].start.offset;
  const end = event?.[1].end.offset;
  if (!Number.isInteger(start) || !Number.isInteger(end))
    throw new Error('Markdown token without a source position');
  return { start: start ?? 0, end: end ?? 0 };
}

function exitIndex(events: MarkdownEvent[], enter: number): number {
  const token = events[enter]?.[1];
  for (let index = enter + 1; index < events.length; index += 1) {
    const event = events[index];
    if (event?.[0] === 'exit' && event[1] === token) return index;
  }
  return -1;
}

function isEnter(event: MarkdownEvent | undefined, type: string): boolean {
  return event?.[0] === 'enter' && event[1].type === type;
}

function readEntry(
  text: string,
  events: MarkdownEvent[],
  open: number,
):
  | { linkEnd: number; end: number; destination: string; description: string }
  | undefined {
  const paragraph = span(events[open]);
  if (
    !isEnter(events[open + 1], 'link') ||
    span(events[open + 1]).start !== paragraph.start ||
    !isEnter(events[open + 2], 'label')
  )
    return undefined;
  const close = exitIndex(events, open);
  const linkClose = exitIndex(events, open + 1);
  const labelClose = exitIndex(events, open + 2);
  if (close === -1 || linkClose === -1 || labelClose === -1) return undefined;
  if (!isEnter(events[labelClose + 1], 'resource')) return undefined;
  const destination = events
    .slice(labelClose + 2, linkClose)
    .find((event) => isEnter(event, 'resourceDestinationString'));
  const after = events[linkClose + 1];
  if (
    destination === undefined ||
    !isEnter(after, 'data') ||
    !text.startsWith(':', span(after).start)
  )
    return undefined;
  let description = '';
  let resourceDepth = 0;
  for (let index = linkClose + 1; index < close; index += 1) {
    const event = events[index];
    if (event === undefined) continue;
    const [kind, token] = event;
    if (
      kind === 'exit' &&
      token.type === 'label' &&
      !isEnter(events[index + 1], 'resource')
    )
      return undefined;
    if (token.type === 'resource') resourceDepth += kind === 'enter' ? 1 : -1;
    if (kind !== 'enter' || resourceDepth > 0) continue;
    const { start, end } = span(event);
    if (PLAIN_TEXT.has(token.type)) description += text.slice(start, end);
    else if (token.type === 'characterReference')
      description += decodeString(text.slice(start, end));
    else if (token.type === 'lineEnding') description += ' ';
  }
  const target = span(destination);
  return {
    linkEnd: span(events[open + 1]).end,
    end: paragraph.end,
    destination: text.slice(target.start, target.end),
    description: description.slice(1).replace(/\s+/g, ' ').trim(),
  };
}

export function compactMemoryIndexForRecall(
  text: string,
  options: CompactMemoryIndexOptions,
): BoundaryClip {
  const removals: Array<{ start: number; end: number }> = [];
  try {
    const events = postprocess(
      parse({ extensions: [gfm()] })
        .document()
        .write(preprocess()(text, 'utf8', true)),
    );
    let references: number[] | undefined;
    const containers: string[] = [];
    let firstChildPending = false;
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index];
      if (event === undefined) continue;
      const [kind, token] = event;
      if (kind === 'exit') {
        if (CONTAINERS.has(token.type)) containers.pop();
        if (token.type === 'listItemPrefix')
          firstChildPending =
            containers.length === 1 && LISTS.has(containers[0] ?? '');
        continue;
      }
      if (CONTAINERS.has(token.type)) containers.push(token.type);
      if (token.type !== 'paragraph') {
        if (!ITEM_GAP.has(token.type)) firstChildPending = false;
        continue;
      }
      const placed = containers.length === 0 || firstChildPending;
      firstChildPending = false;
      const entry = placed ? readEntry(text, events, index) : undefined;
      if (
        entry === undefined ||
        entry.description.length <= COMPACT_INDEX_DESCRIPTION_CHARS ||
        !options.isReadableFileKey(entry.destination) ||
        !options.existingTopics.has(entry.destination) ||
        memoryFileIdentity(entry.destination) === CHAT_HISTORY_PROFILE_FILE_KEY
      )
        continue;
      references ??= findTopicReferences(text).map(
        (reference) =>
          reference.span.offsets[reference.index] ?? reference.span.end,
      );
      const { linkEnd, end } = entry;
      if (references.some((offset) => offset >= linkEnd && offset < end))
        continue;
      removals.push({ start: linkEnd, end });
    }
  } catch {
    return { text, truncated: false };
  }
  if (removals.length === 0) return { text, truncated: false };
  let compacted = '';
  let kept = 0;
  for (const { start, end } of removals) {
    compacted += text.slice(kept, start);
    kept = end;
  }
  return { text: compacted + text.slice(kept), truncated: true };
}
