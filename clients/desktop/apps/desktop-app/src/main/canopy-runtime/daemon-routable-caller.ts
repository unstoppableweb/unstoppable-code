import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  CanopyCallerDescriptor,
  CanopyQueryHandler,
} from '@canopy/protocol/canopy-core';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

const LOCAL_WINDOW_CLIENT_INSTANCE_PREFIX = 'electron-web-contents:';
const RENDERER_RELAY_CLIENT_INSTANCE_PREFIX = 'renderer-relay:';

const MAIN_RELAY_PRINCIPALS: ReadonlySet<string> = new Set([
  'local-desktop-renderer:main',
  'local-desktop-renderer:app-advisor',
]);

function isLocalDesktopShape(caller: CanopyCallerDescriptor): boolean {
  return (
    caller.interfaceKind === 'desktop' &&
    caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
    remoteBridgeOfCaller(caller) === null
  );
}

function isWindowIpcCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    caller.principalId === 'local-desktop-user' &&
    caller.clientInstanceId.startsWith(LOCAL_WINDOW_CLIENT_INSTANCE_PREFIX)
  );
}

function isMainRelayCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    MAIN_RELAY_PRINCIPALS.has(caller.principalId) &&
    caller.clientInstanceId.startsWith(RENDERER_RELAY_CLIENT_INSTANCE_PREFIX)
  );
}

export function isDaemonRoutableCaller(
  caller: CanopyCallerDescriptor | undefined,
): caller is CanopyCallerDescriptor {
  if (caller === undefined || !isLocalDesktopShape(caller)) return false;
  return isWindowIpcCaller(caller) || isMainRelayCaller(caller);
}

export function isDaemonRoutableWindowSender(
  caller: CanopyCallerDescriptor,
  senderId: number,
): boolean {
  return (
    isLocalDesktopShape(caller) &&
    caller.principalId === 'local-desktop-user' &&
    caller.clientInstanceId ===
      `${LOCAL_WINDOW_CLIENT_INSTANCE_PREFIX}${senderId}`
  );
}

export function isDaemonRoutableWindowCaller(
  caller: CanopyCallerDescriptor | undefined,
): caller is CanopyCallerDescriptor {
  return (
    caller !== undefined &&
    isLocalDesktopShape(caller) &&
    isWindowIpcCaller(caller)
  );
}

const MAIN_FEATURE_CLIENT_INSTANCE_PREFIX = 'desktop-main:';

const LOCAL_AGENT_CHAT_CLIENTS: ReadonlySet<string> = new Set([
  'agent-chat-steer',
  'agent-chat-send',
  'agent-chat-creation',
]);

function isLocalAgentChatCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    caller.interfaceKind === 'mcp' &&
    caller.principalId === 'local-desktop-user' &&
    caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
    remoteBridgeOfCaller(caller) === null &&
    LOCAL_AGENT_CHAT_CLIENTS.has(caller.clientInstanceId)
  );
}

function isMainWindowChatCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    isLocalDesktopShape(caller) &&
    caller.principalId === 'local-desktop-user' &&
    caller.clientInstanceId === 'desktop-main-chat'
  );
}

export function isAgentChatCreationCaller(
  caller: CanopyCallerDescriptor | undefined,
): boolean {
  return (
    caller?.clientInstanceId === 'agent-chat-creation' &&
    isLocalAgentChatCaller(caller)
  );
}

export function isAgentChatSendCaller(
  caller: CanopyCallerDescriptor | undefined,
): boolean {
  return (
    caller?.clientInstanceId === 'agent-chat-send' &&
    isLocalAgentChatCaller(caller)
  );
}

