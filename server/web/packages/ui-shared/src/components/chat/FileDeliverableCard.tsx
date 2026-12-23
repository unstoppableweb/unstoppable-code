import { memo, useId, type JSX } from 'react';
import { DownloadIcon, FileTypeIcon } from '../../icons';
import { ControlButton, Button } from '../../primitives/Button';
import { Surface } from '../../primitives/Surface';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';

export interface FileDeliverableCardProps {
  readonly filename: string;
  readonly sizeBytes?: number;
  readonly description?: string;
  readonly pathLabel?: string;
  readonly status?: string;
  readonly busy?: boolean;
  readonly onDownload?: () => void;
  readonly onOpen?: () => void;
}

function formatFileSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${String(sizeBytes)} B`;
  const units = ['KB', 'MB', 'GB'] as const;
  let value = sizeBytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

function fileType(filename: string): string {
  const extension = filename.split('.').pop()?.toLowerCase();
  switch (extension) {
    case 'md':
    case 'markdown':
      return 'Markdown document';
    case 'pdf':
      return 'PDF document';
    case 'docx':
    case 'doc':
      return 'Word document';
    case 'xlsx':
    case 'xls':
      return 'Spreadsheet';
    case 'csv':
      return 'CSV spreadsheet';
    case 'pptx':
    case 'ppt':
      return 'Presentation';
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'webp':
    case 'gif':
    case 'svg':
      return 'Image';
    case 'html':
      return 'Web page';
    default:
      return extension && filename.includes('.')
        ? `${extension.toUpperCase()} file`
        : 'File';
  }
}

/** Display-only durable-file card; hosts provide all interactions. */
export const FileDeliverableCard = memo(function FileDeliverableCard({
  filename,
  sizeBytes,
  description,
  pathLabel,
  status,
  busy = false,
  onDownload,
  onOpen,
}: FileDeliverableCardProps): JSX.Element {
  // Session replay records attributes, so the name and description live
  // only in blocked text and the controls name them through
  // aria-describedby.
  const nameId = useId();
  const descriptionId = useId();
  const details = (
    <>
      {/* The type comes from the name, so it is blocked with it. */}
      <FileTypeIcon
        filename={filename}
        size="xl"
        className={REPLAY_BLOCK_CLASS}
      />
      <span className="min-w-0 flex-1">
        <span
          id={nameId}
          // `relative` keeps it above the card's press area, so hovering a cut
          // name still shows all of it.
          className={`${REPLAY_BLOCK_CLASS} relative block truncate text-xs font-medium fg-primary`}
          title={pathLabel ?? filename}
        >
          {filename}
        </span>
        <span
          id={descriptionId}
          className={`${REPLAY_BLOCK_CLASS} block truncate text-2xs fg-secondary`}
        >
          {description ?? fileType(filename)}
          {sizeBytes !== undefined ? ` · ${formatFileSize(sizeBytes)}` : ''}
        </span>
        {status && (
          <span className="block text-2xs fg-secondary" role="status">
            {status}
          </span>
        )}
      </span>
      {onOpen && <span className="text-2xs fg-secondary">Open</span>}
    </>
  );
  return (
    <Surface
      variant="base"
      interactive={onOpen !== undefined}
      className="relative min-w-0"
      data-testid="file-deliverable-card"
    >
      <div className="flex min-w-0 items-center gap-3 p-4">
        {onOpen ? (
          <ControlButton
            type="button"
            onClick={busy ? undefined : onOpen}
            aria-label="Open file"
            aria-describedby={`${nameId} ${descriptionId}`}
            aria-busy={busy}
            aria-disabled={busy}
            presentation="card-open"
            appearance={{ content: 'fill', corner: 'card' }}
          >
            <span className="flex min-w-0 items-center gap-3">{details}</span>
          </ControlButton>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {details}
          </div>
        )}
        {onDownload && (
          <span className="relative z-10 flex shrink-0">
            <Button
              variant="secondary"
              size="compact"
              onClick={onDownload}
              aria-label="Download file"
              aria-describedby={nameId}
            >
              <DownloadIcon size="sm" aria-hidden="true" />
              Download
            </Button>
          </span>
        )}
      </div>
    </Surface>
  );
});
