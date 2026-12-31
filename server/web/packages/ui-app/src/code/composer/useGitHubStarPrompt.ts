'use client';

import {
  isGitHubStarPromptAvailable,
  useOptionalCanopyClient,
  type GitHubStarPromptStore,
} from '@canopy/app-state';
import type { CanopyClient } from '@canopy/app-core';
import { useComposerTipClaim } from '@canopy/ui-shared/components';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

export const GITHUB_STAR_PROMPT_DONE_MS = 2000;

export interface UseGitHubStarPromptOptions {
  store: GitHubStarPromptStore | null;
  repository: { readonly url: string } | null;
  starLogin: string | null;
  active: boolean;
  turnActive: boolean;
  onShown?: () => void;
  onStarred?: () => void;
  onOpened?: (detail: { fallback: boolean }) => void;
  onDismissed?: () => void;
  focusComposer?: () => void;
}

export interface GitHubStarPromptOffer {
  visible: boolean;
  pending: boolean;
  done: 'starred' | null;
  starsInApp: boolean;
  accept: () => Promise<void>;
  dismiss: () => void;
}

const NO_STORE_SUBSCRIPTION = (): (() => void) => () => undefined;

async function starInApp(host: CanopyClient): Promise<boolean> {
  try {
    return (await host.command('sourceRepository.star', {})).starred;
  } catch {
    return false;
  }
}

function openRepository(host: CanopyClient | null, url: string): void {
  if (host?.openExternalUrl) host.openExternalUrl(url);
  else window.open(url, '_blank', 'noopener,noreferrer');
}

export function useGitHubStarPrompt({
  store,
  repository,
  starLogin,
  active,
  turnActive,
  onShown,
  onStarred,
  onOpened,
  onDismissed,
  focusComposer,
}: UseGitHubStarPromptOptions): GitHubStarPromptOffer {
  const client = useOptionalCanopyClient();
  const starsInApp =
    client?.capabilities.sourceRepositoryStar === true && starLogin !== null;

  const subscribe = useCallback(
    (listener: () => void): (() => void) =>
      store === null ? (): void => undefined : store.subscribe(listener),
    [store],
  );
  const available = useSyncExternalStore(
    store === null ? NO_STORE_SUBSCRIPTION : subscribe,
    () => store !== null && isGitHubStarPromptAvailable(store.getState()),
    () => false,
  );

  const [pending, setPending] = useState(false);
  const [done, setDone] = useState<'starred' | null>(null);
  const wantsToShow =
    (available && repository !== null && active && !turnActive) ||
    pending ||
    done === 'starred';
  const { visible: claimed, isVisible } = useComposerTipClaim(
    'github-star',
    wantsToShow,
  );
  const visible = claimed && done === null;

  const latest = useRef({ client, store, repository, starsInApp, pending });
  latest.current = { client, store, repository, starsInApp, pending };
  const callbacks = useRef({
    onShown,
    onStarred,
    onOpened,
    onDismissed,
    focusComposer,
  });
  callbacks.current = {
    onShown,
    onStarred,
    onOpened,
    onDismissed,
    focusComposer,
  };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  const presented = useRef(false);
  useEffect(() => {
    if (!visible || !isVisible() || presented.current || store === null) return;
    presented.current = true;
    void store
      .getState()
      .markShown()
      .then((wrote) => {
        if (wrote) callbacks.current.onShown?.();
      });
  }, [visible, isVisible, store]);

  useEffect(() => {
    if (done === null) return undefined;
    const timer = setTimeout(() => setDone(null), GITHUB_STAR_PROMPT_DONE_MS);
    return (): void => clearTimeout(timer);
  }, [done]);

  const accept = useCallback(async () => {
    const {
      client: host,
      store: scope,
      repository: target,
      starsInApp: inApp,
      pending: busy,
    } = latest.current;
    if (!visible || busy || !isVisible() || scope === null || target === null)
      return;
    latest.current.pending = true;
    setPending(true);
    const starred = inApp && host !== null && (await starInApp(host));
    if (!starred) openRepository(host, target.url);
    latest.current.pending = false;
    if (mounted.current) {
      setPending(false);
      if (starred) setDone('starred');
    }
    void scope.getState().markStarred();
    if (starred) callbacks.current.onStarred?.();
    else callbacks.current.onOpened?.({ fallback: inApp });
    if (mounted.current) callbacks.current.focusComposer?.();
  }, [visible, isVisible]);

  const dismiss = useCallback(() => {
    const { store: scope, pending: busy } = latest.current;
    if (!visible || busy || !isVisible() || scope === null) return;
    void scope.getState().markDismissed();
    callbacks.current.onDismissed?.();
    callbacks.current.focusComposer?.();
  }, [visible, isVisible]);

  return { visible, pending, done, starsInApp, accept, dismiss };
}
