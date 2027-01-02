import {
  Children,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type Ref,
} from 'react';
import {
  defaultRangeExtractor,
  useVirtualizer,
  type Range,
} from '@tanstack/react-virtual';
import { FileDiff } from '../../icons/AppIcons';
import { OverlayScrollArea } from '../../primitives/OverlayScrollArea';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import {
  TRANSCRIPT_CARD_CLASS,
  TRANSCRIPT_CARD_TILE_CLASS,
} from './transcript-card';
import { TranscriptCardToggle, useTranscriptCardHover } from './TranscriptCard';

export interface TurnChangedFileRows {
  readonly count: number;
  readonly renderRow: (index: number) => ReactNode;
}

export function turnChangedFileRowsFrom(
  rows: readonly ReactNode[],
): TurnChangedFileRows {
  return { count: rows.length, renderRow: (index) => rows[index] };
}

export interface TurnFilesSummaryViewProps {
  readonly heading: string | undefined;

  readonly detail?: ReactNode;
  readonly actions?: ReactNode;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly showFiles?: boolean;
  readonly turnId?: string;
  readonly singleFile?: ReactNode;
  readonly fileIcon?: ReactNode;
  readonly changedFiles?: TurnChangedFileRows;
  readonly changedFileCount?: number;
  readonly children: ReactNode;
}

export function restoreTurnFileFocus(origin: HTMLElement): void {
  if (!origin.isConnected) return;
  const hidden = origin.closest<HTMLElement>('[hidden]');
  if (!hidden) {
    origin.focus({ preventScroll: true });
    return;
  }
  const disclosure = Array.from(
    hidden.parentElement?.querySelectorAll<HTMLButtonElement>(
      'button[aria-controls]',
    ) ?? [],
  ).find((button) => button.getAttribute('aria-controls') === hidden.id);
  disclosure?.focus({ preventScroll: true });
}

function FileList({
  children,
  label,
  inline = false,
  focusable = Children.toArray(children).length > 3,
  viewportRef,
}: {
  children: ReactNode;
  label: string;
  inline?: boolean;
  focusable?: boolean;
  viewportRef?: Ref<HTMLDivElement>;
}): JSX.Element {
  return (
    <div className={inline ? 'contents' : 'px-1'}>
      <OverlayScrollArea
        className={inline ? 'static' : undefined}
        viewportClassName={inline ? '' : 'max-h-30 overscroll-contain'}
        contentClassName={inline ? '' : 'flex flex-col py-1'}
        railClassName={inline ? 'hidden' : '-right-1'}
        edgeFadeSize={inline ? 0 : 8}
        viewportRef={viewportRef}
        viewportProps={{
          role: inline ? undefined : 'region',
          'aria-label': inline ? undefined : label,
          tabIndex: !inline && focusable ? 0 : undefined,
          'data-testid': 'turn-files-scroll',
        }}
      >
        {children}
      </OverlayScrollArea>
    </div>
  );
}

const MOUNT_ALL_ROWS_UP_TO = 100;
const ROW_HEIGHT = 32;
const INITIAL_VIEWPORT = { width: 0, height: 120 };

function VirtualRows({
  rows,
  viewport,
}: {
  rows: TurnChangedFileRows;
  viewport: HTMLDivElement | null;
}): JSX.Element {
  const focusedIndex = useRef<number | null>(null);
  const rangeExtractor = useCallback((range: Range): number[] => {
    const indexes = defaultRangeExtractor(range);
    const focused = focusedIndex.current;
    if (focused === null || focused >= range.count || indexes.includes(focused))
      return indexes;
    return [...indexes, focused].sort((a, b) => a - b);
  }, []);
  const virtualizer = useVirtualizer({
    count: rows.count,
    getScrollElement: useCallback(() => viewport, [viewport]),
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
    initialRect: INITIAL_VIEWPORT,
    rangeExtractor,
  });
  const measure = useCallback(
    (element: HTMLDivElement | null): void => {
      virtualizer.measureElement(element);
    },
    [virtualizer],
  );
  return (
    <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
      {virtualizer.getVirtualItems().map((item) => (
        <div
          key={item.key}
          data-index={item.index}
          ref={measure}
          className="absolute inset-x-0 top-0"
          style={{ transform: `translateY(${String(item.start)}px)` }}
          onFocus={() => {
            focusedIndex.current = item.index;
          }}
          onBlur={() => {
            focusedIndex.current = null;
          }}
        >
          {rows.renderRow(item.index)}
        </div>
      ))}
    </div>
  );
}

function ChangedFileList({ rows }: { rows: TurnChangedFileRows }): JSX.Element {
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  if (rows.count <= MOUNT_ALL_ROWS_UP_TO) {
    return <FileList label="Changed files">{renderAllRows(rows)}</FileList>;
  }
  return (
    <FileList label="Changed files" focusable viewportRef={setViewport}>
      <VirtualRows rows={rows} viewport={viewport} />
    </FileList>
  );
}

function renderAllRows(rows: TurnChangedFileRows | undefined): ReactNode[] {
  return Array.from({ length: rows?.count ?? 0 }, (_, index) =>
    rows?.renderRow(index),
  );
}

