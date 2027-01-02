import { resumedTurns } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-succession';
import type { LabsBotsGateState } from '@canopy/core-runtime/node/bots/labs-gate';
import type { BotMonitorService } from '@canopy/core-runtime/node/bots/monitors';
import type { BotTaskResultDelivery } from '@canopy/core-runtime/node/bots/task-result-delivery';
import { visibleMessageRawText } from '@canopy/core-runtime/voice';
import type { BotChatTerminalEvent } from '@canopy/protocol/canopy-core';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import type { BotChatTurnAccess } from './bots-chat-turn-access';
import type { HeldTurnEnd, HeldTurnEnds } from './bots-held-turn-ends';
import {
  daemonServedChats,
  onDaemonChatRunEnded,
  readServedTurn,
  type DaemonChatRunEnd,
  type DaemonServedTurn,
} from './chat-host-served-chats';

export interface BotChatTurnEndsOptions {
  readonly dataRoot: string;
  readonly readSwitch: () => Promise<LabsBotsGateState>;
  readonly access: (end: DaemonChatRunEnd) => Promise<BotChatTurnAccess>;
  readonly isMonitored: (task: {
    readonly projectId: string;
    readonly taskId: string;
  }) => Promise<boolean>;
  readonly monitors: Pick<BotMonitorService, 'noteChatTerminal'>;
  readonly taskResults: Pick<
    BotTaskResultDelivery,
    'noteTerminal' | 'oweTerminal'
  >;
  readonly held: HeldTurnEnds;
  readonly log: (message: string, error?: unknown) => void;
}

export interface BotChatTurnEnds {
  connected(): void;
  pause(): void;
  close(): Promise<void>;
}

const RETRY_DELAYS_MS = [1_000, 10_000, 60_000, 5 * 60_000, 30 * 60_000];
const MAX_WAIT_MS = 7 * 24 * 60 * 60 * 1000;
const NO_OUTPUT_WAIT_MS = 2_000;
const WAITS_FOR_RESUME =
  '[bots] A stopped turn was not told: it waits for its resume, which tells of both';

function dispositionOf(
  end: DaemonChatRunEnd,
  turn: DaemonServedTurn | undefined,
): BotChatTerminalEvent['disposition'] {
  if (end.outcome === 'cancelled' || end.outcome === 'interrupted')
    return 'interrupted';
  if (end.outcome !== 'completed' || end.transcriptIncomplete) return 'error';
  return !turn?.opening ||
    turn.replies.some(
      (reply) =>
        reply.role === 'assistant' && visibleMessageRawText(reply) !== '',
    )
    ? 'completed'
    : 'no_output';
}

export function botChatTerminalEvent(
  end: DaemonChatRunEnd,
  turn: DaemonServedTurn | undefined,
  now: number,
): BotChatTerminalEvent {
  const { chatId, messageId } = end;
  const { projectId, worktreeId: taskId } = end.scope;
  const botId = botIdForProjectId(projectId);
  const address = botId
    ? { botId, taskId, chatId }
    : { projectId, taskId, chatId };
  const resumesInputIds = resumedTurns(turn?.tab?.interruptedTurns, messageId);
  return {
    eventId: JSON.stringify(['terminal', address, messageId]),
    address,
    sourceInputId: messageId,
    occurredAt: new Date(
      turn?.tab?.turnEnds?.[messageId]?.endedAt ?? now,
    ).toISOString(),
    disposition: dispositionOf(end, turn),
    ...(resumesInputIds.length > 0 ? { resumesInputIds } : {}),
  };
}

function waitsForResume(
  { messageId, outcome }: DaemonChatRunEnd,
  turn: DaemonServedTurn,
): boolean {
  if (outcome === 'completed') return false;
  const interrupted = turn.tab?.interruptedTurns?.[messageId];
  return (
    interrupted !== undefined &&
    !interrupted.resumedBy &&
    !interrupted.abandoned
  );
}

function sentByBot({ opening }: DaemonServedTurn): boolean {
  const agentSent = opening?.agentSent;
  return (
    agentSent !== undefined &&
    !('kind' in agentSent) &&
    agentSent.sender.kind === 'bot'
  );
}

function mayOweResult(
  { messageId }: DaemonChatRunEnd,
  turn: DaemonServedTurn,
): boolean {
  return (
    !turn.opening ||
    sentByBot(turn) ||
    resumedTurns(turn.tab?.interruptedTurns, messageId).length > 0
  );
}

