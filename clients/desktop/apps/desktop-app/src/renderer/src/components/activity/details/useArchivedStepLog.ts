import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';
import { useEffect, useState } from 'react';
import type { ArchivedPipelineSource } from './pipelineDetailTypes';

export interface ArchivedStepLogIdentity {
  executionId: string;
  jobId: string;
  stepId: string;
  attempt: number;
  iteration: number;
  recovery?: number;
  logFilePath?: string;
}

export interface ArchivedStepLogView {
  loading: boolean;
  lines: string[];
  failure?: 'retrying' | 'unavailable';
  retry?: () => void;
  truncatedBytes?: number;
}

const IDLE_VIEW: ArchivedStepLogView = Object.freeze({
  loading: false,
  lines: [],
});

function identityKey(identity: ArchivedStepLogIdentity): string {
  return [
    identity.executionId,
    identity.jobId,
    identity.stepId,
    String(identity.attempt),
    String(identity.iteration),
    identity.recovery === undefined ? '' : String(identity.recovery),
    identity.logFilePath ?? '',
  ].join('\0');
}

/**
 * Reads one archived step log through the container-scoped archive transport.
 * Only a busy refusal is retried. Once read, an archived log is immutable and
 * never follows live output. Live runs use `useStepLogInterest` instead; an
 * archived detail must never reach `window.pipelines.readStepLog`.
 */
export function useArchivedStepLog(
  source: ArchivedPipelineSource | undefined,
  identity: ArchivedStepLogIdentity | null,
): ArchivedStepLogView {
  const key =
    source !== undefined && identity !== null
      ? `${source.projectId}\0${source.containerId}\0${identityKey(identity)}`
      : null;
  const [retryCount, setRetryCount] = useState(0);
  const [loaded, setLoaded] = useState<
    ({ key: string } & ArchivedStepLogView) | null
  >(null);

  const projectId = source?.projectId;
  const containerId = source?.containerId;
  const executionId = identity?.executionId;
  const jobId = identity?.jobId;
  const stepId = identity?.stepId;
  const attempt = identity?.attempt;
  const iteration = identity?.iteration;
  const recovery = identity?.recovery;
  const logFilePath = identity?.logFilePath;

  useEffect(() => {
    if (
      key === null ||
      projectId === undefined ||
      containerId === undefined ||
      executionId === undefined ||
      jobId === undefined ||
      stepId === undefined
    ) {
      return undefined;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (retried: boolean): Promise<void> => {
      try {
        const response =
          await window.api.archivedContainers.readExecutionStepLog({
            projectId,
            containerId,
            executionId,
            jobId,
            stepId,
            attempt,
            iteration,
            recovery,
            logFilePath,
          });
        if (!cancelled)
          setLoaded({
            key,
            loading: false,
            lines: response.lines,
            truncatedBytes: response.truncatedBytes,
          });
      } catch (error) {
        if (cancelled) return;
        const refusal = resolveIpcOperationFailure(error);
        // Remote Control v32 carries only status and retry advice. Preserve
        // the specific operation code whenever the local host supplied one.
        const busy =
          refusal?.code === 'core.archive.execution.busy' ||
          (refusal?.code === undefined &&
            refusal?.status === 'resource_exhausted' &&
            refusal.retry.kind === 'same_request');
        if (busy && !retried) {
          setLoaded({ key, loading: true, lines: [], failure: 'retrying' });
          timer = setTimeout(() => void read(true), 250);
        } else {
          if (!busy) reportClientAppError(error);
          setLoaded({
            key,
            loading: false,
            lines: [],
            failure: 'unavailable',
            retry: () => {
              setLoaded({ key, loading: true, lines: [], failure: 'retrying' });
              setRetryCount((count) => count + 1);
            },
          });
        }
      }
    };
    void read(false);
    return (): void => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    attempt,
    containerId,
    executionId,
    iteration,
    jobId,
    key,
    logFilePath,
    projectId,
    recovery,
    retryCount,
    stepId,
  ]);

  if (key === null) return IDLE_VIEW;
  if (loaded?.key !== key) return { loading: true, lines: [] };
  return loaded;
}

export function archivedStepLogMessage(
  view: ArchivedStepLogView,
): string | undefined {
  switch (view.failure) {
    case 'retrying':
      return 'Trying again…';
    case 'unavailable':
      return 'This archived log is unavailable.';
    default:
      return undefined;
  }
}

export function archivedStepLogFooter(
  view: ArchivedStepLogView,
): string | undefined {
  // The byte count describes the original prefix, including CRLF separators.
  return view.truncatedBytes === undefined
    ? undefined
    : `Log truncated - showing the first ${Math.ceil(view.truncatedBytes / 1024)} KB`;
}
