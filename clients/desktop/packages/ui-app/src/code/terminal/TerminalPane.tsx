'use client';

import {
  TerminalReadOnlyNotice,
  TerminalViewport,
} from '@canopy/ui-shared/components';
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type DragEvent as ReactDragEvent,
  type ReactNode,
} from 'react';
import {
  registerTerminalClientLifecycle,
  useTerminalStore,
} from '@canopy/app-state/terminal';
import type { TerminalOutputEvent } from '@canopy/protocol/terminal';
import { copyTextToClipboard } from '@canopy/ui-shared';
import { Button, ErrorBanner } from '@canopy/ui-shared/components';
import { useTerminalFind } from '../../find/useTerminalFind';
import {
  dataTransferHasFiles,
  formatFilePathsForTerminalPaste,
  resolveDroppedFilePaths,
} from './terminal-file-drop';
import {
  getOrCreateInstance,
  peekInstance,
  TERMINAL_BG_COLOR,
  TERMINAL_FIND_DECORATIONS,
  type TerminalInstanceEntry,
} from './terminal-instances';
import { proposeUsableTerminalSize } from './terminal-resize-guard';
import { isTerminalTarget } from './terminal-dom';
import {
  clearTerminalFocusRequest,
  consumeTerminalFocusRequest,
  getTerminalFocusRequestRevision,
  subscribeTerminalFocusRequests,
} from './terminal-focus-intent';
import { TerminalSelectionMenu } from './TerminalSelectionMenu';
import { installTerminalLinks } from './terminal-links';
import {
  exceedsTerminalInputLimit,
  notifyTerminalInput,
  useTerminalInputFailures,
} from './terminal-input';

export interface TerminalPaneProps {
  terminalId: string;
  live: boolean;
  restoreOnMount: boolean;
  reportResize?: boolean;
  readOnlyMessage: ReactNode;
  onRestart?: () => void;
  onRestoreFailed?: (error: unknown) => void;
  restarting?: boolean;
  historyRevision?: number;
  addToChatSelectionHelper?: boolean;
  copySelectionHelper?: boolean;
  pasteDroppedFiles?: boolean;
  onSendToChat?: (text: string) => void;
  getPathsForFiles?: (files: ReadonlyArray<File>) => Promise<string[]>;
  suppressNativeContextMenu?: boolean;
  onOpenLink?: (url: string) => void;
  findTitle?: string;
  focused: boolean;
  onFocus: () => void;
}

const TERMINAL_ESCAPE = '\u001b';
const TERMINAL_BELL = '\u0007';

function isReplayGeneratedTerminalResponse(data: string): boolean {
  const isOscResponse =
    [
      `${TERMINAL_ESCAPE}]4;`,
      `${TERMINAL_ESCAPE}]10;`,
      `${TERMINAL_ESCAPE}]11;`,
      `${TERMINAL_ESCAPE}]12;`,
    ].some((prefix) => data.startsWith(prefix)) &&
    (data.endsWith(TERMINAL_BELL) || data.endsWith(`${TERMINAL_ESCAPE}\\`));
  if (isOscResponse) return true;

  if (!data.startsWith(`${TERMINAL_ESCAPE}[`)) return false;
  const final = data[data.length - 1];
  if (final !== 'c' && final !== 'R' && final !== 'n' && final !== 't') {
    return false;
  }
  return Array.from(data.slice(2, -1)).every(
    (character) =>
      (character >= '0' && character <= '9') ||
      character === ';' ||
      character === ':' ||
      character === '?' ||
      character === '>' ||
      character === '=',
  );
}

const RESIZE_DEBOUNCE_MS = 50;
const RESTORE_FALLBACK_COLS = 80;
const RESTORE_FALLBACK_ROWS = 24;
const POST_MOUNT_REFIT_DELAYS_MS = [100, 300];
const HISTORY_RETRY_BASE_MS = 2_000;
const HISTORY_RETRY_MAX_MS = 30_000;
const HISTORY_RETRY_LIMIT = 5;

