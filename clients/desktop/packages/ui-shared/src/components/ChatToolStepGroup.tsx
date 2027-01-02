'use client';

import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { StepTenseProvider } from './chat-look';
import {
  STEP_GROUP_BODY_CLASS,
  STEP_GROUP_INSET_NESTED_BODY_CLASS,
  STEP_GROUP_NESTED_BODY_CLASS,
  StepRow,
} from './chat/StepRow';
import { useHeldLiveActivity } from './chat/held-live-activity';
import type { ChatToolStepLive } from './chat/live-tool-activity';
import { TOOL_APPROVAL_WAITING_LABEL } from './chat/tool-approval-wait';
import { TurnOutcomeWords } from './chat/TurnOutcomeWords';

const WORDS_ARRIVING_MS = 400;
const LIVE_REVEAL_MS = 900;

export const ChatToolStepGroup = memo(function ChatToolStepGroup({
  summary,
  forceExpanded = false,
  forceExpandedFor,
  openRequest,
  thoughtsOnly = false,
  children,
  icon,
  failedCount = 0,
  blockedCount = 0,
  interruptedCount = 0,
  live,
  inset = true,
  bareChildren = false,
}: {
  summary: string;
  forceExpanded?: boolean;
  forceExpandedFor?: string;
  openRequest?: object;
  thoughtsOnly?: boolean;
  children?: ReactNode;
  icon?: ReactNode;
  failedCount?: number;
  blockedCount?: number;
  interruptedCount?: number;
  live?: ChatToolStepLive;
  inset?: boolean;
  bareChildren?: boolean;
}): JSX.Element {
  const [open, setOpen] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    if (openRequest) setOpen(true);
  }, [openRequest]);
  useLayoutEffect(() => {
    if (forceExpanded)
      setOpen((current) => (current === false ? null : current));
  }, [forceExpanded, forceExpandedFor]);

  const shown = useHeldLiveActivity(live);
  const wordsKey = shown === undefined ? 'summary' : `live:${shown.id ?? ''}`;
  const previous = useRef({ key: wordsKey, shown });
  const [arrival, setArrival] = useState<{
    key: string;
    from?: ReactNode;
  }>();
  useLayoutEffect(() => {
    const last = previous.current;
    previous.current = { key: wordsKey, shown };
    if (shown?.waiting || last.shown?.waiting) {
      setArrival(undefined);
    } else if (last.key !== wordsKey) {
      setArrival({
        key: wordsKey,
        from: shown && last.shown && (
          <StepTenseProvider value="running">
            {last.shown.label}
          </StepTenseProvider>
        ),
      });
    }
  }, [wordsKey, shown]);
  useEffect(() => {
    if (!arrival) return undefined;
    const timer = window.setTimeout(
      () => setArrival(undefined),
      arrival.from ? LIVE_REVEAL_MS : WORDS_ARRIVING_MS,
    );
    return (): void => window.clearTimeout(timer);
  }, [arrival]);
  const reveal =
    arrival?.key === wordsKey && arrival.from ? arrival : undefined;
  const arriving = arrival?.key === wordsKey && !reveal ? '' : undefined;

  if (thoughtsOnly && !live) {
    return (
      <div className={STEP_GROUP_BODY_CLASS} data-testid="chat-tool-step-live">
        {children}
      </div>
    );
  }
  const isOpen = open ?? forceExpanded;
  const expandable = children !== undefined && children !== null;
  const waiting = shown?.waiting === true;
  return (
    <div
      data-testid="chat-tool-step-group"
      data-chat-disclosure=""
      data-live={live === undefined ? undefined : ''}
      data-tool-approval={waiting ? 'waiting' : undefined}
    >
      <div
        className={`flex min-w-0 max-w-full${inset ? ' px-3' : ''}${shown !== undefined ? ' min-h-8 items-center' : ''}`}
      >
        <StepRow
          step={shown !== undefined}
          icon={shown === undefined ? icon : shown.icon}
          label={
            <span
              key={wordsKey}
              className="canopy-step-words"
              data-arriving={arriving}
              data-testid="chat-tool-step-summary"
            >
              {shown === undefined ? (
                summary
              ) : (
                <StepTenseProvider value={waiting ? 'waiting' : 'running'}>
                  {shown.label}
                </StepTenseProvider>
              )}
            </span>
          }
          status={
            waiting ? (
              <span data-testid="chat-tool-step-waiting">
                {TOOL_APPROVAL_WAITING_LABEL}
              </span>
            ) : shown === undefined &&
              (blockedCount > 0 || failedCount > 0 || interruptedCount > 0) ? (
              <TurnOutcomeWords
                outcomes={{
                  blocked: blockedCount,
                  failed: failedCount,
                  interrupted: interruptedCount,
                }}
                entryTestIdPrefix="chat-tool-step"
              />
            ) : undefined
          }
          running={shown !== undefined && !waiting}
          reveal={reveal}
          expandable={expandable}
          isOpen={isOpen}
          onToggle={(): void => setOpen(!isOpen)}
        />
      </div>
      {isOpen && expandable ? (
        <div
          className={
            inset && bareChildren
              ? STEP_GROUP_INSET_NESTED_BODY_CLASS
              : STEP_GROUP_NESTED_BODY_CLASS
          }
          data-chat-reveal-body=""
        >
          {children}
        </div>
      ) : null}
    </div>
  );
});