export function isDaemonRoutableChatWriteCaller(
  caller: CanopyCallerDescriptor | undefined,
): caller is CanopyCallerDescriptor {
  if (caller === undefined) return false;
  if (caller.interfaceKind === 'test')
    return (
      caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
      remoteBridgeOfCaller(caller) === null
    );
  if (caller.interfaceKind === 'mcp') return isLocalAgentChatCaller(caller);
  const ownWindow: boolean = isDaemonRoutableCaller(caller);
  return (
    ownWindow ||
    isMainWindowChatCaller(caller) ||
    (isLocalDesktopShape(caller) &&
      caller.principalId === 'local-desktop-user' &&
      caller.clientInstanceId.startsWith(MAIN_FEATURE_CLIENT_INSTANCE_PREFIX))
  );
}

export function isMainFeatureChatCaller(
  caller: CanopyCallerDescriptor | undefined,
  feature: string,
): caller is CanopyCallerDescriptor {
  return (
    caller !== undefined &&
    isLocalDesktopShape(caller) &&
    caller.principalId === 'local-desktop-user' &&
    caller.clientInstanceId ===
      `${MAIN_FEATURE_CLIENT_INSTANCE_PREFIX}${feature}`
  );
}

export function isDaemonChatRouteReadCaller(
  caller: CanopyCallerDescriptor | undefined,
): caller is CanopyCallerDescriptor {
  if (caller === undefined) return false;
  const writer: boolean = isDaemonRoutableChatWriteCaller(caller);
  return (
    writer ||
    (caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
      remoteBridgeOfCaller(caller) === null &&
      (caller.interfaceKind === 'desktop' || caller.interfaceKind === 'portal'))
  );
}

export function isDaemonRoutableChatReadCaller(
  caller: CanopyCallerDescriptor | undefined,
): caller is CanopyCallerDescriptor {
  if (caller === undefined) return false;
  const window: boolean = isDaemonRoutableCaller(caller);
  return (
    window ||
    (isLocalDesktopShape(caller) &&
      caller.principalId === 'local-desktop-user' &&
      caller.clientInstanceId.startsWith(MAIN_FEATURE_CLIENT_INSTANCE_PREFIX) &&
      caller.grants.length === 1 &&
      caller.grants[0] === 'core.chat.read')
  );
}

const MAIN_QUEUE_SNAPSHOT_READERS: ReadonlySet<string> = new Set([
  'desktop-main:agent-actions',
]);

export function isDaemonQueueSnapshotReader(
  caller: CanopyCallerDescriptor | undefined,
): boolean {
  if (!isDaemonChatRouteReadCaller(caller)) return false;
  if (
    !caller.clientInstanceId.startsWith('desktop-main:') ||
    caller.grants.includes('core.chat.write')
  )
    return true;
  return (
    isLocalDesktopShape(caller) &&
    caller.principalId === 'local-desktop-user' &&
    MAIN_QUEUE_SNAPSHOT_READERS.has(caller.clientInstanceId)
  );
}

export function isMainQueueTurnReader(
  caller: CanopyCallerDescriptor | undefined,
): boolean {
  return (
    caller !== undefined &&
    !caller.grants.includes('core.chat.write') &&
    MAIN_QUEUE_SNAPSHOT_READERS.has(caller.clientInstanceId)
  );
}

export type DaemonRoutedChatRead =
  | 'core.chat.snapshot.get'
  | 'core.chat.list'
  | 'core.chat.transcript.search'
  | 'core.chat.transcript.page'
  | 'core.chat.transcript.blocks.page'
  | 'core.chat.content.read'
  | 'core.chat.toolOutput.read'
  | 'core.chat.visual.read'
  | 'core.chat.directory.list'
  | 'core.chat.send.receipt'
  | 'core.chat.events'
  | 'core.chat.archive.get';

const MAIN_CHAT_CONSUMER_READS: ReadonlyMap<
  string,
  ReadonlySet<DaemonRoutedChatRead>
