'use client';

import { memo, useCallback, useEffect, useRef, type JSX } from 'react';
import { HistoryIcon } from '../../icons/AppIcons';
import { StepRow } from './StepRow';
import { Notice, NoticeButton } from '../../primitives/Notice';
import { TRY_AGAIN_LABEL } from '../../primitives/useRetry';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';

/** What the transcript says when a page of messages fails to load. */
export const TRANSCRIPT_PAGE_LOAD_ERROR = "Couldn't load messages.";

export interface TranscriptPagingControlsProps {
  loading: boolean;
  error: string | null;
  hasEarlier: boolean;
  needsLoad?: boolean;
  suspended?: boolean;
  onLoadEarlier: () => void;
  onReload: () => void;
}

/** Place inside the transcript scrollport, at the gap being loaded. */
export const TranscriptPagingControls = memo(function TranscriptPagingControls({
  loading,
  error,
  hasEarlier,
  needsLoad,
  suspended = false,
  onLoadEarlier,
  onReload,
}: TranscriptPagingControlsProps): JSX.Element | null {
  const sentinel = useRef<HTMLDivElement>(null);
  const callback = useRef(onLoadEarlier);
  callback.current = onLoadEarlier;
  const reload = useRef(onReload);
  reload.current = onReload;
  const requested = useRef(false);
  // Try again had focus: hold it on this row while the page loads, then on
  // the new Try again if the load fails again (CAN-10261).
  const keepFocus = useRef(false);
  const stopWatching = useRef<(() => void) | null>(null);
  const letGo = useCallback((): void => {
    keepFocus.current = false;
    stopWatching.current?.();
    stopWatching.current = null;
  }, []);
  const retry = (): void => {
    letGo();
    const row = sentinel.current;
    if (row !== null && row.contains(row.ownerDocument.activeElement)) {
      keepFocus.current = true;
      // A click or focus elsewhere lets go from the retry on, also while no
      // row shows yet and when it leaves focus on the body (as Try again's
      // own unmount does).
      const doc = row.ownerDocument;
      const leave = (event: Event): void => {
        const current = sentinel.current;
        if (
          !(event.target instanceof Node) ||
          current === null ||
          !current.contains(event.target)
        )
          letGo();
      };
      doc.addEventListener('pointerdown', leave, true);
      doc.addEventListener('focusin', leave, true);
      stopWatching.current = (): void => {
        doc.removeEventListener('pointerdown', leave, true);
        doc.removeEventListener('focusin', leave, true);
      };
    }
    if (needsLoad) onReload();
    else onLoadEarlier();
  };
  useEffect(() => letGo, [letGo]);
  useEffect(() => {
    const row = sentinel.current;
    if (!keepFocus.current || !row) return;
    const active = row.ownerDocument.activeElement;
    // Focus the user moved elsewhere stays there.
    if (
      active !== null &&
      active !== row.ownerDocument.body &&
      !row.contains(active)
    ) {
      letGo();
      return;
    }
    if (error) {
      letGo();
      row
        .querySelector<HTMLElement>('[data-testid="chat-transcript-retry"]')
        ?.focus({ preventScroll: true });
    } else if (loading || needsLoad) {
      row.focus({ preventScroll: true });
    } else {
      letGo();
    }
  }, [loading, error, needsLoad, letGo]);
  useEffect(() => {
    if (loading || suspended) requested.current = false;
    if (loading || suspended || error) return;
    if (needsLoad) {
      if (!requested.current) {
        requested.current = true;
        reload.current();
      }
      return;
    }
    if (!hasEarlier) return;
    const element = sentinel.current;
    const root = element?.closest('[data-testid="chat-message-list-scroll"]');
    if (!element || !root) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting) || requested.current)
          return;
        requested.current = true;
        callback.current();
      },
      { root, rootMargin: '240px 0px 0px', threshold: 0 },
    );
    observer.observe(element);
    return (): void => observer.disconnect();
  }, [loading, suspended, error, hasEarlier, needsLoad]);
  if (!loading && !error && !hasEarlier && !needsLoad) return null;
  return (
    <div
      ref={sentinel}
      tabIndex={-1}
      className={`focus-ring flex min-h-2 shrink-0 items-center justify-center gap-2 ${CHAT_META_TEXT_CLASS}`}
      data-testid="chat-transcript-paging"
    >
      {(loading || needsLoad) && !error ? (
        <div
          className="w-full px-2"
          role="status"
          data-testid="chat-transcript-loading-spinner"
        >
          <StepRow
            meta
            step
            running
            extent="fill"
            label="Loading earlier steps"
            icon={<HistoryIcon size="sm" aria-hidden="true" />}
          />
        </div>
      ) : error ? (
        // The same 8px room above and below as the loading status.
        <div className="w-full py-2">
          <Notice
            errorSource="transcript-paging-controls"
            intent="destructive"
            liveRegionScope="content"
            actions={
              <NoticeButton data-testid="chat-transcript-retry" onClick={retry}>
                {TRY_AGAIN_LABEL}
              </NoticeButton>
            }
          >
            {error}
          </Notice>
        </div>
      ) : null}
    </div>
  );
});
