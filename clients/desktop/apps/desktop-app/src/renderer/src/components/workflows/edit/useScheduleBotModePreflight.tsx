import { useCallback, useMemo, useState, type ReactNode } from 'react';
import {
  botModeReadiness,
  type BotModeReadiness,
} from '@canopy/protocol/bots/bot-mode-step-block';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { botModeReadinessCopy } from '@canopy/ui-app/bots';
import {
  DUPLICATE_WORKFLOW_TO_RUN_AS_YOURS,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { requestBotModeReview } from '@/lib/bots/bot-mode-review';
import {
  useDesktopBotModes,
  useDesktopBotModesEnabled,
} from '@/lib/bots/desktop-bot-mode';
import { botNameForId } from '@/stores/chat/bot-chat-names';

export interface ScheduleBotModePreflight {
  /** What the gate will meet when `activity`'s runs start, now. */
  readonly readinessOf: (
    activity: ScheduledActivity | null,
  ) => BotModeReadiness;
  /**
   * Whether turning `key` on waits for the person instead: its runs would
   * stop at a step its Bot's mode needs approval for. The row stays paused
   * and its notice offers the choices.
   */
  readonly holdsTurnOn: (
    key: string,
    activity: ScheduledActivity | null,
  ) => boolean;
  /** The row's notice, or null when its runs can go ahead. */
  readonly notice: (input: {
    readonly key: string;
    readonly activity: ScheduledActivity | null;
    readonly enabled: boolean;
    readonly workflowName: string;
    readonly onDuplicate?: () => void;
  }) => ReactNode;
  /** The row was turned on anyway, or its draft went away. */
  readonly release: (key: string) => void;
}

/**
 * CAN-10162 R5: the Trigger tab's preflight. Each schedule a Bot wrote reads
 * the facts main projects (`botModeRun`) against its Bots' modes now, so a
 * mode changed after the schedule was saved shows at once. Turning such a
 * schedule on keeps it paused until the person chooses: Review Bot mode,
 * keep it paused, run the workflow as theirs (Duplicate), or turn it on
 * anyway. Nothing here changes a mode or decides a run; the gate still
 * decides each step when it runs.
 */
export function useScheduleBotModePreflight(
  activities: readonly (ScheduledActivity | null)[],
  toggle: (key: string, enabled: boolean) => void,
): ScheduleBotModePreflight {
  const enabled = useDesktopBotModesEnabled();
  const botIds = useMemo(
    () => activities.flatMap((activity) => activity?.botModeRun?.bots ?? []),
    [activities],
  );
  const modes = useDesktopBotModes(botIds, enabled);
  const [held, setHeld] = useState<ReadonlySet<string>>(new Set());

  const readinessOf = useCallback(
    (activity: ScheduledActivity | null): BotModeReadiness =>
      enabled
        ? botModeReadiness(activity?.botModeRun, (botId) => modes.get(botId))
        : { kind: 'ready' },
    [enabled, modes],
  );

  const release = useCallback((key: string): void => {
    setHeld((current) => {
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  }, []);

  const holdsTurnOn = useCallback(
    (key: string, activity: ScheduledActivity | null): boolean => {
      if (readinessOf(activity).kind !== 'needs-mode') return false;
      setHeld((current) => new Set(current).add(key));
      return true;
    },
    [readinessOf],
  );

  const notice = useCallback(
    ({
      key,
      activity,
      enabled: on,
      workflowName,
      onDuplicate,
    }: Parameters<ScheduleBotModePreflight['notice']>[0]): ReactNode => {
      const readiness = readinessOf(activity);
      const botId =
        readiness.kind === 'needs-mode' || readiness.kind === 'checked-at-run'
          ? readiness.botId
          : null;
      const botName = botId === null ? null : botNameForId(botId);
      const copy = botModeReadinessCopy(readiness, botName);
      if (copy === null || botId === null) return null;
      if (readiness.kind !== 'needs-mode')
        return (
          <Notice
            intent="neutral"
            title={<span className={REPLAY_MASK_CLASS}>{copy.title}</span>}
            data-testid="workflow-schedule-bot-mode"
            data-readiness={readiness.kind}
          >
            <span className={REPLAY_MASK_CLASS}>{copy.body}</span>
          </Notice>
        );
      const asked = held.has(key) && !on;
      return (
        <Notice
          intent="attention"
          title={<span className={REPLAY_MASK_CLASS}>{copy.title}</span>}
          data-testid="workflow-schedule-bot-mode"
          data-readiness={readiness.kind}
          actions={
            <>
              {onDuplicate === undefined ? null : (
                <NoticeButton
                  onClick={onDuplicate}
                  data-testid="workflow-schedule-bot-mode-duplicate"
                >
                  Duplicate
                </NoticeButton>
              )}
              {on ? (
                <NoticeButton
                  onClick={(): void => toggle(key, false)}
                  data-testid="workflow-schedule-bot-mode-pause"
                >
                  Pause
                </NoticeButton>
              ) : asked ? (
                <NoticeButton
                  onClick={(): void => {
                    release(key);
                    toggle(key, true);
                  }}
                  data-testid="workflow-schedule-bot-mode-turn-on"
                >
                  Turn on anyway
                </NoticeButton>
              ) : null}
              <NoticeButton
                variant="primary"
                onClick={(): void =>
                  requestBotModeReview({ botId, workflowName })
                }
                data-testid="workflow-schedule-bot-mode-review"
              >
                Review Bot mode
              </NoticeButton>
            </>
          }
        >
          {/* Names the person's Bot and the workflow's own steps. */}
          <span className={REPLAY_MASK_CLASS}>{copy.body}</span>{' '}
          {asked
            ? 'It stays paused until you choose.'
            : on
              ? 'Pause it until the mode allows these steps.'
              : 'Keep it paused until the mode allows these steps.'}
          {onDuplicate === undefined
            ? ''
            : ` Or ${DUPLICATE_WORKFLOW_TO_RUN_AS_YOURS.charAt(0).toLowerCase()}${DUPLICATE_WORKFLOW_TO_RUN_AS_YOURS.slice(1)}`}
        </Notice>
      );
    },
    [held, readinessOf, release, toggle],
  );

  return useMemo(
    () => ({ readinessOf, holdsTurnOn, notice, release }),
    [readinessOf, holdsTurnOn, notice, release],
  );
}
