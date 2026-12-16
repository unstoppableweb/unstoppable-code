import type { JSX } from 'react';
import { Button, Surface } from '@canopy/ui-shared/components';
import { FileTypeIcon } from '@canopy/ui-shared/icons';
import { formatDateOrEmpty } from '@/lib/format';

interface ArchivedAttachmentRowProps {
  readonly filename: string;
  readonly createdAt: string;
  readonly onOpen: () => void;
  readonly onReveal: () => void;
}

/** One retained attachment: its file icon, name, date, Open and Reveal. */
export function ArchivedAttachmentRow({
  filename,
  createdAt,
  onOpen,
  onReveal,
}: ArchivedAttachmentRowProps): JSX.Element {
  return (
    <Surface
      variant="subtle"
      corner="8"
      className="group"
      data-testid={`archived-attachment-row-${filename}`}
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <FileTypeIcon filename={filename} size="sm" className="shrink-0" />
        <span className="min-w-0 flex-1 truncate text-xs font-medium fg-primary">
          {filename}
        </span>
        <span className="shrink-0 text-2xs fg-secondary">
          {formatDateOrEmpty(createdAt)}
        </span>
        {/* Hover-revealed, and shown while focused inside. */}
        <span className="flex shrink-0 gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
          <Button
            size="compact"
            data-testid={`archived-attachment-open-${filename}`}
            onClick={onOpen}
          >
            Open
          </Button>
          <Button
            size="compact"
            data-testid={`archived-attachment-reveal-${filename}`}
            onClick={onReveal}
          >
            Reveal
          </Button>
        </span>
      </div>
    </Surface>
  );
}
