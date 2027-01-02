import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type MouseEvent,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  ListRowStatic,
  ActivityCardIconAction,
  ActivityCardItem,
  ActivityCardLinkAction,
  ActivityCardNote,
  ActivityCardState,
  AttachmentDropZone,
  AttachmentItemRow,
  Button,
  DelayedLoadingPlaceholder,
  ErrorBanner,
  InlineDeleteConfirm,
  LoadingSpinner,
  RowActionButton,
  Skeleton,
  StatusGlyph,
  useInActivityCard,
  type TabContextMenuItem,
} from '@canopy/ui-shared/components';
import { FileTypeIcon, MentionIcon } from '@canopy/ui-shared/icons';
import {
  AttachmentIcon,
  CloseIcon,
  DownloadIcon,
  FolderIcon,
  TrashIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { dataTransferHasFiles } from '../../terminal/terminal-file-drop';
import { GuestFilesState } from '../GuestFilesState';
import { ActivityCardRowMenu } from '../ActivityCardRowMenu';

export interface AttachmentListRow {
  readonly id: string;
  readonly domId?: string;
  readonly filename: string;
  readonly sizeBytes?: number;
  readonly mediaType?: string;
}

export type AttachmentListLoad =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly retry: () => void }
  | { readonly kind: 'ready'; readonly rows: readonly AttachmentListRow[] };

export type AttachmentsAdd =
  | {
      readonly kind: 'upload';
      readonly upload: (file: File) => Promise<void>;
      readonly failureMessage: (error: unknown) => string;
    }
  | {
      readonly kind: 'import';
      readonly importFiles: (files: readonly File[]) => void;
      readonly pick: () => void;
    };

export interface AttachmentsSource {
  readonly scopeKey: string | undefined;
  readonly load: AttachmentListLoad;
  readonly add?: AttachmentsAdd;
  readonly guest?: { readonly onSignIn: () => void };
  readonly detail?: (row: AttachmentListRow) => string | undefined;
  readonly open?: {
    readonly canOpen: (row: AttachmentListRow) => boolean;
    readonly run: (row: AttachmentListRow) => void | Promise<void>;
    readonly failureMessage?: string;
  };
  readonly hover?: {
    readonly shows: (row: AttachmentListRow) => boolean;
    readonly onEnter: (row: AttachmentListRow, anchor: HTMLElement) => void;
    readonly onLeave: () => void;
    readonly overlay: ReactNode;
  };
  readonly mention?: (row: AttachmentListRow) => void;
  readonly reveal?: {
    readonly label: string;
    readonly run: (row: AttachmentListRow) => void | Promise<void>;
    readonly failureMessage?: string;
  };
  readonly download?: (row: AttachmentListRow) => Promise<void>;
  readonly remove?: (row: AttachmentListRow) => Promise<void>;
  readonly removeRefusal?: (error: unknown) => string | undefined;
  readonly emptyMessage?: string;
}

export interface AttachmentsSectionTestIds {
  readonly root?: string;
  readonly input: string;
  readonly dropzone: string;
  readonly activeDropzone: string;
  readonly empty: string;
  readonly loading: string;
  readonly error: string;
  readonly row: string;
  readonly rowContent?: string;
  readonly rowActions?: string;
  readonly mention: string;
  readonly reveal: string;
  readonly download: string;
  readonly delete: string;
  readonly deleteConfirm: string;
  readonly deleteCancel: string;
  readonly uploadRow: string;
  readonly uploadSpinner: string;
  readonly uploadRetry: string;
  readonly uploadDismiss: string;
  readonly actionError: string;
}

export function attachmentsSectionTestIds(
  prefix: string,
  overrides: Partial<AttachmentsSectionTestIds> = {},
): AttachmentsSectionTestIds {
  return {
    input: `${prefix}-input`,
    dropzone: `${prefix}-dropzone`,
    activeDropzone: `${prefix}-active-dropzone`,
    empty: `${prefix}-empty`,
    loading: `${prefix}-loading`,
    error: `${prefix}-error`,
    row: `${prefix}-row`,
    mention: `${prefix}-mention`,
    reveal: `${prefix}-reveal`,
    download: `${prefix}-download`,
    delete: `${prefix}-delete`,
    deleteConfirm: `${prefix}-delete-confirm`,
    deleteCancel: `${prefix}-delete-cancel`,
    uploadRow: `${prefix}-upload-row`,
    uploadSpinner: `${prefix}-upload-spinner`,
    uploadRetry: `${prefix}-upload-retry`,
    uploadDismiss: `${prefix}-upload-dismiss`,
    actionError: `${prefix}-action-error`,
    ...overrides,
  };
}

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function openLabel(row: AttachmentListRow): string {
  const type = row.mediaType ?? '';
  if (type.startsWith('image/') || IMAGE_FILENAME.test(row.filename))
    return 'Open image';
  if (type.startsWith('video/') || VIDEO_FILENAME.test(row.filename))
    return 'Open video';
  return 'Open file';
}

