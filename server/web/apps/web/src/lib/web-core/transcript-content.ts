// ---------------------------------------------------------------------------
// Row reads of a cloud chat transcript (CAN-6309): the byte ranges
// `core.chat.content.read` answers and the block pages
// `core.chat.transcript.blocks.page` answers, over one projected row.
//
// A cloud row keeps every field inline (Core stores no body apart from its
// row), so a `logical` read ranges the inline field as desktop ranges an
// inline field (`readInlineBodyRange`), and a `stored` read finds no body.
// A block cursor binds the chat, the row, the projection and a digest of the
// row's blocks, not the chat's revision: the caller's own chat changes with
// every event while its finished rows stay put.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import {
  CoreChatTranscriptBoundedBlocksPageResultSchema,
  CoreChatTranscriptRawBlocksPageResultSchema,
  TranscriptBoundedBlockEntrySchema,
  TRANSCRIPT_BLOCK_PREVIEW_CHARS,
  TRANSCRIPT_BOUNDED_BLOCK_PAGE_BYTES,
  TRANSCRIPT_BOUNDED_BLOCK_TYPES,
  type CoreChatContentReadResult,
  type CoreChatTranscriptBoundedBlocksPageResult,
  type CoreChatTranscriptRawBlocksPageResult,
  type TranscriptBoundedBlockEntry,
  type TranscriptContentField,
} from '@canopy/protocol/canopy-core';
import { refuse } from '@/lib/web-core/operations';

const READABLE_FIELDS: readonly TranscriptContentField[] = [
  'output',
  'input',
  'text',
  'partialText',
  'finalText',
];

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, name)
    : undefined;
}

/** The inline body `field` names on `block`, as desktop's `inlineBodyField`. */
export function inlineBodyField(
  block: unknown,
  name: TranscriptContentField,
): string | undefined {
  const type = field(block, 'type');
  const body =
    (name === 'output' && type === 'tool_result') ||
    (name === 'input' && type === 'tool_use') ||
    (name === 'text' && (type === 'text' || type === 'thinking'))
      ? field(block, name)
      : undefined;
  return typeof body === 'string' ? body : undefined;
}

const invalidRange = (message: string): Error =>
  refuse('invalid_argument', message);

/** UTF-16 when the text holds an unpaired surrogate, which UTF-8 cannot. */
function bodyEncoding(text: string): 'utf8' | 'utf16le' {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
    text,
  )
    ? 'utf16le'
    : 'utf8';
}

const continuation = (value: number | undefined): boolean =>
  value !== undefined && (value & 0xc0) === 0x80;

const splitsPair = (bytes: Buffer, at: number): boolean =>
  at >= 2 &&
  at < bytes.length &&
  bytes.readUInt16LE(at - 2) >= 0xd800 &&
  bytes.readUInt16LE(at - 2) <= 0xdbff &&
  bytes.readUInt16LE(at) >= 0xdc00 &&
  bytes.readUInt16LE(at) <= 0xdfff;

/**
 * A byte range of an inline field in its stored encoding, ending on a
 * character boundary; `nextOffset` continues it. An offset inside a
 * character, or past the end, is refused.
 */
export function inlineBodyRange(
  text: string,
  offset: number,
  limit: number,
): CoreChatContentReadResult {
  const encoding = bodyEncoding(text);
  const bytes = Buffer.from(text, encoding);
  if (offset > bytes.length)
    throw invalidRange('The offset is past the end of the field.');
  if (encoding === 'utf8' ? continuation(bytes[offset]) : offset % 2 !== 0)
    throw invalidRange('The offset splits a character.');
  if (encoding === 'utf16le' && splitsPair(bytes, offset))
    throw invalidRange('The offset splits a character.');
  let end = Math.min(offset + limit, bytes.length);
  if (encoding === 'utf8')
    while (end > offset && end < bytes.length && continuation(bytes[end]))
      end -= 1;
  else {
    end -= (end - offset) % 2;
    if (end - offset >= 2 && splitsPair(bytes, end)) end -= 2;
  }
  return {
    text: bytes.subarray(offset, end).toString(encoding),
    byteLength: bytes.length,
    ...(end < bytes.length ? { nextOffset: end } : {}),
  };
}

function notice(
  ordinal: number,
  reason: 'unsupported' | 'tooLarge',
  blockType: unknown,
): TranscriptBoundedBlockEntry {
  return {
    kind: 'notice',
    ordinal,
    reason,
    ...(typeof blockType === 'string' &&
    /^[a-z][a-z0-9_]{0,63}$/.test(blockType)
      ? { blockType }
      : {}),
  };
}

/**
 * One block as a bounded entry, as desktop's bounded projection makes it: a
 * readable field over the preview length is cut, and named in
 * `omittedFields`, to read in full with a `logical` content read.
 */
function boundedEntry(
  block: unknown,
  ordinal: number,
): TranscriptBoundedBlockEntry {
  const type = field(block, 'type');
  if (
    typeof block !== 'object' ||
    block === null ||
    !TRANSCRIPT_BOUNDED_BLOCK_TYPES.some((each) => each === type)
  )
    return notice(ordinal, 'unsupported', type);
  const fields: Record<string, unknown> = Object.fromEntries(
    Object.entries(block),
  );
  const omittedFields: TranscriptContentField[] = [];
  for (const name of READABLE_FIELDS) {
    const text = fields[name];
    if (
      typeof text === 'string' &&
      text.length > TRANSCRIPT_BLOCK_PREVIEW_CHARS
    ) {
      fields[name] = text.slice(0, TRANSCRIPT_BLOCK_PREVIEW_CHARS);
      omittedFields.push(name);
    }
  }
  const parsed = TranscriptBoundedBlockEntrySchema.safeParse(
    omittedFields.length > 0
      ? { kind: 'preview', ordinal, block: fields, omittedFields }
      : { kind: 'block', ordinal, block: fields },
  );
  return parsed.success ? parsed.data : notice(ordinal, 'tooLarge', type);
}

