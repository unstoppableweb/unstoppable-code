import {
  canopyToolScriptStatus,
  loadCanopyToolScriptOutput,
  resolveCanopyToolScriptKey,
  type CanopyToolScriptOutput,
  type CanopyToolScriptWorkspace,
} from '@canopy/execution-engine/node/canopy-tools/script-output';
import { activeAgentCoreOperations } from '../canopy-tools/active-agent-core-operations';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { readWorkspaceConfig } from '../lib/workspace-persistence';
import { getWorkspaceType, isCoworkWorkspace } from '../lib/workspace-registry';

export type ScriptOutputSnapshot = CanopyToolScriptOutput;

function scriptWorkspace(projectId: string): CanopyToolScriptWorkspace {
  return {
    type: getWorkspaceType(projectId),
    repos: async () => (await readWorkspaceConfig(projectId)).repos,
  };
}

export async function loadScriptOutputSnapshot(args: {
  projectId: string;
  worktreeId?: string;
  scriptId: string;
  repo?: string;
  maxLines?: number;
}): Promise<ScriptOutputSnapshot> {
  const workspace = scriptWorkspace(args.projectId);
  return loadCanopyToolScriptOutput(
    activeAgentCoreOperations('scriptOutput'),
    {
      clientInstanceId: 'desktop-main',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    },
    isCoworkWorkspace(args.projectId)
      ? { ...workspace, type: 'cowork' }
      : workspace,
    { ...args, worktreeId: args.worktreeId ?? '' },
  );
}

export function resolveScriptKey(args: {
  projectId: string;
  scriptId: string;
  repo?: string;
}): Promise<{ scriptKey: string } | { error: string }> {
  return resolveCanopyToolScriptKey(scriptWorkspace(args.projectId), args);
}

export const mapHumanStatus = canopyToolScriptStatus;
