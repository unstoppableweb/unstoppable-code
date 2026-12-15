/**
 * Opens a project in the workspace context that owns it (CAN-9810).
 *
 * Opens share one queue and guard generation, so an older open can never win
 * over a newer intent, an account change, or the user's own navigation.
 */
import type {
  SidebarItem,
  WorkspaceContext,
  WorktreeSelection,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  isSameWorkspaceContext,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { getSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { organizationProjectsAvailable } from '@/hooks/useCanopyOrgProjectsEnabled';
import {
  isAccountInWorkspaceContext,
  workspaceOwnerContext,
} from '@/lib/automationContextScope';
import {
  isWorkspaceContextSelectionRestoring,
  subscribeWorkspaceContextSelectionRestoration,
} from '@/lib/workspaceContextSelection';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

/** One reload-and-select retry. */
const MAX_ATTEMPTS = 2;

let revealGeneration = 0;
let pendingReveal: Promise<void> | undefined;
let interruptProjectSelection: (() => void) | undefined;
const revealGuards = new Set<RevealGuard>();

class RetryableRevealError extends Error {}

/**
 * A newer reveal, an account change, or the user's own navigation replaced
 * this one. Callers stay silent: the reveal neither opened nor failed.
 */
export class RevealSupersededError extends Error {}

/** How long a reveal waits for the workspace context to hydrate. */
const SCOPING_HYDRATION_TIMEOUT_MS = 10_000;

interface RevealGuardOptions {
  readonly selection?: boolean;
  readonly intentOnly?: boolean;
}

interface RevealGuard {
  /**
   * Throws once a newer reveal, an account change, or another switch wins.
   * `selection: false` skips the worktree selection check, for a step that
   * may move it on the reveal's behalf.
   */
  readonly assertCurrent: (options?: RevealGuardOptions) => void;
  readonly supersession: (
    options?: RevealGuardOptions,
  ) => RevealSupersededError | undefined;
  /** Enter `context` as this reveal's own switch, then verify it applied. */
  readonly enter: (
    context: WorkspaceContext,
    settleRestoration?: boolean,
  ) => Promise<void>;
  readonly switchedTo: () => WorkspaceContext | null;
  readonly acceptContext: (context: WorkspaceContext) => void;
  readonly acceptSelection: () => void;
  /** Adopt the context hydration supplied, when none was known at the start. */
  readonly acceptHydratedContext: () => void;
}

function sameSelection(
  left: WorktreeSelection | null,
  right: WorktreeSelection | null,
): boolean {
  return (
    left?.projectId === right?.projectId &&
    left?.worktreeId === right?.worktreeId
  );
}

function createRevealGuard(): RevealGuard {
  const ticket = ++revealGeneration;
  const accountEpoch = useWorkspaceContextStore.getState().accountEpoch;
  // The context this reveal expects. Its own switch moves it; any other
  // change (a user switch, another window) makes the reveal stale.
  let expectedContext = getSidebarScopingContext();
  let expectedPage = useNavigationStore.getState().activePage;
  let expectedSelection = useChatStore.getState().selectedWorktree;
  let switchedTo: WorkspaceContext | null = null;
  const supersession = ({
    selection = true,
    intentOnly = false,
  }: RevealGuardOptions = {}): RevealSupersededError | undefined => {
    if (
      ticket !== revealGeneration ||
      useWorkspaceContextStore.getState().accountEpoch !== accountEpoch
    ) {
      return new RevealSupersededError(
        'A newer request replaced opening the project.',
      );
    }
    if (intentOnly) return;
    const context = getSidebarScopingContext();
    const unchanged =
      context === undefined || expectedContext === undefined
        ? context === expectedContext
        : isSameWorkspaceContext(context, expectedContext);
    if (!unchanged) {
      return new RevealSupersededError(
        'The workspace context changed while opening the project.',
      );
    }
    if (useNavigationStore.getState().activePage !== expectedPage) {
      return new RevealSupersededError(
        'Navigation changed while opening the project.',
      );
    }
    if (
      selection &&
      !sameSelection(
        useChatStore.getState().selectedWorktree,
        expectedSelection,
      )
    ) {
      return new RevealSupersededError(
        'Selection changed while opening the project.',
      );
    }
  };
  const assertCurrent = (options?: RevealGuardOptions): void => {
    const error = supersession(options);
    if (error !== undefined) throw error;
  };
  return {
    assertCurrent,
    supersession,
    enter: async (context, settleRestoration = false): Promise<void> => {
      const wasInContext =
        expectedContext !== undefined &&
        isSameWorkspaceContext(expectedContext, context);
      let applied = false;
      let restoring = false;
      let navigationChanged = false;
      let observedPage = expectedPage;
      let observedSelection = expectedSelection;
      // Context selection sync runs synchronously with the applied context.
      // Only that turn may change the route/selection on behalf of this reveal;
      // user navigation while the IPC reply is pending must still cancel it.
      const observeContext = (): void => {
        const current = getSidebarScopingContext();
        if (
          applied &&
          settleRestoration &&
          (current === undefined || !isSameWorkspaceContext(current, context))
        ) {
          navigationChanged = true;
        }
        if (
          !applied &&
          current !== undefined &&
          isSameWorkspaceContext(current, context)
        ) {
          applied = true;
          restoring = true;
          queueMicrotask((): void => {
            restoring = false;
          });
        }
      };
      const observeNavigation = (): void => {
        observeContext();
        const page = useNavigationStore.getState().activePage;
        const selection = useChatStore.getState().selectedWorktree;
        if (
          page !== observedPage ||
          !sameSelection(selection, observedSelection)
        ) {
          const remembered = settleRestoration
            ? useWorkspaceContextStore.getState().lastSelectionByContext[
                serializeWorkspaceContext(context)
              ]
            : undefined;
          if (
            !restoring &&
            !(
              settleRestoration &&
              applied &&
              isWorkspaceContextSelectionRestoring() &&
              remembered != null &&
              sameSelection(selection, remembered) &&
              (page === observedPage || page === 'chat')
            )
          ) {
            navigationChanged = true;
          }
          observedPage = page;
          observedSelection = selection;
        }
      };
      const unsubscribeContext =
        useWorkspaceContextStore.subscribe(observeContext);
      const unsubscribeNavigation =
        useNavigationStore.subscribe(observeNavigation);
      const unsubscribeSelection = useChatStore.subscribe(observeNavigation);
      try {
        if (wasInContext) observeContext();
        else await useWorkspaceContextStore.getState().setContext(context);
        if (settleRestoration && isWorkspaceContextSelectionRestoring()) {
          await waitForSelectionRestoration();
        }
        observeNavigation();
        const current = getSidebarScopingContext();
        if (
          current === undefined ||
          !isSameWorkspaceContext(current, context)
        ) {
          throw new RevealSupersededError(
            'The workspace context changed while opening the project.',
          );
        }
        if (navigationChanged) {
          throw new RevealSupersededError(
            'Navigation changed while opening the project.',
          );
        }
        // A queued reveal must follow this owned transition even if it has
        // superseded us. Independent changes never reach this adoption point.
        revealGuards.forEach((guard): void => guard.acceptContext(context));
      } catch (error) {
        assertCurrent({ intentOnly: true });
        if (!applied) assertCurrent();
        if (navigationChanged) {
          throw new RevealSupersededError(
            'Navigation changed while opening the project.',
          );
        }
        throw error;
      } finally {
        unsubscribeContext();
        unsubscribeNavigation();
        unsubscribeSelection();
      }
      assertCurrent();
      if (!wasInContext) switchedTo = context;
    },
    switchedTo: (): WorkspaceContext | null => switchedTo,
    acceptContext: (context): void => {
      expectedContext = context;
      expectedPage = useNavigationStore.getState().activePage;
      expectedSelection = useChatStore.getState().selectedWorktree;
    },
    acceptSelection: (): void => {
      expectedSelection = useChatStore.getState().selectedWorktree;
    },
    acceptHydratedContext: (): void => {
      if (expectedContext === undefined) {
        expectedContext = getSidebarScopingContext();
      }
    },
  };
}

/**
 * Runs one reveal behind every earlier one, so an older reveal can never win.
 */
function enqueueReveal<T>(run: (guard: RevealGuard) => Promise<T>): Promise<T> {
  interruptProjectSelection?.();
  const guard = createRevealGuard();
  revealGuards.add(guard);
  const previous = pendingReveal;
  const reveal = async (): Promise<T> => {
    // Selection itself can await Cowork initialization. Let it settle before
    // another reveal starts, so an older completion cannot replace the winner.
    if (previous !== undefined) await previous;
    guard.assertCurrent();
    return run(guard);
  };
  const result = reveal();
  const settled = result.then(
    (): void => {
      revealGuards.delete(guard);
    },
    (): void => {
      revealGuards.delete(guard);
    },
  );
  pendingReveal = settled;
  void settled.then((): void => {
    if (pendingReveal === settled) pendingReveal = undefined;
  });
  return result;
}

export interface OpenProjectInOwningContextResult {
  /** The context entered to open the project; `null` when it opened in place. */
  readonly switchedTo: WorkspaceContext | null;
  /** The project's owning context; `null` when scoping is off. */
  readonly owner: WorkspaceContext | null;
  /** The project's live name. */
  readonly projectName: string;
}

/**
 * Opens a Cowork project's chat in the context that owns it (CAN-9810): an
 * installed template copy can belong to a context other than the one the
 * user is in, and the sidebar and switcher must never show its chat under a
 * context that excludes it.
 *
 * Rejects with {@link RevealSupersededError} when a newer intent replaced
 * this one, and with another error when the project could not be opened.
 */
export function openProjectInOwningContext(
  projectId: string,
): Promise<OpenProjectInOwningContextResult> {
  return enqueueReveal(
    (guard): Promise<OpenProjectInOwningContextResult> =>
      revealProject(projectId, guard),
  );
}

/**
 * The sidebar scoping context once it is definitive: `undefined` only when
 * scoping is off. Pending hydration is waited for, never read as "off".
 */
async function settledScopingContext(
  guard: RevealGuard,
): Promise<WorkspaceContext | undefined> {
  if (!organizationProjectsAvailable()) return undefined;
  const store = useWorkspaceContextStore;
  if (!store.getState().hydrated) {
    void store
      .getState()
      .hydrate()
      // The wait below times out on its own; record why hydration failed.
      .catch((error: unknown): void => {
        reportClientAppError(error);
      });
    await new Promise<void>((resolve, reject): void => {
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        if (error === undefined) resolve();
        else reject(error);
      };
      const timer = setTimeout((): void => {
        finish(new Error("The project's context isn't available yet."));
      }, SCOPING_HYDRATION_TIMEOUT_MS);
      const unsubscribe = store.subscribe((state): void => {
        if (state.hydrated) finish();
      });
      if (store.getState().hydrated) finish();
    });
    revealGuards.forEach((pending): void => pending.acceptHydratedContext());
  }
  guard.assertCurrent();
  return getSidebarScopingContext();
}

async function loadProject(
  projectId: string,
  guard: RevealGuard,
): Promise<SidebarItem> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await useProjectsStore
        .getState()
        .loadProjects({ silent: true, requireSuccess: true })
        .catch((error: unknown) => {
          throw new RetryableRevealError(
            error instanceof Error ? error.message : String(error),
          );
        });
      guard.assertCurrent();
      const project = useProjectsStore
        .getState()
        .projects.find((item) => item.id === projectId);
      if (project === undefined) {
        throw new RetryableRevealError('The project is not in the list yet.');
      }
      return project;
    } catch (error) {
      if (!(error instanceof RetryableRevealError) || attempt >= MAX_ATTEMPTS) {
        throw error;
      }
    }
  }
}

