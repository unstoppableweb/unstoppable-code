export type MemoryComponentId =
  | 'chatEventBacklog'
  | 'claudeStdoutHeld'
  | 'codexOwnerLanes'
  | 'cachedTranscripts'
  | 'fileIndex'
  | 'chatQueues';

export const MEMORY_COMPONENT_IDS: readonly MemoryComponentId[] = Object.freeze(
  [
    'chatEventBacklog',
    'claudeStdoutHeld',
    'codexOwnerLanes',
    'cachedTranscripts',
    'fileIndex',
    'chatQueues',
  ],
);

export interface MemoryComponentReading {
  readonly bytes: number;
  readonly items: number;
  readonly [figure: string]: number;
}

export type MemoryComponentReader = () => MemoryComponentReading;

export type MemoryComponentReaders = Partial<
  Record<MemoryComponentId, MemoryComponentReader>
>;

function finiteCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export function readMemoryComponents(
  readers: MemoryComponentReaders,
): Partial<Record<MemoryComponentId, MemoryComponentReading>> {
  const result: Partial<Record<MemoryComponentId, MemoryComponentReading>> = {};
  for (const id of MEMORY_COMPONENT_IDS) {
    const reader = readers[id];
    if (!reader) continue;
    let reading: MemoryComponentReading;
    try {
      reading = reader();
    } catch {
      continue;
    }
    const figures: Record<string, number> = {};
    for (const [figure, value] of Object.entries(reading)) {
      if (typeof value === 'number') figures[figure] = finiteCount(value);
    }
    const { bytes = 0, items = 0, ...rest } = figures;
    result[id] = { ...rest, bytes, items };
  }
  return result;
}