export function followBotChatTurnEnds(
  options: BotChatTurnEndsOptions,
): BotChatTurnEnds {
  const { dataRoot, held, log } = options;
  const tries = new WeakMap<HeldTurnEnd, number>();
  const timers = new Map<HeldTurnEnd, ReturnType<typeof setTimeout>>();
  const saving = new Set<Promise<void>>();
  let asking: Promise<void> = Promise.resolve();
  let paused = false;

  const read = (end: DaemonChatRunEnd): Promise<DaemonServedTurn> => {
    const chats = daemonServedChats(dataRoot);
    if (!chats)
      return Promise.reject(new Error('This daemon serves no chats now.'));
    return readServedTurn(
      chats,
      { ...end.scope, chatId: end.chatId },
      end.messageId,
    );
  };

  const settle = async (end: HeldTurnEnd): Promise<boolean | number> => {
    if (Date.now() - end.endedAt > MAX_WAIT_MS) {
      log(
        '[bots] A finished turn was dropped: for a week nobody could say whether a Bot may hear of it',
      );
      return true;
    }
    if ((await options.readSwitch()) !== 'enabled') return false;
    const { projectId, worktreeId: taskId } = end.scope;
    if (end.monitorOnly && !(await options.isMonitored({ projectId, taskId })))
      return true;
    if (paused) return false;
    const access = await options.access(end);
    if (access === 'refused') {
      log('[bots] A finished turn was not told: no Bot may read its chat');
      return true;
    }
    if (access !== 'allowed' || paused) return false;
    const turn = await read(end);
    if (waitsForResume(end, turn)) {
      log(WAITS_FOR_RESUME);
      return true;
    }
    const event = botChatTerminalEvent(end, turn, end.endedAt);
    const stillWithin = end.endedAt + NO_OUTPUT_WAIT_MS - Date.now();
    if (event.disposition === 'no_output' && stillWithin > 0)
      return stillWithin;
    if (paused) return false;
    if (
      mayOweResult(end, turn) &&
      !(await options.taskResults.oweTerminal(event))
    )
      return false;
    await options.monitors.noteChatTerminal(event);
    if (event.disposition === 'no_output')
      log(
        `[bots] A finished turn was told without an answer: its chat held none ${NO_OUTPUT_WAIT_MS / 1000} seconds after it ended`,
      );
    return true;
  };

  const usualWait = (end: HeldTurnEnd): number | undefined => {
    const done = tries.get(end) ?? 0;
    tries.set(end, done + 1);
    return RETRY_DELAYS_MS[Math.min(done, RETRY_DELAYS_MS.length - 1)];
  };

  const askLater = (end: HeldTurnEnd, soon?: number): void => {
    clearTimeout(timers.get(end));
    const timer = setTimeout(
      () => {
        timers.delete(end);
        ask(end);
      },
      soon ?? usualWait(end),
    );
    timer.unref();
    timers.set(end, timer);
  };

  function ask(end: HeldTurnEnd): void {
    asking = asking.then(async () => {
      if (paused || !held.has(end)) return;
      let soon: number | undefined;
      try {
        const settled = await settle(end);
        if (settled === true) return await held.remove(end);
        if (settled !== false) soon = settled;
      } catch (error) {
        if (!tries.has(end))
          log('[bots] A finished turn waits: it could not be checked', error);
      }
      if (!paused) askLater(end, soon);
    });
  }

  const onEnded = async (run: DaemonChatRunEnd): Promise<void> => {
    const botsSwitch = await options.readSwitch();
    if (botsSwitch === 'disabled') return;
    const endedAt = Date.now();
    const { projectId, worktreeId: taskId } = run.scope;
    const botId = botIdForProjectId(projectId);
    if (botId)
      options.taskResults.noteTerminal({
        address: { botId, taskId, chatId: run.chatId },
        sourceInputId: '',
        disposition: 'interrupted',
      });
    const turn = await read(run).catch(() => undefined);
    const monitorOnly = turn !== undefined && !mayOweResult(run, turn);
    if (
      monitorOnly &&
      (botId ||
        (botsSwitch === 'enabled' &&
          !(await options.isMonitored({ projectId, taskId }))))
    )
      return;
    if (turn && waitsForResume(run, turn)) {
      log(WAITS_FOR_RESUME);
      return;
    }
    const end: HeldTurnEnd = {
      ...run,
      endedAt,
      ...(monitorOnly && { monitorOnly }),
    };
    await held.add(end);
    ask(end);
  };

  const unsubscribe = onDaemonChatRunEnded(dataRoot, (run) => {
    const saved = onEnded(run)
      .catch((error: unknown) => {
        log('[bots] A finished turn was not told to the Bots', error);
      })
      .finally(() => {
        saving.delete(saved);
      });
    saving.add(saved);
  });

  const askAll = (): void => {
    for (const end of held.all()) {
      tries.delete(end);
      clearTimeout(timers.get(end));
      timers.delete(end);
      ask(end);
    }
  };
  void held.loaded.then(askAll);

  return {
    connected: askAll,
    pause: (): void => {
      paused = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
    close: async (): Promise<void> => {
      unsubscribe();
      await Promise.all(saving);
      await held.flush();
    },
  };
}
