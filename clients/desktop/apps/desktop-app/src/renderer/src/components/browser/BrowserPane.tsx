import { ActionFailureBanner } from '@/components/shared/ActionFailureBanner';
import { browserFailurePlace } from '@/stores/actionFailureStore';
import { Surface } from '@canopy/ui-shared/components';
import { Button } from '@canopy/ui-shared';
import { LoadingSpinner } from '@/components/shared/loading';
import {
  BROWSER_NATIVE_VIEW_COVER_CHANGED_EVENT,
  BROWSER_PAGE_AREA_ID_ATTRIBUTE,
  BROWSER_NATIVE_VIEW_FROZEN_ATTRIBUTE,
  hasBrowserNativeViewOverlay,
  publishNativePageAreaState,
  subscribeBrowserOverlayTopology,
} from '@/lib/browserNativeOverlay';
import { browserLoadingLabel } from '@/lib/browserUrl';
import { BROWSER_VIEW_BOUNDS_INVALIDATED_EVENT } from '@/lib/browserViewBounds';
import {
  selectUnreadConsoleErrorCount,
  selectUnreadDiagnosticCount,
  selectUnreadFailedRequestCount,
  useBrowserStore,
} from '@/stores/browserStore';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import type { BrowserCornerRadii } from '@canopy/desktop-shared/types';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type RefObject,
} from 'react';
import { BrowserAddressBar } from './BrowserAddressBar';
import { BrowserDownloadNotices } from './BrowserDownloadNotices';
import { BrowserFileChooserNotice } from './BrowserFileChooserNotice';
import { BrowserPrintRequestNotice } from './BrowserPrintRequestNotice';
import { BrowserAuthRequestNotice } from './BrowserAuthRequestNotice';
import { BrowserLoginScopeNotice } from './BrowserLoginScopeNotice';
import { BrowserSignInDialog } from './BrowserSignInDialog';
import { BrowserInspector } from './BrowserInspector';
import { BrowserJavaScriptDialogModal } from './BrowserJavaScriptDialogModal';
import { RefreshIcon } from '@canopy/ui-shared/icons/AppIcons';
import { recordBrowserTabPreview } from '@/lib/panels/browser-tab-preview';
import { useHiddenRailContentMounted } from '@/components/activity/useHiddenRailContentMounted';

interface BrowserPaneProps {
  projectId: string;
  worktreeId: string;
  browserId: string;
  visible: boolean;
  maskServerFromReplay?: boolean;
}

const FREEZE_FRAME_CAPTURE_FALLBACK_MS = 250;
const FREEZE_FRAME_FRESH_MS = 300;
const FREEZE_FRAME_PREFETCH_MS = 1_000;
const FREEZE_FRAME_AFTER_LOAD_MS = 500;
const FREEZE_FRAME_PREFETCH_TARGETS =
  'button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="menuitem"], [aria-haspopup]';

function freezeFrameStale(
  pressedAt: number | null,
  capturedAt: number | null,
): boolean {
  if (capturedAt === null) {
    return true;
  }
  const now = performance.now();
  if (
    pressedAt !== null &&
    now - pressedAt <= FREEZE_FRAME_FRESH_MS &&
    pressedAt - capturedAt <= FREEZE_FRAME_PREFETCH_MS
  ) {
    return false;
  }
  return now - capturedAt > FREEZE_FRAME_PREFETCH_MS;
}

function freezeFrameFits(
  frame: BrowserFreezeFrame,
  element: HTMLElement | null,
): boolean {
  const rect = element?.getBoundingClientRect();
  return (
    rect === undefined ||
    (Math.abs(rect.width - frame.width) <= 1 &&
      Math.abs(rect.height - frame.height) <= 1)
  );
}

const RESIZE_SETTLED_REPORT_MS = 160;

let resizeFramesPending = 0;

