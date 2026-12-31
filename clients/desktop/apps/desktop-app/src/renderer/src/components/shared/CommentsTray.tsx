import { Surface } from '@canopy/ui-shared/components';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { ResizeHandle } from '@/components/shared/ResizeHandle';
import { Button } from '@/components/shared/Button';
import { ChevronTopMediumIcon as AppCatalogChevronTopMediumIcon } from '@canopy/ui-shared/icons/AppIcons';
import { TextArea } from '@canopy/ui-shared/components';
import { SAVE_FIRST, useOpenEdits } from '@/components/shared/openEdits';

export interface CommentsTrayProps<T> {
  containerRef: RefObject<HTMLElement | null>;
  heightPercent: number;
  clampHeightPercent: (value: number) => number;
  onHeightCommit: (percent: number) => void;
  resizeAriaLabel: string;
  containerTestId: string;
  rootRef?: Ref<HTMLDivElement>;
  totalCount: number;
  activeThreads: T[];
  archivedThreads: T[];
  renderThread: (thread: T) => JSX.Element;
  readOnly?: boolean;
  onAddNote: (body: string) => void;
  stagedCount: number;
  editScope: string;
  onSubmitStaged?: () => void;
  emptyStateText: string;
  addNoteTestId: string;
  noteInputTestId: string;
  noteSaveTestId: string;
  submitTestId: string;
  archivedToggleTestId: string;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  collapseToggleTestId?: string;
  headerExtra?: ReactNode;
}

