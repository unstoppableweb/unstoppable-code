import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import {
  LIVE_SHARE_HOST_ERROR_CODES,
  LiveShareHostDirectoryEntrySchema,
  type LiveShareHostFileRootSchema,
  LiveShareHostFileWatchItemSchema,
  WorkerFilesystemFileReadResultSchema,
  type WorkerFilesystemFileReadResult,
} from '@canopy/protocol/canopy-core';
import { FileHtmlPreview } from '@canopy/ui-app';
import {
  Badge,
  CenteredLoadingSpinner,
  CodeBlock,
  EmptyStateRow,
  FileTreeRow,
  Inline,
  Notice,
  Stack,
  Surface,
} from '@canopy/ui-shared/components';
import { ChevronRightIcon } from '@canopy/ui-shared/icons/AppIcons';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { z } from 'zod';
import { liveShareRangeFileKind } from '@canopy/protocol/live-share';
import { LIVE_SHARE_HELLO_FEATURES } from '@canopy/protocol/remote-control';
import { LiveShareRichFile } from './LiveShareRichFile';
import { forgetLiveShareRoots, readLiveShareRoots } from './live-share-roots';
import {
  onLiveShareFrames,
  useLiveShareViewerStore,
} from './live-share-viewer-store';

/*
 * A viewer's file tree side panel and preview (CAN-10120, D7, D16): roots,
 * folders and saved files of the shared entry as the owner's computer serves
 * them, read-only, with an open preview that refreshes when the owner saves,
 * and says so when the file is deleted or moved. HTML renders script-free.
 */

const DirectorySchema = z.object({
  entries: z.array(LiveShareHostDirectoryEntrySchema),
});
const FrameSchema = z.union([
  z.object({ kind: z.literal('item'), item: LiveShareHostFileWatchItemSchema }),
  z.object({ kind: z.literal('end') }),
]);

type Entry = z.output<typeof LiveShareHostDirectoryEntrySchema>;
type Root = z.output<typeof LiveShareHostFileRootSchema>;

/** A refused viewer read, with the host's code when it sent one. */
class LiveShareCallError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
    this.name = 'LiveShareCallError';
  }
}

const WITHHELD_CODE = LIVE_SHARE_HOST_ERROR_CODES.withheld;

/** Image types a preview may show; anything else isn't previewed. */
const PREVIEW_IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

/** Open change-notice streams per share and root, with their users. */
const rootWatches = new Map<string, number>();

/**
 * Change notices for one root, one stream per share and root however many
 * file views read it: a layout with many file tabs stays within the
 * session's 16 streams. Returns the release.
 */
function watchLiveShareRoot(grantId: string, fileRootId: string): () => void {
  const subscriptionId = `files:${fileRootId}`.slice(0, 64);
  const key = `${grantId}/${subscriptionId}`;
  const users = rootWatches.get(key) ?? 0;
  rootWatches.set(key, users + 1);
  if (users === 0)
    void window.api.liveShare.viewer({
      type: 'subscribe',
      grantId,
      subscriptionId,
      operation: 'core.liveShareHost.files.watch',
      params: { fileRootId },
    });
  return (): void => {
    const left = (rootWatches.get(key) ?? 1) - 1;
    if (left > 0) {
      rootWatches.set(key, left);
      return;
    }
    rootWatches.delete(key);
    void window.api.liveShare.viewer({
      type: 'unsubscribe',
      grantId,
      subscriptionId,
    });
  };
}

/** One viewer read on the owner's computer; rejects with the host's message. */
async function liveShareViewerCall(
  grantId: string,
  operation: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const result = await window.api.liveShare.viewer({
    type: 'call',
    grantId,
    operation,
    params,
  });
  if (!result.ok) throw new LiveShareCallError(result.message, result.code);
  return result.value;
}

interface OpenFile {
  readonly fileRootId: string;
  readonly relativePath: string;
  readonly result: WorkerFilesystemFileReadResult | null;
  readonly state:
    | 'loading'
    | 'ready'
    | 'updated'
    | 'deleted'
    | 'withheld'
    | 'failed';
}

