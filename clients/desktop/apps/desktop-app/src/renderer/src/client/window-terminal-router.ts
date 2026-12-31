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
  CanopyErrorPayloadSchema,
  WORKER_TERMINAL_WRITE_MAX_BYTES,
  WorkerTerminalAttachItemSchema,
  type CanopyErrorPayload,
  type WorkerTerminalAttachItem,
} from '@canopy/protocol/canopy-core';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  TerminalAttachResponse,
  TerminalOutputEvent,
  TerminalOutputProgressEvent,
  TerminalWindowApi,
  TerminalWindowRouteResponse,
  TerminalWindowStream,
} from '@canopy/desktop-shared/types';

export const MAX_WINDOW_TERMINALS = 6;
const REATTACH_DELAYS_MS = [250, 1_000, 4_000] as const;
const CONNECT_RETRY_MS = 30_000;
const IDLE_CLOSE_MS = 30_000;
const RELAY_WRITE_MAX_BYTES = 64 * 1024;
const PASTE_END = '\u001b[201~';

const STREAM_DONE: { readonly done: true } = { done: true };

type Phase = 'relay' | 'attaching' | 'direct' | 'recovering';

interface Route {
  readonly terminalId: string;
  subscribers: number;
  phase: Phase;
  grant: TerminalWindowRouteResponse | null;
  inputDirect: boolean;
  stream: TerminalWindowStream | null;
  generation: number;
  offset: number;
  held: (() => void)[];
}

interface Listener {
  readonly handler: (event: TerminalOutputEvent) => void;
  readonly filter: SubscriptionFilter | undefined;
}

type Frame =
  | { readonly kind: 'item'; readonly item: WorkerTerminalAttachItem }
  | { readonly kind: 'end'; readonly error: CanopyErrorPayload | null };

