import { sidebarFailureMeta } from '@/lib/sidebar-failure-toast';
import { isOrgDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';
import { dismissPageLikeViewers } from '@/lib/dismissPageLikeViewers';
import { useGitHubStore } from '@/stores/githubStore';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

export function openNewCoworkTaskFromSidebar(
  projectId: string,
  options: { pending?: boolean; sidebarItemGroupId?: string } = {},
): void {
  dismissPageLikeViewers();
  const store = useStandaloneChatStore.getState();
  if (options.pending === true && isOrgDefaultCoworkWorkspaceId(projectId)) {
    const homeComposer = useHomeComposerStore.getState();
    homeComposer.selectWorkspace(projectId);
    homeComposer.setMode('chat');
    useNavigationStore.getState().navigate('home');
    return;
  }
  store.dismissColdStart();
  const creating =
    options.sidebarItemGroupId === undefined
      ? store.createWorkEntryInProject(projectId)
      : store.createWorkEntryInProject(projectId, {
          sidebarItemGroupId: options.sidebarItemGroupId,
        });
  void creating.catch((error: unknown) => {
    useGitHubStore.getState().addToast(
      "The new task wasn't added.",
      'error',
      undefined,
      sidebarFailureMeta({
        title: "Couldn't create the task",
        caught: error,
        retry: () => openNewCoworkTaskFromSidebar(projectId, options),
      }),
    );
  });
  useNavigationStore.getState().navigate('chat');
}
