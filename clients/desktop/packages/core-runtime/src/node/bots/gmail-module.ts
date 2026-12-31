import { randomUUID } from 'node:crypto';
import {
  BOT_GMAIL_INSTRUCTION_DEFINITIONS,
  BOT_GMAIL_QUERY_DEFINITIONS,
  type BotGmailAnswer,
  type BotGmailCommand,
  type BotGmailResult,
  type BotGmailTask,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import {
  createGmailPoller,
  type GmailPoller,
  type GmailPollerDeps,
} from './gmail-poller';

interface Pending {
  id: string;
  kind: BotGmailTask['kind'];
  finish: (value: BotGmailAnswer) => void;
}

// Only the initiating peer receives a page request or a delivery batch.
// Each answer consumes one random ticket before continuing the same poll.
// Concurrent callers join completion and see only its closed status.
type GmailOptions = Omit<GmailPollerDeps, 'host' | 'rearm'> & {
  refresh: () => Promise<boolean>;
};

export function createGmailCoordinator(options: GmailOptions): {
  advance: (command: BotGmailCommand) => Promise<BotGmailResult>;
  poller: GmailPoller;
} {
  let abandoned = false;
  let pending: Pending | undefined;
  let publish: (result: BotGmailResult) => void;
  let fail: (reason: unknown) => void;
  function response(): Promise<BotGmailResult> {
    return new Promise((resolve, reject) => {
      publish = resolve;
      fail = reject;
    });
  }
  let running: Promise<BotGmailResult> | undefined;
  let intervalMs: number | undefined;
  const host = (
    task: BotGmailTask,
    signal: AbortSignal,
  ): Promise<BotGmailAnswer> => {
    if (abandoned || signal.aborted || pending)
      return Promise.resolve({ kind: 'failed' });
    const id = randomUUID();
    return new Promise((resolve) => {
      const finish = (answer: BotGmailAnswer): void => {
        if (pending?.id !== id) return;
        pending = undefined;
        signal.removeEventListener('abort', cancel);
        clearTimeout(timer);
        resolve(answer);
      };
      const cancel = (): void => {
        abandoned = true;
        finish({ kind: 'failed' });
      };
      const timer = setTimeout(cancel, task.kind === 'read' ? 105_000 : 60_000);
      timer.unref();
      signal.addEventListener('abort', cancel, { once: true });
      pending = { id, finish, kind: task.kind };
      publish({ kind: 'host', id, task });
    });
  };
  const poller = createGmailPoller({
    ...options,
    host,
    rearm: (ms) => {
      intervalMs = ms;
    },
  });
  async function run(tick: boolean): Promise<BotGmailResult> {
    if (tick) {
      await poller.pollGmailTriggers();
      intervalMs = poller.interval();
    }
    const status = tick
      ? await poller.readGmailTriggerStatus()
      : await poller.checkGmailTriggersNow();
    return { kind: 'done', status, intervalMs };
  }
  async function advance(command: BotGmailCommand): Promise<BotGmailResult> {
    await options.refresh();
    if (command.kind === 'answer') {
      if (
        !pending ||
        pending.id !== command.id ||
        (command.answer.kind !== 'failed' &&
          pending.kind !== command.answer.kind)
      ) {
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message: 'Gmail request is no longer pending.',
          retry: { kind: 'never' },
        });
      }
      const next = response();
      pending.finish(command.answer);
      return next;
    }
    if (running) return running;
    const next = response();
    intervalMs = undefined;
    abandoned = false;
    running = run(command.kind === 'tick');
    void running.then(
      (value) => {
        running = undefined;
        publish(value);
      },
      (error) => {
        running = undefined;
        fail(error);
      },
    );
    return next;
  }
  return { advance, poller };
}

export function createGmailModule(options: GmailOptions): RuntimeModule {
  const { advance, poller } = createGmailCoordinator(options);
  return defineRuntimeModule({
    name: 'core.bots.gmail',
    plane: 'core',
    services: [
      {
        name: 'core.bots.gmail',
        plane: 'core',
        stop: {
          3: () => {
            poller.stop();
          },
        },
      },
    ],
    definitions: {
      queries: BOT_GMAIL_QUERY_DEFINITIONS,
      instructions: BOT_GMAIL_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.bots.gmail.status': async () => {
          await options.refresh();
          return poller.readGmailTriggerStatus();
        },
      },
      instructions: {
        'core.bots.gmail.check': (params) => advance(params.command),
      },
      streams: {},
    },
  });
}
