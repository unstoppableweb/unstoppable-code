import {
  applySidebarSectionsPatch,
  createSidebarSectionsStore,
  sidebarCollapseKeyProject,
  sidebarSectionCollapseKey,
  useSidebarSections,
  type SidebarSectionsPatch,
  type SidebarSectionsPrefs,
  type SidebarSectionsState,
} from '@canopy/app-state';
import {
  DEFAULT_SIDEBAR_SECTION_LAYOUT,
  isSidebarActivityCollapseKey,
  normalizeSidebarActivityCollapsed,
  normalizeSidebarBotOrder,
  normalizeSidebarPinnedChatOrder,
  normalizeSidebarSectionLayout,
} from '@canopy/protocol/sidebar';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { resolveSidebarSortMode } from '@/lib/sidebar-ordering';
import { useChatStore } from './chatStore';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useProjectsStore } from './projectsStore';

type DesktopProjectCollapseWriter = (
  workspaceId: string,
  collapsed: boolean,
) => Promise<void> | void;

let projectCollapseWriter: DesktopProjectCollapseWriter | null = null;
let chatsWorkspaceId: string | null = null;
let lastPreferences: PreferencesData | null = null;

async function savePreferences(patch: Partial<PreferencesData>): Promise<void> {
  await window.api.savePreferences(patch);
}

function hiddenWorkspaceIdsAfter(
  projectId: string,
  visible: boolean,
): string[] {
  const current = useProjectsStore.getState().hiddenWorkspaceIds;
  const next = current.filter((id) => id !== projectId);
  if (!visible) next.push(projectId);
  return next;
}

function save(patch: SidebarSectionsPatch): Promise<void> {
  switch (patch.kind) {
    case 'collapsed': {
      const project = sidebarCollapseKeyProject(patch.key);
      if (project !== null) {
        if (projectCollapseWriter === null)
          throw new Error('No project collapse writer is registered.');
        return Promise.resolve(projectCollapseWriter(project, patch.value));
      }
      if (patch.key === sidebarSectionCollapseKey('projects'))
        return savePreferences({ sidebarCodeSectionCollapsed: patch.value });
      if (patch.key === sidebarSectionCollapseKey('chats'))
        return savePreferences({ sidebarCoworkSectionCollapsed: patch.value });
      if (patch.key === sidebarSectionCollapseKey('bots'))
        return savePreferences({ sidebarOrchestratorCollapsed: patch.value });
      if (isSidebarActivityCollapseKey(patch.key)) {
        const previous = activitySaves;
        const run = (async (): Promise<void> => {
          await Promise.allSettled([previous]);
          const current = desktopSidebarSectionsStore.getState().confirmed;
          const updated = applySidebarSectionsPatch(current, patch);
          await savePreferences({
            sidebarActivityCollapsed:
              normalizeSidebarActivityCollapsed(updated.collapsed) ?? {},
          });
        })();
        activitySaves = run;
        return run;
      }
      return Promise.resolve();
    }
    case 'sort':
      if (patch.section === 'projects')
        return savePreferences({ sidebarProjectSortMode: patch.value });
      if (chatsWorkspaceId === null)
        throw new Error('The Chats project is not loaded.');
      return useProjectsStore
        .getState()
        .setWorkspaceItemSortMode(chatsWorkspaceId, patch.value);
    case 'layout':
      return savePreferences({ sidebarSectionLayout: patch.value });
    case 'pinned-chat-order': {
      const previous = pinnedChatOrderSaves;
      const run = (async (): Promise<void> => {
        await Promise.allSettled([previous]);
        const current = desktopSidebarSectionsStore.getState().confirmed;
        const updated = applySidebarSectionsPatch(current, patch);
        await savePreferences({
          sidebarPinnedChatOrder: updated.pinnedChatOrder,
        });
      })();
      pinnedChatOrderSaves = run;
      return run;
    }
    case 'bot-order':
      return savePreferences({ sidebarBotOrder: [...patch.value] });
    case 'project-visibility': {
      const previous = visibilitySaves;
      const run = (async (): Promise<void> => {
        await Promise.allSettled([previous]);
        await saveProjectVisibility(patch.projectLocalId, patch.value);
      })();
      visibilitySaves = run;
      return run;
    }
  }
}

let visibilitySaves: Promise<void> = Promise.resolve();
let activitySaves: Promise<void> = Promise.resolve();
let pinnedChatOrderSaves: Promise<void> = Promise.resolve();

