import type { RemoteControlSidebarTarget } from '@/components/remote-control/remote-control-target-types';
import {
  SELECTION_COOKIE,
  encodeSelectionCookie,
  firstScreenCookieAttributes,
} from './first-screen-cookies';

const CLOUD_WORKSPACE_PREFIX = 'cloud:ws:';
const CLOUD_TASK_PREFIX = 'cloud:task:';

function writeCookie(name: string, value: string | null): void {
  if (typeof document === 'undefined') return;
  const secure = window.location.protocol === 'https:';
  try {
    document.cookie =
      value === null
        ? `${name}=; Path=/; Max-Age=0; SameSite=Lax${secure ? '; Secure' : ''}`
        : `${name}=${value}${firstScreenCookieAttributes(secure)}`;
  } catch {}
}

export function mirrorChatSelection(
  accountKey: string | undefined,
  target: RemoteControlSidebarTarget | null,
): void {
  if (accountKey === undefined) return;
  const workspaceLocalId =
    target?.kind === 'workspace' || target?.kind === 'worktree'
      ? target.workspaceLocalId
      : null;
  if (
    workspaceLocalId === null ||
    !workspaceLocalId.startsWith(CLOUD_WORKSPACE_PREFIX)
  ) {
    writeCookie(SELECTION_COOKIE, null);
    return;
  }
  const taskLocalId =
    target?.kind === 'worktree' ? target.worktreeLocalId : null;
  writeCookie(
    SELECTION_COOKIE,
    encodeSelectionCookie({
      accountKey,
      workspaceExternalId: workspaceLocalId.slice(
        CLOUD_WORKSPACE_PREFIX.length,
      ),
      ...(taskLocalId !== null && taskLocalId.startsWith(CLOUD_TASK_PREFIX)
        ? { taskChatExternalId: taskLocalId.slice(CLOUD_TASK_PREFIX.length) }
        : {}),
    }),
  );
}
