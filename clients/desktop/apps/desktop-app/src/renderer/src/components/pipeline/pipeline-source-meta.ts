import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';
import {
  PIPELINE_FILTER_SOURCES,
  PIPELINE_SOURCE_LABELS,
  pipelineSourceBadgeClassName,
} from '@canopy/ui-shared/lib';

export type PipelineSource = PipelineInfo['source'] | 'curated';

interface SourceMeta {
  label: string;
  badgeClass: string;
}

export const PIPELINE_SOURCE_META: Record<PipelineSource, SourceMeta> = {
  curated: {
    label: PIPELINE_SOURCE_LABELS.curated,
    badgeClass: pipelineSourceBadgeClassName('curated'),
  },
  user: {
    label: PIPELINE_SOURCE_LABELS.user,
    badgeClass: pipelineSourceBadgeClassName('user'),
  },
  project: {
    label: PIPELINE_SOURCE_LABELS.project,
    badgeClass: pipelineSourceBadgeClassName('project'),
  },
  bundled: {
    label: PIPELINE_SOURCE_LABELS.bundled,
    badgeClass: pipelineSourceBadgeClassName('bundled'),
  },
  shared: {
    label: PIPELINE_SOURCE_LABELS.shared,
    badgeClass: pipelineSourceBadgeClassName('shared'),
  },
};

export const PIPELINE_SOURCES: readonly PipelineSource[] =
  PIPELINE_FILTER_SOURCES;
