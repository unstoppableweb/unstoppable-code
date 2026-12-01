/**
 * The agent read contracts and pure projections the hosted MCP remote tools
 * use, independent of where a computer's state is read from.
 */
export type * from './types';
export {
  projectRemoteControlAgentProject,
  projectRemoteControlAgentTask,
} from './agent-projection';
export {
  projectRemoteControlAgentTaskEntities,
  withRemoteControlAgentWatchers,
} from './task-entities';
export { projectRemoteControlAgentHooks } from './hooks';
export type { AgentHookRead, AgentHookReadInput } from './hooks';