export interface WindowTerminalRouterOptions {
  readonly relay: TerminalClient;
  readonly window: TerminalWindowApi;
  readonly observeOutput?: (
    event: TerminalOutputEvent,
    startedAt: number,
  ) => void;
  readonly observeProgress?: (event: TerminalOutputProgressEvent) => void;
  readonly now?: () => number;
  readonly setTimeout?: (callback: () => void, delayMs: number) => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function frameOf(value: unknown): Frame {
  if (isRecord(value) && value.kind === 'item') {
    const item = WorkerTerminalAttachItemSchema.safeParse(value.item);
    if (item.success) return { kind: 'item', item: item.data };
  }
  const error = isRecord(value)
    ? CanopyErrorPayloadSchema.safeParse(value.error)
    : undefined;
  return { kind: 'end', error: error?.success ? error.data : null };
}

const utf8 = new TextEncoder();

function bytesOf(item: WorkerTerminalAttachItem): Uint8Array {
  return item.encoding === 'utf8'
    ? utf8.encode(item.data)
    : Uint8Array.from(atob(item.data), (char) => char.charCodeAt(0));
}

function headOf(text: string, maxBytes: number): string {
  if (text.length * 3 <= maxBytes) return text;
  const { read } = utf8.encodeInto(text, new Uint8Array(maxBytes));
  if (read === text.length) return text;
  const marker = text.endsWith(PASTE_END) ? PASTE_END.length : 0;
  return text.slice(0, Math.min(read, text.length - marker));
}

const matches = (
  event: TerminalOutputEvent,
  filter: SubscriptionFilter | undefined,
): boolean =>
  (filter?.projectId === undefined || filter.projectId === event.projectId) &&
  (filter?.worktreeId === undefined ||
    filter.worktreeId === event.worktreeId) &&
  (filter?.terminalId === undefined || filter.terminalId === event.terminalId);

export function createWindowTerminalRouter(
  options: WindowTerminalRouterOptions,
): TerminalClient {
  const { relay, window: terminalWindow } = options;
  const now = options.now ?? ((): number => Date.now());
  const schedule =
    options.setTimeout ??
    ((callback: () => void, delayMs: number): void => {
      setTimeout(callback, delayMs);
    });
  const routes = new Map<string, Route>();
  const listeners = new Set<Listener>();
  const asks = new Map<string, Promise<unknown>>();
  const connectAfter = new Map<string, number>();
  let upgrading = 0;
  let idleCheck = 0;

  const closeWhenIdle = (): void => {
    const check = ++idleCheck;
    schedule(() => {
      if (check !== idleCheck || upgrading > 0 || streaming() > 0) return;
      void terminalWindow.close();
    }, IDLE_CLOSE_MS);
  };

  const ask = <T>(terminalId: string, call: () => Promise<T>): Promise<T> => {
    const next = (asks.get(terminalId) ?? Promise.resolve()).then(call, call);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    asks.set(terminalId, settled);
    void settled.then(() => {
      if (asks.get(terminalId) === settled) asks.delete(terminalId);
    });
    return next;
  };

  const current = (route: Route, generation: number): boolean =>
    routes.get(route.terminalId) === route && route.generation === generation;

  const streaming = (): number =>
    Array.from(routes.values()).filter((route) => route.phase !== 'relay')
      .length;

  const connected = async (terminalId: string): Promise<boolean> => {
    const after = connectAfter.get(terminalId);
    if (after !== undefined) {
      if (now() < after) return false;
      connectAfter.delete(terminalId);
    }
    const ok = await terminalWindow
      .connect({ terminalId })
      .catch((error: unknown) => {
        reportClientAppError(error);
        return false;
      });
    if (!ok) {
      for (const [id, until] of connectAfter)
        if (until <= now()) connectAfter.delete(id);
      connectAfter.set(terminalId, now() + CONNECT_RETRY_MS);
    }
    return ok;
  };

  const grant = (
    terminalId: string,
  ): Promise<TerminalWindowRouteResponse | null> =>
    ask(terminalId, () =>
      terminalWindow.route({ terminalId }).catch((error: unknown) => {
        reportClientAppError(error);
        return null;
      }),
    );

  const releaseGrant = (route: Route): Promise<void> => {
    if (!route.grant) return Promise.resolve();
    route.grant = null;
    return ask(route.terminalId, () =>
      terminalWindow.release({ terminalId: route.terminalId }),
    ).catch((error: unknown) => {
      reportClientAppError(error);
    });
  };

  const handBack = (terminalId: string, lateGrant: boolean): void => {
    void ask(terminalId, async () => {
      const view = routes.get(terminalId);
      if (lateGrant && (view?.phase ?? 'relay') !== 'relay') return;
      await terminalWindow.release({ terminalId });
      if (view?.phase !== 'relay') return;
      const replay = await relay.command('terminal.attach', { terminalId });
      if (routes.get(terminalId) === view && view.phase === 'relay')
        emit({
          projectId: replay.session.projectId,
          worktreeId: replay.session.worktreeId,
          terminalId,
          data: replay.replay,
          seq: replay.seq,
        });
    }).catch((error: unknown) => {
      reportClientAppError(error);
    });
  };

  const releaseLateGrant = (
    route: Route,
    granted: TerminalWindowRouteResponse | null,
  ): void => {
    if (granted && routes.get(route.terminalId) === route)
      handBack(route.terminalId, true);
  };

  const closeStream = (route: Route): void => {
    route.generation += 1;
    void route.stream?.close();
    route.stream = null;
  };

  const flushHeld = (route: Route): void => {
    for (const deliver of route.held.splice(0)) deliver();
  };

  const emit = (event: TerminalOutputEvent): void => {
    const startedAt = performance.now();
    for (const listener of Array.from(listeners))
      if (matches(event, listener.filter)) listener.handler(event);
    options.observeOutput?.(event, startedAt);
  };

  const toRelay = async (route: Route): Promise<void> => {
    closeStream(route);
    route.phase = 'recovering';
    const generation = route.generation;
    await releaseGrant(route);
    let replay: TerminalAttachResponse | null = null;
    try {
      replay = await relay.command('terminal.attach', {
        terminalId: route.terminalId,
      });
    } catch (error) {
      reportClientAppError(error);
    }
    if (!current(route, generation)) return;
    route.phase = 'relay';
    if (streaming() === 0) closeWhenIdle();
    if (replay && replay.seq > route.offset)
      emit({
        projectId: replay.session.projectId,
        worktreeId: replay.session.worktreeId,
        terminalId: route.terminalId,
        data: replay.replay,
        seq: replay.seq,
      });
    flushHeld(route);
  };

  const deliver = (route: Route, item: WorkerTerminalAttachItem): void => {
    const session = route.grant?.session;
    const bytes = bytesOf(item).subarray(
      Math.max(0, route.offset - item.fromOffset),
    );
    route.offset = Math.max(route.offset, item.toOffset);
    if (!session || bytes.length === 0) return;
    emit({
      projectId: session.projectId,
      worktreeId: session.worktreeId,
      terminalId: route.terminalId,
      data: bytes,
      seq: item.toOffset,
    });
    options.observeProgress?.({
      projectId: session.projectId,
      worktreeId: session.worktreeId,
      terminalId: route.terminalId,
      seq: item.toOffset,
    });
  };

  const read = async (
    route: Route,
    generation: number,
    stream: TerminalWindowStream,
  ): Promise<void> => {
    for (;;) {
      const next = await stream.next().catch((error: unknown) => {
        reportClientAppError(error);
        return STREAM_DONE;
      });
      if (!current(route, generation)) return;
      const frame: Frame = next.done
        ? { kind: 'end', error: null }
        : frameOf(next.value);
      if (frame.kind === 'item') {
        deliver(route, frame.item);
        if (frame.item.exit === null) continue;
        closeStream(route);
        route.grant = null;
        route.phase = 'relay';
        flushHeld(route);
        if (streaming() === 0) closeWhenIdle();
        return;
      }
      route.stream = null;
      void recover(route, frame.error);
      return;
    }
  };

  const open = async (
    route: Route,
    fromOffset: number,
  ): Promise<CanopyErrorPayload | 'stale' | null> => {
    closeStream(route);
    const generation = route.generation;
    const target = route.grant;
    if (!target) return 'stale';
    const opened = await terminalWindow.attach({
      scope: target.scope,
      terminalId: route.terminalId,
      fromOffset,
    });
    if (!current(route, generation)) {
      if (opened.ok) void opened.stream.close();
      return 'stale';
    }
    if (!opened.ok) return opened.error;
    route.stream = opened.stream;
    route.offset = fromOffset;
    route.phase = 'direct';
    route.held.length = 0;
    void read(route, generation, opened.stream);
    return null;
  };

  const final = (error: CanopyErrorPayload | null): boolean =>
    error !== null &&
    error.kind !== 'unavailable' &&
    error.kind !== 'cancelled' &&
    error.kind !== 'permission_denied';

  const recover = async (
    route: Route,
    error: CanopyErrorPayload | null,
  ): Promise<void> => {
    route.phase = 'recovering';
    let generation = route.generation;
    let last = error;
    for (const delayMs of REATTACH_DELAYS_MS) {
      if (final(last)) break;
      await new Promise<void>((resolve) => schedule(resolve, delayMs));
      if (!current(route, generation)) return;
      const ok = await connected(route.terminalId);
      if (!current(route, generation)) return;
      const granted = ok ? await grant(route.terminalId) : null;
      if (!current(route, generation)) {
        releaseLateGrant(route, granted);
        return;
      }
      if (!granted) break;
      route.grant = granted;
      const refused = await open(route, route.offset);
      if (refused === null || refused === 'stale') return;
      generation = route.generation;
      last = refused;
    }
    if (current(route, generation)) await toRelay(route);
  };

  const upgrade = async (route: Route, tookOver: boolean): Promise<void> => {
    upgrading += 1;
    try {
      await moveToStream(route, tookOver);
    } finally {
      upgrading -= 1;
      if (streaming() === 0) closeWhenIdle();
    }
  };

  const moveToStream = async (
    route: Route,
    tookOver: boolean,
  ): Promise<void> => {
    const ok = await connected(route.terminalId);
    if (routes.get(route.terminalId) !== route || route.phase !== 'relay')
      return;
    if (!ok || streaming() >= MAX_WINDOW_TERMINALS) {
      if (tookOver) await toRelay(route);
      return;
    }
    route.phase = 'attaching';
    const generation = route.generation;
    const granted = await grant(route.terminalId);
    if (!current(route, generation)) {
      releaseLateGrant(route, granted);
      return;
    }
    if (!granted) {
      await toRelay(route);
      return;
    }
    route.grant = granted;
    let replay: TerminalAttachResponse;
    try {
      replay = await relay.command('terminal.attach', {
        terminalId: route.terminalId,
      });
    } catch (error) {
      reportClientAppError(error);
      if (current(route, generation)) await toRelay(route);
      return;
    }
    if (!current(route, generation)) return;
    emit({
      projectId: replay.session.projectId,
      worktreeId: replay.session.worktreeId,
      terminalId: route.terminalId,
      data: replay.replay,
      seq: replay.seq,
    });
    const refused = await open(route, replay.seq);
    if (refused !== null && refused !== 'stale') void recover(route, refused);
  };

  const takesOver = (route: Route): boolean => {
    const after = connectAfter.get(route.terminalId);
    return (
      route.phase === 'relay' &&
      (after === undefined || now() >= after) &&
      streaming() < MAX_WINDOW_TERMINALS
    );
  };

  const attach = async (
    route: Route,
    args: CommandMap['terminal.attach']['args'],
  ): Promise<TerminalAttachResponse> => {
    const takeover = takesOver(route);
    const response = await relay.command(
      'terminal.attach',
      takeover ? { ...args, takeover } : args,
    );
    if (route.phase === 'relay') void upgrade(route, takeover);
    else if (route.phase === 'direct' && response.seq < route.offset) {
      const refused = await open(route, response.seq);
      if (refused !== null && refused !== 'stale') void recover(route, refused);
    } else if (route.phase === 'recovering')
      route.offset = Math.min(route.offset, response.seq);
    return response;
  };

  const acquire = (terminalId: string): Route => {
    const existing = routes.get(terminalId);
    if (existing) {
      existing.subscribers += 1;
      return existing;
    }
    const route: Route = {
      terminalId,
      subscribers: 1,
      phase: 'relay',
      grant: null,
      inputDirect: false,
      stream: null,
      generation: 0,
      offset: 0,
      held: [],
    };
    routes.set(terminalId, route);
    return route;
  };

  const releaseRoute = (route: Route): void => {
    route.subscribers -= 1;
    if (route.subscribers > 0 || routes.get(route.terminalId) !== route) return;
    routes.delete(route.terminalId);
    closeStream(route);
    route.held.length = 0;
    route.grant = null;
    handBack(route.terminalId, false);
    if (streaming() === 0) closeWhenIdle();
  };

  const subscribeOutput = (
    handler: (event: TerminalOutputEvent) => void,
    filter?: SubscriptionFilter,
  ): Unsubscribe => {
    const listener: Listener = { handler, filter };
    listeners.add(listener);
    const route =
      filter?.terminalId === undefined ? null : acquire(filter.terminalId);
    const stopRelay = relay.subscribe(
      'terminal.output',
      (event) => {
        const held = routes.get(event.terminalId);
        if (!held || held.phase === 'relay') {
          handler(event);
          return;
        }
        held.held.push(() => handler(event));
        if (held.phase === 'direct') void toRelay(held);
      },
      filter,
    );
    let subscribed = true;
    return (): void => {
      if (!subscribed) return;
      subscribed = false;
      listeners.delete(listener);
      stopRelay();
      if (route) releaseRoute(route);
    };
  };

  const inputs = new Map<string, Promise<unknown>>();
  const queued = <T>(
    terminalId: string,
    call: () => Promise<T>,
  ): Promise<T> => {
    const next = (inputs.get(terminalId) ?? Promise.resolve()).then(call, call);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    inputs.set(terminalId, settled);
    void settled.then(() => {
      if (inputs.get(terminalId) === settled) inputs.delete(terminalId);
    });
    return next;
  };

  const directRights = (
    route: Route | undefined,
    right: 'write' | 'resize',
  ): TerminalWindowRouteResponse | null =>
    route?.phase === 'direct' && route.grant?.rights.includes(right) === true
      ? route.grant
      : null;

  const notApplied = (error: CanopyErrorPayload): boolean =>
    error.kind === 'permission_denied' ||
    (error.kind === 'unavailable' && error.retry.kind === 'same_request');

  const write = (
    args: CommandMap['terminal.write']['args'],
  ): Promise<CommandMap['terminal.write']['result']> => {
    return queued(args.terminalId, async () => {
      let rest = args.data;
      for (;;) {
        const route = routes.get(args.terminalId);
        const target = directRights(route, 'write');
        if (
          route &&
          target &&
          args.idempotencyKey === undefined &&
          target.session.chatId === undefined
        ) {
          const input = headOf(rest, WORKER_TERMINAL_WRITE_MAX_BYTES);
          const reply = await terminalWindow.write(
            {
              scope: target.scope,
              terminalId: args.terminalId,
              input,
              encoding: 'utf8',
            },
            !route.inputDirect,
          );
          if (reply.ok) {
            route.inputDirect = true;
            rest = rest.slice(input.length);
            if (rest === '') return 'written';
            continue;
          }
          if (!notApplied(reply.error)) throw new Error(reply.error.message);
        }
        if (route) route.inputDirect = false;
        const data =
          args.idempotencyKey === undefined
            ? headOf(rest, RELAY_WRITE_MAX_BYTES)
            : rest;
        if (data === args.data) return relay.command('terminal.write', args);
        await relay.command('terminal.write', { ...args, data, settled: true });
        rest = rest.slice(data.length);
        if (rest === '') return 'written';
      }
    });
  };

  const resize = (
    args: CommandMap['terminal.resize']['args'],
  ): Promise<void> => {
    return queued(args.terminalId, async () => {
      const target = directRights(routes.get(args.terminalId), 'resize');
      if (target) {
        const reply = await terminalWindow.resize({
          scope: target.scope,
          terminalId: args.terminalId,
          cols: args.cols,
          rows: args.rows,
        });
        if (reply.ok) return;
      }
      await relay.command('terminal.resize', args);
    });
  };

  const commands: {
    [K in TerminalCommandName]: (
      args: CommandMap[K]['args'],
    ) => Promise<CommandMap[K]['result']>;
  } = {
    'terminal.spawn': (args) => relay.command('terminal.spawn', args),
    'terminal.attach': (args) => {
      const route = routes.get(args.terminalId);
      return route
        ? attach(route, args)
        : relay.command('terminal.attach', args);
    },
    'terminal.write': write,
    'terminal.resize': resize,
    'terminal.kill': (args) => relay.command('terminal.kill', args),
    'terminal.restore': (args) => relay.command('terminal.restore', args),
    'terminal.worktreeState.save': (args) =>
      relay.command('terminal.worktreeState.save', args),
  };

  const subscriptions: {
    [K in TerminalEventName]: (
      handler: (event: DomainEventMap[K]) => void,
      filter?: SubscriptionFilter,
    ) => Unsubscribe;
  } = {
    'terminal.output': subscribeOutput,
    'terminal.exit': (handler, filter) =>
      relay.subscribe('terminal.exit', handler, filter),
    'terminal.running-changed': (handler, filter) =>
      relay.subscribe('terminal.running-changed', handler, filter),
  };

  return {
    query<K extends TerminalQueryName>(
      name: K,
      args: QueryMap[K]['args'],
    ): Promise<QueryMap[K]['result']> {
      return relay.query(name, args);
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
      return subscriptions[name](handler, filter);
    },
  };
}
