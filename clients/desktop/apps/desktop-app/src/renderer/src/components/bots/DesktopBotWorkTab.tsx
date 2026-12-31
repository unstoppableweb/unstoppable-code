import { useContext, type JSX } from 'react';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import { BOT_WORK_COPY, BotWorkTab } from '@canopy/ui-app/bots/work';
import { EmptyState } from '@canopy/ui-shared/components';
import { DesktopBotWorkTabContext } from './desktop-bot-work-context';

export function DesktopBotWorkTab({
  projectId,
}: {
  readonly projectId: string;
}): JSX.Element {
  const work = useContext(DesktopBotWorkTabContext);
  if (work === null || botIdForProjectId(projectId) !== work.botId)
    return (
      <EmptyState
        title={BOT_WORK_COPY.unavailableTitle}
        subtitle={BOT_WORK_COPY.unavailableBody}
        testId="bot-work-unavailable"
      />
    );
  return <BotWorkTab key={work.botId} {...work} />;
}
