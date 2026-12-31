import {
  botSignInOriginOf,
  type BotSignInItem,
} from '@canopy/protocol/canopy-core';
import {
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type { AppAdvisorActionResponse } from '@canopy/desktop-shared/types';
import { logMainProcessWarn } from '../lib/main-process-logging';

type BotSignInChat = BotSignInItem['chat'];

export interface BotSignInNeededEvent {
  readonly itemId: string;
  readonly botId: BotId;
  readonly origin: string;
  readonly runTitle: string | null;
}

const neededListeners = new Set<(event: BotSignInNeededEvent) => void>();

export function onBotSignInNeeded(
  listener: (event: BotSignInNeededEvent) => void,
): () => void {
  neededListeners.add(listener);
  return (): void => {
    neededListeners.delete(listener);
  };
}

function siteOf(origin: string): string {
  return new URL(origin).host;
}

function refusal(message: string): AppAdvisorActionResponse {
  return {
    requestId: '',
    ok: false,
    error: { code: 'surface_unavailable', message, retryable: false },
  };
}

const UNKNOWN_SITE_MESSAGE =
  "Nobody is here to log in, because the person didn't start this turn (a watcher, a schedule or another chat did). Skip this site and finish the rest. Tell the person which site needs them to log in.";

export function botSignInRefusalMessage(site: string): string {
  return `Nobody is here to log in to ${site}, because the person didn't start this turn (a watcher, a schedule or another chat did). Skip this site and finish the rest. A needs-login item was left on this Bot's page for the person.`;
}

function unrecordedMessage(site: string): string {
  return `Nobody is here to log in to ${site}, because the person didn't start this turn (a watcher, a schedule or another chat did). Skip this site and finish the rest. No needs-login item could be left, so tell the person that ${site} needs them to log in.`;
}

async function runTitleOf(chat: BotSignInChat): Promise<string | null> {
  if (chat.worktreeId === BOT_PRIMARY_SCOPE_ID) return null;
  try {
    const { readWorkEntryMeta } = await import('../lib/cowork-work-entries');
    const title = (
      await readWorkEntryMeta(chat.projectId, chat.worktreeId)
    )?.title.trim();
    return title === undefined || title.length === 0
      ? null
      : title.slice(0, 200);
  } catch (error) {
    logMainProcessWarn("Couldn't read a Bot run's title", error);
    return null;
  }
}

export async function recordBotSignInNeeded(
  chat: BotSignInChat,
  url: string | undefined,
  givenTitle?: string,
): Promise<
  | { readonly kind: 'recorded' | 'failed'; readonly site: string }
  | { readonly kind: 'unknown_site' }
> {
  const botId = botIdForProjectId(chat.projectId);
  const origin = url === undefined ? null : botSignInOriginOf(url);
  if (botId === null || origin === null) return { kind: 'unknown_site' };
  try {
    const { recordBotSignInInDaemon } =
      await import('../lib/daemon-bots-route');
    const runTitle =
      givenTitle === undefined
        ? await runTitleOf(chat)
        : givenTitle.slice(0, 200);
    const { created, item } = await recordBotSignInInDaemon({
      botId,
      origin,
      chat,
      runTitle,
    });
    if (created)
      for (const listener of [...neededListeners])
        listener({ itemId: item.itemId, botId, origin, runTitle });
  } catch (error) {
    logMainProcessWarn("Couldn't record a Bot's needs-login item", error);
    return { kind: 'failed', site: siteOf(origin) };
  }
  return { kind: 'recorded', site: siteOf(origin) };
}

export async function refuseBackgroundSignIn(
  chat: BotSignInChat,
  url: string | undefined,
): Promise<AppAdvisorActionResponse> {
  const recorded = await recordBotSignInNeeded(chat, url);
  if (recorded.kind === 'unknown_site') return refusal(UNKNOWN_SITE_MESSAGE);
  return refusal(
    recorded.kind === 'recorded'
      ? botSignInRefusalMessage(recorded.site)
      : unrecordedMessage(recorded.site),
  );
}
