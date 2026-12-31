import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isRendererSchemeUrl } from '@canopy/desktop-shared/lib/renderer-scheme';
import { loadChatMessageListModule } from '@/components/chat/chatMessageListChunk';
import {
  pinFailureCopy,
  sidebarFailureMeta,
} from '@/lib/sidebar-failure-toast';
import { useProjectsStore } from '@/stores/projectsStore';
import { isWebCoreScope } from '@/lib/chat-authority';
import { dismissPageLikeViewers } from '@/lib/dismissPageLikeViewers';
import { reportRendererConsoleError } from '@/lib/renderer-error-logging';
import { useGitHubStore } from '@/stores/githubStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

function workEntryName(entryId: string): string | undefined {
  const title = useStandaloneChatStore
    .getState()
    .workEntries.find((entry) => entry.id === entryId)
    ?.title.trim();
  return title === '' ? undefined : title;
}

function openFromSidebar(
  open: () => Promise<unknown>,
  failure: {
    readonly log: string;
    readonly context: Record<string, string>;
    readonly title: string;
    readonly name: () => string | undefined;
    readonly retry: () => void;
  },
): void {
  void open().catch((error: unknown) => {
    reportRendererConsoleError(failure.log, { ...failure.context, error });
    const name = failure.name();
    useGitHubStore.getState().addToast(
      name ? `“${name}” didn't load.` : "It didn't load.",
      'error',
      undefined,
      sidebarFailureMeta({
        title: failure.title,
        caught: error,
        retry: failure.retry,
      }),
    );
  });
}

export function openCoworkWorkEntryFromSidebar(
  projectId: string,
  entryId: string,
): void {
  if (isWebCoreScope(projectId)) {
    useNavigationStore.getState().navigate('chat');
  }
  openFromSidebar(
    () =>
      useStandaloneChatStore
        .getState()
        .openWorkEntryFromSidebar(projectId, entryId),
    {
      log: 'Opening the cowork task failed',
      context: { projectId, entryId },
      title: "Couldn't open the task",
      name: () => workEntryName(entryId),
      retry: () => openCoworkWorkEntryFromSidebar(projectId, entryId),
    },
  );
}

export function selectCoworkWorkspaceFromSidebar(projectId: string): void {
  openFromSidebar(
    () => useStandaloneChatStore.getState().switchChatProject(projectId),
    {
      log: 'Selecting the cowork workspace failed',
      context: { projectId },
      title: "Couldn't open the project",
      name: () =>
        useProjectsStore
          .getState()
          .projects.find((project) => project.id === projectId)
          ?.name.trim(),
      retry: () => selectCoworkWorkspaceFromSidebar(projectId),
    },
  );
}

export function openCoworkWorkEntryOnClick(
  projectId: string,
  entryId: string,
): void {
  dismissPageLikeViewers();
  if (!isRendererSchemeUrl(window.location.href)) {
    void loadChatMessageListModule().catch((error: unknown): void => {
      reportClientAppError(error);
    });
  }
  openCoworkWorkEntryFromSidebar(projectId, entryId);
}

export const setDesktopWorkEntryPinned = (
  workspaceId: string,
  entryId: string,
  pinned: boolean,
): Promise<void> =>
  useStandaloneChatStore
    .getState()
    .setWorkEntryPinned(entryId, pinned, workspaceId)
    .catch((error: unknown) => {
      const { title, message } = pinFailureCopy(
        'task',
        pinned,
        workEntryName(entryId),
      );
      useGitHubStore.getState().addToast(
        message,
        'error',
        undefined,
        sidebarFailureMeta({
          title,
          caught: error,
          retry: () => setDesktopWorkEntryPinned(workspaceId, entryId, pinned),
        }),
      );
    });