const IMAGE_FILENAME = /\.(png|jpe?g|gif|webp|bmp|svg|avif|heic|heif|tiff?)$/i;
const VIDEO_FILENAME = /\.(mp4|mov|m4v|webm)$/i;

export function useAttachmentFileDrag({
  enabled,
  onFiles,
}: {
  readonly enabled: boolean;
  readonly onFiles: (files: readonly File[]) => void;
}): {
  readonly dragging: boolean;
  readonly reset: () => void;
  readonly handlers: {
    readonly onDragEnter: (event: DragEvent<HTMLElement>) => void;
    readonly onDragLeave: (event: DragEvent<HTMLElement>) => void;
    readonly onDragOver: (event: DragEvent<HTMLElement>) => void;
    readonly onDrop: (event: DragEvent<HTMLElement>) => void;
  };
} {
  const [dragging, setDragging] = useState(false);
  const depthRef = useRef(0);
  const reset = useCallback((): void => {
    depthRef.current = 0;
    setDragging(false);
  }, []);

  useEffect(() => {
    if (!dragging) return undefined;
    window.addEventListener('dragend', reset);
    window.addEventListener('drop', reset);
    return (): void => {
      window.removeEventListener('dragend', reset);
      window.removeEventListener('drop', reset);
    };
  }, [dragging, reset]);

  return {
    dragging,
    reset,
    handlers: {
      onDragEnter: (event): void => {
        if (!enabled || !dataTransferHasFiles(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
        depthRef.current += 1;
        setDragging(true);
      },
      onDragLeave: (event): void => {
        if (depthRef.current === 0) return;
        event.preventDefault();
        event.stopPropagation();
        depthRef.current = Math.max(0, depthRef.current - 1);
        if (depthRef.current === 0) setDragging(false);
      },
      onDragOver: (event): void => {
        if (!enabled || !dataTransferHasFiles(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'copy';
      },
      onDrop: (event): void => {
        if (!enabled || !dataTransferHasFiles(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
        reset();
        onFiles(Array.from(event.dataTransfer.files));
      },
    },
  };
}

interface PendingUpload {
  readonly localId: string;
  readonly file: File;
  readonly state: 'staged' | 'uploading' | 'error';
  readonly error?: string;
}

let uploadSequence = 0;

type PendingFocus =
  | { readonly kind: 'delete-button'; readonly rowId: string }
  | {
      readonly kind: 'after-delete';
      readonly rowId: string;
      readonly index: number;
    };

function rowHasActions(source: AttachmentsSource): boolean {
  const { mention, reveal, download, remove } = source;
  return (
    mention !== undefined ||
    reveal !== undefined ||
    download !== undefined ||
    remove !== undefined
  );
}

const SAMPLE_ROWS: readonly AttachmentListRow[] = [
  { id: 'sample-1', filename: 'design-notes.md', sizeBytes: 4200 },
  { id: 'sample-2', filename: 'screenshot.png', sizeBytes: 182_000 },
  { id: 'sample-3', filename: 'requirements.pdf', sizeBytes: 96_000 },
];

function AttachmentListSkeleton({
  testId,
  showDetail,
}: {
  readonly testId: string;
  readonly showDetail: boolean;
}): JSX.Element {
  return (
    <Skeleton loading label="Loading attachments" testId={testId}>
      <ul className="flex flex-col gap-1">
        {SAMPLE_ROWS.map((row) => (
          <AttachmentItemRow
            key={row.id}
            as="li"
            testId={`${testId}-row`}
            filename={row.filename}
            icon={
              <FileTypeIcon
                filename={row.filename}
                size="sm"
                className="shrink-0"
              />
            }
            metadata={
              showDetail && row.sizeBytes !== undefined
                ? formatAttachmentSize(row.sizeBytes)
                : undefined
            }
          />
        ))}
      </ul>
    </Skeleton>
  );
}

export interface AttachmentsSectionBodyProps {
  readonly source: AttachmentsSource;
  readonly testIds: AttachmentsSectionTestIds;
  readonly fill?: boolean;
  readonly addTriggerRef?: RefObject<(() => void) | null>;
}

export function AttachmentsSectionBody({
  source,
  testIds,
  fill = false,
  addTriggerRef,
}: AttachmentsSectionBodyProps): JSX.Element {
  const { scopeKey, load, add, guest } = source;
  const inCard = useInActivityCard();
  const [uploads, setUploads] = useState<readonly PendingUpload[]>([]);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const downloadingRef = useRef(new Set<string>());
  const [actionError, setActionError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const dropTargetRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusRef = useRef<PendingFocus | null>(null);

  const activationRef = useRef({ scopeKey, generation: 0 });
  const [renderedScope, setRenderedScope] = useState({
    scopeKey,
    generation: 0,
  });
  const scopeChanged = renderedScope.scopeKey !== scopeKey;
  if (scopeChanged) {
    const next = { scopeKey, generation: renderedScope.generation + 1 };
    setRenderedScope(next);
    setUploads([]);
    setConfirmingId(null);
    setDeletePending(false);
    setActionError(null);
    setAnnouncement('');
    // eslint-disable-next-line react-hooks/refs
    activationRef.current = next;
  }

  useEffect(() => {
    pendingFocusRef.current = null;
    downloadingRef.current = new Set();
  }, [scopeKey]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
    };
  }, []);

  const isCurrent = useCallback(
    (generation: number): boolean =>
      mountedRef.current && activationRef.current.generation === generation,
    [],
  );

  const runUploads = (
    entries: readonly PendingUpload[],
    generation: number,
  ): void => {
    if (add?.kind !== 'upload') return;
    setActionError(null);
    void (async (): Promise<void> => {
      for (const entry of entries) {
        if (!isCurrent(generation)) return;
        setUploads((previous) =>
          previous.map((upload) =>
            upload.localId === entry.localId
              ? { ...upload, state: 'uploading' }
              : upload,
          ),
        );
        try {
          await add.upload(entry.file);
          if (!isCurrent(generation)) return;
          setUploads((previous) =>
            previous.filter((upload) => upload.localId !== entry.localId),
          );
        } catch (error) {
          if (!isCurrent(generation)) return;
          const message = add.failureMessage(error);
          setUploads((previous) =>
            previous.map((upload) =>
              upload.localId === entry.localId
                ? { ...upload, state: 'error', error: message }
                : upload,
            ),
          );
        }
      }
    })();
  };

  const addFiles = (files: readonly File[]): void => {
    if (guest !== undefined) {
      guest.onSignIn();
      return;
    }
    if (add === undefined || files.length === 0 || scopeKey === undefined) {
      return;
    }
    if (add.kind === 'import') {
      add.importFiles(files);
      return;
    }
    const entries = files.map((file): PendingUpload => {
      uploadSequence += 1;
      return {
        localId: `upload-${String(uploadSequence)}`,
        file,
        state: 'staged',
      };
    });
    setUploads((previous) => [...previous, ...entries]);
    runUploads(entries, activationRef.current.generation);
  };

  const openPicker = useCallback((): void => {
    if (guest !== undefined) {
      guest.onSignIn();
      return;
    }
    if (add?.kind === 'import') add.pick();
    else inputRef.current?.click();
  }, [add, guest]);

  useEffect(() => {
    if (!addTriggerRef) return undefined;
    addTriggerRef.current = openPicker;
    return (): void => {
      addTriggerRef.current = null;
    };
  }, [openPicker, addTriggerRef]);

  const dropEnabled =
    guest !== undefined || (add !== undefined && scopeKey !== undefined);
  const drag = useAttachmentFileDrag({
    enabled: dropEnabled,
    onFiles: addFiles,
  });
  if (scopeChanged && drag.dragging) drag.reset();

  const handleFilesSelected = (event: ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    addFiles(files);
  };

  const handleRetryUpload = (entry: PendingUpload): void => {
    const staged: PendingUpload = {
      localId: entry.localId,
      file: entry.file,
      state: 'staged',
    };
    setUploads((previous) =>
      previous.map((upload) =>
        upload.localId === entry.localId ? staged : upload,
      ),
    );
    runUploads([staged], activationRef.current.generation);
  };

  const fileActionRef = useRef(0);
  const runFileAction = (
    run: () => void | Promise<void>,
    failureMessage: string,
  ): void => {
    const generation = activationRef.current.generation;
    fileActionRef.current += 1;
    const action = fileActionRef.current;
    setActionError(null);
    const pending = run();
    if (pending === undefined) return;
    void pending.catch((): void => {
      if (isCurrent(generation) && action === fileActionRef.current) {
        setActionError(failureMessage);
      }
    });
  };

  const handleDownload = (row: AttachmentListRow): void => {
    if (source.download === undefined) return;
    const downloading = downloadingRef.current;
    if (downloading.has(row.id)) return;
    downloading.add(row.id);
    const generation = activationRef.current.generation;
    setActionError(null);
    void source
      .download(row)
      .catch((): void => {
        if (isCurrent(generation))
          setActionError('Download failed. Try again.');
      })
      .finally((): void => {
        downloading.delete(row.id);
      });
  };

  const rows = load.kind === 'ready' ? load.rows : [];

  const handleCancelDelete = (row: AttachmentListRow): void => {
    pendingFocusRef.current = { kind: 'delete-button', rowId: row.id };
    setConfirmingId(null);
  };

  const handleDelete = (row: AttachmentListRow): void => {
    if (source.remove === undefined) return;
    const generation = activationRef.current.generation;
    const index = rows.findIndex((candidate) => candidate.id === row.id);
    setDeletePending(true);
    setActionError(null);
    setAnnouncement('');
    void source
      .remove(row)
      .then((): void => {
        if (!isCurrent(generation)) return;
        pendingFocusRef.current = {
          kind: 'after-delete',
          rowId: row.id,
          index,
        };
        setAnnouncement('Attachment deleted.');
      })
      .catch((error: unknown): void => {
        if (!isCurrent(generation)) return;
        pendingFocusRef.current = { kind: 'delete-button', rowId: row.id };
        setActionError(
          source.removeRefusal?.(error) ?? 'Delete failed. Try again.',
        );
      })
      .finally((): void => {
        if (!isCurrent(generation)) return;
        setConfirmingId(null);
        setDeletePending(false);
      });
  };

  const shownUploadsRef = useRef<{
    readonly count: number;
    readonly failed: ReadonlySet<string>;
    readonly listState: string;
  }>({ count: 0, failed: new Set(), listState: '' });
  const uploadCount = uploads.length;
  const failedUploadKey = uploads
    .filter((upload) => upload.state === 'error')
    .map((upload) => upload.localId)
    .join('\n');
  const listState = drag.dragging
    ? 'dragging'
    : load.kind === 'ready'
      ? `ready:${String(load.rows.length)}`
      : load.kind;
  useEffect(() => {
    const list = dropTargetRef.current;
    const shown = shownUploadsRef.current;
    const failed = failedUploadKey === '' ? [] : failedUploadKey.split('\n');
    const shownFailed = new Set(failed.filter((id) => shown.failed.has(id)));
    const relisted = listState !== shown.listState;
    const target =
      failed.find((id) => !shownFailed.has(id)) ??
      (relisted ? failed[failed.length - 1] : undefined);
    if (list !== null && target !== undefined) {
      const row = Array.from(
        list.querySelectorAll<HTMLElement>('[data-upload-id]'),
      ).find((element) => element.dataset.uploadId === target);
      if (row !== undefined) {
        const rowBox = row.getBoundingClientRect();
        const listBox = list.getBoundingClientRect();
        if (rowBox.top < listBox.top) {
          list.scrollTop -= listBox.top - rowBox.top;
        } else if (rowBox.bottom > listBox.bottom) {
          list.scrollTop += rowBox.bottom - listBox.bottom;
        }
        shownFailed.add(target);
      }
    } else if (list !== null && uploadCount > shown.count) {
      list.scrollTop = list.scrollHeight;
    }
    shownUploadsRef.current = {
      count: uploadCount,
      failed: shownFailed,
      listState,
    };
  }, [uploadCount, failedUploadKey, listState]);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === null) return;
    const active = document.activeElement;
    const root = dropTargetRef.current;
    if (
      active !== null &&
      active !== document.body &&
      root?.contains(active) !== true
    ) {
      pendingFocusRef.current = null;
      return;
    }
    const listed = load.kind === 'ready' ? load.rows : [];
    const index = listed.findIndex((row) => row.id === pending.rowId);
    const list = listRef.current;
    if (pending.kind === 'delete-button') {
      pendingFocusRef.current = null;
      list?.children
        .item(index)
        ?.querySelector<HTMLElement>(`[data-testid="${testIds.delete}"]`)
        ?.focus();
      return;
    }
    if (index !== -1) return;
    pendingFocusRef.current = null;
    const next =
      list?.children.item(pending.index) ??
      list?.children.item(pending.index - 1);
    const target =
      next?.querySelector<HTMLElement>('button, [role="button"]') ??
      list ??
      dropTargetRef.current?.querySelector<HTMLElement>('[role="button"]');
    target?.focus();
  }, [load, confirmingId, testIds.delete]);
  const uploadPending = uploads.some((upload) => upload.state !== 'error');
  const mutationsPending = deletePending || uploadPending;
  const uploadError = uploads.find(
    (upload) => upload.state === 'error' && upload.error !== undefined,
  )?.error;
  const visibleActionError = actionError ?? uploadError ?? null;

  return (
    <div
      className={
        inCard
          ? 'flex min-h-0 flex-col'
          : fill
            ? 'flex min-h-0 flex-1 flex-col gap-2'
            : 'flex min-h-0 flex-col gap-2'
      }
      data-testid={testIds.root}
    >
      {add?.kind === 'upload' ? (
        <input
          ref={inputRef}
          type="file"
          multiple
          className="hidden"
          data-testid={testIds.input}
          onChange={handleFilesSelected}
        />
      ) : null}
      <div
        className={
          inCard
            ? drag.dragging
              ? 'relative min-h-28'
              : 'relative'
            : fill
              ? 'relative min-h-28 flex-1 overflow-y-auto contain-layout contain-paint focus-rings-inset'
              : 'relative min-h-28 max-h-75 overflow-y-auto contain-layout contain-paint focus-rings-inset'
        }
        ref={dropTargetRef}
        data-testid={testIds.dropzone}
        data-drop-enabled={dropEnabled ? 'true' : 'false'}
        {...drag.handlers}
      >
        {guest !== undefined ? (
          <GuestFilesState onSignIn={guest.onSignIn} />
        ) : drag.dragging ? (
          <AttachmentDropZone active testId={testIds.activeDropzone} />
        ) : inCard ? (
          <AttachmentsCardRows
            source={source}
            testIds={testIds}
            rows={rows}
            uploads={uploads}
            confirmingId={confirmingId}
            deletePending={deletePending}
            uploadPending={uploadPending}
            mutationsPending={mutationsPending}
            onOpen={(row): void => {
              const open = source.open;
              if (open === undefined) return;
              runFileAction(
                () => open.run(row),
                open.failureMessage ?? 'Open failed. Try again.',
              );
            }}
            onRequestDelete={(row): void => setConfirmingId(row.id)}
            onCancelDelete={(row): void => handleCancelDelete(row)}
            onConfirmDelete={(row): void => handleDelete(row)}
            onReveal={(row): void => {
              const reveal = source.reveal;
              if (reveal === undefined) return;
              runFileAction(
                () => reveal.run(row),
                reveal.failureMessage ?? 'Reveal failed. Try again.',
              );
            }}
            onDownload={(row): void => handleDownload(row)}
            onRetryUpload={handleRetryUpload}
            onDismissUpload={(upload): void =>
              setUploads((previous) =>
                previous.filter((entry) => entry.localId !== upload.localId),
              )
            }
          />
        ) : (
          <>
            {load.kind === 'loading' ? (
              <DelayedLoadingPlaceholder slowNote="Still loading attachments…">
                <AttachmentListSkeleton
                  testId={testIds.loading}
                  showDetail={source.detail !== undefined}
                />
              </DelayedLoadingPlaceholder>
            ) : null}
            {load.kind === 'error' ? (
              <ErrorBanner
                errorSource="attachments-section-load"
                className=""
                error="Couldn't load attachments."
                testId={testIds.error}
                onRetry={load.retry}
              />
            ) : null}
            {load.kind === 'ready' &&
            rows.length === 0 &&
            uploads.length === 0 ? (
              <AttachmentDropZone
                emptyMessage={source.emptyMessage}
                onAdd={add === undefined ? undefined : openPicker}
                testId={testIds.empty}
              />
            ) : null}
            {rows.length > 0 || uploads.length > 0 ? (
              <ul
                ref={listRef}
                tabIndex={-1}
                aria-label="Attachments"
                className="flex flex-col gap-1 outline-none"
              >
                {rows.map((row) => {
                  const open = source.open;
                  const opens = open?.canOpen(row) === true;
                  const hover = source.hover?.shows(row) === true;
                  return (
                    <AttachmentItemRow
                      key={row.id}
                      as="li"
                      testId={testIds.row}
                      attachmentId={row.domId}
                      state="ready"
                      filename={row.filename}
                      icon={
                        <FileTypeIcon
                          filename={row.filename}
                          size="sm"
                          className="shrink-0"
                        />
                      }
                      metadata={source.detail?.(row)}
                      {...(testIds.rowContent === undefined
                        ? {}
                        : { contentTestId: testIds.rowContent })}
                      {...(opens && open !== undefined
                        ? {
                            onOpen: (): void =>
                              runFileAction(
                                () => open.run(row),
                                open.failureMessage ??
                                  'Open failed. Try again.',
                              ),
                            openLabel: openLabel(row),
                          }
                        : {})}
                      {...(hover
                        ? {
                            onMouseEnter: (event): void =>
                              source.hover?.onEnter(row, event.currentTarget),
                            onMouseLeave: source.hover?.onLeave,
                          }
                        : {})}
                      actionsPinned={confirmingId === row.id}
                      actions={
                        rowHasActions(source)
                          ? (nameId): ReactNode => (
                              <AttachmentRowActions
                                row={row}
                                nameId={nameId}
                                source={source}
                                testIds={testIds}
                                confirming={confirmingId === row.id}
                                deletePending={deletePending}
                                uploadPending={uploadPending}
                                mutationsPending={mutationsPending}
                                onRequestDelete={(): void =>
                                  setConfirmingId(row.id)
                                }
                                onCancelDelete={(): void =>
                                  handleCancelDelete(row)
                                }
                                onConfirmDelete={(): void => handleDelete(row)}
                                onReveal={(): void => {
                                  const reveal = source.reveal;
                                  if (reveal === undefined) return;
                                  runFileAction(
                                    () => reveal.run(row),
                                    reveal.failureMessage ??
                                      'Reveal failed. Try again.',
                                  );
                                }}
                                onDownload={(): void => handleDownload(row)}
                              />
                            )
                          : undefined
                      }
                    />
                  );
                })}
                {uploads.map((upload) => (
                  <PendingUploadRow
                    key={upload.localId}
                    upload={upload}
                    testIds={testIds}
                    onRetry={(): void => handleRetryUpload(upload)}
                    onDismiss={(): void =>
                      setUploads((previous) =>
                        previous.filter(
                          (entry) => entry.localId !== upload.localId,
                        ),
                      )
                    }
                  />
                ))}
              </ul>
            ) : null}
            {rows.length > 0 ? source.hover?.overlay : null}
          </>
        )}
      </div>
      <p role="status" className="sr-only">
        {announcement}
      </p>
      {guest === undefined && visibleActionError !== null && inCard ? (
        <ActivityCardNote tone="warning" testId={testIds.actionError}>
          {visibleActionError}
        </ActivityCardNote>
      ) : null}
      {guest === undefined && visibleActionError !== null && !inCard ? (
        <ErrorBanner
          errorSource="attachments-action-error"
          className=""
          error={visibleActionError}
          testId={testIds.actionError}
        />
      ) : null}
    </div>
  );
}

function formatCardAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${String(Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

type CardAttachmentEntry =
  | { readonly kind: 'row'; readonly row: AttachmentListRow }
  | { readonly kind: 'upload'; readonly upload: PendingUpload };

function AttachmentsCardRows({
  source,
  testIds,
  rows,
  uploads,
  confirmingId,
  deletePending,
  uploadPending,
  mutationsPending,
  onOpen,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
  onReveal,
  onDownload,
  onRetryUpload,
  onDismissUpload,
}: {
  readonly source: AttachmentsSource;
  readonly testIds: AttachmentsSectionTestIds;
  readonly rows: readonly AttachmentListRow[];
  readonly uploads: readonly PendingUpload[];
  readonly confirmingId: string | null;
  readonly deletePending: boolean;
  readonly uploadPending: boolean;
  readonly mutationsPending: boolean;
  readonly onOpen: (row: AttachmentListRow) => void;
  readonly onRequestDelete: (row: AttachmentListRow) => void;
  readonly onCancelDelete: (row: AttachmentListRow) => void;
  readonly onConfirmDelete: (row: AttachmentListRow) => void;
  readonly onReveal: (row: AttachmentListRow) => void;
  readonly onDownload: (row: AttachmentListRow) => void;
  readonly onRetryUpload: (upload: PendingUpload) => void;
  readonly onDismissUpload: (upload: PendingUpload) => void;
}): JSX.Element {
  const { load } = source;
  const entries: readonly CardAttachmentEntry[] = [
    ...rows.map((row): CardAttachmentEntry => ({ kind: 'row', row })),
    ...uploads.map((upload): CardAttachmentEntry => ({
      kind: 'upload',
      upload,
    })),
  ];
  const visible = entries;
  if (load.kind === 'loading' && entries.length === 0) {
    return (
      <ActivityCardNote testId={testIds.loading}>
        Loading attachments…
      </ActivityCardNote>
    );
  }
  if (load.kind === 'error' && entries.length === 0) {
    return (
      <ActivityCardItem
        label="Couldn't load attachments."
        testId={testIds.error}
        actions={
          <ActivityCardLinkAction onClick={load.retry}>
            Try again
          </ActivityCardLinkAction>
        }
      />
    );
  }
  if (entries.length === 0) {
    return (
      <ActivityCardNote testId={testIds.empty}>
        {source.emptyMessage ?? 'Drop files here to attach them.'}
      </ActivityCardNote>
    );
  }
  return (
    <div className="flex flex-col" role="list" aria-label="Attachments">
      {visible.map((entry) => {
        if (entry.kind === 'upload') {
          const { upload } = entry;
          return (
            <div
              key={upload.localId}
              role="listitem"
              data-testid={testIds.uploadRow}
              data-state={upload.state}
              data-upload-id={upload.localId}
            >
              <ActivityCardItem
                icon={
                  upload.state === 'error' ? (
                    <StatusGlyph state="failed" />
                  ) : (
                    <span
                      className="inline-flex"
                      data-testid={
                        upload.state === 'uploading'
                          ? testIds.uploadSpinner
                          : undefined
                      }
                    >
                      <StatusGlyph
                        state={
                          upload.state === 'uploading' ? 'running' : 'queued'
                        }
                      />
                    </span>
                  )
                }
                label={
                  <span className={REPLAY_BLOCK_CLASS}>{upload.file.name}</span>
                }
                actions={
                  upload.state === 'error' ? (
                    <>
                      <ActivityCardLinkAction
                        onClick={(): void => onRetryUpload(upload)}
                        testId={testIds.uploadRetry}
                      >
                        Try again
                      </ActivityCardLinkAction>
                      <ActivityCardIconAction
                        label="Dismiss upload"
                        onClick={(): void => onDismissUpload(upload)}
                        testId={testIds.uploadDismiss}
                      >
                        <CloseIcon size={12} />
                      </ActivityCardIconAction>
                    </>
                  ) : undefined
                }
              />
            </div>
          );
        }
        const { row } = entry;
        const open = source.open;
        const opens = open?.canOpen(row) === true;
        const hover = source.hover?.shows(row) === true;
        const confirming = confirmingId === row.id;
        const menuItems: TabContextMenuItem[] = [];
        if (source.mention !== undefined) {
          const mention = source.mention;
          menuItems.push({
            key: 'mention',
            label: 'Mention in chat',
            icon: <MentionIcon />,
            testId: testIds.mention,
            onSelect: (): void => mention(row),
          });
        }
        if (source.reveal !== undefined) {
          menuItems.push({
            key: 'reveal',
            label: source.reveal.label,
            icon: <FolderIcon size="sm" />,
            testId: testIds.reveal,
            onSelect: (): void => onReveal(row),
          });
        }
        if (source.download !== undefined) {
          menuItems.push({
            key: 'download',
            label: 'Download attachment',
            icon: <DownloadIcon size={12} />,
            testId: testIds.download,
            onSelect: (): void => onDownload(row),
          });
        }
        if (source.remove !== undefined) {
          menuItems.push({
            key: 'delete',
            label: 'Delete attachment',
            icon: <TrashIcon size={12} />,
            tone: 'destructive',
            separatorBefore: menuItems.length > 0,
            disabled: mutationsPending,
            testId: testIds.delete,
            onSelect: (): void => onRequestDelete(row),
          });
        }
        return (
          <div
            key={row.id}
            role="listitem"
            data-attachment-id={row.domId}
            {...(hover
              ? {
                  onMouseEnter: (event: MouseEvent<HTMLDivElement>): void =>
                    source.hover?.onEnter(row, event.currentTarget),
                  onMouseLeave: source.hover?.onLeave,
                }
              : {})}
          >
            <ActivityCardRowMenu items={menuItems}>
              <ActivityCardItem
                icon={<FileTypeIcon filename={row.filename} size="sm" />}
                label={
                  <span className={REPLAY_BLOCK_CLASS}>{row.filename}</span>
                }
                testId={testIds.row}
                {...(opens ? { onClick: (): void => onOpen(row) } : {})}
                actions={
                  confirming ? (
                    <InlineDeleteConfirm
                      onConfirm={(): void => onConfirmDelete(row)}
                      onCancel={(): void => onCancelDelete(row)}
                      deleting={deletePending}
                      disabled={uploadPending}
                      confirmTestId={testIds.deleteConfirm}
                      cancelTestId={testIds.deleteCancel}
                      autoFocusConfirm
                    />
                  ) : undefined
                }
              >
                {confirming || row.sizeBytes === undefined ? null : (
                  <ActivityCardState>
                    {formatCardAttachmentSize(row.sizeBytes)}
                  </ActivityCardState>
                )}
              </ActivityCardItem>
            </ActivityCardRowMenu>
          </div>
        );
      })}
      {rows.length > 0 ? source.hover?.overlay : null}
    </div>
  );
}

function AttachmentRowActions({
  row,
  nameId,
  source,
  testIds,
  confirming,
  deletePending,
  uploadPending,
  mutationsPending,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
  onReveal,
  onDownload,
}: {
  readonly row: AttachmentListRow;
  readonly nameId: string;
  readonly source: AttachmentsSource;
  readonly testIds: AttachmentsSectionTestIds;
  readonly confirming: boolean;
  readonly deletePending: boolean;
  readonly uploadPending: boolean;
  readonly mutationsPending: boolean;
  readonly onRequestDelete: () => void;
  readonly onCancelDelete: () => void;
  readonly onConfirmDelete: () => void;
  readonly onReveal: () => void;
  readonly onDownload: () => void;
}): JSX.Element {
  const { mention, reveal, download, remove } = source;
  return (
    <span
      data-testid={testIds.rowActions}
      className="flex items-center gap-0.5 pointer-coarse:gap-4"
    >
      {confirming ? (
        <InlineDeleteConfirm
          onConfirm={onConfirmDelete}
          onCancel={onCancelDelete}
          deleting={deletePending}
          disabled={uploadPending}
          confirmTestId={testIds.deleteConfirm}
          cancelTestId={testIds.deleteCancel}
          autoFocusConfirm
        />
      ) : (
        <>
          {mention !== undefined ? (
            <RowActionButton
              label="Mention in chat"
              describedBy={nameId}
              onClick={(): void => mention(row)}
              testId={testIds.mention}
            >
              <MentionIcon />
            </RowActionButton>
          ) : null}
          {reveal !== undefined ? (
            <RowActionButton
              label={reveal.label}
              describedBy={nameId}
              onClick={onReveal}
              testId={testIds.reveal}
            >
              <FolderIcon size="sm" />
            </RowActionButton>
          ) : null}
          {download !== undefined ? (
            <RowActionButton
              label="Download attachment"
              describedBy={nameId}
              onClick={onDownload}
              testId={testIds.download}
            >
              <DownloadIcon size={12} />
            </RowActionButton>
          ) : null}
          {remove !== undefined ? (
            <RowActionButton
              label="Delete attachment"
              describedBy={nameId}
              destructive
              disabled={mutationsPending}
              onClick={onRequestDelete}
              testId={testIds.delete}
            >
              <TrashIcon size={12} />
            </RowActionButton>
          ) : null}
        </>
      )}
    </span>
  );
}

function PendingUploadRow({
  upload,
  testIds,
  onRetry,
  onDismiss,
}: {
  readonly upload: PendingUpload;
  readonly testIds: AttachmentsSectionTestIds;
  readonly onRetry: () => void;
  readonly onDismiss: () => void;
}): JSX.Element {
  const nameId = `${upload.localId}-name`;
  return (
    <li
      data-testid={testIds.uploadRow}
      data-state={upload.state}
      data-upload-id={upload.localId}
    >
      <ListRowStatic
        icon={
          upload.state === 'uploading' ? (
            <span
              className="inline-flex h-3 w-3 items-center justify-center"
              aria-label="Uploading"
              role="status"
            >
              <LoadingSpinner
                className="scale-75"
                dataTestId={testIds.uploadSpinner}
                decorative
              />
            </span>
          ) : (
            <AttachmentIcon size={14} />
          )
        }
        trailing={
          upload.state === 'error' ? undefined : (
            <span className="text-2xs fg-secondary">
              {formatAttachmentSize(upload.file.size)}
            </span>
          )
        }
        actionsReveal={false}
        actions={
          upload.state === 'error' ? (
            <>
              <span className="text-xs">
                <Button
                  type="button"
                  variant="link"
                  aria-describedby={nameId}
                  data-testid={testIds.uploadRetry}
                  onClick={onRetry}
                >
                  Try again
                </Button>
              </span>
              <RowActionButton
                label="Dismiss upload"
                describedBy={nameId}
                testId={testIds.uploadDismiss}
                onClick={onDismiss}
              >
                <CloseIcon size={12} />
              </RowActionButton>
            </>
          ) : undefined
        }
      >
        <span
          id={nameId}
          className={`${REPLAY_BLOCK_CLASS} text-xs`}
          title={upload.file.name}
        >
          {upload.file.name}
        </span>
      </ListRowStatic>
    </li>
  );
}
