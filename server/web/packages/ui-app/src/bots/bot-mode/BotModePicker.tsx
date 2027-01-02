'use client';

import { useId, useState, type JSX, type RefObject } from 'react';
import type { BotMode, EffectiveBotMode } from '@canopy/protocol/bots/bot-mode';
import { isBotModeAbove } from '@canopy/protocol/bots/bot-mode';
import {
  Button,
  ComposerAccessPicker,
  ConfirmDialog,
  FieldError,
  Tooltip,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  AUTOPILOT_WILL,
  BOT_MODE_COPY,
  BOT_MODE_ICON,
  BOT_MODE_ORDER,
  botModeLabel,
  botModeLimitCopy,
  botModeSourceCopy,
  type BotModeOrgScope,
} from './bot-mode-copy';
import { botModeChoiceWrites, type BotModeView } from './BotModeDialog';
import type { BotModeScheduleImpactItem } from './BotModeScheduleImpact';

const PICKER_COPY = {
  tooltip: 'Bot mode, for all this Bot’s chats',
  compactPrefix: 'Bot mode',
  trigger: 'Bot mode, current mode',
  menu: 'Bot mode options',
} as const;

export interface BotModePickerProps {
  readonly botName: string;
  readonly view: BotModeView | null;
  readonly loadFailed: boolean;
  readonly saving: boolean;
  readonly saveFailed: boolean;
  readonly onRetry: () => void;
  readonly onChange: (mode: BotMode) => void;
  readonly onDismissFailure?: () => void;
  readonly menuAlignRef?: RefObject<HTMLElement | null>;
  readonly scheduleImpact?: (
    mode: BotMode,
  ) => readonly BotModeScheduleImpactItem[] | null;
  readonly onCheckSchedules?: () => void;
}

