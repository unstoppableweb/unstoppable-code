import { useFileTabUiStore } from '@/stores/fileTabUiStore';
import type {
  ChangedFileInfo,
  FileDiffSource,
  TurnDiffData,
} from '@canopy/desktop-shared/types';
import type { FileDiffContext } from '@canopy/desktop-shared/types/code-review';
import { useChatStore } from '@/stores/chatStore';
import {
  activityFailurePlace,
  chatFailurePlace,
  failureDetails,
  raiseActionFailure,
} from '@/stores/actionFailureStore';
import {
  requestFilePanelPlacementAsSibling,
  requestFilePanelPlacementBesideChat,
} from './chat-panel-sync';

export async function openFileInDiff(
  scope: { projectId: string; worktreeId: string },
  file: ChangedFileInfo,
  source: FileDiffSource = 'combined',
  origin?: { fileTabId?: string; chatTabId?: string },
  turnDiff?: TurnDiffData,
): Promise<string | null> {
  try {
    const root = await window.api.getWorktreePath({
      ...scope,
      repoId: file.repoId,
    });
    const absolutePath = `${root.replace(/\\/g, '/').replace(/\/+$/, '')}/${file.path}`;
    const state = useChatStore.getState();
    const comparablePath = (value: string): string => {
      const normalized = value.replace(/\\/g, '/');
      return /^[a-z]:\//i.test(normalized) || normalized.startsWith('//')
        ? normalized.toLowerCase()
        : normalized;
    };
    const existingPath = state.worktreeChats?.[
      `${scope.projectId}/${scope.worktreeId}`
    ]?.tabs.find(
      (tab) =>
        tab.kind === 'file' &&
        tab.filePath &&
        comparablePath(tab.filePath) === comparablePath(absolutePath),
    )?.filePath;
    const tabId = state.openFileTab(
      {
        absolutePath: existingPath ?? absolutePath,
        filename: file.path.split(/[\\/]/).pop() ?? file.path,
      },
      scope,
    );
    if (!tabId) return null;
    if (!existingPath)
      useFileTabUiStore.getState().initializeFileTreeMode(tabId, 'diff');
    const tree =
      turnDiff?.treeRefs?.length === 1
        ? turnDiff.treeRefs[0]
        : turnDiff?.treeRefs?.find((ref) => ref.repoId === file.repoId);
    const context: FileDiffContext = {
      path: file.path,
      ...(file.repoId ? { repoId: file.repoId } : {}),
      ...(file.previousPath ? { previousPath: file.previousPath } : {}),
      source: tree ? 'turn' : source,
      ...(tree
        ? { startTree: tree.startTree, endTree: tree.endTree, turnDiff }
        : {}),
    };
    state.setFileTabViewMode(tabId, 'diff', scope, context);
    if (origin?.fileTabId)
      requestFilePanelPlacementAsSibling(tabId, origin.fileTabId);
    else if (origin?.chatTabId)
      requestFilePanelPlacementBesideChat(tabId, origin.chatTabId);
    return tabId;
  } catch (error) {
    raiseActionFailure(
      origin?.chatTabId === undefined
        ? activityFailurePlace(scope)
        : chatFailurePlace({ ...scope, chatId: origin.chatTabId }),
      {
        source: 'file-changes-open',
        message: `Couldn't open the changes in ${file.path.split(/[\\/]/).pop() ?? file.path}.`,
        ...failureDetails(error),
        retry: () => openFileInDiff(scope, file, source, origin, turnDiff),
      },
    );
    return null;
  }
}
