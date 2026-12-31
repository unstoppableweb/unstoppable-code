import type { JSX } from 'react';
import { PlanModeIcon } from '../icons';
import { REPLAY_BLOCK_CLASS, REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { ModelProviderIcon } from '../icons/ModelProviderIcon';
import { HoverCard } from '../primitives/HoverCard';
import { Stack } from '../primitives/Stack';
import { EmptyStateText } from '../primitives/StatusBlocks';

export type ChatPreviewProviderType =
  | 'claude'
  | 'codex'
  | 'ollama'
  | 'cursor'
  | 'copilot'
  | 'antigravity'
  | 'opencode';

export interface ChatPreviewRow {
  chatId: string;
  title: string;
  providerType: ChatPreviewProviderType | undefined;
  preview: string | undefined;
  scheduledAt?: string;
  scheduleLabel?: string;
  isPlan?: boolean;
  markedUnread?: boolean;
}

export const CHAT_PREVIEW_MARKED_UNREAD_COPY = 'Marked as unread';

export interface ChatPreviewPopoverProps {
  anchorRect: DOMRect;
  rows: ChatPreviewRow[];
  heading: string;
  id?: string;
}

export const BADGE_HOVER_CARD_SURFACE = {
  elevation: 'menu',
  surfacePadding: 'card',
} as const;

function formatScheduledDateTime(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return date.toLocaleString();
}

export function ChatPreviewPopover({
  anchorRect,
  rows,
  heading,
  id,
}: ChatPreviewPopoverProps): JSX.Element | null {
  return (
    <HoverCard
      open
      anchorRect={anchorRect}
      id={id}
      role="tooltip"
      {...BADGE_HOVER_CARD_SURFACE}
      surfaceClassName="min-w-50 max-w-75"
      content={
        <Stack gap="tight">
          <div className="text-3xs font-semibold fg-secondary">{heading}</div>
          {rows.length === 0 ? (
            <div className="text-xs fg-secondary">No chat details</div>
          ) : (
            <div className="flex flex-col gap-1.5">
              {rows.map((row) => (
                <div key={row.chatId} className="min-w-0">
                  <div className="flex items-center gap-1.5 text-xs">
                    <span className="inline-flex shrink-0 items-center">
                      {row.isPlan ? (
                        <PlanModeIcon size="sm" className="fg-secondary" />
                      ) : (
                        <ModelProviderIcon
                          provider={row.providerType ?? 'claude'}
                          size="xs"
                          tone="secondary"
                        />
                      )}
                    </span>
                    <span
                      className={`${REPLAY_MASK_CLASS} truncate font-medium fg-primary`}
                    >
                      {row.title}
                    </span>
                  </div>
                  <div
                    className={`${REPLAY_BLOCK_CLASS} truncate pl-4.5 text-3xs fg-secondary`}
                  >
                    {row.markedUnread
                      ? CHAT_PREVIEW_MARKED_UNREAD_COPY
                      : (row.preview ?? (
                          <EmptyStateText
                            title="No response yet"
                            tone="inherit"
                          />
                        ))}
                  </div>
                  {row.scheduleLabel ? (
                    <div className="truncate pl-4.5 text-3xs fg-secondary">
                      {row.scheduleLabel}
                    </div>
                  ) : (
                    row.scheduledAt && (
                      <div className="truncate pl-4.5 text-3xs fg-secondary">
                        Scheduled for {formatScheduledDateTime(row.scheduledAt)}
                      </div>
                    )
                  )}
                </div>
              ))}
            </div>
          )}
        </Stack>
      }
    />
  );
}
