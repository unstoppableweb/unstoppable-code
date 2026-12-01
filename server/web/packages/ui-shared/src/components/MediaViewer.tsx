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
  /** Stable identity (the file's path or id). */
  readonly key: string;
  /** The file's name, read out as the viewer's name. */
  readonly name: string;
  readonly kind: MediaThumbnailKind;
  /**
   * What the stage plays or shows: the image, or a playable video URL.
   * `undefined` while it loads, `null` when it cannot be shown here.
   */
  readonly src: string | null | undefined;
  /** The strip's picture: the image, or a video's first frame. */
  readonly thumbnail?: string | null;
}

/**
 * Links a host's media tiles to its viewer, so the picture grows out of the
 * tile it was opened from and shrinks back into it on close. One per viewer;
 * pass it to the viewer and to each tile (`MessageImageAttachment.lightbox`).
 */
export type MediaViewerHandle = Lightbox.LightboxHandle;

export const createMediaViewerHandle = Lightbox.createHandle;

export interface MediaViewerProps {
  readonly items: readonly MediaViewerItem[];
  /** The item on the stage. */
  readonly index: number;
  readonly onIndexChange: (index: number) => void;
  readonly onClose: () => void;
  /**
   * Opens the item in the system's app, offered on the stage when the item
   * cannot be shown here. A rejection is told in the header.
   */
  readonly onOpenExternal?: (item: MediaViewerItem) => void | Promise<void>;
  /**
   * The document of the control that opened the viewer, when that is another
   * window's (a pulled-out panel). The viewer shows over that window and
   * hears its keys there. Defaults to this window's.
   */
  readonly ownerDocument?: Document;
  /**
   * The handle the host's tiles open through. With it, the picture morphs
   * from and back into its tile; without it, the viewer appears in one step.
   */
  readonly handle?: MediaViewerHandle;
  /** The id of the tile the viewer was opened from, its morph's source. */
  readonly openedFromTriggerId?: string;
  /**
   * Set by the host to close the viewer as Escape would (another viewer
   * opened): through ramka, calling off an open it still has pending. Honored
   * from the first render too, for a request made before the viewer mounted.
   */
  readonly closeRequested?: boolean;
  /**
   * Counts tiles of the set clicked while the viewer is mounted (the host
   * opening it again before it has shown, or while it shrinks back). Each
   * such tile's ramka trigger opens the viewer itself.
   */
  readonly retriggers?: number;
  readonly testId?: string;
}

