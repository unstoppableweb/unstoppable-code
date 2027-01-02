import type {
  CanopyToolPipelineYamlResult,
  ReadPipelineYamlInput,
} from '@canopy/execution-engine/node/canopy-tools/executor-ports';
import {
  canopyToolPipelineYamlCaller,
  readCanopyToolPipelineYaml,
  type CanopyToolCallerHost,
} from '@canopy/execution-engine/node/canopy-tools/session-operations';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { withAgentPlace } from '../canopy-runtime/agent-place';
import { activeAgentCoreOperations } from './active-agent-core-operations';

export type PipelineYamlReadRequest = ReadPipelineYamlInput & {
  projectId: string;
  worktreeId: string;
};

export type PipelineYamlReadResult = CanopyToolPipelineYamlResult;

const DESKTOP_TOOL_CALLER: CanopyToolCallerHost = {
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
};

export function readWorktreePipelineYaml(
  request: PipelineYamlReadRequest,
): Promise<PipelineYamlReadResult> {
  return withAgentPlace(
    canopyToolPipelineYamlCaller(DESKTOP_TOOL_CALLER),
    { workspaceId: request.projectId, worktreeId: request.worktreeId },
    () =>
      readCanopyToolPipelineYaml(
        activeAgentCoreOperations('pipelineYaml'),
        DESKTOP_TOOL_CALLER,
        request,
      ),
  );
}
