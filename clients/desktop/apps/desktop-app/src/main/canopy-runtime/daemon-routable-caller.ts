import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

/**
 * Which callers may take a daemon route (CAN-8983). `core.workspace.update`,
 * `core.workspace.reorder`, `core.workspace.retention.update` and a Cowork
 * save's explicit default plugins are the exception: only the daemon decides
 * them, for a Remote Control bridge and a wire caller too, and any other
 * caller is refused (CAN-9912 C1, daemon-workspace-metadata-route.ts;
 * CAN-4414 and CAN-10263, daemon-worktree-settings-route.ts).
 * Otherwise only Electron main's own
 * windows do: the window IPC caller main derives for a tracked window
 * (desktop-ipc-caller.ts deriveDesktopIpcCaller) and the renderer relay's
 * caller for the main and App Advisor surfaces (renderer-relay/relay.ts
 * rendererCaller). Every other caller, including a Remote Control bridge and
 * an agent action, is served in process as before the route existed; nothing
 * is refused.
 *
 * Routes over daemon-held records keep grant-only routing and do not use this
 * guard to choose the route, because main's in-process path cannot see those
 * records: worker.pipeline.execution.get and .list for daemon-spawned runs
 * (CAN-8769), and worker.script.execution.stop of a daemon-owned run
 * (CAN-7663). The pipeline reads use it only to fail a window closed on a
 * daemon outage (CAN-9913).
 */

const LOCAL_WINDOW_CLIENT_INSTANCE_PREFIX = 'electron-web-contents:';
const RENDERER_RELAY_CLIENT_INSTANCE_PREFIX = 'renderer-relay:';

/** The relay surfaces of main's own windows. */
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

/**
 * Whether `caller` may take a daemon route: one of main's own windows, by
 * window IPC or by its renderer relay surface. A principal counts only with
 * the client id its own issuer mints.
 */
export function isDaemonRoutableCaller(
  caller: CanopyCallerDescriptor | undefined,
): caller is CanopyCallerDescriptor {
  if (caller === undefined || !isLocalDesktopShape(caller)) return false;
  return isWindowIpcCaller(caller) || isMainRelayCaller(caller);
}

/**
 * The window IPC caller main derived for this exact sender. Routes that
 * receive the IPC event's sender bind to it; relay calls carry no sender and
 * never match.
 */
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

/**
 * A window IPC caller main derived for one of its windows, never a relay
 * surface: the window-only rule for writes whose route sees only the caller
 * main built from the IPC event, not the event's sender (CAN-4413).
 */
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

/**
 * CAN-9199 CQ-2a (Ruling 18:49): the exact client ids main's own agent
 * messaging mints for a local agent session's chat writes
 * (agent-messaging/steer-orchestration.ts, send-orchestration.ts,
 * creation-orchestration.ts). Add entries only; never a prefix.
 */
const LOCAL_AGENT_CHAT_CLIENTS: ReadonlySet<string> = new Set([
  'agent-chat-steer',
  'agent-chat-send',
  'agent-chat-creation',
]);

/** A local agent session's chat write: exactly the shape main mints for it. */
function isLocalAgentChatCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    caller.interfaceKind === 'mcp' &&
    caller.principalId === 'local-desktop-user' &&
    caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
    remoteBridgeOfCaller(caller) === null &&
    LOCAL_AGENT_CHAT_CLIENTS.has(caller.clientInstanceId)
  );
}

/**
 * CAN-9199 CQ-2a: who may take a daemon chat write route. One of main's own
 * windows or relay surfaces (above), or a main feature acting as the local
 * user under the client id `desktop-main:<feature>` mints
 * (lib/chat-snapshot-reader.ts). `test` is the in-process harness kind, which
 * no desktop issuer mints; it still needs this computer's authority and no
 * remote device. Also, by exact shape (Ruling 18:49), a local agent session's
 * steer or send ({@link LOCAL_AGENT_CHAT_CLIENTS}). A Remote Control bridge
 * or paired computer, Portal, the CLI, any other agent caller, another
 * authority or renderer surface does not qualify.
 */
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
  // Not a type guard here: a refused window must not narrow `caller` away.
  const ownWindow: boolean = isDaemonRoutableCaller(caller);
  return (
    ownWindow ||
    (isLocalDesktopShape(caller) &&
      caller.principalId === 'local-desktop-user' &&
      caller.clientInstanceId.startsWith(MAIN_FEATURE_CLIENT_INSTANCE_PREFIX))
  );
}

/**
 * CAN-9908: whether `caller` is exactly the `desktop-main:<feature>` caller
 * main mints for one of its own chat sends (a usage-limit Resume, a watcher
 * delivery, a delegate's request), on this computer, with no remote device.
 */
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

/**
 * CAN-9199 CQ-2a: who may take a daemon chat read route: a chat writer, or a
 * reader of this computer (Portal or a read-only profile), always on a
 * read-only session. A remote device (Remote Control bridge or paired
 * computer, Ruling 17:46 Q2), another authority and any other interface
 * (CLI, MCP, HTTP, daemon, worker) does not qualify. Not the search route's
 * narrower {@link isDaemonRoutableChatReadCaller}.
 */