/**
 * Images and videos over the whole window on a black ground (`media-scope`),
 * built on ramka's lightbox (`@ramka/react`): the set's slides scroll and
 * snap, a picture zooms with a pinch, a double click or Ctrl and the wheel,
 * and the arrow keys, Home and End move through the set. Its place in the set
 * sits above it, the previous and next arrows beside it, and the set's
 * thumbnails below. Escape, the close button or a click on the ground
 * outside the media closes it. A video plays with the browser's own controls
 * and starts on its own. Pure display: hosts resolve each item's picture and
 * playable URL, lazily for the item on the stage.
 */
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
  // Where the latest press on a slide began, and whether on the ground: a
  // pan that starts on the picture and ends over the bands is no click on
  // the ground.
  const pressRef = useRef<{
    readonly ground: boolean;
    readonly x: number;
    readonly y: number;
  } | null>(null);
  // Session replay records attributes, so the viewer is named by its
  // replay-blocked name and its place in the set, never by an `aria-label`.
  const nameId = useId();
  const positionId = useId();
  // The item whose external open failed; stepping to another clears it.
  const [openFailedKey, setOpenFailedKey] = useState<string | null>(null);
  // Only the latest open's failure is told: an earlier one that fails later
  // would replace the status of the file just tried.
  const openAttemptRef = useRef(0);
  const count = items.length;
  const current = items[Math.min(Math.max(index, 0), count - 1)];
  // ramka renders into the app's modal page, which owns the modal layer,
  // focus, Escape and the in-app browser yielding beneath it.
  // The page stays mounted, inert while closed, so ramka's portal target
  // exists before it opens and while the picture shrinks back on close.
  const layerRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  // The viewer mounts closed and opens a frame later, so ramka sees it open
  // and can grow the picture out of its tile. A close request shrinks it
  // back first; the host unmounts the viewer once that has finished.
  const [shown, setShown] = useState(false);
  // With a handle, ramka opens it, so it can start the view transition from
  // the tile; its open request then sets `shown`. Root binds the handle in
  // its own effect, which runs before this one.
  const openRef = useRef({ index, triggerId: openedFromTriggerId });
  // The morph needs the opening item's picture on the slide to grow into, so
  // the viewer opens once the host has read it, or after a short wait for a
  // slow read (the picture then fades in where the morph landed). The open
  // starts exactly once, from whichever comes first; Escape during the wait
  // cancels it.
  const openReady = items[openRef.current.index]?.src !== undefined;
  const [openWaitOver, setOpenWaitOver] = useState(false);
  const [waiting, setWaiting] = useState(handle !== undefined);
  const openStartedRef = useRef(false);
  // `handle.open` has been called: ramka may still be preparing (decoding the
  // picture) with `isOpen` false, and only ramka can call that open off.
  const openCalledRef = useRef(false);
  const closeCompletedRef = useRef(false);
  const fallbackCloseRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Bumped by every open ramka is asked for: a close fallback goes only with
  // the open it was set for.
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
  // The host can unmount the viewer (the chat is left) while ramka still
  // prepares an open it was asked for: that reveal would lock the page's
  // scroll after the root that releases it is gone. ramka binds the handle
  // in a layout effect, and an unmount runs layout cleanups parent first,
  // before any passive one: this layout cleanup calls the open off while
  // the handle is still bound.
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
    // Only an unmount drops a pending open: re-renders while it waits for
    // its frame must not cancel it.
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
    // A frame later: ramka flushes its open synchronously, which React
    // refuses inside an effect. The frame is the viewer's own window's, so a
    // pulled-out panel's viewer does not wait on a hidden main window.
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
  // Escape before the viewer has shown (the page is still closed, so its own
  // Escape is not listening yet) drops the open: while it waits, before its
  // frame, or while ramka prepares the transition.
  const [hasShown, setHasShown] = useState(false);
  // The page covers the window (and a live in-app browser yields beneath it)
  // from the first reveal until ramka reports the close finished, so nothing
  // shows through, and no tile takes a click, while the picture shrinks back.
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
      // ramka aborts its pending reveal (and the page's scroll lock) and
      // reports the close, which unmounts the viewer. Should it report
      // nothing for an open it never revealed, the viewer goes anyway.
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
  // A tile clicked while the viewer is mounted: its own ramka trigger has
  // asked ramka to open. This viewer stands down its scheduled open rather
  // than open the earlier item over it, and treats the new open as pending
  // until it shows: Escape and close requests call it off through ramka, an
  // unmount does too, and a fallback set for an earlier close no longer
  // applies.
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
  // Every way out (the app's Escape, a click on the ground) goes through
  // ramka too, so the picture shrinks back into its tile.
  // Without a handle nothing animates, so a close request closes at once.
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
  // ramka runs its view transition on this window's document, so a viewer
  // shown over another window (a pulled-out panel) opens without the morph.
  const morph = handle !== undefined && ownerDocument === undefined;

  // Keep the current thumbnail in view as the set is stepped through, and
  // when the strip mounts: ramka portals it in after the viewer opens.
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

  // Only a click on the ground itself closes: the media, the arrows, the
  // header's controls and the strip's thumbnails keep theirs.
  const closeOnGround = (event: MouseEvent<HTMLElement>): void => {
    if (event.target === event.currentTarget) requestClose();
  };
  // On a slide, ramka's zoom layer fills the bands around a fitted picture:
  // a click there is still on the ground. Anything inside the media box, or a
  // control (the stage's Open in default app), keeps its click, and so does a
  // drag (a pan released over the bands): the press must begin on the ground
  // too and barely move. Noted while capturing, as ramka's pan may keep the
  // press to itself.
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
      // Without tiles to grow from, the viewer appears in one step.
      viewTransition={morph ? MORPH_TIMING : false}
      // Close into the tile of the item on screen, as Photos does; when that
      // tile is not mounted (a collapsed row), into the nearest one.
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
            // ramka steps through the set only while focus is in its stage;
            // from the header and the strip (where focus starts, on Close)
            // the same keys step through it here.
            onKeyDown={(event): void => {
              const next = chromeKeyTarget(event, index, count);
              if (next === null) return;
              event.preventDefault();
              onIndexChange(next);
            }}
          >
            <FocusCloseOnMount closeRef={closeRef} />
            {/* The header sits where the desktop window's title bar takes
              drags: out of the drag region, so its button takes its clicks.
              The name only names the viewer for assistive tech: the picture
              speaks for itself, and a visible name ran under the window's
              traffic lights. */}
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
              {/* Beside the stage's Open in default app, which it reports;
                read out when it appears. */}
              <span role="status" className="shrink-0 text-s fg-secondary">
                {openFailedKey === current.key
                  ? "Couldn't open this file in its default app."
                  : null}
              </span>
              {/* Filled at rest so it reads on any picture's edge. */}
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
            {/* ramka's stage: zoom pans within the carousel's own box, so a
                zoomed picture's edges can come out from under the header and
                the strip. */}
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
                      // The picture on screen is a tab stop, so the keyboard
                      // reaches ramka's zoom and pan keys (+, -, 0, arrows
                      // when zoomed), which it reads only inside the stage.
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

