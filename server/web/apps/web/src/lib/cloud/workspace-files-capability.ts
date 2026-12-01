/** Coordinated additive rollout. Unset capability is disabled. */
export function workspaceFilesEnabled(): boolean {
  return process.env.WORKSPACE_FILES_ENABLED === 'true';
}
