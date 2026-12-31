import { useEffect, useState, type JSX, type ReactNode } from 'react';
import { CometSpinner } from '../../primitives/CometSpinner';
import { HoverCardIconSlot } from '../HoverCardIconSlot';
import { CircleXIcon, QuestionMarkIcon } from '../../icons/AppIcons';
import { formatRelativeTime } from '../../lib/format-relative-time';
import { OPERATIONAL_STATUS_COLORS } from '../../lib/operational-status-colors';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { ChatTabPreviewReplyTicker } from './ChatTabPreviewReplyTicker';

export type ChatTabPreviewStatus =
  | { kind: 'working'; startedAt?: number }
  | { kind: 'waiting'; reason: 'question' | 'approval' | 'plan' }
  | { kind: 'stopped'; endedAt?: number }
  | { kind: 'failed'; endedAt?: number }
  | { kind: 'finished'; endedAt?: number }
  | { kind: 'empty' };

export interface ChatTabPreviewCardProps {
  prompt: string | null;
  replies: readonly string[];
  status: ChatTabPreviewStatus;
  toolCount: number | null;
}

const WAITING_LABELS: Record<
  Extract<ChatTabPreviewStatus, { kind: 'waiting' }>['reason'],
  string
> = {
  question: 'Question waiting',
  approval: 'Approval needed',
  plan: 'Plan waiting for review',
};

export function formatChatTabPreviewElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
    : `${minutes}:${seconds}`;
}

function formatAgo(endedAt: number, now: number): string {
  return now - endedAt < 60_000 ? 'just now' : formatRelativeTime(endedAt, now);
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return (): void => clearInterval(id);
  }, [intervalMs]);
  return now;
}

function statusGlyphAndLabel(
  status: ChatTabPreviewStatus,
  now: number,
): { glyph: ReactNode; glyphColor?: string; label: string } {
  switch (status.kind) {
    case 'working':
      return {
        glyph: (
          <CometSpinner sizePx={12} dataTestId="chat-tab-preview-spinner" />
        ),
        label:
          status.startedAt === undefined
            ? 'Working…'
            : `Working… ${formatChatTabPreviewElapsed(now - status.startedAt)}`,
      };
    case 'waiting':
      return {
        glyph: <QuestionMarkIcon size={14} />,
        glyphColor: 'fg-attention',
        label: WAITING_LABELS[status.reason],
      };
    case 'stopped':
      return {
        glyph: null,
        label:
          status.endedAt === undefined
            ? 'Stopped'
            : `Stopped ${formatAgo(status.endedAt, now)}`,
      };
    case 'failed':
      return {
        glyph: <CircleXIcon size={14} />,
        glyphColor: OPERATIONAL_STATUS_COLORS.failed.foreground,
        label:
          status.endedAt === undefined
            ? 'Failed'
            : `Failed ${formatAgo(status.endedAt, now)}`,
      };
    case 'finished':
      return {
        glyph: null,
        label:
          status.endedAt === undefined
            ? 'Finished'
            : `Finished ${formatAgo(status.endedAt, now)}`,
      };
    case 'empty':
      return { glyph: null, label: 'No messages yet' };
  }
}

export function ChatTabPreviewCard({
  prompt,
  replies,
  status,
  toolCount,
}: ChatTabPreviewCardProps): JSX.Element {
  const now = useNow(status.kind === 'working' ? 1000 : 30_000);
  const { glyph, glyphColor, label } = statusGlyphAndLabel(status, now);
  const hasPrompt = prompt !== null && prompt.length > 0;
  return (
    <div
      className={`-mx-1 flex flex-col gap-2.5 pb-2 text-xs${hasPrompt ? '' : ' pt-2'}`}
      data-testid="chat-tab-preview"
      data-status={status.kind}
    >
      {hasPrompt ? (
        <div
          className={`rounded-md bg-muted px-2 py-1 fg-primary ${REPLAY_BLOCK_CLASS}`}
          data-testid="chat-tab-preview-prompt"
        >
          <span className="block truncate-fade">{prompt}</span>
        </div>
      ) : null}
      <div className="flex flex-col gap-2.5 px-2">
        {replies.length > 0 ? (
          <ChatTabPreviewReplyTicker messages={replies} />
        ) : null}
        <div
          className="flex min-h-4.5 items-center gap-2 text-2xs fg-tertiary"
          data-testid="chat-tab-preview-status"
        >
          {glyph === null ? null : (
            <HoverCardIconSlot>
              <span className={`inline-flex ${glyphColor ?? ''}`}>{glyph}</span>
            </HoverCardIconSlot>
          )}
          <span className="tabular-nums">{label}</span>
          {status.kind === 'empty' ||
          toolCount === null ||
          toolCount <= 0 ? null : (
            <span className="ml-auto">
              {toolCount === 1 ? '1 tool' : `${toolCount} tools`}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
