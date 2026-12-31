import type { AgentDefinitionsStore } from '@canopy/core-runtime/node/agent/definitions';
import type { DaemonResourceContextGuard } from '@canopy/core-runtime/node/workspace/resource-context-guard';
import {
  CORE_AGENT_SHARING_CALLER_GRANTS,
  CORE_AGENT_SHARING_OPERATIONS,
  createCoreAgentSharingModule,
  type AgentSharingHostPort,
} from '@canopy/core-runtime/node/agent/sharing';

export { CORE_AGENT_SHARING_CALLER_GRANTS, CORE_AGENT_SHARING_OPERATIONS };

export function createDaemonAgentSharingModule(options: {
  readonly store: AgentDefinitionsStore;
  readonly apiNamespace?: string;
  readonly brandInternalName?: string;
  readonly cloudDisplayName?: string;
  readonly guard?: DaemonResourceContextGuard;
  readonly hostPort?: AgentSharingHostPort;
}): ReturnType<typeof createCoreAgentSharingModule> {
  return createCoreAgentSharingModule(options);
}
