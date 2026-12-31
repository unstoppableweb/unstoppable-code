import type { RuntimeModule } from '@canopy/core-runtime';
import type { AgentDefinitionsStore } from '@canopy/core-runtime/node/agent/definitions';
import {
  CORE_AGENT_SHARING_CALLER_GRANTS,
  CORE_AGENT_SHARING_OPERATIONS,
  createCoreAgentSharingModule,
  type AgentSharingHostPort,
} from '@canopy/core-runtime/node/agent/sharing';

export { CORE_AGENT_SHARING_CALLER_GRANTS, CORE_AGENT_SHARING_OPERATIONS };

/**
 * The daemon's `core.agentSharing.*` module sharing the single
 * `AgentDefinitionsStore` instance over `<dataRoot>/agent-models.json` and
 * its `core.agentSharing.hostRequests` reverse callback bridge (CAN-9909).
 * `safeStorage` and Cloud auth stay in Electron via host requests.
 */
export function createDaemonAgentSharingModule(options: {
  readonly store: AgentDefinitionsStore;
  readonly apiNamespace?: string;
  readonly brandInternalName?: string;
  readonly cloudDisplayName?: string;
  readonly hostPort?: AgentSharingHostPort;
}): RuntimeModule {
  return createCoreAgentSharingModule(options).module;
}
