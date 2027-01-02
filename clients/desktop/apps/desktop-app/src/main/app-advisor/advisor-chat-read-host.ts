import type {
  CanopyCallerDescriptor,
  CoreChatTabFacts,
} from '@canopy/protocol/canopy-core';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  type AppAdvisorUiStateSnapshot,
  type ChatStateSnapshot,
  type PersistedChatMessage,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import type { AdvisorUnreadTabFields } from '@canopy/desktop-shared/lib/app-advisor-chat-reads';
import type { ReadAppAdvisorPipelineAssistantContext } from '../ipc/app-advisor';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { listAttachmentsForIpc } from '../canopy-runtime/workspace-item-attachments-dispatch';
import {
  listTextItemsForIpc,
  readTextItemForIpc,
} from '../canopy-runtime/workspace-item-notes-dispatch';
import { readCollectionIndex } from '../collections/collection-store';
import { getActiveChatIds } from '@canopy/core-runtime/node/agent/session';
import {
  locateWorkflowAssistantChat,
  parseWorkflowChatLocator,
  resolveWorkflowChatScopeForRenderer,
} from '../pipeline-editor/workflow-scope-resolution';
import {
  selectedWorkflowOwnerNow,
  selectedWorkflowSelectionRevisionNow,
} from '../pipeline-editor/workflow-scope-access';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { readChatSnapshot } from '../lib/chat-snapshot-reader';
import { readArchivedChatTabOnDaemon } from '../canopy-runtime/daemon-archived-chat-tab';
import {
  readChatWorkspaceType,
  routesChatArchiveReadToDaemon,
} from '../canopy-runtime/daemon-chat-archive-route';
import {
  isDaemonSnapshotTab,
  isChatTabFieldRead,
} from '../canopy-runtime/daemon-chat-tab-fields';
import { archivedChatSummaryFromSnapshot } from '../canopy-runtime/daemon-chat-view';
import { serializeChatProjectOperation } from '../lib/chat-project-operation-queue';
import { listWorkEntries } from '../lib/cowork-work-entries';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { validateAbsolutePath } from '../lib/validation';
import {
  listChatProjects,
  loadChatProjectClaudeMd,
} from '../ipc/chat-projects';
import { readLocalFileContent } from '../ipc/file-preview';
import { readMcpServersIndexForPresentation } from '../ipc/mcp-servers';
import {
  initStandaloneChat,
  listChats,
  loadWorkspace,
  readArchive,
} from '../ipc/standalone-chat';
import { assertWorkEntryWorkspace } from '../ipc/work-entries';
import { loadMarketplacesForPresentation } from '../plugins/plugin-service';
import { projectRuntimeEvidence } from '../project-discovery/runtime-state';
import { chatStateConstructionRefusal } from '../services/chat-state-construction-gate';
import { sidebarItemGroupsService } from '../services/sidebar-item-groups-service';
import {
  annotateSharedSkillInstalls,
  filterStoredSkillContexts,
} from '../skills/skill-install-context';
import { loadSkills } from '../skills/skill-service';
import {
  PipelineAssistantWorkflowRequiredError,
  type AdvisorChatReadHost,
  type AdvisorStoredChatTab,
  type ScopeTarget,
} from './advisor-chat-reads';

const MAX_TRANSCRIPT_PAGES = 1_000;

export async function resolvePipelineAssistantTarget(
  readContext?: ReadAppAdvisorPipelineAssistantContext,
  chatId?: string,
): Promise<ScopeTarget> {
  const owner = selectedWorkflowOwnerNow();
  if (owner === null) throw new Error('No workflow owner selected.');
  const ownerKey = serializeWorkspaceContext(owner);
  const revision = selectedWorkflowSelectionRevisionNow();
  const isCurrent = (): boolean => {
    const current = selectedWorkflowOwnerNow();
    return (
      current !== null &&
      serializeWorkspaceContext(current) === ownerKey &&
      selectedWorkflowSelectionRevisionNow() === revision
    );
  };
  if (chatId !== undefined) {
    const match = await locateWorkflowAssistantChat(owner, chatId, (): void => {
      if (!isCurrent())
        throw new Error('The workflow assistant selection changed.');
    });
    if (!match) {
      throw new PipelineAssistantWorkflowRequiredError(
        'The workflow assistant chat could not be uniquely identified.',
      );
    }
    return {
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: match.scopeId,
      isCurrent,
    };
  }
  const context = await readContext?.();
  const matchesSelection = (candidate: typeof context): boolean =>
    isCurrent() &&
    candidate !== undefined &&
    candidate.ownerKey === ownerKey &&
    (revision === null || candidate.selectionRevision === revision);
  if (context === undefined) {
    throw new PipelineAssistantWorkflowRequiredError();
  }
  if (!matchesSelection(context))
    throw new Error('The workflow assistant selection changed.');
  const locator = parseWorkflowChatLocator(context.locator);
  if (locator.kind === 'library')
    throw new PipelineAssistantWorkflowRequiredError();
  const { scopeId } = await resolveWorkflowChatScopeForRenderer({
    locator,
    expectedOwner: ownerKey,
  });
  if (
    !isCurrent() ||
    (context?.displayedScopeId !== undefined &&
      scopeId !== context.displayedScopeId)
  )
    throw new Error('The workflow assistant selection changed.');
  return {
    projectId: PIPELINE_EDITOR_PROJECT_ID,
    worktreeId: scopeId,
    isCurrent,
    ...(readContext && context
      ? {
          isRouteCurrent: () =>
            readContext().then(
              (current) =>
                matchesSelection(current) &&
                current?.routeKey === context.routeKey,
              () => false,
            ),
        }
      : {}),
  };
}

