import { Element, Text } from 'slate';
import type { Descendant } from 'slate';
import { richDraftHasContent } from '@canopy/ui-rich/editor/append-draft-text';

const PREFIX = 'canopy:try-it-draft:v1:';
interface StagedDraft {
  content: Descendant[];
  stagingIds: string[];
}

export function readTryItDraft(chatId: string): StagedDraft | null {
  try {
    const raw = localStorage.getItem(PREFIX + chatId);
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (
      typeof value !== 'object' ||
      value === null ||
      !('content' in value) ||
      !Array.isArray(value.content) ||
      !value.content.every(
        (node: unknown) => Element.isElement(node) || Text.isText(node),
      ) ||
      !('stagingIds' in value) ||
      !Array.isArray(value.stagingIds) ||
      !value.stagingIds.every((id: unknown) => typeof id === 'string')
    )
      return null;
    return { content: value.content, stagingIds: value.stagingIds };
  } catch {
    return null;
  }
}

export function saveTryItDraft(
  chatId: string,
  content: Descendant[],
  stagingId?: string,
): boolean {
  const prior = readTryItDraft(chatId);
  if (!prior && !stagingId) return false;
  localStorage.setItem(
    PREFIX + chatId,
    JSON.stringify({
      content,
      stagingIds: richDraftHasContent(content)
        ? Array.from(
            new Set([
              ...(prior?.stagingIds ?? []),
              ...(stagingId ? [stagingId] : []),
            ]),
          )
        : [],
    }),
  );
  return true;
}

export function startTryItDraft(
  chatId: string,
  stagingIds: readonly string[],
): void {
  localStorage.setItem(
    PREFIX + chatId,
    JSON.stringify({ content: [], stagingIds }),
  );
}

export function clearTryItDraft(chatId: string): void {
  try {
    localStorage.removeItem(PREFIX + chatId);
  } catch {}
}