function waitForSelectionRestoration(): Promise<void> {
  return new Promise<void>((resolve, reject): void => {
    const timer = setTimeout((): void => {
      unsubscribe();
      reject(new Error('The remembered selection is still opening.'));
    }, SCOPING_HYDRATION_TIMEOUT_MS);
    const unsubscribe = subscribeWorkspaceContextSelectionRestoration(
      (): void => {
        if (isWorkspaceContextSelectionRestoring()) return;
        clearTimeout(timer);
        unsubscribe();
        resolve();
      },
    );
  });
}

function sidebarProject(projectId: string): SidebarItem | undefined {
  const { projects, hiddenWorkspaceIds } = useProjectsStore.getState();
  const project = projects.find((item) => item.id === projectId);
  const context = getSidebarScopingContext();
  if (
    project === undefined ||
    hiddenWorkspaceIds.includes(projectId) ||
    (context !== undefined &&
      !isSameWorkspaceContext(workspaceOwnerContext(project), context))
  ) {
    return undefined;
  }
  return project;
}

function requireSidebarProject(projectId: string): SidebarItem {
  const project = sidebarProject(projectId);
  if (project === undefined)
    throw new Error('The project is not available in the sidebar.');
  return project;
}

async function selectProject(
  projectId: string,
  guard: RevealGuard,
): Promise<void> {
  const { useStandaloneChatStore } =
    await import('@/stores/standaloneChatStore');
  guard.assertCurrent();
  requireSidebarProject(projectId);
  const standalone = useStandaloneChatStore.getState();
  let observedSelection = useChatStore.getState().selectedWorktree;
  let interruption: Error | undefined;
  const interrupt = (error: Error): void => {
    interruption ??= error;
  };
  const check = (): void => {
    const superseded = guard.supersession({ selection: false });
    if (superseded !== undefined) return interrupt(superseded);
    if (sidebarProject(projectId) === undefined) {
      return interrupt(
        new Error('The project is not available in the sidebar.'),
      );
    }
    const selection = useChatStore.getState().selectedWorktree;
    if (
      !sameSelection(observedSelection, selection) &&
      selection?.projectId !== projectId
    ) {
      return interrupt(
        new RevealSupersededError(
          'Selection changed while opening the project.',
        ),
      );
    }
    observedSelection = selection;
  };
  const unsubscribe = [
    useChatStore.subscribe(check),
    useNavigationStore.subscribe(check),
    useWorkspaceContextStore.subscribe(check),
    useProjectsStore.subscribe(check),
  ];
  interruptProjectSelection = (): void => {
    interrupt(
      new RevealSupersededError(
        'A newer request replaced opening the project.',
      ),
    );
  };
  try {
    const rememberedEntry =
      standalone.activeChatProjectId === projectId
        ? (standalone.activeWorkEntryId ?? standalone.workEntries[0]?.id)
        : undefined;
    const switched = await standalone.switchChatProject(
      projectId,
      rememberedEntry,
      { canReveal: (): boolean => interruption === undefined },
    );
    if (interruption !== undefined) throw interruption;
    if (!switched) {
      throw new RevealSupersededError(
        'A newer request replaced opening the project.',
      );
    }
    guard.assertCurrent({ selection: false });
    const selected = useChatStore.getState().selectedWorktree;
    const current = useStandaloneChatStore.getState();
    if (current.activeChatProjectId !== projectId) {
      throw new RevealSupersededError(
        'A newer request replaced opening the project.',
      );
    }
    if (
      selected?.projectId !== projectId ||
      selected.worktreeId !== current.activeWorkEntryId
    ) {
      throw new Error('The project could not be selected.');
    }
  } catch (error) {
    guard.assertCurrent({ selection: false });
    throw interruption ?? error;
  } finally {
    interruptProjectSelection = undefined;
    unsubscribe.forEach((stop): void => stop());
    revealGuards.forEach((pending): void => pending.acceptSelection());
  }
}

