import { parse, postprocess, preprocess } from 'micromark';
import { gfm } from 'micromark-extension-gfm';
import { decodeString } from 'micromark-util-decode-string';
import type { BoundaryClip } from './boundary-truncation';
import { CHAT_HISTORY_PROFILE_FILE_KEY } from './chat-history-profile';
import { memoryFileIdentity } from './topic-identity';
import { findTopicReferences } from './topic-reference';

/*
 * Title-only recall rendering. The `<local_memory>` block shows a MEMORY.md
 * entry whose description is long as just its link and title; the model
 * opens the topic for the detail. Entries are found with the Markdown parser
 * that reads topic references, so code, HTML and continuation lines are
 * never mistaken for an entry. Nothing is cut partway, every other byte of
 * the index is kept as written, and the files on disk are untouched.
 */

/** A longer description, in plain text, is shown title-only. */
const COMPACT_INDEX_DESCRIPTION_CHARS = 150;

export interface CompactMemoryIndexOptions {
  /**
   * Topic file keys the scope's topics folder lists, such as
   * `topics/build.md`. An entry whose topic is missing keeps its
   * description, the only copy of its text.
   */
  existingTopics: ReadonlySet<string>;
  /** Whether ReadMemory opens a file key: its tool schema and the host read. */
  isReadableFileKey: (fileKey: string) => boolean;
}

type MarkdownEvent = ReturnType<typeof postprocess>[number];

const LISTS = new Set(['listOrdered', 'listUnordered']);
const CONTAINERS = new Set([...LISTS, 'blockQuote', 'gfmFootnoteDefinition']);
/** Tokens that may sit between a list item's marker and its first child. */
const ITEM_GAP = new Set([
  'lineEnding',
  'lineEndingBlank',
  'linePrefix',
  'listItemIndent',
  'content',
]);
/** Inline tokens whose source is their plain text. */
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

/** A token's source range; throws when the parser gave it no position. */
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

/** Index of the exit event of the token `events[enter]` opens, or -1. */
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

/**
 * The paragraph opened at `events[open]`, when it is an index entry: an
 * inline link first, then text starting with `:`. Returns where the link and
 * the paragraph end, the link's destination as written, and the plain text
 * of the description.
 */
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
  // An inline link's resource follows its label; a reference link has none.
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
    // A reference-style link names its target in a definition elsewhere and
    // may hide its identifier, so such an entry is kept whole.
    if (
      kind === 'exit' &&
      token.type === 'label' &&
      !isEnter(events[index + 1], 'resource')
    )
      return undefined;
    // A later link's destination and title are not plain text.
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
    // Without the leading `:`.
    description: description.slice(1).replace(/\s+/g, ' ').trim(),
  };
}

/**
 * The index with each long entry shown title-only. An entry is a paragraph,
 * top-level or the first child of a top-level list item, whose first inline
 * is a `[label](topics/name.md)` link followed by `:` and a description. It
 * becomes its list marker and link exactly as written when all of these
 * hold:
 * - its plain-text description is longer than 150 characters;
 * - ReadMemory opens the link's destination as written;
 * - the scope lists that topic;
 * - it is not the generated chat-history profile, which every turn needs;
 * - the description names no other topic, whose usage would be lost, and
 *   holds no reference-style link.
 *
 * Every other byte is kept as written. If parsing fails or a token has no
 * source position, the whole index is kept.
 */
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
        // The next block of a top-level list item is its first child.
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
    // A parse failure or a token without a position keeps the index whole.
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
