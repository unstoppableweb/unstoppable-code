import { createHash } from 'node:crypto';
import type {
  WorkerAgentTurnRunParams,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import {
  skippedPicksText,
  withoutPickNames,
  type SkippedPick,
} from '@canopy/protocol/skipped-picks';
import type { DaemonSecretHiding } from './agent-secret-turn-guard';
import type {
  DaemonTurnCapabilities,
  TurnUnreadyPicks,
} from './agent-turn-capabilities';
import {
  createClaudeLeftOutNotices,
  type SaveClaudeLeftOutNotice,
} from './claude-left-out-notices';
import { unreadyPicksText } from './left-out-picks';

const MAX_CHATS = 500;
const NOTHING_SKIPPED = '';

type NotedTurn = Pick<
  WorkerAgentTurnRunParams,
  'scope' | 'turnRunId' | 'launch'
>;

function createTurnNotices(options: {
  readonly prefix: string;
  readonly text: (turnRunId: string, named: boolean) => string | undefined;
  readonly mayRepeat?: (turnRunId: string) => boolean;
  readonly hide: (scope: WorkerAgentTurnScope) => DaemonSecretHiding;
  readonly save: SaveClaudeLeftOutNotice;
}): (turn: NotedTurn) => void {
  const noticeId = (text: string): string =>
    `${options.prefix}-${createHash('sha256').update(text).digest('hex')}`;
  const lastTold = new Map<string, string>();
  const remember = (chat: string, text: string): void => {
    lastTold.delete(chat);
    lastTold.set(chat, text);
    const [oldest] = lastTold.keys();
    if (lastTold.size > MAX_CHATS && oldest !== undefined)
      lastTold.delete(oldest);
  };
  return ({ scope, turnRunId, launch }) => {
    const { workspaceId, worktreeId, chatId } = scope;
    const chat = JSON.stringify([workspaceId, worktreeId, chatId]);
    const before = lastTold.get(chat);
    const named = options.text(turnRunId, true);
    if (named === undefined) {
      if (launch?.mode?.planMode !== true) remember(chat, NOTHING_SKIPPED);
      return;
    }
    const hidden = options.hide(scope)(named)?.value;
    const text =
      typeof hidden === 'string' ? hidden : options.text(turnRunId, false);
    if (text === undefined || text === before) return;
    remember(chat, text);
    const mayRepeat =
      before !== undefined || options.mayRepeat?.(turnRunId) === true;
    const id = noticeId(mayRepeat ? `${turnRunId}\n${text}` : text);
    void options
      .save({ workspaceId, worktreeId, chatId }, { id, text })
      .catch(() => false)
      .then((saved) => {
        if (saved || lastTold.get(chat) !== text) return;
        if (before === undefined) lastTold.delete(chat);
        else lastTold.set(chat, before);
      });
  };
}

export const createSkippedPicksNotices = ({
  skipped,
  ...options
}: {
  readonly skipped: (turnRunId: string) => readonly SkippedPick[];
  readonly hide: (scope: WorkerAgentTurnScope) => DaemonSecretHiding;
  readonly save: SaveClaudeLeftOutNotice;
}): ((turn: NotedTurn) => void) =>
  createTurnNotices({
    ...options,
    prefix: 'skipped-picks',
    text: (turnRunId, named) => {
      const picks = skipped(turnRunId);
      return skippedPicksText(named ? picks : withoutPickNames(picks));
    },
    mayRepeat: (turnRunId) =>
      skipped(turnRunId).some(({ cause }) => cause === 'login'),
  });

export const createUnreadyPicksNotices = ({
  unready,
  ...options
}: {
  readonly unready: (turnRunId: string) => TurnUnreadyPicks;
  readonly hide: (scope: WorkerAgentTurnScope) => DaemonSecretHiding;
  readonly save: SaveClaudeLeftOutNotice;
}): ((turn: NotedTurn) => void) =>
  createTurnNotices({
    ...options,
    prefix: 'unready-picks',
    text: (turnRunId, named) => unreadyPicksText(unready(turnRunId), named),
  });

export function createTurnPickNotices(
  turns: Pick<
    DaemonTurnCapabilities,
    'skipped' | 'unready' | 'leavesOutServers'
  >,
  options: {
    readonly hide: (scope: WorkerAgentTurnScope) => DaemonSecretHiding;
    readonly save: SaveClaudeLeftOutNotice;
  },
): (turn: NotedTurn) => void {
  const individual = <T extends { readonly kind: string }>(
    turnRunId: string,
    picks: readonly T[],
  ): readonly T[] =>
    turns.leavesOutServers(turnRunId)
      ? picks.filter(({ kind }) => kind !== 'mcp-server')
      : picks;
  const skipped = createSkippedPicksNotices({
    ...options,
    skipped: (id) => individual(id, turns.skipped(id)),
  });
  const unready = createUnreadyPicksNotices({
    ...options,
    unready: (id) => individual(id, turns.unready(id)),
  });
  return (turn) => {
    skipped(turn);
    unready(turn);
    if (!turns.leavesOutServers(turn.turnRunId)) return;
    const leftOut = createClaudeLeftOutNotices(
      turn.scope,
      turn.turnRunId,
      options.save,
    );
    leftOut.servers();
    leftOut.accepted();
  };
}
