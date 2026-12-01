'use client';

import { LoadingIndicator } from '@canopy/ui-shared/primitives/LoadingIndicatorStyle';
import type { ReactNode } from 'react';
import { ThinkingSpinner } from '@canopy/ui-shared/components';
import {
  LOADING_PLACEHOLDER_DELAY_MS,
  useDelayedFlag,
} from '@canopy/ui-shared/lib';
import { LoadingSpinner } from '@canopy/ui-shared/primitives/LoadingSpinner';

/** The shared loading-placeholder delay, under the portal's existing name. */
export const REMOTE_CONTROL_HYDRATION_DELAY_MS = LOADING_PLACEHOLDER_DELAY_MS;

/**
 * Small inline spinner used by page-level loading views and the shell's
 * empty-panel hints. (Moved here from the former Portal page component —
 * REG-2785.)
 */
export function RemoteControlLoadingSpinner({
  testId,
}: {
  testId?: string;
} = {}): ReactNode {
  return (
    <LoadingSpinner
      decorative
      sizePx={12}
      dataTestId={testId ?? 'remote-control-loading-spinner'}
    />
  );
}

/**
 * The decorative spinner glyph shared by the status rows below. `aria-hidden`
 * keeps it out of the surrounding live region so only the status copy is
 * announced.
 *
 * `visible={false}` hides the glyph with `opacity-0` while keeping it mounted,
 * so a row can wait out an anti-flash delay without the copy shifting when the
 * glyph arrives — and without mutating an `aria-atomic` live region's subtree
 * after it was announced.
 *
 * The `data-testid` / `data-visible` pair is the selector hook for the specs.
 * They deliberately do NOT key on the shared `ThinkingSpinner`'s
 * `aria-label="Thinking"`: that attribute is owned by `@canopy/ui-shared` and
 * is not even in the a11y tree here (the wrapper is `aria-hidden`), so a
 * rename upstream would make the terminal-state "no spinner" assertions pass
 * vacuously instead of failing.
 */
function StatusSpinner({
  className,
  visible = true,
}: {
  className?: string;
  visible?: boolean;
}): ReactNode {
  return (
    <span
      aria-hidden="true"
      data-testid="status-spinner"
      data-visible={visible ? 'true' : 'false'}
      className={`inline-flex${className ? ` ${className}` : ''}${
        visible ? '' : ' opacity-0'
      }`}
    >
      <ThinkingSpinner tone="accent" />
    </span>
  );
}

export function RemoteControlSectionHydrating(): ReactNode {
  // The delay lives here (not in the rail) so sections that already hold
  // data are never unmounted during a re-hydration — only an empty section
  // body waits out the anti-flash window before showing the loader.
  //
  // Unlike `RemoteControlProgressStatus` below, the whole row waits: this stands in
  // for an empty section body, so there is no message being withheld — there
  // is nothing to say yet beyond "loading".
  const showLoader = useDelayedFlag(true, REMOTE_CONTROL_HYDRATION_DELAY_MS);
  if (!showLoader) {
    return null;
  }
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex items-center gap-2 text-xs fg-secondary"
      data-testid="remote-control-section-hydrating"
    >
      <StatusSpinner />
      <span>
        <LoadingIndicator />
      </span>
    </div>
  );
}

/**
 * Centered "work is happening" status row for the new-task composer: the
 * standard spinner on the left, the status copy on the right, on one line.
 *
 * Only genuinely in-progress states use this. Terminal states (provision
 * failed/declined, control or submit errors) stay spinner-free so a dead end
 * never reads as something still loading.
 *
 * The copy paints immediately. It is the only explanation the user gets for a
 * composer stuck in a degenerate state, and these states are network round
 * trips that are effectively never sub-200ms, so withholding the message buys
 * no flicker protection. Only the spinner glyph waits out
 * `REMOTE_CONTROL_HYDRATION_DELAY_MS`, so a fast round trip still never blinks a
 * spinner. (`RemoteControlSectionHydrating` delays its whole row instead because it
 * stands in for an empty section body, where there is no message to withhold.)
 *
 * Mount/unmount arms the timer, so keep contiguous in-progress states in a
 * single JSX slot — swapping `testId`/children on one mounted row keeps the
 * spinner continuous, where two sibling slots would unmount, re-arm, and blink.
 */
/**
 * The one string a person who pressed send reads, from the keypress until the
 * chat is on screen.
 *
 * Deliberately shared rather than repeated: it is rendered from three
 * different subtrees (the pre-session composer, the New Task waiting branch,
 * and the New Task progress slot) that a guest crosses in one continuous wait.
 * Copy that changes mid-wait is what makes a wait feel long, and three literals
 * are three chances for one of them to drift.
 */
export const STARTING_CHAT_MESSAGE = 'Starting your chat';

export function RemoteControlProgressStatus({
  children,
  testId,
  align = 'center',
  title,
}: {
  children: ReactNode;
  // Required, not optional: every progress row stays addressable by the
  // Electron harness.
  testId: string;
  /** Alignment variants are disjoint so Tailwind utility order cannot decide it. */
  align?: 'start' | 'center' | 'end';
  /**
   * Native tooltip for copy that had to be trimmed to fit a constrained row.
   */
  title?: string;
}): ReactNode {
  const showSpinner = useDelayedFlag(true, REMOTE_CONTROL_HYDRATION_DELAY_MS);
  return (
    <p
      className={`${
        align === 'end'
          ? 'flex min-w-0 items-center justify-end gap-2 text-right text-s fg-secondary'
          : align === 'start'
            ? 'flex items-center justify-start gap-2 px-3 py-1 text-left text-s fg-secondary'
            : 'flex items-center justify-center gap-2 text-center text-s fg-secondary'
      }${title ? ' pointer-events-auto' : ''}`}
      data-testid={testId}
      role="status"
      aria-live="polite"
      title={title}
    >
      {/*
        Always mounted, faded in rather than inserted: reserves the glyph's
        width so the centered copy does not jump when the delay elapses, and
        leaves this `role="status"` (implicitly `aria-atomic`) region's subtree
        unmutated so the copy is not re-announced 200ms after it painted.
        shrink-0 keeps the spinner aligned when the long queued-draft copy wraps.
      */}
      <StatusSpinner
        className="shrink-0 transition-opacity"
        visible={showSpinner}
      />
      <span className={align === 'end' ? 'truncate' : undefined}>
        {children}
      </span>
    </p>
  );
}
