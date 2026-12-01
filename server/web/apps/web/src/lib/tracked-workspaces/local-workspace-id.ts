/**
 * `localWorkspaceId` is an opaque identifier minted by the desktop client and
 * never an absolute filesystem path (see the protocol contract). The server
 * enforces the shape so a sensitive local path can never be persisted on a
 * WorkspaceInstance: POSIX (`/…`, `\\…`), drive-qualified (`C:\\…`, `C:/…`),
 * and UNC (`\\\\host\\share`) forms are rejected, as are control characters.
 */
export const LOCAL_WORKSPACE_ID_MAX_LENGTH = 128;

export const LOCAL_WORKSPACE_ID_ERROR =
  'localWorkspaceId must be an opaque id of 1 to 128 characters, not a path';

const ABSOLUTE_PATH_RE = /^(?:[\\/]|[A-Za-z]:[\\/])/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function isOpaqueLocalWorkspaceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= LOCAL_WORKSPACE_ID_MAX_LENGTH &&
    value.trim().length > 0 &&
    !ABSOLUTE_PATH_RE.test(value) &&
    !CONTROL_CHAR_RE.test(value)
  );
}
