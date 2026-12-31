import type { CachedIndexEntry } from '@/stores/fileListStore';
import type { TurnGroupOrMessage, TurnMessage } from './types';

export function shouldVirtualizeTranscript(
  groups: readonly TurnGroupOrMessage[],
): boolean {
  if (groups.length >= 80) return true;
  if (groups.length < 2) return false;
  let characters = 0;
  for (const group of groups) {
    const messages =
      group.kind === 'turn-group'
        ? [group.userMessage, ...group.assistantMessages]
        : [group.message];
    for (const message of messages) {
      for (const block of message.blocks) {
        if (block.type !== 'text') continue;
        characters += block.text.length;
        if (characters >= 128 * 1024) return true;
      }
    }
  }
  return false;
}

export function followsBottomAfterScroll(scroll: {
  following: boolean;
  previousTop: number;
  top: number;
  nearBottom: boolean;
}): boolean {
  return (
    scroll.nearBottom || (scroll.following && scroll.top >= scroll.previousTop)
  );
}

export function shouldPreloadTranscriptFileIndex(
  hasMessages: boolean,
  entry: CachedIndexEntry | undefined,
  isLoading: boolean,
  error: string | undefined,
): boolean {
  return (
    hasMessages && entry === undefined && !isLoading && error === undefined
  );
}

export interface TranscriptWindowRange {
  startIndex: number;
  endIndex: number;
  overscan: number;
  count: number;
}

export interface TranscriptOverscanLimits {
  before: number;
  after: number;
}

const TRANSCRIPT_OVERSCAN_VIEWPORTS = 2;

export function transcriptOverscanLimits(
  range: TranscriptWindowRange,
  viewport: { top: number; height: number },
  sectionAt: (index: number) => { start: number; end: number } | undefined,
): TranscriptOverscanLimits {
  const first = sectionAt(range.startIndex);
  const last = sectionAt(range.endIndex);
  if (!(viewport.height > 0) || !first || !last) {
    return { before: range.overscan, after: range.overscan };
  }
  const reach = viewport.height * TRANSCRIPT_OVERSCAN_VIEWPORTS;
  let before = 0;
  let covered = viewport.top - first.start;
  while (covered < reach && before < range.overscan) {
    const section = sectionAt(range.startIndex - before - 1);
    if (!section) break;
    before += 1;
    covered += section.end - section.start;
  }
  let after = 0;
  covered = last.end - (viewport.top + viewport.height);
  while (covered < reach && after < range.overscan) {
    const section = sectionAt(range.endIndex + after + 1);
    if (!section) break;
    after += 1;
    covered += section.end - section.start;
  }
  return { before, after };
}

export function transcriptIndexesInRange(
  indexes: Iterable<number>,
  count: number,
): number[] {
  return Array.from(indexes)
    .filter((index) => index >= 0 && index < count)
    .sort((left, right) => left - right);
}

export function presentVirtualItems<Item>(
  items: readonly (Item | undefined)[],
): readonly Item[] {
  const present = (item: Item | undefined): item is Item => item !== undefined;
  return items.every(present) ? items : items.filter(present);
}

export function progressiveTranscriptRange(
  range: TranscriptWindowRange,
  mounted: ReadonlySet<number>,
  measured: (index: number) => boolean = () => false,
  limits: TranscriptOverscanLimits = {
    before: range.overscan,
    after: range.overscan,
  },
): number[] {
  const { startIndex, endIndex, overscan, count } = range;
  const indexes: number[] = [];
  for (let index = startIndex; index <= endIndex; index += 1) {
    indexes.push(index);
  }
  let admissions = indexes.every((index) => mounted.has(index)) ? 1 : 0;
  for (let distance = 1; distance <= overscan; distance += 1) {
    const candidates = [
      { index: endIndex + distance, limit: limits.after },
      { index: startIndex - distance, limit: limits.before },
    ];
    for (const { index, limit } of candidates) {
      if (index < 0 || index >= count) continue;
      if (mounted.has(index) || measured(index)) {
        indexes.push(index);
      } else if (distance <= limit && admissions > 0) {
        indexes.push(index);
        admissions -= 1;
      }
    }
  }
  return indexes.sort((left, right) => left - right);
}

const MIN_ESTIMATED_SECTION_HEIGHT_PX = 168;
const ESTIMATED_HEIGHT_PX_PER_CHARACTER = 0.15;
const visibleCharacterCache = new WeakMap<TurnGroupOrMessage, number>();

function textCharacters(message: TurnMessage | undefined): number {
  let characters = 0;
  for (const block of message?.blocks ?? []) {
    if (block.type === 'text') characters += block.text.length;
  }
  return characters;
}

function visibleCharacters(item: TurnGroupOrMessage): number {
  const cached = visibleCharacterCache.get(item);
  if (cached !== undefined) return cached;
  let characters: number;
  if (item.kind === 'turn-group') {
    let reply = 0;
    for (
      let index = item.assistantMessages.length - 1;
      index >= 0;
      index -= 1
    ) {
      reply = textCharacters(item.assistantMessages[index]);
      if (reply > 0) break;
    }
    characters = textCharacters(item.userMessage) + reply;
  } else {
    characters = textCharacters(item.message);
  }
  visibleCharacterCache.set(item, characters);
  return characters;
}

export function estimateTranscriptSectionHeight(
  items: readonly TurnGroupOrMessage[],
): number {
  let characters = 0;
  for (const item of items) characters += visibleCharacters(item);
  return Math.max(
    MIN_ESTIMATED_SECTION_HEIGHT_PX,
    Math.round(characters * ESTIMATED_HEIGHT_PX_PER_CHARACTER),
  );
}

export interface TranscriptViewportRect {
  width: number;
  height: number;
}

type TranscriptViewportTarget =
  | string
  | { projectId: string; worktreeId: string; chatId: string };

const TRANSCRIPT_VIEWPORT_RECT_LIMIT = 256;
const transcriptViewportRects = new Map<string, TranscriptViewportRect>();

function transcriptViewportKey(target: TranscriptViewportTarget): string {
  return typeof target === 'string'
    ? target
    : JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
}

export function rememberTranscriptViewportRect(
  target: TranscriptViewportTarget,
  rect: TranscriptViewportRect,
): void {
  if (!(rect.width > 0) || !(rect.height > 0)) return;
  const key = transcriptViewportKey(target);
  const known = transcriptViewportRects.get(key);
  if (known?.width === rect.width && known.height === rect.height) return;
  transcriptViewportRects.delete(key);
  transcriptViewportRects.set(key, { width: rect.width, height: rect.height });
  if (transcriptViewportRects.size > TRANSCRIPT_VIEWPORT_RECT_LIMIT) {
    const oldest = transcriptViewportRects.keys().next();
    if (!oldest.done) transcriptViewportRects.delete(oldest.value);
  }
}

export function recalledTranscriptViewportRect(
  target: TranscriptViewportTarget,
): TranscriptViewportRect | undefined {
  return transcriptViewportRects.get(transcriptViewportKey(target));
}
