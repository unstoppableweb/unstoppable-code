import * as Lightbox from '@ramka/react/lightbox';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from 'react';
import {
  ChevronLeftMediumIcon,
  ChevronRightMediumIcon,
  CloseIcon,
} from '../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { Button } from '../primitives/Button';
import { DelayedLoadingPlaceholder } from './DelayedLoadingPlaceholder';
import {
  MediaThumbnail,
  type MediaThumbnailKind,
} from './chat/MessageImageAttachments';
import { WindowPage } from '../primitives/DialogModal';
import { Skeleton } from '../primitives/Skeleton';
import { useOverlayEscape } from '../primitives/useOverlayEscape';

export interface MediaViewerItem {
  readonly key: string;
  readonly name: string;
  readonly kind: MediaThumbnailKind;
  readonly src: string | null | undefined;
  readonly thumbnail?: string | null;
}

export type MediaViewerHandle = Lightbox.LightboxHandle;

export const createMediaViewerHandle = Lightbox.createHandle;

export interface MediaViewerProps {
  readonly items: readonly MediaViewerItem[];
  readonly index: number;
  readonly onIndexChange: (index: number) => void;
  readonly onClose: () => void;
  readonly onOpenExternal?: (item: MediaViewerItem) => void | Promise<void>;
  readonly ownerDocument?: Document;
  readonly handle?: MediaViewerHandle;
  readonly openedFromTriggerId?: string;
  readonly closeRequested?: boolean;
  readonly retriggers?: number;
  readonly testId?: string;
}

