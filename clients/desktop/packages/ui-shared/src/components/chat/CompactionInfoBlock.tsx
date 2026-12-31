import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { memo, type JSX } from 'react';
import { RestoreIcon as AppCatalogRestoreIcon } from '../../icons/AppIcons';
import { TranscriptEventMarker } from './TranscriptEventRow';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';
import { Button } from '../../primitives/Button';

export function compactionHeadline(
  provider: string | undefined,
  interfaceMode: string | undefined,
): string {
  if (provider === 'codex') return 'Codex compacted this session';
  if (provider === 'claude') {
    return interfaceMode === 'claude-code'
      ? 'Claude Code compacted this session'
      : 'Claude compacted this session';
  }
  return 'Context compacted for this session';
}

export interface CompactionInfoBlockProps {
  headline: string;
  timestamp: number;
  summary?: string;
  onSearchHistory?: () => void;
  dataTestId?: string;
}

function CompactionInfoBlockComponent({
  headline,
  timestamp,
  summary,
  onSearchHistory,
  dataTestId = 'compaction-info-block',
}: CompactionInfoBlockProps): JSX.Element {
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
      <TranscriptEventMarker icon={<AppCatalogRestoreIcon size="sm" />}>
        {headline} at {localTime}
        {onSearchHistory !== undefined ? (
          <>
            {' · '}
            <Button
              type="button"
              variant="link"
              onClick={onSearchHistory}
              data-testid="compaction-info-search-history"
            >
              Search history
            </Button>
          </>
        ) : null}
      </TranscriptEventMarker>
      {summary !== undefined && summary.length > 0 ? (
        <span
          className={`${REPLAY_BLOCK_CLASS} max-w-full whitespace-pre-wrap break-words`}
        >
          {summary}
        </span>
      ) : null}
    </div>
  );
}

export const CompactionInfoBlock = memo(CompactionInfoBlockComponent);
