import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import {
  LIVE_SHARE_HOST_ERROR_CODES,
  LiveShareHostDirectoryEntrySchema,
  LiveShareHostFileRootSchema,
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
  Stack,
  Surface,
} from '@canopy/ui-shared/components';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { z } from 'zod';
import { onLiveShareFrames } from './live-share-viewer-store';

/*
 * A viewer's file tree side panel and preview (CAN-10120, D7, D16): roots,
 * folders and saved files of the shared entry as the owner's computer serves
 * them, read-only, with an open preview that refreshes when the owner saves,
 * and says so when the file is deleted or moved. HTML renders script-free.
 */

const RootsSchema = z.object({ roots: z.array(LiveShareHostFileRootSchema) });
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

function Preview({ file }: { readonly file: OpenFile }): JSX.Element {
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
    return <EmptyStateRow title="This file isn't shared." />;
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
        <FileHtmlPreview content={result.content} title={result.name} />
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

export function LiveShareFilesPanel({
  grantId,
  live,
}: {
  readonly grantId: string;
  /** The connection is up: reads and change notices may flow. */
  readonly live: boolean;
}): JSX.Element {
  const [roots, setRoots] = useState<readonly Root[] | null>(null);
  const [openFile, setOpenFile] = useState<OpenFile | null>(null);
  const openRef = useRef<OpenFile | null>(null);
  /** The owner's computer stopped sending change notices for the open root. */
  const [watchEnded, setWatchEnded] = useState(false);
  openRef.current = openFile;

  useEffect(() => {
    if (!live) return undefined;
    let cancelled = false;
    liveShareViewerCall(grantId, 'core.liveShareHost.files.roots', {})
      .then((value) => {
        if (!cancelled) setRoots(RootsSchema.parse(value).roots);
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'live-share-files' });
        if (!cancelled) setRoots([]);
      });
    return (): void => {
      cancelled = true;
    };
  }, [grantId, live]);

  const read = useCallback(
    async (
      fileRootId: string,
      relativePath: string,
      state: OpenFile['state'],
    ): Promise<void> => {
      // Another file may have been opened while this one was read.
      const current = (): boolean =>
        openRef.current?.fileRootId === fileRootId &&
        openRef.current.relativePath === relativePath;
      try {
        const value = await liveShareViewerCall(
          grantId,
          'core.liveShareHost.files.read',
          { fileRootId, relativePath },
        );
        if (!current()) return;
        setOpenFile({
          fileRootId,
          relativePath,
          result: WorkerFilesystemFileReadResultSchema.parse(value),
          state,
        });
      } catch (error) {
        reportClientAppError(error, { source: 'live-share-files' });
        if (!current()) return;
        setOpenFile({
          fileRootId,
          relativePath,
          result: null,
          state:
            error instanceof LiveShareCallError && error.code === WITHHELD_CODE
              ? 'withheld'
              : 'failed',
        });
      }
    },
    [grantId],
  );

  // Change notices for the open file's root: refresh on save, say so on a
  // delete or rename (D7, P4).
  const watchedRoot = openFile?.fileRootId ?? null;
  useEffect(() => {
    if (!live || watchedRoot === null) return undefined;
    const subscriptionId = `files:${watchedRoot}`;
    setWatchEnded(false);
    const stop = onLiveShareFrames(grantId, (id, frame) => {
      if (id !== subscriptionId) return;
      const parsed = FrameSchema.safeParse(frame);
      if (parsed.success && parsed.data.kind === 'end') {
        setWatchEnded(true);
        return;
      }
      const current = openRef.current;
      if (!parsed.success || parsed.data.kind !== 'item' || !current) return;
      const item = parsed.data.item;
      if (
        (item.kind === 'deleted' &&
          item.relativePath === current.relativePath) ||
        (item.kind === 'renamed' &&
          item.previousRelativePath === current.relativePath)
      )
        setOpenFile({ ...current, state: 'deleted' });
      else if (
        (item.kind === 'modified' || item.kind === 'created') &&
        item.relativePath === current.relativePath
      )
        void read(current.fileRootId, current.relativePath, 'updated');
    });
    void window.api.liveShare.viewer({
      type: 'subscribe',
      grantId,
      subscriptionId,
      operation: 'core.liveShareHost.files.watch',
      params: { fileRootId: watchedRoot },
    });
    return (): void => {
      stop();
      void window.api.liveShare.viewer({
        type: 'unsubscribe',
        grantId,
        subscriptionId,
      });
    };
  }, [grantId, live, read, watchedRoot]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1" data-testid="live-share-files">
      <Surface
        variant="section"
        boundary="right"
        padding="tight"
        className="flex w-64 shrink-0 flex-col overflow-auto"
      >
        <p className="px-3 pb-1 text-xs font-medium fg-tertiary">Files</p>
        {roots === null && <CenteredLoadingSpinner spacing="section" />}
        {roots !== null && roots.length === 0 && (
          <EmptyStateRow title="No files shared." />
        )}
        {roots?.map((root) => (
          <div key={root.fileRootId}>
            <p className="px-3 pt-2 text-xs fg-tertiary">{root.name}</p>
            <FolderRows
              grantId={grantId}
              fileRootId={root.fileRootId}
              relativePath=""
              depth={0}
              openPath={openFile?.relativePath ?? null}
              onOpenFile={(fileRootId, relativePath): void => {
                setOpenFile({
                  fileRootId,
                  relativePath,
                  result: null,
                  state: 'loading',
                });
                void read(fileRootId, relativePath, 'ready');
              }}
            />
          </div>
        ))}
      </Surface>
      {openFile !== null && (
        <div className="flex min-w-0 flex-1 flex-col">
          <Surface variant="section" boundary="bottom" padding="compact">
            <Inline gap="item">
              <span
                className={`truncate text-s fg-primary ${POSTHOG_REPLAY_BLOCK_CLASS}`}
              >
                {openFile.relativePath}
              </span>
              <Badge>Read-only</Badge>
              {watchEnded && (
                <Badge data-testid="live-share-file-not-updating">
                  Not updating
                </Badge>
              )}
              {openFile.state === 'updated' && (
                <Badge tone="success" data-testid="live-share-file-updated">
                  Updated just now
                </Badge>
              )}
            </Inline>
          </Surface>
          <Preview file={openFile} />
        </div>
      )}
    </div>
  );
}
