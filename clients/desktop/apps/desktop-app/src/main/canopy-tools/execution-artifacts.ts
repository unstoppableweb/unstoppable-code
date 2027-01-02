import {
  readExecutionArtifact as readArtifact,
  type ExecutionArtifact,
  type ExecutionArtifactContent,
} from '@canopy/execution-engine/node/pipelines/execution-artifacts';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';

export async function readExecutionArtifact(
  state: ExecutionState,
  artifact: ExecutionArtifact,
): Promise<ExecutionArtifactContent | null> {
  const { createElectronExecutionRuntime } =
    await import('../pipelines/execution-runtime');
  return readArtifact(
    state,
    artifact,
    createElectronExecutionRuntime().executionsDir,
  );
}
