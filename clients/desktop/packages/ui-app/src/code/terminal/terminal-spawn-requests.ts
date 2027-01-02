export type TerminalSpawnRequestMode = 'new-tab' | 'ensure';

export const TERMINAL_SPAWN_REQUEST_TTL_MS = 30_000;

export interface TerminalSpawnRequest {
  projectId: string;
  worktreeId: string;
  layoutKey?: string;
  panelId?: string;
  mode: TerminalSpawnRequestMode;
  requestedAt?: number;
}

type Listener = (request: TerminalSpawnRequest) => void;

const listeners = new Set<Listener>();
const pending: TerminalSpawnRequest[] = [];

function matchesWorktree(
  request: TerminalSpawnRequest,
  projectId: string,
  worktreeId: string,
): boolean {
  return request.projectId === projectId && request.worktreeId === worktreeId;
}

function matchesConsumer(
  request: TerminalSpawnRequest,
  projectId: string,
  worktreeId: string,
  layoutKey?: string,
  panelId?: string,
): boolean {
  return (
    matchesWorktree(request, projectId, worktreeId) &&
    (request.layoutKey === undefined || request.layoutKey === layoutKey) &&
    (request.panelId === undefined || request.panelId === panelId)
  );
}

function isExpired(request: TerminalSpawnRequest, now: number): boolean {
  return (
    request.requestedAt !== undefined &&
    now - request.requestedAt > TERMINAL_SPAWN_REQUEST_TTL_MS
  );
}

function pruneExpired(now: number): void {
  for (let index = pending.length - 1; index >= 0; index -= 1) {
    const request = pending[index];
    if (request !== undefined && isExpired(request, now)) {
      pending.splice(index, 1);
    }
  }
}

export function requestTerminalSpawn(request: TerminalSpawnRequest): void {
  pruneExpired(Date.now());
  if (request.mode === 'ensure') {
    const existing = pending.find(
      (candidate) =>
        candidate.mode === 'ensure' &&
        candidate.layoutKey === request.layoutKey &&
        candidate.panelId === request.panelId &&
        matchesWorktree(candidate, request.projectId, request.worktreeId),
    );
    if (existing !== undefined) {
      if (
        existing.requestedAt !== undefined &&
        request.requestedAt !== undefined
      ) {
        existing.requestedAt = Math.max(
          existing.requestedAt,
          request.requestedAt,
        );
      }
      return;
    }
  }
  const stamped =
    request.panelId !== undefined && request.requestedAt === undefined
      ? { ...request, requestedAt: Date.now() }
      : request;
  pending.push(stamped);
  listeners.forEach((listener) => {
    listener(stamped);
  });
}

export function subscribeTerminalSpawnRequests(listener: Listener): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function terminalSpawnRequestTargets(
  request: TerminalSpawnRequest,
  projectId: string,
  worktreeId: string,
  layoutKey?: string,
  panelId?: string,
): boolean {
  return matchesConsumer(request, projectId, worktreeId, layoutKey, panelId);
}

export function consumePendingTerminalSpawn(
  projectId: string,
  worktreeId: string,
  layoutKey?: string,
  panelId?: string,
): TerminalSpawnRequest | null {
  pruneExpired(Date.now());
  const index = pending.findIndex((request) =>
    matchesConsumer(request, projectId, worktreeId, layoutKey, panelId),
  );
  if (index === -1) {
    return null;
  }
  return pending.splice(index, 1)[0] ?? null;
}
