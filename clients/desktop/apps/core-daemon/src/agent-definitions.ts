import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import {
  CORE_AGENT_DEFINITIONS_CALLER_GRANTS,
  CORE_AGENT_DEFINITIONS_OPERATIONS,
  createCoreAgentDefinitionsModule,
  type AgentDefinitionsAccess,
  type CoreAgentDefinitionsModuleResult,
} from '@canopy/core-runtime/node/agent/definitions';

export {
  CORE_AGENT_DEFINITIONS_CALLER_GRANTS,
  CORE_AGENT_DEFINITIONS_OPERATIONS,
};

export function createDaemonAgentDefinitions(options: {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly brandId: string;
  readonly access?: () => AgentDefinitionsAccess | undefined;
  readonly onChange?: () => void;
}): CoreAgentDefinitionsModuleResult {
  return createCoreAgentDefinitionsModule({
    dataRoot: options.dataRoot,
    os: options.os,
    brandInternalName: options.brandId,
    ...(options.access ? { access: options.access } : {}),
    ...(options.onChange ? { onChange: options.onChange } : {}),
  });
}

export function createDaemonAgentDefinitionsModule(options: {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly brandId: string;
}): RuntimeModule {
  return createDaemonAgentDefinitions(options).module;
}
