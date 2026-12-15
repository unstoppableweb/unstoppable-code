import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CORE_CURSOR_CONNECTION_ERROR_CODES,
  CORE_CURSOR_CONNECTION_INSTRUCTION_DEFINITIONS,
  CORE_CURSOR_CONNECTION_QUERY_DEFINITIONS,
  type CoreCursorConnectionErrorCode,
  type CoreCursorConnectionStatus,
  type CoreCursorSetupReserveResult,
} from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';

/*
 * CAN-9909 (RC-10 / CAN-3745): core-daemon serves `core.cursor.connection.*`
 * and is the single writer of `cursorEnabled` plus Cursor setup admission.
 * Generic and owner preference saves refuse any change to `cursorEnabled`.
 * Electron main keeps runtime installation, CLI sign-in, account reads,
 * account changes, and model discovery until a production split agent worker
 * owns provider runtime operations.
 */

/** The document reads and saves the Cursor connection module uses. */
export interface DaemonCursorPreferences {
  read(): Promise<PreferencesData>;
  update(
    updater: (latest: PreferencesData) => Promise<Partial<PreferencesData>>,
  ): Promise<PreferencesData>;
}

export interface DaemonCursorConnectionOptions {
  readonly preferences: DaemonCursorPreferences;
  /**
   * Maximum time a reserved setup may remain active before automatic release,
   * so a crashed or lost caller cannot wedge admission permanently.
   */
  readonly reservationTimeoutMs?: number;
  /**
   * Client-level write admission, as client preference saves get: while the
   * daemon holds client writes (startup, a deferred owner flip), every
   * Cursor write is refused before any slot is claimed or byte is written.
   */
  readonly writes?: { admit(writer: 'host' | 'client'): void };
}

export interface DaemonCursorConnection {
  readonly module: RuntimeModule;
  /** Stops admission and waits for any in-flight preference write to settle. */
  shutdown(): Promise<void>;
}

/** Longer than runtime download/install plus the five-minute sign-in timeout. */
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
      kind: 'disconnect';
      inFlight: Promise<void>;
    };

export function createDaemonCursorConnection(
  options: DaemonCursorConnectionOptions,
): DaemonCursorConnection {
  const reservationTimeoutMs =
    options.reservationTimeoutMs ?? DEFAULT_RESERVATION_TIMEOUT_MS;
  let slot: ActiveSlot | undefined;
  let shuttingDown = false;
  /**
   * The setup whose `enable` was the last committed transition. Main cancels
   * a setup whenever it did not see enable confirmed, so a cancel naming this
   * setup rolls `cursorEnabled` back. Any later reserve or disconnect clears
   * it, so a stale cancel never touches a newer transition.
   */
  let lastEnabledSetupId: string | undefined;
  // Bounded FIFO set so a cancel overtaking `setup.reserve` is remembered
  // without unbounded memory growth.
  const cancelled = new Set<string>();

  /** Throws the held-writes refusal unless client writes are admitted. */
  const admitClientWrite = (): void => {
    options.writes?.admit('client');
  };

  const rememberCancelled = (setupId: string): void => {
    if (cancelled.has(setupId)) return;
    if (cancelled.size >= MAX_CANCELLED_IDS) {
      const oldest = cancelled.values().next().value;
      if (oldest !== undefined) cancelled.delete(oldest);
    }
    cancelled.add(setupId);
  };

  const clearTimer = (active: ActiveSlot): void => {
    if (active.kind === 'setup' && active.timer !== undefined) {
      clearTimeout(active.timer);
      active.timer = undefined;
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

  const readStatus = async (): Promise<CoreCursorConnectionStatus> => {
    const preferences = await options.preferences.read();
    return {
      enabled: preferences.cursorEnabled === true,
      setupActive: slot !== undefined,
    };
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
      throw cursorRefusal(
        'core.cursor.connection.busy',
        slot.kind === 'disconnect'
          ? 'Cursor is disconnecting. Try again.'
          : 'Cursor setup is already running.',
      );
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
        // Cancel raced while the preference write was committing: roll back so
        // a cancelled setup never leaves `cursorEnabled: true`.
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

  /** Rolls back the enable `setupId` committed, as a disconnect would. */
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

  const disconnect = async (): Promise<CoreCursorConnectionStatus> => {
    assertAccepting();
    if (slot !== undefined) {
      throw cursorRefusal(
        'core.cursor.connection.busy',
        slot.kind === 'disconnect'
          ? 'Cursor is already disconnecting.'
          : 'Cursor setup is already running.',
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
    const active = slot;
    if (active === undefined) return;
    clearTimer(active);
    if (active.kind === 'setup') {
      rememberCancelled(active.setupId);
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
        'core.cursor.connection.status.get': () => run(readStatus),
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
