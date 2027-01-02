import { registerExternalChatWork } from '@canopy/core-runtime/node/agent/session-events/external-chat-work';
import { registerDaemonChatCommitStep } from '../canopy-runtime/daemon-chat-commits';
import { hasAnyDaemonChatTurn } from '../canopy-runtime/daemon-chat-work';
import { logMainProcessWarn } from '../lib/main-process-logging';

const IDLE_RECHECK_MS = 1_000;
const IDLE_STANDS_MS = 3_000;
const ASKED_RECENTLY_MS = 10_000;
const BUSY_RECHECK_MS = 5_000;
const MAX_RECHECK_MS = 60_000;

export interface DaemonChatTurnGateOptions {
  readonly restartWaits: () => boolean;
  readonly onIdle: () => void;
  readonly hasTurn?: () => Promise<boolean>;
  readonly now?: () => number;
}

export interface DaemonChatTurnGate {
  holds(): boolean;
  committed(): void;
}

export function createDaemonChatTurnGate(
  options: DaemonChatTurnGateOptions,
): DaemonChatTurnGate {
  const hasTurn = options.hasTurn ?? hasAnyDaemonChatTurn;
  const now = options.now ?? Date.now;
  let idleAt: number | undefined;
  let lastReadMs = 0;
  let askedAt = 0;
  let held = false;
  let reading = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryMs = BUSY_RECHECK_MS;
  let commitsSinceRead = 0;

  const readIn = (delayMs: number): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void read();
    }, delayMs);
    timer.unref?.();
  };
  const read = async (): Promise<void> => {
    if (reading) return;
    if (!options.restartWaits()) {
      idleAt = undefined;
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    reading = true;
    const startedAt = now();
    commitsSinceRead = 0;
    let idle = false;
    try {
      idle = !(await hasTurn());
      retryMs = BUSY_RECHECK_MS;
    } catch (error) {
      if (retryMs === BUSY_RECHECK_MS)
        logMainProcessWarn(
          'The update waits: the background service could not say whether a chat is running.',
          error,
        );
      retryMs = Math.min(retryMs * 2, MAX_RECHECK_MS);
    }
    reading = false;
    lastReadMs = now() - startedAt;
    idle &&= commitsSinceRead === 0;
    idleAt = idle ? startedAt : undefined;
    if (!idle) {
      readIn(retryMs);
      return;
    }
    if (held) {
      held = false;
      options.onIdle();
    }
    if (now() - askedAt < ASKED_RECENTLY_MS) readIn(IDLE_RECHECK_MS);
    else idleAt = undefined;
  };

  return {
    holds: (): boolean => {
      if (!options.restartWaits()) return false;
      askedAt = now();
      if (
        idleAt !== undefined &&
        askedAt - idleAt <= IDLE_STANDS_MS + 2 * lastReadMs
      )
        return false;
      held = true;
      void read();
      return true;
    },
    committed: (): void => {
      commitsSinceRead += 1;
      idleAt = undefined;
    },
  };
}

let installed = false;

export function installDaemonChatTurnGate(
  options: Pick<DaemonChatTurnGateOptions, 'restartWaits' | 'onIdle'>,
): void {
  if (installed) return;
  installed = true;
  const gate = createDaemonChatTurnGate(options);
  registerExternalChatWork(() => gate.holds());
  registerDaemonChatCommitStep({
    name: 'restart when idle',
    onCommit: () => gate.committed(),
  });
}