function FolderRows({
  grantId,
  fileRootId,
  relativePath,
  depth,
  openPath,
  onOpenFile,
}: {
  readonly grantId: string;
  readonly fileRootId: string;
  readonly relativePath: string;
  readonly depth: number;
  readonly openPath: string | null;
  readonly onOpenFile: (fileRootId: string, relativePath: string) => void;
}): JSX.Element {
  const [entries, setEntries] = useState<readonly Entry[] | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    let cancelled = false;
    liveShareViewerCall(grantId, 'core.liveShareHost.files.directory', {
      fileRootId,
      relativePath,
    })
      .then((value) => {
        if (!cancelled) setEntries(DirectorySchema.parse(value).entries);
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'live-share-files' });
        if (!cancelled) setEntries([]);
      });
    return (): void => {
      cancelled = true;
    };
  }, [fileRootId, grantId, relativePath]);
  if (entries === null) return <CenteredLoadingSpinner spacing="section" />;
  return (
    <>
      {entries.map((entry) => (
        <div key={entry.relativePath}>
          <FileTreeRow
            label={entry.name}
            depth={depth}
            isDirectory={entry.kind === 'directory'}
            expanded={expanded.has(entry.relativePath)}
            isIgnored={entry.isIgnored}
            selected={openPath === entry.relativePath}
            replayMaskLabel
            dataTestId={`live-share-file-${entry.relativePath}`}
            onClick={(): void => {
              if (entry.kind === 'file') {
                onOpenFile(fileRootId, entry.relativePath);
                return;
              }
              setExpanded((current) => {
                const next = new Set(current);
                if (next.has(entry.relativePath))
                  next.delete(entry.relativePath);
                else next.add(entry.relativePath);
                return next;
              });
            }}
          />
          {entry.kind === 'directory' && expanded.has(entry.relativePath) && (
            <FolderRows
              grantId={grantId}
              fileRootId={fileRootId}
              relativePath={entry.relativePath}
              depth={depth + 1}
              openPath={openPath}
              onOpenFile={onOpenFile}
            />
          )}
        </div>
      ))}
    </>
  );
}

/**
 * A relative image of an HTML page, resolved against the page's folder in
 * the same root, or null when it leaves the root (CAN-10565). The owner's
 * computer checks the path again, as for any read.
 */