export function advisorReadCaller(
  chatId: string,
  grant: CanopyCallerDescriptor['grants'][number],
): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: `agent-action:${chatId}`,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'mcp',
    grants: [grant],
  };
}

function tabStatus(
  snapshot: ChatStateSnapshot,
  chatId: string,
): AdvisorStoredChatTab['status'] {
  const { runtimeState } = projectRuntimeEvidence(snapshot, chatId);
  return runtimeState === 'running'
    ? 'streaming'
    : runtimeState === 'error'
      ? 'error'
      : 'idle';
}

function withUnreadFields(
  tab: PersistedChatTab,
): PersistedChatTab & AdvisorUnreadTabFields {
  return {
    ...tab,
    ...(isChatTabFieldRead(tab, 'pluginSelections')
      ? {}
      : { pluginSelectionsUnread: true as const }),
    ...(isChatTabFieldRead(tab, 'staleSessionDetected')
      ? {}
      : { sessionUnread: true as const }),
  };
}

function listedPluginPresence(
  facts: CoreChatTabFacts | undefined,
): boolean | null {
  if (!facts || facts.hasPluginSelections === false) return null;
  return facts.hasPluginSelections === true;
}

export function mainAdvisorChatReadHost(options: {
  chatId: string;
  readUiState: () => Promise<AppAdvisorUiStateSnapshot | null>;
  readPipelineAssistantContext?: ReadAppAdvisorPipelineAssistantContext;
}): AdvisorChatReadHost {
  const chatCaller = advisorReadCaller(options.chatId, 'core.chat.read');
  const itemCaller = advisorReadCaller(options.chatId, 'core.workspace.read');
  return {
    readUiState: options.readUiState,
    pipelineAssistantScope: (chatId) =>
      resolvePipelineAssistantTarget(
        options.readPipelineAssistantContext,
        chatId,
      ),
    readTabs: async (projectId, worktreeId) => {
      const { canonicalResult, legacyResult: snapshot } =
        await getActiveDesktopRuntime().queryChatStateForLegacyIpc(
          {
            scope: {
              workspaceId: resolveCoworkWorkspaceId(projectId),
              worktreeId,
            },
          },
          { caller: chatCaller },
        );
      if (snapshot.recoveryError !== undefined)
        throw new Error('The chat state could not be read.');
      return {
        activeTabId: snapshot.tabsFile.activeTabId,
        tabs: snapshot.tabsFile.tabs.map((tab, index) => ({
          ...withUnreadFields(tab),
          ...(isDaemonSnapshotTab(tab) && {
            daemonSnapshot: {
              workspaceId: snapshot.projectId,
              settingsAvailable: isChatTabFieldRead(tab, 'planMode'),
              hasPluginSelections: listedPluginPresence(
                canonicalResult.tabs.items[index]?.facts,
              ),
            },
          }),
          status: tabStatus(snapshot, tab.id),
          queuedMessages: snapshot.queue
            .filter((event) => event.chatId === tab.id)
            .flatMap((event) => event.queue),
        })),
      };
    },
    readRecentMessages: async (projectId, worktreeId, chatId) =>
      (
        await getActiveDesktopRuntime().queryChatTranscriptPageForLegacyIpc(
          {
            scope: {
              workspaceId: resolveCoworkWorkspaceId(projectId),
              worktreeId,
              chatId,
            },
          },
          { caller: chatCaller },
        )
      ).legacyResult.messages,
    readMessages: async (projectId, worktreeId, chatId) => {
      const runtime = getActiveDesktopRuntime();
      const scope = {
        workspaceId: resolveCoworkWorkspaceId(projectId),
        worktreeId,
        chatId,
      };
      let page = (
        await runtime.queryChatTranscriptPageForLegacyIpc(
          { scope },
          { caller: chatCaller },
        )
      ).legacyResult;
      let messages: PersistedChatMessage[] = page.messages;
      for (
        let pages = 1;
        page.before !== undefined && pages < MAX_TRANSCRIPT_PAGES;
        pages += 1
      ) {
        const before = page.before;
        page = (
          await runtime.queryChatTranscriptPageForLegacyIpc(
            { scope, before, transcriptRevision: page.transcriptRevision },
            { caller: chatCaller },
          )
        ).legacyResult;
        if (page.before === before)
          throw new Error('Transcript pagination did not advance.');
        messages = [...page.messages, ...messages];
      }
      return messages;
    },
    readPluginInventories: async (kind) => {
      const skills = loadSkills();
      const readsMcp = kind === undefined || kind === 'mcp';
      const [annotated, marketplaces, collections, mcp] = await Promise.all([
        skills.success && skills.data
          ? annotateSharedSkillInstalls(
              await filterStoredSkillContexts(skills.data),
            )
          : Promise.resolve(undefined),
        loadMarketplacesForPresentation(),
        readCollectionIndex(),
        readsMcp
          ? readMcpServersIndexForPresentation()
          : Promise.resolve({ servers: [] }),
      ]);
      return {
        skills: annotated ? { ...skills, data: annotated } : skills,
        marketplaces,
        collections: collections.collections,
        mcp,
      };
    },
    listChatProjects: async () => (await listChatProjects()).projects,
    prepareCoworkProject: (projectId) => initStandaloneChat(projectId),
    locateCoworkChat: async (projectId, chatId) => {
      const located = await getActiveDesktopRuntime().query(
        'core.chat.locate',
        { scope: { workspaceId: assertWorkEntryWorkspace(projectId) }, chatId },
        { caller: chatCaller },
      );
      return {
        entryId: located.worktreeId,
        archivedInEntryId: located.archivedInWorktreeId,
      };
    },
    readArchivedChat: async (projectId, worktreeId, chatId) => {
      const scope = {
        projectId: resolveCoworkWorkspaceId(projectId),
        worktreeId,
      };
      if (
        await routesChatArchiveReadToDaemon(
          scope.projectId,
          worktreeId,
          readChatWorkspaceType,
        )
      )
        return withUnreadFields(
          await readArchivedChatTabOnDaemon({
            ...scope,
            chatId,
            fullTranscript: true,
          }),
        );
      throw chatStateConstructionRefusal();
    },
    readLegacyArchivedChat: async (projectId, chatId) => {
      const { snapshot } = await readArchive({ projectId, chatId });
      return snapshot ? withUnreadFields(snapshot.tab) : null;
    },
    listWorkEntryIds: async (projectId) =>
      (
        await listWorkEntries(assertWorkEntryWorkspace(projectId), {
          getActiveChatIds,
        })
      ).map((entry) => entry.id),
    listArchives: async (projectId, worktreeId) =>
      (
        await readChatSnapshot({ projectId, worktreeId }, chatCaller)
      ).archives.map(archivedChatSummaryFromSnapshot),
    listLegacyChats: async (projectId) => (await listChats(projectId)).chats,
    listSidebarGroups: (projectId) =>
      sidebarItemGroupsService.list({ workspaceLocalId: projectId }),
    listProjectArchiveIds: async (projectId) =>
      (await loadWorkspace({ projectId })).archives.map(
        (archive) => archive.chatId,
      ),
    listNotes: (projectId) =>
      listTextItemsForIpc(
        getActiveDesktopRuntime(),
        itemCaller,
        'note',
        projectId,
      ),
    readNote: (projectId, noteId) =>
      readTextItemForIpc(
        getActiveDesktopRuntime(),
        itemCaller,
        'note',
        projectId,
        noteId,
      ),
    listPrompts: (projectId) =>
      listTextItemsForIpc(
        getActiveDesktopRuntime(),
        itemCaller,
        'prompt',
        projectId,
      ),
    readPrompt: (projectId, promptId) =>
      readTextItemForIpc(
        getActiveDesktopRuntime(),
        itemCaller,
        'prompt',
        projectId,
        promptId,
      ),
    listAttachments: (projectId) =>
      listAttachmentsForIpc(
        getActiveDesktopRuntime(),
        itemCaller,
        projectId,
        COWORK_HOME_WORKTREE_ID,
      ),
    readFileContent: (absolutePath) => {
      validateAbsolutePath(absolutePath, 'absolutePath');
      return readLocalFileContent(absolutePath);
    },
    readCoworkClaudeMd: async (projectId) =>
      (
        await serializeChatProjectOperation(() =>
          loadChatProjectClaudeMd(projectId),
        )
      ).content,
  };
}
