import type * as Pipeline from '@canopy/core-runtime/node/pipeline';
import type * as PipelineDaemon from '@canopy/core-runtime/node/pipeline/daemon';
import type * as DefinitionAdapter from '../main/canopy-runtime/core-pipeline-definition-adapter';
jest.mock('@canopy/core-runtime/node/pipeline', () => {
  const actual = jest.requireActual<typeof Pipeline>(
    '@canopy/core-runtime/node/pipeline',
  );
  return {
    ...actual,
    DAEMON_PIPELINE_DEFINITION_PLATFORMS: {
      darwin: false,
      linux: false,
      win32: false,
    },
    // Main asks the owner check through this barrel (CAN-9910), as the
    // daemon subpath below answers it.
    isDaemonPipelineDefinitionOwner: (
      platform: Parameters<typeof actual.isDaemonPipelineDefinitionOwner>[0],
      ownership?: Parameters<typeof actual.isDaemonPipelineDefinitionOwner>[1],
    ): boolean =>
      ownership !== undefined
        ? actual.isDaemonPipelineDefinitionOwner(platform, ownership)
        : false,
  };
});
jest.mock('@canopy/core-runtime/node/pipeline/daemon', () => {
  const actual = jest.requireActual<typeof PipelineDaemon>(
    '@canopy/core-runtime/node/pipeline/daemon',
  );
  return {
    ...actual,
    isDaemonPipelineDefinitionOwner: (
      platform: Parameters<typeof actual.isDaemonPipelineDefinitionOwner>[0],
      ownership?: Parameters<typeof actual.isDaemonPipelineDefinitionOwner>[1],
    ): boolean =>
      ownership !== undefined
        ? actual.isDaemonPipelineDefinitionOwner(platform, ownership)
        : false,
  };
});
// With the daemon route off, the runtime serves the in-process adapter that
// production never bundles (CAN-9910). The adapter module is taken from the
// registry that loads this mock (the runtime's own), not resolved per call:
// a runtime created inside `jest.isolateModules` would otherwise load a second
// copy of the desktop chat storage ports into the isolated registry and clash
// with the slots a daemon composition installed there.
jest.mock('../main/canopy-runtime/local-pipeline-definition-adapter', () => {
  const { createCorePipelineDefinitionAdapter } = jest.requireActual<
    typeof DefinitionAdapter
  >('../main/canopy-runtime/core-pipeline-definition-adapter');
  return {
    localPipelineDefinitionAdapter: (): ReturnType<
      typeof createCorePipelineDefinitionAdapter
    > => createCorePipelineDefinitionAdapter(),
  };
});
