import type { RuntimeModule } from '@canopy/core-runtime';
import {
  CORE_AGENT_DEFERRED_TOOLS_CALLER_GRANTS,
  CORE_AGENT_DEFERRED_TOOLS_OPERATIONS,
  createCoreAgentDeferredToolsModule,
} from '@canopy/core-runtime/node/agent/deferred-tools/module';

export {
  CORE_AGENT_DEFERRED_TOOLS_CALLER_GRANTS,
  CORE_AGENT_DEFERRED_TOOLS_OPERATIONS,
};

/**
 * The daemon's `core.agent.deferredTools.*` module (CAN-9909): owns catalog
 * projection, search ranking, issued-ref tracking, load classification, keyed
 * load idempotency, and the peer-bound `core.agent.deferredTools.hostRequests`
 * reverse bridge to Electron main for catalog snapshot reads and CAN-4127
 * reload lifecycle admissions.
 */
export function createDaemonAgentDeferredToolsModule(
  options: {
    readonly brandInternalName?: string;
    readonly hostRequestTimeoutMs?: number;
  } = {},
): RuntimeModule {
  return createCoreAgentDeferredToolsModule(options).module;
}
