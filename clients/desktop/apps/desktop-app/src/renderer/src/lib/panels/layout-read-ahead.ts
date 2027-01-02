import type {
  LoadWorktreeModeResponse,
  LoadWorktreePanelLayoutResponse,
} from '@canopy/desktop-shared/types';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';
import { whenExperimentalFeaturesHydrated } from '@/stores/experimentalFeaturesStore';

const MAX_AGE_MS = 2000;
const ENTRY_LIMIT = 16;

interface ReadAheadEntry {
  readonly startedAt: number;
  readonly settled: Promise<void>;
  mode?: LoadWorktreeModeResponse;
  layout?: LoadWorktreePanelLayoutResponse;
}

const entries = new Map<string, ReadAheadEntry>();

function freshEntry(
  worktreeKey: string,
  maxAgeMs: number,
): ReadAheadEntry | undefined {
  const entry = entries.get(worktreeKey);
  if (entry === undefined) return undefined;
  if (performance.now() - entry.startedAt < maxAgeMs) return entry;
  if (maxAgeMs >= MAX_AGE_MS) entries.delete(worktreeKey);
  return undefined;
}

export function readWorktreeLayoutAhead(
  worktreeKey: string,
  reuseWithinMs: number,
): Promise<void> {
  const separator = worktreeKey.indexOf('/');
  const scope = {
    projectId: worktreeKey.slice(0, separator),
    worktreeId: worktreeKey.slice(separator + 1),
  };
  if (
    separator < 0 ||
    isWebCoreScope(scope.projectId) ||
    isPairedComputerId(scope.projectId)
  ) {
    return Promise.resolve();
  }
  const kept = freshEntry(worktreeKey, Math.min(reuseWithinMs, MAX_AGE_MS));
  if (kept !== undefined) return kept.settled;

  const modeRead = whenExperimentalFeaturesHydrated().then(() =>
    window.api.panelLayout.loadWorktreeMode(scope),
  );
  const layoutRead = Promise.resolve().then(() =>
    window.api.panelLayout.loadWorktreeLayout(scope),
  );
  const drop = (): void => {
    if (entries.get(worktreeKey) === entry) entries.delete(worktreeKey);
  };
  const entry: ReadAheadEntry = {
    startedAt: performance.now(),
    settled: Promise.all([
      modeRead.then((response): void => {
        entry.mode = response;
      }, drop),
      layoutRead.then((response): void => {
        entry.layout = response;
      }, drop),
    ]).then((): void => undefined),
  };
  entries.delete(worktreeKey);
  entries.set(worktreeKey, entry);
  if (entries.size > ENTRY_LIMIT) {
    for (const oldest of entries.keys()) {
      entries.delete(oldest);
      break;
    }
  }
  return entry.settled;
}

export function worktreeLayoutReadAheadSettled(
  worktreeKey: string,
): Promise<void> | undefined {
  return freshEntry(worktreeKey, MAX_AGE_MS)?.settled;
}

export function worktreeModeReadAhead(
  worktreeKey: string,
): LoadWorktreeModeResponse | undefined {
  return freshEntry(worktreeKey, MAX_AGE_MS)?.mode;
}

export function savedWorktreeLayoutReadAhead(
  worktreeKey: string,
): LoadWorktreePanelLayoutResponse | undefined {
  return freshEntry(worktreeKey, MAX_AGE_MS)?.layout;
}

export function dropWorktreeLayoutReadAhead(worktreeKey: string): void {
  entries.delete(worktreeKey);
}