export function MediaViewer({
  items,
  index,
  onIndexChange,
  onClose,
  onOpenExternal,
  ownerDocument,
  handle,
  openedFromTriggerId,
  closeRequested = false,
  retriggers = 0,
  testId,
}: MediaViewerProps): JSX.Element | null {
  const stripRef = useRef<HTMLDivElement | null>(null);
  const pressRef = useRef<{
    readonly ground: boolean;
    readonly x: number;
    readonly y: number;
  } | null>(null);
  const nameId = useId();
  const positionId = useId();
  const [openFailedKey, setOpenFailedKey] = useState<string | null>(null);
  const openAttemptRef = useRef(0);
  const count = items.length;
  const current = items[Math.min(Math.max(index, 0), count - 1)];
  const layerRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [shown, setShown] = useState(false);
  const openRef = useRef({ index, triggerId: openedFromTriggerId });
  const openReady = items[openRef.current.index]?.src !== undefined;
  const [openWaitOver, setOpenWaitOver] = useState(false);
  const [waiting, setWaiting] = useState(handle !== undefined);
  const openStartedRef = useRef(false);
  const openCalledRef = useRef(false);
  const closeCompletedRef = useRef(false);
  const fallbackCloseRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openGenerationRef = useRef(0);
  const clearFallbackClose = useCallback((): void => {
    if (fallbackCloseRef.current !== null) {
      clearTimeout(fallbackCloseRef.current);
    }
    fallbackCloseRef.current = null;
  }, []);
  useEffect(
    () => (): void => {
      if (fallbackCloseRef.current !== null) {
        clearTimeout(fallbackCloseRef.current);
      }
    },
    [],
  );
  useLayoutEffect(
    () => (): void => {
      if (
        handle !== undefined &&
        openCalledRef.current &&
        !closeCompletedRef.current &&
        !handle.isOpen
      ) {
        handle.close();
      }
    },
    [handle],
  );
  const waitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openFrameRef = useRef<number | null>(null);
  const clearPendingOpen = useCallback((): void => {
    if (waitTimerRef.current !== null) clearTimeout(waitTimerRef.current);
    if (openFrameRef.current !== null) {
      (ownerDocument?.defaultView ?? window).cancelAnimationFrame(
        openFrameRef.current,
      );
    }
    waitTimerRef.current = null;
    openFrameRef.current = null;
  }, [ownerDocument]);
  useEffect(() => {
    if (!handle) return undefined;
    waitTimerRef.current = setTimeout(() => {
      waitTimerRef.current = null;
      setOpenWaitOver(true);
    }, OPEN_WAIT_MS);
    return clearPendingOpen;
  }, [handle, clearPendingOpen]);
  useEffect(() => {
    if (!handle) {
      setShown(true);
      return;
    }
    if (openStartedRef.current || (!openReady && !openWaitOver)) return;
    openStartedRef.current = true;
    if (waitTimerRef.current !== null) clearTimeout(waitTimerRef.current);
    waitTimerRef.current = null;
    setWaiting(false);
    const frameWindow = ownerDocument?.defaultView ?? window;
    openFrameRef.current = frameWindow.requestAnimationFrame(() => {
      openFrameRef.current = null;
      if (handle.isOpen) return;
      openCalledRef.current = true;
      const { index: openIndex, triggerId } = openRef.current;
      handle.open(
        openIndex,
        triggerId === undefined ? undefined : { triggerId },
      );
    });
  }, [handle, openReady, openWaitOver, ownerDocument]);
  const [hasShown, setHasShown] = useState(false);
  const [covering, setCovering] = useState(false);
  useEffect(() => {
    if (!shown) return;
    setHasShown(true);
    setCovering(true);
  }, [shown]);
  const cancelPendingOpen = (): void => {
    openStartedRef.current = true;
    clearPendingOpen();
    setWaiting(false);
    if (handle && (handle.isOpen || openCalledRef.current)) {
      handle.close();
      clearFallbackClose();
      const generation = openGenerationRef.current;
      fallbackCloseRef.current = setTimeout(() => {
        fallbackCloseRef.current = null;
        if (
          generation === openGenerationRef.current &&
          !closeCompletedRef.current
        ) {
          onClose();
        }
      }, CLOSE_FALLBACK_MS);
      return;
    }
    onClose();
  };
  const firstRetriggersRef = useRef(retriggers);
  useEffect(() => {
    if (retriggers === firstRetriggersRef.current) return;
    openGenerationRef.current += 1;
    openCalledRef.current = true;
    openStartedRef.current = true;
    closeCompletedRef.current = false;
    clearPendingOpen();
    clearFallbackClose();
    setWaiting(false);
    setHasShown(false);
  }, [retriggers, clearPendingOpen, clearFallbackClose]);
  useOverlayEscape(
    handle !== undefined && !hasShown && (waiting || openStartedRef.current),
    cancelPendingOpen,
    ownerDocument,
  );
  const requestClose = (): void => {
    if (!handle) onClose();
    else if (handle.isOpen) handle.close();
    else if (!hasShown) cancelPendingOpen();
  };
  const requestCloseRef = useRef(requestClose);
  useEffect(() => {
    requestCloseRef.current = requestClose;
  });
  useEffect(() => {
    if (closeRequested) requestCloseRef.current();
  }, [closeRequested]);
  const morph = handle !== undefined && ownerDocument === undefined;

  useEffect(() => {
    scrollCurrentThumbIntoView(stripRef.current);
  }, [index]);
  const setStrip = useCallback((node: HTMLDivElement | null): void => {
    stripRef.current = node;
    scrollCurrentThumbIntoView(node);
  }, []);

  if (current === undefined) return null;

  const openExternal = onOpenExternal
    ? (item: MediaViewerItem): void => {
        openAttemptRef.current += 1;
        const attempt = openAttemptRef.current;
        setOpenFailedKey(null);
        void Promise.resolve(onOpenExternal(item)).catch((): void => {
          if (attempt === openAttemptRef.current) setOpenFailedKey(item.key);
        });
      }
    : undefined;

  const closeOnGround = (event: MouseEvent<HTMLElement>): void => {
    if (event.target === event.currentTarget) requestClose();
  };
  const notePress = (event: PointerEvent<HTMLElement>): void => {
    pressRef.current = {
      ground: isGround(event.target),
      x: event.clientX,
      y: event.clientY,
    };
  };
  const closeOutsideMedia = (event: MouseEvent<HTMLElement>): void => {
    const press = pressRef.current;
    pressRef.current = null;
    if (
      press?.ground === true &&
      Math.hypot(event.clientX - press.x, event.clientY - press.y) <=
        CLICK_SLOP_PX &&
      isGround(event.target)
    ) {
      requestClose();
    }
  };

  return (
    <Lightbox.Root
      open={shown}
      onOpenChange={setShown}
      onOpenChangeComplete={(open): void => {
        if (open) return;
        setCovering(false);
        closeCompletedRef.current = true;
        onClose();
      }}
      value={index}
      onValueChange={(next): void => onIndexChange(next)}
      count={count}
      viewTransition={morph ? MORPH_TIMING : false}
      morphTo="closest"
      {...(handle ? { handle } : {})}
    >
      <WindowPage
        open={shown || covering}
        keepMounted
        onClose={requestClose}
        aria-labelledby={count > 1 ? `${nameId} ${positionId}` : nameId}
        dataTestId={testId}
        initialFocusRef={closeRef}
        {...(ownerDocument ? { ownerDocument } : {})}
      >
        <div ref={layerRef} className="relative size-full" />
        <Lightbox.Portal container={layerRef}>
          <Lightbox.Content
            aria-labelledby={count > 1 ? `${nameId} ${positionId}` : nameId}
            className="media-scope electron-no-drag absolute inset-0 flex flex-col outline-none"
            onKeyDown={(event): void => {
              const next = chromeKeyTarget(event, index, count);
              if (next === null) return;
              event.preventDefault();
              onIndexChange(next);
            }}
          >
            <FocusCloseOnMount closeRef={closeRef} />
            <div
              className="relative flex shrink-0 items-center justify-end gap-3 p-6"
              onClick={closeOnGround}
              data-testid={
                testId === undefined ? undefined : `${testId}-ground`
              }
            >
              <span id={nameId} className={`sr-only ${REPLAY_BLOCK_CLASS}`}>
                {current.name}
              </span>
              {count > 1 ? (
                <Lightbox.Counter
                  id={positionId}
                  className="pointer-events-none absolute inset-x-0 text-center text-s tabular-nums fg-tertiary"
                >
                  {({ current: position, total }) => `${position} of ${total}`}
                </Lightbox.Counter>
              ) : null}
              <span role="status" className="shrink-0 text-s fg-secondary">
                {openFailedKey === current.key
                  ? "Couldn't open this file in its default app."
                  : null}
              </span>
              <Lightbox.Close
                render={
                  <Button
                    ref={closeRef}
                    variant="secondary"
                    size="lg"
                    iconOnly
                    aria-label="Close"
                    data-testid={
                      testId === undefined ? undefined : `${testId}-close`
                    }
                  >
                    <CloseIcon size="sm" />
                  </Button>
                }
              />
            </div>
            <Lightbox.Stage className="relative flex min-h-0 flex-1">
              <Lightbox.Slides
                aria-label="Media"
                aria-roledescription="carousel"
                className="min-h-0 flex-1 scrollbar-hide"
              >
                {items.map((item, itemIndex) => (
                  <Lightbox.Slide
                    key={item.key}
                    className="h-full min-w-full shrink-0 grow-0 basis-full px-20 py-2"
                    onPointerDownCapture={notePress}
                    onClick={closeOutsideMedia}
                  >
                    <Lightbox.Item
                      index={itemIndex}
                      aria-roledescription="slide"
                      aria-label={`${itemIndex + 1} of ${count}`}
                      {...(itemIndex === index && item.kind === 'image'
                        ? { tabIndex: 0 }
                        : {})}
                      className="focus-ring flex size-full items-center justify-center rounded-md"
                    >
                      {({ morphRef }): JSX.Element => (
                        <MediaStage
                          item={item}
                          morphRef={morphRef}
                          {...(openExternal
                            ? { onOpenExternal: (): void => openExternal(item) }
                            : {})}
                        />
                      )}
                    </Lightbox.Item>
                  </Lightbox.Slide>
                ))}
              </Lightbox.Slides>
              {count > 1 ? (
                <>
                  <div className="pointer-events-none absolute inset-y-0 left-6 flex items-center *:pointer-events-auto">
                    <Lightbox.Previous
                      render={
                        <Button
                          variant="ghost"
                          iconOnly
                          aria-label="Previous"
                          data-testid={
                            testId === undefined
                              ? undefined
                              : `${testId}-previous`
                          }
                        >
                          <ChevronLeftMediumIcon size="xl" />
                        </Button>
                      }
                    />
                  </div>
                  <div className="pointer-events-none absolute inset-y-0 right-6 flex items-center *:pointer-events-auto">
                    <Lightbox.Next
                      render={
                        <Button
                          variant="ghost"
                          iconOnly
                          aria-label="Next"
                          data-testid={
                            testId === undefined ? undefined : `${testId}-next`
                          }
                        >
                          <ChevronRightMediumIcon size="xl" />
                        </Button>
                      }
                    />
                  </div>
                </>
              ) : null}
            </Lightbox.Stage>
            {count > 1 ? (
              <div
                className="flex shrink-0 justify-center px-6 pb-6 pt-2"
                onClick={closeOnGround}
              >
                <div
                  ref={setStrip}
                  role="group"
                  aria-label="Media"
                  className="flex max-w-full gap-2 overflow-x-auto p-1 scrollbar-hide"
                >
                  {items.map((item, itemIndex) => (
                    <MediaThumbnail
                      key={item.key}
                      src={item.thumbnail ?? null}
                      kind={item.kind}
                      name={item.name}
                      current={itemIndex === index}
                      label={
                        item.kind === 'video' ? 'Show video' : 'Show image'
                      }
                      onSelect={(): void => onIndexChange(itemIndex)}
                    />
                  ))}
                </div>
              </div>
            ) : (
              <div className="h-6 shrink-0" onClick={closeOnGround} />
            )}
          </Lightbox.Content>
        </Lightbox.Portal>
      </WindowPage>
    </Lightbox.Root>
  );
}