export function isDaemonChatRouteReadCaller(
  caller: CanopyCallerDescriptor | undefined,
): caller is CanopyCallerDescriptor {
  if (caller === undefined) return false;
  // Not a type guard here: a refused writer must not narrow `caller` away.
  const writer: boolean = isDaemonRoutableChatWriteCaller(caller);
  return (
    writer ||
    (caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
      remoteBridgeOfCaller(caller) === null &&
      (caller.interfaceKind === 'desktop' || caller.interfaceKind === 'portal'))
  );
}

/**
 * Who may take the daemon's chat search route (CAN-9199): one of main's own
 * windows (as {@link isDaemonRoutableCaller}) or a main feature that only
 * reads chats as the local user (`desktopChatReader`), never a Remote
 * Control bridge, an agent action or any other caller.
 */
export function isDaemonRoutableChatReadCaller(
  caller: CanopyCallerDescriptor | undefined,
): caller is CanopyCallerDescriptor {
  if (caller === undefined) return false;
  // A plain boolean: the guard's false branch would narrow `caller` away.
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

/**
 * CAN-9199 CQ-2c-0 (Ruling 19:57 Q5): the exact client ids of main features
 * that read the daemon queue snapshot on a read-only session: the agent
 * action turn key (agent-actions/desktop-environment-port.ts). Add entries
 * only; never a prefix.
 */
const MAIN_QUEUE_SNAPSHOT_READERS: ReadonlySet<string> = new Set([
  'desktop-main:agent-actions',
]);

/**
 * Who may read the daemon queue snapshot: a chat reader, except that a
 * read-only `desktop-main:` feature must be one of
 * {@link MAIN_QUEUE_SNAPSHOT_READERS}, exactly as main mints it.
 */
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

/**
 * CAN-9199 CQ-2c-0: whether a snapshot reader is one of main's read-only
 * turn readers ({@link MAIN_QUEUE_SNAPSHOT_READERS}), which read only the
 * running turns: main's read session can hold `core.chat.write` on the
 * daemon whatever it asked for, so the read itself must carry no queued row.
 */
export function isMainQueueTurnReader(
  caller: CanopyCallerDescriptor | undefined,
): boolean {
  return (
    caller !== undefined &&
    !caller.grants.includes('core.chat.write') &&
    MAIN_QUEUE_SNAPSHOT_READERS.has(caller.clientInstanceId)
  );
}

/** The chat reads the dispatcher forwards to the daemon chat host. */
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

/** Main's own named chat consumers, each with the reads it makes. */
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
    'electron-main-workflow-history',
    new Set<DaemonRoutedChatRead>(['core.chat.list']),
  ],
]);

/** What agent actions and project discovery read through the dispatcher. */
const MAIN_TOOL_CHAT_READS: ReadonlySet<DaemonRoutedChatRead> = new Set([
  'core.chat.snapshot.get',
  'core.chat.list',
  // CAN-9913 (Mike Q4, Ruling 15:41 Dec 15): search too, like the window.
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

/** What a Portal session reads, after Portal's own `canRead()` check. */
const PORTAL_CHAT_READS: ReadonlySet<DaemonRoutedChatRead> = new Set([
  'core.chat.transcript.page',
  'core.chat.transcript.blocks.page',
  'core.chat.content.read',
]);
const PORTAL_CLIENT_INSTANCE_PREFIX = 'portal-session:';

const readsChatOnly = (caller: CanopyCallerDescriptor): boolean =>
  caller.grants.length === 1 && caller.grants[0] === 'core.chat.read';

/** Main's local user on its own authority, never a remote device. */
const isLocalUser = (caller: CanopyCallerDescriptor): boolean =>
  caller.principalId === 'local-desktop-user' &&
  caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
  remoteBridgeOfCaller(caller) === null;

/**
 * Who may take the daemon route of a routed chat read (CAN-9199, Ruling
 * 17:46 Dec 13), each by its exact shape: main's windows, relay surfaces and
 * read-only main features (as {@link isDaemonRoutableChatReadCaller}) for
 * every read; main's four named consumers for their own reads; agent actions
 * and project discovery for the reads their tools make, holding only read
 * grants; and a Portal session for transcript pages, blocks and content.
 * A Remote Control bridge, remote session or paired window is refused, as is
 * every other caller.
 */
export function isDaemonRoutableChatReader(
  operation: DaemonRoutedChatRead,
  caller: CanopyCallerDescriptor,
): boolean {
  // A plain boolean: the guard's false branch would narrow `caller` away.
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

/**
 * Refuses a caller main does not vouch for on `operation`'s daemon route,
 * before anything reaches the daemon.
 */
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

/** Whether a caller may take one routed read's daemon route. */
export type ChatReadAdmission = (caller: CanopyCallerDescriptor) => boolean;

/** `operation`'s caller check under the read admission rule. */
export const admitChatReader =
  (operation: DaemonRoutedChatRead): ChatReadAdmission =>
  (caller) =>
    isDaemonRoutableChatReader(operation, caller);
