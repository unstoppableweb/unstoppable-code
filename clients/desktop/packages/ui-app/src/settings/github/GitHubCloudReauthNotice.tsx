'use client';

import type { JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';

export interface GitHubCloudReauthNoticeProps {
  readonly onReconnect: () => void;
  readonly busy?: boolean;
}

export function GitHubCloudReauthNotice({
  onReconnect,
  busy = false,
}: GitHubCloudReauthNoticeProps): JSX.Element {
  return (
    <Notice
      intent="attention"
      title="GitHub needs you to log in again"
      data-testid="github-cloud-reauth-notice"
      actions={
        <NoticeButton
          variant="secondary"
          data-testid="github-cloud-reauth-reconnect"
          aria-disabled={busy ? true : undefined}
          busy={busy}
          busyLabel="Connecting…"
          onClick={() => {
            if (!busy) onReconnect();
          }}
        >
          Reconnect GitHub
        </NoticeButton>
      }
    >
      Reconnect GitHub to keep using your repositories in cloud projects.
      Worktrees that are already running keep working.
    </Notice>
  );
}