const MORPH_TIMING: Lightbox.LightboxViewTransitionPreset = 'snappy';

const OPEN_WAIT_MS = 300;

const CLOSE_FALLBACK_MS = 1000;

function FocusCloseOnMount({
  closeRef,
}: {
  readonly closeRef: RefObject<HTMLButtonElement | null>;
}): null {
  useEffect(() => {
    const close = closeRef.current;
    if (close === null) return;
    const active = close.ownerDocument.activeElement;
    if (
      active === null ||
      active === close.ownerDocument.body ||
      active.getAttribute('role') === 'dialog'
    ) {
      close.focus({ preventScroll: true });
    }
  }, [closeRef]);
  return null;
}

const CLICK_SLOP_PX = 6;

function isGround(target: EventTarget | null): boolean {
  return (
    target !== null &&
    isElement(target) &&
    target.closest('[data-ramka-media], [data-media-keep], button, a') === null
  );
}

function keepVideoKeys(event: KeyboardEvent<HTMLDivElement>): void {
  if (
    VIDEO_KEYS.has(event.key) &&
    'nodeName' in event.target &&
    event.target.nodeName === 'VIDEO'
  ) {
    event.stopPropagation();
  }
}

const VIDEO_KEYS: ReadonlySet<string> = new Set([
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
]);

