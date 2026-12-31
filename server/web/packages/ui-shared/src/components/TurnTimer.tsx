import {
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type ComponentPropsWithoutRef,
} from 'react';
import { ChatToolStepGroup } from './ChatToolStepGroup';
import { ChatCopyAction } from './chat/ChatCopyAction';
import { liveThinkingActivity } from './chat/live-tool-activity';
import { PlanCopyAction, type PlanCopyState } from './chat/PlanCopyAction';
import type { TurnCompletionStatus } from './chat/turn-completion-status';
import { useTurnTextDrawing } from './streaming-text';
import { Tooltip } from '../primitives/Tooltip';
import {
  completionStampTooltip,
  formatCompletionTimestamp,
} from '../lib/format-completion-timestamp';
import { CHAT_META_TEXT_CLASS } from '../primitives/control-button-shared';

export interface TurnTimerProps {
  startedAt?: number;
  finishedAt?: number | null;
  pausedAt?: number | null;
  resumedAt?: number | null;
  accumulatedPausedDurationMs?: number;
  waitingForUser?: boolean;
  isStreaming?: boolean;
  trailing?: ReactNode;
  liveLine?: ReactNode;
  stampAccessory?: ReactNode;
  copyText?: string;
  planCopy?: PlanCopyState;
  readAloud?: ReactNode;
  moreMenu?: ReactNode;
  modelLabel?: string;
  inset?: boolean;
  hostTurnGap?: boolean;
  workingLabel?: string;
  completionStatus?: TurnCompletionStatus;
  outcomeInHeader?: boolean;
}

const TURN_COMPLETION_LABELS: Record<TurnCompletionStatus, string> = {
  complete: 'Completed',
  failed: 'Failed',
  cancelled: 'Stopped',
  interrupted: 'Interrupted',
};

const ROW_REVEAL_CLASSNAME =
  'opacity-0 group-hover/turn:opacity-100 group-data-[hover]/turn:opacity-100 group-focus-within/turn:opacity-100 group-data-[focus-within]/footer:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100';

function turnFooterRevealClassName(
  completed: boolean,
  completionStatus: TurnTimerProps['completionStatus'] = 'complete',
  alwaysVisible = false,
): string {
  return completed && completionStatus === 'complete' && !alwaysVisible
    ? ROW_REVEAL_CLASSNAME
    : '';
}

export function TurnFooterReveal({
  completed,
  completionStatus,
  alwaysVisible = false,
  children,
  ...props
}: Omit<ComponentPropsWithoutRef<'span'>, 'className'> & {
  completed: boolean;
  completionStatus?: TurnTimerProps['completionStatus'];
  alwaysVisible?: boolean;
}): JSX.Element {
  const reveal = turnFooterRevealClassName(
    completed,
    completionStatus,
    alwaysVisible,
  );
  return (
    <span
      {...props}
      className={`flex items-center gap-0.5 pointer-coarse:gap-4${reveal ? ` ${reveal}` : ''}`}
    >
      {children}
    </span>
  );
}

const FOCUS_RECHECK_EVENTS = [
  'click',
  'focusin',
  'pointerdown',
  'keydown',
  'keyup',
];

const CLEAN_TURN_FOOTER_CONTROLS_CLASSNAME = '[&_svg]:size-3.5';

export function TurnFooterRow({
  variant = 'timer',
  inset = false,
  hostTurnGap = false,
  children,
  ...props
}: Omit<
  ComponentPropsWithoutRef<'div'>,
  'className' | 'onFocusCapture' | 'onBlurCapture'
> & {
  variant?: 'timer' | 'actions';
  inset?: boolean;
  hostTurnGap?: boolean;
}): JSX.Element {
  const [focusWithin, setFocusWithin] = useState(false);
  const focusedRef = useRef<Element | null>(null);
  useEffect(() => {
    if (!focusWithin) return undefined;
    const ownerDocument = focusedRef.current?.ownerDocument ?? document;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const recheck = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        const focused = focusedRef.current;
        if (
          focused?.isConnected === true &&
          focused.ownerDocument.activeElement === focused
        )
          return;
        focusedRef.current = null;
        setFocusWithin(false);
      }, 0);
    };
    for (const type of FOCUS_RECHECK_EVENTS)
      ownerDocument.addEventListener(type, recheck, true);
    return (): void => {
      for (const type of FOCUS_RECHECK_EVENTS)
        ownerDocument.removeEventListener(type, recheck, true);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [focusWithin]);

  const className =
    variant === 'actions'
      ? `group/footer flex justify-end gap-0.5 pointer-coarse:gap-4 ${CLEAN_TURN_FOOTER_CONTROLS_CLASSNAME}`
      : `group/footer flex min-h-7 box-content items-center gap-1.5 pointer-coarse:gap-4 ${CHAT_META_TEXT_CLASS} ${inset ? 'px-3' : ''} ${hostTurnGap ? 'pb-3' : 'pb-5'} ${CLEAN_TURN_FOOTER_CONTROLS_CLASSNAME}`;
  return (
    <div
      {...props}
      data-focus-within={focusWithin ? '' : undefined}
      className={`${className} content-auto group-hover/turn:content-visible group-data-[hover]/turn:content-visible focus-within:content-visible data-[focus-within]:content-visible pointer-coarse:content-visible [@media(hover:none)]:content-visible`}
      style={{
        ...props.style,
        containIntrinsicSize: 'auto 28px',
      }}
      onFocusCapture={(event): void => {
        focusedRef.current = event.target;
        setFocusWithin(true);
      }}
      onBlurCapture={(): void => setFocusWithin(false)}
    >
      {children}
    </div>
  );
}

