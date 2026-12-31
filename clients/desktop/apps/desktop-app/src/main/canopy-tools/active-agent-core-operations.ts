import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import {
  agentCoreOperations,
  type AgentCoreOperationDispatcher,
  type AgentToolFamily,
} from './agent-core-operations';

export function activeAgentCoreOperations(
  family: AgentToolFamily,
): AgentCoreOperationDispatcher {
  return agentCoreOperations(family, getActiveDesktopRuntime);
}