async function revealProject(
  projectId: string,
  guard: RevealGuard,
): Promise<OpenProjectInOwningContextResult> {
  // Settle scoping first: hydration landing while the list reloads would
  // otherwise read as a context change and supersede this reveal.
  const scoping = await settledScopingContext(guard);
  const project = await loadProject(projectId, guard);
  if (useProjectsStore.getState().hiddenWorkspaceIds.includes(projectId)) {
    throw new Error('The project is not available in the sidebar.');
  }

  let owner: WorkspaceContext | null = null;
  if (scoping !== undefined) {
    owner = workspaceOwnerContext(project);
    if (
      !isAccountInWorkspaceContext(
        project,
        useWorkspaceContextStore.getState().state.organizations,
      )
    ) {
      throw new Error("This account can't open the project's context.");
    }
    if (
      !isSameWorkspaceContext(scoping, owner) ||
      isWorkspaceContextSelectionRestoring()
    ) {
      await guard.enter(owner, true);
    }
  }

  await selectProject(projectId, guard);
  guard.assertCurrent();
  requireSidebarProject(projectId);
  useNavigationStore.getState().navigate('chat');
  if (
    useNavigationStore.getState().activePage !== 'chat' ||
    useChatStore.getState().selectedWorktree?.projectId !== projectId
  ) {
    throw new Error('The project could not be opened.');
  }
  return {
    switchedTo: guard.switchedTo(),
    owner,
    projectName: requireSidebarProject(projectId).name,
  };
}
