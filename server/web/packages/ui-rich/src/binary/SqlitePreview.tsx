'use client';

import {
  Button,
  CenteredLoadingSpinner,
  CsvPreviewTable,
  DelayedLoadingPlaceholder,
  Surface,
  TabBar,
} from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { OverlayScrollArea } from '@canopy/ui-shared/primitives/OverlayScrollArea';
import { useEffect, useId, useState, type JSX } from 'react';
import {
  BinaryPreviewError,
  createBinaryPreviewSession,
  isBinaryPreviewDefect,
  type BinaryPreviewSession,
} from './binary-preview-client';
import {
  SQLITE_PAGE_ROWS,
  type SqliteCell,
  type SqliteRowsPage,
  type SqliteTableSummary,
} from './binary-preview-protocol';

export type SqlitePreviewRenderFailure = 'parse-failed' | 'worker-defect';

export interface SqlitePreviewProps {
  readonly bytes: ArrayBuffer;
  readonly createWorker: () => Worker;
  readonly onRenderFailure: (
    failure: SqlitePreviewRenderFailure,
    error?: unknown,
  ) => void;
  readonly onDefect: (error: unknown) => void;
}

const SNAPSHOT_NOTE =
  "Read-only copy of the database file. If another app is changing it, or it keeps changes in a separate log, the preview may leave out recent changes or show ones that weren't saved.";

type OpenState =
  | { readonly status: 'loading' }
  | {
      readonly status: 'ready';
      readonly bytes: ArrayBuffer;
      readonly generation: number;
      readonly session: BinaryPreviewSession;
      readonly tables: readonly SqliteTableSummary[];
      readonly tableCount: number;
    };

type PageState =
  | { readonly status: 'loading' }
  | {
      readonly status: 'ready';
      readonly pageIndex: number;
      readonly page: SqliteRowsPage;
    }
  | {
      readonly status: 'failed';
      readonly pageIndex: number;
      readonly reason: PageFailure;
    };

type PageFailure = 'unsupported' | 'too-large' | 'damaged' | 'stopped';

function pageFailure(error: unknown): PageFailure {
  if (!(error instanceof BinaryPreviewError) || error.reason !== 'refused')
    return 'stopped';
  if (error.refusal === 'unsupported') return 'unsupported';
  if (error.refusal === 'too-large') return 'too-large';
  return 'damaged';
}

const PAGE_FAILURE_COPY: Readonly<Record<PageFailure, string>> = {
  unsupported:
    "These rows need a collation or function this preview doesn't have, so they aren't shown.",
  'too-large': "These rows take too long to read, so they aren't shown.",
  damaged: "These rows can't be read. The table may be damaged.",
  stopped: 'The preview stopped responding.',
};

function cellText(cell: SqliteCell): string {
  switch (cell.kind) {
    case 'null':
      return 'NULL';
    case 'integer':
    case 'real':
      return cell.text;
    case 'text':
      return cell.truncated ? `${cell.text}…` : cell.text;
    case 'blob':
      return `[${cell.size.toLocaleString('en-US')} ${cell.size === 1 ? 'byte' : 'bytes'} of binary data]`;
  }
}

function tableNotice(table: SqliteTableSummary): string | null {
  switch (table.note) {
    case 'virtual-table':
      return `${table.name} is a virtual table, which stores no rows of its own to preview.`;
    case 'damaged':
      return `${table.name} is damaged and can't be previewed.`;
    case 'unsupported-schema':
      return `${table.name} has a definition this preview can't read.`;
    case null:
      return null;
  }
}

function rowCountLabel(table: SqliteTableSummary): string {
  if (table.rowCount === null) return table.name;
  return `${table.name} (${table.rowCount.toLocaleString('en-US')})`;
}

