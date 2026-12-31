import { memo, useEffect, useState, type JSX } from 'react';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '../../lib/replay-privacy';

export interface StatusAnnouncement {
  readonly id: number | string;
  readonly text: string;
}

export const STATUS_ANNOUNCEMENT_CLEAR_MS = 4_000;
export const STATUS_ANNOUNCEMENT_DELAY_MS = 100;
export const STATUS_ANNOUNCEMENT_DURATION_MS =
  STATUS_ANNOUNCEMENT_DELAY_MS + STATUS_ANNOUNCEMENT_CLEAR_MS;

export interface StatusAnnouncerProps {
  readonly announcement: StatusAnnouncement | null;
  readonly privacy: 'mask' | 'block';
  readonly 'data-testid'?: string;
}

export const StatusAnnouncer = memo(function StatusAnnouncer({
  announcement,
  privacy,
  'data-testid': testId,
}: StatusAnnouncerProps): JSX.Element {
  const [text, setText] = useState('');
  const id = announcement?.id;
  const nextText = announcement?.text;
  useEffect(() => {
    const reset = setTimeout(() => {
      setText('');
    }, 0);
    if (id === undefined || !nextText) {
      return (): void => {
        clearTimeout(reset);
      };
    }
    const show = setTimeout(() => {
      setText(nextText);
    }, STATUS_ANNOUNCEMENT_DELAY_MS);
    const clear = setTimeout(() => {
      setText('');
    }, STATUS_ANNOUNCEMENT_DURATION_MS);
    return (): void => {
      clearTimeout(reset);
      clearTimeout(show);
      clearTimeout(clear);
    };
  }, [id, nextText]);
  return (
    <div className="relative">
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className={`sr-only ${privacy === 'block' ? REPLAY_BLOCK_CLASS : REPLAY_MASK_CLASS}`}
        data-testid={testId}
      >
        {text}
      </div>
    </div>
  );
});
