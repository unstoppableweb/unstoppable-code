import { statSync } from 'node:fs';
import {
  admitChatIngestIdentity,
  ChatStorageIdentity,
  chatIngestStorageMoved,
  type ChatIngestIdentity,
  type ChatStorageIdentityResolver,
} from '@canopy/core-runtime/node/chat/state/services/chat-ingest-identity';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  pauseOpenTurnTimer,
  releaseTurnTimerPause,
} from '@canopy/core-runtime/node/chat/state/lib/settled-turn-timer-guard';
import { chatScopeStorageIdentity } from './chat-host-scope';
import type { ChatTurnRunOutcome } from './chat-host-ports';
import type { DaemonChatTurnFrameRun } from './chat-turn-frame-writer';

type RunSteps = Pick<
  DaemonChatTurnFrameRun,
  'frame' | 'accept' | 'promptMoved' | 'refuse' | 'drain' | 'incomplete'
>;

type Repository = Pick<ChatStateV2Repository, 'transactWith'>;
type PersistedChatMessage = Parameters<typeof pauseOpenTurnTimer>[0][number];
type TimerBlock = Extract<
  PersistedChatMessage['blocks'][number],
  { type: 'turn_timer' }
>;

export function daemonTurnTimerId(turnRunId: string): string {
  return `daemon-turn-timer-${turnRunId}`;
}

const timerOf = (message: PersistedChatMessage): TimerBlock | undefined =>
  message.blocks.find(
    (block): block is TimerBlock => block.type === 'turn_timer',
  );

export function daemonTurnTimerEndMutations(
  messages: readonly PersistedChatMessage[],
  chatId: string,
  turnRunId: string,
  endedAt: number,
  outcome?: ChatTurnRunOutcome,
): {
  type: 'message.upserted';
  chatId: string;
  message: PersistedChatMessage;
}[] {
  const id = daemonTurnTimerId(turnRunId);
  const row = messages.find((message) => message.id === id);
  const block = row && timerOf(row);
  if (!row || !block || block.completedAt !== null) return [];
  const startedAt = block.startedAt ?? endedAt;
  const end = Math.max(endedAt, startedAt);
  const paused = block.pausedAt != null && block.resumedAt == null;
  const pausedMs = Math.min(
    end - startedAt,
    Math.max(0, block.accumulatedPausedDurationMs ?? 0) +
      (paused ? Math.max(0, end - (block.pausedAt ?? end)) : 0),
  );
  const { pauseOwnerIds: _owners, ...rest } = block;
  void _owners;
  const closed: TimerBlock = {
    ...rest,
    completedAt: end,
    ...(outcome && outcome !== 'interrupted' && { outcome }),
    ...(paused && { resumedAt: end }),
    ...((pausedMs > 0 || block.accumulatedPausedDurationMs !== undefined) && {
      accumulatedPausedDurationMs: pausedMs,
    }),
  };
  return [
    {
      type: 'message.upserted',
      chatId,
      message: {
        ...row,
        blocks: row.blocks.map((candidate) =>
          candidate === block ? closed : candidate,
        ),
      },
    },
  ];
}

export const daemonChatStorage: ChatStorageIdentityResolver = {
  resolve: (scope) => {
    const storageDirectory = chatScopeStorageIdentity(scope);
    const { dev, ino } = statSync(storageDirectory, { bigint: true });
    return {
      storage: ChatStorageIdentity.forToken(`${dev}:${ino}`),
      storageDirectory,
    };
  },
};

export interface DaemonChatTurnWaitTimerRun extends RunSteps {
  wait(waitId: string, open: boolean): void;
}

export interface DaemonChatTurnWaitTimer {
  wrap(
    run: RunSteps,
    open: {
      readonly key: {
        readonly projectId: string;
        readonly worktreeId: string;
        readonly chatId: string;
        readonly messageId: string;
      };
      readonly turnRunId: string;
    },
  ): DaemonChatTurnWaitTimerRun;
  wait(turnRunId: string, waitId: string, open: boolean): void;
}

