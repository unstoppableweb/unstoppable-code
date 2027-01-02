import { useCallback, useEffect, useMemo, type JSX } from 'react';
import { useShallow } from 'zustand/shallow';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { projectIdForBotId } from '@canopy/protocol/chat-targets';
import { BotGlyph, BotHoverCardBody } from '@canopy/ui-shared/components';
import {
  botUpcomingRuns,
  useBotMonitorListing,
  type BotRowStatus,
} from '@canopy/ui-app/bots';
import { formatNextRun } from '@canopy/ui-app/workflows';
import { useDesktopBotSchedules } from '@/lib/bots/desktop-bot-schedules';
import {
  retainAppAdvisorWatchersBridge,
  useAppAdvisorWatchersStore,
} from '@/stores/appAdvisorWatchersStore';
import { useChatSidebarStore } from '@/stores/chatSidebarStore';
import { useChatStore } from '@/stores/chatStore';
import { useGitHubStore } from '@/stores/githubStore';
import {
  botChatFacts,
  botHoverFacts,
  botHoverTasks,
  botUnreadCount,
  botWatcherCount,
} from './bot-hover-facts';

const NO_SETTINGS = (next: () => void): void => next();

export function DesktopBotHoverPreview({
  bot,
  status,
}: {
  bot: BotRecord;
  status: BotRowStatus | undefined;
}): JSX.Element {
  const projectId = projectIdForBotId(bot.botId);
  const chat = useChatStore(
    useShallow((state) => botChatFacts(state.worktreeChats, projectId)),
  );
  const unreadCount = useChatSidebarStore((state) =>
    botUnreadCount(state.worktrees, projectId),
  );
  const { listing } = useBotMonitorListing({ botId: bot.botId });
  const prStatuses = useGitHubStore((state) => state.prStatuses);
  const tasks = useMemo(
    () => botHoverTasks(listing, prStatuses),
    [listing, prStatuses],
  );
  useEffect(() => retainAppAdvisorWatchersBridge(), []);
  const watcherCount = useAppAdvisorWatchersStore((state) =>
    botWatcherCount(state.watchers, projectId),
  );
  const schedules = useDesktopBotSchedules(bot.botId, NO_SETTINGS);
  const upcoming = useMemo(
    () => botUpcomingRuns(schedules.schedules),
    [schedules.schedules],
  );
  const { now, timeZone } = schedules;
  const formatWhen = useCallback(
    (at: number): string => formatNextRun(at, now, undefined, timeZone),
    [now, timeZone],
  );
  return (
    <BotHoverCardBody
      name={bot.name}
      glyph={<BotGlyph value={bot.glyph} botId={bot.botId} size="xs" />}
      facts={botHoverFacts({
        status,
        chat,
        unreadCount,
        tasks,
        upcoming,
        formatWhen,
        watcherCount,
      })}
    />
  );
}