function afterWindowResizeFrame(callback: () => void): () => void {
  let resizedTo: { width: number; height: number } | null = null;
  const settle = (): void => {
    const seen = resizedTo;
    resizedTo = null;
    if (seen !== null) resizeFramesPending -= 1;
    if (
      seen !== null &&
      seen.width === window.innerWidth &&
      seen.height === window.innerHeight
    ) {
      callback();
    }
  };
  const channel =
    typeof MessageChannel === 'undefined' ? null : new MessageChannel();
  if (channel) channel.port1.onmessage = settle;
  let timer: number | null = null;
  const onResize = (): void => {
    const pending = resizedTo !== null;
    resizedTo = { width: window.innerWidth, height: window.innerHeight };
    if (pending) return;
    resizeFramesPending += 1;
    if (channel) {
      channel.port2.postMessage(null);
    } else {
      timer = window.setTimeout(settle, 0);
    }
  };
  window.addEventListener('resize', onResize);
  return (): void => {
    window.removeEventListener('resize', onResize);
    channel?.port1.close();
    if (timer !== null) window.clearTimeout(timer);
    if (resizedTo !== null) resizeFramesPending -= 1;
    resizedTo = null;
  };
}

function afterNextPaint(callback: () => void): () => void {
  let second: number | null = null;
  const first = requestAnimationFrame(() => {
    second = requestAnimationFrame(callback);
  });
  return (): void => {
    cancelAnimationFrame(first);
    if (second !== null) {
      cancelAnimationFrame(second);
    }
  };
}

function decodeFreezeFrame(image: HTMLImageElement): Promise<void> {
  return typeof image.decode === 'function'
    ? image.decode().catch(() => undefined)
    : Promise.resolve();
}

