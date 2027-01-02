import {
  createContext,
  memo,
  useContext,
  type JSX,
  type MouseEvent,
  type ReactNode,
} from 'react';
import {
  readAutoResumeMetadata,
  type AutoResumeMetadata,
} from '@canopy/protocol/remote-control/shell';
import { useChatAppName } from '../chat-look';
import { ChatCopyAction } from './ChatCopyAction';
import { getWindow } from '../../lib/window-registry';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';

const NO_AUTOMATIC_RESUMES: ReadonlySet<string> = new Set();
const AutomaticResumesContext =
  createContext<ReadonlySet<string>>(NO_AUTOMATIC_RESUMES);

export function AutomaticResumesProvider({
  ids,
  children,
}: {
  readonly ids: ReadonlySet<string>;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <AutomaticResumesContext.Provider value={ids}>
      {children}
    </AutomaticResumesContext.Provider>
  );
}

const markerTimeFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

const markerFullFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

export function formatAutoResumeTime(timestamp: number): string {
  return Number.isFinite(timestamp) && timestamp >= 0
    ? markerTimeFormatter.format(timestamp)
    : '';
}

export function autoResumeHeadline(
  autoResume: AutoResumeMetadata | undefined,
  time: string,
  appName: string | undefined,
  providerName?: string,
): string {
  const withTime = (text: string): string =>
    time ? `${text} · ${time}` : text;
  switch (autoResume?.reason) {
    case 'app_shutdown':
      return time
        ? `${appName ?? 'The app'} closed · resumed ${time}`
        : `${appName ?? 'The app'} closed · resumed`;
    case 'usage_limit':
      return withTime(
        providerName
          ? `Resumed after ${providerName} usage limit`
          : 'Resumed after a usage limit',
      );
    case 'provider_sign_in':
      return withTime('Resumed after logging in');
    case 'authentication':
      return withTime('Resumed after an account change');
    case 'auth_recovery':
      return withTime('Resumed after login recovery');
    case undefined:
      return withTime('Sent automatically');
  }
}

export function autoResumeAttribution(
  autoResume: AutoResumeMetadata | undefined,
  text: string,
  resumesAutomaticMessage = false,
): string | null {
  if (!autoResume) return null;
  if (autoResume.resendsUserMessage) {
    return resumesAutomaticMessage
      ? 'Sent automatically · re-sent an automatic message'
      : 'Sent automatically · re-sent your last message';
  }
  if (resumesAutomaticMessage) {
    return 'Sent automatically · continued an automatic message';
  }
  const nudge = text.trim();
  return nudge ? `Sent automatically: ${nudge}` : 'Sent automatically';
}

export function readMessageAutoResume(message: {
  readonly autoResume?: unknown;
  readonly parts?: unknown;
}): AutoResumeMetadata | undefined {
  const direct = readAutoResumeMetadata(message.autoResume);
  if (direct) return direct;
  if (!Array.isArray(message.parts)) return undefined;
  const parts: readonly unknown[] = message.parts;
  for (const part of parts) {
    if (
      typeof part !== 'object' ||
      part === null ||
      !('kind' in part) ||
      part.kind !== 'prompt_source' ||
      !('data' in part) ||
      typeof part.data !== 'object' ||
      part.data === null ||
      !('autoResume' in part.data)
    )
      continue;
    const value = readAutoResumeMetadata(part.data.autoResume);
    if (value) return value;
  }
  return undefined;
}

export interface AutoResumeMarkerProps {
  readonly messageId?: string;
  readonly autoResume?: AutoResumeMetadata;
  readonly timestamp: number;
  readonly text: string;
  readonly appName?: string;
  readonly providerName?: string;
  readonly outputless?: boolean;
  readonly copyText?: string;
  readonly onJumpToMessage?: (element: HTMLElement) => void;
}

export const AutoResumeMarker = memo(function AutoResumeMarker({
  messageId,
  autoResume,
  timestamp,
  text,
  appName,
  providerName,
  outputless = false,
  copyText,
  onJumpToMessage,
}: AutoResumeMarkerProps): JSX.Element {
  const contextAppName = useChatAppName();
  const automaticResumes = useContext(AutomaticResumesContext);
  const time = formatAutoResumeTime(timestamp);
  const tried =
    outputless &&
    autoResume?.reason === 'usage_limit' &&
    autoResume.resendsUserMessage;
  const triedHeadline = providerName
    ? `Tried to resume after ${providerName} usage limit`
    : 'Tried to resume after a usage limit';
  const headline = tried
    ? `${triedHeadline}${time ? ` · ${time}` : ''}`
    : autoResumeHeadline(
        autoResume,
        time,
        appName ?? contextAppName,
        providerName,
      );
  const attribution = tried
    ? 'Sent automatically · no response'
    : autoResumeAttribution(
        autoResume,
        text,
        messageId !== undefined && automaticResumes.has(messageId),
      );
  const handleJump = (event: MouseEvent<HTMLDivElement>): void => {
    if (!onJumpToMessage) return;
    const target = event.target;
    if (
      target instanceof getWindow(event.currentTarget).Element &&
      target.closest('button, a')
    )
      return;
    if (event.currentTarget.ownerDocument.getSelection()?.isCollapsed === false)
      return;
    onJumpToMessage(event.currentTarget);
  };
  return (
    <div
      role="note"
      onClick={onJumpToMessage ? handleJump : undefined}
      data-testid="auto-resume-marker"
      data-auto-resume-reason={autoResume?.reason ?? 'unknown'}
      data-auto-resume-resends={
        autoResume ? String(autoResume.resendsUserMessage) : undefined
      }
      className={`flex flex-col items-center py-2 gap-0.5 ${CHAT_META_TEXT_CLASS}`}
    >
      <div className="flex w-full min-w-0 items-center gap-2">
        <span aria-hidden="true" className="min-w-4 flex-1 border-t" />
        <span
          data-testid="auto-resume-marker-headline"
          className="min-w-0 truncate"
          title={
            Number.isFinite(timestamp) && timestamp >= 0
              ? markerFullFormatter.format(timestamp)
              : undefined
          }
        >
          {headline}
        </span>
        <span aria-hidden="true" className="min-w-4 flex-1 border-t" />
      </div>
      <div className="flex max-w-full items-center gap-1">
        {attribution != null && (
          <span
            data-testid="auto-resume-marker-attribution"
            className="max-w-full truncate"
          >
            {attribution}
          </span>
        )}
        {copyText !== undefined && (
          <ChatCopyAction text={copyText} dataTestId="auto-resume-copy" />
        )}
      </div>
    </div>
  );
});
