import { BOT_WORK_COPY } from '@canopy/ui-app/bots/work';
import type { PanelTabAction } from '@canopy/ui-shared/components/panels';
import { TaskIcon } from '@canopy/ui-shared/icons/AppIcons';
import type { DesktopBotWorkEntry } from './desktop-bot-work-context';

export function botWorkTabAction(work: DesktopBotWorkEntry): PanelTabAction {
  return {
    label: BOT_WORK_COPY.view,
    icon: <TaskIcon size={14} aria-hidden="true" />,
    ...(work.needsYou ? { attention: BOT_WORK_COPY.needsYou } : {}),
    onSelect: work.open,
    testId: 'bot-work-open',
  };
}