function SummaryFiles({
  changedFiles,
  children,
  inline,
}: {
  changedFiles: TurnChangedFileRows | undefined;
  children: ReactNode;
  inline: boolean;
}): JSX.Element {
  const hasChanges = (changedFiles?.count ?? 0) > 0;
  const hasOutputs = Children.toArray(children).length > 0;
  return (
    <>
      {changedFiles && hasChanges && <ChangedFileList rows={changedFiles} />}
      {hasOutputs && (
        <div className={hasChanges ? 'border-t' : undefined}>
          <FileList label="Saved files" inline={inline}>
            {children}
          </FileList>
        </div>
      )}
    </>
  );
}

export function TurnFilesSummaryView({
  heading,
  detail,
  actions,
  expanded,
  onToggle,
  showFiles,
  turnId,
  singleFile,
  fileIcon,
  changedFiles,
  changedFileCount,
  children,
}: TurnFilesSummaryViewProps): JSX.Element {
  const id = useId();
  const changeCount = changedFileCount ?? changedFiles?.count ?? 0;
  const singleOutput =
    !singleFile && changeCount === 0 && Children.toArray(children).length === 1;
  const canDisclose = !singleFile && !singleOutput;
  const visible = singleOutput || (!singleFile && (showFiles ?? expanded));
  const [hasOpened, setHasOpened] = useState(visible);
  const [headerHovered, setHeaderHovered] = useTranscriptCardHover();
  useEffect(() => {
    if (visible) setHasOpened(true);
  }, [visible]);
  return (
    <div
      data-testid="turn-files"
      data-turn-id={turnId}
      onPointerEnter={(event): void => {
        if (
          singleOutput &&
          event.pointerType !== 'touch' &&
          event.currentTarget.querySelector('button[aria-disabled="false"]')
        )
          setHeaderHovered(true);
      }}
      onPointerLeave={(): void => setHeaderHovered(false)}
      onPointerCancel={(): void => setHeaderHovered(false)}
      className={`@container/turn-files focus-rings-inset cursor-default select-none ${TRANSCRIPT_CARD_CLASS} ${singleOutput ? `group/turn-file relative isolate grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 pl-3 pr-1 py-3 before:pointer-events-none before:absolute before:inset-1 before:-z-10 before:rounded-lg before:content-[''] ${headerHovered ? 'before:bg-subtle' : ''}` : ''}`}
    >
      <div className={singleOutput ? 'contents' : 'p-1'}>
        <div
          onPointerEnter={(event): void => {
            if (canDisclose && event.pointerType !== 'touch')
              setHeaderHovered(true);
          }}
          onPointerLeave={(): void => {
            if (!singleOutput) setHeaderHovered(false);
          }}
          onPointerCancel={(): void => {
            if (!singleOutput) setHeaderHovered(false);
          }}
          className={
            singleOutput
              ? 'contents group/turn-file'
              : `group/turn-file relative flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg ${singleFile ? 'pr-2' : actions ? 'pr-10' : 'pr-8'} ${canDisclose && headerHovered ? 'bg-subtle' : ''}`
          }
        >
          {singleOutput && (
            <span aria-hidden="true" className={TRANSCRIPT_CARD_TILE_CLASS}>
              {fileIcon ? (
                <span className={`inline-flex ${REPLAY_BLOCK_CLASS}`}>
                  {fileIcon}
                </span>
              ) : (
                <FileDiff size="md" />
              )}
            </span>
          )}
          {singleFile ? (
            <span
              className={`flex min-w-0 flex-1 items-center gap-3 px-2 py-2 ${actions ? 'basis-full @min-[32rem]/turn-files:basis-0' : ''}`}
            >
              <span aria-hidden="true" className={TRANSCRIPT_CARD_TILE_CLASS}>
                {fileIcon ? (
                  <span className={`inline-flex ${REPLAY_BLOCK_CLASS}`}>
                    {fileIcon}
                  </span>
                ) : (
                  <FileDiff size="md" />
                )}
              </span>
              {singleFile}
            </span>
          ) : !singleOutput ? (
            <TranscriptCardToggle
              icon={<FileDiff size="md" />}
              title={<span data-turn-files-title="">{heading}</span>}
              detail={detail}
              expanded={expanded}
              onToggle={onToggle}
              bodyId={id}
              label={
                expanded ? 'Collapse changed files' : 'Expand changed files'
              }
              wrapping={Boolean(actions)}
            />
          ) : null}
          {actions && (
            <span
              className={`relative z-10 flex shrink-0 ${singleOutput ? 'col-start-3 row-start-1 ml-auto' : 'pb-2 pl-14 @max-[32rem]/turn-files:[&>*:has(>:nth-child(2))]:-ml-2.5 @min-[32rem]/turn-files:ml-auto @min-[32rem]/turn-files:pb-0 @min-[32rem]/turn-files:pl-0'}`}
            >
              {actions}
            </span>
          )}
        </div>
      </div>
      <div
        id={id}
        hidden={!visible}
        className={
          !visible
            ? 'hidden'
            : singleOutput
              ? `col-start-2 ${actions ? 'col-end-3' : 'col-end-4'} row-start-1 min-w-0`
              : 'border-t'
        }
      >
        {!singleFile && (visible || hasOpened) && (
          <SummaryFiles changedFiles={changedFiles} inline={singleOutput}>
            {children}
          </SummaryFiles>
        )}
      </div>
    </div>
  );
}
