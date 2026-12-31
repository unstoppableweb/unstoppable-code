import type { JSX } from 'react';
import { BotModeDialog, BotModeScheduleImpact } from '@canopy/ui-app/bots';
import { Notice } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  closeBotModeReview,
  useBotModeReviewRequest,
  type BotModeReviewRequest,
} from '@/lib/bots/bot-mode-review';
import {
  openBotModeImpactSchedule,
  useBotModeScheduleImpact,
} from '@/lib/bots/bot-mode-schedule-impact';
import {
  useDesktopBotMode,
  useDesktopBotModesEnabled,
} from '@/lib/bots/desktop-bot-mode';
import { useBotDisplayName } from '@/lib/bots/useBotDisplayName';

/**
 * CAN-10162 R5: the Bot mode dialog that "Review Bot mode" opens, over the
 * current page, from a workflow's toast, run or schedule. It is the Bot's
 * own dialog: the person picks the mode there, and the schedules the mode
 * keeps from running on their own update as they choose. Mount once per
 * window.
 */
export function DesktopBotModeReviewHost(): JSX.Element | null {
  const enabled = useDesktopBotModesEnabled();
  const request = useBotModeReviewRequest();
  if (!enabled || request === null) return null;
  return <BotModeReviewDialog key={request.botId} request={request} />;
}

function BotModeReviewDialog({
  request,
}: {
  readonly request: BotModeReviewRequest;
}): JSX.Element {
  const state = useDesktopBotMode(request.botId, true);
  const botName = useBotDisplayName(request.botId);
  return (
    <BotModeDialog
      botName={botName}
      view={state.view}
      loadFailed={state.loadFailed}
      saving={state.saving}
      saveFailed={state.saveFailed}
      onRetry={state.retry}
      onChange={state.save}
      onClose={closeBotModeReview}
      context={
        <>
          {request.workflowName === undefined ? null : (
            <Notice intent="neutral" data-testid="bot-mode-review-reason">
              <span className={REPLAY_MASK_CLASS}>{request.workflowName}</span>{' '}
              stopped at a step this Bot’s mode didn’t let it run on its own. A
              change here applies to everything this Bot does, so choose the
              lowest mode that fits.
            </Notice>
          )}
          <DesktopBotModeImpact
            botId={request.botId}
            mode={state.view?.effective.mode ?? null}
            onOpenSchedule={(id): void => {
              closeBotModeReview();
              openBotModeImpactSchedule(id);
            }}
          />
        </>
      }
    />
  );
}

/** The schedules `mode` keeps from running on their own; nothing if none. */
export function DesktopBotModeImpact({
  botId,
  mode,
  onReview,
  onOpenSchedule,
}: {
  readonly botId: string;
  readonly mode: Parameters<typeof useBotModeScheduleImpact>[1];
  readonly onReview?: () => void;
  readonly onOpenSchedule?: (id: string) => void;
}): JSX.Element | null {
  const items = useBotModeScheduleImpact(botId, mode);
  if (mode === null) return null;
  return (
    <BotModeScheduleImpact
      mode={mode}
      items={items}
      {...(onReview === undefined ? {} : { onReview })}
      {...(onOpenSchedule === undefined ? {} : { onOpenSchedule })}
    />
  );
}
