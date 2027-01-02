import { useEffect, useState } from 'react';
import type { CanopyCapabilities } from '@canopy/app-core';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { PipelineData } from '@canopy/execution-engine/types/pipeline';
import {
  CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
  CANOPY_CLOUD_SERVER_ID,
} from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  PIPELINE_RUN_CONTEXT_COPY,
  type PipelineRunOn,
} from '@canopy/ui-app/workflows';

const STORAGE_KEY = 'canopy:workflows:run-on';
const MAX_REMEMBERED = 200;

function readChoices(): [string, PipelineRunOn][] {
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(STORAGE_KEY) ?? '[]',
    );
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry): [string, PipelineRunOn][] =>
      Array.isArray(entry) &&
      typeof entry[0] === 'string' &&
      (entry[1] === 'local' || entry[1] === 'cloud')
        ? [[entry[0], entry[1]]]
        : [],
    );
  } catch (error) {
    reportClientAppError(error);
    return [];
  }
}

export function loadPipelineRunOn(pipelineId: string): PipelineRunOn | null {
  return readChoices().find(([id]) => id === pipelineId)?.[1] ?? null;
}

export function savePipelineRunOn(
  pipelineId: string,
  runOn: PipelineRunOn,
): void {
  const choices = readChoices().filter(([id]) => id !== pipelineId);
  choices.push([pipelineId, runOn]);
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(choices.slice(-MAX_REMEMBERED)),
    );
  } catch (error) {
    reportClientAppError(error);
  }
}

export function usePipelineCloudRuns(): Pick<
  CanopyCapabilities,
  'pipelineCloudRuns'
> {
  const [pipelineCloudRuns, setPipelineCloudRuns] = useState(false);
  useEffect(() => {
    let live = true;
    let reads = 0;
    const read = (): void => {
      const current = ++reads;
      window.pipelines
        .cloudRunsAvailability()
        .then((answer): void => {
          if (live && current === reads)
            setPipelineCloudRuns(answer.pipelineCloudRuns === true);
        })
        .catch((error: unknown): void => {
          reportClientAppError(error);
        });
    };
    read();
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, read);
    return (): void => {
      live = false;
      window.removeEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, read);
    };
  }, []);
  return { pipelineCloudRuns };
}

export function cloudRunSourceUnavailable(
  pipeline: PipelineData,
): string | undefined {
  return cloudRunPipelineId(pipeline) === null
    ? PIPELINE_RUN_CONTEXT_COPY.cloudSourceUnavailable
    : undefined;
}

export function cloudRunPipelineId(pipeline: PipelineData): string | null {
  const { info } = pipeline;
  if (info.source === 'project')
    return info.id.startsWith('project--') ? info.id : null;
  if (info.source === 'shared')
    return info.serverId === CANOPY_CLOUD_SERVER_ID &&
      info.remoteId !== undefined
      ? info.id
      : null;
  if (info.source !== 'curated') return null;
  if (info.curatedKey !== undefined) return `curated:${info.curatedKey}`;
  return info.id.startsWith('curated:') ? info.id : null;
}
