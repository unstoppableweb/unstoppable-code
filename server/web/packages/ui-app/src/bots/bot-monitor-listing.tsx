'use client';

import { useId, useMemo, type JSX } from 'react';
import type { BotMonitorStopOutcome, BotMonitoredTask } from '@canopy/app-core';
import type { BotMonitor } from '@canopy/protocol/canopy-core/core';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type { BotMonitorTarget } from '@canopy/app-state/bots';
import {
  BotGlyph,
  Button,
  ListRow,
  ListRowStatic,
  useBotIdentity,
} from '@canopy/ui-shared/components';
import { WarningIcon } from '@canopy/ui-shared/icons/AppIcons';
import { FieldError } from '@canopy/ui-shared/primitives/Field';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type { BackgroundTrayBotMonitors } from '../code/activity/background-tray/BotMonitorRow';
import { BOT_HELD_TASK_COPY, BOT_MONITOR_LIST_COPY } from './bots-copy';
import { useBotHeldTask } from './bot-held-tasks-context';
import {
  useBotMonitorListing,
  useStopBotMonitor,
} from './bot-monitors-context';

/**
 * The tray's Bot monitors for a Bot's chat (CAN-8332): that Bot's active
 * monitors, `failed` when they could not be read, or `undefined` (nothing
 * to list) for a chat that is not a custom Bot's, while Bots is off, for an
 * archived Bot, or with no monitors. The host passes the result to both
 * `BackgroundTray` and `backgroundTrayCounts`.
 */
export function useBackgroundTrayBotMonitors(
  botId: string | null,
): BackgroundTrayBotMonitors | undefined {
  // The default Bot never monitors (`bots.monitor.*` refuses it).
  const scope = useMemo(
    () => (botId === null || botId === APP_ADVISOR_BOT_ID ? null : { botId }),
    [botId],
  );
  const { listing, stop, openTask } = useBotMonitorListing(scope);
  return useMemo((): BackgroundTrayBotMonitors | undefined => {
    if (listing.status === 'failed') return { status: 'failed' };
    if (
      listing.status !== 'ready' ||
      listing.monitors.length === 0 ||
      stop === null
    )
      return undefined;
    return {
      status: 'ready',
      monitors: listing.monitors,
      onStop: stop,
      ...(openTask ? { onOpenTask: openTask } : {}),
    };
  }, [listing, stop, openTask]);
}

/**
 * One monitor in the Workflows panel's Library (CAN-8332), beside the
 * watchers: the task, "Monitor · Monitored by <Bot>", Open (where the
 * window can show the task) and Stop monitoring.
 */
export function BotMonitorListRow({
  monitor,
  onStop,
  onOpenTask,
}: {
  readonly monitor: BotMonitor;
  readonly onStop: (target: BotMonitorTarget) => Promise<BotMonitorStopOutcome>;
  readonly onOpenTask: ((task: BotMonitoredTask) => void) | null;
}): JSX.Element {
  const identity = useBotIdentity(monitor.botId);
  const stop = useStopBotMonitor(onStop, {
    botId: monitor.botId,
    projectId: monitor.projectId,
    taskId: monitor.taskId,
  });
  const errorId = useId();
  const held = useBotHeldTask(monitor, monitor.botId);
  const title = monitor.title ?? BOT_MONITOR_LIST_COPY.untitledTask;
  const testId = `automations-panel-overview-monitor-${monitor.botId}-${monitor.taskId}`;
  const content = {
    icon: <BotGlyph value={identity?.glyph ?? { kind: 'default' }} size="xs" />,
    description: (
      <span className="block min-w-0 truncate">
        {BOT_MONITOR_LIST_COPY.kind} · {BOT_MONITOR_LIST_COPY.monitoredBy}{' '}
        <span className={REPLAY_MASK_CLASS}>
          {identity?.name ?? BOT_MONITOR_LIST_COPY.unnamedBot}
        </span>
        {held !== null && ` · ${BOT_HELD_TASK_COPY.status}`}
      </span>
    ),
    actionsReveal: !stop.failed,
    actions: stop.onStop ? (
      <Button
        variant="ghost"
        size="compact"
        data-testid={`${testId}-stop`}
        disabled={stop.pending}
        onClick={stop.onStop}
      >
        {BOT_MONITOR_LIST_COPY.stopMonitoring}
      </Button>
    ) : undefined,
    // Task titles are user-authored: masked for replay.
    children: (
      <span className={`${REPLAY_MASK_CLASS} min-w-0 truncate`}>{title}</span>
    ),
  };
  // Where the window cannot show the task, the row does not press.
  const row = onOpenTask ? (
    <ListRow
      {...content}
      data-testid={testId}
      title={BOT_MONITOR_LIST_COPY.openTask}
      onClick={(): void =>
        onOpenTask({ projectId: monitor.projectId, taskId: monitor.taskId })
      }
    />
  ) : (
    <ListRowStatic {...content} data-testid={testId} />
  );
  if (!stop.failed) return row;
  return (
    <>
      {row}
      <div className="px-3 pb-2">
        <FieldError id={errorId} announce data-testid={`${testId}-stop-failed`}>
          {BOT_MONITOR_LIST_COPY.stopFailed}
        </FieldError>
      </div>
    </>
  );
}

/** The Library's note when the monitors could not be read: no Stop. */
export function BotMonitorsUncheckedNote(): JSX.Element {
  return (
    <div
      className="flex items-center gap-2 px-3 py-2 text-xs fg-warning"
      data-testid="automations-panel-monitors-unchecked"
      role="status"
    >
      <WarningIcon size="sm" aria-hidden="true" />
      <span>{BOT_MONITOR_LIST_COPY.unchecked}</span>
    </div>
  );
}