function liveShareRelativeAsset(
  pagePath: string,
  source: string,
): string | null {
  // Authored paths only: a percent-encoded name isn't decoded, so it
  // doesn't resolve.
  const bare = source.split(/[?#]/)[0] ?? '';
  const parts = pagePath.split('/').slice(0, -1);
  for (const segment of bare.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(segment);
  }
  return parts.length === 0 ? null : parts.join('/');
}

function Preview({
  file,
  grantId,
}: {
  readonly file: OpenFile;
  readonly grantId: string;
}): JSX.Element {
  // A page's relative images, read as any file is, as data URLs.
  const resolveAssetSrc = useCallback(
    async (source: string): Promise<string | null> => {
      const relativePath = liveShareRelativeAsset(file.relativePath, source);
      if (relativePath === null) return null;
      const value = await liveShareViewerCall(
        grantId,
        'core.liveShareHost.files.read',
        { fileRootId: file.fileRootId, relativePath },
      ).catch((error: unknown) => {
        // A missing or withheld image is left out of the page.
        reportClientAppError(error, { source: 'live-share-files' });
        return null;
      });
      const read = WorkerFilesystemFileReadResultSchema.safeParse(value);
      return read.success &&
        read.data.encoding === 'base64' &&
        read.data.mediaType !== undefined &&
        PREVIEW_IMAGE_TYPES.has(read.data.mediaType)
        ? `data:${read.data.mediaType};base64,${read.data.content}`
        : null;
    },
    [file.fileRootId, file.relativePath, grantId],
  );
  if (file.state === 'deleted')
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-center">
        <Stack gap="tight" align="center">
          <p className="text-m fg-primary">This file was deleted</p>
          <p className="text-s fg-secondary">It was deleted or moved.</p>
        </Stack>
      </div>
    );
  if (file.state === 'withheld')
    return <EmptyStateRow title="This file isn't available here." />;
  if (file.state === 'failed')
    return <EmptyStateRow title="Couldn't load this file. Try again." />;
  const result = file.result;
  if (result === null) return <CenteredLoadingSpinner spacing="section" />;
  if (
    result.contentKind === 'image' &&
    result.encoding === 'base64' &&
    result.mediaType !== undefined &&
    PREVIEW_IMAGE_TYPES.has(result.mediaType)
  )
    return (
      <div
        className={`min-h-0 flex-1 overflow-auto p-4 ${POSTHOG_REPLAY_BLOCK_CLASS}`}
      >
        <img
          alt={result.name}
          src={`data:${result.mediaType};base64,${result.content}`}
        />
      </div>
    );
  if (result.contentKind === 'html' && result.encoding === 'utf8')
    return (
      <div className={`flex min-h-0 flex-1 ${POSTHOG_REPLAY_BLOCK_CLASS}`}>
        {/* No search provider: the frame stays script-free (D13). */}
        <FileHtmlPreview
          content={result.content}
          title={result.name}
          resolveAssetSrc={resolveAssetSrc}
        />
      </div>
    );
  if (result.encoding === 'utf8')
    return (
      <CodeBlock
        variant="pane"
        replay="block"
        wrap="words"
        tone="secondary"
        overflow="auto"
        className="min-h-0 flex-1"
        data-testid="live-share-file-preview"
      >
        {result.content}
      </CodeBlock>
    );
  return <EmptyStateRow title="This file can't be previewed." />;
}

/** The name of the shared root a file lives under, once read. */
function useLiveShareRootName(
  grantId: string,
  fileRootId: string,
  live: boolean,
): string | null {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    if (!live) return undefined;
    let cancelled = false;
    readLiveShareRoots(grantId)
      .then((roots) => {
        if (cancelled) return;
        setName(
          roots.find((root) => root.fileRootId === fileRootId)?.name ?? null,
        );
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'live-share-files' });
      });
    return (): void => {
      cancelled = true;
    };
  }, [fileRootId, grantId, live]);
  return name;
}

/**
 * A file's path as the owner's file panel shows it (CAN-10739): its root's
 * name, then each folder, then the file name, less muted. Read-only: the
 * owner's segments open a folder menu, which a viewer reaches through Files.
 */
function LiveSharePathBreadcrumb({
  rootName,
  relativePath,
}: {
  readonly rootName: string | null;
  readonly relativePath: string;
}): JSX.Element {
  const parts = relativePath.split('/').filter((part) => part.length > 0);
  const fileName = parts[parts.length - 1] ?? relativePath;
  const segments = [
    ...(rootName !== null ? [rootName] : []),
    ...parts.slice(0, -1),
  ];
  return (
    <span
      className={`flex min-w-0 items-center gap-1 overflow-hidden whitespace-nowrap text-xs ${POSTHOG_REPLAY_BLOCK_CLASS}`}
      data-testid="live-share-file-path"
      aria-label={[...segments, fileName].join(' / ')}
    >
      {segments.map((segment, index) => (
        <span
          key={`${index}-${segment}`}
          className="flex min-w-0 shrink items-center gap-1"
          aria-hidden="true"
        >
          <span className="min-w-0 truncate fg-secondary">{segment}</span>
          <ChevronRightIcon size="sm" className="shrink-0 fg-secondary/60" />
        </span>
      ))}
      <span
        className="min-w-0 shrink-0 truncate fg-primary"
        title={fileName}
        aria-hidden="true"
      >
        {fileName}
      </span>
    </span>
  );
}

