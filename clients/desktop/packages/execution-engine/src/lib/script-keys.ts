import type { ScriptScope } from '@canopy/protocol/scripts';

export function parseWorkspaceRepoScopedValue(
  value: string,
  prefix: string,
): { repoId: string; scopedValue: string } | null {
  const remainder = value.slice(prefix.length);
  const separatorIndex = remainder.indexOf(':');
  if (separatorIndex <= 0 || separatorIndex === remainder.length - 1) {
    return null;
  }

  return {
    repoId: remainder.slice(0, separatorIndex),
    scopedValue: remainder.slice(separatorIndex + 1),
  };
}

export function createScriptKey(
  scope: ScriptScope,
  scriptName: string,
  repoId?: string,
): string {
  if (scope === 'workspace-root') {
    return `workspace-root:${scriptName}`;
  }

  if (scope === 'workspace-repo') {
    if (!repoId) {
      throw new Error('repoId is required for workspace-repo script keys');
    }
    return `workspace-repo:${repoId}:${scriptName}`;
  }

  return `project:${scriptName}`;
}

export function parseScriptKey(
  scriptKey: string,
): { scope: ScriptScope; scriptName: string; repoId?: string } | null {
  if (scriptKey.startsWith('project:')) {
    const scriptName = scriptKey.slice('project:'.length);
    if (scriptName.length === 0) {
      return null;
    }
    return {
      scope: 'project',
      scriptName,
    };
  }

  if (scriptKey.startsWith('workspace-root:')) {
    const scriptName = scriptKey.slice('workspace-root:'.length);
    if (scriptName.length === 0) {
      return null;
    }
    return {
      scope: 'workspace-root',
      scriptName,
    };
  }

  if (scriptKey.startsWith('workspace-repo:')) {
    const parsed = parseWorkspaceRepoScopedValue(scriptKey, 'workspace-repo:');
    if (!parsed) {
      return null;
    }
    return {
      scope: 'workspace-repo',
      repoId: parsed.repoId,
      scriptName: parsed.scopedValue,
    };
  }

  return null;
}
