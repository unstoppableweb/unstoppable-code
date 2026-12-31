import { wakeLockHolder, type ExecutionWakeLock } from '@canopy/core-runtime';
import type {
  AgentHostSelfCustodyHandler,
  AgentHostSelfCustodyHandlers,
} from '@canopy/core-runtime/node/agent/host-requests';
import type { DaemonTurnCredentials } from './chat-turn-credentials';

const HOLDER_PREFIX = 'daemon-agent:';
const WAKE_LOCK_HOLDERS_MAX = 256;

export interface DaemonHostAnswersOptions {
  readonly wakeLock?: ExecutionWakeLock;
  readonly isPackaged?: boolean;
}

export interface DaemonHostAnswers {
  readonly wakeLock?: ExecutionWakeLock;
  readonly handlers: Pick<
    AgentHostSelfCustodyHandlers,
    'owner.wakeLock.acquire' | 'owner.wakeLock.release' | 'owner.app.isPackaged'
  >;
  close(): void;
}

interface Hold {
  accepted: boolean;
  pending: number;
}

interface WakeLockAnswers {
  request(
    key: string,
    reason: string,
  ): ((accepted: boolean) => void) | undefined;
  acquire(key: string, reason: string): boolean;
  release(key: string): void;
  close(): void;
}

function wakeLockAnswers(wakeLock: ExecutionWakeLock): WakeLockAnswers {
  const held = new Map<string, Hold>();
  let closed = false;
  const locks: WakeLockAnswers = {
    request(key, reason) {
      const holder = `${HOLDER_PREFIX}${key}`;
      const current = held.get(holder);
      if (closed || (!current && held.size >= WAKE_LOCK_HOLDERS_MAX))
        return undefined;
      const hold = current ?? { accepted: false, pending: 0 };
      hold.pending += 1;
      held.set(holder, hold);
      wakeLock.acquire(holder, reason);
      return (accepted: boolean): void => {
        hold.pending -= 1;
        if (accepted) hold.accepted = true;
        if (hold.accepted || hold.pending > 0 || held.get(holder) !== hold)
          return;
        held.delete(holder);
        wakeLock.release(holder);
      };
    },
    acquire(key, reason) {
      const settle = locks.request(key, reason);
      settle?.(true);
      return settle !== undefined;
    },
    release(key) {
      const holder = `${HOLDER_PREFIX}${key}`;
      if (held.delete(holder)) wakeLock.release(holder);
    },
    close() {
      closed = true;
      for (const holder of held.keys()) wakeLock.release(holder);
      held.clear();
    },
  };
  return locks;
}

export function createDaemonHostAnswers({
  wakeLock,
  isPackaged,
}: DaemonHostAnswersOptions): DaemonHostAnswers {
  const locks = wakeLock && wakeLockAnswers(wakeLock);
  const lockHandlers: DaemonHostAnswers['handlers'] = locks
    ? {
        'owner.wakeLock.acquire': ({ key, reason }, signal) => {
          const settle = locks.request(key, reason);
          if (!settle)
            return Promise.resolve({
              status: 'failure',
              message: 'This daemon cannot hold another wake lock.',
            });
          const answer = Promise.resolve({
            status: 'wakeLock.acquired',
          } as const);
          void answer.then(() => settle(!signal.aborted));
          return answer;
        },
        'owner.wakeLock.release': ({ key }) => {
          locks.release(key);
          return Promise.resolve({ status: 'wakeLock.released' });
        },
      }
    : {};
  const packaged: AgentHostSelfCustodyHandler<'owner.app.isPackaged'> | null =
    isPackaged === undefined
      ? null
      : () => Promise.resolve({ status: 'packaged', isPackaged });
  return {
    ...(locks && { wakeLock: locks }),
    handlers: {
      ...lockHandlers,
      ...(packaged && { 'owner.app.isPackaged': packaged }),
    },
    close: () => locks?.close(),
  };
}

export function keepAwakeWhileTurnsRun(
  credentials: DaemonTurnCredentials,
  wakeLock: ExecutionWakeLock | undefined,
): DaemonTurnCredentials {
  if (!wakeLock) return credentials;
  return {
    ...credentials,
    wrap: (worker) =>
      credentials.wrap({
        ...worker,
        async bindTurn(params, attempt, signal, sink) {
          const run = await worker.bindTurn(params, attempt, signal, sink);
          const [key, reason] = wakeLockHolder('chat', params.turnRunId);
          wakeLock.acquire(key, reason);
          void run.result
            .catch(() => undefined)
            .finally(() => wakeLock.release(key));
          return run;
        },
      }),
  };
}