export function SqlitePreview({
  bytes,
  createWorker,
  onRenderFailure,
  onDefect,
}: SqlitePreviewProps): JSX.Element {
  const [open, setOpen] = useState<OpenState>({ status: 'loading' });
  const [selected, setSelected] = useState(0);
  const [page, setPage] = useState({ table: 0, index: 0 });
  const [generation, setGeneration] = useState(0);
  const tabsId = useId();

  useEffect(() => {
    const session = createBinaryPreviewSession(createWorker);
    const controller = new AbortController();
    void (async (): Promise<void> => {
      try {
        const result = await session.request(
          { type: 'open', kind: 'sqlite', bytes },
          controller.signal,
        );
        if (result.kind !== 'sqlite')
          throw new Error('Unexpected preview result.');
        const firstReadable = result.tables.findIndex(
          (table) => table.note === null,
        );
        if (generation === 0) setSelected(Math.max(0, firstReadable));
        setOpen({
          status: 'ready',
          bytes,
          generation,
          session,
          tables: result.tables,
          tableCount: result.tableCount,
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
  }, [bytes, createWorker, generation, onRenderFailure]);

  if (
    open.status === 'loading' ||
    open.bytes !== bytes ||
    open.generation !== generation
  ) {
    return (
      <div
        className="flex min-h-0 flex-1 flex-col"
        data-testid="sqlite-preview"
      >
        <SnapshotNote />
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <DelayedLoadingPlaceholder>
            <CenteredLoadingSpinner spacing="section" />
          </DelayedLoadingPlaceholder>
        </div>
      </div>
    );
  }

  const table = open.tables[selected];
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="sqlite-preview">
      <SnapshotNote />
      {open.tableCount > open.tables.length && (
        <Surface variant="section" boundary="bottom" className="shrink-0">
          <div
            role="status"
            className={`${REPLAY_BLOCK_CLASS} px-3 py-1.5 text-xs fg-secondary`}
          >
            Showing the first {open.tables.length.toLocaleString('en-US')} of{' '}
            {open.tableCount.toLocaleString('en-US')} tables.
          </div>
        </Surface>
      )}
      {table === undefined ? (
        <p
          className="p-6 text-center text-xs fg-secondary"
          data-testid="sqlite-no-tables"
        >
          This database has no tables to preview.
        </p>
      ) : (
        <>
          <TabBar
            items={open.tables.map((entry, index) => ({
              id: String(index),
              label: rowCountLabel(entry),
              dataTestId: 'sqlite-table-tab',
              tabId: `${tabsId}-tab-${index}`,
              replay: 'mask',
            }))}
            value={String(selected)}
            onChange={(next): void => {
              setSelected(Number(next));
              setPage({ table: Number(next), index: 0 });
            }}
            label="Database tables"
            density="compact"
            panelId={`${tabsId}-panel`}
            scrollable
          />
          <div
            role="tabpanel"
            id={`${tabsId}-panel`}
            aria-labelledby={`${tabsId}-tab-${selected}`}
            tabIndex={0}
            data-selectable
            className="flex min-h-0 flex-1 flex-col"
          >
            <TableRows
              key={`${generation}:${selected}:${table.name}`}
              session={open.session}
              table={table}
              pageIndex={page.table === selected ? page.index : 0}
              onPageChange={(index): void =>
                setPage({ table: selected, index })
              }
              onRestart={(): void => setGeneration((current) => current + 1)}
              onDefect={onDefect}
            />
          </div>
        </>
      )}
    </div>
  );
}

function SnapshotNote(): JSX.Element {
  return (
    <Surface variant="section" boundary="bottom" className="shrink-0">
      <div
        role="note"
        className="px-3 py-1.5 text-xs fg-secondary"
        data-testid="sqlite-snapshot-note"
      >
        {SNAPSHOT_NOTE}
      </div>
    </Surface>
  );
}

function TableRows({
  session,
  table,
  pageIndex,
  onPageChange,
  onRestart,
  onDefect,
}: {
  readonly session: BinaryPreviewSession;
  readonly table: SqliteTableSummary;
  readonly pageIndex: number;
  readonly onPageChange: (index: number) => void;
  readonly onRestart: () => void;
  readonly onDefect: (error: unknown) => void;
}): JSX.Element {
  const [state, setState] = useState<PageState>({ status: 'loading' });
  const notice = tableNotice(table);

  useEffect(() => {
    if (notice !== null) return;
    const controller = new AbortController();
    void (async (): Promise<void> => {
      try {
        const result = await session.request(
          { type: 'rows', table: table.name, page: pageIndex },
          controller.signal,
        );
        if (result.kind !== 'rows') throw new Error('Unexpected rows result.');
        setState({ status: 'ready', pageIndex, page: result });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (isBinaryPreviewDefect(error)) onDefect(error);
        setState({ status: 'failed', pageIndex, reason: pageFailure(error) });
      }
    })();
    return (): void => controller.abort();
  }, [notice, onDefect, pageIndex, session, table.name]);

  if (notice !== null)
    return (
      <p
        className={`${REPLAY_BLOCK_CLASS} p-6 text-center text-xs fg-secondary`}
        data-testid="sqlite-table-unavailable"
      >
        {notice}
      </p>
    );
  const current =
    state.status !== 'loading' && state.pageIndex === pageIndex ? state : null;
  if (current === null)
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <DelayedLoadingPlaceholder>
          <CenteredLoadingSpinner spacing="section" />
        </DelayedLoadingPlaceholder>
      </div>
    );

  const first = pageIndex * SQLITE_PAGE_ROWS;
  const rowCount = current.status === 'ready' ? current.page.rows.length : 0;
  const last = first + rowCount;
  const hasNext =
    current.status === 'ready' &&
    (table.rowCount === null
      ? rowCount === SQLITE_PAGE_ROWS
      : last < table.rowCount);
  return (
    <>
      {current.status === 'failed' ? (
        <div
          className="flex min-h-0 flex-1 flex-col items-center gap-3 p-6 text-center text-xs fg-secondary"
          data-testid="sqlite-rows-failed"
        >
          <p>{PAGE_FAILURE_COPY[current.reason]}</p>
          {current.reason === 'stopped' && (
            <Button
              size="compact"
              onClick={onRestart}
              data-testid="sqlite-restart"
            >
              Try again
            </Button>
          )}
        </div>
      ) : (
        <div className={`${REPLAY_BLOCK_CLASS} flex min-h-0 flex-1 flex-col`}>
          <OverlayScrollArea
            className="min-h-0 flex-1"
            viewportClassName="h-full"
            horizontalScroll
            keyboardScrollLabel="Table rows"
            viewportProps={{
              'data-testid': 'sqlite-rows',
              'data-row-count': String(rowCount),
            }}
          >
            {rowCount === 0 && pageIndex === 0 ? (
              <p className="p-6 text-center text-xs fg-secondary">
                {table.name} has no rows.
              </p>
            ) : (
              <CsvPreviewTable
                header={current.page.columns.map((column) => column.name)}
                rows={current.page.rows.map((row) => row.map(cellText))}
              />
            )}
          </OverlayScrollArea>
        </div>
      )}
      <Surface variant="section" boundary="top" className="shrink-0">
        <div className="flex items-center justify-between gap-3 px-3 py-1.5 text-xs fg-secondary">
          <span className={REPLAY_BLOCK_CLASS} data-testid="sqlite-row-range">
            {current.status === 'failed'
              ? `Page ${(pageIndex + 1).toLocaleString('en-US')}`
              : rowCount === 0
                ? 'No more rows'
                : `Rows ${(first + 1).toLocaleString('en-US')}–${last.toLocaleString('en-US')}${
                    table.rowCount === null
                      ? ''
                      : ` of ${table.rowCount.toLocaleString('en-US')}`
                  }`}
          </span>
          <span className="flex items-center gap-2">
            <Button
              size="compact"
              disabled={pageIndex === 0}
              onClick={(): void => onPageChange(pageIndex - 1)}
              data-testid="sqlite-previous-page"
            >
              Previous
            </Button>
            <Button
              size="compact"
              disabled={!hasNext}
              onClick={(): void => onPageChange(pageIndex + 1)}
              data-testid="sqlite-next-page"
            >
              Next
            </Button>
          </span>
        </div>
      </Surface>
    </>
  );
}
