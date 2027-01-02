'use client';

import {
  Button,
  CenteredLoadingSpinner,
  DataTable,
  DelayedLoadingPlaceholder,
  Surface,
  type DataTableColumn,
} from '@canopy/ui-shared/components';
import { FileIcon, FolderIcon } from '@canopy/ui-shared/icons';
import { formatTransferBytes } from '@canopy/ui-shared/lib/format-transfer-bytes';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { CodeBlock } from '@canopy/ui-shared/primitives/CodeBlock';
import { OverlayScrollArea } from '@canopy/ui-shared/primitives/OverlayScrollArea';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { archiveFolderRows, type ArchiveFolderRow } from './archive-folders';
import {
  BinaryPreviewError,
  createBinaryPreviewSession,
  isBinaryPreviewDefect,
  type BinaryPreviewSession,
} from './binary-preview-client';
import type {
  ArchiveEntryPreview,
  ArchiveEntrySummary,
} from './binary-preview-protocol';

export type ArchivePreviewRenderFailure = 'parse-failed' | 'worker-defect';

export interface ArchivePreviewProps {
  readonly bytes: ArrayBuffer;
  readonly fileName: string;
  readonly createWorker: () => Worker;
  readonly onRenderFailure: (
    failure: ArchivePreviewRenderFailure,
    error?: unknown,
  ) => void;
  readonly onDefect: (error: unknown) => void;
}

type OpenState =
  | { readonly status: 'loading' }
  | {
      readonly status: 'ready';
      readonly bytes: ArrayBuffer;
      readonly generation: number;
      readonly session: BinaryPreviewSession;
      readonly entries: readonly ArchiveEntrySummary[];
    };

type FileRow = Extract<ArchiveFolderRow, { kind: 'file' }>;

const UNAVAILABLE_COPY: Readonly<
  Record<NonNullable<ArchiveEntrySummary['unavailable']>, string>
> = {
  encrypted: "This file is encrypted, so it can't be previewed.",
  'unsupported-method':
    "This file is compressed in a way this preview can't read.",
  link: 'This is a link, which has no contents to preview.',
  sparse: "This is a sparse file, stored in a way this preview can't read.",
  special: 'This is a device or pipe, which has no contents to preview.',
};

const NO_PREVIEW_COPY: Readonly<
  Record<Extract<ArchiveEntryPreview, { type: 'none' }>['reason'], string>
> = {
  'not-text':
    'Only UTF-8 text and PNG, JPEG, GIF, WebP and BMP images can be previewed.',
  svg: "SVG images aren't previewed, since they can contain scripts.",
  'image-too-large': 'This image is too large to preview.',
  'image-unreadable': "This image can't be read, so it isn't shown.",
};

type EntryFailure = 'too-large' | 'damaged' | 'unsupported' | 'stopped';

function entryFailure(error: unknown): EntryFailure {
  if (!(error instanceof BinaryPreviewError) || error.reason !== 'refused')
    return 'stopped';
  if (error.refusal === 'too-large') return 'too-large';
  if (error.refusal === 'unsupported') return 'unsupported';
  return 'damaged';
}

const ENTRY_FAILURE_COPY: Readonly<Record<EntryFailure, string>> = {
  'too-large': 'This file is too large to preview.',
  damaged: "This file can't be read. The archive may be damaged.",
  unsupported: "This file can't be previewed.",
  stopped: 'The preview stopped responding.',
};

