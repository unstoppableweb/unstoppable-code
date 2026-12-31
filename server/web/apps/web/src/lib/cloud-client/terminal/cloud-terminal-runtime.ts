import {
  purgeTerminalWorktrees,
  useTerminalActivityStore,
  useTerminalStore,
} from '@canopy/app-state/terminal';
import {
  CloudTerminalScrollback,
  SCROLLBACK_LINE_MAX_BYTES,
} from './cloud-terminal-scrollback';
import type {
  CommandMap,
  DomainEventMap,
  QueryMap,
  SubscriptionFilter,
  TerminalEventName,
  Unsubscribe,
} from '@canopy/app-core';
import {
  TERMINAL_CONNECTION_LOST_SIGNAL,
  TERMINAL_SANDBOX_ASLEEP_SIGNAL,
  TERMINAL_USER_CLOSE_SIGNAL,
  type TerminalRunningChangedEvent,
  type TerminalSession,
  type WorktreeTerminalLayoutState,
} from '@canopy/protocol/terminal';
import {
  isCloudSandboxNotAwakeCode,
  cloudSandboxWakeAllowed,
  sandboxStatusOf,
  type CloudSandboxStatus,
  type CloudSessionTerminalCredential,
} from '@canopy/protocol/cloud-session';
import {
  createCloudTerminalPersistence,
  type CloudTerminalPersistence,
  type CloudTerminalRecord,
} from '../persistence/cloud-terminal-persistence';
import {
  CloudTerminalRequestError,
  createCloudTerminalApi,
  keepaliveOverWebCore,
  type CloudTerminalApi,
} from './sandbox-terminal-api';
import { createSandboxTerminalCredentialCache } from './sandbox-terminal-credentials';
import { createSandboxTerminalKeepaliveDriver } from './sandbox-terminal-keepalive';
import { SandboxPtyClient } from './sandbox-pty-client';
import {
  DurablePtyClient,
  type DurablePtyCloseReason,
  type DurablePtyResume,
  type DurableTerminalConnection,
} from '@canopy/app-state/core-cowork';
import { SANDBOX_PTY_DEFAULT_COMMAND } from './sandbox-pty-frames';
import {
  SHELL_INTEGRATION_ENV,
  commandNameFromCommandLine,
  createShellIntegrationParser,
  type ShellIntegrationEvent,
  type ShellIntegrationParser,
} from './shell-integration';

export type CloudTerminalSandboxState =
  | Exclude<CloudSandboxStatus, { kind: 'sleeping' }>
  | { readonly kind: 'sleeping'; readonly wakeAllowed: boolean }
  | { readonly kind: 'insufficient-balance'; readonly message: string }
  | { readonly kind: 'rate-limited'; readonly retryAfterSeconds?: number }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'unavailable'; readonly reason: 'no-chat' };
export interface CloudTerminalControl {
  wake(id: string, terminalId?: string): Promise<(() => void) | undefined>;
  sandboxState(id: string, terminalId?: string): CloudTerminalSandboxState;
  subscribeSandboxState(
    id: string,
    listener: () => void,
    terminalId?: string,
  ): Unsubscribe;
}
export class CloudTerminalUnavailableError extends Error {
  readonly kind: CloudTerminalSandboxState['kind'];
  readonly wakeAllowed?: boolean;
  readonly retryAfterSeconds?: number;
  constructor(state: CloudTerminalSandboxState) {
    super(
      state.kind === 'insufficient-balance'
        ? state.message
        : 'Terminal is unavailable.',
    );
    this.name = 'CloudTerminalUnavailableError';
    this.kind = state.kind;
    this.wakeAllowed =
      state.kind === 'sleeping' ? state.wakeAllowed : undefined;
    this.retryAfterSeconds =
      state.kind === 'rate-limited' ? state.retryAfterSeconds : undefined;
  }
}
export class CloudTerminalConnectionError extends Error {
  constructor() {
    super('Unable to connect to the terminal.');
    this.name = 'CloudTerminalConnectionError';
  }
}
interface ShellActivity {
  readonly parser: ShellIntegrationParser;
  armed: boolean;
  running: boolean;
  processName: string | null;
  interruptedAt: number | null;
}
interface PtyConnection {
  readonly pty: SandboxPtyClient | DurablePtyClient;
  readonly activity: ShellActivity;
  settleOpen(error?: Error): void;
  wake?: { taken: boolean };
  wakeGeneration: number;
}
interface PendingInput {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}
interface OpenTerminal {
  record: Omit<CloudTerminalRecord, 'scrollbackLines'>;
  scrollback: CloudTerminalScrollback;
  connection?: PtyConnection;
  unregisterKeepalive?: () => void;
  replay: Uint8Array;
  decoder: TextDecoder;
  readonly pendingInput: PendingInput[];
  timer?: ReturnType<typeof globalThis.setTimeout>;
}
type CommandChange = Pick<
  TerminalRunningChangedEvent,
  'running' | 'processName' | 'exitCode' | 'interruptedByUser'
>;
const READY = { kind: 'ready' } as const;
const PENDING_INPUT_MAX_BYTES = 64 * 1024;
const USER_INTERRUPT_WINDOW_MS = 5000;
const CTRL_C = '\x03';
const unavailable = (): Error =>
  new Error('Terminal session is no longer available');
