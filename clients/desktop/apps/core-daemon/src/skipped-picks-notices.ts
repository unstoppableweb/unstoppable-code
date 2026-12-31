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
import type { SaveClaudeLeftOutNotice } from './claude-left-out-notices';

const MAX_CHATS = 500;
const NOTHING_SKIPPED = '';

const noticeId = (text: string): string =>
  `skipped-picks-${createHash('sha256').update(text).digest('hex')}`;

export function createSkippedPicksNotices(options: {
  readonly skipped: (turnRunId: string) => readonly SkippedPick[];
  readonly hide: (scope: WorkerAgentTurnScope) => DaemonSecretHiding;
  readonly save: SaveClaudeLeftOutNotice;
}): (
  turn: Pick<WorkerAgentTurnRunParams, 'scope' | 'turnRunId' | 'launch'>,
) => void {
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
    const picks = options.skipped(turnRunId);
    const named = skippedPicksText(picks);
    if (named === undefined) {
      if (launch?.mode?.planMode !== true) remember(chat, NOTHING_SKIPPED);
      return;
    }
    const hidden = options.hide(scope)(named)?.value;
    const text =
      typeof hidden === 'string'
        ? hidden
        : skippedPicksText(withoutPickNames(picks));
    if (text === undefined || text === before) return;
    remember(chat, text);
    const id = noticeId(before === undefined ? text : `${turnRunId}\n${text}`);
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
