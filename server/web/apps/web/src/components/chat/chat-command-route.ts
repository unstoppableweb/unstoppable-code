import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';

export type ChatCommandRoute = 'cloud' | 'remote' | 'cross-section';

const CLOUD_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  'portal.workspace.create',
]);

const REMOTE_ONLY_COMMAND_PREFIX = 'portal.app_advisor.';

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

export function resolveChatCommandRoute(
  request: {
    type: string;
    target?: Record<string, string | undefined>;
    payload: unknown;
  },
  options?: {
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