export function BotModePicker({
  botName,
  view,
  loadFailed,
  saving,
  saveFailed,
  onRetry,
  onChange,
  onDismissFailure,
  menuAlignRef,
  scheduleImpact,
  onCheckSchedules,
}: BotModePickerProps): JSX.Element | null {
  const [pending, setPending] = useState<BotMode | null>(null);
  const errorId = useId();
  const allowed = (mode: BotMode): boolean =>
    view !== null && (view.max === null || !isBotModeAbove(mode, view.max));
  if (pending !== null && !allowed(pending)) setPending(null);
  if (view === null)
    return loadFailed ? <BotModeUnavailable onRetry={onRetry} /> : null;
  const { org } = view;
  const stoppedBy = (
    mode: BotMode,
  ): readonly BotModeScheduleImpactItem[] | null => {
    if (
      scheduleImpact === undefined ||
      !isBotModeAbove(view.effective.mode, mode)
    )
      return [];
    const current = scheduleImpact(view.effective.mode);
    const next = scheduleImpact(mode);
    if (current === null || next === null) return null;
    const already = new Set(current.map((item) => item.id));
    return next.filter((item) => item.enabled && !already.has(item.id));
  };
  const apply = (mode: BotMode): void => {
    setPending(null);
    onChange(mode);
  };
  const stopped =
    pending === null || pending === 'autopilot' ? [] : stoppedBy(pending);
  const tooltip =
    view.effective.unconfirmed === true || view.effective.cappedByOrg
      ? `Bot mode, ${botModeSourceCopy(view.effective, org)}`
      : PICKER_COPY.tooltip;
  return (
    <>
      {saveFailed ? (
        <div className="self-center px-2">
          <FieldError announce id={errorId} data-testid="bot-mode-save-failed">
            Couldn’t save the mode
          </FieldError>
        </div>
      ) : null}
      <ComposerAccessPicker
        options={BOT_MODE_ORDER.map((mode) => {
          const aboveMax = !allowed(mode);
          return {
            value: mode,
            label: BOT_MODE_COPY[mode].label,
            description:
              aboveMax && org !== null
                ? botModeLimitCopy(org)
                : BOT_MODE_COPY[mode].summary,
            icon: BOT_MODE_ICON[mode],
            tone: 'secondary',
            disabled: aboveMax || saving,
          };
        })}
        mode={view.effective.mode}
        onChange={(mode): void => {
          if (mode === view.effective.mode) {
            onDismissFailure?.();
            return;
          }
          if (!botModeChoiceWrites(view, mode)) return;
          const stops = stoppedBy(mode);
          if (stops === null) onCheckSchedules?.();
          if (mode === 'autopilot' || stops === null || stops.length > 0)
            setPending(mode);
          else onChange(mode);
        }}
        copy={{ ...PICKER_COPY, tooltip }}
        testIdPrefix="bot-mode"
        hideTriggerIcon
        hideTriggerChevron
        {...(menuAlignRef === undefined ? {} : { menuAlignRef })}
        menuAlignEdge="right"
      />
      {pending === 'autopilot' ? (
        <ConfirmDialog
          title="Turn on Autopilot?"
          message={
            <>
              <span className={REPLAY_MASK_CLASS}>{botName}</span> will do these
              on its own, in all its chats:
            </>
          }
          confirmLabel="Turn on Autopilot"
          dataTestId="bot-mode-autopilot-dialog"
          confirmTestId="bot-mode-autopilot-confirm"
          cancelTestId="bot-mode-autopilot-cancel"
          onConfirm={(): void => apply('autopilot')}
          onCancel={(): void => setPending(null)}
        >
          <ul className="list-disc pl-5 text-s fg-secondary">
            {AUTOPILOT_WILL.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </ConfirmDialog>
      ) : pending !== null && allowed(pending) ? (
        <ConfirmDialog
          title={`Switch to ${botModeLabel(pending)}?`}
          message={
            stopped === null
              ? 'We couldn’t check all of this Bot’s schedules. Some may stop at a step that needs approval, because a scheduled run can’t ask you.'
              : stopped.length === 0
                ? 'None of this Bot’s schedules will stop because of this.'
                : 'These schedules will stop at a step that needs approval, because a scheduled run can’t ask you:'
          }
          confirmLabel="Switch mode"
          dataTestId="bot-mode-schedules-dialog"
          confirmTestId="bot-mode-schedules-confirm"
          cancelTestId="bot-mode-schedules-cancel"
          onConfirm={(): void => apply(pending)}
          onCancel={(): void => setPending(null)}
        >
          {stopped === null || stopped.length === 0 ? null : (
            <ul className="list-disc pl-5 text-s fg-secondary">
              {stopped.map((item) => (
                <li key={item.id}>
                  <span className={REPLAY_MASK_CLASS}>{item.name}</span> needs{' '}
                  {botModeLabel(item.requiredMode)}
                </li>
              ))}
            </ul>
          )}
        </ConfirmDialog>
      ) : null}
    </>
  );
}

function BotModeUnavailable({
  onRetry,
}: {
  readonly onRetry: () => void;
}): JSX.Element {
  return (
    <span className="flex items-center gap-1 pl-2 text-s fg-secondary">
      Couldn’t load Bot mode
      <Button
        variant="ghost"
        size="compact"
        onClick={onRetry}
        aria-label="Try again for Bot mode"
        data-testid="bot-mode-retry"
      >
        Try again
      </Button>
    </span>
  );
}

export interface BotModeReadOnlyView extends Pick<
  EffectiveBotMode,
  'mode' | 'source' | 'cappedByOrg' | 'unconfirmed'
> {
  readonly org: BotModeOrgScope | null;
}

export function BotModeReadOnlyLabel({
  view,
  onRetry,
}: {
  readonly view: BotModeReadOnlyView | null;
  readonly onRetry: () => void;
}): JSX.Element {
  if (view === null) return <BotModeUnavailable onRetry={onRetry} />;
  return (
    <Tooltip
      showOnTouch
      label={`Bot mode, ${botModeSourceCopy(view, view.org)}. Change it in the app on your computer`}
    >
      <span
        tabIndex={0}
        className="px-2 text-s fg-secondary"
        data-testid="bot-mode-effective"
      >
        {botModeLabel(view.mode)}
      </span>
    </Tooltip>
  );
}
