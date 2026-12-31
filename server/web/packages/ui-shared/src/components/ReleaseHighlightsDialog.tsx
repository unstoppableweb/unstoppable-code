'use client';

import type { JSX, RefObject } from 'react';
import { useRef } from 'react';
import type { ReleaseNotesEntry } from '@canopy/protocol/release-notes';
import { Button } from '../primitives/Button';
import { DialogModal } from '../primitives/DialogModal';
import { ReleaseHighlightsList } from './ReleaseHighlightsList';

export interface ReleaseHighlightsDialogProps {
  readonly appName: string;
  readonly entry: ReleaseNotesEntry;
  readonly onClose: () => void;
  readonly fullNotesHref?: string | null;
  readonly onOpenFullNotes?: () => void | Promise<void>;
  readonly restoreFocusRef?: RefObject<HTMLElement | null>;
  readonly dataTestId?: string;
}

export function ReleaseHighlightsDialog({
  appName,
  entry,
  onClose,
  fullNotesHref,
  onOpenFullNotes,
  restoreFocusRef,
  dataTestId = 'release-highlights-dialog',
}: ReleaseHighlightsDialogProps): JSX.Element {
  const gotItRef = useRef<HTMLButtonElement | null>(null);

  const openNotes = (): void => {
    if (!onOpenFullNotes) return;
    try {
      void Promise.resolve(onOpenFullNotes()).catch((): void => undefined);
    } catch {}
  };

  let fullNotesAction: JSX.Element | null = null;
  if (onOpenFullNotes) {
    fullNotesAction = (
      <Button
        variant="secondary"
        size="lg"
        onClick={openNotes}
        data-testid="release-highlights-full-notes"
      >
        View full release notes
      </Button>
    );
  } else if (fullNotesHref) {
    fullNotesAction = (
      <Button
        href={fullNotesHref}
        target="_blank"
        rel="noopener noreferrer"
        variant="secondary"
        size="lg"
        data-testid="release-highlights-full-notes"
      >
        View full release notes
      </Button>
    );
  }

  return (
    <DialogModal
      title={`What's new in ${appName}`}
      subtitle={`Version ${entry.version}`}
      titleId="release-highlights-dialog-title"
      headerSpacing="tight"
      maxWidth="md"
      onClose={onClose}
      trapFocus
      initialFocusRef={gotItRef}
      restoreFocusRef={restoreFocusRef}
      dataTestId={dataTestId}
      scrollableBody={false}
    >
      <div
        tabIndex={0}
        role="region"
        aria-label="Release highlights"
        className="focus-ring focus-ring-inset flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain"
      >
        {entry.headline ? (
          <p
            className="text-s fg-secondary"
            data-testid="release-highlights-headline"
          >
            {entry.headline}
          </p>
        ) : null}
        <ReleaseHighlightsList
          highlights={entry.highlights}
          dataTestId="release-highlights-list"
        />
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
        {fullNotesAction}
        <Button
          ref={gotItRef}
          variant="primary"
          size="lg"
          onClick={onClose}
          data-testid="release-highlights-got-it"
        >
          Got it
        </Button>
      </div>
    </DialogModal>
  );
}
