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
  beforePasteMark,
  createScopedTerminalClient,
} from '@canopy/app-state/core-cowork';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  isPairedComputerId,
  qualifyId,
} from '@canopy/protocol/authority-qualified-id';
import {
  TERMINAL_CONNECTION_LOST_SIGNAL,
  TERMINAL_USER_CLOSE_SIGNAL,
  type TerminalSession,
  type WorktreeTerminalLayoutState,
} from '@canopy/protocol/terminal';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import {
  isPairedAccountUnconfirmed,
  mintPairedFenceToken,
  pairedDeviceReadFence,
  pairedReadFence,
  type PairedFenceToken,
} from '@/stores/chat/paired-computer/account-generation';
import { usePairedComputerConnectionStore } from '@/stores/chat/paired-computer/connection-store';
import { pairedComputerAddress } from '@/stores/remoteControlStore';
import {
  PAIRED_TERMINAL_READ_MAX_BYTES as READ_MAX,
  pairedTerminalEntry,
  pairedTerminalList,
  pairedTerminalRead,
  type PairedTerminalEntry,
} from '@/stores/chat/paired-computer/terminal-reads';

const RING_MAX_BYTES = 256 * 1024;
const WRITE_MAX_BYTES = 64 * 1024;
const BACKOFF_MS = [250, 5_000] as const;
const LIST_POLL_MS = 10_000;
const SKIPPED = new TextEncoder().encode(
  '\x1b[0m\r\n\x1b[2mOutput skipped\x1b[0m\r\n',
);
const EMPTY_LAYOUT: WorktreeTerminalLayoutState = {
  drawerCollapsed: false,
  groups: [],
  activeGroupId: null,
  nextGroupOrdinal: 1,
  groupOrdinals: {},
  terminalCustomNames: {},
  groupCustomNames: {},
};

export type PairedTerminalInvoke = (
  deviceId: string,
  channel: string,
  request: Readonly<Record<string, unknown>>,
  fence?: PairedFenceToken,
) => Promise<unknown>;

let transport: PairedTerminalInvoke | null = null;

export function setPairedTerminalTransport(
  invoke: PairedTerminalInvoke | null,
): void {
  transport = invoke;
}

export interface PairedTerminalClient extends TerminalClient {
  owns(terminalId: string): boolean;
  setVisible(terminalId: string, visible: boolean): void;
  interest(terminalId: string): number;
  setListVisible(
    scope: { projectId: string; worktreeId: string },
    visible: boolean,
  ): void;
  inputBlocked(terminalId: string): PairedTerminalInputBlock | null;
  dispose(): void;
}

export type PairedTerminalInputBlock =
  | 'unconfirmed-account'
  | 'offline'
  | 'exited'
  | 'gone';

interface Scope {
  readonly deviceId: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly qualified: { projectId: string; worktreeId: string };
  readonly key: string;
}

type Listener<K extends TerminalEventName> = {
  readonly handler: (event: DomainEventMap[K]) => void;
  readonly filter?: SubscriptionFilter;
};

interface PendingWrite {
  rest: string;
  readonly fence: PairedFenceToken;
  readonly resolve: (result: CommandMap['terminal.write']['result']) => void;
  readonly reject: (error: unknown) => void;
}

class Entry {
  readonly ring: Uint8Array[] = [];
  ringBytes = 0;
  seq = 0;
  hostNextSeq = 0;
  exited = false;
  reading = false;
  backoffMs = 0;
  timer: ReturnType<typeof setTimeout> | undefined;
  generation = 0;
  gone = false;
  readonly writes: PendingWrite[] = [];
  writing = false;
  size: { cols: number; rows: number } | null = null;
  resizing = false;
  constructor(
    readonly session: TerminalSession,
    readonly scope: Scope,
    readonly hostId: string,
    public knownAt: number,
  ) {}
}

const live = new Set<{ drop(drops: (key: string) => boolean): void }>();
registerPairedTeardown('paired terminals', (drops) => {
  for (const client of live) client.drop((key) => drops(key));
});