export function getElapsedSecond(
  startedAt: number | undefined,
  finishedAt: number | null | undefined,
  pausedAt?: number | null,
  resumedAt?: number | null,
  accumulatedPausedDurationMs?: number,
): number | null {
  if (
    startedAt == null ||
    [
      startedAt,
      finishedAt,
      pausedAt,
      resumedAt,
      accumulatedPausedDurationMs,
    ].some((value) => value != null && !Number.isFinite(value))
  )
    return null;
  const endAt = finishedAt ?? Date.now();
  const completedPauseMs =
    typeof accumulatedPausedDurationMs === 'number'
      ? Math.max(0, accumulatedPausedDurationMs)
      : pausedAt != null && resumedAt != null
        ? Math.max(0, resumedAt - Math.max(startedAt, pausedAt))
        : 0;
  const activePauseMs =
    pausedAt == null || resumedAt != null
      ? 0
      : Math.max(0, endAt - Math.max(startedAt, pausedAt));
  return Math.max(
    0,
    Math.floor((endAt - startedAt - completedPauseMs - activePauseMs) / 1000),
  );
}

function useCompletionStampLabel(timestamp: number | null): string | null {
  const [label, setLabel] = useState<string | null>(() =>
    timestamp != null ? formatCompletionTimestamp(timestamp) : null,
  );

  useEffect((): (() => void) | undefined => {
    if (timestamp == null) {
      setLabel(null);
      return undefined;
    }
    setLabel(formatCompletionTimestamp(timestamp));
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = (): void => {
      const ageMs = Date.now() - timestamp;
      const delay =
        ageMs < 60_000
          ? Math.max(60_000 - ageMs, 1_000)
          : ageMs < 3_600_000
            ? 30_000
            : 60_000;
      timer = setTimeout((): void => {
        setLabel(formatCompletionTimestamp(timestamp));
        arm();
      }, delay);
    };
    arm();
    return (): void => {
      if (timer != null) clearTimeout(timer);
    };
  }, [timestamp]);

  return timestamp != null ? label : null;
}

export function isTurnTimerPaused({
  finishedAt,
  pausedAt,
  resumedAt,
  waitingForUser,
}: {
  finishedAt?: number | null;
  pausedAt?: number | null;
  resumedAt?: number | null;
  waitingForUser?: boolean;
}): boolean {
  return (
    finishedAt == null &&
    ((pausedAt != null && resumedAt == null) || waitingForUser === true)
  );
}

function completedPauseMs(
  startedAt: number,
  pausedAt: number | null | undefined,
  resumedAt: number | null | undefined,
  accumulatedPausedDurationMs: number | undefined,
): number {
  if (typeof accumulatedPausedDurationMs === 'number')
    return Math.max(0, accumulatedPausedDurationMs);
  return pausedAt != null && resumedAt != null
    ? Math.max(0, resumedAt - Math.max(startedAt, pausedAt))
    : 0;
}