const RAW_REPLAY_MAX_BYTES = 256 * 1024;
function incompleteUtf8Tail(bytes: Uint8Array): number {
  for (let back = 1; back <= Math.min(3, bytes.length); back += 1) {
    const byte = bytes[bytes.length - back] ?? 0;
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? back : 0;
  }
  return 0;
}
const RELOADED_SIGNAL = 'app-quit';
const RESTART_MARKER = '\r\n\x1b[2m[Terminal restarted]\x1b[0m\r\n';
const RESTART_MODE_RESET = [
  '\x1b7\x1b[?1049l',
  '\x1b7\x1b[r\x1b8',
  '\x1b[0m',
  '\x1b[?25h',
  '\x1b[?2004l',
  '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l',
  '\x1b[?1004l',
  '\x1b[?1l\x1b>',
  '\x1b[?7h',
  '\r\n',
].join('');
const emptyLayout = (): WorktreeTerminalLayoutState => ({
  drawerCollapsed: true,
  groups: [],
  activeGroupId: null,
  nextGroupOrdinal: 1,
  groupOrdinals: {},
  terminalCustomNames: {},
  groupCustomNames: {},
});
function matchesScope(
  session: { projectId: string; worktreeId: string },
  filter?: SubscriptionFilter,
): boolean {
  return (
    (filter?.projectId === undefined ||
      filter.projectId === session.projectId) &&
    (filter?.worktreeId === undefined ||
      filter.worktreeId === session.worktreeId)
  );
}
export type CloudTerminalRuntime = ReturnType<
  typeof createCloudTerminalRuntime
