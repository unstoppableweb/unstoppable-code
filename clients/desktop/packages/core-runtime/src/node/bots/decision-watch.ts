import type {
  BotDecisionChatAddress,
  BotDecisionId,
  BotDecisionRecord,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { BotDecisionStore } from './decision-store';

const ALERT_GRACE_MS = 15_000;
const ACTIVE_WINDOW_MS = 5 * 60_000;
const ALERT_MAX_AGE_MS = 24 * 60 * 60_000;
const RETRY_MS = 60_000;
const MAX_RETRY_MS = 15 * 60_000;
const MAX_CLEAR_FAILURES = 5;
const RECHECK_MS = 5 * 60_000;
const MAX_TIMER_MS = 60_000;

export interface BotDecisionAlert {
  readonly botId: BotId;
  readonly decisionId: BotDecisionId;
  readonly openedIn: BotDecisionChatAddress;
  readonly state: 'waiting' | 'clear';
  readonly since: string;
  readonly title: string;
}

export interface BotDecisionAlertSink {
  readonly isEnabled: () => boolean;
  readonly lastActiveAt: () => number | null;
  readonly send: (alert: BotDecisionAlert) => Promise<boolean>;
}

export interface BotDecisionWatch {
  start(): void;
  changed(): void;
  stop(): void;
}

interface WatchedDecision {
  readonly botId: BotId;
  readonly openedIn: BotDecisionChatAddress;
  readonly since: string;
  readonly title: string;
  readonly alerted: boolean;
  readonly mayBeShown: boolean;
  readonly retry: {
    readonly state: BotDecisionAlert['state'];
    readonly failures: number;
    readonly at: number;
  } | null;
}

function snoozeEnd(record: BotDecisionRecord): number | null {
  return record.snoozedUntil === null ? null : Date.parse(record.snoozedUntil);
}

export function createBotDecisionWatch(options: {
  readonly store: Pick<BotDecisionStore, 'botIds' | 'read'>;
  readonly isEnabled: () => boolean;
  readonly botExists: (botId: BotId) => Promise<boolean>;
  readonly now: () => Date;
  readonly onSnoozeEnded: (botId: BotId) => void;
  readonly alerts?: BotDecisionAlertSink;
  readonly log: (message: string, error?: unknown) => void;
}): BotDecisionWatch {
  const { alerts } = options;
  const snoozed = new Map<BotDecisionId, BotId>();
  const watched = new Map<BotDecisionId, WatchedDecision>();
  let started = false;
  let stopped = false;
  let running = false;
  let again = false;
  let startedAt = 0;
  let wakeAt: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const nowMs = (): number => options.now().getTime();

  function arm(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (stopped || wakeAt === null) return;
    const delay = Math.min(Math.max(0, wakeAt - nowMs()), MAX_TIMER_MS);
    timer = setTimeout(() => {
      timer = null;
      if (wakeAt !== null && nowMs() < wakeAt) arm();
      else run();
    }, delay);
    timer.unref?.();
  }

  async function sendAlert(
    decisionId: BotDecisionId,
    decision: WatchedDecision,
    state: BotDecisionAlert['state'],
  ): Promise<boolean> {
    if (alerts === undefined) return false;
    try {
      return await alerts.send({
        botId: decision.botId,
        decisionId,
        openedIn: decision.openedIn,
        state,
        since: decision.since,
        title: decision.title,
      });
    } catch (error) {
      options.log('[bots] Could not send a decision alert', error);
      return false;
    }
  }

  async function deliver(
    decisionId: BotDecisionId,
    decision: WatchedDecision,
    state: BotDecisionAlert['state'],
  ): Promise<WatchedDecision['retry']> {
    const held = decision.retry?.state === state ? decision.retry : null;
    if (held !== null && held.at > nowMs()) return held;
    if (await sendAlert(decisionId, decision, state)) return null;
    const failures = (held?.failures ?? 0) + 1;
    const delay = Math.min(RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS);
    const retry = { state, failures, at: nowMs() + delay };
    watched.set(decisionId, { ...decision, retry });
    return retry;
  }

  async function alertWaiting(
    record: BotDecisionRecord,
  ): Promise<number | null> {
    if (alerts === undefined) return null;
    const since = record.snoozedUntil ?? record.openedAt;
    const held = watched.get(record.decisionId);
    const previous = held?.since === since ? held : undefined;
    const decision: WatchedDecision = {
      botId: record.botId,
      openedIn: record.openedIn,
      since,
      title: record.content.title,
      alerted: previous?.alerted ?? false,
      mayBeShown: held?.mayBeShown ?? Date.parse(record.openedAt) < startedAt,
      retry: previous?.retry ?? null,
    };
    watched.set(record.decisionId, decision);
    if (decision.alerted) return null;
    const at = nowMs();
    if (at - Date.parse(since) >= ALERT_MAX_AGE_MS) return null;
    if (!alerts.isEnabled()) return at + RECHECK_MS;
    const dueAt = Math.max(
      Date.parse(record.openedAt) + ALERT_GRACE_MS,
      (alerts.lastActiveAt() ?? startedAt) + ACTIVE_WINDOW_MS,
    );
    if (dueAt > at) return dueAt;
    const shown = { ...decision, mayBeShown: true };
    const retry = await deliver(record.decisionId, shown, 'waiting');
    if (retry !== null) return retry.at;
    watched.set(record.decisionId, { ...shown, alerted: true, retry: null });
    return null;
  }

  async function clearSettled(
    decisionId: BotDecisionId,
    decision: WatchedDecision,
  ): Promise<number | null> {
    if (decision.mayBeShown && alerts?.isEnabled() === true) {
      const retry = await deliver(decisionId, decision, 'clear');
      if (retry !== null && retry.failures < MAX_CLEAR_FAILURES)
        return retry.at;
    }
    watched.delete(decisionId);
    return null;
  }

  async function pass(): Promise<number | null> {
    if (!options.isEnabled()) return nowMs() + RECHECK_MS;
    const wakes: number[] = [];
    const waiting = new Map<BotDecisionId, BotDecisionRecord>();
    const stillSnoozed = new Map<BotDecisionId, BotId>();
    const unread = new Set<BotId>();
    for (const botId of await options.store.botIds()) {
      let decisions: readonly BotDecisionRecord[];
      try {
        if (!(await options.botExists(botId))) continue;
        ({ decisions } = await options.store.read(botId));
      } catch (error) {
        options.log('[bots] Could not check the decisions of a Bot', error);
        unread.add(botId);
        wakes.push(nowMs() + RECHECK_MS);
        continue;
      }
      let ended = false;
      for (const record of decisions) {
        if (record.state !== 'open') continue;
        const until = snoozeEnd(record);
        if (until !== null && until > nowMs()) {
          stillSnoozed.set(record.decisionId, botId);
          wakes.push(until);
          continue;
        }
        ended ||= snoozed.has(record.decisionId);
        waiting.set(record.decisionId, record);
      }
      if (ended) options.onSnoozeEnded(botId);
    }
    for (const [decisionId, botId] of [...snoozed])
      if (!unread.has(botId)) snoozed.delete(decisionId);
    for (const [decisionId, botId] of stillSnoozed)
      snoozed.set(decisionId, botId);

    for (const record of waiting.values()) {
      if (again) break;
      const wake = await alertWaiting(record);
      if (wake !== null) wakes.push(wake);
    }
    for (const [decisionId, decision] of [...watched]) {
      if (waiting.has(decisionId) || unread.has(decision.botId)) continue;
      const wake = await clearSettled(decisionId, decision);
      if (wake !== null) wakes.push(wake);
    }
    return wakes.length === 0 ? null : Math.min(...wakes);
  }

  function run(): void {
    if (stopped || !started) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    void (async (): Promise<void> => {
      do {
        again = false;
        try {
          wakeAt = await pass();
        } catch (error) {
          options.log('[bots] Could not check waiting decisions', error);
          wakeAt = nowMs() + RETRY_MS;
        }
      } while (again && !stopped);
      running = false;
      arm();
    })();
  }

  return {
    start: (): void => {
      if (started || stopped) return;
      started = true;
      startedAt = nowMs();
      wakeAt = startedAt + ALERT_GRACE_MS;
      arm();
    },
    changed: run,
    stop: (): void => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