function TerminalPaneImpl({
  terminalId,
  live,
  restoreOnMount,
  reportResize,
  readOnlyMessage,
  onRestart,
  onRestoreFailed,
  restarting = false,
  historyRevision,
  addToChatSelectionHelper = true,
  copySelectionHelper = true,
  pasteDroppedFiles = false,
  onSendToChat,
  getPathsForFiles,
  suppressNativeContextMenu = false,
  onOpenLink,
  findTitle,
  focused,
  onFocus,
}: TerminalPaneProps): JSX.Element {
  const paneRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const entryRef = useRef<TerminalInstanceEntry | null>(null);
  const liveRef = useRef(live);
  const onRestoreFailedRef = useRef(onRestoreFailed);
  onRestoreFailedRef.current = onRestoreFailed;
  const paneGenerationRef = useRef(0);
  const reportResizeRef = useRef(reportResize ?? live);
  const requestFitRef = useRef<(forceReport?: boolean) => void>(() => {});
  const reattachForHistoryRef = useRef<() => void>(() => {});
  const fileDragDepthRef = useRef(0);
  const [isFileDropActive, setIsFileDropActive] = useState(false);
  const inputFailure = useTerminalInputFailures(
    (failures) => failures[terminalId],
  );
  const [selectionPill, setSelectionPill] = useState<{
    top: number;
    left: number;
  } | null>(null);

  interface BlockRange {
    startRow: number;
    endRow: number;
  }
  const [blockSelections, setBlockSelections] = useState<BlockRange[]>([]);
  const blockSelectionsRef = useRef<BlockRange[]>([]);
  const [blockOverlays, setBlockOverlays] = useState<
    { top: number; height: number }[]
  >([]);
  const recomputeRef = useRef<() => void>(() => {});

  useEffect(() => {
    paneGenerationRef.current += 1;
    return (): void => {
      paneGenerationRef.current += 1;
    };
  }, [terminalId]);

  useEffect(() => {
    liveRef.current = live;
  }, [live]);

  useEffect(() => {
    reportResizeRef.current = reportResize ?? live;
  }, [reportResize, live]);

  useEffect(() => {
    blockSelectionsRef.current = blockSelections;
  }, [blockSelections]);

  useEffect(() => {
    setBlockSelections([]);
  }, [terminalId]);

  const addToChatAvailable =
    addToChatSelectionHelper && onSendToChat !== undefined;
  const selectionMenuEnabled = addToChatAvailable || copySelectionHelper;

  const getSelectedText = useCallback((): string => {
    const entry = entryRef.current ?? peekInstance(terminalId);
    if (!entry) return '';
    const blocks = blockSelectionsRef.current;
    if (blocks.length > 0) {
      const buffer = entry.term.buffer.active;
      const orderedBlocks = [...blocks].sort((a, b) => a.startRow - b.startRow);
      return orderedBlocks
        .map((block) => {
          const lines: string[] = [];
          for (let r = block.startRow; r <= block.endRow; r += 1) {
            const line = buffer.getLine(r);
            lines.push(line ? line.translateToString(true) : '');
          }
          return lines.join('\n');
        })
        .join('\n\n');
    }
    return entry.term.getSelection();
  }, [terminalId]);

  const dispatchSelectionToChat = useCallback((): void => {
    if (!addToChatSelectionHelper || onSendToChat === undefined) return;
    const text = getSelectedText();
    if (!text) return;
    onSendToChat(text);
  }, [addToChatSelectionHelper, getSelectedText, onSendToChat]);

  const copySelectionToClipboard = useCallback(async (): Promise<boolean> => {
    if (!copySelectionHelper) return false;
    const text = getSelectedText();
    if (!text) return false;
    return copyTextToClipboard(text);
  }, [copySelectionHelper, getSelectedText]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return undefined;
    }
    const hostElement = host;

    const entry = getOrCreateInstance(terminalId);
    entryRef.current = entry;

    hostElement.appendChild(entry.container);
    const opened =
      entry.container.firstChild !== null && entry.term.element !== undefined;
    if (!opened) {
      entry.term.open(entry.container);
    }

    entry.outputDisposable?.dispose();
    const unregisterOutput = registerTerminalClientLifecycle(
      ({ client, isCurrent }) => {
        let aborted = false;
        const isActive = (): boolean => !aborted && isCurrent();
        let lastReportedResize: { cols: number; rows: number } | null = null;

        function fitAndReportResize(options?: { forceReport?: boolean }): void {
          if (!isActive()) return;
          const dimensions = proposeUsableTerminalSize(entry.fit, hostElement);
          if (dimensions === null) {
            return;
          }

          if (
            entry.term.cols !== dimensions.cols ||
            entry.term.rows !== dimensions.rows
          ) {
            entry.term.resize(dimensions.cols, dimensions.rows);
          }
          paneRef.current?.setAttribute(
            'data-terminal-cols',
            String(dimensions.cols),
          );
          paneRef.current?.setAttribute(
            'data-terminal-rows',
            String(dimensions.rows),
          );

          if (!reportResizeRef.current) {
            return;
          }
          if (
            options?.forceReport !== true &&
            lastReportedResize?.cols === dimensions.cols &&
            lastReportedResize.rows === dimensions.rows
          ) {
            return;
          }
          lastReportedResize = dimensions;
          void client
            .command('terminal.resize', {
              terminalId,
              cols: dimensions.cols,
              rows: dimensions.rows,
            })
            .catch(() => {});
        }

        let readyForLiveOutput = false;
        const queuedOutput: TerminalOutputEvent[] = [];

        function flushQueuedOutput(): void {
          if (!isActive()) return;
          if (queuedOutput.length === 0) {
            return;
          }

          for (const event of queuedOutput.splice(0, queuedOutput.length)) {
            handleOutput(event);
          }
        }

        const handleOutput = (event: TerminalOutputEvent): void => {
          if (!isActive() || event.terminalId !== terminalId) {
            return;
          }
          if (!readyForLiveOutput) {
            queuedOutput.push(event);
            return;
          }
          if (event.seq <= entry.lastReplayedSeq) {
            return;
          }
          const overlap = Math.max(
            0,
            event.data.length - (event.seq - entry.lastReplayedSeq),
          );
          entry.term.write(
            overlap > 0 ? event.data.subarray(overlap) : event.data,
          );
          entry.lastReplayedSeq = event.seq;
        };
        const unsubOutput = client.subscribe('terminal.output', handleOutput, {
          terminalId,
        });

        async function maybeRestoreTerminal(): Promise<void> {
          if (!restoreOnMount) {
            return;
          }

          fitAndReportResize({ forceReport: true });

          try {
            const session = await client.command('terminal.restore', {
              terminalId,
              cols:
                entry.term.cols > 0 ? entry.term.cols : RESTORE_FALLBACK_COLS,
              rows:
                entry.term.rows > 0 ? entry.term.rows : RESTORE_FALLBACK_ROWS,
            });
            if (!isActive()) {
              return;
            }
            useTerminalStore.getState().markTerminalLive(session);
          } catch (error: unknown) {
            if (isActive()) onRestoreFailedRef.current?.(error);
          }
        }

        async function repaintHistory(
          current: TerminalInstanceEntry,
          replay: Uint8Array,
        ): Promise<void> {
          current.pendingReplayWrites += 1;
          const repaint = (async (): Promise<void> => {
            await new Promise<void>((resolve) => {
              current.term.write('', resolve);
            });
            if (current.disposed) return;
            current.term.reset();
            await new Promise<void>((resolve) => {
              current.term.write(replay, resolve);
            });
          })();
          current.repaint = repaint;
          try {
            await repaint;
          } finally {
            current.pendingReplayWrites -= 1;
            if (current.repaint === repaint) current.repaint = null;
          }
          if (!current.disposed) setBlockSelections([]);
        }

        async function attachOnce(
          current: TerminalInstanceEntry,
          restore: boolean,
        ): Promise<void> {
          try {
            if (restore) await maybeRestoreTerminal();
            await current.repaint;
            if (!isActive()) return;
            const response = await client.command('terminal.attach', {
              terminalId,
              ...(current.lastReplayedSeq > 0 &&
                current.heldHistory !== 'partial' && {
                  fromSeq: current.lastReplayedSeq,
                }),
            });
            if (!isActive()) {
              return;
            }
            const history = response.history?.status;
            const delta = response.seq - current.lastReplayedSeq;
            const repaint =
              history === 'available' &&
              current.heldHistory === 'partial' &&
              current.lastReplayedSeq <= response.seq;
            if (history === 'available') {
              if (repaint || current.heldHistory !== 'partial')
                current.heldHistory = 'complete';
            } else if (history === 'unavailable') {
              if (current.heldHistory === 'unknown')
                current.heldHistory = 'partial';
            } else if (current.heldHistory === 'partial')
              current.heldHistory = 'unknown';
            if (repaint) {
              readyForLiveOutput = false;
              current.lastReplayedSeq = response.seq;
              await repaintHistory(current, response.replay);
              if (!isActive()) return;
            } else if (delta > 0) {
              const replayStart =
                current.lastReplayedSeq < 0
                  ? 0
                  : Math.max(0, response.replay.length - delta);
              current.pendingReplayWrites += 1;
              current.lastReplayedSeq = response.seq;
              try {
                await new Promise<void>((resolve) => {
                  current.term.write(
                    response.replay.subarray(replayStart),
                    resolve,
                  );
                });
              } finally {
                current.pendingReplayWrites -= 1;
              }
              if (!isActive()) {
                return;
              }
            }
            current.lastReplayedSeq = Math.max(
              current.lastReplayedSeq,
              response.seq,
            );
            current.attached = true;
            readyForLiveOutput = true;
            flushQueuedOutput();
          } catch {
            if (!isActive()) return;
            readyForLiveOutput = true;
            flushQueuedOutput();
          }
        }
        let attaching = attachOnce(entry, true);
        let historyRetries = 0;
        let historyRetryTimer: ReturnType<typeof setTimeout> | null = null;
        const needsHistory = (): boolean =>
          isActive() && (entry.heldHistory === 'partial' || !entry.attached);
        const reattachForHistory = (): void => {
          attaching = attaching.then(async (): Promise<void> => {
            if (!needsHistory()) return;
            await attachOnce(entry, false);
            if (!needsHistory() || historyRetries >= HISTORY_RETRY_LIMIT)
              return;
            const delayMs = Math.min(
              HISTORY_RETRY_MAX_MS,
              HISTORY_RETRY_BASE_MS * 2 ** historyRetries,
            );
            historyRetries += 1;
            if (historyRetryTimer !== null) clearTimeout(historyRetryTimer);
            historyRetryTimer = setTimeout((): void => {
              historyRetryTimer = null;
              reattachForHistory();
            }, delayMs);
          });
        };
        reattachForHistoryRef.current = (): void => {
          historyRetries = 0;
          if (historyRetryTimer !== null) clearTimeout(historyRetryTimer);
          historyRetryTimer = null;
          reattachForHistory();
        };

        let resizeTimer: ReturnType<typeof setTimeout> | null = null;
        const postMountTimers: ReturnType<typeof setTimeout>[] = [];
        const postMountFrames: number[] = [];

        function scheduleResizeReport(forceReport = false): void {
          if (resizeTimer !== null) {
            clearTimeout(resizeTimer);
          }
          resizeTimer = setTimeout(() => {
            resizeTimer = null;
            fitAndReportResize({ forceReport });
          }, RESIZE_DEBOUNCE_MS);
        }
        requestFitRef.current = scheduleResizeReport;

        function schedulePostMountRefits(): void {
          fitAndReportResize({ forceReport: true });

          const firstFrame = window.requestAnimationFrame(() => {
            fitAndReportResize({ forceReport: true });
            const secondFrame = window.requestAnimationFrame(() => {
              fitAndReportResize({ forceReport: true });
            });
            postMountFrames.push(secondFrame);
          });
          postMountFrames.push(firstFrame);

          for (const delay of POST_MOUNT_REFIT_DELAYS_MS) {
            postMountTimers.push(
              setTimeout(() => {
                fitAndReportResize({ forceReport: true });
              }, delay),
            );
          }
        }

        const observer = new ResizeObserver(() => {
          scheduleResizeReport();
        });
        observer.observe(hostElement);
        schedulePostMountRefits();

        const handleWindowResize = (): void => {
          scheduleResizeReport(true);
        };
        const handleVisibilityChange = (): void => {
          if (document.visibilityState === 'visible') {
            scheduleResizeReport(true);
          }
        };
        window.addEventListener('resize', handleWindowResize);
        document.addEventListener('visibilitychange', handleVisibilityChange);

        return (): void => {
          aborted = true;
          unsubOutput();
          observer.disconnect();
          window.removeEventListener('resize', handleWindowResize);
          document.removeEventListener(
            'visibilitychange',
            handleVisibilityChange,
          );
          if (resizeTimer !== null) {
            clearTimeout(resizeTimer);
          }
          requestFitRef.current = (): void => {};
          reattachForHistoryRef.current = (): void => {};
          if (historyRetryTimer !== null) clearTimeout(historyRetryTimer);
          for (const timer of postMountTimers) {
            clearTimeout(timer);
          }
          for (const frame of postMountFrames) {
            window.cancelAnimationFrame(frame);
          }
        };
      },
    );
    const ownedOutput = {
      dispose: (): void => {
        unregisterOutput();
        if (entry.outputDisposable === ownedOutput)
          entry.outputDisposable = null;
      },
    };
    entry.outputDisposable = ownedOutput;

    return (): void => {
      ownedOutput.dispose();
      if (entry.container.parentElement === hostElement) {
        hostElement.removeChild(entry.container);
      }
    };
  }, [restoreOnMount, terminalId]);

  const seenHistoryRevisionRef = useRef(historyRevision);
  useEffect(() => {
    if (seenHistoryRevisionRef.current === historyRevision) return;
    seenHistoryRevisionRef.current = historyRevision;
    reattachForHistoryRef.current();
  }, [historyRevision]);

  const terminalFind = useTerminalFind({
    enabled: findTitle !== undefined,
    scopeKey: terminalId,
    title: findTitle ?? '',
    rootRef: paneRef,
    entryRef,
    decorations: TERMINAL_FIND_DECORATIONS,
  });
  const findActiveRef = terminalFind.activeRef;

  useEffect(() => {
    const term = entryRef.current?.term;
    if (!term) return;
    return installTerminalLinks(term, onOpenLink);
  }, [onOpenLink, terminalId]);

  useEffect(() => {
    const entry = entryRef.current ?? peekInstance(terminalId);
    if (!entry) {
      return;
    }

    entry.term.options.disableStdin = !live;
    entry.term.options.cursorBlink = live;
    entry.term.options.cursorInactiveStyle = live ? 'outline' : 'none';

    if (!live) {
      entry.inputDisposable?.dispose();
      entry.inputDisposable = null;
      try {
        entry.term.blur();
      } catch {}
      return;
    }

    const unregisterInput = registerTerminalClientLifecycle(
      ({ client, isCurrent }) => {
        entry.inputDisposable?.dispose();
        let active = true;
        const notifyUserInput = (): void => {
          if (active && isCurrent() && !entry.term.options.disableStdin)
            notifyTerminalInput(terminalId);
        };
        const keySubscription = entry.term.onKey(notifyUserInput);
        const textarea = entry.term.textarea;
        const inputContainer = entry.container;
        const notifyTextInput = (event: Event): void => {
          if (event.target === textarea) notifyUserInput();
        };
        inputContainer.addEventListener('input', notifyTextInput, true);
        inputContainer.addEventListener('paste', notifyTextInput, true);
        const subscription = entry.term.onData((data: string): void => {
          if (!active || !isCurrent()) return;
          if (exceedsTerminalInputLimit(data)) {
            useTerminalInputFailures.setState({ [terminalId]: 'too-large' });
            return;
          }
          if (
            entry.pendingReplayWrites > 0 &&
            isReplayGeneratedTerminalResponse(data)
          ) {
            return;
          }
          void client
            .command('terminal.write', { terminalId, data })
            .catch(() => {
              if (!entry.disposed)
                useTerminalInputFailures.setState({ [terminalId]: 'partial' });
            });
        });
        const ownedInput = {
          dispose: (): void => {
            if (!active) return;
            active = false;
            if (entry.inputDisposable === ownedInput) {
              entry.inputDisposable = null;
            }
            subscription.dispose();
            keySubscription.dispose();
            inputContainer.removeEventListener('input', notifyTextInput, true);
            inputContainer.removeEventListener('paste', notifyTextInput, true);
          },
        };
        entry.inputDisposable = ownedInput;
        return ownedInput.dispose;
      },
    );
    requestFitRef.current(true);
    return unregisterInput;
  }, [live, terminalId]);

  useEffect(() => {
    if (!selectionMenuEnabled) {
      setSelectionPill(null);
      setBlockOverlays([]);
      return;
    }
    const entry = entryRef.current ?? peekInstance(terminalId);
    if (!entry) {
      return;
    }
    const host = hostRef.current;
    if (!host) {
      return;
    }

    const updatePill = (): void => {
      if (findActiveRef.current) {
        setSelectionPill(null);
        setBlockOverlays([]);
        return;
      }
      const cols = entry.term.cols;
      const rows = entry.term.rows;
      if (cols <= 0 || rows <= 0) {
        setSelectionPill(null);
        setBlockOverlays([]);
        return;
      }
      const hostRect = host.getBoundingClientRect();
      if (hostRect.width <= 0 || hostRect.height <= 0) {
        setSelectionPill(null);
        setBlockOverlays([]);
        return;
      }
      const cellWidth = hostRect.width / cols;
      const cellHeight = hostRect.height / rows;
      const viewportY = entry.term.buffer.active.viewportY;

      const blocks = blockSelectionsRef.current;
      let startRowOffset: number;
      let endRowOffset: number;
      let endX: number;

      if (blocks.length > 0) {
        const overlays: { top: number; height: number }[] = [];
        for (const block of blocks) {
          const blockStart = block.startRow - viewportY;
          const blockEnd = block.endRow - viewportY;
          if (blockEnd < 0 || blockStart >= rows) {
            continue;
          }
          const clippedStart = Math.max(0, blockStart);
          const clippedEnd = Math.min(rows - 1, blockEnd);
          overlays.push({
            top: clippedStart * cellHeight,
            height: (clippedEnd - clippedStart + 1) * cellHeight,
          });
        }
        setBlockOverlays(overlays);

        const last = blocks[blocks.length - 1];
        startRowOffset = last.startRow - viewportY;
        endRowOffset = last.endRow - viewportY;
        endX = hostRect.width - 4;
      } else {
        setBlockOverlays([]);
        const text = entry.term.getSelection();
        if (!text) {
          setSelectionPill(null);
          return;
        }
        const range = entry.term.getSelectionPosition();
        if (!range) {
          setSelectionPill(null);
          return;
        }
        startRowOffset = range.start.y - viewportY;
        endRowOffset = range.end.y - viewportY;
        endX = (range.end.x + 1) * cellWidth;
      }

      const startTopY = startRowOffset * cellHeight;
      const endBottomY = (endRowOffset + 1) * cellHeight;
      const pillHeight = 28;
      const pillEstimatedWidth = addToChatAvailable ? 200 : 76;
      const margin = 6;

      const aboveTop = startTopY - pillHeight - margin;
      const belowTop = endBottomY + margin;
      let top: number;
      if (aboveTop >= margin) {
        top = aboveTop;
      } else if (belowTop + pillHeight <= hostRect.height - margin) {
        top = belowTop;
      } else {
        top = margin;
      }
      top = Math.max(
        margin,
        Math.min(top, hostRect.height - pillHeight - margin),
      );

      let left = endX - pillEstimatedWidth;
      if (left < margin) {
        left = Math.min(
          endX + margin,
          hostRect.width - pillEstimatedWidth - margin,
        );
      }
      left = Math.max(
        margin,
        Math.min(left, hostRect.width - pillEstimatedWidth - margin),
      );
      setSelectionPill({ top, left });
    };

    recomputeRef.current = updatePill;

    const selectionDisposable = entry.term.onSelectionChange(() => {
      updatePill();
    });
    const scrollDisposable = entry.term.onScroll(() => {
      updatePill();
    });
    const resizeObserver = new ResizeObserver(() => {
      updatePill();
    });
    resizeObserver.observe(host);

    return (): void => {
      recomputeRef.current = (): void => {};
      selectionDisposable.dispose();
      scrollDisposable.dispose();
      resizeObserver.disconnect();
      setSelectionPill(null);
      setBlockOverlays([]);
    };
  }, [addToChatAvailable, findActiveRef, selectionMenuEnabled, terminalId]);

  useEffect(() => {
    recomputeRef.current();
  }, [blockSelections]);

  useEffect(() => {
    const entry = entryRef.current ?? peekInstance(terminalId);
    if (!selectionMenuEnabled) {
      if (blockSelectionsRef.current.length > 0) {
        setBlockSelections([]);
      }
      return;
    }
    if (!entry) {
      return;
    }
    const host = hostRef.current;
    if (!host) {
      return;
    }

    const handleMouseDown = (event: MouseEvent): void => {
      if (event.button !== 0) {
        return;
      }
      if (!event.altKey) {
        if (blockSelectionsRef.current.length > 0) {
          setBlockSelections([]);
        }
        return;
      }

      const cols = entry.term.cols;
      const rows = entry.term.rows;
      if (cols <= 0 || rows <= 0) {
        return;
      }
      const hostRect = host.getBoundingClientRect();
      if (hostRect.width <= 0 || hostRect.height <= 0) {
        return;
      }
      const cellHeight = hostRect.height / rows;
      const relativeY = event.clientY - hostRect.top;
      const viewportRow = Math.floor(relativeY / cellHeight);
      if (viewportRow < 0 || viewportRow >= rows) {
        return;
      }
      const buffer = entry.term.buffer.active;
      const clickedRow = buffer.viewportY + viewportRow;
      const totalLines = buffer.length;
      if (clickedRow < 0 || clickedRow >= totalLines) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      const existingIndex = blockSelectionsRef.current.findIndex(
        (b) => clickedRow >= b.startRow && clickedRow <= b.endRow,
      );
      if (existingIndex >= 0) {
        setBlockSelections((prev) =>
          prev.filter((_, i) => i !== existingIndex),
        );
        onFocus();
        return;
      }

      const PROMPT_SIGIL = /[%$#>]$/;
      const isBoundary = (rowIndex: number): boolean => {
        const line = buffer.getLine(rowIndex);
        if (!line) return true;
        const trimmed = line.translateToString(true).trimEnd();
        if (trimmed === '') return true;
        return PROMPT_SIGIL.test(trimmed);
      };

      if (isBoundary(clickedRow)) {
        return;
      }

      const MAX_BLOCK_LINES = 200;

      let startRow = clickedRow;
      while (
        startRow > 0 &&
        clickedRow - startRow < MAX_BLOCK_LINES &&
        !isBoundary(startRow - 1)
      ) {
        startRow -= 1;
      }
      let endRow = clickedRow;
      while (
        endRow < totalLines - 1 &&
        endRow - clickedRow < MAX_BLOCK_LINES &&
        !isBoundary(endRow + 1)
      ) {
        endRow += 1;
      }

      try {
        entry.term.clearSelection();
      } catch {}

      setBlockSelections((prev) => [...prev, { startRow, endRow }]);
      onFocus();
    };

    host.addEventListener('mousedown', handleMouseDown, true);
    return (): void => {
      host.removeEventListener('mousedown', handleMouseDown, true);
    };
  }, [selectionMenuEnabled, terminalId, onFocus]);

  const caretOwnerRef = useRef<{
    previous: HTMLElement | null;
    ownerDocument: Document;
    container: HTMLElement | null;
  } | null>(null);
  const caretWindowBlurCleanupRef = useRef<(() => void) | null>(null);

  const releaseCaret = useCallback((): void => {
    const owner = caretOwnerRef.current;
    if (owner === null) return;
    caretOwnerRef.current = null;
    caretWindowBlurCleanupRef.current?.();
    caretWindowBlurCleanupRef.current = null;
    const entry = peekInstance(terminalId);
    const container = entry?.container ?? owner.container;
    const active = owner.ownerDocument.activeElement;
    const HTMLElementCtor = owner.ownerDocument.defaultView?.HTMLElement;
    const activeElement =
      HTMLElementCtor !== undefined && active instanceof HTMLElementCtor
        ? active
        : null;
    const caretAlreadyMovedOn =
      activeElement !== null &&
      activeElement !== owner.ownerDocument.body &&
      !(container?.contains(activeElement) ?? false);
    if (caretAlreadyMovedOn) return;
    try {
      entry?.term.blur();
    } catch {}
    const previous = owner.previous;
    if (previous !== null && previous.isConnected) {
      try {
        previous.focus();
      } catch {}
    }
  }, [terminalId]);

  const rememberCaretPredecessor = useCallback((): void => {
    const entry = peekInstance(terminalId);
    const ownerDocument =
      entry?.container.ownerDocument ??
      hostRef.current?.ownerDocument ??
      document;
    const active = ownerDocument.activeElement;
    if (caretOwnerRef.current !== null) {
      if (active !== null && (entry?.container.contains(active) ?? false)) {
        return;
      }
      caretOwnerRef.current = null;
      caretWindowBlurCleanupRef.current?.();
      caretWindowBlurCleanupRef.current = null;
    }
    const HTMLElementCtor = ownerDocument.defaultView?.HTMLElement;
    const activeElement =
      HTMLElementCtor !== undefined && active instanceof HTMLElementCtor
        ? active
        : null;
    const previous =
      activeElement !== null &&
      activeElement !== ownerDocument.body &&
      !(entry?.container.contains(activeElement) ?? false) &&
      !isTerminalTarget(activeElement)
        ? activeElement
        : null;
    caretOwnerRef.current = {
      previous,
      ownerDocument,
      container: entry?.container ?? null,
    };
    const ownerWindow = ownerDocument.defaultView;
    if (ownerWindow !== null) {
      const handleWindowBlur = (): void => {
        releaseCaret();
      };
      ownerWindow.addEventListener('blur', handleWindowBlur);
      caretWindowBlurCleanupRef.current = (): void => {
        ownerWindow.removeEventListener('blur', handleWindowBlur);
      };
    }
  }, [releaseCaret, terminalId]);

  const focusRequestRevision = useSyncExternalStore(
    subscribeTerminalFocusRequests,
    getTerminalFocusRequestRevision,
    getTerminalFocusRequestRevision,
  );

  useEffect(() => {
    if (!focused || !live) return;
    const entry = entryRef.current ?? peekInstance(terminalId);
    if (!entry) return;
    if (
      !consumeTerminalFocusRequest(terminalId, entry.container.ownerDocument)
    ) {
      return;
    }
    rememberCaretPredecessor();
    try {
      entry.term.focus();
    } catch {}
  }, [
    focused,
    live,
    terminalId,
    focusRequestRevision,
    rememberCaretPredecessor,
  ]);

  useEffect(() => {
    if (focused) {
      return (): void => {
        releaseCaret();
      };
    }
    releaseCaret();
    return undefined;
  }, [focused, releaseCaret]);

  useEffect(() => {
    if (focused && live) return;
    clearTerminalFocusRequest(terminalId);
  }, [focused, live, terminalId]);

  useEffect(
    () => (): void => {
      clearTerminalFocusRequest(terminalId);
      releaseCaret();
    },
    [releaseCaret, terminalId],
  );

  const handleMouseDownCapture = (): void => {
    rememberCaretPredecessor();
  };

  const handleMouseDown = (): void => {
    onFocus();
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (!addToChatSelectionHelper) return;
    const modifier = e.metaKey || e.ctrlKey;
    if (modifier && (e.key === 'l' || e.key === 'L')) {
      const entry = entryRef.current ?? peekInstance(terminalId);
      const hasBlocks = blockSelectionsRef.current.length > 0;
      if (entry && (hasBlocks || entry.term.getSelection())) {
        e.preventDefault();
        e.stopPropagation();
        dispatchSelectionToChat();
      }
    }
  };

  const handleFileDragEnter = (event: ReactDragEvent<HTMLDivElement>): void => {
    if (
      !pasteDroppedFiles ||
      getPathsForFiles === undefined ||
      !dataTransferHasFiles(event.dataTransfer)
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    fileDragDepthRef.current += 1;
    setIsFileDropActive(true);
  };

  const handleFileDragLeave = (event: ReactDragEvent<HTMLDivElement>): void => {
    if (
      !pasteDroppedFiles ||
      getPathsForFiles === undefined ||
      fileDragDepthRef.current === 0
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
    if (fileDragDepthRef.current === 0) {
      setIsFileDropActive(false);
    }
  };

  const handleFileDragOver = (event: ReactDragEvent<HTMLDivElement>): void => {
    if (
      !pasteDroppedFiles ||
      getPathsForFiles === undefined ||
      !dataTransferHasFiles(event.dataTransfer)
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = liveRef.current ? 'copy' : 'none';
  };

  const handleFileDrop = (event: ReactDragEvent<HTMLDivElement>): void => {
    if (
      !pasteDroppedFiles ||
      getPathsForFiles === undefined ||
      !dataTransferHasFiles(event.dataTransfer)
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    fileDragDepthRef.current = 0;
    setIsFileDropActive(false);

    if (!liveRef.current) {
      return;
    }

    const dataTransfer = event.dataTransfer;
    const generation = paneGenerationRef.current;
    const entry = entryRef.current ?? peekInstance(terminalId);
    if (!entry) {
      return;
    }
    void resolveDroppedFilePaths(dataTransfer, getPathsForFiles)
      .then((paths) => {
        const pasteText = formatFilePathsForTerminalPaste(paths);
        if (
          !pasteText ||
          !liveRef.current ||
          entry.term.options.disableStdin ||
          generation !== paneGenerationRef.current
        ) {
          return;
        }

        onFocus();
        rememberCaretPredecessor();
        entry.term.focus();
        notifyTerminalInput(terminalId);
        entry.term.paste(pasteText);
      })
      .catch(() => {});
  };

  return (
    <TerminalViewport
      ref={paneRef}
      {...terminalFind.surfaceProps}
      data-testid="terminal-pane"
      emphasis={isFileDropActive ? 'drop' : focused ? 'focus' : 'none'}
      style={{ backgroundColor: TERMINAL_BG_COLOR }}
      onMouseDownCapture={handleMouseDownCapture}
      onMouseDown={handleMouseDown}
      onKeyDownCapture={handleKeyDown}
      onDragEnterCapture={handleFileDragEnter}
      onDragLeaveCapture={handleFileDragLeave}
      onDragOverCapture={handleFileDragOver}
      onDropCapture={handleFileDrop}
      onContextMenu={
        suppressNativeContextMenu
          ? (event): void => event.preventDefault()
          : undefined
      }
    >
      <div ref={hostRef} className="absolute inset-0" />
      {selectionMenuEnabled &&
        blockOverlays.map((overlay, index) => (
          <div
            key={index}
            className="pointer-events-none absolute left-0 right-0 z-10"
            style={{
              top: overlay.top,
              height: overlay.height,
              backgroundColor: 'rgba(120, 168, 120, 0.22)',
            }}
          />
        ))}
      {selectionMenuEnabled && selectionPill !== null && (
        <TerminalSelectionMenu
          top={selectionPill.top}
          left={selectionPill.left}
          onCopy={copySelectionToClipboard}
          onAddToChat={addToChatAvailable ? dispatchSelectionToChat : undefined}
        />
      )}
      {inputFailure && live && (
        <div className="absolute inset-x-3 top-3 z-10">
          <ErrorBanner
            errorSource="terminal-input"
            className=""
            error={
              inputFailure === 'too-large'
                ? "Couldn't paste more than 4MB at once. Paste smaller sections."
                : "Couldn't send all of your input. Part of it may have arrived, so check the terminal before you send it again."
            }
            blockMessageFromReplay={false}
            testId="terminal-input-error"
            onDismiss={(): void =>
              useTerminalInputFailures.setState({ [terminalId]: false })
            }
            dismissLabel="Dismiss terminal input error"
          />
        </div>
      )}
      {readOnlyMessage !== null && readOnlyMessage !== undefined && (
        <div className="pointer-events-none absolute inset-x-3 bottom-3 z-10 flex justify-center">
          <TerminalReadOnlyNotice>
            <span>{readOnlyMessage}</span>
            {onRestart && (
              <Button
                size="compact"
                data-testid="terminal-restart-button"
                onClick={onRestart}
                disabled={restarting}
              >
                Restart terminal
              </Button>
            )}
          </TerminalReadOnlyNotice>
        </div>
      )}
    </TerminalViewport>
  );
}

export const TerminalPane = memo(TerminalPaneImpl);
