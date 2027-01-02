import type {
  CoreWorkspaceReferenceRepoStatus as WorkspaceReferenceRepoStatus,
  CoreWorkspaceReferenceRepoStatusEventsItem as WorkspaceReferenceRepoStatusEvent,
} from '@canopy/protocol/canopy-core';

export interface ReferenceRepoStatusPorts {
  readonly probe: (
    workspaceId: string,
  ) => Promise<WorkspaceReferenceRepoStatus | null>;
  readonly emit: (event: WorkspaceReferenceRepoStatusEvent) => void;
}

const STALE_THRESHOLD = 30_000;
const IMMEDIATE_TICK_DELAY = 1_000;
const GRADUAL_TICK_DELAY = 30_000;

interface TrackedWorkspaceReferenceRepo {
  workspaceId: string;
  lastCheckedAt: number;
  lastStatus: WorkspaceReferenceRepoStatus | null;
}

const tracked = new Map<string, TrackedWorkspaceReferenceRepo>();
const immediateQueue: string[] = [];
const gradualQueue: string[] = [];
let pollTimeout: ReturnType<typeof setTimeout> | null = null;
let ports: ReferenceRepoStatusPorts | null = null;
let running = false;
let checking: TrackedWorkspaceReferenceRepo | null = null;
let lastPollAt = 0;
let lastGradualPollAt = 0;

function removeFromQueue(queue: string[], workspaceId: string): void {
  let index = queue.indexOf(workspaceId);
  while (index !== -1) {
    queue.splice(index, 1);
    index = queue.indexOf(workspaceId);
  }
}

function moveToFront(queue: string[], workspaceId: string): void {
  removeFromQueue(queue, workspaceId);
  queue.unshift(workspaceId);
}

function ensureTracked(workspaceId: string): TrackedWorkspaceReferenceRepo {
  let entry = tracked.get(workspaceId);
  if (!entry) {
    entry = {
      workspaceId,
      lastCheckedAt: 0,
      lastStatus: null,
    };
    tracked.set(workspaceId, entry);
  }
  if (!gradualQueue.includes(workspaceId)) {
    gradualQueue.push(workspaceId);
  }
  return entry;
}

function sendStatusEvent(event: WorkspaceReferenceRepoStatusEvent): void {
  ports?.emit(event);
}

function statusesMatch(
  left: WorkspaceReferenceRepoStatus | null,
  right: WorkspaceReferenceRepoStatus | null,
): boolean {
  const comparableLeft = left
    ? {
        ...left,
        lastCheckedAt: '',
      }
    : null;
  const comparableRight = right
    ? {
        ...right,
        lastCheckedAt: '',
      }
    : null;
  return JSON.stringify(comparableLeft) === JSON.stringify(comparableRight);
}

async function checkWorkspace(
  owner: ReferenceRepoStatusPorts,
  entry: TrackedWorkspaceReferenceRepo,
): Promise<void> {
  checking = entry;
  const status = await owner.probe(entry.workspaceId);
  const didUpdateReferenceRepo = Boolean(status?.didAutoPull);
  const changed = !statusesMatch(entry.lastStatus, status);

  entry.lastCheckedAt = Date.now();
  entry.lastStatus = status;

  if (changed || didUpdateReferenceRepo) {
    sendStatusEvent({
      workspaceId: entry.workspaceId,
      status,
      didUpdateReferenceRepo,
    });
  }
}

function getNextImmediateWorkspaceId(): string | null {
  while (immediateQueue.length > 0) {
    const workspaceId = immediateQueue.shift();
    if (workspaceId && tracked.has(workspaceId)) {
      return workspaceId;
    }
  }
  return null;
}

function rotateGradualQueue(workspaceId: string): void {
  removeFromQueue(gradualQueue, workspaceId);
  gradualQueue.push(workspaceId);
}

function getImmediateDueAt(): number | null {
  return immediateQueue.some((workspaceId) => tracked.has(workspaceId))
    ? lastPollAt + IMMEDIATE_TICK_DELAY
    : null;
}

interface GradualPoll {
  entry: TrackedWorkspaceReferenceRepo;
  dueAt: number;
}

