import { memo, type JSX } from 'react';
import { RestartIcon } from '../../icons/AppIcons';
import { TranscriptEventMarker } from './TranscriptEventRow';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';

export function sessionRestartHeadline(provider: string | undefined): string {
  if (provider === 'claude') return 'Claude started a new session';
  if (provider === 'codex') return 'Codex started a new session';
  return 'A new session started';
}

export interface SessionRestartNoticeProps {
  provider?: string;
  timestamp: number;
  dataTestId?: string;
}

function SessionRestartNoticeComponent({
  provider,
  timestamp,
  dataTestId = 'session-restart-notice',
}: SessionRestartNoticeProps): JSX.Element {
  const localTime = new Date(timestamp).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
  });
  return (
    <div
      data-testid={dataTestId}
      data-chat-notice=""
      className={`flex w-full flex-col gap-1 text-center ${CHAT_META_TEXT_CLASS}`}
    >
      <TranscriptEventMarker icon={<RestartIcon size="sm" />}>
        {sessionRestartHeadline(provider)} at {localTime}
        {" · earlier messages aren't remembered"}
      </TranscriptEventMarker>
    </div>
  );
}

export const SessionRestartNotice = memo(SessionRestartNoticeComponent);