function chromeKeyTarget(
  event: KeyboardEvent<HTMLDivElement>,
  index: number,
  count: number,
): number | null {
  if (event.defaultPrevented || event.altKey || event.metaKey) return null;
  if (event.ctrlKey || event.shiftKey) return null;
  const target = event.target;
  if (
    isElement(target) &&
    (target.closest('[data-ramka-stage]') !== null ||
      target.nodeName === 'VIDEO')
  ) {
    return null;
  }
  const next =
    event.key === 'ArrowLeft'
      ? index - 1
      : event.key === 'ArrowRight'
        ? index + 1
        : event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? count - 1
            : null;
  return next === null || next < 0 || next >= count || next === index
    ? null
    : next;
}

function isElement(target: EventTarget): target is Element {
  return 'closest' in target && 'tagName' in target;
}

function scrollCurrentThumbIntoView(strip: HTMLElement | null): void {
  const thumb = strip?.querySelector<HTMLElement>('[aria-current="true"]');
  if (!strip || !thumb) return;
  const left = thumb.offsetLeft - strip.offsetLeft;
  const right = left + thumb.offsetWidth;
  if (left < strip.scrollLeft) strip.scrollLeft = left - 8;
  else if (right > strip.scrollLeft + strip.clientWidth) {
    strip.scrollLeft = right - strip.clientWidth + 8;
  }
}