function getNextGradualPoll(now: number): GradualPoll | null {
  const slot = Math.max(
    now,
    lastPollAt + IMMEDIATE_TICK_DELAY,
    lastGradualPollAt + GRADUAL_TICK_DELAY,
  );
  let next: GradualPoll | null = null;
  for (const workspaceId of gradualQueue) {
    const entry = tracked.get(workspaceId);
    if (!entry) continue;
    const dueAt = entry.lastCheckedAt + STALE_THRESHOLD;
    if (dueAt <= slot) return { entry, dueAt: slot };
    if (!next || dueAt < next.dueAt) next = { entry, dueAt };
  }
  return next;
}

function getNextDueAt(): number | null {
  const immediate = getImmediateDueAt();
  const gradual = getNextGradualPoll(Date.now());
  if (!gradual) return immediate;
  return immediate === null
    ? gradual.dueAt
    : Math.min(immediate, gradual.dueAt);
}

function scheduleNext(): void {
  if (!running || checking) {
    return;
  }

  const nextDueAt = getNextDueAt();
  if (nextDueAt === null) {
    if (pollTimeout !== null) {
      clearTimeout(pollTimeout);
      pollTimeout = null;
    }
    return;
  }

  if (pollTimeout !== null) {
    clearTimeout(pollTimeout);
  }

  pollTimeout = setTimeout(
    () => {
      pollTimeout = null;
      void tick().catch((error: unknown) => {
        // eslint-disable-next-line no-console
        console.warn('workspace reference repo poller tick failed', error);
      });
    },
    Math.max(nextDueAt - Date.now(), 0),
  );
}

async function tick(): Promise<void> {
  const dispatcher = ports;
  if (!running || checking || !dispatcher) {
    return;
  }

  try {
    const now = Date.now();

    const immediateDueAt = getImmediateDueAt();
    if (immediateDueAt !== null && immediateDueAt <= now) {
      const workspaceId = getNextImmediateWorkspaceId();
      if (workspaceId) {
        const entry = tracked.get(workspaceId);
        if (entry) {
          lastPollAt = Date.now();
          await checkWorkspace(dispatcher, entry);
          return;
        }
      }
    }

    const gradual = getNextGradualPoll(now);
    if (gradual && gradual.dueAt <= now) {
      lastPollAt = now;
      lastGradualPollAt = now;
      rotateGradualQueue(gradual.entry.workspaceId);
      await checkWorkspace(dispatcher, gradual.entry);
    }
  } finally {
    checking = null;
    scheduleNext();
  }
}

export function startPolling(owner: ReferenceRepoStatusPorts): void {
  ports = owner;
  running = true;
  scheduleNext();
}

export function stopPolling(): void {
  running = false;
  ports = null;
  tracked.clear();
  immediateQueue.length = 0;
  gradualQueue.length = 0;
  lastPollAt = 0;
  lastGradualPollAt = 0;
  if (pollTimeout !== null) {
    clearTimeout(pollTimeout);
    pollTimeout = null;
  }
}

export function syncTrackedWorkspaces(
  workspaceIds: readonly string[],
  preserveWorkspaceIds: ReadonlySet<string> = new Set(),
): void {
  const nextWorkspaceIds = new Set(workspaceIds);

  for (const workspaceId of Array.from(tracked.keys())) {
    if (
      !nextWorkspaceIds.has(workspaceId) &&
      !preserveWorkspaceIds.has(workspaceId)
    ) {
      tracked.delete(workspaceId);
      removeFromQueue(immediateQueue, workspaceId);
      removeFromQueue(gradualQueue, workspaceId);
    }
  }

  for (const workspaceId of Array.from(nextWorkspaceIds)) {
    ensureTracked(workspaceId);
  }

  scheduleNext();
}

export function requestRefresh(
  workspaceId: string,
  force: boolean = false,
): void {
  const entry = ensureTracked(workspaceId);
  if (
    force ||
    (entry !== checking && Date.now() - entry.lastCheckedAt >= STALE_THRESHOLD)
  ) {
    moveToFront(immediateQueue, workspaceId);
  }
  scheduleNext();
}

export function cachedStatusEvents(): WorkspaceReferenceRepoStatusEvent[] {
  return Array.from(tracked.values())
    .filter((entry) => entry.lastCheckedAt > 0)
    .map((entry) => ({
      workspaceId: entry.workspaceId,
      status: entry.lastStatus,
      didUpdateReferenceRepo: false,
    }));
}

export function getCachedStatus(
  workspaceId: string,
): WorkspaceReferenceRepoStatus | null {
  return tracked.get(workspaceId)?.lastStatus ?? null;
}
