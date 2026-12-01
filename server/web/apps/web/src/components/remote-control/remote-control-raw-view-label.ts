/**
 * Raw-view vocabulary for the Portal file viewer (CAN-5004): `edit` when the
 * selected target's own workspace is a Cowork workspace, else `source`. The
 * file selection is cleared on target change, so the target names the
 * workspace the open file belongs to; an unknown workspace keeps Source.
 */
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
