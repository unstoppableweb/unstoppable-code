import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import {
  acquirePipelineDetailLease,
  acquirePipelineSummaryInterest,
  pipelineDetailOwnerKey,
  releasePipelineDetailLease,
  type PipelineDetailOwner,
} from '../lib/pipelineDetailLeases';
import type { StepLogIdentity } from '../lib/pipelineRunOutput';
import { usePipelineRunsStore } from './pipelineRunsStore';
import {
  acquireStepLogInterest,
  getStepLogView,
  stepLogInterestKey,
  subscribeStepLog,
  type StepLogInterest,
  type StepLogView,
} from './pipelineStepLogStore';

export type { PipelineDetailOwner } from '../lib/pipelineDetailLeases';

function hasCompleteDetail(state: ExecutionState | undefined): boolean {
  return Boolean(state?.job_definitions && state.job_groups);
}

export function ensurePipelineExecutionDetail(
  executionId: string,
): Promise<ExecutionState | null> {
  const store = usePipelineRunsStore.getState();
  const cached = store.statesById[executionId];
  if (cached && hasCompleteDetail(cached)) {
    return Promise.resolve(cached);
  }
  return store.loadExecutionDetails(executionId);
}

export interface PipelineExecutionDetailLeaseResult {
  loadFailed: boolean;
}

function parseOwnerKey(ownerKey: string): PipelineDetailOwner | null {
  const separator = ownerKey.indexOf('/');
  if (separator <= 0) return null;
  return {
    projectId: ownerKey.slice(0, separator),
    worktreeId: ownerKey.slice(separator + 1),
  };
}

export function usePipelineExecutionDetailLease(
  owner: PipelineDetailOwner | null | undefined,
  executionId: string | null,
  enabled: boolean,
): PipelineExecutionDetailLeaseResult {
  const ownerKey = pipelineDetailOwnerKey(owner);
  const active = enabled && executionId !== null;
  const hasState = usePipelineRunsStore((state) =>
    executionId !== null ? state.statesById[executionId] !== undefined : false,
  );
  const [failedExecutionId, setFailedExecutionId] = useState<string | null>(
    null,
  );

  useEffect(() => {
    if (!active || executionId === null) return undefined;
    const lease = acquirePipelineDetailLease(
      parseOwnerKey(ownerKey),
      executionId,
    );
    return (): void => {
      if (releasePipelineDetailLease(lease)) {
        usePipelineRunsStore.getState().releaseExecutionDetail(executionId);
      }
    };
  }, [active, executionId, ownerKey]);

  useEffect(() => {
    if (!active || executionId === null || hasState) return undefined;
    let cancelled = false;
    setFailedExecutionId((current) =>
      current === executionId ? null : current,
    );
    void ensurePipelineExecutionDetail(executionId).then((result) => {
      if (!cancelled && result === null) {
        setFailedExecutionId(executionId);
      }
    });
    return (): void => {
      cancelled = true;
    };
  }, [active, executionId, hasState]);

  return {
    loadFailed:
      active &&
      executionId !== null &&
      !hasState &&
      failedExecutionId === executionId,
  };
}

export function usePipelineExecutionSummaryInterest(
  executionIds: readonly string[],
): void {
  const idsKey = executionIds.join('\0');
  useEffect(() => {
    if (idsKey.length === 0) return undefined;
    const releases = idsKey.split('\0').map(acquirePipelineSummaryInterest);
    return (): void => {
      for (const release of releases) {
        release();
      }
    };
  }, [idsKey]);
}

export interface UseStepLogInterestOptions {
  identity: StepLogIdentity;
  logFilePath?: string;
  terminal: boolean;
  enabled: boolean;
  acceptsLiveOutput?: boolean;
}

const IDLE_STEP_LOG_VIEW: StepLogView = Object.freeze({
  status: 'ready',
  lines: [],
});

function noopUnsubscribe(): void {}

export function useStepLogInterest({
  identity,
  logFilePath,
  terminal,
  enabled,
  acceptsLiveOutput = true,
}: UseStepLogInterestOptions): StepLogView {
  const request = {
    identity,
    logFilePath,
    terminal,
    acceptsLiveOutput,
  };
  const key = enabled ? stepLogInterestKey(request) : null;
  const requestRef = useRef(request);
  requestRef.current = request;
  const interestRef = useRef<StepLogInterest | null>(null);

  useLayoutEffect(() => {
    if (key === null) return undefined;
    const interest = acquireStepLogInterest(requestRef.current);
    interestRef.current = interest;
    return (): void => {
      interest.release();
      if (interestRef.current === interest) {
        interestRef.current = null;
      }
    };
  }, [key]);

  useEffect(() => {
    interestRef.current?.setTerminal(terminal);
  }, [key, terminal]);

  const subscribe = useCallback(
    (listener: () => void): (() => void) =>
      key === null ? noopUnsubscribe : subscribeStepLog(key, listener),
    [key],
  );
  const getSnapshot = useCallback(
    (): StepLogView =>
      key === null ? IDLE_STEP_LOG_VIEW : getStepLogView(key),
    [key],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
