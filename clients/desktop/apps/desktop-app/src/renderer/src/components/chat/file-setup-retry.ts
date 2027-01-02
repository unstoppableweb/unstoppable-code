import type { SidebarItem } from '@canopy/desktop-shared/types';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/desktop-shared/types';
import {
  getScriptDefinition,
  type ScriptOverrides,
} from '@canopy/desktop-shared/scripts';
import type { ScriptRunState } from '@/stores/scriptsStore';

export interface FileSetupRetryPlan {
  completionScriptKey: string;
  prerequisiteScriptKey?: string;
}

export type FileSetupRetryState = 'not-applicable' | 'waiting' | 'finished';

function hasRunnableScript(
  scripts: ScriptOverrides | undefined,
  scriptName: string,
): boolean {
  return Boolean(getScriptDefinition(scripts, scriptName)?.command.trim());
}

export function resolveFileSetupRetryPlan(
  project: SidebarItem | undefined,
  worktreeId: string,
  fileRootLocalId: string | undefined,
): FileSetupRetryPlan | null {
  if (!project || project.type === 'cowork') return null;

  const worktreeEffective = project.worktreeEffective?.[worktreeId];
  if (project.type === 'single-repo') {
    const scripts =
      worktreeEffective?.effectiveScripts ??
      project.effectiveScripts ??
      project.scripts;
    return hasRunnableScript(scripts, 'setup')
      ? { completionScriptKey: 'project:setup' }
      : null;
  }

  const rootScripts =
    worktreeEffective?.effectiveScripts ??
    project.effectiveScripts ??
    project.scripts;
  const hasBeforeSetup = hasRunnableScript(rootScripts, 'before-setup');
  const hasAfterSetup = hasRunnableScript(rootScripts, 'after-setup');
  const beforeSetupKey = 'workspace-root:before-setup';

  if (!fileRootLocalId) return null;

  if (fileRootLocalId === WORKSPACE_ROOT_REPO_ID) {
    if (hasAfterSetup) {
      return {
        completionScriptKey: 'workspace-root:after-setup',
        ...(hasBeforeSetup ? { prerequisiteScriptKey: beforeSetupKey } : {}),
      };
    }
    return hasBeforeSetup ? { completionScriptKey: beforeSetupKey } : null;
  }

  const repo = project.repos.find(
    (candidate) => candidate.id === fileRootLocalId,
  );
  const repoScripts =
    worktreeEffective?.repos?.[fileRootLocalId]?.effectiveScripts ??
    repo?.effectiveScripts ??
    repo?.scripts;
  const repoSetupKey = `workspace-repo:${fileRootLocalId}:setup`;

  const completionScriptKey = hasAfterSetup
    ? 'workspace-root:after-setup'
    : hasRunnableScript(repoScripts, 'setup')
      ? repoSetupKey
      : hasBeforeSetup
        ? beforeSetupKey
        : null;
  if (!completionScriptKey) return null;

  return {
    completionScriptKey,
    ...(hasBeforeSetup && completionScriptKey !== beforeSetupKey
      ? { prerequisiteScriptKey: beforeSetupKey }
      : {}),
  };
}

export function resolveFileSetupRetryState(
  plan: FileSetupRetryPlan | null,
  runs: Readonly<Record<string, ScriptRunState>> | undefined,
): FileSetupRetryState {
  if (!plan) return 'not-applicable';

  const prerequisite = plan.prerequisiteScriptKey
    ? runs?.[plan.prerequisiteScriptKey]
    : undefined;
  if (prerequisite?.status === 'failed') return 'finished';

  const completion = runs?.[plan.completionScriptKey];
  return completion?.status === 'success' || completion?.status === 'failed'
    ? 'finished'
    : 'waiting';
}
