import type {
  WorkerPipelineExecutionStartParams,
  WorkerPipelineHostLaunch,
  WorkerPipelineHostRequest,
  WorkerPipelineWithoutAppRefusalDetails,
  WorkerPipelineWithoutAppRefusalReason,
} from '@canopy/protocol/canopy-core';
import { isPipelineReviewAccountUnusable } from '../execution/worker-pipelines';
import type {
  PipelineAgentPayer,
  PipelineHostLaunch,
  PipelineHostSettlement,
} from './protocol';
import type { PipelineOwnerRunIdentity } from './supervisor';

export interface PipelineNoAppRun {
  readonly identity: PipelineOwnerRunIdentity;
  readonly launch: Pick<WorkerPipelineHostLaunch, 'event'> &
    Partial<
      Pick<WorkerPipelineHostLaunch, 'cwd' | 'repoPath' | 'bundledActionsDir'>
    >;
  readonly startedWithoutApp: boolean;
  readonly outsideApp?: boolean;
}

export interface PipelineNoAppOwner {
  readonly guardAccess?: (
    signal: AbortSignal,
    check: () => Promise<void>,
  ) => Promise<() => boolean | 'expired'>;
  refusal(
    params: WorkerPipelineExecutionStartParams,
    launch: WorkerPipelineHostLaunch,
    outsideApp: boolean,
    phase?: 'start' | 'retained',
  ): Promise<
    | WorkerPipelineWithoutAppRefusalReason
    | WorkerPipelineWithoutAppRefusalDetails
    | undefined
  >;
  readonly admitAgentSteps?: (
    start: PipelineHostLaunch,
    phase: 'start' | 'retained',
    signal: AbortSignal,
  ) => Promise<PipelineHostLaunch>;
  readonly endRun?: (executionId: string) => void;
  answer(
    run: PipelineNoAppRun,
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
  ): Promise<PipelineHostSettlement | undefined>;
}

export interface PipelineNoAppRunRecord {
  readonly params: WorkerPipelineExecutionStartParams;
  readonly launch: WorkerPipelineHostLaunch;
  readonly outsideApp: boolean;
  readonly projectFolder?: string;
  readonly agentPayer?: PipelineAgentPayer;
  readonly reviewAccount?: string;
}

export interface PipelineNoAppRunRecords {
  save(record: PipelineNoAppRunRecord): Promise<void>;
  load(executionId: string): Promise<
    | (PipelineNoAppRunRecord & {
        readonly processEnvironment: Readonly<Record<string, string>>;
      })
    | null
  >;
  forget(executionId: string): Promise<void>;
}

export async function readPipelineAccess(
  guard: PipelineNoAppOwner['guardAccess'],
  signal: AbortSignal,
  check: () => Promise<void>,
  unavailable: () => Error,
  retry: boolean,
): Promise<() => boolean> {
  if (!guard) {
    await check();
    return () => true;
  }
  const finish = await guard(signal, check).catch((error: unknown) => {
    if (retry && !isPipelineReviewAccountUnusable(error)) throw unavailable();
    throw error;
  });
  return () => {
    const current = finish();
    if (current === true) return true;
    if (retry || current === 'expired' || signal.aborted) throw unavailable();
    return false;
  };
}
