'use client';

import {
  createContext,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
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

/**
 * How long new words carry their wipe mark: the wipe's 360ms
 * (`canopy-step-words-in` in the tokens CSS) and a frame to spare.
 */
const WORDS_ARRIVING_MS = 400;

/**
 * Set by a turn's timer footer row (`TurnFooterRow`) around its status line
 * ("Thinking", "Running pnpm test"), host-supplied or default: the line there
 * is a minor info line, so its own row takes the chat meta text style. Only
 * the group's head line reads it; the steps it opens to keep their tool-step
 * style.
 */
export const TurnFooterStatusLineContext = createContext(false);

/**
 * One transcript row standing in for a run of agent steps (tool calls, and
 * thinking when the host counts it). Closed, it reads like "Searched 3 times,
 * read 4 files"; while a call still runs, its label and a spinner follow the
 * summary. Opening it shows every step (`children`), as the host renders
 * them, and they keep updating while the turn runs.
 *
 * `liveSteps` (CAN-4274) are the newest steps of a run the turn is still
 * adding to; they show under the closed row instead of the running label,
 * since their own row already spins. Hosts own segmentation and the summary
 * text; this component is display only.
 *
 * Under the clean chat look a run is every step between two replies, drawn
 * as one closed line (see `groupCleanSteps`).
 */
export const ChatToolStepGroup = memo(function ChatToolStepGroup({
  summary,
  forceExpanded = false,
  forceExpandedFor,
  openRequest,
  liveSteps,
  hiddenSteps,
  collapsedStepCount,
  trailingActivity,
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
  /** The newest steps, shown under the closed row while the run is live. */
  liveSteps?: ReactNode;
  /** Only the hidden prefix, so expanding leaves the recent rows mounted. */
  hiddenSteps?: ReactNode;
  /** A summary must stand for at least two calls, never one. */
  collapsedStepCount?: number;
  /** Current activity after the visible recent calls. */
  trailingActivity?: ReactNode;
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
   * Clean chat look: the run is the running turn's tail. Its line shimmers
   * what the turn is doing now ("Running pnpm test", "Thinking") instead of
   * the summary, in the same place, so nothing moves as steps arrive. A
   * call waiting for approval says so ("Waiting to run pnpm test") and holds
   * still.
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
  const footerLine = useContext(TurnFooterStatusLineContext);
  // The steps under a footer line are ordinary steps again.
  const asSteps = (node: ReactNode): ReactNode =>
    footerLine ? (
      <TurnFooterStatusLineContext.Provider value={false}>
        {node}
      </TurnFooterStatusLineContext.Provider>
    ) : (
      node
    );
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
  // The words are one element per thing said, so new words wipe in from the
  // left: a call after "Thinking", the next call, the run's summary. Only a
  // change wipes. A line is drawn as it is when it mounts, live or settled:
  // an entrance would replay on every return to a running chat. The mark
  // comes off once the wipe is over, or a row that left the view (where
  // animations are dropped) would play it again on its way back.
  const wordsKey = shown === undefined ? 'summary' : `live:${shown.id ?? ''}`;
  const [seenKey, setSeenKey] = useState(wordsKey);
  const [arrivingKey, setArrivingKey] = useState<string | null>(null);
  if (seenKey !== wordsKey) {
    setSeenKey(wordsKey);
    setArrivingKey(wordsKey);
  }
  useEffect(() => {
    if (arrivingKey === null) return undefined;
    const timer = window.setTimeout(
      () => setArrivingKey(null),
      WORDS_ARRIVING_MS,
    );
    return (): void => window.clearTimeout(timer);
  }, [arrivingKey]);
  const arriving = arrivingKey === wordsKey ? '' : undefined;

  if (collapsedStepCount !== undefined && collapsedStepCount < 2) {
    return (
      <div className={STEP_GROUP_BODY_CLASS} data-testid="chat-tool-step-live">
        {asSteps(
          <>
            {children}
            {trailingActivity}
          </>,
        )}
        {trailingActivity == null && shown?.showWhenUngrouped && (
          <div className={`flex min-w-0 max-w-full${inset ? ' px-3' : ''}`}>
            <StepRow
              prioritizeDetail
              step
              label={
                <span
                  key={wordsKey}
                  className="canopy-step-words"
                  data-arriving={arriving}
                >
                  {shown.label}
                </span>
              }
              icon={shown.icon}
              running
              meta={footerLine}
            />
          </div>
        )}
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
          nothing under it moves when "Thinking" gives way to a call. The
          turn footer's own row already holds its height. */}
      <div
        className={`flex min-w-0 max-w-full${inset ? ' px-3' : ''}${shown !== undefined && !footerLine ? ' min-h-8 items-center' : ''}`}
      >
        <StepRow
          prioritizeDetail
          step={shown !== undefined}
          meta={footerLine}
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
          detail={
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
          {asSteps(hiddenSteps ?? children)}
        </div>
      ) : null}
      {liveSteps !== undefined ? (
        // "Show only recent steps": the newest steps stay in view under
        // the closed line while the run is live.
        <div
          className={
            inset && bareChildren
              ? STEP_GROUP_INSET_NESTED_BODY_CLASS
              : STEP_GROUP_NESTED_BODY_CLASS
          }
          data-testid="chat-tool-step-live"
        >
          {asSteps(
            <>
              {liveSteps}
              {trailingActivity}
            </>,
          )}
        </div>
      ) : null}
    </div>
  );
});