export function CommentsTray<T>({
  containerRef,
  heightPercent,
  clampHeightPercent,
  onHeightCommit,
  resizeAriaLabel,
  containerTestId,
  rootRef,
  totalCount,
  activeThreads,
  archivedThreads,
  renderThread,
  readOnly = false,
  onAddNote,
  stagedCount,
  editScope,
  onSubmitStaged,
  emptyStateText,
  addNoteTestId,
  noteInputTestId,
  noteSaveTestId,
  submitTestId,
  archivedToggleTestId,
  collapsed = false,
  onToggleCollapsed,
  collapseToggleTestId,
  headerExtra,
}: CommentsTrayProps<T>): JSX.Element {
  const editing = useOpenEdits((edits) => !!edits[editScope]);
  const isCollapsed = collapsed && onToggleCollapsed !== undefined;
  const trayElRef = useRef<HTMLDivElement | null>(null);
  const setTrayEl = useCallback(
    (node: HTMLDivElement | null): void => {
      trayElRef.current = node;
      if (typeof rootRef === 'function') {
        rootRef(node);
      } else if (rootRef) {
        rootRef.current = node;
      }
    },
    [rootRef],
  );

  const pendingPercentRef = useRef(heightPercent);
  const isDraggingRef = useRef(false);
  const resizeRafRef = useRef<number | null>(null);

  useEffect(() => {
    pendingPercentRef.current = heightPercent;
  }, [heightPercent]);

  useEffect(
    () => (): void => {
      if (resizeRafRef.current !== null) {
        cancelAnimationFrame(resizeRafRef.current);
      }
    },
    [],
  );

  const applyHeight = useCallback((percent: number): void => {
    const el = trayElRef.current;
    if (el) {
      el.style.flexBasis = `${percent}%`;
    }
  }, []);

  const scheduleHeightPaint = useCallback(
    (percent: number): void => {
      pendingPercentRef.current = percent;
      if (resizeRafRef.current !== null) {
        return;
      }
      resizeRafRef.current = requestAnimationFrame(() => {
        resizeRafRef.current = null;
        applyHeight(pendingPercentRef.current);
      });
    },
    [applyHeight],
  );

  const handleDrag = useCallback(
    (clientY: number): void => {
      const container = containerRef.current;
      if (!container) {
        return;
      }
      const rect = container.getBoundingClientRect();
      if (rect.height <= 0) {
        return;
      }
      isDraggingRef.current = true;
      const nextPercent = clampHeightPercent(
        ((rect.bottom - clientY) / rect.height) * 100,
      );
      scheduleHeightPaint(nextPercent);
    },
    [containerRef, clampHeightPercent, scheduleHeightPaint],
  );

  const handleCommit = useCallback((): void => {
    if (resizeRafRef.current !== null) {
      cancelAnimationFrame(resizeRafRef.current);
      resizeRafRef.current = null;
      applyHeight(pendingPercentRef.current);
    }
    isDraggingRef.current = false;
    onHeightCommit(pendingPercentRef.current);
  }, [applyHeight, onHeightCommit]);

  const [archivedOpen, setArchivedOpen] = useState(false);
  const [addingNote, setAddingNote] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');

  const submitNote = useCallback((): void => {
    const body = noteDraft.trim();
    if (body.length === 0) {
      return;
    }
    onAddNote(body);
    setNoteDraft('');
    setAddingNote(false);
  }, [noteDraft, onAddNote]);

  return (
    <>
      {!isCollapsed && (
        <ResizeHandle
          orientation="vertical"
          onDrag={handleDrag}
          onCommit={handleCommit}
          divider
          ariaLabel={resizeAriaLabel}
        />
      )}
      <Surface
        variant="pane"
        boundary="top"
        ref={setTrayEl}
        data-testid={containerTestId}
        paneBasis={
          isCollapsed
            ? undefined
            : `${isDraggingRef.current ? pendingPercentRef.current : heightPercent}%`
        }
        className="flex min-h-0 shrink-0 grow-0 flex-col overflow-auto"
      >
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-3 py-2">
          <div className="flex items-center gap-1.5">
            {onToggleCollapsed && (
              <Button
                variant="ghost"
                size="compact"
                iconOnly
                className="-ml-1"
                data-testid={collapseToggleTestId}
                onClick={onToggleCollapsed}
                aria-label={
                  isCollapsed ? 'Expand comments' : 'Collapse comments'
                }
                aria-expanded={!isCollapsed}
              >
                <AppCatalogChevronTopMediumIcon
                  size="sm"
                  className={`transition-transform ${isCollapsed ? '' : 'rotate-180'}`}
                />
              </Button>
            )}
            <span className="text-xs font-medium fg-primary">
              Comments ({totalCount})
            </span>
          </div>
          <div className="ml-auto flex items-center gap-1.5">
            {headerExtra}
            {!readOnly && !isCollapsed && (
              <Button
                variant="secondary"
                size="compact"
                data-testid={addNoteTestId}
                onClick={(): void => {
                  setAddingNote((prev) => !prev);
                  setNoteDraft('');
                }}
              >
                + Add comment
              </Button>
            )}
            {stagedCount > 0 && onSubmitStaged && (
              <Button
                variant="primary"
                size="compact"
                data-testid={submitTestId}
                onClick={onSubmitStaged}
                disabled={editing}
              >
                Submit {stagedCount} comment
                {stagedCount === 1 ? '' : 's'}
              </Button>
            )}
          </div>
        </div>
        {stagedCount > 0 && editing && (
          <p
            role="status"
            className="shrink-0 px-3 pb-2 text-right text-xs fg-secondary"
          >
            {SAVE_FIRST}
          </p>
        )}

        <div
          data-testid={`${containerTestId}-body`}
          aria-hidden={isCollapsed}
          className={`${POSTHOG_REPLAY_BLOCK_CLASS} ${isCollapsed ? 'hidden' : 'block'}`}
        >
          {addingNote && !readOnly && (
            <div className="flex flex-col px-3 pb-2 gap-1">
              <TextArea
                aria-label="General comment"
                value={noteDraft}
                onChange={(event): void => setNoteDraft(event.target.value)}
                onKeyDown={(event): void => {
                  if (
                    event.key === 'Enter' &&
                    !event.shiftKey &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    submitNote();
                  }
                }}
                placeholder="Add a general comment… (Enter to save, Shift+Enter for a new line)"
                rows={2}
                autoFocus
                data-testid={noteInputTestId}
              />
              <div className="flex items-center justify-end gap-1.5">
                <Button
                  size="compact"
                  onClick={(): void => {
                    setAddingNote(false);
                    setNoteDraft('');
                  }}
                >
                  Cancel
                </Button>
                <Button
                  variant="secondary"
                  size="compact"
                  onClick={submitNote}
                  disabled={noteDraft.trim().length === 0}
                  data-testid={noteSaveTestId}
                >
                  Add
                </Button>
              </div>
            </div>
          )}

          {totalCount > 0 ? (
            <div
              className={`flex flex-col gap-3 px-3 pb-3 ${activeThreads.length === 0 && archivedThreads.length > 0 ? 'pt-1' : ''}`}
            >
              {activeThreads.length > 0 && (
                <div className="flex flex-col gap-2">
                  {activeThreads.map(renderThread)}
                </div>
              )}
              {archivedThreads.length > 0 && (
                <div className="flex flex-col gap-2">
                  <Button
                    variant="ghost"
                    size="compact"
                    className="self-start"
                    data-testid={archivedToggleTestId}
                    onClick={(): void => setArchivedOpen((prev) => !prev)}
                  >
                    {archivedOpen ? 'Hide' : 'Show'} resolved &amp; outdated (
                    {archivedThreads.length})
                  </Button>
                  {archivedOpen && archivedThreads.map(renderThread)}
                </div>
              )}
            </div>
          ) : (
            !addingNote && (
              <p className="px-3 pb-3 text-2xs fg-secondary">
                {emptyStateText}
              </p>
            )
          )}
        </div>
      </Surface>
    </>
  );
}