/** The shared roots and their folders, as the owner's computer serves them. */
export function LiveShareFileTree({
  grantId,
  live,
  openPath,
  onOpenFile,
}: {
  readonly grantId: string;
  /** The connection is up: reads may flow. */
  readonly live: boolean;
  /** The open file's relative path, shown selected. */
  readonly openPath: string | null;
  readonly onOpenFile: (fileRootId: string, relativePath: string) => void;
}): JSX.Element {
  const [roots, setRoots] = useState<readonly Root[] | null>(null);
  useEffect(() => {
    if (!live) return undefined;
    let cancelled = false;
    // A fresh read on each connect, which file paths then name roots by.
    forgetLiveShareRoots(grantId);
    readLiveShareRoots(grantId)
      .then((value) => {
        if (!cancelled) setRoots(value);
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'live-share-files' });
        if (!cancelled) setRoots([]);
      });
    return (): void => {
      cancelled = true;
    };
  }, [grantId, live]);
  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-auto py-1"
      data-testid="live-share-file-tree"
    >
      <p className="px-3 pb-1 text-xs font-medium fg-tertiary">Files</p>
      {roots === null && <CenteredLoadingSpinner spacing="section" />}
      {roots !== null && roots.length === 0 && (
        <EmptyStateRow title="No files to show." />
      )}
      {roots?.map((root) => (
        <div key={root.fileRootId}>
          <p className="px-3 pt-2 text-xs fg-tertiary">{root.name}</p>
          <FolderRows
            grantId={grantId}
            fileRootId={root.fileRootId}
            relativePath=""
            depth={0}
            openPath={openPath}
            onOpenFile={onOpenFile}
          />
        </div>
      ))}
    </div>
  );
}

/**
 * One saved file as the owner's computer serves it, refreshed when the owner
 * saves and marked when it is deleted or moved. With `unsavedBy`, says the
 * owner has edits that aren't saved: a viewer only ever sees the saved file.
 */