export const DAEMON_CHAT_TURN_WAIT_TIMER_END_MS = 10_000;

const LIVE_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

export function createDaemonChatTurnWaitTimer(options: {
  readonly getRepository: () => Partial<Repository> | undefined;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
  readonly endTimeoutMs?: number;
  readonly storage?: ChatStorageIdentityResolver;
}): DaemonChatTurnWaitTimer {
  const now = options.now ?? Date.now;
  const storage = options.storage ?? daemonChatStorage;
  const report = (error: unknown, context: string): void => {
    try {
      options.onError?.(error, context);
    } catch {}
  };
  const runs = new Map<string, DaemonChatTurnWaitTimerRun>();

  const wrap: DaemonChatTurnWaitTimer['wrap'] = (run, { key, turnRunId }) => {
    const { chatId, messageId } = key;
    const scope = { projectId: key.projectId, worktreeId: key.worktreeId };
    const id = daemonTurnTimerId(turnRunId);
    let phase: 'pending' | 'accepted' | 'over' = 'pending';
    let identity: ChatIngestIdentity | undefined;
    const open = new Map<string, number>();
    let chain: Promise<void> = Promise.resolve();
    let promptMoved: Promise<void> | undefined;

    const write = (
      context: string,
      change: (
        messages: PersistedChatMessage[],
        runtime: Parameters<typeof releaseTurnTimerPause>[1],
      ) => PersistedChatMessage[] | undefined,
    ): void => {
      const admitted = identity;
      if (!admitted) return;
      const commit = (): Promise<unknown> => {
        const repository = options.getRepository();
        if (typeof repository?.transactWith !== 'function')
          return Promise.reject(new Error('The chat host has not started.'));
        if (chatIngestStorageMoved(storage, admitted)) return Promise.resolve();
        return repository.transactWith(
          admitted.scope,
          (current) => {
            if (chatIngestStorageMoved(storage, admitted)) return [];
            const tab = current.tabsFile.tabs.find(
              ({ id: tabId }) => tabId === chatId,
            );
            if (!tab) return [];
            const after = change(tab.messages, current.runtimeByChatId[chatId]);
            if (!after) return [];
            return after.flatMap((message, index) =>
              message === tab.messages[index]
                ? []
                : [{ type: 'message.upserted' as const, chatId, message }],
            );
          },
          { source: 'provider', chatIds: [chatId] },
        );
      };
      let done: Promise<void>;
      try {
        done = (promptMoved ? promptMoved.then(commit, commit) : commit()).then(
          () => undefined,
          (error: unknown) => report(error, context),
        );
      } catch (error) {
        report(error, context);
        done = Promise.resolve();
      }
      chain = Promise.all([chain, done]).then(() => undefined);
    };

    const onRow =
      (
        change: (
          row: PersistedChatMessage[],
          runtime: Parameters<typeof releaseTurnTimerPause>[1],
        ) => PersistedChatMessage[],
      ) =>
      (
        messages: PersistedChatMessage[],
        runtime: Parameters<typeof releaseTurnTimerPause>[1],
      ): PersistedChatMessage[] | undefined => {
        const index = messages.findIndex((message) => message.id === id);
        const row = messages[index];
        if (!row) return undefined;
        const [after] = change([row], runtime);
        if (!after || after === row) return undefined;
        return messages.map((message, at) => (at === index ? after : message));
      };

    const openRow = (startedAt: number): void =>
      write('chat-turn-wait-timer:open', (messages) => {
        const prompt = messages.findIndex(
          (message) => message.id === messageId,
        );
        if (
          prompt < 0 ||
          messages.some((message) => message.id === id) ||
          messages.slice(prompt + 1).some((message) => timerOf(message))
        )
          return undefined;
        return [
          ...messages,
          {
            id,
            role: 'system',
            timestamp: startedAt,
            blocks: [{ type: 'turn_timer', startedAt, completedAt: null }],
          },
        ];
      });
    const hold = (waitId: string, at: number): void =>
      write(
        'chat-turn-wait-timer:pause',
        onRow((row) => pauseOpenTurnTimer(row, at, `${id}:${waitId}`)),
      );
    const release = (waitId: string, at: number): void =>
      write(
        'chat-turn-wait-timer:release',
        onRow((row, runtime) =>
          releaseTurnTimerPause(row, runtime, `${id}:${waitId}`, at),
        ),
      );
    const close = (at: number): void =>
      write('chat-turn-wait-timer:end', (messages, runtime) => {
        if (
          runtime?.activeTurn?.userMessageId === messageId &&
          LIVE_STATUSES.has(runtime.status)
        )
          return undefined;
        const [ended] = daemonTurnTimerEndMutations(
          messages,
          chatId,
          turnRunId,
          at,
        );
        if (!ended) return undefined;
        return messages.map((message) =>
          message.id === id ? ended.message : message,
        );
      });

    const wait = (waitId: string, opened: boolean): void => {
      if (phase === 'over' || open.has(waitId) === opened) return;
      const at = now();
      if (opened) {
        open.set(waitId, at);
        if (phase === 'accepted') hold(waitId, at);
        return;
      }
      open.delete(waitId);
      if (phase === 'accepted') release(waitId, at);
    };
    const guarded = (context: string, work: () => void): void => {
      try {
        work();
      } catch (error) {
        report(error, context);
      }
    };

    const wrapped: DaemonChatTurnWaitTimerRun = {
      frame: (event) => {
        run.frame(event);
        if (event.turnRunId !== turnRunId) return;
        if (event.kind === 'wait_opened')
          guarded('chat-turn-wait-timer:wait', () => wait(event.waitId, true));
        else if (event.kind === 'wait_resolved')
          guarded('chat-turn-wait-timer:wait', () => wait(event.waitId, false));
      },
      accept: () => {
        const first = phase === 'pending';
        if (first) phase = 'accepted';
        run.accept();
        if (first) {
          promptMoved = run.promptMoved?.();
          guarded('chat-turn-wait-timer:identity', () => {
            identity = admitChatIngestIdentity(storage, scope, chatId);
          });
          guarded('chat-turn-wait-timer:open', () => openRow(now()));
          for (const [waitId, at] of open)
            guarded('chat-turn-wait-timer:pause', () => hold(waitId, at));
        }
      },
      refuse: () => {
        run.refuse();
        if (phase === 'pending') {
          phase = 'over';
          open.clear();
          runs.delete(turnRunId);
        }
      },
      wait: (waitId, opened) =>
        guarded('chat-turn-wait-timer:wait', () => wait(waitId, opened)),
      incomplete: () => run.incomplete(),
      drain: (outcome, endStoredByCaller) => {
        const draining = run.drain(outcome, endStoredByCaller);
        const accepted = phase === 'accepted';
        phase = 'over';
        runs.delete(turnRunId);
        open.clear();
        if (!accepted || !identity) return draining;
        return (draining ?? Promise.resolve())
          .catch(() => undefined)
          .then(async () => {
            guarded('chat-turn-wait-timer:end', () => close(now()));
            let timer: ReturnType<typeof setTimeout> | undefined;
            const expired = new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                report(
                  new Error('The run end timed out writing its timer.'),
                  'chat-turn-wait-timer:end-timeout',
                );
                resolve();
              }, options.endTimeoutMs ?? DAEMON_CHAT_TURN_WAIT_TIMER_END_MS);
              timer.unref?.();
            });
            await Promise.race([chain, expired]).finally(() =>
              clearTimeout(timer),
            );
          });
      },
    };
    runs.set(turnRunId, wrapped);
    return wrapped;
  };

  return {
    wrap,
    wait: (turnRunId, waitId, open) => runs.get(turnRunId)?.wait(waitId, open),
  };
}
