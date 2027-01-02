import type { JSX } from 'react';
import type { LegacyTaskMigrationListing } from '@canopy/desktop-shared/lib/bot-proposals';
import { MIGRATE_TO_BOT_COPY } from '@canopy/ui-app/bots';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type { LegacyTask } from './useLegacyTaskMigration';

export function LegacyTaskMigrationPendingEntries({
  pending,
  onResume,
}: {
  readonly pending: readonly LegacyTaskMigrationListing[];
  readonly onResume: (task: LegacyTask) => void;
}): JSX.Element | null {
  if (pending.length === 0) return null;
  return (
    <div className="flex flex-col gap-1 px-2 pb-1">
      {pending.map(({ taskId, botName }) => {
        const testId = `legacy-task-migration-pending-${taskId}`;
        return (
          <Notice
            key={taskId}
            intent="neutral"
            data-testid={testId}
            actions={
              <NoticeButton
                onClick={(): void => onResume({ id: taskId, title: botName })}
                data-testid={`${testId}-try-again`}
              >
                {MIGRATE_TO_BOT_COPY.tryAgain}
              </NoticeButton>
            }
          >
            {MIGRATE_TO_BOT_COPY.pendingEntryPrefix} “
            <span className={REPLAY_MASK_CLASS}>{botName}</span>”
          </Notice>
        );
      })}
    </div>
  );
}
