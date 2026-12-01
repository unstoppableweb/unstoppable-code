'use client';

import { useCallback, useMemo, useRef, useState, type JSX } from 'react';
import {
  ORG_TRANSCRIPT_LIST_DEFAULT_LIMIT,
  type OrgTranscriptExport,
} from '@canopy/protocol/canopy-core/core';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
  Badge,
  Button,
  DataTable,
  DialogModal,
  ErrorBanner,
  MENU_GAP,
  Menu,
  Notice,
  useDataTableHideFrom,
  type ActionMenuItem,
  type DataTableColumn,
} from '@canopy/ui-shared/components';
import {
  MoreHorizontalIcon,
  TrashIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import type { SettingsFailure } from '../../errors';
import { withPrivacyClass } from '../../account/privacy-class';
import {
  useSettingsClient,
  useSettingsDownloadFile,
  useSettingsPrivacy,
} from '../../host';
import {
  TRANSCRIPTS_DOWNLOAD_FAILED_COPY,
  downloadFailureCopy,
  useTranscriptsErrorCopy,
} from './transcripts-errors';
import {
  exportDownloadPath,
  exportExpiryLabel,
  exportFailureReason,
  exportIncludesLabel,
  exportPreparingLabel,
  formatTranscriptBytes,
  formatTranscriptDate,
  formatTranscriptDateTime,
  formatTranscriptRange,
  memberName,
} from './transcripts-format';
import { useLoadMoreSentinel, usePagedList } from './use-paged-list';
import { usePollWhileVisible } from './use-poll-while-visible';

/** How often the list re-reads its first page while an export is preparing. */
const PREPARING_REFRESH_MS = 10_000;

/** The secondary line under a cell's primary text. */
const NOTE_CLASS = 'text-xs fg-secondary';

/**
 * The Export cell: the range, then what it includes and its size. Below the
 * table's `sm` width the Requested column is hidden and its value folds in
 * here as a third line.
 */
function ExportCell({
  item,
  blockClassName,
}: {
  readonly item: OrgTranscriptExport;
  readonly blockClassName: string;
}): JSX.Element {
  const hideFromSm = useDataTableHideFrom('sm');
  const includes = exportIncludesLabel(item);
  return (
    <span className="flex flex-col">
      <span className="whitespace-nowrap">
        {formatTranscriptRange({ from: item.from, to: item.to })}
      </span>
      <span className={NOTE_CLASS}>
        {item.sizeBytes === null
          ? includes
          : `${includes} · ${formatTranscriptBytes(item.sizeBytes)}`}
      </span>
      <span className={`${NOTE_CLASS} ${hideFromSm}`}>
        Requested {formatTranscriptDateTime(item.requestedAt)} by{' '}
        <span className={withPrivacyClass('', blockClassName)}>
          {memberName(item.requestedBy)}
        </span>
      </span>
    </span>
  );
}

/** The Requested cell: when, then who, truncated with the full name on hover. */
function RequestedCell({
  item,
  blockClassName,
}: {
  readonly item: OrgTranscriptExport;
  readonly blockClassName: string;
}): JSX.Element {
  const name = memberName(item.requestedBy);
  return (
    <span className="flex flex-col">
      <span className="whitespace-nowrap">
        {formatTranscriptDateTime(item.requestedAt)}
      </span>
      {/* Zero intrinsic width, so a long name truncates instead of widening
          the column. */}
      <span className={`block w-0 min-w-full truncate ${NOTE_CLASS}`}>
        by{' '}
        <span className={withPrivacyClass('', blockClassName)} title={name}>
          {name}
        </span>
      </span>
    </span>
  );
}

function exportStatusNote(item: OrgTranscriptExport): string | null {
  switch (item.status) {
    case 'preparing':
      return exportPreparingLabel(item.requestedAt);
    case 'ready':
      return item.expiresAt === null ? null : exportExpiryLabel(item.expiresAt);
    case 'failed':
      return exportFailureReason(item.failureReason);
    case 'expired':
    case 'deleted':
      return null;
  }
}

/** The shared Badge in each status's tone. */
function statusBadge(
  status: OrgTranscriptExport['status'],
): JSX.Element | null {
  switch (status) {
    case 'preparing':
      return <Badge tone="warning">Preparing</Badge>;
    case 'ready':
      return <Badge tone="success">Ready</Badge>;
    case 'failed':
      return <Badge tone="danger">Failed</Badge>;
    case 'expired':
      return (
        <Badge tone="neutral" muted>
          Expired
        </Badge>
      );
    case 'deleted':
      return null;
  }
}

/** The status badge, with its note (age, expiry or failure) under it. */
function ExportStatus({
  item,
}: {
  readonly item: OrgTranscriptExport;
}): JSX.Element | null {
  if (item.status === 'deleted') return null;
  const note = exportStatusNote(item);
  return (
    <span className="flex flex-col items-start gap-0.5">
      {statusBadge(item.status)}
      {note === null ? null : <span className={NOTE_CLASS}>{note}</span>}
    </span>
  );
}

/**
 * Download for a Ready export, and a ⋯ menu with Delete for Ready, Failed and
 * Expired ones. Preparing exports have no actions.
 */
function ExportRowActions({
  item,
  onDownload,
  onDelete,
}: {
  readonly item: OrgTranscriptExport;
  readonly onDownload: (item: OrgTranscriptExport) => void;
  readonly onDelete: (item: OrgTranscriptExport) => void;
}): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  if (item.status === 'preparing' || item.status === 'deleted') return null;
  const label = `Actions for the ${formatTranscriptDate(item.requestedAt)} export`;
  const items: ActionMenuItem[] = [
    {
      key: 'delete',
      label: 'Delete',
      icon: <TrashIcon />,
      tone: 'destructive',
      testId: `transcripts-export-delete-${item.id}`,
    },
  ];
  return (
    <span className="flex items-center justify-end gap-1">
      {item.status === 'ready' ? (
        <Button
          variant="secondary"
          size="compact"
          onClick={(): void => onDownload(item)}
          data-testid={`transcripts-export-download-${item.id}`}
        >
          Download
        </Button>
      ) : null}
      <Button
        ref={anchorRef}
        variant="ghost"
        size="compact"
        iconOnly
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid={`transcripts-export-actions-${item.id}`}
        onClick={(): void => setOpen(!open)}
      >
        <MoreHorizontalIcon size={16} aria-hidden="true" />
      </Button>
      <Menu
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="bottom-right"
        gap={MENU_GAP}
        interaction="menu"
        aria-label={label}
        className="w-44"
      >
        <ActionMenuRowStyle>
          <ActionMenuItems
            items={items}
            onSelect={(): void => {
              setOpen(false);
              // Hand focus back to the trigger, as a Menu pick does.
              anchorRef.current?.focus({ preventScroll: true });
              onDelete(item);
            }}
          />
        </ActionMenuRowStyle>
      </Menu>
    </span>
  );
}

