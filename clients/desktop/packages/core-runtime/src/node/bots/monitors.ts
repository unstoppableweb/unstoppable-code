import type { BotChatTerminalEvent } from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  boundBotMonitorTitle,
  BotMonitorError,
  type BotMonitorRecord,
  type BotMonitorStore,
} from './monitor-store';

/** JSON for a watcher payload that cannot close surrounding XML-like tags. */
export function stringifyBotWatcherPayload(payload: unknown): string {
  return JSON.stringify(payload, null, 2)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

/**
 * Bot monitors (BOTS-21). A Bot follows project tasks; each finished chat
 * turn in a followed task, and the task's archive or deletion, is batched per
 * Bot and sent to its Primary chat at most once a minute, newest state per
 * task. The batch lives in memory: updates not yet sent when the app quits
 * are not sent. Monitors end when their task is archived or deleted, when its
 * project is deleted, when the Bot stops one, and when the Bot is archived.
 */

/** Active monitors one Bot may hold. */
export const BOT_MONITOR_LIMIT = 100;
/** How long the first update of a batch waits for others. */
export const BOT_MONITOR_BATCH_MS = 60_000;
/** Terminal event IDs remembered so a replayed event is not reported twice. */
const SEEN_EVENT_LIMIT = 1024;
/** The watcher title the Primary chat shows above a monitor update. */
export const BOT_MONITOR_NOTICE_KIND = 'Monitored tasks';

export const BOT_MONITOR_LIMIT_MESSAGE = `Monitoring was not started: this Bot already monitors ${String(BOT_MONITOR_LIMIT)} tasks. Stop monitoring one with bots.monitor.stop first.`;

export type BotMonitorUpdateKind =
  | 'turn_completed'
  | 'turn_interrupted'
  | 'turn_failed'
  | 'turn_no_output'
  | 'task_ended';

export interface BotMonitorUpdate {
  projectId: string;
  taskId: string;
  title: string | null;
  kind: BotMonitorUpdateKind;
  chatId: string | null;
  at: string;
}

export interface BotMonitorDestination {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface BotMonitorBatch {
  botId: BotId;
  destination: BotMonitorDestination;
  updates: readonly BotMonitorUpdate[];
}

export interface BotMonitorTimer {
  cancel(): void;
}

/**
 * Thrown by a monitor host port (`readLivePrimary` or `deliver`) when the
 * desktop owner is disconnected. Monitor flushes preserve the batch without
 * consuming retry budget and wait for owner reconnect (`flushAll`).
 */
export class BotMonitorHostUnavailableError extends Error {
  constructor(
    message = 'Desktop owner is unavailable for Bot monitor delivery.',
  ) {
    super(message);
    this.name = 'BotMonitorHostUnavailableError';
  }
}

export interface BotMonitorServiceDependencies {
  store: BotMonitorStore;
  isEnabled: () => boolean;
  /** The Bot's Primary while the Bot is active, otherwise null. */
  readLivePrimary: (botId: BotId) => Promise<BotMonitorDestination | null>;
  /** Whether a monitor's project is the given chat-scope project. */
  sameProject: (monitorProjectId: string, scopeProjectId: string) => boolean;
  deliver: (batch: BotMonitorBatch) => Promise<void>;
  schedule: (run: () => void, ms: number) => BotMonitorTimer;
  log: (message: string, error: unknown) => void;
}

export type BotMonitorStartResult = { state: 'started' | 'already_monitoring' };
export type BotMonitorStopResult = { state: 'stopped' | 'not_monitoring' };

export interface BotMonitorChatTerminalInput {
  readonly eventId: string;
  readonly address:
    | {
        readonly projectId: string;
        readonly taskId: string;
        readonly chatId: string;
      }
    | {
        readonly botId: string;
        readonly taskId: string;
        readonly chatId: string;
      };
  readonly occurredAt: string;
  readonly disposition: BotChatTerminalEvent['disposition'];
  readonly endReason?: BotChatTerminalEvent['endReason'];
}

export interface BotMonitorService {
  start(input: {
    botId: BotId;
    projectId: string;
    taskId: string;
    title: string | null;
    startedBy: BotMonitorRecord['startedBy'];
  }): Promise<BotMonitorStartResult>;
  stop(input: {
    botId: BotId;
    projectId: string;
    taskId: string;
  }): Promise<BotMonitorStopResult>;
  /** Refuses with `storage_failed` when the store could not be read. */
  list(botId: BotId): Promise<readonly BotMonitorRecord[]>;
  /** A root chat turn ended somewhere. Never throws. */
  noteChatTerminal(event: BotMonitorChatTerminalInput): Promise<void>;
  /** A task scope was archived or deleted for good. Never throws. */
  noteScopeEnded(scopeProjectId: string, worktreeId: string): Promise<void>;
  /** A whole project was deleted, every task with it. Never throws. */
  noteProjectEnded(scopeProjectId: string): Promise<void>;
  /** The Bot was archived: its monitors and unsent updates end. */
  endForBot(botId: BotId): Promise<void>;
  /** Sends every pending batch now; for shutdown paths and tests. */
  flushAll(): Promise<void>;
  /** Cancels pending timers without delivering (shutdown). */
  dispose(): void;
}

const UPDATE_TEXT: Record<BotMonitorUpdateKind, string> = {
  turn_completed: 'a chat finished its turn',
  turn_interrupted: 'a chat turn was stopped',
  turn_failed: 'a chat turn failed',
  turn_no_output: 'a chat turn ended without output',
  task_ended: 'archived or deleted; monitoring ended',
};

/** The message one batch delivers; pure, for its golden. */
export function botMonitorBatchMessage(
  batch: BotMonitorBatch,
  brand: { displayName: string; toolNamespace: string },
  userMessageId: string,
): {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
  text: string;
  hiddenContextText: string;
  watcherFired: { kind: string };
} {
  const count = batch.updates.length;
  const lines = batch.updates.map(
    (update) => `${update.title ?? update.taskId}: ${UPDATE_TEXT[update.kind]}`,
  );
  const appName = brand.displayName;
  const tag = `${brand.toolNamespace}_watcher_event`;
  const hiddenContextText = [
    '<system_instruction>',
    `${appName} monitored task update. This message was generated by ${appName} for tasks this Bot monitors, not typed by the user.`,
    'Read a task with projects.list_task_chats and projects.get_last_agent_response before acting on it. Reply [SILENCE] when nothing needs the person or you.',
    'Do not show the raw payload or internal ids unless the user explicitly asks for debugging details.',
    '',
    `<${tag}>`,
    stringifyBotWatcherPayload({
      kind: 'bot_monitor_updates',
      updates: batch.updates.map((update) => ({
        projectId: update.projectId,
        taskId: update.taskId,
        ...(update.title !== null ? { title: update.title } : {}),
        event: update.kind,
        ...(update.chatId !== null ? { chatId: update.chatId } : {}),
        at: update.at,
      })),
    }),
    `</${tag}>`,
    '</system_instruction>',
  ].join('\n');
  return {
    ...batch.destination,
    userMessageId,
    text: [
      count === 1
        ? '1 monitored task changed'
        : `${String(count)} monitored tasks changed`,
      ...lines.map((line) => `- ${line}`),
    ].join('\n'),
    hiddenContextText,
    watcherFired: { kind: BOT_MONITOR_NOTICE_KIND },
  };
}

function sameMonitor(
  record: BotMonitorRecord,
  target: { botId: string; projectId: string; taskId: string },
): boolean {
  return (
    record.botId === target.botId &&
    record.projectId === target.projectId &&
    record.taskId === target.taskId
  );
}

function terminalKind(
  disposition: BotChatTerminalEvent['disposition'],
): BotMonitorUpdateKind {
  switch (disposition) {
    case 'completed':
      return 'turn_completed';
    case 'interrupted':
      return 'turn_interrupted';
    case 'error':
      return 'turn_failed';
    case 'no_output':
      return 'turn_no_output';
  }
}

export function createBotMonitorService(
  dependencies: BotMonitorServiceDependencies,
): BotMonitorService {
  /** Pending updates per Bot, newest per task. */
  const pending = new Map<BotId, Map<string, BotMonitorUpdate>>();
  const timers = new Map<BotId, BotMonitorTimer>();
  const botEpoch = new Map<BotId, number>();
  const flushRetries = new Map<BotId, number>();
  const seen = new Set<string>();
  let disposed = false;

  const MAX_FLUSH_RETRIES = 5;

  function log(message: string, error: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {
      // Logging must not change monitoring.
    }
  }

  function enabled(): boolean {
    try {
      return dependencies.isEnabled();
    } catch {
      return false;
    }
  }

  function remember(eventId: string): boolean {
    if (seen.has(eventId)) return false;
    seen.add(eventId);
    if (seen.size > SEEN_EVENT_LIMIT) {
      const oldest = seen.values().next();
      if (!oldest.done) seen.delete(oldest.value);
    }
    return true;
  }

  function queueUpdate(botId: BotId, update: BotMonitorUpdate): void {
    if (disposed) return;
    flushRetries.delete(botId);
    const batch = pending.get(botId) ?? new Map<string, BotMonitorUpdate>();
    batch.set(JSON.stringify([update.projectId, update.taskId]), update);
    pending.set(botId, batch);
    if (timers.has(botId)) return;
    timers.set(
      botId,
      dependencies.schedule(() => {
        void flush(botId);
      }, BOT_MONITOR_BATCH_MS),
    );
  }

  async function flush(botId: BotId): Promise<void> {
    timers.get(botId)?.cancel();
    timers.delete(botId);
    const batch = pending.get(botId);
    pending.delete(botId);
    if (!batch || batch.size === 0 || !enabled() || disposed) return;
    const epoch = botEpoch.get(botId) ?? 0;
    try {
      const destination = await dependencies.readLivePrimary(botId);
      // Re-check lifecycle after async read so archived/disposed bots are not delivered to.
      if (disposed || (botEpoch.get(botId) ?? 0) !== epoch) return;
      // Archived, deleted or without a Primary: nothing is sent.
      if (destination === null) {
        flushRetries.delete(botId);
        return;
      }
      await dependencies.deliver({
        botId,
        destination,
        updates: [...batch.values()],
      });
      flushRetries.delete(botId);
    } catch (error) {
      // Preserve unsent updates on transient delivery/owner errors so a
      // reconnecting owner or subsequent flush still delivers them.
      if (disposed || (botEpoch.get(botId) ?? 0) !== epoch) return;
      if (error instanceof BotMonitorHostUnavailableError) {
        const current =
          pending.get(botId) ?? new Map<string, BotMonitorUpdate>();
        for (const [key, update] of batch) {
          if (!current.has(key)) current.set(key, update);
        }
        pending.set(botId, current);
        return;
      }
      log('Could not send monitored task updates to a Bot', error);
      const attempt = (flushRetries.get(botId) ?? 0) + 1;
      if (attempt > MAX_FLUSH_RETRIES) {
        flushRetries.delete(botId);
        return;
      }
      flushRetries.set(botId, attempt);
      const current = pending.get(botId) ?? new Map<string, BotMonitorUpdate>();
      for (const [key, update] of batch) {
        if (!current.has(key)) current.set(key, update);
      }
      pending.set(botId, current);
      if (!timers.has(botId)) {
        timers.set(
          botId,
          dependencies.schedule(() => {
            void flush(botId);
          }, BOT_MONITOR_BATCH_MS),
        );
      }
    }
  }

  /**
   * Ends the matching monitors, also while Bots are off, and reports each
   * ended task to its Bot once. Never throws.
   */
  async function endMatching(
    matches: (record: BotMonitorRecord) => boolean,
    failure: string,
  ): Promise<void> {
    try {
      const ended = await dependencies.store.run(
        async (tx) => {
          const matching = tx.records.filter(matches);
          if (matching.length === 0) return [];
          await tx.write(
            tx.records.filter((record) => !matching.includes(record)),
          );
          return matching;
        },
        { allowWhileOff: true },
      );
      if (!enabled()) return;
      const at = new Date().toISOString();
      for (const record of ended)
        queueUpdate(record.botId, {
          projectId: record.projectId,
          taskId: record.taskId,
          title: record.title,
          kind: 'task_ended',
          chatId: null,
          at,
        });
    } catch (error) {
      log(failure, error);
    }
  }

  return {
    async start(input): Promise<BotMonitorStartResult> {
      return dependencies.store.run(async (tx) => {
        if (tx.records.some((record) => sameMonitor(record, input)))
          return { state: 'already_monitoring' };
        // Checked inside the store queue: an archive that lands first is
        // refused here, one that lands after ends this monitor behind it.
        if ((await dependencies.readLivePrimary(input.botId)) === null)
          throw new BotMonitorError('no_primary');
        const held = tx.records.filter(
          (record) => record.botId === input.botId,
        ).length;
        if (held >= BOT_MONITOR_LIMIT)
          throw new BotMonitorError('limit_reached');
        await tx.write([
          ...tx.records,
          {
            botId: input.botId,
            projectId: input.projectId,
            taskId: input.taskId,
            title: boundBotMonitorTitle(input.title),
            startedBy: input.startedBy,
            startedAt: tx.now.toISOString(),
          },
        ]);
        return { state: 'started' };
      });
    },

    async stop(input): Promise<BotMonitorStopResult> {
      return dependencies.store.run(async (tx) => {
        // An unreadable store cannot tell "not monitoring" from a failure.
        if (!tx.readable) throw new BotMonitorError('storage_failed');
        if (!tx.records.some((record) => sameMonitor(record, input)))
          return { state: 'not_monitoring' };
        await tx.write(
          tx.records.filter((record) => !sameMonitor(record, input)),
        );
        pending
          .get(input.botId)
          ?.delete(JSON.stringify([input.projectId, input.taskId]));
        return { state: 'stopped' };
      });
    },

    async list(botId): Promise<readonly BotMonitorRecord[]> {
      return dependencies.store.run((tx) => {
        // An unreadable store is a failure, never "no monitors".
        if (!tx.readable)
          return Promise.reject(new BotMonitorError('storage_failed'));
        return Promise.resolve(
          tx.records.filter((record) => record.botId === botId),
        );
      });
    },

    async noteChatTerminal(event): Promise<void> {
      // An input that ended without a turn of its own reports nothing.
      if (event.endReason !== undefined) return;
      if (!('projectId' in event.address)) return;
      if (!enabled() || !remember(event.eventId)) return;
      const { projectId, taskId, chatId } = event.address;
      try {
        const records = await dependencies.store.run((tx) =>
          Promise.resolve(
            tx.records.filter(
              (record) =>
                record.projectId === projectId && record.taskId === taskId,
            ),
          ),
        );
        for (const record of records)
          queueUpdate(record.botId, {
            projectId,
            taskId,
            title: record.title,
            kind: terminalKind(event.disposition),
            chatId,
            at: event.occurredAt,
          });
      } catch (error) {
        if (!(error instanceof BotMonitorError)) {
          log('Could not read Bot monitors for a finished turn', error);
        }
      }
    },

    async noteScopeEnded(scopeProjectId, worktreeId): Promise<void> {
      await endMatching(
        (record) =>
          record.taskId === worktreeId &&
          dependencies.sameProject(record.projectId, scopeProjectId),
        'Could not end Bot monitors of a removed task',
      );
    },

    async noteProjectEnded(scopeProjectId): Promise<void> {
      await endMatching(
        (record) => dependencies.sameProject(record.projectId, scopeProjectId),
        'Could not end Bot monitors of a deleted project',
      );
    },

    async endForBot(botId): Promise<void> {
      botEpoch.set(botId, (botEpoch.get(botId) ?? 0) + 1);
      flushRetries.delete(botId);
      timers.get(botId)?.cancel();
      timers.delete(botId);
      pending.delete(botId);
      await dependencies.store.run(
        async (tx) => {
          if (!tx.records.some((record) => record.botId === botId)) return;
          await tx.write(tx.records.filter((record) => record.botId !== botId));
        },
        { allowWhileOff: true },
      );
    },

    async flushAll(): Promise<void> {
      await Promise.all([...pending.keys()].map((botId) => flush(botId)));
    },

    dispose(): void {
      disposed = true;
      for (const timer of timers.values()) timer.cancel();
      timers.clear();
      pending.clear();
      flushRetries.clear();
    },
  };
}
