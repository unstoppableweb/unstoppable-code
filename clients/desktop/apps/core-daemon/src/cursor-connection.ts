import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CORE_CURSOR_CONNECTION_ERROR_CODES,
  CORE_CURSOR_CONNECTION_INSTRUCTION_DEFINITIONS,
  CORE_CURSOR_CONNECTION_QUERY_DEFINITIONS,
  type CoreCursorAccountChangeReserveResult,
  type CoreCursorAccountResult,
  type CoreCursorConnectionErrorCode,
  type CoreCursorConnectionStatus,
  type CoreCursorRuntimeStatus,
  type CoreCursorSetupReserveResult,
} from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import {
  inspectCursorRuntimeInstalled,
  probeCursorAccount,
  type CursorRuntimeInstallInspection,
} from './cursor-runtime-probe';
import {
  createDaemonEgressPolicy,
  type DaemonEgressPolicy,
} from './egress-policy';

export interface DaemonCursorPreferences {
  read(): Promise<PreferencesData>;
  update(
    updater: (latest: PreferencesData) => Promise<Partial<PreferencesData>>,
  ): Promise<PreferencesData>;
}

export interface DaemonCursorConnectionOptions {
  readonly preferences: DaemonCursorPreferences;
  readonly dataRoot?: string;
  readonly os?: PlatformOperatingSystem;
  readonly arch?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly egressPolicy?: DaemonEgressPolicy;
  readonly inspectRuntime?: () => Promise<CursorRuntimeInstallInspection>;
  readonly probeAccount?: (
    signal: AbortSignal,
  ) => Promise<{ readonly email: string } | null>;
  readonly reservationTimeoutMs?: number;
  readonly writes?: { admit(writer: 'host' | 'client'): void };
}

export interface DaemonCursorConnection {
  readonly module: RuntimeModule;
  shutdown(): Promise<void>;
}

const DEFAULT_RESERVATION_TIMEOUT_MS = 10 * 60_000;
const MAX_CANCELLED_IDS = 256;
const MAX_MESSAGE = 4_096;
const ERROR_CODES: ReadonlySet<string> = new Set(
  CORE_CURSOR_CONNECTION_ERROR_CODES,
);

function boundedMessage(error: unknown): string {
  const message =
    error instanceof Error && error.message.trim().length > 0
      ? error.message
      : 'Cursor could not complete the request.';
  return message.length > MAX_MESSAGE ? message.slice(0, MAX_MESSAGE) : message;
}

function cursorRefusal(
  code: CoreCursorConnectionErrorCode,
  message: string,
  kind: 'failed_precondition' | 'unavailable' = 'failed_precondition',
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    code,
    message,
    retry: { kind: 'never' },
  });
}

function toOperationError(error: unknown): CanopyOperationError {
  if (
    error instanceof CanopyOperationError &&
    error.payload.code !== undefined &&
    ERROR_CODES.has(error.payload.code)
  ) {
    return error;
  }
  return new CanopyOperationError(
    {
      kind:
        error instanceof CanopyOperationError
          ? error.payload.kind
          : 'failed_precondition',
      code: 'core.cursor.connection.failed',
      message:
        error instanceof CanopyOperationError
          ? error.payload.message.slice(0, MAX_MESSAGE)
          : boundedMessage(error),
      retry: { kind: 'never' },
    },
    error,
  );
}

type ActiveSlot =
  | {
      kind: 'setup';
      setupId: string;
      phase: 'reserving' | 'reserved' | 'enabling';
      timer?: ReturnType<typeof setTimeout>;
      inFlight?: Promise<void>;
    }
  | {
      kind: 'accountChange';
      changeId: string;
      phase: 'reserving' | 'reserved';
      timer?: ReturnType<typeof setTimeout>;
      inFlight?: Promise<void>;
    }
  | {
      kind: 'disconnect';
      inFlight: Promise<void>;
    };

