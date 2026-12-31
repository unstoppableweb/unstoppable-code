import type {
  PipelineData,
  PipelineInfo,
  PipelineTriggerType,
} from '@canopy/execution-engine/types/pipeline';
import { authorShareRemoteIds } from '@canopy/protocol/sharing';

export type PipelineTriggerSourceFilter =
  | 'all'
  | 'bundled'
  | 'user'
  | 'project'
  | 'shared'
  | 'curated';

export type PipelineTriggerRow =
  | { kind: 'local'; info: PipelineInfo; data: PipelineData }
  | { kind: 'curated'; info: PipelineInfo }
  | {
      kind: 'shared';
      info: PipelineInfo;
      remoteId: string;
    };

export function shouldIncludeSharedRows(
  sourceFilter: PipelineTriggerSourceFilter,
): boolean {
  return sourceFilter === 'all' || sourceFilter === 'shared';
}

function matchesSearch(info: PipelineInfo, query: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  const name = info.name.toLowerCase();
  const desc = (info.description ?? '').toLowerCase();
  return name.includes(q) || desc.includes(q);
}

export function buildCombinedTriggerRows(args: {
  localPipelines: readonly PipelineData[];
  sharedRows: readonly PipelineInfo[];
  curatedRows?: readonly PipelineInfo[];
  sourceFilter: PipelineTriggerSourceFilter;
  searchQuery: string;
  triggerType: PipelineTriggerType;
  disabledIds?: ReadonlySet<string>;
  viewerId?: string | null;
  isListed?: (info: PipelineInfo) => boolean;
}): PipelineTriggerRow[] {
  const {
    localPipelines,
    sharedRows,
    curatedRows = [],
    sourceFilter,
    searchQuery,
    triggerType,
    disabledIds,
    viewerId,
    isListed,
  } = args;

  if (sourceFilter === 'shared') {
    return [];
  }

  const trimmedQuery = searchQuery.trim();
  const isDisabled = (id: string): boolean => disabledIds?.has(id) ?? false;

  const localRows: PipelineTriggerRow[] = localPipelines
    .filter((p) => {
      if (isDisabled(p.info.id)) return false;
      if (sourceFilter !== 'all' && p.info.source !== sourceFilter) {
        return false;
      }
      return matchesSearch(p.info, trimmedQuery);
    })
    .map((data) => ({ kind: 'local', info: data.info, data }));

  const curatedTriggerRows: PipelineTriggerRow[] = curatedRows
    .filter(
      (info) =>
        !isDisabled(info.id) &&
        (sourceFilter === 'all' || sourceFilter === 'curated') &&
        info.triggerTypes?.includes(triggerType) &&
        matchesSearch(info, trimmedQuery),
    )
    .map((info) => ({ kind: 'curated', info }));

  if (!shouldIncludeSharedRows(sourceFilter)) {
    return [...localRows, ...curatedTriggerRows];
  }

  const authorIds = authorShareRemoteIds(
    localRows.flatMap((row) =>
      !isListed || isListed(row.info) ? [row.info] : [],
    ),
    viewerId,
  );
  const sharedTriggerRows: PipelineTriggerRow[] = [];
  for (const info of sharedRows) {
    if (!info.remoteId) continue;
    if (isDisabled(info.id)) continue;
    if (
      viewerId &&
      info.createdBy?.id === viewerId &&
      authorIds.has(info.remoteId)
    ) {
      continue;
    }
    if (info.triggerTypes && !info.triggerTypes.includes(triggerType)) {
      continue;
    }
    sharedTriggerRows.push({
      kind: 'shared',
      info,
      remoteId: info.remoteId,
    });
  }

  return [...localRows, ...sharedTriggerRows, ...curatedTriggerRows];
}
