import type { ArchiveChatCapture } from '../canopy-runtime/daemon-chat-scope-route';
import type { ArchivedContainerManifest } from '@canopy/desktop-shared/types';
import {
  beginArchivedContainerCapture,
  commitArchivedContainer,
  assertArchivedContainerSourceGeneration,
  type ArchivedContainerCaptureBase,
} from './archived-containers';
import { createArchivedContainerTiming } from './archived-container-retention';
import { captureArchivedContainerProviderState } from './archived-container-provider-state';
import { scheduleArchivedContainerDiskUsage } from './archived-container-disk-usage';
import { errorKindForLog } from './error-properties';
import { logMainProcessWarn } from './main-process-logging';

export function capturedChatsManifestFields(
  capture: ArchivedContainerCaptureBase,
): Pick<
  ArchivedContainerManifest,
  'chatCount' | 'archivedChatCount' | 'projectMcpServers'
> {
  return {
    ...(capture.projectMcpServers
      ? { projectMcpServers: capture.projectMcpServers }
      : {}),
    chatCount: capture.chats.tabs.filter(
      (tab) => (tab.kind ?? 'chat') === 'chat',
    ).length,
    archivedChatCount: capture.chatArchives.archived.length,
  };
}

export async function captureWorkEntryArchivedContainer(options: {
  workspaceId: string;
  entryId: string;
  entryTitle: string;
  entryCreatedAt: string;
  retentionDays: number;
  lockAfterArchive?: boolean;
  captureChats?: ArchiveChatCapture;
}): Promise<void> {
  const capture = await beginArchivedContainerCapture(
    options.workspaceId,
    options.entryId,
    {
      allowDuringScopeDeletion: true,
      captureChats: options.captureChats,
      expectedCreatedAt: options.entryCreatedAt,
      appendToCommittedCapture: true,
    },
  );
  try {
    await captureArchivedContainerProviderState({
      projectId: options.workspaceId,
      containerId: options.entryId,
      tabs: [
        ...capture.chats.tabs,
        ...capture.chatArchives.archived.map((entry) => entry.tab),
      ],
      includeClaude: false,
      onlyPluginCodex: true,
      expectedCreatedAt: options.entryCreatedAt,
    });
    const timing = createArchivedContainerTiming(options.retentionDays);
    await assertArchivedContainerSourceGeneration(
      options.workspaceId,
      options.entryId,
      options.entryCreatedAt,
    );
    await commitArchivedContainer({
      version: 1,
      id: options.entryId,
      kind: 'work-entry',
      projectId: options.workspaceId,
      name: options.entryTitle,
      createdAt: options.entryCreatedAt,
      ...timing,
      ...(options.lockAfterArchive === true
        ? { lockedAt: timing.archivedAt }
        : {}),
      retentionDays: options.retentionDays,
      ...capturedChatsManifestFields(capture),
      executionCount: 0,
      originalEntry: {
        id: options.entryId,
        title: options.entryTitle,
        createdAt: options.entryCreatedAt,
      },
    });
    scheduleArchivedContainerDiskUsage(options.workspaceId, options.entryId);
  } catch (error) {
    const { getAppAdvisorWatcherService } =
      await import('../app-advisor/watchers');
    await getAppAdvisorWatcherService()
      .releaseLocalScopeFence(options.workspaceId, options.entryId)
      .catch((releaseError: unknown) => {
        logMainProcessWarn(
          'Could not release the watcher fence or rescan after a failed capture.',
          errorKindForLog(releaseError),
        );
      });
    throw error;
  }
}