/** What a block cursor binds besides its position. */
export interface BlocksCursorBinding {
  readonly chatId: string;
  readonly messageId: string;
  readonly projection: 'bounded' | 'raw';
  readonly blocks: readonly unknown[];
}

const CURSOR_VERSION = 'b1';

function digest(blocks: readonly unknown[]): string {
  return createHash('sha256')
    .update(JSON.stringify(blocks))
    .digest('hex')
    .slice(0, 32);
}

function cursorAt(binding: BlocksCursorBinding, ordinal: number): string {
  return Buffer.from(
    JSON.stringify([
      CURSOR_VERSION,
      binding.chatId,
      binding.messageId,
      binding.projection,
      digest(binding.blocks),
      ordinal,
    ]),
  ).toString('base64url');
}

const staleCursor = (): Error =>
  refuse(
    'failed_precondition',
    'The cursor does not continue this read. Start again without it.',
    { code: 'core.chat.transcript.blocks.page.staleCursor' },
  );

/**
 * The block ordinal `cursor` continues from. A cursor of another chat, row,
 * projection, or of the row before its blocks changed, is stale.
 */
export function blocksCursorOrdinal(
  cursor: string,
  binding: BlocksCursorBinding,
): number {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw staleCursor();
  }
  if (
    !Array.isArray(decoded) ||
    decoded.length !== 6 ||
    decoded[0] !== CURSOR_VERSION ||
    decoded[1] !== binding.chatId ||
    decoded[2] !== binding.messageId ||
    decoded[3] !== binding.projection ||
    decoded[4] !== digest(binding.blocks)
  )
    throw staleCursor();
  const ordinal: unknown = decoded[5];
  if (
    typeof ordinal !== 'number' ||
    !Number.isSafeInteger(ordinal) ||
    ordinal <= 0 ||
    ordinal >= binding.blocks.length
  )
    throw staleCursor();
  return ordinal;
}

interface BlocksPageInput {
  readonly binding: BlocksCursorBinding;
  readonly first: number;
  readonly limit: number;
  readonly transcriptRevision: number;
}

function checkFirst({ binding, first }: BlocksPageInput): void {
  if (first > binding.blocks.length)
    throw refuse('invalid_argument', 'The block ordinal is past the row end.');
}

/** A raw page: the row's blocks as the transcript row holds them. */
export function rawBlocksPage(
  input: BlocksPageInput,
): CoreChatTranscriptRawBlocksPageResult {
  checkFirst(input);
  const { binding, first, limit } = input;
  const end = Math.min(first + limit, binding.blocks.length);
  return CoreChatTranscriptRawBlocksPageResultSchema.parse({
    messageId: binding.messageId,
    firstBlockOrdinal: first,
    blocks: binding.blocks.slice(first, end),
    blockCount: binding.blocks.length,
    ...(end < binding.blocks.length
      ? { nextBlockOrdinal: end, cursor: cursorAt(binding, end) }
      : {}),
    transcriptRevision: input.transcriptRevision,
  });
}

/**
 * A `bounded-v1` page within its byte budget, as desktop's bounded page
 * fits it: entries stop before the one that would overflow, and a first
 * block that alone overflows is a `tooLarge` notice.
 */
export function boundedBlocksPage(
  input: BlocksPageInput,
): CoreChatTranscriptBoundedBlocksPageResult {
  checkFirst(input);
  const { binding, first, limit } = input;
  const page: CoreChatTranscriptBoundedBlocksPageResult = {
    projection: 'bounded-v1',
    messageId: binding.messageId,
    firstBlockOrdinal: first,
    entries: [],
    blockCount: binding.blocks.length,
    transcriptRevision: input.transcriptRevision,
  };
  // Reserve the largest continuation, so an entry that fits leaves room for it.
  let bytes = Buffer.byteLength(
    JSON.stringify({
      ...page,
      runTruncated: true,
      cursor: 'x'.repeat(2048),
      nextBlockOrdinal: Number.MAX_SAFE_INTEGER,
    }),
    'utf8',
  );
  const end = Math.min(first + limit, binding.blocks.length);
  for (let ordinal = first; ordinal < end; ordinal += 1) {
    let entry = boundedEntry(binding.blocks[ordinal], ordinal);
    const comma = page.entries.length === 0 ? 0 : 1;
    let entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    if (bytes + entryBytes + comma > TRANSCRIPT_BOUNDED_BLOCK_PAGE_BYTES) {
      if (page.entries.length > 0) break;
      entry = notice(
        ordinal,
        'tooLarge',
        entry.kind === 'notice' ? entry.blockType : entry.block.type,
      );
      entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    }
    page.entries.push(entry);
    bytes += entryBytes + comma;
  }
  const next = first + page.entries.length;
  return CoreChatTranscriptBoundedBlocksPageResultSchema.parse(
    next < binding.blocks.length
      ? { ...page, nextBlockOrdinal: next, cursor: cursorAt(binding, next) }
      : page,
  );
}
