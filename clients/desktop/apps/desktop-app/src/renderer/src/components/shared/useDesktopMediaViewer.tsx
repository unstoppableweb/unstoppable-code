import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { documentPreviewMaxBytes } from '@canopy/protocol/document-preview';
import {
  createMediaViewerHandle,
  MediaViewer,
  type MediaViewerHandle,
  type MediaViewerItem,
  useOverlayEscape,
} from '@canopy/ui-shared/components';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { getFilenameFromPath, VIDEO_FILENAME } from '@/lib/file-type';
import { resolveDesktopDocumentBytes } from '@/lib/file-viewer/desktop-document-bytes';
import { usePanelOwnerDocument } from '@/lib/panels/panel-owner-document';
import { shrinkPicture } from '@/lib/shrink-picture';
import { useChatStore } from '@/stores/chatStore';

/** One image or video to show, by its file. */
export interface DesktopMediaSource {
  readonly absolutePath: string;
  /** Defaults to the file's name. */
  readonly name?: string;
  /** Defaults from the file's extension. */
  readonly kind?: 'image' | 'video';
  /**
   * The scope this video is read through, when it is not the set's (a
   * composer file imported into another scope).
   */
  readonly target?: DesktopMediaTarget;
}

/** The worktree whose files the viewer reads; videos are read through it. */
export interface DesktopMediaTarget {
  readonly projectId: string;
  readonly worktreeId: string;
}

interface OpenSet {
  readonly sources: readonly DesktopMediaSource[];
  readonly index: number;
  /** The scope videos are read through, fixed when the set is opened. */
  readonly target: DesktopMediaTarget | undefined;
  /** Another window's document, when the host sits in a pulled-out panel. */
  readonly ownerDocument: Document | undefined;
  /** Where the set was opened, for the viewer's morph from that tile. */
  readonly openedAt: number;
  /** Opened from a tile given `handle`, so the viewer morphs from it. */
  readonly fromTile: boolean;
  /** Close requests made before this set opened, which it outlives. */
  readonly closeRequestsAtOpen: number;
  /**
   * Tiles clicked while this host's viewer was already mounted; each one's
   * ramka trigger opened the viewer itself.
   */
  readonly retriggers: number;
}

function kindOf(source: DesktopMediaSource): 'image' | 'video' {
  return (
    source.kind ??
    (VIDEO_FILENAME.test(source.absolutePath) ? 'video' : 'image')
  );
}

function videoType(path: string): string {
  return /\.webm$/i.test(path)
    ? 'video/webm'
    : /\.mov$/i.test(path)
      ? 'video/quicktime'
      : 'video/mp4';
}

/**
 * A picture from the preview handler: the image, or a video's first frame.
 * With `edgePx` a whole image is cut down off the main thread to that square;
 * a video's frame is small already.
 */
async function readPicture(
  absolutePath: string,
  videoFrame: boolean,
  edgePx?: number,
): Promise<string | null> {
  try {
    const preview = await window.api.readFilePreview(
      videoFrame ? { absolutePath, videoFrame } : { absolutePath },
    );
    if (preview.kind !== 'image') return null;
    return edgePx === undefined || videoFrame
      ? preview.content
      : await shrinkPicture(preview.content, edgePx);
  } catch (error) {
    reportClientAppError(error);
    return null;
  }
}

/**
 * A mounted host: asks its viewer to close (through ramka, the way Escape
 * does), unmounts it outright, and says whether it has a set.
 */
interface ViewerHost {
  readonly requestClose: () => void;
  forceClose: () => void;
  showing: boolean;
}

/**
 * Every mounted host, so opening one viewer closes the others: one per
 * message, and pulled-out panels share this renderer. Only one viewer ever
 * holds ramka's page scroll lock, which ramka takes on the main window's
 * document wherever the viewer shows and restores to what it found: a
 * viewer that locked while another was still closing would restore the
 * other's lock. So a new open waits until every other viewer has finished
 * closing (the way Escape closes it, through ramka, which also calls off a
 * reveal it still had pending). The latest open replaces one still waiting.
 */
