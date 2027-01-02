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
import { readFilePreviewWithRetry } from '@/lib/read-file-preview';
import { shrinkPicture } from '@/lib/shrink-picture';
import { useChatStore } from '@/stores/chatStore';

export interface DesktopMediaSource {
  readonly absolutePath: string;
  readonly name?: string;
  readonly kind?: 'image' | 'video';
  readonly target?: DesktopMediaTarget;
}

export interface DesktopMediaTarget {
  readonly projectId: string;
  readonly worktreeId: string;
}

interface OpenSet {
  readonly sources: readonly DesktopMediaSource[];
  readonly index: number;
  readonly target: DesktopMediaTarget | undefined;
  readonly ownerDocument: Document | undefined;
  readonly openedAt: number;
  readonly fromTile: boolean;
  readonly closeRequestsAtOpen: number;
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

async function readPicture(
  absolutePath: string,
  videoFrame: boolean,
  signal: AbortSignal,
  {
    edgePx,
    onWaiting,
  }: { readonly edgePx?: number; readonly onWaiting?: () => void } = {},
): Promise<string | null> {
  try {
    const preview = await readFilePreviewWithRetry(
      videoFrame ? { absolutePath, videoFrame } : { absolutePath },
      signal,
      onWaiting,
    );
    if (preview.kind !== 'image') return null;
    return edgePx === undefined || videoFrame
      ? preview.content
      : await shrinkPicture(preview.content, edgePx);
  } catch (error) {
    if (!signal.aborted) reportClientAppError(error);
    return null;
  }
}

interface ViewerHost {
  readonly requestClose: () => void;
  forceClose: () => void;
  showing: boolean;
}

const viewerHosts = new Set<ViewerHost>();
let waitingOpen: {
  readonly host: ViewerHost;
  readonly run: () => void;
  readonly settle: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
} | null = null;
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

const THUMBNAIL_CONCURRENCY = 3;

interface ThumbnailSession {
  readonly controller: AbortController;
  reading: number;
}

function newThumbnailSession(): ThumbnailSession {
  return { controller: new AbortController(), reading: 0 };
}

const THUMBNAIL_REACH = 12;
const THUMBNAIL_EDGE_PX = 128;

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
  const triggerIdPrefix = useId();
  const triggerIdFor = useCallback(
    (index: number): string => `${triggerIdPrefix}media-${index}`,
    [triggerIdPrefix],
  );
  const [set, setSet] = useState<OpenSet | null>(null);
  const setRef = useRef(set);
  useEffect(() => {
    setRef.current = set;
  }, [set]);
  const [closeRequest, setCloseRequest] = useState(0);
  const closeRequestsRef = useRef(0);
  const videoReadRef = useRef<Promise<void>>(Promise.resolve());
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const [thumbnails, setThumbnails] = useState<Map<string, string | null>>(
    () => new Map(),
  );
  const [stage, setStage] = useState<{
    readonly path: string;
    readonly src: string | null;
  } | null>(null);

  const requestedRef = useRef(new Set<string>());
  const queueRef = useRef<DesktopMediaSource[]>([]);
  const sessionRef = useRef<ThumbnailSession | null>(null);
  const resetThumbnails = useCallback((): void => {
    sessionRef.current?.controller.abort();
    sessionRef.current = newThumbnailSession();
    requestedRef.current = new Set();
    queueRef.current = [];
    setThumbnails(new Map());
  }, []);

  const [queuedIn, setQueuedIn] = useState<Document | null>(null);
  const [host] = useState((): ViewerHost => ({
    requestClose: (): void => {
      closeRequestsRef.current += 1;
      setCloseRequest(closeRequestsRef.current);
    },
    forceClose: (): void => undefined,
    showing: false,
  }));
  const open = useCallback(
    (
      sources: readonly DesktopMediaSource[],
      index: number,
      openOptions?: { readonly fromTile?: boolean },
    ): void => {
      if (sources.length === 0) return;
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
      setQueuedIn(hostDocument ?? document);
      waitingOpen = {
        host,
        run: show,
        settle: (): void => setQueuedIn(null),
        timer: setTimeout(() => {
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
    const session = (sessionRef.current ??= newThumbnailSession());
    const { signal } = session.controller;
    while (
      session.reading < THUMBNAIL_CONCURRENCY &&
      queueRef.current.length > 0
    ) {
      const source = queueRef.current.shift();
      if (source === undefined) return;
      const path = source.absolutePath;
      session.reading += 1;
      let isReading = true;
      const letNextRead = (): void => {
        if (!isReading) return;
        isReading = false;
        session.reading -= 1;
        if (!signal.aborted) pumpThumbnails();
      };
      void readPicture(path, kindOf(source) === 'video', signal, {
        edgePx: THUMBNAIL_EDGE_PX,
        onWaiting: letNextRead,
      }).then((src) => {
        if (!signal.aborted) {
          setThumbnails((current) => new Map(current).set(path, src));
        }
        letNextRead();
      });
    }
  }, []);

  useEffect(
    () => (): void => {
      sessionRef.current?.controller.abort();
      sessionRef.current = null;
      queueRef.current = [];
    },
    [],
  );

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
    queueRef.current.sort(
      (a, b) =>
        (distance.get(a.absolutePath) ?? Infinity) -
        (distance.get(b.absolutePath) ?? Infinity),
    );
    pumpThumbnails();
  }, [pumpThumbnails, sources, stageIndex]);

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
      void readPicture(path, false, controller.signal).then((src) => {
        if (!controller.signal.aborted) setStage({ path, src });
      });
    } else if (projectId === undefined || worktreeId === undefined) {
      setStage({ path, src: null });
    } else {
      videoReadRef.current = videoReadRef.current.then(async () => {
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
        viewerOpen: openSources !== undefined || queuedIn !== null,
      };
    },
    [handle, openSources, queuedIn, triggerIdFor],
  );

  return { open, viewer, tileLightbox };
}
