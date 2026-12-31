import type {
  CommandMap,
  DomainEventMap,
  QueryMap,
  SubscriptionFilter,
  TerminalClient,
  TerminalCommandName,
  TerminalEventName,
  TerminalQueryName,
  Unsubscribe,
} from '@canopy/app-core';
import {
  TERMINAL_CONNECTION_LOST_SIGNAL,
  TERMINAL_SANDBOX_ASLEEP_SIGNAL,
  TERMINAL_USER_CLOSE_SIGNAL,
  type TerminalSession,
  type WorktreeTerminalLayoutState,
} from '@canopy/protocol/terminal';
import {
  DurablePtyClient,
  type DurablePtyCloseReason,
  type DurablePtyResume,
  type DurableTerminalConnection,
} from './durable-pty-client';

const REPLAY_MAX_BYTES = 256 * 1024;
const PENDING_INPUT_MAX_BYTES = 64 * 1024;
const SHELL = '/bin/bash';

export interface DurableTerminalRecord {
  readonly sessionId: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly shellTerminalId: string | null;
  readonly createdAt: number;
}

export interface DurableTerminalRecordStore {
  list(projectId: string, worktreeId: string): readonly DurableTerminalRecord[];
  put(record: DurableTerminalRecord): void;
  remove(sessionId: string): void;
}

export interface DurableTerminalClientOptions {
  readonly connection: () => DurableTerminalConnection | undefined;
  readonly chatIdOf: (worktreeId: string) => string | null;
  readonly maxTerminals: number;
  readonly records?: DurableTerminalRecordStore;
  readonly boundTerminalIds?: (
    projectId: string,
    worktreeId: string,
  ) => readonly string[];
  readonly randomUUID?: () => string;
  readonly now?: () => number;
}

export interface DurableTerminalClient extends TerminalClient {
  owns(terminalId: string): boolean;
  dispose(): void;
}