export function createDaemonCursorConnection(
  options: DaemonCursorConnectionOptions,
): DaemonCursorConnection {
  const reservationTimeoutMs =
    options.reservationTimeoutMs ?? DEFAULT_RESERVATION_TIMEOUT_MS;
  const egressPolicy = options.egressPolicy ?? createDaemonEgressPolicy();
  let slot: ActiveSlot | undefined;
  let shuttingDown = false;
  let lastEnabledSetupId: string | undefined;
  const cancelled = new Set<string>();
  const releasedAccountChanges = new Set<string>();
  const accountProbes = new Set<{
    controller: AbortController;
    done: Promise<unknown>;
  }>();

  const drainAccountProbes = async (): Promise<void> => {
    while (accountProbes.size > 0) {
      const draining = Array.from(accountProbes);
      for (const probe of draining) probe.controller.abort();
      await Promise.allSettled(
        draining.map((probe) => probe.done.catch(() => undefined)),
      );
    }
  };

  const admitClientWrite = (): void => {
    options.writes?.admit('client');
  };

  const rememberBounded = (set: Set<string>, id: string): void => {
    if (set.has(id)) return;
    if (set.size >= MAX_CANCELLED_IDS) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(id);
  };

  const rememberCancelled = (setupId: string): void => {
    rememberBounded(cancelled, setupId);
  };

  const rememberReleasedAccountChange = (changeId: string): void => {
    rememberBounded(releasedAccountChanges, changeId);
  };

  const clearTimer = (active: ActiveSlot): void => {
    if (
      (active.kind === 'setup' || active.kind === 'accountChange') &&
      active.timer !== undefined
    ) {
      clearTimeout(active.timer);
      active.timer = undefined;
    }
  };

  const busyMessageFor = (active: ActiveSlot): string => {
    switch (active.kind) {
      case 'disconnect':
        return 'Cursor is disconnecting. Try again.';
      case 'accountChange':
        return 'Cursor account change is already running.';
      case 'setup':
        return 'Cursor setup is already running.';
    }
  };

  const run = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw toOperationError(error);
    }
  };

  const assertAccepting = (): void => {
    if (shuttingDown) {
      throw cursorRefusal(
        'core.cursor.connection.failed',
        'Cursor connection service is stopping.',
        'unavailable',
      );
    }
  };

  const inspectRuntime = async (): Promise<CursorRuntimeInstallInspection> => {
    if (options.inspectRuntime) return options.inspectRuntime();
    if (!options.dataRoot || !options.os) {
      throw cursorRefusal(
        'core.cursor.connection.failed',
        'Cursor runtime inspection is not configured on this daemon.',
      );
    }
    return inspectCursorRuntimeInstalled({
      dataRoot: options.dataRoot,
      os: options.os,
      arch: options.arch ?? process.arch,
    });
  };

  const runAccountProbe = async (
    signal: AbortSignal,
  ): Promise<{ readonly email: string } | null> => {
    if (options.probeAccount) return options.probeAccount(signal);
    if (!options.dataRoot || !options.os) {
      throw cursorRefusal(
        'core.cursor.connection.failed',
        'Cursor account probe is not configured on this daemon.',
      );
    }
    return probeCursorAccount({
      dataRoot: options.dataRoot,
      os: options.os,
      arch: options.arch ?? process.arch,
      environment: options.environment ?? {},
      egressPolicy,
      signal,
    });
  };

  const readRuntimeStatus = async (): Promise<CoreCursorRuntimeStatus> => {
    const [preferences, runtime] = await Promise.all([
      options.preferences.read(),
      inspectRuntime(),
    ]);
    const supported = runtime.supported;
    const installed = supported && runtime.installed;
    const enabled = preferences.cursorEnabled === true;
    return {
      supported,
      installed,
      enabled,
      setupActive: slot !== undefined,
      version: runtime.version,
      phase: enabled && installed ? 'connected' : 'idle',
      ...(runtime.archiveBytes !== undefined
        ? { archiveBytes: runtime.archiveBytes }
        : {}),
    };
  };

  const readAccount = async (
    context: CanopyHandlerContext,
  ): Promise<CoreCursorAccountResult> => {
    assertAccepting();
    if (slot !== undefined) {
      throw cursorRefusal('core.cursor.connection.busy', busyMessageFor(slot));
    }
    if (context.signal.aborted) {
      throw new CanopyOperationError({
        kind: 'cancelled',
        message: 'Cursor account read was cancelled.',
        retry: { kind: 'never' },
      });
    }
    const controller = new AbortController();
    const onCallerAbort = (): void => controller.abort();
    context.signal.addEventListener('abort', onCallerAbort, { once: true });
    const done = runAccountProbe(controller.signal);
    const probe = { controller, done };
    accountProbes.add(probe);
    try {
      const account = await done;
      return { account: account ? { email: account.email } : null };
    } catch (error) {
      if (context.signal.aborted) {
        throw new CanopyOperationError({
          kind: 'cancelled',
          message: 'Cursor account read was cancelled.',
          retry: { kind: 'never' },
        });
      }
      throw error;
    } finally {
      accountProbes.delete(probe);
      context.signal.removeEventListener('abort', onCallerAbort);
    }
  };

  const reserveSetup = async (
    setupId: string,
  ): Promise<CoreCursorSetupReserveResult> => {
    assertAccepting();
    if (cancelled.has(setupId)) {
      throw cursorRefusal(
        'core.cursor.connection.cancelled',
        'Cursor setup was cancelled.',
      );
    }
    if (slot !== undefined) {
      throw cursorRefusal('core.cursor.connection.busy', busyMessageFor(slot));
    }
    admitClientWrite();
    let settleFlight!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      settleFlight = resolve;
    });
    const current: ActiveSlot = {
      kind: 'setup',
      setupId,
      phase: 'reserving',
      inFlight,
    };
    slot = current;
    try {
      await drainAccountProbes();
      await options.preferences.update(() => {
        if (cancelled.has(setupId) || shuttingDown) {
          throw cursorRefusal(
            'core.cursor.connection.cancelled',
            'Cursor setup was cancelled.',
          );
        }
        return Promise.resolve({ cursorEnabled: false });
      });
      if (cancelled.has(setupId) || shuttingDown || slot !== current) {
        if (slot === current) slot = undefined;
        throw cursorRefusal(
          'core.cursor.connection.cancelled',
          'Cursor setup was cancelled.',
        );
      }
      lastEnabledSetupId = undefined;
      current.phase = 'reserved';
      current.timer = setTimeout(() => {
        if (slot === current && current.phase === 'reserved') {
          slot = undefined;
        }
      }, reservationTimeoutMs);
      current.timer.unref?.();
      return { setupId, enabled: false, setupActive: true };
    } catch (error) {
      clearTimer(current);
      if (slot === current) slot = undefined;
      throw error;
    } finally {
      current.inFlight = undefined;
      settleFlight();
    }
  };

  const enableSetup = async (
    setupId: string,
  ): Promise<CoreCursorConnectionStatus> => {
    assertAccepting();
    if (cancelled.has(setupId)) {
      throw cursorRefusal(
        'core.cursor.connection.cancelled',
        'Cursor setup was cancelled.',
      );
    }
    if (
      slot === undefined ||
      slot.kind !== 'setup' ||
      slot.setupId !== setupId
    ) {
      throw cursorRefusal(
        'core.cursor.connection.notReserved',
        'Cursor setup is no longer active. Try connecting again.',
      );
    }
    if (slot.phase !== 'reserved') {
      throw cursorRefusal(
        'core.cursor.connection.busy',
        'Cursor setup is already finishing.',
      );
    }
    admitClientWrite();
    const current = slot;
    clearTimer(current);
    let settleFlight!: () => void;
    current.inFlight = new Promise<void>((resolve) => {
      settleFlight = resolve;
    });
    current.phase = 'enabling';
    try {
      await options.preferences.update(() => {
        if (cancelled.has(setupId) || shuttingDown) {
          throw cursorRefusal(
            'core.cursor.connection.cancelled',
            'Cursor setup was cancelled.',
          );
        }
        return Promise.resolve({ cursorEnabled: true });
      });
      if (cancelled.has(setupId) || shuttingDown) {
        await options.preferences.update(() =>
          Promise.resolve({ cursorEnabled: false }),
        );
        throw cursorRefusal(
          'core.cursor.connection.cancelled',
          'Cursor setup was cancelled.',
        );
      }
      lastEnabledSetupId = setupId;
      if (slot === current) slot = undefined;
      return { enabled: true, setupActive: false };
    } finally {
      clearTimer(current);
      if (slot === current) slot = undefined;
      current.inFlight = undefined;
      settleFlight();
    }
  };

  const rollBackEnabled = async (setupId: string): Promise<void> => {
    admitClientWrite();
    let settleFlight!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      settleFlight = resolve;
    });
    const current: ActiveSlot = { kind: 'disconnect', inFlight };
    slot = current;
    try {
      await options.preferences.update(() =>
        Promise.resolve({ cursorEnabled: false }),
      );
      if (lastEnabledSetupId === setupId) lastEnabledSetupId = undefined;
    } finally {
      if (slot === current) slot = undefined;
      settleFlight();
    }
  };

  const cancelSetup = async (setupId: string): Promise<void> => {
    rememberCancelled(setupId);
    const active = slot;
    if (active === undefined && lastEnabledSetupId === setupId) {
      await rollBackEnabled(setupId);
      return;
    }
    if (active?.kind !== 'setup' || active.setupId !== setupId) return;
    clearTimer(active);
    if (active.inFlight !== undefined) {
      await active.inFlight;
    }
    if (slot === active) {
      slot = undefined;
    }
  };

  const reserveAccountChange = async (
    changeId: string,
  ): Promise<CoreCursorAccountChangeReserveResult> => {
    assertAccepting();
    if (releasedAccountChanges.has(changeId)) {
      throw cursorRefusal(
        'core.cursor.connection.cancelled',
        'Cursor account change was cancelled.',
      );
    }
    if (slot !== undefined) {
      throw cursorRefusal('core.cursor.connection.busy', busyMessageFor(slot));
    }
    let settleFlight!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      settleFlight = resolve;
    });
    const current: ActiveSlot = {
      kind: 'accountChange',
      changeId,
      phase: 'reserving',
      inFlight,
    };
    slot = current;
    try {
      await drainAccountProbes();
      if (
        releasedAccountChanges.has(changeId) ||
        shuttingDown ||
        slot !== current
      ) {
        if (slot === current) slot = undefined;
        throw cursorRefusal(
          'core.cursor.connection.cancelled',
          'Cursor account change was cancelled.',
        );
      }
      current.phase = 'reserved';
      current.timer = setTimeout(() => {
        if (slot === current && current.phase === 'reserved') {
          slot = undefined;
        }
      }, reservationTimeoutMs);
      current.timer.unref?.();
      return { changeId, setupActive: true };
    } catch (error) {
      clearTimer(current);
      if (slot === current) slot = undefined;
      throw error;
    } finally {
      current.inFlight = undefined;
      settleFlight();
    }
  };

  const releaseAccountChange = async (changeId: string): Promise<void> => {
    rememberReleasedAccountChange(changeId);
    const active = slot;
    if (active?.kind !== 'accountChange' || active.changeId !== changeId) {
      return;
    }
    clearTimer(active);
    if (active.inFlight !== undefined) {
      await active.inFlight;
    }
    if (slot === active) {
      slot = undefined;
    }
  };

  const disconnect = async (): Promise<CoreCursorConnectionStatus> => {
    assertAccepting();
    if (slot !== undefined) {
      throw cursorRefusal(
        'core.cursor.connection.busy',
        slot.kind === 'disconnect'
          ? 'Cursor is already disconnecting.'
          : busyMessageFor(slot),
      );
    }
    admitClientWrite();
    let settleFlight!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      settleFlight = resolve;
    });
    const current: ActiveSlot = { kind: 'disconnect', inFlight };
    slot = current;
    try {
      await drainAccountProbes();
      await options.preferences.update(() =>
        Promise.resolve({ cursorEnabled: false }),
      );
      lastEnabledSetupId = undefined;
      return { enabled: false, setupActive: false };
    } finally {
      if (slot === current) slot = undefined;
      settleFlight();
    }
  };

  const shutdown = async (): Promise<void> => {
    shuttingDown = true;
    await drainAccountProbes();
    const active = slot;
    if (active === undefined) return;
    clearTimer(active);
    if (active.kind === 'setup') {
      rememberCancelled(active.setupId);
    } else if (active.kind === 'accountChange') {
      rememberReleasedAccountChange(active.changeId);
    }
    if (active.inFlight !== undefined) {
      await active.inFlight;
    }
    if (slot === active) {
      slot = undefined;
    }
  };

  const module = defineRuntimeModule({
    name: 'core.cursor.connection',
    plane: 'core',
    services: [
      {
        name: 'core.cursor.connection',
        plane: 'core',
        stop: {
          4: shutdown,
        },
      },
    ],
    definitions: {
      queries: CORE_CURSOR_CONNECTION_QUERY_DEFINITIONS,
      instructions: CORE_CURSOR_CONNECTION_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.cursor.connection.runtimeStatus.get': () =>
          run(readRuntimeStatus),
        'core.cursor.connection.account.get': (_params, context) =>
          run(() => readAccount(context)),
      },
      instructions: {
        'core.cursor.connection.setup.reserve': (params) =>
          run(() => reserveSetup(params.setupId)),
        'core.cursor.connection.enable': (params) =>
          run(() => enableSetup(params.setupId)),
        'core.cursor.connection.cancel': (params) =>
          run(async () => {
            await cancelSetup(params.setupId);
            return {};
          }),
        'core.cursor.connection.accountChange.reserve': (params) =>
          run(() => reserveAccountChange(params.changeId)),
        'core.cursor.connection.accountChange.release': (params) =>
          run(async () => {
            await releaseAccountChange(params.changeId);
            return {};
          }),
        'core.cursor.connection.disconnect': () => run(disconnect),
      },
      streams: {},
    },
  });

  return {
    module,
    shutdown,
  };
}