>;
export function createCloudTerminalRuntime(deps: {
  accountKey: string;
  api?: CloudTerminalApi;
  persistence?: CloudTerminalPersistence;
  now?: () => number;
  setTimeout?: typeof globalThis.setTimeout;
  clearTimeout?: typeof globalThis.clearTimeout;
  webSocket?: typeof WebSocket;
  document?: Document;
  durableTerminals?: () => DurableTerminalConnection | undefined;
}) {
  const api = deps.api ?? createCloudTerminalApi();
  const persistence = deps.persistence ?? createCloudTerminalPersistence();
  const now = deps.now ?? Date.now;
  const schedule = deps.setTimeout ?? globalThis.setTimeout;
  const cancel = deps.clearTimeout ?? globalThis.clearTimeout;
  const doc =
    deps.document ?? (typeof document === 'undefined' ? undefined : document);
  const records = new Map<string, OpenTerminal>();
  const pendingTerminalDeletes = new Map<string, string>();
  const closedTerminalIds = new Set<string>();
  const loaded = new Map<string, Promise<void>>();
  const worktreeProjects = new Map<string, string>();
  const epochs = new Map<string, number>();
  const projectEpochs = new Map<string, number>();
  const purgedWorktrees = new Set<string>();
  const purgedProjects = new Set<string>();
  const restoring = new Map<string, Promise<TerminalSession>>();
  const waking = new Map<string, Promise<void>>();
  const wakes = new Map<string, { taken: boolean }>();
  const states = new Map<string, CloudTerminalSandboxState>();
  const stateListeners = new Map<string | undefined, Set<() => void>>();
  const listeners: {
    [K in TerminalEventName]: Set<{
      handler: (event: DomainEventMap[K]) => void;
      filter?: SubscriptionFilter;
    }>;
  } = {
    'terminal.output': new Set(),
    'terminal.exit': new Set(),
    'terminal.running-changed': new Set(),
  };
  let disposed = false;
  const publish = (chatId: string, state: CloudTerminalSandboxState): void => {
    if (disposed) return;
    states.set(chatId, state);
    for (const listener of stateListeners.get(chatId) ?? []) listener();
    for (const listener of stateListeners.get(undefined) ?? []) listener();
  };
  function emit<K extends TerminalEventName>(
    name: K,
    event: DomainEventMap[K],
  ): void {
    if (disposed) return;
    for (const { handler, filter } of listeners[name])
      if (matchesScope(event, filter)) handler(event);
  }
  const persist = (entry: OpenTerminal): Promise<void> => {
    if (entry.timer !== undefined) {
      cancel(entry.timer);
      entry.timer = undefined;
    }
    const connection = entry.connection;
    const resume =
      entry.record.live && connection?.pty instanceof DurablePtyClient
        ? connection.pty.resume
        : undefined;
    return persistence.putTerminal({
      ...entry.record,
      durable: resume && {
        terminalId: resume.terminalId,
        offset: resume.offset - incompleteUtf8Tail(entry.replay),
        armed: connection?.activity.armed === true,
      },
      scrollbackLines: entry.scrollback.snapshot(),
      updatedAt: now(),
    });
  };
  const flush = (): void => {
    for (const entry of records.values())
      if (entry.timer !== undefined) void persist(entry);
  };
  const visibilityChanged = (): void => {
    if (doc?.visibilityState === 'hidden') flush();
  };
  doc?.defaultView?.addEventListener('beforeunload', flush);
  doc?.defaultView?.addEventListener('pagehide', flush);
  doc?.addEventListener('visibilitychange', visibilityChanged);
  const append = (entry: OpenTerminal, bytes: Uint8Array): void => {
    const previous = entry.replay;
    const replay = new Uint8Array(
      Math.min(previous.length + bytes.length, RAW_REPLAY_MAX_BYTES),
    );
    const tail = bytes.subarray(Math.max(0, bytes.length - replay.length));
    const retained = replay.length - tail.length;
    replay.set(previous.subarray(previous.length - retained));
    replay.set(tail, retained);
    entry.replay = replay;
    for (
      let offset = 0;
      offset < bytes.length;
      offset += SCROLLBACK_LINE_MAX_BYTES
    ) {
      entry.scrollback.append(
        entry.decoder.decode(
          bytes.subarray(offset, offset + SCROLLBACK_LINE_MAX_BYTES),
          { stream: true },
        ),
      );
    }
    entry.record.seq += bytes.length;
  };
  const emitCommandChange = (
    entry: OpenTerminal,
    change: CommandChange,
  ): void => {
    const { session } = entry.record;
    emit('terminal.running-changed', {
      projectId: session.projectId,
      worktreeId: session.worktreeId,
      terminalId: session.id,
      kind: 'shell',
      ...change,
      occurredAt: new Date(now()).toISOString(),
    });
  };
  const endCommand = (
    entry: OpenTerminal,
    activity: ShellActivity,
    exitCode: number | null,
  ): void => {
    const { processName, interruptedAt } = activity;
    activity.running = false;
    activity.processName = null;
    activity.interruptedAt = null;
    emitCommandChange(entry, {
      running: false,
      processName,
      exitCode,
      interruptedByUser:
        interruptedAt !== null &&
        now() - interruptedAt <= USER_INTERRUPT_WINDOW_MS,
    });
  };
  const isCurrent = (entry: OpenTerminal, connection: PtyConnection): boolean =>
    !disposed &&
    entry.record.live &&
    entry.connection === connection &&
    records.get(entry.record.terminalId) === entry;
  const applyMark = (
    entry: OpenTerminal,
    connection: PtyConnection,
    mark: ShellIntegrationEvent,
  ): void => {
    const { activity } = connection;
    if (mark.kind === 'prompt-ready') {
      activity.armed = true;
    } else if (mark.kind === 'command-end') {
      if (activity.running) endCommand(entry, activity, mark.exitCode);
    } else if (activity.armed) {
      if (activity.running) {
        endCommand(entry, activity, null);
        if (!isCurrent(entry, connection)) return;
      }
      activity.running = true;
      activity.processName = commandNameFromCommandLine(mark.commandLine);
      activity.interruptedAt = null;
      emitCommandChange(entry, {
        running: true,
        processName: activity.processName,
      });
    }
  };
  const dropPendingInput = (entry: OpenTerminal): void => {
    for (const { resolve } of entry.pendingInput.splice(0)) resolve();
  };
  const send = (
    entry: OpenTerminal,
    pty: PtyConnection['pty'],
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<void> => {
    if (pty.state === 'open') return pty.write(bytes);
    const waiting = entry.pendingInput.reduce(
      (total, pending) => total + pending.bytes.length,
      0,
    );
    if (waiting + bytes.length > PENDING_INPUT_MAX_BYTES)
      throw new Error('Terminal is still connecting. Try again.');
    return new Promise((resolve, reject) => {
      entry.pendingInput.push({ bytes, resolve, reject });
    });
  };
  const finish = (
    entry: OpenTerminal,
    exitCode: number | null,
    signal: string | null,
    reason: Error,
  ): void => {
    if (!entry.record.live) return;
    entry.record.live = false;
    dropPendingInput(entry);
    entry.record.exitCode = exitCode;
    entry.record.signal = signal;
    entry.unregisterKeepalive?.();
    entry.unregisterKeepalive = undefined;
    if (
      ![...records.values()].some(
        (other) =>
          other.record.chatId === entry.record.chatId && other.record.live,
      )
    )
      chats.get(entry.record.chatId)?.credentials.invalidate();
    const connection = entry.connection;
    entry.connection = undefined;
    if (connection?.wake) wakeFailed(entry.record.chatId, connection.wake);
    connection?.pty.dispose();
    connection?.settleOpen(reason);
    void persist(entry);
    const { session } = entry.record;
    emit('terminal.exit', {
      projectId: session.projectId,
      worktreeId: session.worktreeId,
      terminalId: session.id,
      kind: 'shell',
      exitCode,
      signal,
      occurredAt: new Date(now()).toISOString(),
    });
  };
  const keepaliveApi: CloudTerminalApi = {
    ...api,
    keepalive(chatId, body, signal) {
      const connection = deps.durableTerminals?.();
      return connection && !connection.signal.aborted
        ? keepaliveOverWebCore(connection, chatId, body)
        : api.keepalive(chatId, body, signal);
    },
  };
  const makeChat = (chatId: string) => {
    const credentials = createSandboxTerminalCredentialCache({ chatId, api });
    const keepalive = createSandboxTerminalKeepaliveDriver({
      chatId,
      api: keepaliveApi,
      now,
      setTimeout: schedule,
      clearTimeout: cancel,
      visibility: doc
        ? {
            isHidden: () => doc.visibilityState === 'hidden',
            subscribe: (listener) => {
              doc.addEventListener('visibilitychange', listener);
              return () =>
                doc.removeEventListener('visibilitychange', listener);
            },
          }
        : undefined,
      onEvent(event) {
        if (disposed) return;
        if (event.kind === 'asleep' || event.kind === 'access-denied') {
          credentials.invalidate();
          const state: CloudTerminalSandboxState =
            event.kind === 'asleep'
              ? { kind: 'sleeping', wakeAllowed: true }
              : { kind: 'unreachable' };
          const denied = event.kind === 'access-denied';
          for (const entry of records.values())
            if (
              entry.record.chatId === chatId &&
              (denied || !entry.connection?.wake)
            )
              finish(
                entry,
                null,
                event.kind === 'asleep'
                  ? TERMINAL_SANDBOX_ASLEEP_SIGNAL
                  : TERMINAL_CONNECTION_LOST_SIGNAL,
                new CloudTerminalUnavailableError(state),
              );
          if (denied) wakes.delete(chatId);
          if (!wakes.has(chatId)) publish(chatId, state);
        } else if (!wakes.has(chatId))
          publish(
            chatId,
            event.kind === 'result' ? READY : { kind: 'unreachable' },
          );
      },
    });
    return { credentials, keepalive, wakeGeneration: 0 };
  };
  const chats = new Map<string, ReturnType<typeof makeChat>>();
  const chatFor = (id: string): ReturnType<typeof makeChat> => {
    let chat = chats.get(id);
    if (!chat) {
      chat = makeChat(id);
      chats.set(id, chat);
    }
    return chat;
  };
  const checkActive = (
    worktreeId?: string,
    epoch?: number,
    projectId?: string,
    projectEpoch?: number,
  ): void => {
    if (
      disposed ||
      (projectId !== undefined &&
        projectEpoch !== undefined &&
        (projectEpochs.get(projectId) ?? 0) !== projectEpoch) ||
      (worktreeId !== undefined && (epochs.get(worktreeId) ?? 0) !== epoch)
    )
      throw unavailable();
  };
  const acquire = async (chatId: string, wake = false) => {
    checkActive();
    const chat = chatFor(chatId);
    const fresh = !chat.credentials.peek();
    try {
      const credential = await chat.credentials.acquire(
        wake ? { wake: true } : undefined,
      );
      checkActive();
      if (chat.credentials.peek() !== credential)
        throw new CloudTerminalUnavailableError({ kind: 'unreachable' });
      publish(chatId, READY);
      return { credential, chat, fresh };
    } catch (error) {
      if (disposed) throw unavailable();
      let state: CloudTerminalSandboxState = { kind: 'unreachable' };
      if (error instanceof CloudTerminalRequestError) {
        if (error.status === 409 && isCloudSandboxNotAwakeCode(error.code)) {
          const wakeAllowed = cloudSandboxWakeAllowed(
            error.code,
            error.details,
          );
          const status = sandboxStatusOf(
            { code: error.code, wakeAllowed },
            false,
          );
          state =
            status.kind === 'sleeping' ? { ...status, wakeAllowed } : status;
          chat.credentials.invalidate();
        } else if (error.status === 402)
          state = { kind: 'insufficient-balance', message: error.message };
        else if (error.status === 429)
          state = {
            kind: 'rate-limited',
            retryAfterSeconds: error.retryAfterSeconds,
          };
      }
      publish(chatId, state);
      throw new CloudTerminalUnavailableError(state);
    }
  };
  const checkCredential = (
    minted: Awaited<ReturnType<typeof acquire>>,
  ): void => {
    if (minted.chat.credentials.peek() !== minted.credential)
      throw new CloudTerminalUnavailableError({ kind: 'unreachable' });
  };
  const mintUnlessDurable = async (
    chatId: string,
  ): Promise<{
    readonly chat: ReturnType<typeof makeChat>;
    readonly fresh: boolean;
    readonly credential?: CloudSessionTerminalCredential;
  }> => {
    if (deps.durableTerminals) {
      checkActive();
      return { chat: chatFor(chatId), fresh: true };
    }
    const minted = await acquire(chatId);
    checkCredential(minted);
    return minted;
  };
  const hydrate = (worktreeId: string): Promise<void> => {
    let pending = loaded.get(worktreeId);
    if (!pending) {
      const epoch = epochs.get(worktreeId) ?? 0;
      pending = persistence
        .listTerminals(deps.accountKey, worktreeId)
        .then((values) => {
          checkActive(worktreeId, epoch);
          for (const saved of values) {
            if (
              records.has(saved.terminalId) ||
              closedTerminalIds.has(`${saved.worktreeId}/${saved.terminalId}`)
            )
              continue;
            const { scrollbackLines, ...metadata } = saved;
            const scrollback = new CloudTerminalScrollback(scrollbackLines);
            const record = {
              ...metadata,
              live: false,
              signal: saved.live ? RELOADED_SIGNAL : saved.signal,
            };
            const entry: OpenTerminal = {
              record,
              scrollback,
              replay: new TextEncoder()
                .encode(scrollback.snapshot().join('\n'))
                .slice(-RAW_REPLAY_MAX_BYTES),
              decoder: new TextDecoder(),
              pendingInput: [],
            };
            records.set(saved.terminalId, entry);
            if (saved.live && saved.durable && deps.durableTerminals)
              openPty(
                entry,
                { chat: chatFor(record.chatId), fresh: false },
                undefined,
                undefined,
                saved.durable,
              );
          }
        });
      loaded.set(worktreeId, pending);
    }
    return pending;
  };
  const schedulePersist = (entry: OpenTerminal): void => {
    if (entry.timer === undefined)
      entry.timer = schedule(() => {
        entry.timer = undefined;
        void persist(entry);
      }, 500);
  };
  const wakeFailed = (chatId: string, wake: { taken: boolean }): void => {
    if (wakes.get(chatId) !== wake) return;
    wakes.delete(chatId);
    if (states.get(chatId)?.kind === 'waking')
      publish(chatId, { kind: 'unreachable' });
  };
  const openPty = (
    entry: OpenTerminal,
    minted: {
      readonly chat: ReturnType<typeof makeChat>;
      readonly fresh: boolean;
      readonly credential?: CloudSessionTerminalCredential;
    },
    dimensions: { cols: number; rows: number } | undefined,
    openedPrefix?: Uint8Array,
    resume?: DurablePtyResume & { readonly armed?: boolean },
  ): { connection: PtyConnection; opened: Promise<void> } => {
    entry.record.live = true;
    entry.record.exitCode = null;
    entry.record.signal = null;
    const { session } = entry.record;
    let settle: (error?: Error) => void = () => undefined;
    const opened = new Promise<void>((resolve, reject) => {
      settle = (error) => {
        if (error) reject(error);
        else resolve();
      };
    });
    void opened.catch(() => undefined);
    const callbacks = {
      onOpen(): void {
        if (!isCurrent(entry, connection)) return;
        if (openedPrefix) append(entry, openedPrefix);
        schedulePersist(entry);
        if (!minted.credential) {
          const { wake } = connection;
          connection.wake = undefined;
          if (wake && wakes.get(entry.record.chatId) === wake)
            wakes.delete(entry.record.chatId);
          if (wake) connection.wakeGeneration = ++minted.chat.wakeGeneration;
          if (wake)
            entry.unregisterKeepalive = minted.chat.keepalive.register(
              session.id,
            );
          publish(entry.record.chatId, READY);
          if (minted.fresh || wake) minted.chat.keepalive.afterMint();
        }
        for (const { bytes, resolve, reject } of entry.pendingInput.splice(0))
          pty.write(bytes).then(resolve, reject);
        connection.settleOpen();
      },
      onData(bytes: Uint8Array): void {
        if (!isCurrent(entry, connection)) return;
        const marks = connection.activity.parser.push(bytes);
        append(entry, bytes);
        emit('terminal.output', {
          projectId: session.projectId,
          worktreeId: session.worktreeId,
          terminalId: session.id,
          data: bytes,
          seq: entry.record.seq,
        });
        schedulePersist(entry);
        for (const mark of marks) {
          if (!isCurrent(entry, connection)) return;
          applyMark(entry, connection, mark);
        }
      },
      onClose(reason: DurablePtyCloseReason): void {
        if (!isCurrent(entry, connection)) return;
        const own = connection.wake;
        const latest = (): boolean => {
          const pending = wakes.get(entry.record.chatId);
          return (
            minted.chat.wakeGeneration === connection.wakeGeneration &&
            (pending === undefined || pending === own)
          );
        };
        if (reason.kind === 'sandbox-asleep') {
          const { wakeAllowed, cloudCode } = reason;
          const status = isCloudSandboxNotAwakeCode(cloudCode)
            ? sandboxStatusOf({ code: cloudCode, wakeAllowed }, false)
            : null;
          const state: CloudTerminalSandboxState =
            status === null || status.kind === 'sleeping'
              ? { kind: 'sleeping', wakeAllowed }
              : status;
          finish(
            entry,
            null,
            TERMINAL_SANDBOX_ASLEEP_SIGNAL,
            new CloudTerminalUnavailableError(state),
          );
          if (latest()) publish(entry.record.chatId, state);
          return;
        }
        if (reason.kind === 'refused') {
          const state: CloudTerminalSandboxState =
            reason.reason === 'insufficient_credits'
              ? { kind: 'insufficient-balance', message: reason.message }
              : {
                  kind: 'rate-limited',
                  ...(reason.retryAfterSeconds === undefined
                    ? {}
                    : { retryAfterSeconds: reason.retryAfterSeconds }),
                };
          finish(entry, null, null, new CloudTerminalUnavailableError(state));
          if (latest()) publish(entry.record.chatId, state);
          return;
        }
        const lost = reason.kind === 'connection-lost';
        const unreached = lost && reason.phase === 'connecting';
        if (unreached) minted.chat.credentials.invalidate();
        finish(
          entry,
          reason.kind === 'exit' ? reason.code : null,
          unreached && resume
            ? RELOADED_SIGNAL
            : lost
              ? TERMINAL_CONNECTION_LOST_SIGNAL
              : null,
          new CloudTerminalConnectionError(),
        );
        if (lost && (!unreached || resume)) minted.chat.keepalive.probe();
      },
    };
    const durable = deps.durableTerminals;
    const latest = resume ? undefined : wakes.get(entry.record.chatId);
    const wake = latest?.taken === false ? latest : undefined;
    if (wake) wake.taken = true;
    let pty: SandboxPtyClient | DurablePtyClient;
    if (durable)
      pty = new DurablePtyClient({
        client: durable,
        chatId: entry.record.chatId,
        ...(dimensions ? { dimensions } : {}),
        ...(resume ? { resume } : { wake: wake !== undefined }),
        env: SHELL_INTEGRATION_ENV,
        setTimeout: schedule,
        clearTimeout: cancel,
        ...callbacks,
      });
    else if (minted.credential && dimensions)
      pty = new SandboxPtyClient({
        credential: minted.credential,
        dimensions,
        env: SHELL_INTEGRATION_ENV,
        webSocket: deps.webSocket,
        setTimeout: schedule,
        clearTimeout: cancel,
        ...callbacks,
      });
    else throw unavailable();
    const connection: PtyConnection = {
      pty,
      activity: {
        parser: createShellIntegrationParser(),
        armed: resume?.armed === true,
        running: false,
        processName: null,
        interruptedAt: null,
      },
      settleOpen: (error) => settle(error),
      ...(wake ? { wake } : {}),
      wakeGeneration: minted.chat.wakeGeneration,
    };
    entry.connection = connection;
    if (!wake)
      entry.unregisterKeepalive = minted.chat.keepalive.register(session.id);
    pty.connect();
    if (minted.fresh && minted.credential) minted.chat.keepalive.afterMint();
    void persist(entry);
    return { connection, opened };
  };
  const requireEntry = (terminalId: string): OpenTerminal => {
    checkActive();
    const entry = records.get(terminalId);
    if (!entry) throw unavailable();
    return entry;
  };
  const forget = async (terminalId: string): Promise<void> => {
    const entry = records.get(terminalId);
    if (entry) {
      if (entry.timer !== undefined) cancel(entry.timer);
      records.delete(terminalId);
      pendingTerminalDeletes.set(terminalId, entry.record.worktreeId);
    }
    const worktreeId = pendingTerminalDeletes.get(terminalId);
    if (worktreeId === undefined) return;
    closedTerminalIds.add(`${worktreeId}/${terminalId}`);
    await persistence.deleteTerminal(deps.accountKey, worktreeId, terminalId);
    pendingTerminalDeletes.delete(terminalId);
  };
  const abandon = (entry: OpenTerminal): void => {
    const connection = entry.connection;
    entry.connection = undefined;
    dropPendingInput(entry);
    connection?.pty.dispose();
    connection?.settleOpen(unavailable());
  };
  const stopAll = (): void => {
    for (const entry of records.values()) {
      abandon(entry);
      entry.unregisterKeepalive?.();
      if (entry.timer !== undefined) cancel(entry.timer);
    }
    for (const chat of chats.values()) {
      chat.credentials.invalidate();
      chat.keepalive.dispose();
    }
    chats.clear();
    wakes.clear();
    doc?.defaultView?.removeEventListener('beforeunload', flush);
    doc?.defaultView?.removeEventListener('pagehide', flush);
    doc?.removeEventListener('visibilitychange', visibilityChanged);
  };
  return {
    async spawn(
      args: CommandMap['terminal.spawn']['args'] & { chatId: string },
    ): Promise<TerminalSession> {
      checkActive();
      worktreeProjects.set(args.worktreeId, args.projectId);
      const epoch = epochs.get(args.worktreeId) ?? 0;
      const projectEpoch = projectEpochs.get(args.projectId) ?? 0;
      if (
        purgedWorktrees.has(args.worktreeId) ||
        purgedProjects.has(args.projectId)
      )
        chatFor(args.chatId).credentials.invalidate();
      chatFor(args.chatId).keepalive.invalidateProbe();
      const minted = await mintUnlessDurable(args.chatId);
      checkActive(args.worktreeId, epoch, args.projectId, projectEpoch);
      purgedWorktrees.delete(args.worktreeId);
      purgedProjects.delete(args.projectId);
      const session: TerminalSession = {
        id: crypto.randomUUID(),
        projectId: args.projectId,
        worktreeId: args.worktreeId,
        shell: SANDBOX_PTY_DEFAULT_COMMAND,
        shellBasename: 'bash',
        cwd: minted.credential?.cwd ?? '',
        createdAt: now(),
        kind: 'shell',
      };
      const entry: OpenTerminal = {
        scrollback: new CloudTerminalScrollback(),
        record: {
          accountKey: deps.accountKey,
          worktreeId: args.worktreeId,
          chatId: args.chatId,
          terminalId: session.id,
          session,
          seq: 0,
          exitCode: null,
          signal: null,
          live: true,
          updatedAt: now(),
        },
        replay: new Uint8Array(),
        decoder: new TextDecoder(),
        pendingInput: [],
      };
      records.set(session.id, entry);
      const { connection, opened } = openPty(entry, minted, args);
      try {
        await opened;
        checkActive(args.worktreeId, epoch, args.projectId, projectEpoch);
        if (!isCurrent(entry, connection)) throw unavailable();
      } catch (error) {
        if (records.get(session.id) === entry)
          void forget(session.id).catch(() => undefined);
        throw error;
      }
      return session;
    },
    async attach({
      terminalId,
    }: CommandMap['terminal.attach']['args']): Promise<
      CommandMap['terminal.attach']['result']
    > {
      const entry = requireEntry(terminalId);
      return {
        session: entry.record.session,
        replay: entry.replay.slice(-1024 * 1024),
        seq: entry.record.seq,
      };
    },
    async write({
      terminalId,
      data,
    }: CommandMap['terminal.write']['args']): Promise<
      CommandMap['terminal.write']['result']
    > {
      const entry = requireEntry(terminalId);
      const connection = entry.connection;
      if (!entry.record.live || !connection)
        throw new Error('Terminal is read-only');
      const { activity, pty } = connection;
      if (activity.running && data.includes(CTRL_C))
        activity.interruptedAt = now();
      const sent = send(entry, pty, new TextEncoder().encode(data));
      chatFor(entry.record.chatId).keepalive.noteActivity();
      await sent;
      return 'written';
    },
    async resize({
      terminalId,
      cols,
      rows,
    }: CommandMap['terminal.resize']['args']): Promise<void> {
      requireEntry(terminalId).connection?.pty.resize({ cols, rows });
    },
    async kill({
      terminalId,
      scope,
    }: CommandMap['terminal.kill']['args']): Promise<void> {
      checkActive();
      const entry = records.get(terminalId);
      if (
        scope &&
        ((entry && !matchesScope(entry.record.session, scope)) ||
          (pendingTerminalDeletes.has(terminalId) &&
            pendingTerminalDeletes.get(terminalId) !== scope.worktreeId))
      )
        throw new Error('Terminal scope does not match');
      if (scope) pendingTerminalDeletes.set(terminalId, scope.worktreeId);
      if (entry)
        finish(
          entry,
          null,
          TERMINAL_USER_CLOSE_SIGNAL,
          new Error('Terminal was closed'),
        );
      await forget(terminalId);
    },
    restore(
      args: CommandMap['terminal.restore']['args'] & {
        fallbackChatId: string;
        worktreeChatIds?: readonly string[];
      },
    ): Promise<TerminalSession> {
      const pending = restoring.get(args.terminalId);
      if (pending) return pending;
      const task = (async (): Promise<TerminalSession> => {
        const entry = requireEntry(args.terminalId);
        if (entry.record.live) return entry.record.session;
        const epoch = epochs.get(entry.record.worktreeId) ?? 0;
        const projectEpoch =
          projectEpochs.get(entry.record.session.projectId) ?? 0;
        const chatId =
          args.worktreeChatIds &&
          !args.worktreeChatIds.includes(entry.record.chatId)
            ? args.fallbackChatId
            : entry.record.chatId;
        chatFor(chatId).keepalive.invalidateProbe();
        const minted = await mintUnlessDurable(chatId);
        const checkLifetime = (): void => {
          checkActive(
            entry.record.worktreeId,
            epoch,
            entry.record.session.projectId,
            projectEpoch,
          );
          if (records.get(args.terminalId) !== entry)
            throw new Error('Terminal was closed');
        };
        checkLifetime();
        entry.record.chatId = chatId;
        entry.record.session = {
          ...entry.record.session,
          cwd: minted.credential?.cwd ?? '',
        };
        const { connection, opened } = openPty(
          entry,
          minted,
          args,
          new TextEncoder().encode(RESTART_MODE_RESET + RESTART_MARKER),
        );
        await opened;
        checkLifetime();
        if (!isCurrent(entry, connection))
          throw new Error('Terminal was closed');
        return entry.record.session;
      })();
      restoring.set(args.terminalId, task);
      void task
        .finally(() => restoring.delete(args.terminalId))
        .catch(() => {});
      return task;
    },
    async list(
      filter: QueryMap['terminal.list']['args'],
    ): Promise<TerminalSession[]> {
      const live = [...records.values()].filter(
        (entry) =>
          entry.record.live && matchesScope(entry.record.session, filter),
      );
      void Promise.resolve().then(() => {
        for (const entry of live) {
          const connection = entry.connection;
          if (
            connection &&
            isCurrent(entry, connection) &&
            connection.activity.running
          )
            emitCommandChange(entry, {
              running: true,
              processName: connection.activity.processName,
            });
        }
      });
      return live.map((entry) => entry.record.session);
    },
    async getWorktreeState(
      args: QueryMap['terminal.worktreeState.get']['args'],
    ): Promise<QueryMap['terminal.worktreeState.get']['result']> {
      worktreeProjects.set(args.worktreeId, args.projectId);
      const epoch = epochs.get(args.worktreeId) ?? 0;
      const projectEpoch = projectEpochs.get(args.projectId) ?? 0;
      await hydrate(args.worktreeId);
      const saved = await persistence.getWorktreeState(
        deps.accountKey,
        args.worktreeId,
      );
      checkActive(args.worktreeId, epoch, args.projectId, projectEpoch);
      const entries = [...records.values()].filter((entry) =>
        matchesScope(entry.record.session, args),
      );
      return {
        ...(saved?.layout ?? emptyLayout()),
        terminals: entries.map(({ record, scrollback }) => ({
          session: record.session,
          scrollbackLines: scrollback.snapshot(),
          exitCode: record.exitCode,
          signal: record.signal,
        })),
        liveTerminalIds: entries
          .filter((entry) => entry.record.live)
          .map((entry) => entry.record.terminalId),
      };
    },
    async saveWorktreeState({
      projectId,
      worktreeId,
      forgetTerminalIds,
      ...layout
    }: CommandMap['terminal.worktreeState.save']['args']): Promise<void> {
      void forgetTerminalIds;
      checkActive();
      if (purgedWorktrees.has(worktreeId) || purgedProjects.has(projectId))
        return;
      await persistence.putWorktreeState({
        projectId,
        accountKey: deps.accountKey,
        worktreeId,
        layout,
        updatedAt: now(),
      });
    },
    subscribe<K extends TerminalEventName>(
      name: K,
      handler: (event: DomainEventMap[K]) => void,
      filter?: SubscriptionFilter,
    ): Unsubscribe {
      const listener = { handler, filter };
      listeners[name].add(listener);
      return () => {
        listeners[name].delete(listener);
      };
    },
    wake(chatId: string): Promise<(() => void) | undefined> {
      const pending = waking.get(chatId);
      if (pending) return pending.then(() => undefined);
      if (deps.durableTerminals) {
        checkActive();
        const chat = chatFor(chatId);
        chat.keepalive.invalidateProbe();
        chat.wakeGeneration += 1;
        const wake = { taken: false };
        wakes.set(chatId, wake);
        publish(chatId, { kind: 'waking' });
        return Promise.resolve(() => {
          if (!wake.taken) wakeFailed(chatId, wake);
        });
      }
      const task = (async (): Promise<void> => {
        checkActive();
        chatFor(chatId).credentials.invalidate();
        chatFor(chatId).keepalive.invalidateProbe();
        publish(chatId, { kind: 'waking' });
        const minted = await acquire(chatId, true);
        checkCredential(minted);
        if (minted.fresh) minted.chat.keepalive.afterMint();
      })();
      waking.set(chatId, task);
      void task
        .finally(() => {
          if (waking.get(chatId) === task) waking.delete(chatId);
        })
        .catch(() => {});
      return task.then(() => undefined);
    },
    sandboxState(chatId: string): CloudTerminalSandboxState {
      return states.get(chatId) ?? READY;
    },
    subscribeSandboxState(
      chatId: string | undefined,
      listener: () => void,
    ): Unsubscribe {
      const set = stateListeners.get(chatId) ?? new Set();
      set.add(listener);
      stateListeners.set(chatId, set);
      return () => {
        set.delete(listener);
        if (!set.size) stateListeners.delete(chatId);
      };
    },
    terminalChatId(terminalId: string): string | undefined {
      return records.get(terminalId)?.record.chatId;
    },
    terminalWorktreeId(terminalId: string): string | undefined {
      return (
        records.get(terminalId)?.record.worktreeId ??
        pendingTerminalDeletes.get(terminalId)
      );
    },
    async purgeProject(projectId: string): Promise<void> {
      purgedProjects.add(projectId);
      projectEpochs.set(projectId, (projectEpochs.get(projectId) ?? 0) + 1);
      const ids = [
        ...new Set([
          ...[...worktreeProjects]
            .filter(([, owner]) => owner === projectId)
            .map(([id]) => id),
          ...[...records.values()]
            .filter((entry) => entry.record.session.projectId === projectId)
            .map((entry) => entry.record.worktreeId),
          ...Object.keys(useTerminalStore.getState().worktrees)
            .filter((key) => key.startsWith(`${projectId}/`))
            .map((key) => key.slice(projectId.length + 1)),
        ]),
      ];
      const results = await Promise.allSettled([
        this.purgeWorktrees(ids),
        persistence
          .projectWorktreeIds(deps.accountKey, projectId)
          .then((persistedIds) =>
            this.purgeWorktrees(persistedIds.filter((id) => !ids.includes(id))),
          ),
      ]);
      for (const result of results)
        if (result.status === 'rejected') throw result.reason;
    },
    async purgeWorktrees(worktreeIds: readonly string[]): Promise<void> {
      for (const worktreeId of worktreeIds) {
        purgedWorktrees.add(worktreeId);
        worktreeProjects.delete(worktreeId);
        epochs.set(worktreeId, (epochs.get(worktreeId) ?? 0) + 1);
        for (const [id, entry] of records)
          if (entry.record.worktreeId === worktreeId) {
            records.delete(id);
            abandon(entry);
            entry.unregisterKeepalive?.();
            if (entry.timer !== undefined) cancel(entry.timer);
          }
        loaded.delete(worktreeId);
      }
      for (const [chatId, chat] of chats)
        if (
          ![...records.values()].some((entry) => entry.record.chatId === chatId)
        ) {
          chat.credentials.invalidate();
          chat.keepalive.dispose();
          chats.delete(chatId);
          states.delete(chatId);
          wakes.delete(chatId);
        }
      purgeTerminalWorktrees(worktreeIds);
      const activity = useTerminalActivityStore.getState();
      const activityKeys = new Set([
        ...Object.keys(activity.entriesByWorktree),
        ...activity.runningWorktreeKeys,
        ...activity.unseenWorktreeKeys,
        ...activity.unseenFailureWorktreeKeys,
      ]);
      for (const key of activityKeys)
        if (worktreeIds.some((id) => key.endsWith(`/${id}`)))
          activity.pruneWorktree(key);
      await Promise.all(
        worktreeIds.map((id) => persistence.clearWorktree(deps.accountKey, id)),
      );
    },
    async revokeAccount(): Promise<void> {
      disposed = true;
      stopAll();
      records.clear();
      pendingTerminalDeletes.clear();
      try {
        await persistence.revokeAccount(deps.accountKey);
      } finally {
        for (const set of Object.values(listeners)) set.clear();
        stateListeners.clear();
        if (!deps.persistence) persistence.close();
      }
    },
    dispose(): void {
      if (disposed) return;
      flush();
      disposed = true;
      stopAll();
      for (const set of Object.values(listeners)) set.clear();
      stateListeners.clear();
      records.clear();
      pendingTerminalDeletes.clear();
      if (!deps.persistence) persistence.close();
    },
  };
}