> = new Map([
  [
    'electron-main-chat-push',
    new Set<DaemonRoutedChatRead>(['core.chat.events']),
  ],
  [
    'electron-main-initiated-presentation',
    new Set<DaemonRoutedChatRead>(['core.chat.events']),
  ],
  [
    'electron-main-shared-artifacts',
    new Set<DaemonRoutedChatRead>(['core.chat.visual.read']),
  ],
  [
    'hosted-slack-orchestrator',
    new Set<DaemonRoutedChatRead>([
      'core.chat.snapshot.get',
      'core.chat.transcript.page',
    ]),
  ],
  [
    'electron-main-workflow-history',
    new Set<DaemonRoutedChatRead>(['core.chat.list']),
  ],
]);

const MAIN_TOOL_CHAT_READS: ReadonlySet<DaemonRoutedChatRead> = new Set([
  'core.chat.snapshot.get',
  'core.chat.list',
  'core.chat.transcript.search',
  'core.chat.transcript.page',
  'core.chat.transcript.blocks.page',
  'core.chat.content.read',
]);
const MAIN_TOOL_READ_GRANTS: ReadonlySet<string> = new Set([
  'core.chat.read',
  'core.workspace.read',
  'core.worktree.read',
]);

const PORTAL_CHAT_READS: ReadonlySet<DaemonRoutedChatRead> = new Set([
  'core.chat.transcript.page',
  'core.chat.transcript.blocks.page',
  'core.chat.content.read',
]);
const PORTAL_CLIENT_INSTANCE_PREFIX = 'portal-session:';

const readsChatOnly = (caller: CanopyCallerDescriptor): boolean =>
  caller.grants.length === 1 && caller.grants[0] === 'core.chat.read';

const isLocalUser = (caller: CanopyCallerDescriptor): boolean =>
  caller.principalId === 'local-desktop-user' &&
  caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
  remoteBridgeOfCaller(caller) === null;

export function isDaemonRoutableChatReader(
  operation: DaemonRoutedChatRead,
  caller: CanopyCallerDescriptor,
): boolean {
  const mainReader: boolean = isDaemonRoutableChatReadCaller(caller);
  if (mainReader) return true;
  if (!isLocalUser(caller)) return false;
  switch (caller.interfaceKind) {
    case 'desktop':
      return (
        readsChatOnly(caller) &&
        MAIN_CHAT_CONSUMER_READS.get(caller.clientInstanceId)?.has(
          operation,
        ) === true
      );
    case 'mcp':
      return (
        (caller.clientInstanceId.startsWith('agent-action:') ||
          caller.clientInstanceId === 'project-discovery-service') &&
        caller.grants.includes('core.chat.read') &&
        caller.grants.every((grant) => MAIN_TOOL_READ_GRANTS.has(grant)) &&
        MAIN_TOOL_CHAT_READS.has(operation)
      );
    case 'portal':
      return (
        caller.clientInstanceId.length > PORTAL_CLIENT_INSTANCE_PREFIX.length &&
        caller.clientInstanceId.startsWith(PORTAL_CLIENT_INSTANCE_PREFIX) &&
        readsChatOnly(caller) &&
        PORTAL_CHAT_READS.has(operation)
      );
    default:
      return false;
  }
}

export function refuseUnservedChatReader(
  operation: DaemonRoutedChatRead,
  caller: CanopyCallerDescriptor,
): void {
  if (!isDaemonRoutableChatReader(operation, caller))
    throw unservedChatReader();
}

export function unservedChatReader(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This chat read is not served to this caller.',
    retry: { kind: 'never' },
  });
}

export type ChatReadAdmission = (caller: CanopyCallerDescriptor) => boolean;

export const admitChatReader =
  (operation: DaemonRoutedChatRead): ChatReadAdmission =>
  (caller) =>
    isDaemonRoutableChatReader(operation, caller);

type ChatContentRead = CanopyQueryHandler<
  'core.chat.content.read',
  CanopyHandlerContext
>;

export const withoutTurnRecords =
  (read: ChatContentRead): ChatContentRead =>
  async (params, context) => {
    if (params.turnRecords !== undefined) throw unservedChatReader();
    return read(params, context);
  };
