import { useState, type JSX } from 'react';
import {
  FILE_WATCH_UNAVAILABLE_TITLE,
  fileExplorerWatchText,
  type FileWatchUnavailableReason,
} from '@canopy/desktop-shared/lib/file-watch-unavailable';
import { Notice, NoticeButton, Surface } from '@canopy/ui-shared/components';
import { restartFileTreeWatch } from '@/lib/file-tree-watch';

export function FileTreeWatchNotice({
  projectId,
  worktreeId,
  reason,
  onResumed,
}: {
  projectId: string;
  worktreeId: string;
  reason: FileWatchUnavailableReason;
  onResumed: () => void;
}): JSX.Element {
  const [retrying, setRetrying] = useState(false);
  const { message, detail } = fileExplorerWatchText(reason);
  const tryAgain = (): void => {
    setRetrying(true);
    void restartFileTreeWatch(projectId, worktreeId)
      .then(onResumed, () => undefined)
      .finally(() => setRetrying(false));
  };
  return (
    <Surface variant="section" boundary="bottom">
      <div className="px-3 py-1.5">
        <Notice
          intent="attention"
          title={FILE_WATCH_UNAVAILABLE_TITLE}
          detail={detail}
          data-testid="files-tree-watch-notice"
          {...(reason === 'refused' && {
            actions: (
              <NoticeButton
                onClick={tryAgain}
                busy={retrying}
                busyLabel="Trying again…"
                data-testid="files-tree-watch-try-again"
              >
                Try again
              </NoticeButton>
            ),
          })}
        >
          {message}
        </Notice>
      </div>
    </Surface>
  );
}
