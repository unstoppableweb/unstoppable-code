export function resolveLocalSandboxEnabled({
  global,
  projectOverride,
}: {
  global?: boolean;
  projectOverride?: boolean;
}): boolean {
  return projectOverride ?? global ?? false;
}

export type LocalSandboxScopeKind =
  | 'worktree'
  | 'directory-workflow'
  | 'global-workflow'
  | 'pipeline-assistant'
  | 'orchestrator'
  | 'cowork';

export type LocalSandboxDisposition = 'bound' | 'refused' | 'unbound';

const enabledDispositions: Record<
  LocalSandboxScopeKind,
  LocalSandboxDisposition
> = {
  worktree: 'bound',
  'directory-workflow': 'refused',
  'global-workflow': 'bound',
  'pipeline-assistant': 'unbound',
  orchestrator: 'unbound',
  cowork: 'unbound',
};

export function resolveLocalSandboxDisposition(
  enabled: boolean,
  scope: LocalSandboxScopeKind,
): LocalSandboxDisposition {
  return enabled ? enabledDispositions[scope] : 'unbound';
}