export function useTurnElapsedSecond({
  startedAt,
  finishedAt,
  pausedAt,
  resumedAt,
  accumulatedPausedDurationMs,
  waitingForUser = false,
  live,
}: {
  startedAt?: number;
  finishedAt?: number | null;
  pausedAt?: number | null;
  resumedAt?: number | null;
  accumulatedPausedDurationMs?: number;
  waitingForUser?: boolean;
  live: boolean;
}): number | null {
  const hostWaitOnly =
    waitingForUser &&
    startedAt != null &&
    finishedAt == null &&
    !(pausedAt != null && resumedAt == null);
  const waitBoundaryRef = useRef<{ startedAt: number; atMs: number } | null>(
    null,
  );
  const [displayedSecond, setDisplayedSecond] = useState(() =>
    getElapsedSecond(
      startedAt,
      finishedAt,
      pausedAt,
      resumedAt,
      accumulatedPausedDurationMs,
    ),
  );
  const displayedSecondRef = useRef(displayedSecond);

  useEffect(() => {
    displayedSecondRef.current = displayedSecond;
  }, [displayedSecond]);

  useEffect((): (() => void) => {
    let effectivePausedAt = pausedAt;
    let effectiveResumedAt = resumedAt;
    let effectivePausedDurationMs = accumulatedPausedDurationMs;
    if (hostWaitOnly && startedAt != null) {
      let boundary =
        waitBoundaryRef.current?.startedAt === startedAt
          ? waitBoundaryRef.current.atMs
          : Date.now();
      if (
        pausedAt != null &&
        resumedAt != null &&
        pausedAt <= boundary &&
        resumedAt > boundary
      ) {
        boundary = resumedAt;
      }
      waitBoundaryRef.current = { startedAt, atMs: boundary };
      effectivePausedDurationMs = completedPauseMs(
        startedAt,
        pausedAt,
        resumedAt,
        accumulatedPausedDurationMs,
      );
      effectivePausedAt = boundary;
      effectiveResumedAt = null;
    } else {
      waitBoundaryRef.current = null;
    }

    const initial = getElapsedSecond(
      startedAt,
      live ? null : (finishedAt ?? effectivePausedAt),
      effectivePausedAt,
      effectiveResumedAt,
      effectivePausedDurationMs,
    );
    if (displayedSecondRef.current !== initial) {
      displayedSecondRef.current = initial;
      setDisplayedSecond(initial);
    }

    if (!live || startedAt == null || initial === null) {
      return (): void => undefined;
    }
    const origin =
      startedAt +
      completedPauseMs(
        startedAt,
        pausedAt,
        resumedAt,
        accumulatedPausedDurationMs,
      );
    let timeout: ReturnType<typeof setTimeout>;
    const tick = (): void => {
      const next = getElapsedSecond(
        startedAt,
        null,
        pausedAt,
        resumedAt,
        accumulatedPausedDurationMs,
      );
      if (displayedSecondRef.current !== next) {
        displayedSecondRef.current = next;
        setDisplayedSecond(next);
      }
      if (next !== null) schedule(next);
    };
    function schedule(second: number): void {
      const delay = origin + (second + 1) * 1000 - Date.now();
      timeout = setTimeout(tick, Math.min(1000, Math.max(1, delay)));
    }
    schedule(initial);
    return (): void => clearTimeout(timeout);
  }, [
    accumulatedPausedDurationMs,
    finishedAt,
    hostWaitOnly,
    live,
    pausedAt,
    resumedAt,
    startedAt,
  ]);

  return displayedSecond;
}

export const TURN_WAITING_LABEL = 'Waiting for you';

