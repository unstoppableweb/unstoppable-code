import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

export async function loadDisabledPipelineIds(): Promise<Set<string>> {
  const preferences = await window.api.loadPreferences();
  return new Set(preferences.disabledPipelineIds ?? []);
}

export async function loadDisabledPipelineIdsBestEffort(): Promise<
  Set<string>
> {
  try {
    return await loadDisabledPipelineIds();
  } catch {
    return new Set();
  }
}

export async function setPipelineDisabled(
  id: string,
  disabled: boolean,
): Promise<Set<string>> {
  const writeSequence = ++snapshotsSent;
  const write = window.api.setPipelineDisabledPreference({ id, disabled });
  writesInFlight.add(write);
  let preferences: Awaited<typeof write>;
  try {
    preferences = await write;
  } finally {
    writesInFlight.delete(write);
  }
  const committed = new Set(preferences.disabledPipelineIds ?? []);
  if (!(await showSavedSnapshot())) {
    showSnapshot(writeSequence, committed);
    retrySavedSnapshot();
  }
  return committed;
}

export async function readPipelineEnablement(): Promise<void> {
  if (!(await showSavedSnapshot())) retrySavedSnapshot();
}

const SNAPSHOT_RETRY_DELAYS_MS = [1_000, 5_000, 30_000] as const;
let snapshotRetryTimer: ReturnType<typeof setTimeout> | undefined;
let snapshotRetries = 0;

function retrySavedSnapshot(): void {
  if (snapshotRetryTimer !== undefined) return;
  const delay = SNAPSHOT_RETRY_DELAYS_MS[snapshotRetries];
  if (delay === undefined) {
    snapshotRetries = 0;
    return;
  }
  snapshotRetries += 1;
  snapshotRetryTimer = setTimeout(() => {
    snapshotRetryTimer = undefined;
    void showSavedSnapshot().then((shown) => {
      if (!shown) retrySavedSnapshot();
    });
  }, delay);
}

function settleSnapshotRetry(): void {
  if (snapshotRetryTimer !== undefined) clearTimeout(snapshotRetryTimer);
  snapshotRetryTimer = undefined;
  snapshotRetries = 0;
}

async function showSavedSnapshot(): Promise<boolean> {
  while (writesInFlight.size > 0) await Promise.allSettled([...writesInFlight]);
  const sequence = ++snapshotsSent;
  try {
    const preferences = await window.api.loadPreferences();
    if (preferences.__preferencesUnconfirmed === true) return false;
    showSnapshot(sequence, new Set(preferences.disabledPipelineIds ?? []));
    settleSnapshotRetry();
    return true;
  } catch (error: unknown) {
    reportClientAppError(error);
    return false;
  }
}

const writesInFlight = new Set<Promise<unknown>>();

function showSnapshot(sequence: number, ids: ReadonlySet<string>): void {
  if (sequence <= snapshotsShown) return;
  snapshotsShown = sequence;
  for (const listener of committedListeners) listener(ids);
}

type DisabledPipelinesListener = (ids: ReadonlySet<string>) => void;
const committedListeners = new Set<DisabledPipelinesListener>();
let snapshotsSent = 0;
let snapshotsShown = 0;

export function onPipelineEnablementCommitted(
  listener: DisabledPipelinesListener,
): () => void {
  committedListeners.add(listener);
  return (): void => {
    committedListeners.delete(listener);
  };
}
