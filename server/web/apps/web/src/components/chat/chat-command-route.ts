// ---------------------------------------------------------------------------
// Page-level routing for the legacy shell command bus (`onSendCommand`).
//
// The composite `CanopyClient` routes queries/commands by id namespace; the
// shell's older string-typed command bus needs the same treatment, and it is
// what makes `portal.worktree.create` (New Task) land on the cloud REST
// surface instead of the cloud child's blanket reject.
// ---------------------------------------------------------------------------

import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';

export type ChatCommandRoute = 'cloud' | 'remote' | 'cross-section';

/** Commands only the cloud surface serves, regardless of the payload ids. */
const CLOUD_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  // The Cloud sidebar section's header action. The desktop's own
  // `workspace.create` (a git-remote clone) travels on the CanopyClient, not
  // on this bus, so the name is unambiguous here.
  'portal.workspace.create',
]);

/**
 * Command families only the paired desktop serves. `portal.app_advisor.*`
 * commands (CAN-2567) are a remote view of the desktop's App Advisor: they
 * deliberately carry no envelope target (the server rejects one) and their
 * payload `chatId` is a browser- or desktop-minted UUID that says nothing
 * about the host, so the id-based routing below must never see them.
 */
const REMOTE_ONLY_COMMAND_PREFIX = 'portal.app_advisor.';

/**
 * Container-id keys, in decreasing authority. Only these decide the route: a
 * command may also carry a browser-minted chat id (the optimistic `+` tab
 * mints a bare UUID), which says nothing about the host.
 */
const TARGET_KEYS = ['workspaceLocalId', 'worktreeLocalId'] as const;
const PAYLOAD_KEYS = [
  'projectId',
  'workspaceId',
  'worktreeId',
  'chatId',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readString(
  source: Record<string, unknown> | undefined,
  key: string,
): string | null {
  const value = source?.[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** The id that decides this command's host, or `null` when it carries none. */
function routingId(request: {
  target?: Record<string, string | undefined>;
  payload: unknown;
}): string | null {
  for (const key of TARGET_KEYS) {
    const value = readString(request.target, key);
    if (value) return value;
  }
  if (!isRecord(request.payload)) return null;
  for (const key of PAYLOAD_KEYS) {
    const value = readString(request.payload, key);
    if (value) return value;
  }
  return null;
}

/**
 * Where a shell command belongs.
 *
 * - `cloud` for a cloud-only command, or when its container id is
 *   `cloud:`-namespaced;
 * - `cross-section` for a workspace reorder naming one id on each side —
 *   neither host knows both, so the page answers it locally as a no-op
 *   failure and the shell reverts the optimistic drag (mirrors the composite
 *   client's `workspace.reorder` guard);
 * - `remote` otherwise, including every id-less command (the desktop is the
 *   only host that has ever served those).
 */
export function resolveChatCommandRoute(
  request: {
    type: string;
    target?: Record<string, string | undefined>;
    payload: unknown;
  },
  options?: {
    /**
     * Where a command carrying no routable id goes. `RemoteControlShell` emits the
     * post-create overview refresh (`{scope:'overview', refresh:true}`) with no
     * target, and defaulting it to the remote leg strands cloud task
     * reconciliation — for a user with no paired desktop it fails outright.
     */
    readonly idLessFallback?: ChatCommandRoute;
  },
): ChatCommandRoute {
  if (CLOUD_ONLY_COMMANDS.has(request.type)) return 'cloud';
  if (request.type.startsWith(REMOTE_ONLY_COMMAND_PREFIX)) return 'remote';
  if (
    request.type === 'portal.workspace.reorder' &&
    isRecord(request.payload)
  ) {
    const active = readString(request.payload, 'activeWorkspaceId');
    const over = readString(request.payload, 'overWorkspaceId');
    if (active && over && isCloudLocalId(active) !== isCloudLocalId(over)) {
      return 'cross-section';
    }
    return active && isCloudLocalId(active) ? 'cloud' : 'remote';
  }
  const id = routingId(request);
  if (!id) return options?.idLessFallback ?? 'remote';
  return isCloudLocalId(id) ? 'cloud' : 'remote';
}

/**
 * The desktop serves an id-less command only while its rows are on screen: a
 * withheld or notices-only leg cannot answer an overview refresh.
 */
export function idLessChatCommandFallback(legs: {
  readonly cloudAgentsEnabled: boolean;
  readonly remoteShellPresent: boolean;
  readonly remoteRowsRead: boolean;
}): ChatCommandRoute {
  return legs.cloudAgentsEnabled &&
    !(legs.remoteShellPresent && legs.remoteRowsRead)
    ? 'cloud'
    : 'remote';
}
