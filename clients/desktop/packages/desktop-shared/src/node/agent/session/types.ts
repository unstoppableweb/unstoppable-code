import type {
  AgentProvider as CoreAgentProvider,
  AgentSession,
  AgentSessionInterfacePort,
  AgentSessionOptions as CoreAgentSessionOptions,
  AgentSessionSendOptions,
  AgentSessionTurnSettings,
  ChatInputSubmitResult,
  SteeringTarget,
  TypedSteeringHandoff,
} from '@canopy/core-runtime/node/agent/session';
import type { PipelinePackageCapabilityOverlay } from '@canopy/execution-engine/types/pipeline';
import type { MaterializedCapabilityOverlay } from '../../delegation/agent-artifacts';

export type AgentSessionOptions<
  TAppAdvisorRuntime = unknown,
  TPipelineEditorRuntime = unknown,
> = CoreAgentSessionOptions<
  TAppAdvisorRuntime,
  TPipelineEditorRuntime,
  MaterializedCapabilityOverlay,
  PipelinePackageCapabilityOverlay
>;

export type AgentProvider<
  TOptions extends AgentSessionOptions = AgentSessionOptions,
  TInterfacePort extends AgentSessionInterfacePort = AgentSessionInterfacePort,
> = CoreAgentProvider<TOptions, TInterfacePort>;

export type {
  AgentSession,
  AgentSessionInterfacePort,
  AgentSessionSendOptions,
  AgentSessionTurnSettings,
  ChatInputSubmitResult,
  SteeringTarget,
  TypedSteeringHandoff,
};
