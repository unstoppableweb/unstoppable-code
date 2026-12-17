'use client';

import { useContext, type JSX, type RefObject } from 'react';
import type { BotMonitorStopOutcome, BotMonitoredTask } from '@canopy/app-core';
import type { BotMonitor } from '@canopy/protocol/canopy-core/core';
import type { BotMonitorTarget } from '@canopy/app-state/bots';
import {
  BotGlyph,
  Button,
  Tooltip,
  useBotIdentity,
} from '@canopy/ui-shared/components';
import {
  ArrowUpRightIcon,
  CircleStopIcon,
  WarningIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  BOT_HELD_TASK_COPY,
  BOT_MONITOR_LIST_COPY,
} from '../../../bots/bots-copy';
import { useStopBotMonitor } from '../../../bots/bot-monitors-context';
import { useBotHeldTask } from '../../../bots/bot-held-tasks-context';
import { DrawerRow } from './DrawerRow';
import { DrawerRowPresentationContext } from './drawer-presentation';

/**
 * A Bot's active monitors for the tray (BOTS-21, CAN-8332), from
 * `useBackgroundTrayBotMonitors`. Monitors are not watchers: they list in
 * the Watching group as their own row kind. `failed`: the monitors could not
 * be read, shown as one row with no Stop.
 */
export type BackgroundTrayBotMonitors =
  | {
      readonly status: 'ready';
      readonly monitors: readonly BotMonitor[];
      /** The person's Stop monitoring, through the Bot monitor service. */
      readonly onStop: (
        target: BotMonitorTarget,
      ) => Promise<BotMonitorStopOutcome>;
      /** Absent where this window cannot show the task: no Open. */
      readonly onOpenTask?: (task: BotMonitoredTask) => void;
    }
  | { readonly status: 'failed' };

/** The rows the tray lists for `monitors`. */
export function botMonitorTrayRowCount(
  monitors: BackgroundTrayBotMonitors | undefined,
): number {
  if (monitors === undefined) return 0;
  return monitors.status === 'failed' ? 1 : monitors.monitors.length;
}

/** The row's key, unique within a window's monitors. */
export function botMonitorRowKey(monitor: BotMonitorTarget): string {
  return `bot-monitor:${monitor.botId}:${monitor.projectId}:${monitor.taskId}`;
}

export function BotMonitorRow({
  monitor,
  onStop,
  onOpenTask,
  listRef,
}: {
  readonly monitor: BotMonitor;
  readonly onStop: (target: BotMonitorTarget) => Promise<BotMonitorStopOutcome>;
  readonly onOpenTask?: (task: BotMonitoredTask) => void;
  readonly listRef: RefObject<HTMLDivElement | null>;
}): JSX.Element {
  const identity = useBotIdentity(monitor.botId);
  const target: BotMonitorTarget = {
    botId: monitor.botId,
    projectId: monitor.projectId,
    taskId: monitor.taskId,
  };
  const stop = useStopBotMonitor(onStop, target);
  const held = useBotHeldTask(target, monitor.botId);
  // The legacy layout shows no status: the failure trails the row there.
  const legacy = useContext(DrawerRowPresentationContext) === 'legacy';
  const failure = stop.failed ? BOT_MONITOR_LIST_COPY.stopFailed : undefined;
  const testId = `background-tray-bot-monitor-${monitor.taskId}`;
  return (
    <DrawerRow
      rowKey={botMonitorRowKey(target)}
      testId={testId}
      glyph={
        <BotGlyph value={identity?.glyph ?? { kind: 'default' }} size="xs" />
      }
      // Task titles and Bot names are user-authored: masked for replay.
      name={
        <span className={REPLAY_MASK_CLASS}>
          {monitor.title ?? BOT_MONITOR_LIST_COPY.untitledTask}
        </span>
      }
      detail={
        <span>
          {BOT_MONITOR_LIST_COPY.monitoredBy}{' '}
          <span className={REPLAY_MASK_CLASS}>
            {identity?.name ?? BOT_MONITOR_LIST_COPY.unnamedBot}
          </span>
          {held !== null && ` · ${BOT_HELD_TASK_COPY.status}`}
        </span>
      }
      status={legacy ? undefined : failure}
      trailing={legacy ? failure : undefined}
      attention={stop.failed}
      listRef={listRef}
      topInset={0}
      action={
        <span className="flex items-center">
          {onOpenTask && (
            <Tooltip label={BOT_MONITOR_LIST_COPY.openTask}>
              <Button
                variant="ghost"
                size="compact"
                iconOnly
                aria-label={BOT_MONITOR_LIST_COPY.openTask}
                data-testid={`${testId}-open`}
                onClick={(): void =>
                  onOpenTask({
                    projectId: monitor.projectId,
                    taskId: monitor.taskId,
                  })
                }
              >
                <ArrowUpRightIcon size="sm" />
              </Button>
            </Tooltip>
          )}
          {stop.onStop && (
            <Tooltip label={BOT_MONITOR_LIST_COPY.stopMonitoring}>
              <Button
                variant="ghost"
                size="compact"
                iconOnly
                aria-label={BOT_MONITOR_LIST_COPY.stopMonitoring}
                data-testid={`${testId}-stop`}
                disabled={stop.pending}
                onClick={stop.onStop}
              >
                <CircleStopIcon size="sm" />
              </Button>
            </Tooltip>
          )}
        </span>
      }
    />
  );
}

/** The one row for monitors that could not be read: no Stop, no list. */
export function BotMonitorsUncheckedRow({
  listRef,
}: {
  readonly listRef: RefObject<HTMLDivElement | null>;
}): JSX.Element {
  return (
    <DrawerRow
      rowKey="bot-monitor:unchecked"
      testId="background-tray-bot-monitors-unchecked"
      glyph={<WarningIcon size="sm" className="fg-warning" />}
      name={BOT_MONITOR_LIST_COPY.unchecked}
      attention
      listRef={listRef}
      topInset={0}
    />
  );
}
