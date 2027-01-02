import type { RuntimeModule } from '@canopy/core-runtime';
import {
  CORE_AGENT_DEFERRED_TOOLS_CALLER_GRANTS,
  CORE_AGENT_DEFERRED_TOOLS_OPERATIONS,
  createCoreAgentDeferredToolsModule,
  type CoreAgentDeferredToolsModuleOptions,
} from '@canopy/core-runtime/node/agent/deferred-tools/module';

export {
  CORE_AGENT_DEFERRED_TOOLS_CALLER_GRANTS,
  CORE_AGENT_DEFERRED_TOOLS_OPERATIONS,
};

export function createDaemonAgentDeferredToolsModule(
  options: Pick<
    CoreAgentDeferredToolsModuleOptions,
    'brandInternalName' | 'hostRequestTimeoutMs' | 'turnHost' | 'ownReload'
  > = {},
): RuntimeModule {
  return createCoreAgentDeferredToolsModule(options).module;
}
