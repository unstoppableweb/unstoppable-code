import type {
  InterruptedChatRecorder,
  SubagentExecutionWorker,
  TurnExecutionWorker,
} from '@canopy/core-runtime/node/agent/turns';
import type { CreateDaemonAgentHost } from './agent-host';
import { unavailableDaemonAgentHostService } from './agent-host-health';

/**
 * What the daemon chat host runs on (CAN-6995 S6c-2). Each seam is a plain
 * object, so a test or a spawned core's fixture module can supply it.
 */
export interface DaemonChatHostSeams {
  /** The provider worker the host's chat turns run on. */
  readonly turns: TurnExecutionWorker;
  readonly subagents: SubagentExecutionWorker;
  /** Where a quit or a restart records the chats it interrupted. */
  readonly interruptions: InterruptedChatRecorder;
  /** Whether the host reconciles interrupted turns when it starts. */
  readonly reconciliation: 'on_start' | 'off';
}

export type CreateDaemonChatHostFactory = (
  seams: DaemonChatHostSeams,
) => CreateDaemonAgentHost;

/**
 * The daemon chat host's factory. This build composes no chat host behind it
 * yet: the host it returns serves no chat operation and reports
 * `not_composed`, as a daemon with no factory does.
 */
export const createDaemonChatHostFactory: CreateDaemonChatHostFactory =
  () => () => ({ service: unavailableDaemonAgentHostService('not_composed') });
