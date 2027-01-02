import {
  admitChatIngestIdentity,
  chatIngestStorageMoved,
  type ChatIngestIdentity,
  type ChatStorageIdentityResolver,
} from '@canopy/core-runtime/node/chat/state/services/chat-ingest-identity';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { DaemonChatTurnFrameRun } from './chat-turn-frame-writer';

type RunSteps = Pick<
  DaemonChatTurnFrameRun,
  'frame' | 'accept' | 'refuse' | 'drain' | 'incomplete'
>;
import { daemonChatStorage } from './chat-turn-wait-timer';

type Repository = Pick<ChatStateV2Repository, 'transactWith'>;

export interface DaemonChatTurnWaitStatusRun extends RunSteps {
  wait(waitId: string, open: boolean): void;
}

export interface DaemonChatTurnWaitStatus {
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
      readonly onWaiting?: (waiting: boolean) => void;
    },
  ): DaemonChatTurnWaitStatusRun;
  wait(turnRunId: string, waitId: string, open: boolean): void;
}

export function createDaemonChatTurnWaitStatus(options: {
  readonly getRepository: () => Partial<Repository> | undefined;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
  readonly storage?: ChatStorageIdentityResolver;
}): DaemonChatTurnWaitStatus {
  const now = options.now ?? Date.now;
  const storage = options.storage ?? daemonChatStorage;
  const report = (error: unknown, context: string): void => {
    try {
      options.onError?.(error, context);
    } catch {}
  };
  const runs = new Map<string, DaemonChatTurnWaitStatusRun>();

  const wrap: DaemonChatTurnWaitStatus['wrap'] = (
    run,
    { key, turnRunId, onWaiting },
  ) => {
    const { chatId, messageId } = key;
    const scope = { projectId: key.projectId, worktreeId: key.worktreeId };
    let phase: 'pending' | 'accepted' | 'refused' = 'pending';
    let identity: ChatIngestIdentity | undefined;
    let ended = false;
    const open = new Set<string>();
    let chain: Promise<void> = Promise.resolve();

    const tell = (waiting: boolean): void => {
      try {
        onWaiting?.(waiting);
      } catch (error) {
        report(error, 'chat-turn-wait-status:receipt');
      }
    };
    const show = (waiting: boolean): void => {
      const at = now();
      tell(waiting);
      const admitted = identity;
      if (!admitted) return;
      chain = chain
        .then(async () => {
          const repository = options.getRepository();
          if (typeof repository?.transactWith !== 'function')
            throw new Error('The chat host has not started.');
          if (chatIngestStorageMoved(storage, admitted)) return;
          await repository.transactWith(
            admitted.scope,
            (current) => {
              const runtime = current.runtimeByChatId[chatId];
              if (
                chatIngestStorageMoved(storage, admitted) ||
                runtime?.activeTurn?.userMessageId !== messageId ||
                (waiting
                  ? runtime.status !== 'streaming' &&
                    runtime.status !== 'starting'
                  : runtime.status !== 'awaiting_input')
              )
                return [];
              return [
                {
                  type: 'runtime.patched' as const,
                  chatId,
                  runtime: {
                    ...runtime,
                    status: waiting ? 'awaiting_input' : 'streaming',
                    lastActivityAt: at,
                  },
                },
              ];
            },
            { source: 'provider', chatIds: [chatId] },
          );
        })
        .catch((error: unknown) =>
          report(error, 'chat-turn-wait-status:write'),
        );
    };

    const wait = (waitId: string, opened: boolean): void => {
      if (opened) {
        if (ended || phase === 'refused' || open.has(waitId)) return;
        open.add(waitId);
        if (open.size === 1 && phase === 'accepted') show(true);
        return;
      }
      if (!open.delete(waitId)) return;
      if (open.size === 0 && phase === 'accepted') show(false);
      if (open.size === 0 && ended) runs.delete(turnRunId);
    };
    const guarded = (work: () => void): void => {
      try {
        work();
      } catch (error) {
        report(error, 'chat-turn-wait-status:wait');
      }
    };

    const wrapped: DaemonChatTurnWaitStatusRun = {
      frame: (event) => {
        run.frame(event);
        if (event.turnRunId !== turnRunId) return;
        if (event.kind === 'wait_opened')
          guarded(() => wait(event.waitId, true));
        else if (event.kind === 'wait_resolved')
          guarded(() => wait(event.waitId, false));
      },
      accept: () => {
        run.accept();
        if (phase !== 'pending') return;
        phase = 'accepted';
        guarded(() => {
          identity = admitChatIngestIdentity(storage, scope, chatId);
        });
        if (open.size > 0 && !ended) guarded(() => show(true));
      },
      refuse: () => {
        run.refuse();
        if (phase !== 'pending') return;
        phase = 'refused';
        open.clear();
        runs.delete(turnRunId);
      },
      wait: (waitId, opened) => guarded(() => wait(waitId, opened)),
      drain: (outcome, endStoredByCaller) => {
        ended = true;
        if (open.size === 0 || phase !== 'accepted') runs.delete(turnRunId);
        if (open.size > 0 && phase === 'accepted') tell(false);
        return run.drain(outcome, endStoredByCaller);
      },
      incomplete: () => run.incomplete(),
    };
    runs.set(turnRunId, wrapped);
    return wrapped;
  };

  return {
    wrap,
    wait: (turnRunId, waitId, open) => runs.get(turnRunId)?.wait(waitId, open),
  };
}
