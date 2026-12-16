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

/** Clear each mark after its last frame, even when offscreen CSS is paused. */
const WORDS_ARRIVING_MS = 400;
const LIVE_REVEAL_MS = 900;

/**
 * One transcript row standing in for a run of agent steps (tool calls, and
 * thinking when the host counts it). Closed, it reads like "Searched 3 times,
 * read 4 files". A live call takes the summary's place. Opening the row
 * shows every step (`children`), which keeps updating while the turn runs.
 *
 * Under the clean chat look a run is every step between two replies, drawn
 * as one closed line (see `groupCleanSteps`).
 */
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
  /** Plain-words summary of every step in the run. */
  summary: string;
  /**
   * Opens the group without changing its saved state (search reveal). A
   * click still wins: the person can close a group a search opened.
   */
  forceExpanded?: boolean;
  /**
   * Which hit forced the group open. A new hit opens a group the person
   * closed during an earlier one, even when both hits sit in this group.
   */
  forceExpandedFor?: string;
  /**
   * Opens the group as saved state once per new object, so a host can reveal
   * a step and the person can still close the group.
   */
  openRequest?: object;
  /** Keep completed thoughts directly expandable when no other steps ran. */
  thoughtsOnly?: boolean;
  /** Every step in the run, rendered when the group is open. */
  children?: ReactNode;
  /**
   * The run's kind of step. Under the clean chat look the group leads with
   * it, like a step row.
   */
  icon?: ReactNode;
  /** Clean chat look: how many steps ran into an error, said quietly after the words. */
  failedCount?: number;
  /**
   * Clean chat look: how many steps an approval rule or the person stopped
   * before they ran, said before the failures ("· 2 blocked · 1 failed").
   */
  blockedCount?: number;
  /**
   * Clean chat look: how many steps were cut off without a result, said
   * after the failures ("· 1 failed · 1 interrupted").
   */
  interruptedCount?: number;
  /**
   * The last run shimmers what the turn is doing now in place of its
   * summary. A call waiting for approval holds its own run still and
   * visible, even when a reply or visual follows it.
   */
  live?: ChatToolStepLive;
  /**
   * Clean chat look: the line's own 12px text inset. Off where its host
   * already insets it (the web timer row inside its message).
   */
  inset?: boolean;
  /**
   * The opened content has no text inset of its own (the live line's
   * thought), so an inset line insets it too. Step rows carry their own.
   */
  bareChildren?: boolean;
}): JSX.Element {
  const [open, setOpen] = useState<boolean | null>(null);
  // A host reveal opens the group as saved state, so it can be closed again.
  useLayoutEffect(() => {
    if (openRequest) setOpen(true);
  }, [openRequest]);
  // A new forced open (another search hit, here or in another group) opens
  // a group the person closed during an earlier one.
  useLayoutEffect(() => {
    if (forceExpanded)
      setOpen((current) => (current === false ? null : current));
  }, [forceExpanded, forceExpandedFor]);

  // What the line shows: `live`, held long enough to read (see the hook).
  const shown = useHeldLiveActivity(live);
  // Keep the last committed words, including edits under the same id. Only
  // switching activities reveals a new line. Mounts and approvals are instant.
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
  // The person's own click outranks a forced open, so the toggle always
  // does what it says and `aria-expanded` matches what shows.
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
      {/* A live line keeps a step row's 32px with or without an icon, so
          nothing under it moves when "Thinking" gives way to a call. */}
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
