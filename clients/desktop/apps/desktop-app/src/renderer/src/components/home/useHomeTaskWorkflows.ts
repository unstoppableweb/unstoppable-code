import { useEffect } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';
import type { PipelineExecutionScope } from '@canopy/protocol/pipelines';
import { pipelineSupportsExecutionScope } from '@/lib/pipelineExecutionScope';
import { loadDisabledPipelineIdsBestEffort } from '@/lib/pipelineEnablement';
import {
  useHomeComposerStore,
  type HomeSelectedWorkflow,
} from '@/stores/homeComposerStore';

function attachmentStillFits(
  attached: HomeSelectedWorkflow,
  infos: readonly PipelineInfo[],
  disabledIds: ReadonlySet<string>,
  scope: PipelineExecutionScope,
): boolean {
  if (disabledIds.has(attached.id)) return false;
  if (attached.source !== 'user' && attached.source !== 'bundled') return true;
  const shadowed =
    attached.source === 'bundled' &&
    infos.some((info) => info.source === 'user' && info.id === attached.id);
  const current = infos.find(
    (info) => info.id === attached.id && info.source === attached.source,
  );
  return (
    !shadowed &&
    current !== undefined &&
    current.updatedAt === attached.pipeline.info.updatedAt &&
    current.triggerTypes?.includes('task_ready') === true &&
    pipelineSupportsExecutionScope(current, scope)
  );
}

export function useDropUnfitWorkflowPick(
  attached: HomeSelectedWorkflow | null,
  scope: PipelineExecutionScope,
  recheckKey: string,
): void {
  useEffect(() => {
    if (attached === null) return undefined;
    let cancelled = false;
    void Promise.all([
      window.pipelines.list(),
      loadDisabledPipelineIdsBestEffort(),
    ])
      .then(([listed, disabledIds]) => {
        if (cancelled || !listed.success || !listed.data) return;
        if (
          !attachmentStillFits(attached, listed.data, disabledIds, scope) &&
          useHomeComposerStore.getState().selectedWorkflow === attached
        ) {
          useHomeComposerStore.getState().detachWorkflow();
        }
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
      });
    return (): void => {
      cancelled = true;
    };
  }, [attached, scope, recheckKey]);
}
