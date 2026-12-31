import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { refuseForOtherProject } from '../lib/other-project-refusal';
import { isRecord } from '../lib/type-guards';

const FAMILIES =
  /^(?:work-entries|chat-project|workspace-items|sidebar-item-groups):/;

const OPEN: ReadonlySet<string> = new Set([
  IPC_CHANNELS.workEntriesList,
  IPC_CHANNELS.workEntriesCreate,
  IPC_CHANNELS.workEntriesReorder,
  IPC_CHANNELS.workEntriesResolveChat,
  IPC_CHANNELS.workEntriesListArchived,
  IPC_CHANNELS.chatProjectDelete,
  IPC_CHANNELS.chatProjectLoadClaudeMd,
  IPC_CHANNELS.chatProjectCheckFolder,
  IPC_CHANNELS.chatProjectRevealFolderLocation,
  IPC_CHANNELS.chatProjectRollbackUnstartedSend,
  IPC_CHANNELS.chatProjectTemplateBuild,
  IPC_CHANNELS.chatProjectTemplateShareGet,
  IPC_CHANNELS.chatProjectTemplatePackageAnalyze,
  IPC_CHANNELS.workspaceNotesList,
  IPC_CHANNELS.workspaceNotesRead,
  IPC_CHANNELS.workspacePromptsList,
  IPC_CHANNELS.workspacePromptsRead,
  IPC_CHANNELS.workspacePromptsReadByPath,
  IPC_CHANNELS.workspaceAttachmentsList,
  IPC_CHANNELS.workspaceAttachmentsImport,
  IPC_CHANNELS.workspaceAttachmentsDiscardDraft,
  IPC_CHANNELS.workspaceAttachmentsRollbackPromoted,
  IPC_CHANNELS.sidebarItemGroupsList,
]);

export function refuseChangeOfOtherProject(
  channel: string,
  [request]: readonly unknown[],
): void {
  if (!FAMILIES.test(channel) || OPEN.has(channel) || !isRecord(request))
    return;
  if (channel === IPC_CHANNELS.workspaceNotesSave && !request.noteId) return;
  if (channel === IPC_CHANNELS.workspacePromptsSave && !request.promptId)
    return;
  const projectId =
    request.projectId ??
    (isRecord(request.scope) ? request.scope.workspaceLocalId : undefined);
  if (typeof projectId === 'string') refuseForOtherProject(projectId);
}
