const coworkWorkspaceIds = new Set<string>();

export function isRegisteredCoworkWorkspaceId(id: string): boolean {
  return coworkWorkspaceIds.has(id);
}

const codeWorkspaceIds = new Set<string>();

export function isRegisteredCodeWorkspaceId(id: string): boolean {
  return codeWorkspaceIds.has(id);
}

export function registerWorkspaceIds(ids: {
  readonly cowork: readonly string[];
  readonly code: readonly string[];
}): void {
  coworkWorkspaceIds.clear();
  ids.cowork.forEach((id) => {
    coworkWorkspaceIds.add(id);
  });
  codeWorkspaceIds.clear();
  ids.code.forEach((id) => {
    codeWorkspaceIds.add(id);
  });
}
