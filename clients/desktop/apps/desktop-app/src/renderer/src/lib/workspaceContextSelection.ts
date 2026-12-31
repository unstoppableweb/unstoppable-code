import {
  STANDALONE_CHAT_PROJECT_ID,
  serializeWorkspaceContext,
  type WorkspaceContext,
  type WorktreeSelection,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { getSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { selectionBelongsToContext } from './standaloneChatSelection';

let pendingSelectionRestorations = 0;
const restorationListeners = new Set<() => void>();

export function isWorkspaceContextSelectionRestoring(): boolean {
  return pendingSelectionRestorations > 0;
}

export function subscribeWorkspaceContextSelectionRestoration(
  listener: () => void,
): () => void {
  restorationListeners.add(listener);
  return (): void => {
    restorationListeners.delete(listener);
  };
}

export function syncSelectionForContextChange(
  previous: WorkspaceContext,
  next: WorkspaceContext,
): void {
  const previousKey = serializeWorkspaceContext(previous);
  const nextKey = serializeWorkspaceContext(next);
  if (previousKey === nextKey) {
    return;
  }
  const chat = useChatStore.getState();
  const context = useWorkspaceContextStore.getState();
  const departing = chat.selectedWorktree;
  context.rememberSelection(
    previousKey,
    departing && selectionFitsContext(departing, previous) ? departing : null,
  );
  clearCurrentSelection();
  restoreSelectionForContext(nextKey, next);
}

function selectionFitsContext(
  selection: WorktreeSelection,
  context: WorkspaceContext,
): boolean {
  const projects = useProjectsStore.getState().projects;
  const project = projects.find((item) => item.id === selection.projectId);
  if (!project) {
    return (
      isBotProjectId(selection.projectId) ||
      (context.kind === 'personal' &&
        selection.projectId === STANDALONE_CHAT_PROJECT_ID)
    );
  }
  return selectionBelongsToContext(selection, projects, context);
}

function clearCurrentSelection(): void {
  useStandaloneChatStore.getState().cancelPendingWorkEntryNavigation();
  const chat = useChatStore.getState();
  if (chat.selectedWorktree) {
    chat.deselectWorktree();
  }
  const standalone = useStandaloneChatStore.getState();
  if (standalone.activeWorkEntryId !== null) {
    standalone.clearActiveWorkEntry();
  }
  const navigation = useNavigationStore.getState();
  if (navigation.activePage === 'chat') {
    navigation.navigate('main');
  }
}

function restoreSelectionForContext(
  nextKey: string,
  next: WorkspaceContext,
): void {
  const chat = useChatStore.getState();
  const context = useWorkspaceContextStore.getState();
  const restored = context.lastSelectionByContext[nextKey] ?? null;
  if (restored && !selectionFitsContext(restored, next)) {
    context.rememberSelection(nextKey, null);
    return;
  }
  if (restored) {
    const project = useProjectsStore
      .getState()
      .projects.find((item) => item.id === restored.projectId);
    if (project?.type === 'cowork') {
      pendingSelectionRestorations += 1;
      restorationListeners.forEach((listener): void => listener());
      void restoreCoworkSelection(nextKey, restored).finally((): void => {
        pendingSelectionRestorations -= 1;
        restorationListeners.forEach((listener): void => listener());
      });
      return;
    }
    chat.selectWorktree(restored.projectId, restored.worktreeId);
    const selected = useChatStore.getState().selectedWorktree;
    if (
      selected?.projectId === restored.projectId &&
      selected?.worktreeId === restored.worktreeId
    ) {
      useNavigationStore.getState().navigate('main');
      return;
    }
    context.rememberSelection(nextKey, null);
  }
}

export function reconcileSelectionWithScoping(
  context: WorkspaceContext | undefined = getSidebarScopingContext(),
): void {
  if (context === undefined) {
    return;
  }
  const selected = useChatStore.getState().selectedWorktree;
  if (selected && !selectionFitsContext(selected, context)) {
    clearCurrentSelection();
    restoreSelectionForContext(serializeWorkspaceContext(context), context);
  }
}

function releaseCoworkTarget(target: {
  projectId: string;
  worktreeId: string;
}): void {
  const chat = useChatStore.getState();
  if (
    chat.selectedWorktree?.projectId === target.projectId &&
    chat.selectedWorktree?.worktreeId === target.worktreeId
  ) {
    chat.deselectWorktree();
  }
  const standalone = useStandaloneChatStore.getState();
  if (
    standalone.activeChatProjectId === target.projectId &&
    standalone.activeWorkEntryId === target.worktreeId
  ) {
    standalone.clearActiveWorkEntry();
  }
}

async function restoreCoworkSelection(
  nextKey: string,
  restored: { projectId: string; worktreeId: string },
): Promise<void> {
  let reopened = false;
  let userNavigated = false;
  const initialPage = useNavigationStore.getState().activePage;
  const unsubscribeNavigation = useNavigationStore.subscribe((state): void => {
    if (state.activePage !== initialPage) {
      userNavigated = true;
    }
  });
  const pending: { userSelection: WorktreeSelection | null } = {
    userSelection: null,
  };
  const unsubscribe = useChatStore.subscribe((state): void => {
    const current = state.selectedWorktree;
    if (
      current &&
      (current.projectId !== restored.projectId ||
        current.worktreeId !== restored.worktreeId)
    ) {
      pending.userSelection = current;
    }
  });
  try {
    await useStandaloneChatStore
      .getState()
      .openWorkEntryFromSidebar(restored.projectId, restored.worktreeId);
    reopened = true;
  } catch {
  } finally {
    unsubscribe();
    unsubscribeNavigation();
  }
  const context = useWorkspaceContextStore.getState();
  if (serializeWorkspaceContext(context.state.context) !== nextKey) {
    releaseCoworkTarget(restored);
    return;
  }
  const userSelection = pending.userSelection;
  if (userSelection) {
    releaseCoworkTarget(restored);
    if (useChatStore.getState().selectedWorktree === null) {
      useChatStore
        .getState()
        .selectWorktree(userSelection.projectId, userSelection.worktreeId);
    }
    return;
  }
  if (userNavigated) {
    releaseCoworkTarget(restored);
    return;
  }
  const selected = useChatStore.getState().selectedWorktree;
  const standalone = useStandaloneChatStore.getState();
  const entryStillExists =
    standalone.activeChatProjectId === restored.projectId &&
    standalone.workEntries.some((entry) => entry.id === restored.worktreeId);
  if (
    reopened &&
    entryStillExists &&
    selected?.projectId === restored.projectId &&
    selected?.worktreeId === restored.worktreeId
  ) {
    useNavigationStore.getState().navigate('chat');
  } else {
    releaseCoworkTarget(restored);
    context.rememberSelection(nextKey, null);
  }
}

export function installWorkspaceContextSelectionSync(): () => void {
  let previous = useWorkspaceContextStore.getState().state.context;
  let previousRevision = useWorkspaceContextStore.getState().state.revision;
  let active = getSidebarScopingContext() !== undefined;
  const updateScopingActive = (): boolean => {
    const nextActive = getSidebarScopingContext() !== undefined;
    const activated = !active && nextActive;
    active = nextActive;
    return activated;
  };
  const unsubscribeContext = useWorkspaceContextStore.subscribe(
    (store): void => {
      const activated = updateScopingActive();
      const next = store.state.context;
      const rolloutProjection =
        store.lastChangeReason === 'organizations' &&
        store.state.revision === previousRevision &&
        previous.kind === 'organization' &&
        next.kind === 'personal';
      if (!rolloutProjection) {
        previousRevision = store.state.revision;
        if (next !== previous) {
          const before = previous;
          previous = next;
          if (getSidebarScopingContext() !== undefined) {
            syncSelectionForContextChange(before, next);
          }
        }
      }
      if (activated) {
        reconcileSelectionWithScoping(previous);
      }
    },
  );
  const unsubscribeFlags = useFeatureFlagsStore.subscribe((): void => {
    if (updateScopingActive()) {
      reconcileSelectionWithScoping(previous);
    }
  });
  return (): void => {
    unsubscribeContext();
    unsubscribeFlags();
  };
}
