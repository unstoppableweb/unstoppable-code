import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import {
  CORE_AGENT_DEFINITIONS_CALLER_GRANTS,
  CORE_AGENT_DEFINITIONS_OPERATIONS,
  createCoreAgentDefinitionsModule,
  type CoreAgentDefinitionsModuleResult,
} from '@canopy/core-runtime/node/agent/definitions';

export {
  CORE_AGENT_DEFINITIONS_CALLER_GRANTS,
  CORE_AGENT_DEFINITIONS_OPERATIONS,
};

/**
 * The daemon's `core.agentDefinitions.*` module and its single
 * `AgentDefinitionsStore` instance over `<dataRoot>/agent-models.json`.
 * Sharing this store instance with `core.agentSharing.*` guarantees a single
 * serialized writer for `agent-models.json` across the entire daemon.
 */
export function createDaemonAgentDefinitions(options: {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly brandId: string;
}): CoreAgentDefinitionsModuleResult {
  return createCoreAgentDefinitionsModule({
    dataRoot: options.dataRoot,
    os: options.os,
    brandInternalName: options.brandId,
  });
}

export function createDaemonAgentDefinitionsModule(options: {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly brandId: string;
}): RuntimeModule {
  return createDaemonAgentDefinitions(options).module;
}
