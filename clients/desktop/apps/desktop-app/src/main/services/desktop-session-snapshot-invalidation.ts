import { foregroundTurnUserMessageId } from '@canopy/agent-transcript/turn';
import { recordStaleWork } from '@canopy/desktop-shared/node/work-counters';
import type { ChatTurnStateChange } from './chat-turn-state-handoff';

const INVALIDATION_DELAY_MS = 50;

const STALE_REQUEST_KEYS = {
  'structural.workspace-persistence.worktrees':
    'request.structural.workspace-persistence.worktrees',
  'structural.workspace-metadata': 'request.structural.workspace-metadata',
  'structural.workspace-deletion': 'request.structural.workspace-deletion',
  'structural.worktree-service': 'request.structural.worktree-service',
  'structural.work-entry-archive': 'request.structural.work-entry-archive',
  'structural.work-entry-delete': 'request.structural.work-entry-delete',
  'structural.cowork-workspace': 'request.structural.cowork-workspace',
  'structural.cowork-workspace-records':
    'request.structural.cowork-workspace-records',
  'structural.sidebar-items': 'request.structural.sidebar-items',
  'structural.w5-commit-event': 'request.structural.w5-commit-event',
  'structural.w5-recovery': 'request.structural.w5-recovery',
  'structural.background-service': 'request.structural.background-service',
  'structural.pr-merge-progress': 'request.structural.pr-merge-progress',
  'structural.project-avatar': 'request.structural.project-avatar',
  'structural.project-repository-identity':
    'request.structural.project-repository-identity',
  'structural.space-notification-policy':
    'request.structural.space-notification-policy',
  'chat.session-activity': 'request.chat.session-activity',
  'chat.running-turn': 'request.chat.running-turn',
  'chat.input-delivery': 'request.chat.input-delivery',
  'chat.plan-revision-ready': 'request.chat.plan-revision-ready',
  'chat.plan-review': 'request.chat.plan-review',
  'pipeline.lifecycle': 'request.pipeline.lifecycle',
  'runtime-status.session-refresh': 'request.runtime-status.session-refresh',
  'runtime-status.chat-badges': 'request.runtime-status.chat-badges',
  'delegation.activity': 'request.delegation.activity',
  'standalone-chat.tab-summary': 'request.standalone-chat.tab-summary',
  'standalone-chat.work-entry-summary':
    'request.standalone-chat.work-entry-summary',
  'standalone-chat.workspace-summaries':
    'request.standalone-chat.workspace-summaries',
  'standalone-chat.removals': 'request.standalone-chat.removals',
  'standalone-chat.queue': 'request.standalone-chat.queue',
  'standalone-chat.summary-entity': 'request.standalone-chat.summary-entity',
  'split-pr.set': 'request.split-pr.set',
  'split-pr.clear': 'request.split-pr.clear',
  'archived-containers': 'request.archived-containers',
  'sidebar-item-groups': 'request.sidebar-item-groups',
  'org-project': 'request.org-project',
  'daemon.retry': 'request.daemon.retry',
  'renderer.invalidate': 'request.renderer.invalidate',
  'worktree-setup.begin': 'request.worktree-setup.begin',
  'worktree-setup.end': 'request.worktree-setup.end',
  'provider-setup.facts': 'request.provider-setup.facts',
  'model-catalog.codex-persistent': 'request.model-catalog.codex-persistent',
  'model-registry.updated': 'request.model-registry.updated',
} as const;

export type StaleSignalSource = keyof typeof STALE_REQUEST_KEYS;

export type StructuralStaleSource = Extract<
  StaleSignalSource,
  `structural.${string}`
>;

const staleListeners = new Set<() => void>();
let staleTimer: ReturnType<typeof setTimeout> | null = null;

let retryScheduled = false;

export function cancelDesktopSessionSnapshotRetry(): void {
  if (retryScheduled && staleTimer !== null) {
    clearTimeout(staleTimer);
    staleTimer = null;
  }
  retryScheduled = false;
}

export function requestDesktopSessionSnapshotInvalidation(
  source: StaleSignalSource,
  delayMs = INVALIDATION_DELAY_MS,
): void {
  recordStaleWork(STALE_REQUEST_KEYS[source]);
  if (source !== 'daemon.retry') cancelDesktopSessionSnapshotRetry();
  if (staleTimer !== null) {
    return;
  }
  retryScheduled = source === 'daemon.retry';
  staleTimer = setTimeout((): void => {
    retryScheduled = false;
    staleTimer = null;
    recordStaleWork('broadcast');
    staleListeners.forEach((listener): void => {
      listener();
    });
  }, delayMs);
}

export function scheduleDesktopSessionSnapshotInvalidation(): void {
  requestDesktopSessionSnapshotInvalidation('sidebar-item-groups');
}

export function subscribeDesktopSessionSnapshotInvalidation(
  listener: () => void,
): () => void {
  staleListeners.add(listener);
  return (): void => {
    staleListeners.delete(listener);
  };
}

export function cancelDesktopSessionSnapshotInvalidation(): void {
  if (staleTimer !== null) {
    clearTimeout(staleTimer);
    staleTimer = null;
  }
  retryScheduled = false;
  staleListeners.clear();
}

export function staleSnapshotOnRunningTurnChange(chatState: {
  onTurnStateChange(
    listener: (change: ChatTurnStateChange) => void,
  ): () => void;
}): () => void {
  const running = new Map<string, string>();
  return chatState.onTurnStateChange(({ scope, state }) => {
    const key = `${scope.projectId}/${scope.worktreeId}/${scope.chatId}`;
    const turnId = foregroundTurnUserMessageId(state);
    if (running.get(key) === turnId) return;
    if (turnId === undefined) running.delete(key);
    else running.set(key, turnId);
    requestDesktopSessionSnapshotInvalidation('chat.running-turn');
  });
}