export function LiveShareFileView({
  grantId,
  live,
  fileRootId,
  relativePath,
  unsavedBy,
}: {
  readonly grantId: string;
  readonly live: boolean;
  readonly fileRootId: string;
  readonly relativePath: string;
  /** The owner's name while their tab has unsaved changes (CAN-10565). */
  readonly unsavedBy?: string;
}): JSX.Element {
  const [file, setFile] = useState<OpenFile>({
    fileRootId,
    relativePath,
    result: null,
    state: 'loading',
  });
  const [watchEnded, setWatchEnded] = useState(false);
  const [revision, setRevision] = useState(0);
  const rootName = useLiveShareRootName(grantId, fileRootId, live);
  // PDF, Office files and video are read in ranges when the owner's
  // computer serves that (CAN-10565); anything else is read whole.
  const servesRanges = useLiveShareViewerStore(
    (state) =>
      state.connections[grantId]?.serves?.includes(
        LIVE_SHARE_HELLO_FEATURES.byteRange,
      ) === true,
  );
  const rangeKind = servesRanges
    ? (liveShareRangeFileKind(relativePath)?.kind ?? null)
    : null;
  const current = useRef({ fileRootId, relativePath });
  current.current = { fileRootId, relativePath };

  const read = useCallback(
    async (state: OpenFile['state']): Promise<void> => {
      const asked = { fileRootId, relativePath };
      const stillOpen = (): boolean =>
        current.current.fileRootId === asked.fileRootId &&
        current.current.relativePath === asked.relativePath;
      try {
        const value = await liveShareViewerCall(
          grantId,
          'core.liveShareHost.files.read',
          asked,
        );
        if (!stillOpen()) return;
        setFile({
          ...asked,
          result: WorkerFilesystemFileReadResultSchema.parse(value),
          state,
        });
      } catch (error) {
        reportClientAppError(error, { source: 'live-share-files' });
        if (!stillOpen()) return;
        setFile({
          ...asked,
          result: null,
          state:
            error instanceof LiveShareCallError && error.code === WITHHELD_CODE
              ? 'withheld'
              : 'failed',
        });
      }
    },
    [fileRootId, grantId, relativePath],
  );

  useEffect(() => {
    if (!live || rangeKind !== null) return;
    setFile({ fileRootId, relativePath, result: null, state: 'loading' });
    void read('ready');
  }, [fileRootId, live, rangeKind, read, relativePath]);

  // Change notices for the file's root: refresh on save, say so on a delete
  // or rename (D7, P4).
  useEffect(() => {
    if (!live) return undefined;
    const subscriptionId = `files:${fileRootId}`.slice(0, 64);
    setWatchEnded(false);
    const stop = onLiveShareFrames(grantId, (id, frame) => {
      if (id !== subscriptionId) return;
      const parsed = FrameSchema.safeParse(frame);
      if (parsed.success && parsed.data.kind === 'end') {
        setWatchEnded(true);
        return;
      }
      if (!parsed.success || parsed.data.kind !== 'item') return;
      const item = parsed.data.item;
      if (
        (item.kind === 'deleted' && item.relativePath === relativePath) ||
        (item.kind === 'renamed' && item.previousRelativePath === relativePath)
      )
        setFile((open) => ({ ...open, state: 'deleted' }));
      else if (
        (item.kind === 'modified' || item.kind === 'created') &&
        item.relativePath === relativePath
      ) {
        if (rangeKind === null) void read('updated');
        else {
          setRevision((value) => value + 1);
          setFile((open) => ({ ...open, state: 'updated' }));
        }
      }
    });
    const release = watchLiveShareRoot(grantId, fileRootId);
    return (): void => {
      stop();
      release();
    };
  }, [fileRootId, grantId, live, rangeKind, read, relativePath]);

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      data-testid="live-share-file-view"
    >
      <Surface variant="section" boundary="bottom" padding="compact">
        <Inline gap="item">
          <LiveSharePathBreadcrumb
            rootName={rootName}
            relativePath={relativePath}
          />
          {watchEnded && (
            <Badge data-testid="live-share-file-not-updating">
              Not updating
            </Badge>
          )}
          {file.state === 'updated' && (
            <Badge tone="success" data-testid="live-share-file-updated">
              Updated just now
            </Badge>
          )}
        </Inline>
      </Surface>
      {unsavedBy !== undefined && (
        <Notice
          intent="attention"
          data-testid="live-share-file-unsaved"
          title={`${unsavedBy} has unsaved changes`}
        >
          You see the saved file.
        </Notice>
      )}
      {file.state === 'deleted' || rangeKind === null || !live ? (
        <Preview file={file} grantId={grantId} />
      ) : (
        <LiveShareRichFile
          grantId={grantId}
          fileRootId={fileRootId}
          relativePath={relativePath}
          kind={rangeKind}
          revision={revision}
        />
      )}
    </div>
  );
}

/** The legacy view's files panel: the tree beside one open file. */
export function LiveShareFilesPanel({
  grantId,
  live,
}: {
  readonly grantId: string;
  /** The connection is up: reads and change notices may flow. */
  readonly live: boolean;
}): JSX.Element {
  const [open, setOpen] = useState<{
    fileRootId: string;
    relativePath: string;
  } | null>(null);
  return (
    <div className="flex min-h-0 min-w-0 flex-1" data-testid="live-share-files">
      <Surface
        variant="section"
        boundary="right"
        padding="tight"
        className="flex w-64 shrink-0 flex-col overflow-auto"
      >
        <LiveShareFileTree
          grantId={grantId}
          live={live}
          openPath={open?.relativePath ?? null}
          onOpenFile={(fileRootId, relativePath): void =>
            setOpen({ fileRootId, relativePath })
          }
        />
      </Surface>
      {open !== null && (
        <LiveShareFileView
          key={`${open.fileRootId}/${open.relativePath}`}
          grantId={grantId}
          live={live}
          fileRootId={open.fileRootId}
          relativePath={open.relativePath}
        />
      )}
    </div>
  );
}
