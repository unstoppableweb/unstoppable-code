import type {
  ScriptCompleteEvent,
  ScriptDescriptor,
  ScriptOutputEvent,
  ScriptRunResponse,
  ScriptStartedEvent,
} from '@canopy/desktop-shared/types';

export {
  createProjectScriptDescriptor,
  createWorkspaceRepoScriptDescriptor,
  createWorkspaceRootScriptDescriptor,
} from '@canopy/core-runtime/node/script/descriptors';

export type ScriptInvocation = ScriptStartedEvent['invocation'];

export function createScriptStartedEvent(
  projectId: string,
  worktreeId: string,
  script: ScriptDescriptor,
  invocation: ScriptInvocation,
  runId?: string,
): ScriptStartedEvent {
  return {
    projectId,
    worktreeId,
    script,
    invocation,
    runId,
  };
}

function lightDescriptor(script: ScriptDescriptor): ScriptDescriptor {
  const light: ScriptDescriptor = {
    scriptKey: script.scriptKey,
    scriptName: script.scriptName,
    label: script.label,
    command: '',
    lifecycle: script.lifecycle,
    target: script.target,
    repoId: script.repoId,
    repoName: script.repoName,
  };
  if (script.devServerPattern !== undefined) {
    light.devServerPattern = script.devServerPattern;
  }
  if (script.shell !== undefined) {
    light.shell = script.shell;
  }
  if (script.interactive === true) light.interactive = true;
  return light;
}

export function createScriptOutputEvent(
  projectId: string,
  worktreeId: string,
  script: ScriptDescriptor,
  invocation: ScriptInvocation,
  lines: string[],
  runId?: string,
): ScriptOutputEvent {
  return {
    projectId,
    worktreeId,
    script: lightDescriptor(script),
    invocation,
    runId,
    lines,
  };
}

export function createScriptCompleteEvent(
  projectId: string,
  worktreeId: string,
  script: ScriptDescriptor,
  invocation: ScriptInvocation,
  result: ScriptRunResponse,
  runId?: string,
): ScriptCompleteEvent {
  return {
    ...createScriptStartedEvent(
      projectId,
      worktreeId,
      script,
      invocation,
      runId,
    ),
    result: {
      success: result.success,
      exitCode: result.exitCode,
      output: '',
      timedOut: result.timedOut,
      durationMs: result.durationMs,
    },
  };
}
