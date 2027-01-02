import {
  SHARED_AUTOMATION_ACTION_PIPELINE_KEY,
  type SharedAutomationDocument,
} from '@canopy/protocol/automations';
import type { AutomationPipelineUpdatePlan } from '@canopy/desktop-shared/lib/automation-install';
import type {
  AutomationPipelineAssetChanges,
  InstallAutomationPipelinesResponse,
  PreviewAutomationPipelinesResponse,
} from '@canopy/desktop-shared/types';

export interface SharedPackagedPipeline {
  key: string;
  name: string;
  pipelineContentHash: string;
  isActionPipeline: boolean;
}

export function sharedPackagedPipelines(
  automation: SharedAutomationDocument,
): SharedPackagedPipeline[] {
  const action = automation.action;
  if (action.type === 'worktree_pipeline') {
    return action.pipeline.source === 'packaged'
      ? [
          {
            key: action.pipeline.key,
            name: action.pipeline.name ?? 'Included pipeline',
            pipelineContentHash: action.pipeline.pipelineContentHash,
            isActionPipeline:
              action.pipeline.key === SHARED_AUTOMATION_ACTION_PIPELINE_KEY,
          },
        ]
      : [];
  }
  const pipelines: SharedPackagedPipeline[] = [];
  for (const dependency of action.pipelineDependencies ?? []) {
    if (dependency.pipeline.source !== 'packaged') continue;
    pipelines.push({
      key: dependency.key,
      name: dependency.pipeline.name ?? dependency.key,
      pipelineContentHash: dependency.pipeline.pipelineContentHash,
      isActionPipeline: false,
    });
  }
  return pipelines;
}

export type PackagedPipelineReviewStatus =
  | 'new'
  | 'reused'
  | 'update'
  | 'unchanged'
  | 'removed'
  | 'pending';

export interface PackagedPipelineReviewRow {
  key: string;
  name: string;
  status: PackagedPipelineReviewStatus;
  rawPipeline?: string;
  fileChanges?: AutomationPipelineAssetChanges[];
}

export const PACKAGED_PIPELINE_STATUS_LABELS: Record<
  PackagedPipelineReviewStatus,
  string
> = {
  new: 'New',
  reused: 'Already on this computer',
  update: 'Update',
  unchanged: 'No changes',
  removed: 'No longer used',
  pending: 'Checking…',
};

function previewStatus(
  entry: PreviewAutomationPipelinesResponse['pipelines'][number],
): PackagedPipelineReviewStatus {
  switch (entry.outcome) {
    case 'created':
      return 'new';
    case 'kept':
      return 'unchanged';
    case 'reused':
      return entry.rewrites ? 'update' : 'reused';
  }
}

function hasFileChanges(change: AutomationPipelineAssetChanges): boolean {
  return (
    change.added.length > 0 ||
    change.updated.length > 0 ||
    change.overwritten.length > 0 ||
    change.kept.length > 0
  );
}

export function packagedPipelineReviewRows({
  pipelines,
  updatePlan,
  preview,
  localPipelineName,
}: {
  pipelines: readonly SharedPackagedPipeline[];
  updatePlan?: AutomationPipelineUpdatePlan | null;
  preview?: PreviewAutomationPipelinesResponse | null;
  localPipelineName?: (localPipelineId: string) => string | undefined;
}): PackagedPipelineReviewRow[] {
  const recorded = new Map(
    (updatePlan?.existingPipelines ?? []).map((entry) => [
      entry.key,
      entry.expectedContentHash,
    ]),
  );
  const previewed = new Map(
    (preview?.pipelines ?? []).map((entry) => [entry.key, entry]),
  );
  const rows: PackagedPipelineReviewRow[] = pipelines.map((pipeline) => {
    if (updatePlan) {
      const recordedHash = recorded.get(pipeline.key);
      const entry = previewed.get(pipeline.key);
      if (entry) {
        const fileChanges = entry.assetChanges.filter(hasFileChanges);
        const definitionChanged = recordedHash !== entry.pipelineContentHash;
        const status =
          entry.outcome === 'created' && recordedHash !== undefined
            ? definitionChanged ||
              fileChanges.some(
                (change) =>
                  change.added.length +
                    change.updated.length +
                    change.overwritten.length >
                  0,
              )
              ? 'update'
              : 'unchanged'
            : previewStatus(entry);
        return {
          key: pipeline.key,
          name: pipeline.name,
          status,
          ...(status === 'update' && definitionChanged
            ? { rawPipeline: entry.rawPipeline }
            : {}),
          ...(fileChanges.length > 0 ? { fileChanges } : {}),
        };
      }
      return {
        key: pipeline.key,
        name: pipeline.name,
        status:
          recordedHash === undefined
            ? 'new'
            : recordedHash === pipeline.pipelineContentHash
              ? 'unchanged'
              : 'update',
      };
    }
    const outcome = previewed.get(pipeline.key)?.outcome;
    return {
      key: pipeline.key,
      name: pipeline.name,
      status:
        outcome === undefined
          ? 'pending'
          : outcome === 'created'
            ? 'new'
            : 'reused',
    };
  });
  for (const dropped of updatePlan?.dropped ?? []) {
    rows.push({
      key: dropped.key,
      name: localPipelineName?.(dropped.localPipelineId) ?? dropped.key,
      status: 'removed',
    });
  }
  return rows;
}

function fileCount(count: number): string {
  return `${String(count)} ${count === 1 ? 'file' : 'files'}`;
}

export interface PackagedPipelineFileChangeLine {
  tone: 'warning' | 'secondary';
  text: string;
}

export function packagedPipelineFileChangeLines(
  changes: readonly AutomationPipelineAssetChanges[],
): PackagedPipelineFileChangeLine[] {
  const lines: PackagedPipelineFileChangeLine[] = [];
  for (const change of changes) {
    const folder = `“${change.assetId}”`;
    if (change.overwritten.length > 0) {
      lines.push({
        tone: 'warning',
        text: `Overwrites ${fileCount(change.overwritten.length)} you changed in ${folder}: ${change.overwritten.join(', ')}`,
      });
    }
    if (change.updated.length > 0) {
      lines.push({
        tone: 'secondary',
        text: `Updates ${fileCount(change.updated.length)} in ${folder}`,
      });
    }
    if (change.added.length > 0) {
      lines.push({
        tone: 'secondary',
        text: `Adds ${fileCount(change.added.length)} to ${folder}`,
      });
    }
    if (change.kept.length > 0) {
      lines.push({
        tone: 'secondary',
        text: `Keeps ${fileCount(change.kept.length)} in ${folder} as they are on this computer: ${change.kept.join(', ')}`,
      });
    }
  }
  return lines;
}

export function stagedActionPipelineId(
  stage: InstallAutomationPipelinesResponse,
): string | undefined {
  return stage.pipelines.find(
    (entry) => entry.key === SHARED_AUTOMATION_ACTION_PIPELINE_KEY,
  )?.localPipelineId;
}
