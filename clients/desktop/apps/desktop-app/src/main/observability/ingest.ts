import {
  createPipelineObservabilityFeed,
  type AgentObservabilityHostTypes,
  type AgentObservabilityIngest,
  type ExecutionObservabilityIngest,
  type PipelineObservabilityFeed,
} from '@canopy/core-runtime/observability';
import { getObservabilityService } from './index';
import type {
  AppDiagnosticRecord,
  ObservabilityService,
  PipelineExecutionStateSyncInput,
  SessionDiagnosticRecord,
  TranscriptSeedOptions,
} from './service';

export interface DesktopAgentObservabilityTypes extends AgentObservabilityHostTypes {
  turnStart: Parameters<ObservabilityService['startChatTurn']>[0];
  steeringInput: Parameters<ObservabilityService['observeSteeringInput']>[0];
  transcriptSeed: TranscriptSeedOptions;
  createdPullRequest: Parameters<
    ObservabilityService['recordCreatedPullRequest']
  >[0];
  sessionDiagnostic: SessionDiagnosticRecord;
}

export type DesktopExecutionObservabilityIngest = ExecutionObservabilityIngest<
  PipelineExecutionStateSyncInput,
  AppDiagnosticRecord
> &
  AgentObservabilityIngest<DesktopAgentObservabilityTypes>;

export function getExecutionObservabilityIngest(): DesktopExecutionObservabilityIngest {
  return getObservabilityService();
}

export function createDesktopPipelineObservabilityFeed(): PipelineObservabilityFeed<PipelineExecutionStateSyncInput> {
  return createPipelineObservabilityFeed(getExecutionObservabilityIngest());
}
