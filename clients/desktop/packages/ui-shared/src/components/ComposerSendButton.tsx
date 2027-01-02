import { ControlButton } from '../primitives/Button';
import type { JSX, KeyboardEvent } from 'react';
import { ArrowUp, StopFilledIcon } from '../icons/AppIcons';
import { LoadingSpinner } from '../primitives/LoadingSpinner';
import { TerminalRunButton } from './TerminalComposerMode';
import { Tooltip, type TooltipShortcutRow } from '../primitives/Tooltip';
import { matchesShortcut } from '../lib/shortcuts';
import {
  COMPOSER_STOPPING_LABEL,
  COMPOSER_STOPPING_WAITING_FOR_WAKE_LABEL,
} from './composer-send-button-copy';
import type { ComposerSendButtonTapTarget } from '../primitives/control-button-shared';
export type { ComposerSendButtonTapTarget } from '../primitives/control-button-shared';

export type ComposerSendButtonProps =
  | {
      kind: 'terminal';
      onRun: () => void;
      disabled: boolean;
      failed?: boolean;
      dataTestId?: string;
      tapTarget?: ComposerSendButtonTapTarget;
    }
  | {
      kind: 'stop';
      onStop: () => void;
      pending?: boolean;
      armed?: boolean;
      shortcutReady?: boolean;
      disabled?: boolean;
      stopping?: boolean;
      stopSent?: boolean;
      stopRetryable?: boolean;
      stopWaitsForWake?: boolean;
      dataTestId?: string;
      tapTarget?: ComposerSendButtonTapTarget;
    }
  | {
      kind: 'send';
      onSend: () => void;
      disabled: boolean;
      pending: boolean;
      blockedReason?: string;
      actionLabel?: string;
      moreShortcuts?: readonly TooltipShortcutRow[];
      onSendOtherWay?: () => void;
      tone?: 'accent' | 'neutral';
      dataTestId?: string;
      tapTarget?: ComposerSendButtonTapTarget;
    };

export function ComposerSendButton(
  props: ComposerSendButtonProps,
): JSX.Element {
  const tapTarget = props.tapTarget ?? 'compact';

  if (props.kind === 'terminal') {
    return (
      <TerminalRunButton
        onRun={props.onRun}
        disabled={props.disabled}
        failed={props.failed === true}
        dataTestId={props.dataTestId}
        tapTarget={tapTarget}
      />
    );
  }

  if (props.kind === 'stop')
    return <ComposerStopButton {...props} tapTarget={tapTarget} />;

  const {
    onSend,
    disabled,
    pending,
    blockedReason,
    actionLabel = 'Send',
    moreShortcuts,
    onSendOtherWay,
    tone = 'accent',
    dataTestId,
  } = props;
  return (
    <Tooltip
      label={blockedReason ?? (pending ? 'Updating model' : actionLabel)}
      {...(blockedReason || pending
        ? {}
        : {
            shortcut: '↵',
            ...(moreShortcuts ? { moreShortcuts } : {}),
          })}
    >
      <ControlButton
        type="button"
        onClick={onSend}
        {...(onSendOtherWay
          ? {
              onKeyDown: (event: KeyboardEvent<HTMLButtonElement>): void => {
                if (!matchesShortcut(event, 'send-message-other-way')) return;
                event.preventDefault();
                onSendOtherWay();
              },
            }
          : {})}
        disabled={disabled || pending}
        presentation="composer-send"
        appearance={{ tapTarget, tone }}
        aria-label="Send message"
        aria-busy={pending}
        data-testid={dataTestId}
      >
        {pending ? (
          <LoadingSpinner dataTestId="chat-model-change-pending" decorative />
        ) : (
          <ArrowUp width={16} height={16} aria-hidden />
        )}
      </ControlButton>
    </Tooltip>
  );
}

type ComposerStopButtonProps = Extract<
  ComposerSendButtonProps,
  { kind: 'stop' }
> & { readonly tapTarget: ComposerSendButtonTapTarget };

function ComposerStopButton(props: ComposerStopButtonProps): JSX.Element {
  const { tapTarget } = props;
  const pending = props.pending ?? false;
  const stopSent = !pending && (props.stopSent ?? false);
  const stopping = stopSent || (!pending && (props.stopping ?? false));
  const waiting = !stopSent && stopping && !(props.stopRetryable ?? false);
  const armed = props.armed ?? false;
  const shortcutReady = props.shortcutReady ?? false;
  const showArmed = armed && !pending && !stopping;
  const label = pending
    ? 'Updating model'
    : stopping
      ? props.stopWaitsForWake === true
        ? COMPOSER_STOPPING_WAITING_FOR_WAKE_LABEL
        : COMPOSER_STOPPING_LABEL
      : showArmed
        ? 'Press Esc again to stop'
        : 'Stop generation';
  return (
    <Tooltip label={label}>
      <ControlButton
        type="button"
        onClick={(event) => {
          const endsDoubleClick = event.detail > 1;
          if (!endsDoubleClick) props.onStop();
        }}
        data-testid={props.dataTestId}
        disabled={pending || waiting || (props.disabled ?? false)}
        aria-busy={pending || stopping}
        data-cancel-shortcut-ready={shortcutReady || undefined}
        data-cancel-armed={armed || undefined}
        presentation="composer-stop"
        appearance={{ tapTarget, showArmed }}
        aria-label={pending ? 'Stop generation' : label}
      >
        {pending ? (
          <LoadingSpinner dataTestId="chat-model-change-pending" decorative />
        ) : waiting || stopSent ? (
          <LoadingSpinner dataTestId="chat-stop-pending" decorative />
        ) : (
          <>
            <StopFilledIcon size={16} aria-hidden />
            {showArmed && (
              <span className="text-s font-medium leading-none">Esc</span>
            )}
          </>
        )}
      </ControlButton>
    </Tooltip>
  );
}