/**
 * The morph's timing, one of ramka's device-tested presets (free-form curves
 * make the launch jump on WebKit).
 */
const MORPH_TIMING: Lightbox.LightboxViewTransitionPreset = 'snappy';

/** The longest the viewer waits for the opening item's read before it opens. */
const OPEN_WAIT_MS = 300;

/** How long a cancelled open may take to report its close before unmounting. */
const CLOSE_FALLBACK_MS = 1000;

/**
 * ramka focuses its dialog container in a layout effect when its content
 * mounts. Opened without a handle, the content mounts after the page's own
 * initial focus, which found Close not there yet, so focus stays on the
 * container. This passive effect runs after every layout effect of that
 * mount and moves focus to Close when nothing more specific has it. Opened
 * through the handle, the content mounts hidden while ramka prepares, and
 * the page focuses Close once it shows.
 */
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

/** A press that moves farther than this before its release is a drag. */
const CLICK_SLOP_PX = 6;

/**
 * Whether a press or click on a slide landed on the ground around the media:
 * not inside the media box, a kept element, or a control. Told by
 * `closest`, not `instanceof`: another window's elements are not this one's.
 */
function isGround(target: EventTarget | null): boolean {
  return (
    target !== null &&
    isElement(target) &&
    target.closest('[data-ramka-media], [data-media-keep], button, a') === null
  );
}

/**
 * A focused video seeks with the arrow keys and jumps to its start or end
 * with Home and End; ramka would turn them into slide navigation. Stopped
 * here, they still reach the video's own controls. Told by the node name,
 * not `instanceof`: another window's elements are not this window's.
 */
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

/**
 * The item a key pressed outside ramka's stage steps to: ArrowLeft and
 * ArrowRight by one, Home and End to the ends. `null` for any other key, a
 * key ramka or a video already handles, or a step past an end.
 */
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

/** An element, told by shape: another window's elements fail `instanceof`. */
function isElement(target: EventTarget): target is Element {
  return 'closest' in target && 'tagName' in target;
}

/** The current thumbnail, scrolled into the strip's view with a margin. */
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

/**
 * One slide's media. A picture zooms in place; ramka sizes it to the slide
 * from its own dimensions once it loads. A video keeps the browser's
 * controls, so it does not zoom.
 */
function MediaStage({
  item,
  morphRef,
  onOpenExternal,
}: {
  readonly item: MediaViewerItem;
  /**
   * The slide's morph target: the loading block until the media is read,
   * then a video's player (an image registers through `Lightbox.Media`),
   * never the whole slide around it.
   */
  readonly morphRef: (node: HTMLElement | null) => void;
  readonly onOpenExternal?: () => void;
}): JSX.Element {
  // A file that reads but cannot be decoded (a corrupt picture, a codec the
  // browser lacks) fails on the element, not in the host. The failure is kept
  // by source, so a new read of this item starts clean.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  // A picture's own size, once it has loaded: ramka fits the picture to the
  // slide from it, and measures too early for a picture still loading.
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
    // The media's size is unknown until it loads, so the block takes a
    // picture's or a video's usual shape at the stage's width.
    return (
      // Shown at once: the viewer has already waited for the read before it
      // opens. Media that opens before it is read morphs into this box, its
      // usual shape, not the whole slide; the box, not the skeleton's own
      // measuring sample, is what ramka captures.
      <DelayedLoadingPlaceholder
        delayMs={0}
        className="items-center justify-center"
      >
        <div
          ref={morphRef}
          className={`${item.kind === 'video' ? 'aspect-video' : 'aspect-4/3'} w-[min(70vw,40rem)] rounded-md`}
        >
          <Skeleton loading label={`Loading ${item.kind}`}>
            {/* Filled, or the skeleton reads it as an empty slot and skips it. */}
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
    // A video keeps the browser's controls and does not zoom: CSS fits it to
    // the slide, so a large recording's controls stay on screen.
    <div
      className="flex size-full items-center justify-center"
      onKeyDown={keepVideoKeys}
    >
      {/* Only the player keeps its clicks: the bands around it close the
          viewer. A tab stop of its own, so Shift+Tab from Close reaches its
          controls. */}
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