function DeleteExportDialog({
  busy,
  failure,
  onConfirm,
  onClose,
}: {
  readonly busy: boolean;
  readonly failure: SettingsFailure | null;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}): JSX.Element {
  return (
    <DialogModal
      title="Delete this export?"
      dataTestId="transcripts-export-delete-dialog"
      maxWidth="md"
      trapFocus
      onClose={(): void => {
        if (!busy) onClose();
      }}
      footer={
        <div className="flex justify-end">
          <Button
            size="compact"
            variant="destructive"
            loading={busy}
            loadingLabel="Deleting export…"
            disabled={busy}
            onClick={onConfirm}
            data-testid="transcripts-export-delete-confirm"
          >
            Delete export
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <p className="text-s text-pretty fg-secondary">
          The ZIP is removed and can&apos;t be downloaded again. The sessions
          themselves aren&apos;t affected.
        </p>
        {failure === null ? null : (
          <ErrorBanner
            errorSource="organization-transcripts-export-delete"
            error={failure.copy}
            details={failure.details}
          />
        )}
      </div>
    </DialogModal>
  );
}

/**
 * Exports: every export of the organization except deleted ones, newest
 * first, with Download for Ready exports and Delete, in a ⋯ menu, for Ready,
 * Failed and Expired ones. Preparing exports have no actions; the worker
 * retries a failed attempt on its own. While an export is preparing and the
 * page is visible, the list re-reads its first page every 10 seconds, so the
 * row turns Ready or Failed on its own.
 */
export function TranscriptExportsView({
  organizationId,
}: {
  readonly organizationId: string;
}): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useTranscriptsErrorCopy();
  const downloadFile = useSettingsDownloadFile();
  const { blockClassName } = useSettingsPrivacy();
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const [deleting, setDeleting] = useState<OrgTranscriptExport | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteFailure, setDeleteFailure] = useState<SettingsFailure | null>(
    null,
  );
  const deleteKey = useRef<string | null>(null);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);

  const load = useCallback(
    async (cursor: string | null) => {
      const result = await client.read('organization.transcripts.exports', {
        organizationId,
        limit: ORG_TRANSCRIPT_LIST_DEFAULT_LIMIT,
        ...(cursor === null ? {} : { cursor }),
      });
      return { items: result.exports, nextCursor: result.nextCursor };
    },
    [client, organizationId],
  );
  const { state, loadMore, retry, refresh } = usePagedList(
    organizationId,
    load,
    (item) => item.id,
    (error: unknown) => errorCopy.loadFailure(error),
  );
  const sentinel = useLoadMoreSentinel(
    state.status === 'ready' &&
      state.nextCursor !== null &&
      !state.loadingMore &&
      state.moreFailure === null,
    loadMore,
  );

  const download = useCallback(
    async (item: OrgTranscriptExport): Promise<void> => {
      setDownloadNotice(null);
      if (downloadFile === null) {
        setDownloadNotice(TRANSCRIPTS_DOWNLOAD_FAILED_COPY);
        return;
      }
      const result = await downloadFile({
        path: exportDownloadPath(organizationId, item.id),
        suggestedName: `transcripts-${item.requestedAt.slice(0, 10)}.zip`,
      });
      setDownloadNotice(downloadFailureCopy(result));
    },
    [downloadFile, organizationId],
  );

  const confirmDelete = async (): Promise<void> => {
    if (deleting === null) return;
    deleteKey.current ??= globalThis.crypto.randomUUID();
    setDeleteBusy(true);
    setDeleteFailure(null);
    try {
      await client.write('organization.transcripts.exports.delete', {
        organizationId,
        exportId: deleting.id,
        idempotencyKey: deleteKey.current,
      });
      const id = deleting.id;
      setRemoved((previous) => new Set([...previous, id]));
      setDeleting(null);
      deleteKey.current = null;
    } catch (error) {
      setDeleteFailure(errorCopy.actionFailure(error, 'delete the export'));
    } finally {
      setDeleteBusy(false);
    }
  };

  const requestDelete = useCallback((item: OrgTranscriptExport): void => {
    setDeleteFailure(null);
    deleteKey.current = null;
    setDeleting(item);
  }, []);

  const columns = useMemo(
    (): ReadonlyArray<DataTableColumn<OrgTranscriptExport>> => [
      {
        key: 'export',
        header: 'Export',
        overflow: 'wrap',
        render: (item) => (
          <ExportCell item={item} blockClassName={blockClassName} />
        ),
      },
      {
        key: 'requested',
        header: 'Requested',
        showFrom: 'sm',
        render: (item) => (
          <RequestedCell item={item} blockClassName={blockClassName} />
        ),
      },
      {
        key: 'status',
        header: 'Status',
        overflow: 'wrap',
        render: (item) => <ExportStatus item={item} />,
      },
      {
        key: 'actions',
        header: 'Actions',
        headerHidden: true,
        align: 'right',
        render: (item) => (
          <ExportRowActions
            item={item}
            onDownload={(row): void => void download(row)}
            onDelete={requestDelete}
          />
        ),
      },
    ],
    [blockClassName, download, requestDelete],
  );

  // Deleted and just-removed rows stay hidden through every refresh.
  const rows =
    state.status === 'ready'
      ? state.items.filter(
          (item) => item.status !== 'deleted' && !removed.has(item.id),
        )
      : [];
  const preparing = rows.some((item) => item.status === 'preparing');
  usePollWhileVisible(preparing, refresh, PREPARING_REFRESH_MS);

  return (
    <div className="flex flex-col gap-4" data-testid="transcripts-exports">
      {downloadNotice === null ? null : (
        <Notice
          intent="destructive"
          errorSource="organization-transcripts-export-download"
          onDismiss={(): void => setDownloadNotice(null)}
        >
          {downloadNotice}
        </Notice>
      )}
      {state.status === 'error' ? (
        <ErrorBanner
          errorSource="organization-transcripts-exports"
          error={state.failure.copy}
          details={state.failure.details}
          onRetry={retry}
        />
      ) : (
        <DataTable
          caption="Exports"
          columns={columns}
          rows={rows}
          rowKey={(item) => item.id}
          loading={state.status === 'loading'}
          emptyLabel="No exports yet. Start one from Sessions."
          breakpoints="container"
          testId="transcripts-exports-table"
        />
      )}
      {state.status === 'ready' && state.moreFailure !== null ? (
        <ErrorBanner
          errorSource="organization-transcripts-exports-more"
          error={state.moreFailure.copy}
          details={state.moreFailure.details}
          onRetry={retry}
        />
      ) : null}
      <div ref={sentinel} aria-hidden="true" />
      <p className="text-xs text-pretty fg-secondary">
        Any owner can download a Ready export. Only one export can run at a time
        per organization, so Export is off while one is preparing.
      </p>
      {deleting === null ? null : (
        <DeleteExportDialog
          busy={deleteBusy}
          failure={deleteFailure}
          onConfirm={(): void => void confirmDelete()}
          onClose={(): void => setDeleting(null)}
        />
      )}
    </div>
  );
}
