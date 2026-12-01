import { oneLine } from './model-text';
import type { CompletedTopic, CompletedWorkInventory } from './completed-work';

export interface CompletedInventoryChunk {
  chunkIndex: number;
  chunkCount: number;
  inventory: CompletedWorkInventory;
}

export function partitionCompletedInventory(
  inventory: CompletedWorkInventory,
  plan: { chunkCount: number; chunkSize: number },
): CompletedInventoryChunk[] {
  if (inventory.totalCount === 0) return [];
  const chunks: CompletedInventoryChunk[] = [];
  for (
    let offset = 0;
    offset < inventory.items.length;
    offset += plan.chunkSize
  ) {
    const items = inventory.items.slice(offset, offset + plan.chunkSize);
    chunks.push({
      chunkIndex: chunks.length,
      chunkCount: plan.chunkCount,
      inventory: { totalCount: items.length, items },
    });
  }
  const chunkCount = chunks.length;
  return chunks.map((chunk) => ({ ...chunk, chunkCount }));
}

export interface ChunkCompletedTopic {
  id: string;
  chunkIndex: number;
  topic: CompletedTopic;
}

export function labelChunkTopics(
  chunkIndex: number,
  topics: readonly CompletedTopic[],
): ChunkCompletedTopic[] {
  return topics.map((topic, topicIndex) => ({
    id: `c${chunkIndex}t${topicIndex}`,
    chunkIndex,
    topic,
  }));
}

export interface ReduceTheme {
  title: string;
  blurb: string;
  chunkTopicIds: string[];
}

function rankedKeyIndexes(
  inventory: CompletedWorkInventory,
  topics: readonly CompletedTopic[],
): number[] {
  const points = new Map(
    inventory.items.map((item) => [item.index, item.points]),
  );
  return [...new Set(topics.flatMap((topic) => topic.keyItemIndexes))]
    .sort(
      (left, right) =>
        (points.get(right) ?? 0) - (points.get(left) ?? 0) || left - right,
    )
    .slice(0, 5)
    .sort((left, right) => left - right);
}

export function mergeChunkTopics(
  inventory: CompletedWorkInventory,
  chunkTopics: readonly ChunkCompletedTopic[],
  themes: readonly ReduceTheme[],
): CompletedTopic[] {
  const byId = new Map(chunkTopics.map((topic) => [topic.id, topic]));
  const consumed = new Set<string>();
  const merged: CompletedTopic[] = [];

  for (const theme of themes) {
    const absorbed = theme.chunkTopicIds.flatMap((id) => {
      if (consumed.has(id)) return [];
      const topic = byId.get(id);
      if (topic === undefined) return [];
      consumed.add(id);
      return [topic.topic];
    });
    if (absorbed.length === 0) continue;
    merged.push({
      title: theme.title,
      blurb: theme.blurb,
      itemIndexes: [
        ...new Set(absorbed.flatMap((topic) => topic.itemIndexes)),
      ].sort((left, right) => left - right),
      keyItemIndexes: rankedKeyIndexes(inventory, absorbed),
    });
  }

  const unreferenced = chunkTopics
    .filter((topic) => !consumed.has(topic.id))
    .map((topic) => topic.topic);
  if (unreferenced.length > 0) {
    merged.push({
      title: 'Other completed work',
      blurb: 'Additional completed work recorded across the period',
      itemIndexes: [
        ...new Set(unreferenced.flatMap((topic) => topic.itemIndexes)),
      ].sort((left, right) => left - right),
      keyItemIndexes: rankedKeyIndexes(inventory, unreferenced),
    });
  }
  return merged;
}

export function renderChunkTopicsPrompt(
  inventory: CompletedWorkInventory,
  chunkTopics: readonly ChunkCompletedTopic[],
  maxRepresentativesPerTopic = 3,
): string {
  const byIndex = new Map(inventory.items.map((item) => [item.index, item]));
  return chunkTopics
    .map(({ id, topic }) => {
      const items = topic.itemIndexes
        .map((index) => byIndex.get(index))
        .filter((item) => item !== undefined);
      const dates = items.map((item) => item.completedOn).sort();
      const representatives = topic.keyItemIndexes
        .map((index) => byIndex.get(index))
        .filter((item) => item !== undefined)
        .slice(0, maxRepresentativesPerTopic)
        .map((item) => oneLine(item.title));
      return [
        `${id}: ${oneLine(topic.title)} — ${oneLine(topic.blurb)}`,
        `count=${topic.itemIndexes.length}; first=${dates[0] ?? 'none'}; last=${dates.at(-1) ?? 'none'}`,
        `representatives=${representatives.join(' | ') || '(none)'}`,
      ].join('\n');
    })
    .join('\n\n');
}
