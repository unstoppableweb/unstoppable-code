export function remoteControlRawViewLabel(
  workspaces: readonly { readonly localId: string; readonly type?: string }[],
  workspaceLocalId: string | undefined,
): 'source' | 'edit' {
  if (workspaceLocalId === undefined) return 'source';
  return workspaces.find((workspace) => workspace.localId === workspaceLocalId)
    ?.type === 'cowork'
    ? 'edit'
    : 'source';
}
