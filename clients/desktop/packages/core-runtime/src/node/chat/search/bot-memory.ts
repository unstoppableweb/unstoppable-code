import { isBotProjectId } from '@canopy/protocol/chat-targets';

export type BotMemoryOrigin = 'bot' | 'other' | 'unknown';

export function botMemoryOriginForProject(projectId: unknown): BotMemoryOrigin {
  if (typeof projectId !== 'string' || projectId.length === 0) return 'unknown';
  return isBotProjectId(projectId) ? 'bot' : 'other';
}

const MEMORY_TOOL_SUFFIXES = ['savememory', 'searchmemory', 'readmemory'];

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

export const BOT_MEMORY_INDEX_OPEN = '  ';
export const BOT_MEMORY_INDEX_CLOSE = '  ';
const INDEX_SPAN = /[\s\S]*?(?:|$)/g;

export function markBotMemoryForIndex(text: string): string {
  return `${BOT_MEMORY_INDEX_OPEN}${text}${BOT_MEMORY_INDEX_CLOSE}`;
}

export function markLocalMemoryForIndex(text: string): string {
  return hasLocalMemory(text)
    ? text.replace(LOCAL_MEMORY_SPAN, (span) => markBotMemoryForIndex(span))
    : text;
}

export function hasBotMemoryIndexMarkers(body: string): boolean {
  return body.includes('');
}

export function withoutBotMemoryIndexSpans(body: string): string {
  return body.replace(INDEX_SPAN, ' ');
}