export function formatTurnElapsed(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remaining = seconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(remaining).padStart(2, '0')}`;
  }
  return `${minutes}:${String(remaining).padStart(2, '0')}`;
}

export function TurnTimer({
  startedAt,
  finishedAt,
  pausedAt,
  resumedAt,
  accumulatedPausedDurationMs,
  waitingForUser,
  isStreaming,
  trailing,
  liveLine,
  stampAccessory,
  copyText,
  planCopy,
  readAloud,
  moreMenu,
  modelLabel,
  inset = false,
  hostTurnGap = false,
  workingLabel,
  completionStatus = 'complete',
  outcomeInHeader = false,
}: TurnTimerProps): JSX.Element {
  const resolvedWorkingLabel = workingLabel ?? 'Working…';
  const textDrawing = useTurnTextDrawing();
  const paused = isTurnTimerPaused({
    finishedAt,
    pausedAt,
    resumedAt,
    waitingForUser,
  });
  const live =
    finishedAt == null &&
    !paused &&
    (isStreaming === undefined ? finishedAt == null : isStreaming === true);
  const displayedSecond = useTurnElapsedSecond({
    startedAt,
    finishedAt,
    pausedAt,
    resumedAt,
    accumulatedPausedDurationMs,
    waitingForUser,
    live,
  });

  const completionLabel = TURN_COMPLETION_LABELS[completionStatus];
  let label: string;
  if (displayedSecond != null) {
    const formatted = formatTurnElapsed(displayedSecond);
    label = live
      ? `${resolvedWorkingLabel} ${formatted}`
      : paused
        ? `${TURN_WAITING_LABEL} · ${formatted}`
        : `${completionLabel} ${completionStatus === 'complete' ? 'in' : 'after'} ${formatted}`;
  } else {
    label = live
      ? resolvedWorkingLabel
      : paused
        ? TURN_WAITING_LABEL
        : completionLabel;
  }

  const state: 'live' | 'paused' | 'completed' = live
    ? 'live'
    : paused
      ? 'paused'
      : 'completed';

  const completedAtMs =
    state === 'completed' && finishedAt != null ? finishedAt : null;
  const completedTitle =
    completedAtMs != null
      ? `${completionLabel} at ${new Date(completedAtMs).toLocaleString()}`
      : undefined;
  const relativeLabel = useCompletionStampLabel(completedAtMs);
  const reveal = turnFooterRevealClassName(
    state === 'completed',
    completionStatus,
    true,
  );
  const replyToCopy =
    state === 'completed' && copyText !== undefined && copyText.trim() !== ''
      ? copyText
      : undefined;
  const copyAction =
    state !== 'completed' ? undefined : planCopy !== undefined ? (
      <PlanCopyAction
        state={planCopy}
        appearance="footer"
        dataTestId="turn-copy-plan"
      />
    ) : replyToCopy !== undefined ? (
      <ChatCopyAction text={replyToCopy} dataTestId="turn-copy-message" />
    ) : undefined;
  const readAloudAction = state === 'completed' ? readAloud : undefined;
  const outcomeShown =
    !outcomeInHeader &&
    state === 'completed' &&
    completionStatus !== 'complete';

  if (state !== 'completed' || textDrawing) {
    return (
      <TurnFooterRow
        hostTurnGap={hostTurnGap}
        data-testid="turn-timer"
        data-state={state}
        data-text-drawing={state === 'completed' ? '' : undefined}
      >
        <div className="min-w-0 flex-1">
          {state === 'completed' ? null : liveLine !== undefined ? (
            liveLine
          ) : state !== 'live' ? null : (
            <ChatToolStepGroup
              summary=""
              inset={inset}
              live={liveThinkingActivity(workingLabel)}
            />
          )}
        </div>
      </TurnFooterRow>
    );
  }

  return (
    <TurnFooterRow
      inset={inset}
      hostTurnGap={hostTurnGap}
      data-testid="turn-timer"
      data-state={state}
    >
      {outcomeShown && (
        <span
          data-testid="turn-timer-label"
          className="min-w-0 truncate whitespace-nowrap tabular-nums"
          title={completedTitle}
        >
          {label}
        </span>
      )}

      {(copyAction !== undefined ||
        readAloudAction != null ||
        stampAccessory != null ||
        trailing != null ||
        moreMenu != null) && (
        <span
          data-testid="turn-actions"
          className={`flex items-center gap-0.5 pointer-coarse:gap-4${outcomeShown ? '' : ' -ml-1.75'}`}
        >
          {copyAction}
          {readAloudAction}
          <span
            data-testid="turn-actions-reveal"
            className={`flex items-center gap-0.5 pointer-coarse:gap-4${reveal ? ` ${reveal}` : ''}`}
          >
            {trailing}
            {moreMenu}
            {stampAccessory != null && (
              <span
                data-testid="turn-timer-stamp-accessory"
                className="flex shrink-0 items-center gap-0.5 pointer-coarse:gap-4"
              >
                {stampAccessory}
              </span>
            )}
          </span>
        </span>
      )}
      {relativeLabel != null &&
        completedAtMs != null &&
        ((): JSX.Element => {
          const stamp = (
            <span
              data-testid="turn-timer-relative"
              className={`pl-1 shrink-0 whitespace-nowrap proportional-nums ${CHAT_META_TEXT_CLASS} ${reveal}`}
            >
              {relativeLabel}
            </span>
          );
          const hover = completionStampTooltip(completedAtMs, modelLabel);
          return hover === undefined ? (
            stamp
          ) : (
            <Tooltip label={hover}>{stamp}</Tooltip>
          );
        })()}
    </TurnFooterRow>
  );
}

export function AgentSentStampLine({
  timestamp,
  actions,
}: {
  timestamp: number;
  actions?: ReactNode;
}): JSX.Element | null {
  const validTime = !Number.isNaN(new Date(timestamp).getTime());
  const relativeLabel = useCompletionStampLabel(validTime ? timestamp : null);
  const hover = validTime
    ? completionStampTooltip(timestamp, undefined)
    : undefined;
  if (relativeLabel == null && actions == null) return null;
  const stamp =
    relativeLabel == null ? null : (
      <span
        data-testid="agent-sent-stamp-relative"
        className={`shrink-0 whitespace-nowrap proportional-nums peer-[:not(:empty)]:pl-1 ${CHAT_META_TEXT_CLASS}`}
      >
        {relativeLabel}
      </span>
    );
  return (
    <div className="pt-2 [.gap-2>&]:pt-0">
      <TurnFooterRow inset={true} data-testid="agent-sent-stamp">
        <span
          data-testid="agent-sent-stamp-actions"
          className="peer -ml-1.75 flex items-center gap-0.5 empty:hidden pointer-coarse:gap-4"
        >
          {actions}
        </span>
        {stamp === null ? null : hover === undefined ? (
          stamp
        ) : (
          <Tooltip label={hover}>{stamp}</Tooltip>
        )}
      </TurnFooterRow>
    </div>
  );
}
