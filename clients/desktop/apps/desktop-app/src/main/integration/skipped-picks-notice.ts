import {
  skippedPicksLine,
  withoutPickNames,
  type SkippedPickNotice,
} from '@canopy/protocol/skipped-picks';
import { tellInChat } from '../agent-host-adapters/lost-notice-report';
import { secretSafeView } from '../agent-secrets/view-redaction';
import { logMainProcessWarn } from '../lib/main-process-logging';

const MAX_CHATS = 500;
const toldIn = new Map<string, string>();

async function lineToShow(
  picks: readonly SkippedPickNotice[],
): Promise<string> {
  try {
    const { text } = await secretSafeView({
      kind: 'text',
      text: skippedPicksLine(picks),
      cut: false,
    });
    return text;
  } catch (error) {
    logMainProcessWarn(
      "[plugins] Skipped items are not named: agent secrets couldn't be hidden",
      error,
    );
    return skippedPicksLine(withoutPickNames(picks));
  }
}

export async function tellOfSkippedPicks(
  chat: { projectId: string; worktreeId: string; chatId: string },
  picks: readonly SkippedPickNotice[],
): Promise<void> {
  const key = JSON.stringify([chat.projectId, chat.worktreeId, chat.chatId]);
  if (picks.length === 0) {
    toldIn.delete(key);
    return;
  }
  const line = skippedPicksLine(picks);
  if (toldIn.get(key) === line) return;
  toldIn.delete(key);
  toldIn.set(key, line);
  const [oldest] = toldIn.keys();
  if (toldIn.size > MAX_CHATS && oldest !== undefined) toldIn.delete(oldest);
  await tellInChat(chat, {
    id: 'skipped-picks',
    title: 'Some items were skipped',
    text: await lineToShow(picks),
  });
}
