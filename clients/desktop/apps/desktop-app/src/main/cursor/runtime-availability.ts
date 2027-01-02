import type { CursorConnectionStatus } from '@canopy/desktop-shared/types';

let lastAvailability: boolean | undefined;

let currentGeneration = 0;
let committedGeneration = 0;

export type CursorReadOutcome =
  | {
      readonly ok: true;
      readonly status: CursorConnectionStatus;
      readonly fromDaemon: boolean;
    }
  | { readonly ok: false };

const committedListeners = new Set<(outcome: CursorReadOutcome) => void>();
let lastCommittedOutcome: CursorReadOutcome | undefined;

export function onCursorReadCommitted(
  listener: (outcome: CursorReadOutcome) => void,
): () => void {
  committedListeners.add(listener);
  if (lastCommittedOutcome !== undefined) {
    try {
      listener(lastCommittedOutcome);
    } catch {}
  }
  return () => committedListeners.delete(listener);
}

function commitCursorRead(
  generation: number,
  available: boolean,
  outcome: CursorReadOutcome,
): void {
  if (generation <= committedGeneration) return;
  committedGeneration = generation;
  lastAvailability = available;
  lastCommittedOutcome = outcome;
  for (const listener of committedListeners) {
    try {
      listener(outcome);
    } catch {}
  }
}

function isAvailableStatus(status: CursorConnectionStatus): boolean {
  return status.supported && status.enabled && status.installed;
}

async function refreshCursorRuntimeStatus(options?: {
  allowPreferenceRecovery?: boolean;
  requireDaemon?: boolean;
}): Promise<CursorConnectionStatus> {
  return (await refreshCursorRuntime(options)).status;
}

function refreshCursorRuntime(options?: {
  allowPreferenceRecovery?: boolean;
  requireDaemon?: boolean;
}): Promise<{ status: CursorConnectionStatus; available: boolean }> {
  return commitCursorProbe(async () => {
    const { readCursorConnectionStatus } = await import('./runtime-status');
    return readCursorConnectionStatus(options);
  });
}

export async function commitCursorProbe(
  read: () => Promise<{
    readonly status: CursorConnectionStatus;
    readonly fromDaemon: boolean;
  }>,
): Promise<{ status: CursorConnectionStatus; available: boolean }> {
  const generation = ++currentGeneration;
  try {
    const { status, fromDaemon } = await read();
    const available = fromDaemon && isAvailableStatus(status);
    commitCursorRead(generation, available, { ok: true, status, fromDaemon });
    return { status, available };
  } catch (error) {
    commitCursorRead(generation, false, { ok: false });
    throw error;
  }
}

export async function isCursorRuntimeAvailable(options?: {
  allowPreferenceRecovery?: boolean;
}): Promise<boolean> {
  try {
    return (await refreshCursorRuntime(options)).available;
  } catch {
    return false;
  }
}

export function peekCursorRuntimeAvailability(): boolean | undefined {
  return lastAvailability;
}

export function refreshCursorRuntimeAvailability(): Promise<boolean> {
  return isCursorRuntimeAvailable();
}

export function probeCursorRuntimeStatus(options?: {
  requireDaemon?: boolean;
}): Promise<CursorConnectionStatus> {
  return refreshCursorRuntimeStatus(options);
}
