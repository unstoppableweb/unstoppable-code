'use client';

import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import type { LocalMemoryNotice } from '@canopy/app-core/local-memory';
import {
  MemoryPanel,
  type MemoryPanelScope,
} from '@canopy/ui-app/local-memory';
import {
  CenteredLoadingSpinner,
  ErrorState,
  PageHeader,
} from '@canopy/ui-shared/components';
import { ToastHost } from '@/components/remote-control/notifications/ToastHost';
import { createToastStore } from '@/components/remote-control/notifications/toast-store';
import {
  createWebLocalMemoryClient,
  type WebLocalMemoryClient,
} from '@/lib/canopy-client/web-local-memory-client';
import type { WebMemoryScope } from '@/lib/memory-sync/web-explorer-contract';

export const WEB_MEMORY_PAGE_TITLE = 'Memory';
const WEB_MEMORY_PAGE_DESCRIPTION =
  'Memories your devices synced to your account.';
const SCOPES_ERROR = "Couldn't load your memory.";

function panelScope(scope: WebMemoryScope): MemoryPanelScope {
  if (scope.kind === 'user') {
    return {
      scope: { scope: 'user' },
      label: 'Everywhere',
      savedFor: 'Every project',
    };
  }
  const name = scope.label ?? 'Project';
  return {
    scope: { scope: 'workspace', workspaceId: scope.scopeId },
    label: name,
    savedFor: name,
  };
}

type ScopesState =
  | { readonly status: 'loading' }
  | { readonly status: 'error' }
  | { readonly status: 'ready'; readonly scopes: readonly MemoryPanelScope[] };

/**
 * The web Memory page (CAN-5193): the shared Memory panel over the signed-in
 * account's synced memory. The client lives as long as the page, which the
 * route keys by account, so nothing outlives a sign-out.
 */
export function WebMemoryPage({
  client: providedClient,
}: {
  readonly client?: WebLocalMemoryClient;
}): JSX.Element {
  const [client] = useState(
    () => providedClient ?? createWebLocalMemoryClient(),
  );
  const [state, setState] = useState<ScopesState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  // The page's own notification stack: saves confirm and deletes offer Undo
  // through it. Leaving the page clears its timers.
  const [toasts] = useState(createToastStore);
  useEffect((): (() => void) => (): void => toasts.reset(), [toasts]);

  // A scope synced, removed or renamed while the page is open replaces the
  // panel's scopes; the client publishes it before the refresh it causes.
  useEffect(() => {
    let current = true;
    const show = (scopes: readonly WebMemoryScope[]): void => {
      if (current)
        setState({ status: 'ready', scopes: scopes.map(panelScope) });
    };
    const stop = client.watchScopes(show);
    client.listScopes().then(show, () => {
      if (current)
        setState((state) =>
          state.status === 'ready' ? state : { status: 'error' },
        );
    });
    return (): void => {
      current = false;
      stop();
    };
  }, [client, attempt]);

  // Memory titles can be the memory's own words, so replay never records them.
  const notify = useCallback(
    (notice: LocalMemoryNotice): void => {
      toasts.add({
        type: notice.tone === 'error' ? 'error' : 'success',
        message: notice.message,
        blockMessageFromReplay: true,
        ...(notice.action === undefined
          ? {}
          : { action: { label: notice.action.label, run: notice.action.run } }),
      });
    },
    [toasts],
  );
  const scopes = useMemo(
    () => (state.status === 'ready' ? state.scopes : []),
    [state],
  );

  return (
    <main
      className="mx-auto flex h-full min-h-0 w-full max-w-3xl flex-col gap-4 px-6 pt-8"
      data-testid="remote-control-memory-page"
    >
      <PageHeader
        inset="none"
        title={WEB_MEMORY_PAGE_TITLE}
        description={WEB_MEMORY_PAGE_DESCRIPTION}
      />
      {state.status === 'loading' ? (
        <CenteredLoadingSpinner />
      ) : state.status === 'error' ? (
        <ErrorState
          message={SCOPES_ERROR}
          onRetry={() => {
            setState({ status: 'loading' });
            setAttempt((value) => value + 1);
          }}
          testId="remote-control-memory-error"
        />
      ) : (
        <div className="flex min-h-0 flex-auto flex-col pb-4">
          <MemoryPanel client={client} notify={notify} scopes={scopes} />
        </div>
      )}
      {/* Fixed-position, so it stays visible over the page and its dialogs. */}
      <ToastHost store={toasts} />
    </main>
  );
}