function MediaStage({
  item,
  morphRef,
  onOpenExternal,
}: {
  readonly item: MediaViewerItem;
  readonly morphRef: (node: HTMLElement | null) => void;
  readonly onOpenExternal?: () => void;
}): JSX.Element {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [size, setSize] = useState<{
    readonly src: string;
    readonly width: number;
    readonly height: number;
  } | null>(null);
  const readSize = useCallback((image: HTMLImageElement | null): void => {
    if (image === null || !image.complete || image.naturalWidth === 0) return;
    const next = {
      src: image.currentSrc || image.src,
      width: image.naturalWidth,
      height: image.naturalHeight,
    };
    setSize((current) =>
      current?.src === next.src &&
      current.width === next.width &&
      current.height === next.height
        ? current
        : next,
    );
  }, []);
  if (item.src === undefined) {
    return (
      <DelayedLoadingPlaceholder
        delayMs={0}
        className="items-center justify-center"
      >
        <div
          ref={morphRef}
          className={`${item.kind === 'video' ? 'aspect-video' : 'aspect-4/3'} w-[min(70vw,40rem)] rounded-md`}
        >
          <Skeleton loading label={`Loading ${item.kind}`}>
            <div skullet-block="" className="size-full rounded-md bg-muted" />
          </Skeleton>
        </div>
      </DelayedLoadingPlaceholder>
    );
  }
  const src = item.src;
  if (src === null || src === failedSrc) {
    return (
      <div
        data-media-keep=""
        className="flex flex-col items-center gap-3 text-s fg-secondary"
      >
        <span>This {item.kind} can't be shown here.</span>
        {onOpenExternal ? (
          <Button variant="secondary" onClick={onOpenExternal}>
            Open in default app
          </Button>
        ) : null}
      </div>
    );
  }
  const fit = size?.src === src ? size : null;
  return item.kind === 'video' ? (
    <div
      className="flex size-full items-center justify-center"
      onKeyDown={keepVideoKeys}
    >
      <video
        key={item.key}
        ref={morphRef}
        data-media-keep=""
        tabIndex={0}
        src={src}
        onError={(): void => setFailedSrc(src)}
        controls
        autoPlay
        playsInline
        aria-label={item.name}
        className={`max-h-full max-w-full rounded-md ${REPLAY_BLOCK_CLASS}`}
      />
    </div>
  ) : (
    <Lightbox.Zoom maxZoom={6}>
      <Lightbox.Media
        className="overflow-hidden rounded-md"
        {...(fit ? { width: fit.width, height: fit.height } : {})}
      >
        <img
          key={item.key}
          ref={readSize}
          src={src}
          onLoad={(event): void => readSize(event.currentTarget)}
          onError={(): void => setFailedSrc(src)}
          alt={item.name}
          draggable={false}
          className={`select-none ${REPLAY_BLOCK_CLASS}`}
        />
      </Lightbox.Media>
    </Lightbox.Zoom>
  );
}
