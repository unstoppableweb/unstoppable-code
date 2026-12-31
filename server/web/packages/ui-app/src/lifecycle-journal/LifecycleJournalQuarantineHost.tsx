import { useEffect, useRef, useSyncExternalStore, type JSX } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import { useLifecycleJournalQuarantineRequest } from '@canopy/app-state';
import type * as ReviewModule from './LifecycleJournalQuarantineReview';

export { LIFECYCLE_JOURNAL_QUARANTINE_TEST_ID } from './test-ids';

type LoadedReview = typeof ReviewModule;

let loadedReview: LoadedReview | null = null;
let pendingLoad: Promise<LoadedReview> | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

function getSnapshot(): LoadedReview | null {
  return loadedReview;
}

function loadReview(): Promise<LoadedReview> {
  pendingLoad ??= import('./LifecycleJournalQuarantineReview').then(
    (module) => {
      loadedReview = module;
      for (const listener of Array.from(listeners)) listener();
      return module;
    },
    (error: unknown) => {
      pendingLoad = null;
      throw error;
    },
  );
  return pendingLoad;
}

export function LifecycleJournalQuarantineHost({
  client,
}: {
  client: CanopyClient;
}): JSX.Element | null {
  const supported = client.capabilities.lifecycleJournalQuarantine === true;
  const request = useLifecycleJournalQuarantineRequest();
  const answered = useRef(request);
  const loaded = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    if (request === answered.current) return;
    answered.current = request;
    if (!supported) return;
    loadReview().then(
      (review) => review.openLifecycleJournalQuarantineReview(client),
      () => undefined,
    );
  }, [client, request, supported]);
  if (!loaded) return null;
  const { LifecycleJournalQuarantineReview } = loaded;
  return (
    <LifecycleJournalQuarantineReview client={client} supported={supported} />
  );
}
