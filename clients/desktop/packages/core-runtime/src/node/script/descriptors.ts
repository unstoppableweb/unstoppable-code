import type { WorkerScriptDescriptor } from '@canopy/protocol/canopy-core';
import {
  createScriptKey,
  getScriptDisplayName,
  isLifecycleScriptName,
  type CommandShellDefinition,
  type ScriptDevServerPattern,
} from '@canopy/protocol/scripts';
import { WORKSPACE_ROOT_REPO_NAME } from '@canopy/protocol/ui-labels';

function withMetadata(
  descriptor: WorkerScriptDescriptor,
  devServerPattern: ScriptDevServerPattern | undefined,
  shell: CommandShellDefinition | undefined,
  interactive: boolean | undefined,
): WorkerScriptDescriptor {
  if (devServerPattern !== undefined)
    descriptor.devServerPattern = devServerPattern;
  if (shell !== undefined) descriptor.shell = shell;
  if (interactive === true) descriptor.interactive = true;
  return descriptor;
}

export function createProjectScriptDescriptor(
  scriptName: string,
  command: string,
  devServerPattern?: ScriptDevServerPattern,
  shell?: CommandShellDefinition,
  interactive?: boolean,
): WorkerScriptDescriptor {
  return withMetadata(
    {
      scriptKey: createScriptKey('project', scriptName),
      scriptName,
      label: getScriptDisplayName(scriptName),
      command,
      lifecycle: isLifecycleScriptName(scriptName) ? scriptName : 'custom',
      target: 'project',
    },
    devServerPattern,
    shell,
    interactive,
  );
}

export function createWorkspaceRepoScriptDescriptor(
  repoId: string,
  repoName: string,
  scriptName: string,
  command: string,
  devServerPattern?: ScriptDevServerPattern,
  shell?: CommandShellDefinition,
  interactive?: boolean,
): WorkerScriptDescriptor {
  return withMetadata(
    {
      scriptKey: createScriptKey('workspace-repo', scriptName, repoId),
      scriptName,
      label: `${repoName} — ${getScriptDisplayName(scriptName)}`,
      command,
      lifecycle: isLifecycleScriptName(scriptName) ? scriptName : 'custom',
      target: 'workspace-repo',
      repoId,
      repoName,
    },
    devServerPattern,
    shell,
    interactive,
  );
}

export function createWorkspaceRootScriptDescriptor(
  scriptName: string,
  command: string,
  devServerPattern?: ScriptDevServerPattern,
  shell?: CommandShellDefinition,
  interactive?: boolean,
): WorkerScriptDescriptor {
  return withMetadata(
    {
      scriptKey: createScriptKey('workspace-root', scriptName),
      scriptName,
      label: `${WORKSPACE_ROOT_REPO_NAME} — ${getScriptDisplayName(scriptName)}`,
      command,
      lifecycle: isLifecycleScriptName(scriptName) ? scriptName : 'custom',
      target: 'workspace-root',
    },
    devServerPattern,
    shell,
    interactive,
  );
}
