import { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { sendToWebContents } from '../lib/web-contents-send';
import { daemonSearchIndexForwarder } from '../canopy-runtime/daemon-search-index-route';

export interface ChatSearchServiceOptions {
  daemonIndexForwarder?: ReturnType<typeof daemonSearchIndexForwarder>;
}

export function broadcastChatSearchUpdated(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      sendToWebContents(window.webContents, IPC_CHANNELS.chatSearchUpdated);
    }
  }
}

export class ChatSearchService {
  private readonly daemonIndex: ReturnType<typeof daemonSearchIndexForwarder>;

  constructor(options: ChatSearchServiceOptions = {}) {
    this.daemonIndex =
      options.daemonIndexForwarder ?? daemonSearchIndexForwarder();
  }

  indexWorktreePlans(projectId: string, worktreeId: string): void {
    this.daemonIndex('core.search.index.refresh', {
      workspaceId: projectId,
      worktreeId,
      sources: ['plan'],
    });
  }

  worktreeContainerArchived(
    projectId: string,
    containerId: string,
  ): Promise<void> {
    this.daemonIndex('core.search.index.delete', {
      workspaceId: projectId,
      worktreeId: containerId,
    });
    this.refreshArchivedContainer(projectId, containerId);
    return Promise.resolve();
  }

  worktreeContainerRestored(
    projectId: string,
    containerId: string,
    destinationId: string,
  ): Promise<void> {
    this.daemonIndex('core.search.index.delete', {
      workspaceId: projectId,
      containerId,
    });
    this.daemonIndex('core.search.index.refresh', {
      workspaceId: projectId,
      worktreeId: destinationId,
      sources: ['live', 'archive', 'plan'],
    });
    return Promise.resolve();
  }

  worktreeContainerPurged(
    projectId: string,
    containerId: string,
  ): Promise<void> {
    this.daemonIndex('core.search.index.delete', {
      workspaceId: projectId,
      containerId,
    });
    return Promise.resolve();
  }

  archivedContainerUpdated(projectId: string, containerId: string): void {
    this.refreshArchivedContainer(projectId, containerId);
  }

  private refreshArchivedContainer(
    projectId: string,
    containerId: string,
  ): void {
    this.daemonIndex('core.search.index.refresh', {
      workspaceId: projectId,
      containerId,
      sources: ['archived_container'],
    });
  }

  deleteWorktreeDocs(projectId: string, worktreeId: string): Promise<void> {
    this.daemonIndex('core.search.index.delete', {
      workspaceId: projectId,
      worktreeId,
    });
    return Promise.resolve();
  }

  deleteWorkspaceDocs(projectId: string): Promise<void> {
    this.daemonIndex('core.search.index.delete', { workspaceId: projectId });
    return Promise.resolve();
  }
}

let service: ChatSearchService | null = null;

export function getChatSearchService(): ChatSearchService {
  service ??= new ChatSearchService();
  return service;
}
