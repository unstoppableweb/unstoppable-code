import { useEffect, useRef, useState, type JSX } from 'react';
import type { ActiveComposerView } from '@/components/chat/types';
import { ChatInput } from '@/components/chat/ChatInput';
import {
  NOTICE_GALLERY_SECTIONS,
  type NoticeGalleryEntry,
} from './noticeStateGalleryData';
import { Stack, Chip, Heading, Surface } from '@canopy/ui-shared/components';

const PREVIEW_TARGET = {
  projectId: 'notice-states-preview',
  worktreeId: 'notice-states-preview',
  chatId: 'notice-states-preview',
} as const;

const PREVIEW_TAB: ActiveComposerView = {
  id: 'notice-states-preview',
  title: 'Notice preview',
  status: 'idle',
  error: null,
  hasStartedSession: false,
  shareSessionBusy: false,
  planMode: false,
  proposalMode: 'optional',
  thinkingLevel: 'high',
  modelConfig: { thinkingLevel: 'high', speed: 'standard', fastMode: false },
  providerType: 'claude',
};

const COMPOSER_ENTRIES: readonly NoticeGalleryEntry[] =
  NOTICE_GALLERY_SECTIONS.find((section) => section.id === 'composer')
    ?.entries ?? [];

export function NoticeComposerPreview({
  renderNotice,
}: {
  renderNotice: (entry: NoticeGalleryEntry) => JSX.Element;
}): JSX.Element {
  const [selectedId, setSelectedId] = useState<string | null>(
    COMPOSER_ENTRIES[0]?.id ?? null,
  );
  const selected =
    COMPOSER_ENTRIES.find((entry) => entry.id === selectedId) ?? null;
  const surfaceRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = surfaceRef.current;
    if (!el) return undefined;
    const swallow = (event: Event): void => {
      event.preventDefault();
      event.stopPropagation();
    };
    el.addEventListener('drop', swallow, true);
    el.addEventListener('paste', swallow, true);
    return (): void => {
      el.removeEventListener('drop', swallow, true);
      el.removeEventListener('paste', swallow, true);
    };
  }, []);

  return (
    <section
      className="flex flex-col gap-3"
      data-testid="notice-gallery-section-composer-preview"
    >
      <Stack gap="tight">
        <Heading className="" level={2} variant="title">
          In the composer
        </Heading>
        <p className="max-w-3xl text-xs fg-secondary">
          The shipping composer at its real width, on the chat surface. Pick a
          notice to raise it where the live stack sits, directly above the
          input. Typing and sending do nothing.
        </p>
      </Stack>

      <div
        className="flex flex-wrap gap-1.5"
        role="group"
        aria-label="Composer notices"
        data-testid="notice-preview-picker"
      >
        <Chip
          onClick={(): void => setSelectedId(null)}
          selected={selectedId === null}
          actionTestId="notice-preview-pick-none"
        >
          No notice
        </Chip>
        {COMPOSER_ENTRIES.map((entry) => (
          <Chip
            key={entry.id}
            onClick={(): void => setSelectedId(entry.id)}
            selected={entry.id === selectedId}
            actionTestId={`notice-preview-pick-${entry.id}`}
          >
            {entry.title}
          </Chip>
        ))}
      </div>

      <Surface variant="sunken" corner="8">
        <div
          className="flex flex-col justify-end min-h-155"
          ref={surfaceRef}
          data-testid="notice-preview-surface"
        >
          <ChatInput
            tab={PREVIEW_TAB}
            targetOverride={PREVIEW_TARGET}
            composerShortcutsEnabled={false}
            hidePlanMode
            hideDirectoryPicker
            disableFileTypeahead
            disableTerminalMode
            onSendMessage={(): Promise<void> => Promise.resolve()}
            {...(selected
              ? {
                  beforeComposer: (
                    <div className="pb-1.5">{renderNotice(selected)}</div>
                  ),
                }
              : {})}
          />
        </div>
      </Surface>
    </section>
  );
}