function joined(chunks: readonly Uint8Array[], length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function scopeOf(projectId: string, worktreeId: string): Scope | null {
  const project = pairedComputerAddress(projectId);
  const worktree = pairedComputerAddress(worktreeId);
  if (project === null || worktree?.deviceId !== project.deviceId) return null;
  return {
    deviceId: project.deviceId,
    projectId: project.localId,
    worktreeId: worktree.localId,
    qualified: { projectId, worktreeId },
    key: `${projectId}/${worktreeId}`,
  };
}

const isNotAccepted = (error: unknown): boolean =>
  toAppError(resolveClientAppError(error))?.code === 'input.not_accepted';
function nextBatch(text: string): string {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (bytes > WRITE_MAX_BYTES) break;
    end += char.length;
  }
  return text.slice(0, beforePasteMark(text, end));
}
const clamp = (value: number): number =>
  Math.min(1000, Math.max(1, Math.round(value)));

export function createPairedTerminalClient(
  options: {
    readonly invoke?: PairedTerminalInvoke;
    readonly nextFrame?: (run: () => void) => void;
    readonly randomUUID?: () => string;
  } = {},
): PairedTerminalClient {
  const invoke: PairedTerminalInvoke = (...args) =>
    (options.invoke ?? transport)?.(...args) ??
    Promise.reject(new Error('Paired computer terminals are unavailable.'));
  const nextFrame =
    options.nextFrame ?? ((run): void => void requestAnimationFrame(run));
  const randomUUID = options.randomUUID ?? ((): string => crypto.randomUUID());
  const entries = new Map<string, Entry>();
  const interest = new Map<string, number>();
  const shown = ({ session }: Entry): boolean =>
    (interest.get(session.id) ?? 0) > 0;
  const layouts = new Map<string, WorktreeTerminalLayoutState>();
  const listPolls = new Map<string, ReturnType<typeof setInterval>>();
  const epochs = new Map<string, number>();
  const listeners: { [K in TerminalEventName]: Set<Listener<K>> } = {
    'terminal.output': new Set(),
    'terminal.exit': new Set(),
    'terminal.running-changed': new Set(),
  };
  for (const [deviceId, entry] of Object.entries(
    usePairedComputerConnectionStore.getState().byDevice,
  ))
    epochs.set(deviceId, entry.connectionEpoch);
  let disposed = false;
  let clock = 0;

  const serves = (deviceId: string): boolean => {
    const state =
      usePairedComputerConnectionStore.getState().byDevice[deviceId]?.state;
    return (
      state?.status === 'connected' && state.capabilities.includes('terminal')
    );
  };
  const fences = (deviceId: string): (() => boolean) => {
    const read = pairedReadFence();
    const device = pairedDeviceReadFence(deviceId);
    return () =>
      read === pairedReadFence() && device === pairedDeviceReadFence(deviceId);
  };
  const emit = <K extends TerminalEventName>(
    name: K,
    { session }: Entry,
    event: DomainEventMap[K],
  ): void => {
    for (const { handler, filter } of listeners[name])
      if (
        (filter?.projectId ?? session.projectId) === session.projectId &&
        (filter?.worktreeId ?? session.worktreeId) === session.worktreeId &&
        (filter?.terminalId ?? session.id) === session.id
      )
        handler(event);
  };
  const ref = ({
    session,
  }: Entry): Omit<
    DomainEventMap['terminal.exit'],
    'exitCode' | 'signal' | 'occurredAt'
  > => ({
    projectId: session.projectId,
    worktreeId: session.worktreeId,
    terminalId: session.id,
  });
  const stop = (entry: Entry): void => {
    clearTimeout(entry.timer);
    entry.timer = undefined;
  };
  const dropWrites = (entry: Entry): void => {
    for (const write of entry.writes.splice(0)) write.resolve('written');
  };
  const end = (entry: Entry, signal: string | null = null): void => {
    if (entry.exited) return;
    entry.exited = true;
    stop(entry);
    dropWrites(entry);
    emit('terminal.exit', entry, {
      ...ref(entry),
      exitCode: null,
      signal,
      occurredAt: new Date().toISOString(),
    });
  };
  const append = (entry: Entry, data: Uint8Array): void => {
    if (data.byteLength === 0) return;
    entry.seq += data.byteLength;
    entry.ring.push(data);
    entry.ringBytes += data.byteLength;
    while (entry.ringBytes > RING_MAX_BYTES && entry.ring.length > 1)
      entry.ringBytes -= entry.ring.shift()?.byteLength ?? 0;
    emit('terminal.output', entry, { ...ref(entry), data, seq: entry.seq });
  };
  const retry = (entry: Entry): void => {
    entry.backoffMs = Math.min(
      entry.backoffMs === 0 ? BACKOFF_MS[0] : entry.backoffMs * 2,
      BACKOFF_MS[1],
    );
    stop(entry);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      pump(entry);
    }, entry.backoffMs);
  };
  const current = (entry: Entry): boolean =>
    !disposed && entries.get(entry.session.id) === entry && !entry.exited;

  const pump = (entry: Entry): void => {
    if (
      !current(entry) ||
      entry.reading ||
      entry.timer !== undefined ||
      !shown(entry) ||
      !serves(entry.scope.deviceId)
    )
      return;
    entry.reading = true;
    const { generation, hostNextSeq: fromSeq } = entry;
    const held = fences(entry.scope.deviceId);
    const settled = (): boolean => {
      entry.reading = false;
      if (generation !== entry.generation || !current(entry)) return false;
      if (held()) return true;
      pump(entry);
      return false;
    };
    invoke(entry.scope.deviceId, 'terminal:task-read-output', {
      projectId: entry.scope.projectId,
      worktreeId: entry.scope.worktreeId,
      terminalId: entry.hostId,
      fromSeq,
    }).then(
      (raw) => {
        if (!settled()) return;
        const reply = pairedTerminalRead(raw, fromSeq);
        if (reply === null) return retry(entry);
        entry.backoffMs = 0;
        entry.hostNextSeq = reply.nextSeq;
        append(
          entry,
          reply.truncatedBefore
            ? joined(
                [SKIPPED, reply.data],
                SKIPPED.byteLength + reply.data.byteLength,
              )
            : reply.data,
        );
        if (reply.exited) return end(entry);
        if (reply.data.byteLength >= READ_MAX) nextFrame(() => pump(entry));
        else pump(entry);
      },
      (error: unknown) => {
        if (!settled()) return;
        if (isNotAccepted(error)) void recheck(entry);
        else retry(entry);
      },
    );
  };
  const entryFor = (
    scope: Scope,
    listed: PairedTerminalEntry,
    knownAt: number,
  ): Entry => {
    const id = qualifyId(
      { kind: 'paired-computer', deviceId: scope.deviceId },
      listed.id,
    );
    const session: TerminalSession = {
      id,
      ...scope.qualified,
      shell: listed.shellBasename,
      shellBasename: listed.shellBasename,
      cwd: '',
      createdAt: listed.createdAt,
    };
    const known = entries.get(id);
    if (known) {
      known.knownAt = Math.max(known.knownAt, knownAt);
      return known;
    }
    const entry = new Entry(session, scope, listed.id, knownAt);
    entries.set(id, entry);
    pump(entry);
    return entry;
  };

  const forget = (entry: Entry): void => {
    entry.generation += 1;
    stop(entry);
    dropWrites(entry);
    entries.delete(entry.session.id);
  };

  const list = async (scope: Scope): Promise<Set<string> | null> => {
    if (!serves(scope.deviceId)) return null;
    const held = fences(scope.deviceId);
    const sentAt = (clock += 1);
    const listed = await invoke(scope.deviceId, 'terminal:task-list', {
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
    }).then(
      (raw) => pairedTerminalList(raw, scope),
      () => null,
    );
    if (listed === null || disposed || !held()) return null;
    const open = new Set(listed.map((shell) => shell.id));
    for (const entry of [...entries.values()])
      if (
        entry.scope.key === scope.key &&
        entry.knownAt < sentAt &&
        !open.has(entry.hostId) &&
        !shown(entry)
      )
        forget(entry);
    for (const shell of listed) entryFor(scope, shell, sentAt);
    return open;
  };

  const recheck = async (entry: Entry): Promise<void> => {
    if (entry.exited) return;
    const listed = await list(entry.scope);
    if (!current(entry)) return;
    if (listed === null || listed.has(entry.hostId)) return retry(entry);
    if (!entry.gone && shown(entry)) {
      entry.gone = true;
      return pump(entry);
    }
    entry.gone = true;
    end(entry, TERMINAL_CONNECTION_LOST_SIGNAL);
  };
  const blocked = (
    entry: Entry | undefined,
  ): PairedTerminalInputBlock | null => {
    if (entry === undefined || entry.gone) return 'gone';
    if (entry.exited) return 'exited';
    if (isPairedAccountUnconfirmed()) return 'unconfirmed-account';
    return serves(entry.scope.deviceId) ? null : 'offline';
  };
  const known = (terminalId: string): Entry => {
    const entry = entries.get(terminalId);
    if (!entry) throw new Error('Terminal session is no longer available');
    return entry;
  };
  const ids = (entry: Entry): Record<string, unknown> => ({
    projectId: entry.scope.projectId,
    worktreeId: entry.scope.worktreeId,
    terminalId: entry.hostId,
  });
  const killThere = async (scope: Scope, hostId: string): Promise<void> => {
    try {
      await invoke(
        scope.deviceId,
        'terminal:task-kill',
        {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          terminalId: hostId,
        },
        mintPairedFenceToken(scope.deviceId),
      );
    } catch (error: unknown) {
      if (!isNotAccepted(error)) throw error;
      const listed = await list(scope);
      if (listed === null || listed.has(hostId)) throw error;
      return;
    }
    void list(scope);
  };
  const send = (
    entry: Entry,
    channel: string,
    request: Record<string, unknown>,
    fence: PairedFenceToken,
  ): Promise<void> =>
    invoke(
      entry.scope.deviceId,
      channel,
      { ...ids(entry), ...request },
      fence,
    ).then(
      () => undefined,
      (error: unknown) => {
        if (isNotAccepted(error)) void recheck(entry);
        else reportClientAppError(error);
        throw error;
      },
    );
  const flushWrites = (entry: Entry): void => {
    if (entry.writing) return;
    let first = entry.writes[0];
    while (first && !first.fence.isCurrent()) {
      first.reject(new Error('This input was typed under an earlier pairing.'));
      entry.writes.shift();
      first = entry.writes[0];
    }
    if (!first) return;
    const batch = nextBatch(entry.writes.map(({ rest }) => rest).join(''));
    const held: PendingWrite[] = [];
    let left = batch.length;
    for (const write of entry.writes) {
      if (held.length > 0 && left === 0) break;
      const length = Math.min(left, write.rest.length);
      write.rest = write.rest.slice(length);
      left -= length;
      held.push(write);
    }
    const next = (settled: number): void => {
      entry.writes.splice(0, settled);
      entry.writing = false;
      flushWrites(entry);
    };
    entry.writing = true;
    send(
      entry,
      'terminal:task-write',
      { data: batch, idempotencyKey: randomUUID() },
      first.fence,
    ).then(
      () => {
        const whole = held.filter(({ rest }) => rest === '');
        for (const write of whole) write.resolve('written');
        next(whole.length);
      },
      (error: unknown) => {
        for (const write of held) write.reject(error);
        next(held.length);
      },
    );
  };
  const flushResize = (entry: Entry): void => {
    const size = entry.size;
    if (entry.resizing || size === null || !current(entry)) return;
    entry.size = null;
    entry.resizing = true;
    const next = (): void => {
      entry.resizing = false;
      flushResize(entry);
    };
    send(
      entry,
      'terminal:task-resize',
      size,
      mintPairedFenceToken(entry.scope.deviceId),
    ).then(next, next);
  };

  const queries: {
    [K in TerminalQueryName]: (
      args: QueryMap[K]['args'],
    ) => Promise<QueryMap[K]['result']>;
  } = {
    'terminal.list': async ({ projectId, worktreeId }) => {
      const scope =
        projectId === undefined || worktreeId === undefined
          ? null
          : scopeOf(projectId, worktreeId);
      if (scope) await list(scope);
      return [...entries.values()]
        .filter(
          ({ scope: { qualified }, exited }) =>
            !exited &&
            (projectId === undefined || qualified.projectId === projectId) &&
            (worktreeId === undefined || qualified.worktreeId === worktreeId),
        )
        .map((entry) => entry.session);
    },
    'terminal.worktreeState.get': async ({ projectId, worktreeId }) => {
      const scope = scopeOf(projectId, worktreeId);
      if (scope) await list(scope);
      const shown = [...entries.values()].filter(
        (entry) => entry.scope.key === scope?.key,
      );
      return {
        ...(layouts.get(`${projectId}/${worktreeId}`) ?? EMPTY_LAYOUT),
        terminals: shown.map(({ session, gone }) => ({
          session,
          scrollbackLines: [],
          exitCode: null,
          signal: gone ? TERMINAL_CONNECTION_LOST_SIGNAL : null,
        })),
        liveTerminalIds: shown
          .filter((entry) => !entry.exited)
          .map((entry) => entry.session.id),
      };
    },
  };

  const commands: {
    [K in TerminalCommandName]: (
      args: CommandMap[K]['args'],
    ) => Promise<CommandMap[K]['result']>;
  } = {
    'terminal.spawn': async (args) => {
      const scope = scopeOf(args.projectId, args.worktreeId);
      if (scope === null || !serves(scope.deviceId))
        throw new Error("That computer can't open a terminal here.");
      if (args.initialCommand !== undefined)
        throw new Error("A terminal on another computer can't run a command.");
      const { terminalProfileId, relativeCwd, selectedRepoId } = args;
      const raw = await invoke(
        scope.deviceId,
        'terminal:task-spawn',
        {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          cols: clamp(args.cols),
          rows: clamp(args.rows),
          ...(terminalProfileId === undefined ? {} : { terminalProfileId }),
          ...(relativeCwd === undefined ? {} : { relativeCwd }),
          ...(selectedRepoId === undefined ? {} : { selectedRepoId }),
        },
        mintPairedFenceToken(scope.deviceId),
      );
      const spawned = pairedTerminalEntry(raw, scope);
      if (spawned === null || disposed)
        throw new Error('Unexpected terminal from paired computer.');
      const { session } = entryFor(scope, spawned, (clock += 1));
      void list(scope);
      return session;
    },
    'terminal.attach': ({ terminalId }) =>
      Promise.resolve().then(() => {
        const entry = entries.get(terminalId);
        if (!entry) throw new Error('Terminal session is no longer available');
        return {
          session: entry.session,
          replay: joined(entry.ring, entry.ringBytes),
          seq: entry.seq,
        };
      }),
    'terminal.write': ({ terminalId, data }) =>
      Promise.resolve().then(() => {
        const entry = known(terminalId);
        if (blocked(entry) !== null) return 'written';
        return new Promise<CommandMap['terminal.write']['result']>(
          (resolve, reject) => {
            entry.writes.push({
              rest: data,
              fence: mintPairedFenceToken(entry.scope.deviceId),
              resolve,
              reject,
            });
            flushWrites(entry);
          },
        );
      }),
    'terminal.resize': ({ terminalId, cols, rows }) =>
      Promise.resolve().then(() => {
        const entry = known(terminalId);
        entry.size = { cols: clamp(cols), rows: clamp(rows) };
        flushResize(entry);
      }),
    'terminal.kill': async ({ terminalId, scope: asked }) => {
      const entry = entries.get(terminalId);
      if (!entry) {
        const scope = asked ? scopeOf(asked.projectId, asked.worktreeId) : null;
        const shell = pairedComputerAddress(terminalId);
        if (scope === null || shell?.deviceId !== scope.deviceId)
          throw new Error("This terminal isn't known on that computer.");
        return killThere(scope, shell.localId);
      }
      await killThere(entry.scope, entry.hostId);
      end(entry, TERMINAL_USER_CLOSE_SIGNAL);
      forget(entry);
    },
    'terminal.restore': () =>
      Promise.reject(
        new Error("A terminal on another computer can't be restarted."),
      ),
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

  const stopWatching = usePairedComputerConnectionStore.subscribe((state) => {
    const scopes = new Map<string, Scope>();
    for (const entry of entries.values()) {
      const epoch = state.byDevice[entry.scope.deviceId]?.connectionEpoch;
      if (epoch !== undefined && epochs.get(entry.scope.deviceId) !== epoch) {
        stop(entry);
        entry.backoffMs = 0;
        scopes.set(entry.scope.key, entry.scope);
      }
    }
    for (const [deviceId, entry] of Object.entries(state.byDevice))
      epochs.set(deviceId, entry.connectionEpoch);
    for (const scope of scopes.values()) void list(scope);
    for (const entry of entries.values()) pump(entry);
  });

  const stopPoll = (key: string): void => {
    clearInterval(listPolls.get(key));
    listPolls.delete(key);
  };
  const self = {
    drop: (drops: (key: string) => boolean): void => {
      for (const entry of [...entries.values()])
        if (drops(entry.scope.key)) forget(entry);
      for (const key of [...listPolls.keys()]) if (drops(key)) stopPoll(key);
      for (const key of [...layouts.keys()])
        if (drops(key)) layouts.delete(key);
    },
  };
  live.add(self);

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
      const listener: Listener<K> = { handler, ...(filter ? { filter } : {}) };
      listeners[name].add(listener);
      return (): void => {
        listeners[name].delete(listener);
      };
    },
    owns: (terminalId) => isPairedComputerId(terminalId),
    setVisible: (terminalId, visible) => {
      const count = Math.max(
        0,
        (interest.get(terminalId) ?? 0) + (visible ? 1 : -1),
      );
      if (count > 0) interest.set(terminalId, count);
      else interest.delete(terminalId);
      const entry = entries.get(terminalId);
      if (entry && count > 0) pump(entry);
      else if (entry) stop(entry);
    },
    interest: (terminalId) => interest.get(terminalId) ?? 0,
    inputBlocked: (terminalId) => blocked(entries.get(terminalId)),
    setListVisible: ({ projectId, worktreeId }, visible) => {
      const scope = scopeOf(projectId, worktreeId);
      if (scope === null) return;
      stopPoll(scope.key);
      if (!visible) return;
      void list(scope);
      listPolls.set(
        scope.key,
        setInterval(() => void list(scope), LIST_POLL_MS),
      );
    },
    dispose: () => {
      disposed = true;
      live.delete(self);
      stopWatching();
      for (const key of [...listPolls.keys()]) stopPoll(key);
      for (const entry of [...entries.values()]) {
        for (const write of entry.writes.splice(0))
          write.reject(new Error('This terminal was connected again.'));
        forget(entry);
      }
      layouts.clear();
    },
  };
}

export function routePairedTerminals(
  base: TerminalClient,
  paired: PairedTerminalClient,
): TerminalClient {
  const scoped = createScopedTerminalClient({
    local: base,
    cloud: paired,
    isCloudScope: isPairedComputerId,
  });
  return {
    ...scoped,
    subscribe: (name, handler, filter) =>
      filter?.terminalId !== undefined && paired.owns(filter.terminalId)
        ? paired.subscribe(name, handler, filter)
        : scoped.subscribe(name, handler, filter),
  };
}
