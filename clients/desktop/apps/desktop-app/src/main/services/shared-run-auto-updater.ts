import type { AgentAuditEntry } from '@canopy/execution-engine/types/observability';
import { getObservabilityService } from '../observability';
import { readSharedRunMetadata } from '../lib/chat-tabs-reader';
import { shareRun } from '../lib/shared-run-requests';

const RESHARE_DEBOUNCE_MS = 10_000;

const SHAREABLE_CHAT_EVENT_TYPES: ReadonlySet<AgentAuditEntry['eventType']> =
  new Set<AgentAuditEntry['eventType']>(['worktree_chat', 'standalone_chat']);

class SharedRunAutoUpdater {
  private unsubscribe: (() => void) | null = null;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private disposing = false;

  start(): void {
    if (this.unsubscribe) {
      return;
    }
    this.disposing = false;
    this.unsubscribe = getObservabilityService().subscribe((event) => {
      if (event.type !== 'entries') {
        return;
      }
      for (const entry of event.entries) {
        this.handleEntry(entry);
      }
    });
  }

  private handleEntry(entry: AgentAuditEntry): void {
    if (this.disposing) {
      return;
    }
    if (entry.status === 'running') {
      return;
    }
    if (!SHAREABLE_CHAT_EVENT_TYPES.has(entry.eventType)) {
      return;
    }
    const { projectId, worktreeId, chatId } = entry;
    if (!projectId || !worktreeId || !chatId) {
      return;
    }
    this.scheduleReshare(projectId, worktreeId, chatId);
  }

  cancelPending(projectId: string, worktreeId: string, chatId: string): void {
    const key = `${projectId}\n${worktreeId}\n${chatId}`;
    const existing = this.timers.get(key);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(key);
    }
  }

  private scheduleReshare(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): void {
    const key = `${projectId}\n${worktreeId}\n${chatId}`;
    const existing = this.timers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.timers.delete(key);
      void this.reshareIfShared(projectId, worktreeId, chatId);
    }, RESHARE_DEBOUNCE_MS);
    timer.unref?.();
    this.timers.set(key, timer);
  }

  private async reshareIfShared(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): Promise<void> {
    if (this.disposing) {
      return;
    }
    try {
      const meta = await readSharedRunMetadata(projectId, worktreeId, chatId);
      if (!meta || meta.shareScope === 'private') {
        return;
      }
      await shareRun({
        projectId,
        worktreeId,
        chatId,
        shareScope: meta.shareScope,
        preserveExistingOwner: true,
        ...(meta.teamId ? { teamId: meta.teamId } : {}),
        ...(meta.organizationId ? { organizationId: meta.organizationId } : {}),
      });
    } catch (error) {
      getObservabilityService().recordSessionDiagnostic({
        version: 1,
        timestamp: new Date().toISOString(),
        kind: 'shared_run_reshare_failed',
        sessionKey: `${projectId}/${worktreeId}/${chatId}`,
        projectId,
        worktreeId,
        chatId,
        providerType: 'unknown',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  shutdown(): void {
    this.disposing = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const timer of Array.from(this.timers.values())) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }
}

let instance: SharedRunAutoUpdater | null = null;

export function getSharedRunAutoUpdater(): SharedRunAutoUpdater {
  if (!instance) {
    instance = new SharedRunAutoUpdater();
  }
  return instance;
}
