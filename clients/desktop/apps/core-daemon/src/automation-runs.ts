import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import { createCoreAutomationRunListHandlers } from '@canopy/core-runtime/node/automation/run-list';
import {
  AUTOMATION_GRANTS,
  CORE_AUTOMATION_RUN_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';

export const CORE_AUTOMATION_RUN_READ_CALLER_GRANTS = [
  AUTOMATION_GRANTS.read,
] as const;

export interface DaemonAutomationRunsOptions {
  readonly dataRoot: string;
}

export function createDaemonAutomationRunsModule(
  options: DaemonAutomationRunsOptions,
): RuntimeModule {
  const handlers = createCoreAutomationRunListHandlers({
    dataRoot: options.dataRoot,
  });
  return defineRuntimeModule({
    name: 'core.automation.runs',
    plane: 'core',
    definitions: {
      queries: CORE_AUTOMATION_RUN_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: handlers,
      instructions: {},
      streams: {},
    },
  });
}