const MODIFIED_FORMAT = new Intl.DateTimeFormat('en-US', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

function modifiedLabel(modified: string | null): string {
  if (modified === null) return '';
  const time = Date.parse(modified);
  return Number.isNaN(time) ? '' : MODIFIED_FORMAT.format(time);
}

function entriesLabel(count: number): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? 'item' : 'items'}`;
}

export function ArchivePreview({
  bytes,
  fileName,
  createWorker,
  onRenderFailure,
  onDefect,
}: ArchivePreviewProps): JSX.Element {
  const [open, setOpen] = useState<OpenState>({ status: 'loading' });
  const [generation, setGeneration] = useState(0);
  const [folder, setFolder] = useState<readonly string[]>([]);
  const [selected, setSelected] = useState<FileRow | null>(null);

  useEffect(() => {
    const session = createBinaryPreviewSession(createWorker);
    const controller = new AbortController();
    void (async (): Promise<void> => {
      try {
        const result = await session.request(
          { type: 'open', kind: 'archive', bytes, name: fileName },
          controller.signal,
        );
        if (result.kind !== 'archive')
          throw new Error('Unexpected preview result.');
        setOpen({
          status: 'ready',
          bytes,
          generation,
          session,
          entries: result.entries,
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (isBinaryPreviewDefect(error))
          onRenderFailure('worker-defect', error);
        else onRenderFailure('parse-failed');
      }
    })();
    return (): void => {
      controller.abort();
      session.dispose();
    };
  }, [bytes, createWorker, fileName, generation, onRenderFailure]);

  const entries = open.status === 'ready' ? open.entries : null;
  const rows = useMemo(
    () => (entries === null ? [] : archiveFolderRows(entries, folder)),
    [entries, folder],
  );

  const rootRef = useRef<HTMLDivElement>(null);
  const [focusTarget, setFocusTarget] = useState<string | null>(null);
  useEffect(() => {
    if (focusTarget === null) return;
    const root = rootRef.current;
    if (root === null) return;
    const target =
      focusTarget === 'heading'
        ? root.querySelector<HTMLElement>('[data-testid="archive-heading"]')
        : [...root.querySelectorAll<HTMLElement>('[data-archive-row]')].find(
            (row) => row.dataset.archiveRow === focusTarget,
          );
    target?.focus();
    setFocusTarget(null);
  }, [focusTarget, folder, selected]);

  if (
    open.status === 'loading' ||
    open.bytes !== bytes ||
    open.generation !== generation
  )
    return (
      <div
        className="flex min-h-0 flex-1 flex-col"
        data-testid="archive-preview"
      >
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <DelayedLoadingPlaceholder>
            <CenteredLoadingSpinner spacing="section" />
          </DelayedLoadingPlaceholder>
        </div>
      </div>
    );

  const heading =
    selected !== null
      ? [...folder, selected.name].join('/')
      : folder.length > 0
        ? `${folder.join('/')}/`
        : fileName;
  return (
    <div
      ref={rootRef}
      className="flex min-h-0 flex-1 flex-col"
      data-testid="archive-preview"
    >
      <Surface variant="section" boundary="bottom" className="shrink-0">
        <div className="flex items-center gap-3 px-3 py-1.5 text-xs fg-secondary">
          <Button
            size="compact"
            disabled={selected === null && folder.length === 0}
            onClick={(): void => {
              if (selected !== null) {
                setFocusTarget(rowKey(selected));
                setSelected(null);
              } else {
                const left = folder[folder.length - 1];
                if (left !== undefined)
                  setFocusTarget(rowKey({ kind: 'folder', name: left }));
                setFolder((current) => current.slice(0, -1));
              }
            }}
            data-testid="archive-up"
          >
            {selected !== null ? 'Back to folder' : 'Up one folder'}
          </Button>
          <span
            className={`${REPLAY_BLOCK_CLASS} min-w-0 flex-1 truncate fg-primary`}
            data-testid="archive-heading"
            tabIndex={-1}
          >
            {heading}
          </span>
          <span
            className={`${REPLAY_BLOCK_CLASS} shrink-0`}
            data-testid="archive-count"
          >
            {entriesLabel(open.entries.length)}
          </span>
        </div>
      </Surface>
      {selected !== null ? (
        <EntryView
          key={`${generation}:${selected.index}`}
          session={open.session}
          row={selected}
          entry={open.entries[selected.index]}
          onRestart={(): void => setGeneration((current) => current + 1)}
          onDefect={onDefect}
        />
      ) : rows.length === 0 ? (
        <p className="p-6 text-center text-xs fg-secondary">
          This folder is empty.
        </p>
      ) : (
        <OverlayScrollArea
          className="min-h-0 flex-1"
          viewportClassName="h-full"
          horizontalScroll
          keyboardScrollLabel="Archive contents"
          viewportProps={{ 'data-testid': 'archive-entries' }}
        >
          <div className="p-3">
            <EntryTable
              rows={rows}
              onOpen={(row): void => {
                setFocusTarget('heading');
                if (row.kind === 'folder')
                  setFolder((current) => [...current, row.name]);
                else setSelected(row);
              }}
            />
          </div>
        </OverlayScrollArea>
      )}
    </div>
  );
}

const ENTRY_COLUMNS: ReadonlyArray<DataTableColumn<ArchiveFolderRow>> = [
  {
    key: 'name',
    header: 'Name',
    overflow: 'truncate',
    replay: 'block',
    render: (row): JSX.Element => (
      <span className="flex min-w-0 items-center gap-2">
        {row.kind === 'folder' ? <FolderIcon /> : <FileIcon />}
        <span className="truncate">{row.name}</span>
        {row.kind === 'file' && row.link !== null && (
          <span className="min-w-0 shrink truncate fg-secondary">
            → {row.link}
          </span>
        )}
      </span>
    ),
  },
  {
    key: 'size',
    header: 'Size',
    align: 'right',
    width: '6rem',
    replay: 'block',
    render: (row): string =>
      row.kind === 'file' && row.size !== null
        ? formatTransferBytes(row.size)
        : '',
  },
  {
    key: 'modified',
    header: 'Modified',
    align: 'right',
    width: '11rem',
    showFrom: 'sm',
    replay: 'block',
    render: (row): string => modifiedLabel(row.modified),
  },
];

function rowKey(
  row: Pick<ArchiveFolderRow, 'kind' | 'name'> | ArchiveFolderRow,
): string {
  return 'index' in row ? `file:${row.index}` : `folder:${row.name}`;
}

function EntryTable({
  rows,
  onOpen,
}: {
  readonly rows: readonly ArchiveFolderRow[];
  readonly onOpen: (row: ArchiveFolderRow) => void;
}): JSX.Element {
  return (
    <DataTable
      columns={ENTRY_COLUMNS}
      rows={rows}
      rowKey={rowKey}
      caption="Archive contents"
      layout="fixed"
      breakpoints="container"
      stickyHeader
      onRowActivate={onOpen}
      rowAttributes={(row) => ({
        'data-archive-row': rowKey(row),
        'data-testid':
          row.kind === 'folder' ? 'archive-folder' : 'archive-file',
      })}
    />
  );
}

type EntryState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly preview: ArchiveEntryPreview }
  | { readonly status: 'failed'; readonly reason: EntryFailure };

function EntryView({
  session,
  row,
  entry,
  onRestart,
  onDefect,
}: {
  readonly session: BinaryPreviewSession;
  readonly row: FileRow;
  readonly entry: ArchiveEntrySummary | undefined;
  readonly onRestart: () => void;
  readonly onDefect: (error: unknown) => void;
}): JSX.Element {
  const unavailable = entry?.unavailable ?? null;
  const [state, setState] = useState<EntryState>({ status: 'loading' });

  useEffect(() => {
    if (unavailable !== null) return undefined;
    const controller = new AbortController();
    void (async (): Promise<void> => {
      try {
        const result = await session.request(
          { type: 'entry', index: row.index },
          controller.signal,
        );
        if (result.kind !== 'entry')
          throw new Error('Unexpected entry result.');
        setState({ status: 'ready', preview: result.preview });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (isBinaryPreviewDefect(error)) onDefect(error);
        setState({ status: 'failed', reason: entryFailure(error) });
      }
    })();
    return (): void => controller.abort();
  }, [onDefect, row.index, session, unavailable]);

  if (unavailable !== null)
    return <EntryNotice text={UNAVAILABLE_COPY[unavailable]} />;
  if (state.status === 'loading')
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <DelayedLoadingPlaceholder>
          <CenteredLoadingSpinner spacing="section" />
        </DelayedLoadingPlaceholder>
      </div>
    );
  if (state.status === 'failed')
    return (
      <EntryNotice text={ENTRY_FAILURE_COPY[state.reason]}>
        {state.reason === 'stopped' && (
          <Button
            size="compact"
            onClick={onRestart}
            data-testid="archive-restart"
          >
            Try again
          </Button>
        )}
      </EntryNotice>
    );
  const { preview } = state;
  switch (preview.type) {
    case 'none':
      return <EntryNotice text={NO_PREVIEW_COPY[preview.reason]} />;
    case 'image':
      return <EntryImage preview={preview} />;
    case 'text':
      return (
        <div
          className="flex min-h-0 flex-1 flex-col"
          data-testid="archive-entry-text"
        >
          {preview.truncated && (
            <Surface variant="section" boundary="bottom" className="shrink-0">
              <div role="status" className="px-3 py-1.5 text-xs fg-secondary">
                Showing the first 1MB.
              </div>
            </Surface>
          )}
          <CodeBlock
            wrap="none"
            tone="primary"
            replay="block"
            className="min-h-0 flex-1"
          >
            {preview.text}
          </CodeBlock>
        </div>
      );
  }
}

function EntryImage({
  preview,
}: {
  readonly preview: Extract<ArchiveEntryPreview, { type: 'image' }>;
}): JSX.Element {
  const [unreadable, setUnreadable] = useState(false);
  const attach = useCallback(
    (image: HTMLImageElement | null): (() => void) | undefined => {
      if (image === null) return undefined;
      const url = URL.createObjectURL(
        new Blob([preview.bytes], { type: preview.mediaType }),
      );
      image.src = url;
      return (): void => URL.revokeObjectURL(url);
    },
    [preview],
  );
  if (unreadable)
    return <EntryNotice text={NO_PREVIEW_COPY['image-unreadable']} />;
  return (
    <OverlayScrollArea
      className="min-h-0 flex-1"
      viewportClassName="h-full"
      horizontalScroll
      keyboardScrollLabel="Image preview"
    >
      <div className="flex min-h-full items-center justify-center p-6">
        <img
          ref={attach}
          onError={(): void => setUnreadable(true)}
          alt=""
          width={preview.width}
          height={preview.height}
          className={`${REPLAY_BLOCK_CLASS} h-auto max-w-full`}
          data-testid="archive-entry-image"
        />
      </div>
    </OverlayScrollArea>
  );
}

function EntryNotice({
  text,
  children,
}: {
  readonly text: string;
  readonly children?: JSX.Element | false;
}): JSX.Element {
  return (
    <div
      className="flex flex-col items-center gap-3 p-6 text-center text-xs fg-secondary"
      data-testid="archive-entry-unavailable"
    >
      <p>{text}</p>
      {children}
    </div>
  );
}
