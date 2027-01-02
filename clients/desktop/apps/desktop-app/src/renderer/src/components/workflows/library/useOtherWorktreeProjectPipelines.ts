import { useEffect, useState } from 'react';
import { PipelineDefinitionListResultSchema } from '@canopy/protocol/canopy-core';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { LibraryProjectPlace } from './libraryProjectPlace';

const NO_COUNT: OtherWorktreePipelineCount = { count: 0, complete: true };

const PARALLEL_LISTINGS = 4;
const PAGE_SIZE = 50;
const MAX_PAGES = 5;

let scanQueue: Promise<unknown> = Promise.resolve();

function enqueueScan<T>(run: () => Promise<T>): Promise<T> {
  const scan = scanQueue.then(run);
  scanQueue = scan.then(
    () => undefined,
    () => undefined,
  );
  return scan;
}

async function listProjectPipelineIds(
  projectId: string,
  worktreeId: string,
  signal: AbortSignal,
): Promise<readonly string[] | null> {
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (signal.aborted) return null;
    const reply = await window.canopyCore.invoke({
      kind: 'request',
      method: 'core.pipeline.definition.list',
      params: {
        scope: { workspaceId: projectId, worktreeId },
        sources: ['project'],
        projectDiscovery: 'bounded',
        limit: PAGE_SIZE,
        ...(cursor === null ? {} : { cursor }),
      },
    });
    if (!reply.ok) return null;
    const result = PipelineDefinitionListResultSchema.safeParse(reply.value);
    if (!result.success || result.data.unavailableSources.includes('project'))
      return null;
    ids.push(...result.data.items.map((item) => item.definitionId));
    cursor = result.data.nextCursor;
    if (cursor === null) return ids;
  }
  return null;
}

export function countOtherWorktreeOnlyPipelines(
  selected: readonly string[],
  others: readonly (readonly string[])[],
): number {
  const here = new Set(selected);
  const elsewhere = new Set<string>();
  for (const ids of others) {
    for (const id of ids) if (!here.has(id)) elsewhere.add(id);
  }
  return elsewhere.size;
}

async function mapInWaves<T, R>(
  items: readonly T[],
  run: (item: T) => Promise<R>,
  signal: AbortSignal,
): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += PARALLEL_LISTINGS) {
    if (signal.aborted) break;
    results.push(
      ...(await Promise.all(
        items.slice(start, start + PARALLEL_LISTINGS).map(run),
      )),
    );
  }
  return results;
}

export interface OtherWorktreePipelineCount {
  readonly count: number;
  readonly complete: boolean;
}

export async function readOtherWorktreeOnlyPipelineCount(
  selectedIds: readonly string[],
  projectId: string,
  worktreeId: string,
  otherWorktreeIds: readonly string[],
  signal: AbortSignal,
  list: (
    projectId: string,
    worktreeId: string,
    signal: AbortSignal,
  ) => Promise<readonly string[] | null> = listProjectPipelineIds,
): Promise<OtherWorktreePipelineCount | null> {
  const [selectedListing, ...listings] = await mapInWaves(
    [worktreeId, ...otherWorktreeIds],
    (id) =>
      list(projectId, id, signal).catch((error: unknown): null => {
        reportClientAppError(error);
        return null;
      }),
    signal,
  );
  if (signal.aborted) return null;
  if (selectedListing === null) return { count: 0, complete: false };
  const read = listings.flatMap((ids) => (ids ? [ids] : []));
  return {
    count: countOtherWorktreeOnlyPipelines(
      [...selectedIds, ...selectedListing],
      read,
    ),
    complete: read.length === otherWorktreeIds.length,
  };
}

export function queueOtherWorktreeOnlyPipelineCount(
  ...args: Parameters<typeof readOtherWorktreeOnlyPipelineCount>
): Promise<OtherWorktreePipelineCount | null> {
  return enqueueScan(() => readOtherWorktreeOnlyPipelineCount(...args));
}

export function useOtherWorktreeProjectPipelineCount(
  place: LibraryProjectPlace,
  selectedIds: readonly string[] | null,
  listFailed: boolean,
): OtherWorktreePipelineCount {
  const projectId = place.kind === 'worktree' ? place.projectId : '';
  const worktreeId = place.kind === 'worktree' ? place.worktreeId : '';
  const othersKey =
    place.kind === 'worktree' ? place.otherWorktreeIds.join('\n') : '';
  const placeKey = [projectId, worktreeId, othersKey].join('\0');
  const [read, setRead] = useState<{
    readonly placeKey: string;
    readonly result: OtherWorktreePipelineCount;
  } | null>(null);

  useEffect(() => {
    if (!projectId || !othersKey || selectedIds === null) return undefined;
    const controller = new AbortController();
    void queueOtherWorktreeOnlyPipelineCount(
      selectedIds,
      projectId,
      worktreeId,
      othersKey.split('\n'),
      controller.signal,
    ).then((result) => {
      if (result !== null && !controller.signal.aborted)
        setRead({ placeKey, result });
    });
    return (): void => {
      controller.abort();
    };
  }, [projectId, worktreeId, othersKey, placeKey, selectedIds]);

  if (listFailed || read?.placeKey !== placeKey) return NO_COUNT;
  return read.result;
}