async function saveProjectVisibility(
  projectLocalId: string,
  visible: boolean,
): Promise<void> {
  const { temporaryHiddenWorkspaceId } = useProjectsStore.getState();
  const ids = hiddenWorkspaceIdsAfter(projectLocalId, visible);
  await savePreferences({
    worktreeFilterHiddenWorkspaceIds: ids.filter(
      (id) => id !== temporaryHiddenWorkspaceId,
    ),
  });
  useProjectsStore
    .getState()
    .hydrateHiddenWorkspaceIds(
      hiddenWorkspaceIdsAfter(projectLocalId, visible),
    );
  const chat = useChatStore.getState();
  if (!visible && chat.selectedWorktree?.projectId === projectLocalId)
    chat.deselectWorktree();
}

function keepsSaved(patch: SidebarSectionsPatch): boolean {
  if (patch.kind === 'sort') return patch.section === 'projects';
  if (patch.kind === 'collapsed')
    return sidebarCollapseKeyProject(patch.key) === null;
  return true;
}

function onSaveError(patch: SidebarSectionsPatch, error: unknown): void {
  if (patch.kind === 'sort' && patch.section === 'chats') return;
  reportClientAppError(error);
}

export const desktopSidebarSectionsStore = createSidebarSectionsStore({
  save,
  keepsSaved,
  onSaveError,
});

function chatsSortMode(): SidebarSectionsPrefs['sort']['chats'] {
  if (chatsWorkspaceId === null) return undefined;
  const project = useProjectsStore
    .getState()
    .projects.find((item) => item.id === chatsWorkspaceId);
  return project === undefined
    ? undefined
    : resolveSidebarSortMode(project.itemSortMode);
}

let followsProjects = false;

function followProjects(): void {
  if (followsProjects) return;
  followsProjects = true;
  useProjectsStore.subscribe((state, previous) => {
    if (
      state.projects !== previous.projects ||
      state.hiddenWorkspaceIds !== previous.hiddenWorkspaceIds
    )
      rehydrate();
  });
}

function rehydrate(): void {
  followProjects();
  const prefs = lastPreferences;
  const current = desktopSidebarSectionsStore.getState().confirmed;
  const hidden = new Set(useProjectsStore.getState().hiddenWorkspaceIds);
  const projectVisibility: Record<string, boolean> = {};
  for (const id of Object.keys(current.projectVisibility))
    if (!hidden.has(id)) projectVisibility[id] = true;
  for (const id of hidden) projectVisibility[id] = false;
  const chats = chatsSortMode();
  desktopSidebarSectionsStore.hydrate({
    ...current,
    collapsed: {
      ...current.collapsed,
      ...(prefs === null
        ? {}
        : {
            ...prefs.sidebarActivityCollapsed,
            [sidebarSectionCollapseKey('projects')]:
              prefs.sidebarCodeSectionCollapsed,
            [sidebarSectionCollapseKey('chats')]:
              prefs.sidebarCoworkSectionCollapsed,
            [sidebarSectionCollapseKey('bots')]:
              prefs.sidebarOrchestratorCollapsed,
          }),
    },
    sort: {
      projects:
        prefs === null
          ? current.sort.projects
          : resolveSidebarSortMode(prefs.sidebarProjectSortMode),
      chats,
    },
    projectVisibility,
    layout:
      prefs === null
        ? current.layout
        : (normalizeSidebarSectionLayout(prefs.sidebarSectionLayout) ??
          DEFAULT_SIDEBAR_SECTION_LAYOUT),
    pinnedChatOrder:
      prefs === null
        ? current.pinnedChatOrder
        : (normalizeSidebarPinnedChatOrder(prefs.sidebarPinnedChatOrder) ?? {}),
    botOrder:
      prefs === null
        ? current.botOrder
        : normalizeSidebarBotOrder(prefs.sidebarBotOrder),
  });
}

export function hydrateDesktopSidebarSections(prefs: PreferencesData): void {
  lastPreferences = prefs;
  rehydrate();
}

export function setDesktopSidebarChatsWorkspace(id: string | null): void {
  if (chatsWorkspaceId === id) return;
  chatsWorkspaceId = id;
  rehydrate();
}

export function registerDesktopProjectCollapseWriter(
  writer: DesktopProjectCollapseWriter,
): () => void {
  projectCollapseWriter = writer;
  return (): void => {
    if (projectCollapseWriter === writer) projectCollapseWriter = null;
  };
}

export function useDesktopSidebarSections<T>(
  selector: (state: SidebarSectionsState) => T,
): T {
  return useSidebarSections(desktopSidebarSectionsStore, selector);
}
