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
  normalizeSidebarBotOrder,
  normalizeSidebarPinnedChatOrder,
  normalizeSidebarSectionLayout,
} from '@canopy/protocol/sidebar';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { resolveSidebarSortMode } from '@/lib/sidebar-ordering';
import { useChatStore } from './chatStore';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useProjectsStore } from './projectsStore';

/**
 * Desktop's host for the shared sidebar sections store (`@canopy/app-state`).
 *
 * Every key keeps the preference it always had, so nothing resets:
 *
 * - `section:projects` is `sidebarCodeSectionCollapsed`,
 *   `section:chats` is `sidebarCoworkSectionCollapsed`, and `section:bots`
 *   (the Bots section, or the Orchestrator row's chat list while Bots are
 *   off) is `sidebarOrchestratorCollapsed`.
 * - The Projects sort is `sidebarProjectSortMode`; the Chats sort is the
 *   Chats project's own `itemSortMode`, written through the projects store.
 * - Hidden projects are `worktreeFilterHiddenWorkspaceIds`.
 * - The section order and hidden sections are `sidebarSectionLayout`, a
 *   client-local preference added for Customize sidebar (absent: default).
 * - Cross-folder manual ordering for hoisted pinned chats is
 *   `sidebarPinnedChatOrder`, a client-local preference keyed by scoping
 *   context (`'personal'` or `'org:<organizationId>'`).
 * - The Bots the person dragged into place are `sidebarBotOrder`, a
 *   client-local preference (absent: the section's usual order).
 * - A project's collapse stays where it was: the project's own record, the
 *   cloud sidebar, or this window alone for a paired computer's project
 *   (CAN-7766). The sidebar host registers that writer.
 */

/** Writes one project's collapse where that project keeps it. */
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

async function save(patch: SidebarSectionsPatch): Promise<void> {
  switch (patch.kind) {
    case 'collapsed': {
      const project = sidebarCollapseKeyProject(patch.key);
      if (project !== null) {
        if (projectCollapseWriter === null)
          throw new Error('No project collapse writer is registered.');
        await projectCollapseWriter(project, patch.value);
        return;
      }
      if (patch.key === sidebarSectionCollapseKey('projects'))
        return savePreferences({ sidebarCodeSectionCollapsed: patch.value });
      if (patch.key === sidebarSectionCollapseKey('chats'))
        return savePreferences({ sidebarCoworkSectionCollapsed: patch.value });
      if (patch.key === sidebarSectionCollapseKey('bots'))
        return savePreferences({ sidebarOrchestratorCollapsed: patch.value });
      // No preference holds another section's collapse yet: it lasts for
      // this window.
      return;
    }
    case 'sort':
      if (patch.section === 'projects')
        return savePreferences({ sidebarProjectSortMode: patch.value });
      if (chatsWorkspaceId === null)
        throw new Error('The Chats project is not loaded.');
      // The projects store rolls its own write back and reports it.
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
      // The Projects menu stays open, so toggles can overlap. Each save
      // waits for the one before, so it starts from that one's hidden list
      // instead of undoing it.
      // A failed save was reported through `onSaveError`; the next one
      // only waits for it to settle.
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
let pinnedChatOrderSaves: Promise<void> = Promise.resolve();

async function saveProjectVisibility(
  projectLocalId: string,
  visible: boolean,
): Promise<void> {
  const ids = hiddenWorkspaceIdsAfter(projectLocalId, visible);
  await savePreferences({ worktreeFilterHiddenWorkspaceIds: ids });
  useProjectsStore.getState().hydrateHiddenWorkspaceIds(ids);
  // Hiding the open project leaves it, as the legacy filter did.
  const chat = useChatStore.getState();
  if (!visible && chat.selectedWorktree?.projectId === projectLocalId)
    chat.deselectWorktree();
}

/**
 * Whether the store keeps a saved change itself. A project's collapse and
 * the Chats sort are kept by their own records, which the rail reads once
 * saved, so the store lets go of them rather than mask a later change made
 * elsewhere (Remote Control, another window).
 */
function keepsSaved(patch: SidebarSectionsPatch): boolean {
  if (patch.kind === 'sort') return patch.section === 'projects';
  if (patch.kind === 'collapsed')
    return sidebarCollapseKeyProject(patch.key) === null;
  return true;
}

/**
 * A failed save has already rolled back in the rail; it is recorded here.
 * The projects store records its own failed Chats sort.
 */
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

/**
 * The Chats sort and hidden projects follow the projects store. Subscribed
 * on first use rather than at import, so no import order can reach the
 * projects store before it exists.
 */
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
  // A project chosen here, then shown (here or anywhere else), stays
  // explicitly shown, so the snapshot's own `hidden` flag, rebuilt from
  // preferences only when the snapshot goes stale, cannot hide it again.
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

/** Applies a preference load or broadcast. */
export function hydrateDesktopSidebarSections(prefs: PreferencesData): void {
  lastPreferences = prefs;
  rehydrate();
}

/** The sidebar host names the Chats project its context lists. */
export function setDesktopSidebarChatsWorkspace(id: string | null): void {
  if (chatsWorkspaceId === id) return;
  chatsWorkspaceId = id;
  rehydrate();
}

/** The sidebar host routes each project's collapse to its own record. */
export function registerDesktopProjectCollapseWriter(
  writer: DesktopProjectCollapseWriter,
): () => void {
  projectCollapseWriter = writer;
  return (): void => {
    if (projectCollapseWriter === writer) projectCollapseWriter = null;
  };
}

/** Reads the desktop sections state in a component. */
export function useDesktopSidebarSections<T>(
  selector: (state: SidebarSectionsState) => T,
): T {
  return useSidebarSections(desktopSidebarSectionsStore, selector);
}