interface PendingInput {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

interface Entry {
  readonly session: TerminalSession;
  readonly pty: DurablePtyClient;
  readonly replay: Uint8Array[];
  replayBytes: number;
  seq: number;
  exited: boolean;
  readonly pendingInput: PendingInput[];
  readonly keyedWrites: Map<string, Promise<void>>;
}

interface Ended {
  readonly session: TerminalSession;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly replay: Uint8Array;
  readonly seq: number;
  readonly scrollbackLines: readonly string[];
}

const SCROLLBACK_MAX_LINES = 5000;

function joined(chunks: readonly Uint8Array[], length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function scrollbackOf(replay: Uint8Array): string[] {
  return new TextDecoder()
    .decode(replay)
    .split('\n')
    .slice(-SCROLLBACK_MAX_LINES);
}

type Listener<K extends TerminalEventName> = {
  readonly handler: (event: DomainEventMap[K]) => void;
  readonly filter?: SubscriptionFilter;
};

function settle<T>(run: () => T): Promise<T> {
  return new Promise<T>((resolve) => {
    resolve(run());
  });
}

export function createDurableTerminalClient(
  options: DurableTerminalClientOptions,
): DurableTerminalClient {
  const randomUUID = options.randomUUID ?? ((): string => crypto.randomUUID());
  const now = options.now ?? ((): number => Date.now());
  const encoder = new TextEncoder();
  const entries = new Map<string, Entry>();
  const ended = new Map<string, Ended>();
  const reattached = new Set<string>();
  const held = new Map<string, string>();
  const killHeld = (terminalId: string): void => {
    const shell = held.get(terminalId);
    held.delete(terminalId);
    const worktreeId = ended.get(terminalId)?.session.worktreeId;
    const chatId =
      worktreeId === undefined ? null : options.chatIdOf(worktreeId);
    const connection = options.connection();
    if (shell === undefined || chatId === null || !connection) return;
    void connection.invoker
      .request('worker.terminal.kill', { scope: { chatId }, terminalId: shell })
      .catch((): undefined => undefined);
  };
  const history = (
    replay: Uint8Array,
    seq: number,
  ): Pick<Ended, 'replay' | 'seq' | 'scrollbackLines'> => ({
    replay,
    seq,
    scrollbackLines: scrollbackOf(replay),
  });
  const reattachedScopes = new Set<string>();
  const layouts = new Map<string, WorktreeTerminalLayoutState>();
  const listeners: { [K in TerminalEventName]: Set<Listener<K>> } = {
    'terminal.output': new Set(),
    'terminal.exit': new Set(),
    'terminal.running-changed': new Set(),
  };

  const matches = (
    filter: SubscriptionFilter | undefined,
    session: TerminalSession,
  ): boolean =>
    (filter?.projectId === undefined ||
      filter.projectId === session.projectId) &&
    (filter?.worktreeId === undefined ||
      filter.worktreeId === session.worktreeId) &&
    (filter?.terminalId === undefined || filter.terminalId === session.id);

  const emitExit = (
    entry: Entry,
    exitCode: number | null,
    signal: string | null,
  ): void => {
    if (entry.exited) return;
    entry.exited = true;
    for (const { resolve } of entry.pendingInput.splice(0)) resolve();
    entries.delete(entry.session.id);
    if (signal !== TERMINAL_USER_CLOSE_SIGNAL)
      ended.set(entry.session.id, {
        session: entry.session,
        exitCode,
        signal,
        ...history(joined(entry.replay, entry.replayBytes), entry.seq),
      });
    const event: DomainEventMap['terminal.exit'] = {
      projectId: entry.session.projectId,
      worktreeId: entry.session.worktreeId,
      terminalId: entry.session.id,
      exitCode,
      signal,
      occurredAt: new Date(now()).toISOString(),
    };
    for (const listener of listeners['terminal.exit'])
      if (matches(listener.filter, entry.session)) listener.handler(event);
  };

  const live = (terminalId: string): Entry => {
    const entry = entries.get(terminalId);
    if (!entry) throw new Error('Terminal session is no longer available');
    return entry;
  };

  const record = (
    session: TerminalSession,
    chatId: string,
    shellTerminalId: string | null,
  ): void =>
    options.records?.put({
      sessionId: session.id,
      projectId: session.projectId,
      worktreeId: session.worktreeId,
      chatId,
      shellTerminalId,
      createdAt: session.createdAt,
    });

  const start = (
    session: TerminalSession,
    chatId: string,
    size: { readonly cols: number; readonly rows: number } | undefined,
    resume?: DurablePtyResume,
  ): TerminalSession => {
    ended.delete(session.id);
    const slot: { entry?: Entry } = {};
    const pty = new DurablePtyClient({
      client: options.connection,
      chatId,
      ...(size === undefined
        ? {}
        : { dimensions: { cols: size.cols, rows: size.rows } }),
      ...(resume === undefined ? {} : { resume }),
      randomUUID,
      onOpen: (): void => {
        const entry = slot.entry;
        if (!entry) return;
        const shell = entry.pty.resume;
        if (shell && !resume) record(session, chatId, shell.terminalId);
        for (const { bytes, resolve, reject } of entry.pendingInput.splice(0))
          entry.pty.write(bytes).then(resolve, reject);
      },
      onData: (bytes): void => {
        const entry = slot.entry;
        if (!entry || entry.exited) return;
        entry.seq += bytes.byteLength;
        entry.replay.push(bytes);
        entry.replayBytes += bytes.byteLength;
        while (entry.replayBytes > REPLAY_MAX_BYTES && entry.replay.length > 1)
          entry.replayBytes -= entry.replay.shift()?.byteLength ?? 0;
        const event: DomainEventMap['terminal.output'] = {
          projectId: session.projectId,
          worktreeId: session.worktreeId,
          terminalId: session.id,
          data: bytes,
          seq: entry.seq,
        };
        for (const listener of listeners['terminal.output'])
          if (matches(listener.filter, session)) listener.handler(event);
      },
      onClose: (reason: DurablePtyCloseReason): void => {
        const entry = slot.entry;
        if (!entry) return;
        if (reason.kind === 'exit') emitExit(entry, reason.code, null);
        else if (reason.kind === 'sandbox-asleep')
          emitExit(entry, null, TERMINAL_SANDBOX_ASLEEP_SIGNAL);
        else {
          if (reason.kind === 'connection-lost' && reason.gone)
            options.records?.remove(session.id);
          emitExit(entry, null, TERMINAL_CONNECTION_LOST_SIGNAL);
        }
      },
    });
    const entry: Entry = {
      session,
      pty,
      replay: [],
      replayBytes: 0,
      seq: 0,
      exited: false,
      pendingInput: [],
      keyedWrites: new Map(),
    };
    slot.entry = entry;
    entries.set(session.id, entry);
    if (!resume) record(session, chatId, null);
    pty.connect();
    return session;
  };

  const send = (
    entry: Entry,
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<void> => {
    if (entry.pty.state === 'open') return entry.pty.write(bytes);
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

  const reattach = (projectId: string, worktreeId: string): void => {
    const scopeKey = JSON.stringify([projectId, worktreeId]);
    if (reattachedScopes.has(scopeKey)) return;
    reattachedScopes.add(scopeKey);
    const chatId = options.chatIdOf(worktreeId);
    const tracked = (id: string): boolean => entries.has(id) || ended.has(id);
    const sessionOf = (id: string, createdAt: number): TerminalSession => ({
      id,
      projectId,
      worktreeId,
      shell: SHELL,
      shellBasename: 'bash',
      cwd: '',
      createdAt,
    });
    const end = (session: TerminalSession): void => {
      reattached.add(session.id);
      ended.set(session.id, {
        session,
        exitCode: null,
        signal: TERMINAL_CONNECTION_LOST_SIGNAL,
        ...history(new Uint8Array(), 0),
      });
    };
    const bound = options.boundTerminalIds?.(projectId, worktreeId);
    const binds = (id: string): boolean => bound?.includes(id) ?? true;
    for (const saved of options.records?.list(projectId, worktreeId) ?? []) {
      if (
        saved.projectId !== projectId ||
        saved.worktreeId !== worktreeId ||
        tracked(saved.sessionId)
      )
        continue;
      if (!binds(saved.sessionId)) {
        options.records?.remove(saved.sessionId);
        continue;
      }
      const session = sessionOf(saved.sessionId, saved.createdAt);
      const ours =
        chatId !== null &&
        saved.chatId === chatId &&
        saved.shellTerminalId !== null;
      if (
        chatId !== null &&
        saved.chatId === chatId &&
        saved.shellTerminalId !== null &&
        entries.size < options.maxTerminals
      ) {
        reattached.add(session.id);
        start(session, chatId, undefined, {
          terminalId: saved.shellTerminalId,
          offset: 0,
        });
        continue;
      }
      if (ours && saved.shellTerminalId !== null)
        held.set(session.id, saved.shellTerminalId);
      if (!ours) options.records?.remove(saved.sessionId);
      end(session);
    }
    for (const id of bound ?? []) if (!tracked(id)) end(sessionOf(id, now()));
  };

  const queries: {
    [K in TerminalQueryName]: (
      args: QueryMap[K]['args'],
    ) => Promise<QueryMap[K]['result']>;
  } = {
    'terminal.list': (args) => {
      if (args.projectId !== undefined && args.worktreeId !== undefined)
        reattach(args.projectId, args.worktreeId);
      return Promise.resolve(
        [...entries.values()]
          .filter(
            (entry) =>
              (args.projectId === undefined ||
                entry.session.projectId === args.projectId) &&
              (args.worktreeId === undefined ||
                entry.session.worktreeId === args.worktreeId),
          )
          .map((entry) => entry.session),
      );
    },
    'terminal.worktreeState.get': (args) => {
      reattach(args.projectId, args.worktreeId);
      const inScope = (session: TerminalSession): boolean =>
        session.projectId === args.projectId &&
        session.worktreeId === args.worktreeId;
      const terminals = [...reattached].flatMap((id) => {
        const live = entries.get(id);
        if (live && inScope(live.session))
          return [
            {
              session: live.session,
              scrollbackLines: [],
              exitCode: null,
              signal: null,
            },
          ];
        const gone = ended.get(id);
        return gone && inScope(gone.session)
          ? [
              {
                session: gone.session,
                scrollbackLines: [...gone.scrollbackLines],
                exitCode: gone.exitCode,
                signal: gone.signal,
              },
            ]
          : [];
      });
      const layout = layouts.get(`${args.projectId}/${args.worktreeId}`) ?? {
        drawerCollapsed: false,
        groups: [],
        activeGroupId: null,
        nextGroupOrdinal: 1,
        groupOrdinals: {},
        terminalCustomNames: {},
        groupCustomNames: {},
      };
      return Promise.resolve({
        ...layout,
        terminals,
        liveTerminalIds: [...entries.values()]
          .filter((entry) => entry.session.worktreeId === args.worktreeId)
          .map((entry) => entry.session.id),
      });
    },
  };

  const commands: {
    [K in TerminalCommandName]: (
      args: CommandMap[K]['args'],
    ) => Promise<CommandMap[K]['result']>;
  } = {
    'terminal.spawn': (args) => {
      const chatId = options.chatIdOf(args.worktreeId);
      if (chatId === null)
        return Promise.reject(new Error('Not a cloud chat terminal scope.'));
      if (args.initialCommand !== undefined)
        return Promise.reject(
          new Error('Cloud chat terminals cannot run a startup command yet.'),
        );
      if (entries.size >= options.maxTerminals)
        return Promise.reject(
          new Error(
            `A cloud chat can have at most ${options.maxTerminals} open terminals.`,
          ),
        );
      const session: TerminalSession = {
        id: randomUUID(),
        projectId: args.projectId,
        worktreeId: args.worktreeId,
        shell: SHELL,
        shellBasename: 'bash',
        cwd: '',
        createdAt: now(),
      };
      return Promise.resolve(start(session, chatId, args));
    },
    'terminal.attach': ({ terminalId }) =>
      settle(() => {
        const entry = entries.get(terminalId);
        const gone = entry ? undefined : ended.get(terminalId);
        if (gone)
          return { session: gone.session, replay: gone.replay, seq: gone.seq };
        const current = live(terminalId);
        return {
          session: current.session,
          replay: joined(current.replay, current.replayBytes),
          seq: current.seq,
        };
      }),
    'terminal.write': async ({ terminalId, data, idempotencyKey }) => {
      const entry = live(terminalId);
      const earlier =
        idempotencyKey === undefined
          ? undefined
          : entry.keyedWrites.get(idempotencyKey);
      if (earlier) {
        await earlier;
        return 'already_written';
      }
      const sent = send(entry, encoder.encode(data));
      if (idempotencyKey !== undefined)
        entry.keyedWrites.set(idempotencyKey, sent);
      await sent;
      return 'written';
    },
    'terminal.resize': ({ terminalId, cols, rows }) =>
      settle(() => {
        live(terminalId).pty.resize({ cols, rows });
      }),
    'terminal.kill': ({ terminalId }) => {
      killHeld(terminalId);
      ended.delete(terminalId);
      options.records?.remove(terminalId);
      const entry = entries.get(terminalId);
      if (entry) {
        entry.pty.dispose();
        emitExit(entry, null, TERMINAL_USER_CLOSE_SIGNAL);
      }
      return Promise.resolve();
    },
    'terminal.restore': ({ terminalId, cols, rows }) => {
      const session = ended.get(terminalId)?.session;
      if (session === undefined)
        return Promise.reject(
          new Error('Cloud chat terminals cannot be restored after they end.'),
        );
      const chatId = options.chatIdOf(session.worktreeId);
      if (chatId === null)
        return Promise.reject(new Error('Not a cloud chat terminal scope.'));
      if (entries.size >= options.maxTerminals)
        return Promise.reject(
          new Error(
            `A cloud chat can have at most ${options.maxTerminals} open terminals.`,
          ),
        );
      const shell = held.get(terminalId);
      held.delete(terminalId);
      return Promise.resolve(
        start(
          { ...session, createdAt: now() },
          chatId,
          { cols, rows },
          shell === undefined ? undefined : { terminalId: shell, offset: 0 },
        ),
      );
    },
    'terminal.worktreeState.save': ({
      projectId,
      worktreeId,
      forgetTerminalIds,
      ...layout
    }) => {
      void forgetTerminalIds;
      layouts.set(`${projectId}/${worktreeId}`, layout);
      return Promise.resolve();
    },
  };

  return {
    query<K extends TerminalQueryName>(
      name: K,
      args: QueryMap[K]['args'],
    ): Promise<QueryMap[K]['result']> {
      return queries[name](args);
    },
    command<K extends TerminalCommandName>(
      name: K,
      args: CommandMap[K]['args'],
    ): Promise<CommandMap[K]['result']> {
      return commands[name](args);
    },
    subscribe<K extends TerminalEventName>(
      name: K,
      handler: (event: DomainEventMap[K]) => void,
      filter?: SubscriptionFilter,
    ): Unsubscribe {
      const listener: Listener<K> = { handler, filter };
      listeners[name].add(listener);
      return (): void => {
        listeners[name].delete(listener);
      };
    },
    owns: (terminalId) => entries.has(terminalId) || ended.has(terminalId),
    dispose: () => {
      for (const id of [...held.keys()]) killHeld(id);
      for (const id of [...ended.keys(), ...entries.keys()])
        options.records?.remove(id);
      ended.clear();
      for (const entry of [...entries.values()]) {
        entry.pty.dispose();
        emitExit(entry, null, TERMINAL_USER_CLOSE_SIGNAL);
      }
    },
  };
}