function roundRect(rect: DOMRect): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  return {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

function useBrowserNativeViewBlocked(
  targetRef: RefObject<HTMLElement | null>,
): boolean {
  const [blocked, setBlocked] = useState(false);

  useEffect(() => {
    let frameId: number | null = null;

    let coveredNow = false;
    const update = (): void => {
      frameId = null;
      const target = targetRef.current;
      const covered = hasBrowserNativeViewOverlay(
        document,
        target?.getBoundingClientRect() ?? null,
      );
      coveredNow = covered;
      setBlocked(covered);
      if (target) publishNativePageAreaState(target, 'covered', covered);
    };

    const scheduleUpdate = (): void => {
      if (frameId !== null) {
        return;
      }
      frameId = requestAnimationFrame(update);
    };

    update();

    const unsubscribeTopology = subscribeBrowserOverlayTopology(
      scheduleUpdate,
      { everyChange: () => coveredNow },
    );

    window.addEventListener('resize', scheduleUpdate);
    window.addEventListener('scroll', scheduleUpdate, true);
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' && targetRef.current
        ? new ResizeObserver(scheduleUpdate)
        : null;
    if (targetRef.current) {
      resizeObserver?.observe(targetRef.current);
    }

    return (): void => {
      unsubscribeTopology();
      resizeObserver?.disconnect();
      window.removeEventListener('resize', scheduleUpdate);
      window.removeEventListener('scroll', scheduleUpdate, true);
      if (frameId !== null) {
        cancelAnimationFrame(frameId);
      }
    };
  }, [targetRef]);

  return blocked;
}

interface BrowserFreezeFrame {
  browserId: string;
  runtimeGeneration?: number;
  epoch: number;
  capturedAt: number;
  width: number;
  height: number;
  dataUrl: string;
}

function readCornerRadii(element: HTMLElement): BrowserCornerRadii {
  const style = getComputedStyle(element);
  const radius = (value: string): number => Number.parseFloat(value) || 0;
  return {
    topLeft: radius(style.borderTopLeftRadius),
    topRight: radius(style.borderTopRightRadius),
    bottomRight: radius(style.borderBottomRightRadius),
    bottomLeft: radius(style.borderBottomLeftRadius),
  };
}

export function BrowserPane({
  projectId,
  worktreeId,
  browserId,
  visible,
  maskServerFromReplay = false,
}: BrowserPaneProps): JSX.Element {
  const snapshot = useBrowserStore((s) => {
    const bucket = s.worktrees[`${projectId}/${worktreeId}`];
    return bucket?.browsers[browserId];
  });
  const live = useBrowserStore((s) => {
    const bucket = s.worktrees[`${projectId}/${worktreeId}`];
    return bucket?.live.has(browserId) ?? false;
  });
  const opening = useBrowserStore(
    (s) => s.openingBrowserIds[browserId] === true,
  );
  const inspectorOpen = useBrowserStore(
    (s) => s.inspectorOpen[browserId] ?? false,
  );
  const dialog = useBrowserStore((s) => s.dialogs[browserId]);
  const authRequest = useBrowserStore((s) => s.authRequests[browserId]);
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const errorCount = useBrowserStore((s) =>
    selectUnreadDiagnosticCount(s, browserId),
  );
  const unreadConsoleErrorCount = useBrowserStore((s) =>
    selectUnreadConsoleErrorCount(s, browserId),
  );
  const unreadFailedRequestCount = useBrowserStore((s) =>
    selectUnreadFailedRequestCount(s, browserId),
  );
  const applySnapshot = useBrowserStore((s) => s.applySnapshot);
  const setActiveBrowser = useBrowserStore((s) => s.setActiveBrowser);
  const setInspectorTab = useBrowserStore((s) => s.setInspectorTab);
  const toggleInspector = useBrowserStore((s) => s.toggleInspector);

  const contentRef = useRef<HTMLDivElement | null>(null);
  const lastVisibleNavigationRef = useRef<string | null>(null);
  const nativeViewBlocked = useBrowserNativeViewBlocked(contentRef);
  const freezeEpochRef = useRef(0);
  const captureInFlightRef = useRef<{
    epoch: number;
    done: Promise<void>;
  } | null>(null);
  const lastCaptureAtRef = useRef<number | null>(null);
  const lastAreaResizeAtRef = useRef<number | null>(null);
  const lastPointerPressAtRef = useRef<number | null>(null);
  const pendingFreezeFrameRef = useRef<BrowserFreezeFrame | null>(null);
  const freezeFrameElementRef = useRef<HTMLImageElement | null>(null);
  const freezeHoldRef = useRef(false);
  const [freezeFrame, setFreezeFrame] = useState<BrowserFreezeFrame | null>(
    null,
  );
  const [paintedFreezeFrame, setPaintedFreezeFrame] =
    useState<BrowserFreezeFrame | null>(null);
  const [freezeCaptureFailed, setFreezeCaptureFailed] = useState(false);
  const [windowResizing, setWindowResizing] = useState(false);
  const freezeFramePaintedRef = useRef(false);
  useEffect(() => {
    let settleTimer: number | null = null;
    const onResize = (): void => {
      if (freezeFramePaintedRef.current) freezeHoldRef.current = true;
      setWindowResizing(true);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        setWindowResizing(false);
      }, RESIZE_SETTLED_REPORT_MS);
    };
    window.addEventListener('resize', onResize);
    return (): void => {
      window.removeEventListener('resize', onResize);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
    };
  }, []);
  const [freezeBlock, setFreezeBlock] = useState<{
    awaitingFreshFrame: boolean;
  } | null>(null);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);

  const liveSeenRef = useRef<{ browserId: string; wasLive: boolean }>({
    browserId,
    wasLive: false,
  });
  if (liveSeenRef.current.browserId !== browserId) {
    liveSeenRef.current = { browserId, wasLive: false };
  }
  if (live) {
    liveSeenRef.current.wasLive = true;
  }

  const hasUrl =
    snapshot?.url !== undefined &&
    snapshot.url.length > 0 &&
    snapshot.url !== 'about:blank';
  const failed = snapshot?.status === 'failed';
  const isNavigating = snapshot?.loading === true;
  const showInitialLoading =
    hasUrl && (opening || (isNavigating && !failed && !hasLoadedOnce));
  const openFailed = failed && !live && !opening;
  const nativeViewAvailable = visible && live && hasUrl && !failed;
  const activeFreezeFrame =
    freezeFrame !== null &&
    freezeFrame.browserId === browserId &&
    freezeFrame.runtimeGeneration === snapshot?.profile?.runtimeGeneration &&
    freezeFrame.epoch === freezeEpochRef.current
      ? freezeFrame
      : null;
  const blockedWhileAvailable = nativeViewBlocked && nativeViewAvailable;
  const blockStarting = blockedWhileAvailable && freezeBlock === null;
  const awaitingFreshFrame = blockStarting
    ? activeFreezeFrame !== null &&
      freezeFrameStale(lastPointerPressAtRef.current, lastCaptureAtRef.current)
    : freezeBlock?.awaitingFreshFrame === true;
  if (blockStarting) {
    setFreezeBlock({ awaitingFreshFrame });
  } else if (!blockedWhileAvailable && freezeBlock !== null) {
    setFreezeBlock(null);
  }
  const windowResizeFrozen =
    windowResizing &&
    activeFreezeFrame !== null &&
    paintedFreezeFrame === activeFreezeFrame;
  freezeFramePaintedRef.current =
    activeFreezeFrame !== null && paintedFreezeFrame === activeFreezeFrame;
  const nativeViewSuppressed =
    windowResizeFrozen ||
    (nativeViewBlocked &&
      ((activeFreezeFrame !== null &&
        paintedFreezeFrame === activeFreezeFrame &&
        !awaitingFreshFrame) ||
        freezeCaptureFailed));
  if (nativeViewSuppressed) {
    freezeHoldRef.current = true;
  }
  useEffect(() => {
    window.dispatchEvent(new Event(BROWSER_NATIVE_VIEW_COVER_CHANGED_EVENT));
  }, [nativeViewSuppressed]);
  const activeFreezeFrameRef = useRef<BrowserFreezeFrame | null>(null);
  activeFreezeFrameRef.current = activeFreezeFrame;
  const viewVisible =
    nativeViewAvailable && !nativeViewSuppressed && !showInitialLoading;

  useEffect(() => {
    if (!visible) {
      return;
    }
    void useBrowserStore
      .getState()
      .ensureLiveView(projectId, worktreeId, browserId);
  }, [projectId, worktreeId, browserId, visible]);

  useEffect(() => {
    if (!live) {
      useBrowserStore.getState().clearDialog(browserId);
      return;
    }
    let cancelled = false;
    void window.api.browser
      .getDialog({ browserId })
      .then((pending) => {
        if (cancelled) {
          return;
        }
        if (pending) {
          useBrowserStore.getState().setDialog(browserId, pending);
        } else {
          useBrowserStore.getState().clearDialog(browserId);
        }
      })
      .catch(() => undefined);
    return (): void => {
      cancelled = true;
    };
  }, [browserId, live, snapshot?.profile?.runtimeGeneration]);

  useEffect(() => {
    freezeEpochRef.current += 1;
    pendingFreezeFrameRef.current = null;
    lastCaptureAtRef.current = null;
    setFreezeFrame(null);
    setFreezeCaptureFailed(false);
  }, [browserId, snapshot?.url, snapshot?.profile?.runtimeGeneration]);

  useEffect(() => {
    setHasLoadedOnce(false);
  }, [browserId, snapshot?.profile?.runtimeGeneration]);

  useEffect(() => {
    if (snapshot?.status === 'ready') {
      setHasLoadedOnce(true);
    }
  }, [snapshot?.status, snapshot?.profile?.runtimeGeneration]);

  const runtimeGeneration = snapshot?.profile?.runtimeGeneration;
  const pageUrlRef = useRef('');
  pageUrlRef.current = snapshot?.url ?? '';
  const pageLoadingRef = useRef(false);
  pageLoadingRef.current = snapshot?.loading === true;
  const nativeViewBlockedRef = useRef(false);
  nativeViewBlockedRef.current = blockedWhileAvailable;

  const captureFreezeFrame = useCallback((): Promise<void> => {
    const inFlight = captureInFlightRef.current;
    if (inFlight !== null && inFlight.epoch === freezeEpochRef.current) {
      return inFlight.done;
    }
    const area = contentRef.current?.getBoundingClientRect();
    if (!area) {
      return Promise.resolve();
    }
    const epoch = freezeEpochRef.current;
    const capturedAt = performance.now();
    const pageUrl = pageUrlRef.current;
    const pageLoading = pageLoadingRef.current;
    const failIfBlocked = (): void => {
      if (freezeEpochRef.current === epoch && nativeViewBlockedRef.current) {
        setFreezeCaptureFailed(true);
      }
    };
    const done = window.api.browser
      .screenshot({
        browserId,
        purpose: 'freeze-frame',
        ...(runtimeGeneration !== undefined
          ? { expectedRuntimeGeneration: runtimeGeneration }
          : {}),
      })
      .then(async (result) => {
        if (!result.dataUrl) {
          failIfBlocked();
          return;
        }
        const image = new Image();
        image.src = result.dataUrl;
        await decodeFreezeFrame(image);
        if (freezeEpochRef.current !== epoch) {
          return;
        }
        lastCaptureAtRef.current = capturedAt;
        if (!pageLoading && !pageLoadingRef.current) {
          recordBrowserTabPreview(browserId, pageUrl, image);
        }
        const frame: BrowserFreezeFrame = {
          browserId,
          runtimeGeneration,
          epoch,
          capturedAt,
          width: Math.round(area.width),
          height: Math.round(area.height),
          dataUrl: result.dataUrl,
        };
        setFreezeFrame((current) => {
          if (current !== null && freezeHoldRef.current) {
            pendingFreezeFrameRef.current = frame;
            return current;
          }
          return frame;
        });
      })
      .catch(failIfBlocked)
      .finally(() => {
        if (captureInFlightRef.current?.epoch === epoch) {
          captureInFlightRef.current = null;
        }
      });
    captureInFlightRef.current = { epoch, done };
    return done;
  }, [browserId, runtimeGeneration]);

  const hasActiveFreezeFrame = activeFreezeFrame !== null;
  useEffect(() => {
    if (!blockedWhileAvailable) {
      setFreezeCaptureFailed(false);
      return undefined;
    }
    if (hasActiveFreezeFrame || freezeCaptureFailed) {
      return undefined;
    }
    void captureFreezeFrame();
    const timeoutId = window.setTimeout(() => {
      setFreezeCaptureFailed(true);
    }, FREEZE_FRAME_CAPTURE_FALLBACK_MS);
    return (): void => {
      window.clearTimeout(timeoutId);
    };
  }, [
    blockedWhileAvailable,
    captureFreezeFrame,
    freezeCaptureFailed,
    hasActiveFreezeFrame,
  ]);

  useEffect(() => {
    if (!awaitingFreshFrame) {
      return undefined;
    }
    let cancelled = false;
    const stopWaiting = (): void => {
      if (!cancelled) {
        setFreezeBlock((block) =>
          block === null ? block : { awaitingFreshFrame: false },
        );
      }
    };
    void captureFreezeFrame().then(stopWaiting);
    const timeoutId = window.setTimeout(
      stopWaiting,
      FREEZE_FRAME_CAPTURE_FALLBACK_MS,
    );
    return (): void => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [awaitingFreshFrame, captureFreezeFrame]);

  const pageReady = snapshot?.status === 'ready';
  useEffect(() => {
    if (!viewVisible || !pageReady || hasActiveFreezeFrame) {
      return undefined;
    }
    let timeoutId = 0;
    const captureOnceStill = (): void => {
      const resizedAt = lastAreaResizeAtRef.current;
      const stillFor =
        resizedAt === null
          ? FREEZE_FRAME_AFTER_LOAD_MS
          : performance.now() - resizedAt;
      if (stillFor < FREEZE_FRAME_AFTER_LOAD_MS) {
        timeoutId = window.setTimeout(
          captureOnceStill,
          FREEZE_FRAME_AFTER_LOAD_MS - stillFor,
        );
        return;
      }
      void captureFreezeFrame();
    };
    timeoutId = window.setTimeout(captureOnceStill, FREEZE_FRAME_AFTER_LOAD_MS);
    return (): void => {
      window.clearTimeout(timeoutId);
    };
  }, [captureFreezeFrame, hasActiveFreezeFrame, pageReady, viewVisible]);

  useEffect(() => {
    if (!viewVisible) {
      return undefined;
    }
    const handleIntent = (event: Event): void => {
      const pointerOver = event.type === 'pointerover';
      if (
        pointerOver &&
        !(
          event.target instanceof Element &&
          event.target.closest(FREEZE_FRAME_PREFETCH_TARGETS)
        )
      ) {
        return;
      }
      const now = performance.now();
      if (!pointerOver) {
        lastPointerPressAtRef.current = now;
      }
      const capturedAt = lastCaptureAtRef.current;
      const maxAge = pointerOver
        ? FREEZE_FRAME_PREFETCH_MS
        : FREEZE_FRAME_FRESH_MS;
      if (capturedAt === null || now - capturedAt > maxAge) {
        void captureFreezeFrame();
      }
    };
    const options = { capture: true, passive: true };
    window.addEventListener('pointerover', handleIntent, options);
    window.addEventListener('pointerdown', handleIntent, options);
    window.addEventListener('contextmenu', handleIntent, options);
    return (): void => {
      window.removeEventListener('pointerover', handleIntent, options);
      window.removeEventListener('pointerdown', handleIntent, options);
      window.removeEventListener('contextmenu', handleIntent, options);
    };
  }, [captureFreezeFrame, viewVisible]);

  useEffect(() => {
    const element = contentRef.current;
    if (
      !element ||
      activeFreezeFrame === null ||
      typeof ResizeObserver === 'undefined'
    ) {
      return undefined;
    }
    const observer = new ResizeObserver(() => {
      if (
        !freezeHoldRef.current &&
        !freezeFrameFits(activeFreezeFrame, element)
      ) {
        pendingFreezeFrameRef.current = null;
        lastCaptureAtRef.current = null;
        setFreezeFrame(null);
      }
    });
    observer.observe(element);
    return (): void => {
      observer.disconnect();
    };
  }, [activeFreezeFrame]);

  const showFreezeFrame =
    activeFreezeFrame !== null && nativeViewAvailable && !showInitialLoading;
  useEffect(() => {
    if (!showFreezeFrame || activeFreezeFrame === null) {
      setPaintedFreezeFrame(null);
      return undefined;
    }
    let cancelled = false;
    let cancelPaint: (() => void) | null = null;
    const element = freezeFrameElementRef.current;
    void (element ? decodeFreezeFrame(element) : Promise.resolve()).then(() => {
      if (cancelled) {
        return;
      }
      cancelPaint = afterNextPaint(() => {
        setPaintedFreezeFrame(activeFreezeFrame);
      });
    });
    return (): void => {
      cancelled = true;
      cancelPaint?.();
    };
  }, [activeFreezeFrame, showFreezeFrame]);

  const nativeViewShownRef = useRef<() => void>(() => undefined);
  nativeViewShownRef.current = (): void => {
    afterNextPaint(() => {
      if (nativeViewBlockedRef.current) {
        return;
      }
      freezeHoldRef.current = false;
      const pending = pendingFreezeFrameRef.current;
      pendingFreezeFrameRef.current = null;
      const next =
        pending !== null && pending.epoch === freezeEpochRef.current
          ? pending
          : activeFreezeFrameRef.current;
      if (next === null) {
        return;
      }
      if (!freezeFrameFits(next, contentRef.current)) {
        lastCaptureAtRef.current = null;
        setFreezeFrame(null);
      } else if (next === pending) {
        setFreezeFrame(pending);
      }
    });
  };

  const sendBounds = useCallback((): void => {
    const target = {
      browserId,
      ...(snapshot?.profile?.runtimeGeneration !== undefined
        ? { expectedRuntimeGeneration: snapshot.profile.runtimeGeneration }
        : {}),
    };
    const el = contentRef.current;
    if (!el || !viewVisible) {
      if (liveSeenRef.current.wasLive) {
        void window.api.browser
          .setVisible({ ...target, visible: false })
          .catch(() => undefined);
      }
      return;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      if (liveSeenRef.current.wasLive) {
        void window.api.browser
          .setVisible({ ...target, visible: false })
          .catch(() => undefined);
      }
      return;
    }
    void window.api.browser
      .setBounds({
        ...target,
        visible: true,
        bounds: roundRect(rect),
        cornerRadii: readCornerRadii(el),
        viewport: { width: window.innerWidth, height: window.innerHeight },
      })
      .then(() => nativeViewShownRef.current())
      .catch(() => nativeViewShownRef.current());
  }, [browserId, viewVisible, snapshot?.profile?.runtimeGeneration]);

  const handleRetry = useCallback((): void => {
    if (openFailed) {
      void useBrowserStore
        .getState()
        .ensureLiveView(projectId, worktreeId, browserId);
      return;
    }
    if (!snapshot?.url || snapshot.url === 'about:blank') {
      return;
    }
    const store = useBrowserStore.getState();
    void (
      failed
        ? store.reopenLiveView(projectId, worktreeId, browserId)
        : store
            .ensureLiveView(projectId, worktreeId, browserId)
            .then(() => false)
    )
      .then(async (reopened) => {
        if (reopened) return;
        applySnapshot(
          await window.api.browser.navigate({ browserId, url: snapshot.url }),
        );
      })
      .catch(() => undefined);
  }, [
    applySnapshot,
    browserId,
    failed,
    openFailed,
    projectId,
    snapshot?.url,
    worktreeId,
  ]);

  const handleActivate = useCallback((): void => {
    void setActiveBrowser(projectId, worktreeId, browserId);
  }, [browserId, projectId, setActiveBrowser, worktreeId]);

  useEffect(() => {
    sendBounds();
    if (!viewVisible) {
      return undefined;
    }
    const el = contentRef.current;
    let observedSize = false;
    const observer = new ResizeObserver(() => {
      if (observedSize) lastAreaResizeAtRef.current = performance.now();
      observedSize = true;
      sendBounds();
    });
    if (el) {
      observer.observe(el);
    }
    const stopAfterFrame = afterWindowResizeFrame(sendBounds);
    let settleTimer: number | null = null;
    const reportWhenSettled = (): void => {
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        sendBounds();
      }, RESIZE_SETTLED_REPORT_MS);
    };
    window.addEventListener('resize', reportWhenSettled);
    return (): void => {
      observer.disconnect();
      stopAfterFrame();
      window.removeEventListener('resize', reportWhenSettled);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
    };
  }, [sendBounds, viewVisible, inspectorOpen]);

  const snapshotStatus = snapshot?.status;
  const snapshotUrl = snapshot?.url;

  useEffect(() => {
    if (!nativeViewAvailable || !snapshotUrl || !hasUrl || failed) {
      return;
    }
    if (snapshotStatus !== 'idle') {
      if (snapshotStatus === 'ready') {
        lastVisibleNavigationRef.current = `${browserId}\0${snapshotUrl}`;
      }
      return;
    }
    const key = `${browserId}\0${snapshotUrl}`;
    if (lastVisibleNavigationRef.current === key) {
      return;
    }
    lastVisibleNavigationRef.current = key;
    void window.api.browser
      .navigate({ browserId, url: snapshotUrl })
      .then((next) => applySnapshot(next))
      .catch(async () => {
        try {
          const next = await window.api.browser.create({
            projectId,
            worktreeId,
            browserId,
            url: snapshotUrl,
            ...(snapshot?.themeMode ? { themeMode: snapshot.themeMode } : {}),
          });
          applySnapshot(next);
          return;
        } catch {}
        lastVisibleNavigationRef.current = null;
      });
  }, [
    applySnapshot,
    browserId,
    failed,
    hasUrl,
    nativeViewAvailable,
    projectId,
    snapshot?.themeMode,
    snapshotStatus,
    snapshotUrl,
    worktreeId,
  ]);

  useEffect(() => {
    let frameId: number | null = null;
    const handleInvalidated = (): void => {
      if (frameId !== null) {
        cancelAnimationFrame(frameId);
      }
      frameId = requestAnimationFrame(() => {
        frameId = null;
        if (resizeFramesPending > 0) return;
        sendBounds();
      });
    };
    window.addEventListener(
      BROWSER_VIEW_BOUNDS_INVALIDATED_EVENT,
      handleInvalidated,
    );
    return (): void => {
      window.removeEventListener(
        BROWSER_VIEW_BOUNDS_INVALIDATED_EVENT,
        handleInvalidated,
      );
      if (frameId !== null) {
        cancelAnimationFrame(frameId);
      }
    };
  }, [sendBounds]);

  useEffect(() => {
    return (): void => {
      if (liveSeenRef.current.wasLive) {
        void window.api.browser
          .setVisible({ browserId, visible: false })
          .catch(() => undefined);
      }
    };
  }, [browserId]);

  const barMounted = useHiddenRailContentMounted(visible, browserId);

  if (!snapshot) {
    return <div className="min-h-0 flex-1" />;
  }

  const Bar = BrowserAddressBar;

  return (
    <div
      className="relative flex min-h-0 min-w-0 flex-1 flex-col"
      data-testid={`browser-pane-${browserId}`}
      data-browser-state={opening ? 'opening' : live ? 'live' : 'inert'}
      onMouseDownCapture={handleActivate}
      onFocusCapture={handleActivate}
    >
      {barMounted ? (
        <Bar
          browserId={browserId}
          snapshot={snapshot}
          inspectorOpen={inspectorOpen}
          errorCount={errorCount}
          onToggleInspector={(): void => {
            if (!inspectorOpen) {
              if (unreadConsoleErrorCount > 0) {
                setInspectorTab(browserId, 'console');
              } else if (unreadFailedRequestCount > 0) {
                setInspectorTab(browserId, 'network');
              }
            }
            toggleInspector(browserId);
          }}
        />
      ) : null}
      <BrowserFileChooserNotice
        browserId={browserId}
        maskServer={maskServerFromReplay}
      />
      <BrowserPrintRequestNotice
        browserId={browserId}
        maskServer={maskServerFromReplay}
      />
      <BrowserLoginScopeNotice
        snapshot={snapshot}
        maskServer={maskServerFromReplay}
      />
      <BrowserAuthRequestNotice
        browserId={browserId}
        maskServer={maskServerFromReplay}
        onSignIn={(): void => setSigningIn(authRequest?.id ?? null)}
      />
      <BrowserDownloadNotices browserId={browserId} />
      <ActionFailureBanner
        place={browserFailurePlace(browserId)}
        shown={visible}
        inset="browser"
      />
      <div className="flex min-h-0 flex-1">
        <Surface
          variant="pane"
          ref={contentRef}
          data-testid="browser-page-area"
          {...{ [BROWSER_PAGE_AREA_ID_ATTRIBUTE]: browserId }}
          data-browser-native-view-available={
            nativeViewAvailable ? 'true' : 'false'
          }
          {...{
            [BROWSER_NATIVE_VIEW_FROZEN_ATTRIBUTE]: nativeViewSuppressed
              ? 'true'
              : 'false',
          }}
          replay="block"
          className="relative min-h-0 min-w-0 flex-1 overflow-hidden"
        >
          {showInitialLoading ? (
            <div
              data-testid="browser-pane-loading"
              role="status"
              className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-s fg-secondary"
            >
              <LoadingSpinner decorative />
              <span className="max-w-full truncate">
                {browserLoadingLabel(snapshot.url)}
              </span>
            </div>
          ) : failed && (hasUrl || openFailed) ? (
            <div
              data-testid="browser-pane-failed"
              className="flex h-full flex-col items-center justify-center px-6 text-center text-s fg-secondary gap-3"
            >
              <div className="flex max-w-full flex-col items-center gap-2">
                <div className="font-medium fg-primary">
                  {openFailed ? "Couldn't open Browser" : 'Unable to load page'}
                </div>
                <div className="max-w-full break-words font-mono text-xs">
                  {snapshot.lastError ?? snapshot.url}
                </div>
              </div>
              <Button
                className=""
                variant="secondary"
                size="compact"
                onClick={handleRetry}
              >
                <RefreshIcon size={14} />
                Try again
              </Button>
            </div>
          ) : !hasUrl ? (
            <div
              data-testid="browser-pane-empty"
              className="flex h-full items-center justify-center text-s fg-secondary"
            >
              Enter a URL to start.
            </div>
          ) : null}
          {showFreezeFrame && (
            <img
              ref={freezeFrameElementRef}
              src={activeFreezeFrame.dataUrl}
              alt=""
              aria-hidden="true"
              decoding="sync"
              data-testid={
                nativeViewSuppressed
                  ? 'browser-pane-freeze-frame'
                  : 'browser-pane-freeze-frame-ready'
              }
              className="pointer-events-none absolute inset-0 h-full w-full object-cover object-left-top"
              draggable={false}
            />
          )}
        </Surface>
        {inspectorOpen && (
          <div
            className={`${POSTHOG_REPLAY_BLOCK_CLASS} flex min-h-0 shrink-0 flex-col`}
            style={{ width: 320, minWidth: 280, maxWidth: '45%' }}
          >
            <BrowserInspector browserId={browserId} />
          </div>
        )}
      </div>
      {dialog && (
        <BrowserJavaScriptDialogModal
          browserId={browserId}
          dialog={dialog}
          maskServer={maskServerFromReplay}
        />
      )}
      {authRequest && signingIn === authRequest.id && (
        <BrowserSignInDialog
          browserId={browserId}
          maskServer={maskServerFromReplay}
          request={authRequest}
          onClose={(): void => setSigningIn(null)}
        />
      )}
    </div>
  );
}
