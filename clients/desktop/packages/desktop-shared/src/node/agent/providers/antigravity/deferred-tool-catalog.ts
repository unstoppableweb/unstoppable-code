import { createHash } from 'node:crypto';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';

export const deferredMcpTools = [
  {
    name: 'tool_search',
    description:
      'Find tools on this server by keywords, then search an exact name for its description and inputSchema. To continue a reply, repeat the same query with its nextCursor as cursor. Join declarationChunk or matchesChunk strings in order; a joined matches page can carry its own nextCursor. A cursor is refused after the tool list changes: search again without one.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        cursor: { type: 'string' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'tool_call',
    description:
      'Call a tool on this server using its exact name and an arguments object matching the schema from tool_search.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        arguments: { type: 'object', additionalProperties: true },
      },
      required: ['name', 'arguments'],
      additionalProperties: false,
    },
  },
] satisfies Tool[];

interface CatalogTool {
  name: string;
  description?: string;
  inputSchema: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseDeferredMcpCall(
  args: unknown,
): { name: string; arguments: Record<string, unknown> } | undefined {
  if (
    !isRecord(args) ||
    Object.keys(args).some((key) => key !== 'name' && key !== 'arguments') ||
    typeof args.name !== 'string' ||
    !args.name.trim() ||
    !isRecord(args.arguments)
  )
    return undefined;
  return { name: args.name, arguments: args.arguments };
}

const TEXT_BYTES = 8000;
const MATCHES_PER_PAGE = 8;

function reply(text: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text }], isError };
}

const STALE_CURSOR =
  'The tool list or query changed since this search began. Search again without a cursor.';

/**
 * A continuation position, bound to the query and the catalog revision it
 * was issued for. `kind` is `d` for a declaration and `m` for matches.
 */
interface Position {
  readonly kind: 'd' | 'm';
  readonly offset: number;
  readonly chunk: number;
}

/**
 * An unkeyed digest that ties a position to its query and catalog revision.
 * It detects stale or reused cursors, not forgery: a forged cursor can only
 * reach positions in the same catalog and query.
 */
function cursorBinding(revision: string, query: string, at: Position): string {
  return createHash('sha256')
    .update(JSON.stringify([revision, query, at.kind, at.offset, at.chunk]))
    .digest('base64url')
    .slice(0, 22);
}

function issueCursor(revision: string, query: string, at: Position): string {
  return `${at.kind}.${at.offset}.${at.chunk}.${cursorBinding(revision, query, at)}`;
}

/** Parses a cursor this revision issued for this query, else undefined. */
function readCursor(
  cursor: string,
  revision: string,
  query: string,
): Position | undefined {
  const match = /^([dm])\.(\d{1,15})\.(\d{1,15})\.([\w-]{22})$/.exec(cursor);
  if (!match) return undefined;
  const at: Position = {
    kind: match[1] === 'd' ? 'd' : 'm',
    offset: Number(match[2]),
    chunk: Number(match[3]),
  };
  return cursorBinding(revision, query, at) === match[4] ? at : undefined;
}

function splitsCharacter(text: string, index: number): boolean {
  const first = text.charCodeAt(index - 1);
  const second = text.charCodeAt(index);
  return (
    first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff
  );
}

/** Measure the final JSON text, including escaped quotes inside a chunk. */
function textPage(
  text: string,
  offset: number,
  kind: 'declaration' | 'matches',
  cursorAt: (end: number) => string,
): CallToolResult {
  if (offset === 0 && Buffer.byteLength(text) <= TEXT_BYTES) return reply(text);
  if (offset >= text.length || splitsCharacter(text, offset))
    return reply(STALE_CURSOR, true);
  let length = Math.min(TEXT_BYTES, text.length - offset);
  for (;;) {
    let end = offset + length;
    if (splitsCharacter(text, end)) end--;
    const chunk = text.slice(offset, end);
    const nextCursor = end < text.length ? cursorAt(end) : undefined;
    const page = JSON.stringify(
      kind === 'declaration'
        ? { declarationChunk: chunk, nextCursor }
        : { matchesChunk: chunk, nextCursor },
    );
    if (Buffer.byteLength(page) <= TEXT_BYTES) return reply(page);
    length = Math.floor(length / 2);
  }
}

function preview(description: string | undefined): string | undefined {
  if (!description || description.length <= 180) return description;
  const end = splitsCharacter(description, 180) ? 179 : 180;
  return description.slice(0, end) + '…';
}

/**
 * Searches one server's catalog. `revision` identifies that catalog's
 * content: a cursor issued under another revision or query is refused, so a
 * reply never joins pages of two catalogs.
 */
export function searchDeferredMcpTools(
  tools: readonly CatalogTool[],
  args: unknown,
  revision: string,
): CallToolResult {
  if (!isRecord(args) || typeof args.query !== 'string' || !args.query.trim())
    return reply('Provide keywords or an exact tool name as query.', true);
  if (Object.keys(args).some((key) => key !== 'query' && key !== 'cursor'))
    return reply('Search accepts query and cursor.', true);
  const { query, cursor } = args;
  if (cursor !== undefined && typeof cursor !== 'string')
    return reply('Pass a nextCursor string as cursor.', true);
  const at: Position | undefined =
    cursor === undefined ? undefined : readCursor(cursor, revision, query);
  if (cursor !== undefined && !at) return reply(STALE_CURSOR, true);

  const exact = tools.find(({ name }) => name === query);
  if (exact) {
    if (at && at.kind !== 'd') return reply(STALE_CURSOR, true);
    let text: string;
    try {
      const { name, description, inputSchema } = exact;
      text = JSON.stringify({ name, description, inputSchema });
    } catch {
      return reply('This tool declaration cannot be serialized.', true);
    }
    return textPage(text, at?.offset ?? 0, 'declaration', (end) =>
      issueCursor(revision, query, { kind: 'd', offset: end, chunk: 0 }),
    );
  }
  if (at && at.kind !== 'm') return reply(STALE_CURSOR, true);

  if (query.length > 256)
    return reply('Use a shorter keyword query or an exact tool name.', true);
  const terms = new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu));
  if (terms.size > 16) return reply('Use at most 16 keywords.', true);
  const ranked = tools
    .map((tool) => {
      const name = tool.name.toLowerCase();
      const description = tool.description?.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (name.includes(term)) score += 2;
        else if (description?.includes(term)) score++;
      }
      return { tool, score };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score);
  const offset = at?.offset ?? 0;
  if (offset > 0 && offset >= ranked.length) return reply(STALE_CURSOR, true);
  const matches = ranked
    .slice(offset, offset + MATCHES_PER_PAGE)
    .map(({ tool }) => ({
      name: tool.name,
      description: preview(tool.description),
    }));
  const end = offset + matches.length;
  const page = JSON.stringify({
    matches,
    nextCursor:
      end < ranked.length
        ? issueCursor(revision, query, { kind: 'm', offset: end, chunk: 0 })
        : undefined,
  });
  return textPage(page, at?.chunk ?? 0, 'matches', (chunkEnd) =>
    issueCursor(revision, query, { kind: 'm', offset, chunk: chunkEnd }),
  );
}
