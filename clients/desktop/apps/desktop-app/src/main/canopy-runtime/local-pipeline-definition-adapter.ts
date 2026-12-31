import type { DesktopPipelineDefinitionHandlers } from './core-pipeline-definition-adapter';

/**
 * The in-process `core.pipeline.definition.*` handlers a runtime serves where
 * no daemon route does (CAN-9910). The daemon holds the definitions on every
 * platform the app ships on (macOS, Linux and Windows), so production has
 * none and Electron main bundles no in-process definitions writer. Only a
 * test setup that switches the daemon route off replaces this module with
 * the in-process adapter.
 */
export function localPipelineDefinitionAdapter(): DesktopPipelineDefinitionHandlers | null {
  return null;
}