const viewerHosts = new Set<ViewerHost>();
let waitingOpen: {
  readonly host: ViewerHost;
  readonly run: () => void;
  /** Called once the waiting open runs or is dropped. */
  readonly settle: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
} | null = null;
/**
 * A viewer that has not reported its close by then is unmounted, and the
 * waiting one opens: a click is never lost.
 */
const WAITING_OPEN_MAX_MS = 1500;

function anotherShowing(host: ViewerHost): boolean {
  for (const other of viewerHosts) {
    if (other !== host && other.showing) return true;
  }
  return false;
}

function dropWaitingOpen(): void {
  const waiting = waitingOpen;
  if (waiting === null) return;
  clearTimeout(waiting.timer);
  waitingOpen = null;
  waiting.settle();
}

function runWaitingOpen(): void {
  const waiting = waitingOpen;
  if (waiting === null || anotherShowing(waiting.host)) return;
  dropWaitingOpen();
  waiting.run();
}

/** Thumbnail reads in flight at once. */
const THUMBNAIL_CONCURRENCY = 3;
/**
 * Strip items either side of the stage that get a picture: about what the
 * strip shows at once. The reach follows the stage as the set is stepped
 * through, so a large set is never read in one go.
 */
const THUMBNAIL_REACH = 12;
/** The strip draws a picture at 64px; twice that covers a dense screen. */
const THUMBNAIL_EDGE_PX = 128;

/**
 * The shared `MediaViewer` for desktop files: `open(sources, index)` shows a
 * set of images and videos over the window. Thumbnails load for the items
 * near the stage, a few at a time, as small copies, and are dropped when the
 * viewer closes. Only the item on the stage holds its full picture or, for a
 * video, its bytes as a playable URL (released when it leaves the stage).
 * Videos are read through `target`, the scope whose file roots hold the
 * files; a host that names none gets the worktree selected when the set is
 * opened. The viewer shows over the window the host is in: `viewer` is
 * always rendered, so a pulled-out panel's viewer finds its own document.
 * `canOpenExternal: false` leaves out Open in default app, for a folder
 * whose files another app may not open.
 * Tiles given `handle` (with their place in the set) are the viewer's morph
 * sources: opened with `fromTile`, the picture grows out of the tile and
 * shrinks back into it; any other opener shows the viewer in one step.
 */
