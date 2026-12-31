import type { JSX } from 'react';
import { DownloadIcon } from '../../icons/AppIcons';

export const CHAT_DROP_ZONE_ATTRIBUTE = 'data-chat-drop-zone';

export function ChatDropOverlay(): JSX.Element {
  return (
    <div
      data-testid="chat-drop-overlay"
      aria-hidden
      className="pointer-events-none absolute inset-0 z-40 flex flex-col items-center justify-center gap-2 bg-overlay-scrim fg-emphasis"
    >
      <DownloadIcon size="xl" />
      <span className="text-s font-medium">Drop files to attach</span>
    </div>
  );
}
