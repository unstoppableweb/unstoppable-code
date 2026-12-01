'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState, type JSX } from 'react';
import { createLedgerFeedStore } from '@canopy/app-state';
import type { LedgerFeedAudience } from '@canopy/protocol/ledger-view';
import { LedgerFeedPage } from '@canopy/ui-app/ledger';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';
import { useSidebarChrome } from '@/components/remote-control/sidebar/use-sidebar-live-source';
import { workflowRunHref } from '@/components/workflows/web-workflows-paths';
import {
  createWebLedgerFeedClient,
  WEB_LEDGER_FEED_CAPABILITIES,
} from '@/lib/canopy-client/web-ledger-feed-client';
import { FEED_PAGE_HREF } from './feed-paths';

/** The web reads the mirror only: it has no device of its own to show. */
const WEB_FEED_AUDIENCES: readonly LedgerFeedAudience[] = ['mine', 'teammates'];

const FEED_CHROME = { activeNavKey: 'feed' } as const;
const FEED_CHROME_SCOPE = { path: FEED_PAGE_HREF, descendants: false };

/** Whether the tab is on screen; the Feed looks for activity only then. */
function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(
    () =>
      typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  useEffect(() => {
    const update = (): void => {
      setVisible(document.visibilityState !== 'hidden');
    };
    document.addEventListener('visibilitychange', update);
    return (): void => document.removeEventListener('visibilitychange', update);
  }, []);
  return visible;
}

/**
 * The web Feed: the shared Feed page, read only, over the browser-session
 * mirror reads. Its store lives as long as the page and belongs to the
 * account the page was rendered for (the route keys it by account), so
 * another account's replies never land in it and nothing outlives a sign-out.
 *
 * With a workflow run (`?run=`, CAN-6422), it shows only the entries that
 * run's agents wrote; the route keys the page by run too.
 */
export function WebFeedPage({
  pipelineExecutionId,
}: {
  readonly pipelineExecutionId?: string;
} = {}): JSX.Element {
  const router = useRouter();
  const [store] = useState(() =>
    createLedgerFeedStore(
      createWebLedgerFeedClient(
        pipelineExecutionId === undefined ? {} : { pipelineExecutionId },
      ),
    ),
  );
  useEffect((): (() => void) => (): void => store.getState().reset(), [store]);
  useSidebarChrome(FEED_CHROME, FEED_CHROME_SCOPE);
  const visible = useDocumentVisible();

  return (
    <main
      className="flex h-full min-h-0 w-full flex-col pt-8"
      data-testid="remote-control-feed-page"
    >
      <LedgerFeedPage
        capabilities={WEB_LEDGER_FEED_CAPABILITIES}
        store={store}
        audiences={WEB_FEED_AUDIENCES}
        visible={visible}
        headingInset="none"
        notice={
          pipelineExecutionId === undefined ? undefined : (
            <Notice
              intent="neutral"
              data-testid="remote-control-feed-run-filter"
              actions={
                <>
                  <NoticeButton
                    data-testid="remote-control-feed-run-open"
                    onClick={(): void =>
                      router.push(workflowRunHref(pipelineExecutionId))
                    }
                  >
                    Open the run
                  </NoticeButton>
                  <NoticeButton
                    data-testid="remote-control-feed-run-clear"
                    onClick={(): void => router.push(FEED_PAGE_HREF)}
                  >
                    Show all entries
                  </NoticeButton>
                </>
              }
            >
              Showing the entries from one workflow run.
            </Notice>
          )
        }
      />
    </main>
  );
}