export function useDesktopMediaViewer(
  target?: DesktopMediaTarget,
  options?: { readonly canOpenExternal?: boolean },
): {
  readonly open: (
    sources: readonly DesktopMediaSource[],
    index: number,
    options?: { readonly fromTile?: boolean },
  ) => void;
  readonly viewer: JSX.Element;
  /**
   * The ramka trigger a media tile renders for its file, so the viewer grows
   * out of it and shrinks back into it: the handle, the file's place in the
   * open set (in the row's own list while none is open), and the trigger id.
   */
  readonly tileLightbox: (
    absolutePath: string,
    rowIndex: number,
  ) => {
    readonly handle: MediaViewerHandle;
    readonly index: number;
    readonly triggerId: string;
  };
} {
  const canOpenExternal = options?.canOpenExternal ?? true;
  const [handle] = useState(createMediaViewerHandle);
  // A tile's ramka trigger id names its place in the set, never its file:
  // session replay records the id, and a file's name or path is private.
  const triggerIdPrefix = useId();
  const triggerIdFor = useCallback(
    (index: number): string => `${triggerIdPrefix}media-${index}`,
    [triggerIdPrefix],
  );
  const [set, setSet] = useState<OpenSet | null>(null);
  // The set as of the last render, for a click while it is still open.
  const setRef = useRef(set);
  useEffect(() => {
    setRef.current = set;
  }, [set]);
  // Bumped to ask the open viewer to close through ramka (another opened).
  // Counted in a ref as well, so a set opened in the same tick as a request
  // knows it came after: that viewer closes as soon as it mounts.
  const [closeRequest, setCloseRequest] = useState(0);
  const closeRequestsRef = useRef(0);
  // One video read at a time: main reads a whole file (up to the preview's
  // cap) for each, and a read cannot be cancelled once it is sent. Stepping
  // past a video before its turn comes skips its read altogether.
  const videoReadRef = useRef<Promise<void>>(Promise.resolve());
  // Marks the host's place in the page: its document is the window the
  // viewer opens over.
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const [thumbnails, setThumbnails] = useState<Map<string, string | null>>(
    () => new Map(),
  );
  const [stage, setStage] = useState<{
    readonly path: string;
    readonly src: string | null;
  } | null>(null);

  // Thumbnail reads: asked once per file while the viewer is open, a few at
  // a time. `session` changes whenever the viewer opens or closes, so a read
  // that lands after its viewer is gone is dropped, not kept.
  const requestedRef = useRef(new Set<string>());
  const queueRef = useRef<DesktopMediaSource[]>([]);
  const readingRef = useRef(0);
  const sessionRef = useRef(0);
  const resetThumbnails = useCallback((): void => {
    sessionRef.current += 1;
    requestedRef.current = new Set();
    queueRef.current = [];
    setThumbnails(new Map());
  }, []);

  // The window an open of this host waits in, while another viewer closes.
  const [queuedIn, setQueuedIn] = useState<Document | null>(null);
  // This host's entry in the registry.
  const [host] = useState(
    (): ViewerHost => ({
      requestClose: (): void => {
        closeRequestsRef.current += 1;
        setCloseRequest(closeRequestsRef.current);
      },
      // Set below, once `close` exists.
      forceClose: (): void => undefined,
      showing: false,
    }),
  );
  const open = useCallback(
    (
      sources: readonly DesktopMediaSource[],
      index: number,
      openOptions?: { readonly fromTile?: boolean },
    ): void => {
      if (sources.length === 0) return;
      // Read once, here: a hook in every message that subscribed to the
      // store would wake on each change to it while its viewer is closed.
      const selected = useChatStore.getState().selectedWorktree;
      const effectiveTarget =
        target ??
        (selected
          ? {
              projectId: selected.projectId,
              worktreeId: selected.worktreeId,
            }
          : undefined);
      if (
        effectiveTarget !== undefined &&
        isPairedComputerId(effectiveTarget.projectId)
      ) {
        return;
      }
      const fromTile = openOptions?.fromTile ?? false;
      // A tile clicked while this host's set is still open (waiting for its
      // picture, or shrinking back) opens that set again: the tiles' ramka
      // triggers carry their places in it, which a preview failing in the
      // row since cannot shift.
      const openSet = setRef.current;
      const clicked = sources[index]?.absolutePath;
      const openIndex =
        fromTile && openSet !== null
          ? openSet.sources.findIndex(
              (source) => source.absolutePath === clicked,
            )
          : -1;
      const nextSources =
        openIndex >= 0 ? (openSet?.sources ?? sources) : sources;
      const start =
        openIndex >= 0
          ? openIndex
          : Math.min(Math.max(index, 0), sources.length - 1);
      const hostDocument = anchorRef.current?.ownerDocument;
      // Reopening the set already open (a double click on its tile) keeps
      // its thumbnails: the same sources and place would not ask for them
      // again.
      const sameSet = openSet !== null && nextSources === openSet.sources;
      const show = (): void => {
        if (!sameSet) resetThumbnails();
        host.showing = true;
        setSet({
          sources: nextSources,
          index: start,
          openedAt: start,
          fromTile,
          closeRequestsAtOpen: closeRequestsRef.current,
          retriggers: fromTile && openSet !== null ? openSet.retriggers + 1 : 0,
          target: effectiveTarget,
          ownerDocument:
            hostDocument !== undefined && hostDocument !== document
              ? hostDocument
              : undefined,
        });
      };
      dropWaitingOpen();
      for (const other of viewerHosts) {
        if (other !== host && other.showing) other.requestClose();
      }
      if (!anotherShowing(host)) {
        show();
        return;
      }
      // No viewer is mounted for it yet, so Escape in the window it was
      // asked from calls the waiting open off.
      setQueuedIn(hostDocument ?? document);
      waitingOpen = {
        host,
        run: show,
        settle: (): void => setQueuedIn(null),
        timer: setTimeout(() => {
          // A viewer still closing at the cap is unmounted rather than
          // opened over: its root releases the page's scroll lock as it
          // unmounts, so the new viewer never saves the old lock as its
          // restore value. Its close then lets the waiting open run.
          for (const other of viewerHosts) {
            if (other !== host && other.showing) other.forceClose();
          }
          runWaitingOpen();
        }, WAITING_OPEN_MAX_MS),
      };
    },
    [host, resetThumbnails, target],
  );
  useOverlayEscape(
    queuedIn !== null,
    (): void => {
      if (waitingOpen?.host === host) dropWaitingOpen();
    },
    queuedIn ?? undefined,
  );
  // ramka reports the close once it has restored the page's scroll, so an
  // open waiting on this viewer can take the lock now.
  const close = useCallback((): void => {
    resetThumbnails();
    host.showing = false;
    setSet(null);
    setStage(null);
    runWaitingOpen();
  }, [host, resetThumbnails]);
  useEffect(() => {
    host.forceClose = close;
  }, [host, close]);
  useEffect(() => {
    viewerHosts.add(host);
    return (): void => {
      viewerHosts.delete(host);
      host.showing = false;
      if (waitingOpen?.host === host) dropWaitingOpen();
      else runWaitingOpen();
    };
  }, [host]);

  // A pulled-out panel's window can close while its viewer is open, and the
  // panel returns to the main window without unmounting this host: the
  // viewer closes with that window, so its video URL and thumbnails go.
  // `pagehide` covers a window that unloads; the window host's own check for
  // a closed window fires none, so the viewer also closes once the panel is
  // shown in another window than the one it opened over.
  const viewerWindow = set?.ownerDocument?.defaultView ?? null;
  useEffect(() => {
    if (viewerWindow === null) return undefined;
    viewerWindow.addEventListener('pagehide', close);
    return (): void => {
      viewerWindow.removeEventListener('pagehide', close);
    };
  }, [close, viewerWindow]);
  const panelDocument = usePanelOwnerDocument() ?? document;
  const viewerDocument = set === null ? null : (set.ownerDocument ?? document);
  useEffect(() => {
    if (viewerDocument !== null && viewerDocument !== panelDocument) close();
  }, [close, panelDocument, viewerDocument]);

  const pumpThumbnails = useCallback((): void => {
    while (
      readingRef.current < THUMBNAIL_CONCURRENCY &&
      queueRef.current.length > 0
    ) {
      const source = queueRef.current.shift();
      if (source === undefined) return;
      const path = source.absolutePath;
      const session = sessionRef.current;
      readingRef.current += 1;
      const videoFrame = kindOf(source) === 'video';
      void readPicture(path, videoFrame, THUMBNAIL_EDGE_PX).then((src) => {
        readingRef.current -= 1;
        if (session === sessionRef.current) {
          setThumbnails((current) => new Map(current).set(path, src));
        }
        pumpThumbnails();
      });
    }
  }, []);

  // When the host goes, nothing more is read: the queue is emptied, and a
  // read that lands late is dropped.
  useEffect(
    () => (): void => {
      sessionRef.current += 1;
      queueRef.current = [];
    },
    [],
  );

  // Thumbnails for the items near the stage, nearest first.
  const sources = set?.sources;
  const stageIndex = set?.index;
  useEffect(() => {
    if (!sources || stageIndex === undefined) return;
    const distance = new Map(
      sources.map((source, index) => [
        source.absolutePath,
        Math.abs(index - stageIndex),
      ]),
    );
    // A jump leaves the earlier position's pending reads out of reach:
    // they are dropped, and may be asked for again on the way back.
    queueRef.current = queueRef.current.filter((source) => {
      const near =
        (distance.get(source.absolutePath) ?? Infinity) <= THUMBNAIL_REACH;
      if (!near) requestedRef.current.delete(source.absolutePath);
      return near;
    });
    for (const source of sources) {
      const path = source.absolutePath;
      if ((distance.get(path) ?? Infinity) > THUMBNAIL_REACH) continue;
      if (requestedRef.current.has(path)) continue;
      requestedRef.current.add(path);
      queueRef.current.push(source);
    }
    // Nearest the stage first, then outward.
    queueRef.current.sort(
      (a, b) =>
        (distance.get(a.absolutePath) ?? Infinity) -
        (distance.get(b.absolutePath) ?? Infinity),
    );
    pumpThumbnails();
  }, [pumpThumbnails, sources, stageIndex]);

  // The stage: an image's full picture, or a video's bytes as a URL.
  const current = set ? set.sources[set.index] : undefined;
  const currentPath = current?.absolutePath;
  const currentKind = current ? kindOf(current) : undefined;
  const currentTarget = current?.target ?? set?.target;
  const projectId = currentTarget?.projectId;
  const worktreeId = currentTarget?.worktreeId;
  useEffect(() => {
    if (currentPath === undefined || currentKind === undefined) {
      return undefined;
    }
    const path = currentPath;
    const controller = new AbortController();
    let objectUrl: string | null = null;
    setStage(null);
    if (currentKind === 'image') {
      void readPicture(path, false).then((src) => {
        if (!controller.signal.aborted) setStage({ path, src });
      });
    } else if (projectId === undefined || worktreeId === undefined) {
      setStage({ path, src: null });
    } else {
      videoReadRef.current = videoReadRef.current.then(async () => {
        // Left the stage while an earlier read was still running.
        if (controller.signal.aborted) return;
        try {
          const result = await resolveDesktopDocumentBytes(
            () =>
              window.api.readFileDocumentBytes({
                absolutePath: path,
                workspaceTarget: { projectId, worktreeId },
              }),
            controller.signal,
            documentPreviewMaxBytes(path),
          );
          if (controller.signal.aborted) return;
          if (result.status !== 'ready') {
            setStage({ path, src: null });
            return;
          }
          objectUrl = URL.createObjectURL(
            new Blob([result.bytes], { type: videoType(path) }),
          );
          setStage({ path, src: objectUrl });
        } catch (error) {
          // The reader throws only for a read that was left behind.
          if (controller.signal.aborted) return;
          reportClientAppError(error);
          setStage({ path, src: null });
        }
      });
    }
    return (): void => {
      controller.abort();
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
    };
  }, [currentKind, currentPath, projectId, worktreeId]);

  const items = useMemo(
    (): MediaViewerItem[] =>
      (set?.sources ?? []).map((source) => {
        const path = source.absolutePath;
        return {
          key: path,
          name: source.name ?? getFilenameFromPath(path),
          kind: kindOf(source),
          thumbnail: thumbnails.get(path) ?? null,
          src: path === stage?.path ? stage.src : undefined,
        };
      }),
    [set, stage, thumbnails],
  );

  // A rejection reaches the viewer, which says so beside the action.
  const onOpenExternal = useCallback(
    (item: MediaViewerItem): Promise<void> =>
      window.api
        .openExternalFile({ absolutePath: item.key })
        .catch((error: unknown): never => {
          reportClientAppError(error);
          throw error;
        }),
    [],
  );

  const viewer = (
    <>
      <span ref={anchorRef} hidden />
      {set === null ? null : (
        <MediaViewer
          items={items}
          index={set.index}
          onIndexChange={(index): void =>
            setSet((currentSet) =>
              currentSet === null ? null : { ...currentSet, index },
            )
          }
          onClose={close}
          {...(canOpenExternal ? { onOpenExternal } : {})}
          {...(set.ownerDocument ? { ownerDocument: set.ownerDocument } : {})}
          {...(set.fromTile
            ? {
                handle,
                openedFromTriggerId: triggerIdFor(set.openedAt),
              }
            : {})}
          closeRequested={closeRequest > set.closeRequestsAtOpen}
          retriggers={set.retriggers}
          testId="media-viewer"
        />
      )}
    </>
  );

  // While a set is open, a tile takes its place in that set, which a
  // preview failing in the row since cannot shift; `open` reopens that same
  // set for a click then, so the trigger's place and the shown item agree.
  const openSources = set?.sources;
  const tileLightbox = useCallback(
    (absolutePath: string, rowIndex: number) => {
      const setIndex =
        openSources?.findIndex(
          (source) => source.absolutePath === absolutePath,
        ) ?? -1;
      const index = setIndex >= 0 ? setIndex : rowIndex;
      return {
        handle,
        index,
        triggerId: triggerIdFor(index),
        // Up, or queued behind another viewer's close: either way the
        // tiles' tooltips stay away from the Escape that calls it off.
        viewerOpen: openSources !== undefined || queuedIn !== null,
      };
    },
    [handle, openSources, queuedIn, triggerIdFor],
  );

  return { open, viewer, tileLightbox };
}
