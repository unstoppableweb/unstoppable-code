// Pure helpers extracted from apps/desktop-app/src/main/memory/local/bot-memory-remote.ts.
// Keep in sync until a follow-up consolidates them (have bot-memory-remote.ts re-export from here).
import { isBotProjectId } from '@canopy/protocol/chat-targets';

export type BotMemoryOrigin = 'bot' | 'other' | 'unknown';

/** The origin of a chat from its project ID; anything else is unknown. */
export function botMemoryOriginForProject(projectId: unknown): BotMemoryOrigin {
  if (typeof projectId !== 'string' || projectId.length === 0) return 'unknown';
  return isBotProjectId(projectId) ? 'bot' : 'other';
}

const MEMORY_TOOL_SUFFIXES = ['savememory', 'searchmemory', 'readmemory'];

/**
 * Whether a tool name is one of the 3 memory tools, in any provider's form:
 * `mcp__<namespace>__SaveMemory` (Claude), `<namespace>_save_memory`
 * (Codex) or the bare name.
 */
export function isMemoryToolName(name: string): boolean {
  const separator = name.lastIndexOf('__');
  const bare = separator === -1 ? name : name.slice(separator + 2);
  const letters = bare.toLowerCase().replace(/[^a-z]/g, '');
  return MEMORY_TOOL_SUFFIXES.some((suffix) => letters.endsWith(suffix));
}

const LOCAL_MEMORY_SPAN = /<local_memory\b[\s\S]*?(?:<\/local_memory>|$)/g;

function hasLocalMemory(text: string): boolean {
  return text.includes('<local_memory');
}

/**
 * Search index markers around Bot memory text in a Bot chat's indexed body,
 * so a paired query can tell a match in memory text from one outside it.
 * Private-use characters, padded so the tokenizer keeps them apart.
 */
export const BOT_MEMORY_INDEX_OPEN = '  ';
export const BOT_MEMORY_INDEX_CLOSE = '  ';
const INDEX_SPAN = /[\s\S]*?(?:|$)/g;

/** Wraps Bot memory text for the search index. */
export function markBotMemoryForIndex(text: string): string {
  return `${BOT_MEMORY_INDEX_OPEN}${text}${BOT_MEMORY_INDEX_CLOSE}`;
}

/** Marks each `<local_memory>` block in a text for the search index. */
export function markLocalMemoryForIndex(text: string): string {
  return hasLocalMemory(text)
    ? text.replace(LOCAL_MEMORY_SPAN, (span) => markBotMemoryForIndex(span))
    : text;
}

/** Whether an indexed body holds marked Bot memory text. */
export function hasBotMemoryIndexMarkers(body: string): boolean {
  return body.includes('');
}

/** An indexed body without its marked Bot memory text. */
export function withoutBotMemoryIndexSpans(body: string): string {
  return body.replace(INDEX_SPAN, ' ');
}
