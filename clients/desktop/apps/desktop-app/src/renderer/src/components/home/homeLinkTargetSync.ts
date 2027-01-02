import { useEffect } from 'react';
import { useShallow } from 'zustand/shallow';
import {
  JIRA_ISSUE_TRACKER,
  LINEAR_ISSUE_TRACKER,
} from '@canopy/protocol/issue-trackers';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { probeGitHubConnected } from '@/lib/githubConnection';
import {
  GITHUB_CONNECTION_CHANGED_EVENT,
  LINEAR_CONNECTION_CHANGED_EVENT,
  subscribeToConnectionChange,
} from '@/lib/integrationConnectionEvents';
import {
  isProjectIssueTrackerUndecided,
  issueTrackerOf,
  useIsProjectIssueTrackerUndecided,
  useProjectIssueTracker,
} from '@/lib/projectIssueTracker';
import {
  isJiraOffered,
  useJiraEnabled,
  useJiraSites,
  useJiraSitesStore,
} from '@/lib/offeredIssueTrackers';
import {
  currentLinkSendFailure,
  useHomeComposerStore,
} from '@/stores/homeComposerStore';
import {
  HOME_LINK_RESOLVE_DEBOUNCE_MS,
  IDLE_HOME_LINK_TARGET,
  ambiguousHomeLinkResolution,
  homeLinkFingerprint,
  homeLinkProjectsSignature,
  pruneDismissedHomeLinkKeys,
  resolveHomeLink,
  selectHomeLink,
  type HomeLinkPlan,
  type HomeLinkResolution,
  type HomeLinkSelection,
} from './homeLinkTarget';
import {
  createHomeLinkResolveDeps,
  currentHomeLinkResolveContext,
  homeLinkScopeKey,
  splitHomeLinkProjects,
} from './homeLinkTargetHost';
import { isHomeCloudTarget, useHomeScope } from './homeScope';

let connectionGeneration = 0;
let requestGeneration = 0;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;

interface TrackerCheck {
  fingerprint: string;
  readonly apartFromTracker: string;
}

let trackerCheck: TrackerCheck | null = null;

export function currentHomeLinkFingerprint(
  key: string,
  tracker: 'included' | 'ignored' = 'included',
): string {
  const state = useHomeComposerStore.getState();
  const { projects, otherScopeProjects } = splitHomeLinkProjects();
  const known = [...projects, ...otherScopeProjects];
  return homeLinkFingerprint({
    key,
    mode: state.mode,
    workspaceId: state.workspaceId,
    workspaceSelectionExplicit: state.workspaceSelectionExplicit,
    scopeKey: homeLinkScopeKey(),
    projectsSignature: homeLinkProjectsSignature(known),
    issueTracker:
      tracker === 'included'
        ? issueTrackerOf(
            known.find((project) => project.id === state.workspaceId),
          )
        : null,
    issueTrackerUndecided:
      tracker === 'included' &&
      isProjectIssueTrackerUndecided(state.workspaceId),
    jiraOffered: isJiraOffered(),
    connectionGeneration,
    retryGeneration: state.linkRetryGeneration,
    draftRevision: JSON.stringify([
      state.draftGeneration,
      state.linkDraftRevision,
      state.text,
      state.linkChoices,
    ]),
  });
}

function previousPlanOf(key: string): HomeLinkPlan | undefined {
  const { linkTarget } = useHomeComposerStore.getState();
  if (linkTarget.status === 'idle' || linkTarget.key !== key) return undefined;
  switch (linkTarget.status) {
    case 'ready':
      return linkTarget.plan;
    case 'resolving':
    case 'blocked':
      return linkTarget.previousPlan;
    default:
      return undefined;
  }
}

function applyResolution(
  key: string,
  fingerprint: string,
  resolution: HomeLinkResolution,
): void {
  const { setLinkTarget } = useHomeComposerStore.getState();
  switch (resolution.status) {
    case 'ready':
      setLinkTarget({
        status: 'ready',
        key,
        fingerprint,
        plan: resolution.plan,
      });
      return;
    case 'inactive':
      setLinkTarget({ status: 'inactive', key, fingerprint });
      return;
    case 'blocked': {
      const previousPlan = previousPlanOf(key);
      setLinkTarget({
        status: 'blocked',
        key,
        fingerprint,
        message: resolution.message,
        actions: resolution.actions,
        ...(previousPlan ? { previousPlan } : {}),
      });
      return;
    }
  }
}

function isStillResolving(fingerprint: string): boolean {
  const { linkTarget } = useHomeComposerStore.getState();
  return (
    linkTarget.status === 'resolving' && linkTarget.fingerprint === fingerprint
  );
}

function keepsTrackerCheck(key: string, fingerprint: string): boolean {
  const { linkTarget, setLinkTarget } = useHomeComposerStore.getState();
  if (
    trackerCheck === null ||
    linkTarget.status !== 'resolving' ||
    linkTarget.fingerprint !== trackerCheck.fingerprint ||
    currentHomeLinkFingerprint(key, 'ignored') !== trackerCheck.apartFromTracker
  )
    return false;
  trackerCheck.fingerprint = fingerprint;
  setLinkTarget({ ...linkTarget, fingerprint });
  return true;
}

async function runResolution(
  selection: Extract<HomeLinkSelection, { kind: 'single' }>,
  fingerprint: string,
): Promise<void> {
  if (
    !isStillResolving(fingerprint) ||
    currentHomeLinkFingerprint(selection.key) !== fingerprint
  ) {
    return;
  }
  const state = useHomeComposerStore.getState();
  const generation = ++requestGeneration;
  const check: TrackerCheck = {
    fingerprint,
    apartFromTracker: currentHomeLinkFingerprint(selection.key, 'ignored'),
  };
  trackerCheck = selection.bareIdentifier ? check : null;
  const finishTrackerCheck = (): void => {
    if (trackerCheck !== check) return;
    keepsTrackerCheck(selection.key, currentHomeLinkFingerprint(selection.key));
    trackerCheck = null;
  };
  let resolution: HomeLinkResolution;
  try {
    resolution = await resolveHomeLink(
      selection,
      {
        ...currentHomeLinkResolveContext(
          state.workspaceId,
          state.workspaceSelectionExplicit,
        ),
        onIssueTrackerChecked: finishTrackerCheck,
      },
      createHomeLinkResolveDeps(),
    );
  } catch {
    resolution = {
      status: 'blocked',
      message: 'Couldn’t check this link.',
      actions: [{ kind: 'retry' }],
    };
  }
  const currentState = useHomeComposerStore.getState();
  const currentSelection = selectHomeLink(
    currentState.text,
    currentState.dismissedLinkKeys,
    currentState.chosenLinkKey,
  );
  if (
    generation !== requestGeneration ||
    !isStillResolving(check.fingerprint) ||
    currentHomeLinkFingerprint(selection.key) !== check.fingerprint ||
    currentSelection.kind !== 'single' ||
    currentSelection.key !== selection.key
  )
    return;
  applyResolution(selection.key, check.fingerprint, resolution);
}

export function syncHomeLinkTarget(): HomeLinkSelection {
  const store = useHomeComposerStore.getState();
  if (store.mode !== 'chat' || isHomeCloudTarget(store.workspaceId)) {
    requestGeneration += 1;
    store.clearLinkSendError();
    if (store.linkTarget.status !== 'idle') {
      store.setLinkTarget(IDLE_HOME_LINK_TARGET);
    }
    return { kind: 'none', referenceKeys: [] };
  }

  const initial = selectHomeLink(
    store.text,
    store.dismissedLinkKeys,
    store.chosenLinkKey,
  );
  if (
    store.linkChoices !== null &&
    !initial.referenceKeys.includes(store.linkChoices.referenceKey)
  ) {
    useHomeComposerStore.setState({ linkChoices: null });
  }
  const pruned = pruneDismissedHomeLinkKeys(
    store.dismissedLinkKeys,
    initial.referenceKeys,
  );
  if (pruned.length !== store.dismissedLinkKeys.length) {
    store.setDismissedLinkKeys(pruned);
  }
  if (
    store.chosenLinkKey !== null &&
    !initial.referenceKeys.includes(store.chosenLinkKey)
  ) {
    store.chooseLinkReference(null);
  }
  const selection = selectHomeLink(
    store.text,
    pruned,
    initial.referenceKeys.includes(store.chosenLinkKey ?? '')
      ? store.chosenLinkKey
      : null,
  );

  const { linkTarget } = useHomeComposerStore.getState();
  if (linkTarget.status === 'submitting') return selection;
  if (selection.kind === 'none') {
    requestGeneration += 1;
    store.clearLinkSendError();
    if (linkTarget.status !== 'idle') {
      store.setLinkTarget(IDLE_HOME_LINK_TARGET);
    }
    return selection;
  }
  store.clearLinkSendError(
    ({ linkKey }) => linkKey !== undefined && linkKey !== selection.key,
  );

  const fingerprint = currentHomeLinkFingerprint(selection.key);
  if (linkTarget.status !== 'idle' && linkTarget.fingerprint === fingerprint) {
    return selection;
  }
  if (keepsTrackerCheck(selection.key, fingerprint)) return selection;
  trackerCheck = null;
  if (selection.kind === 'ambiguous') {
    applyResolution(
      selection.key,
      fingerprint,
      ambiguousHomeLinkResolution(selection),
    );
    return selection;
  }

  const previousPlan = previousPlanOf(selection.key);
  store.setLinkTarget({
    status: 'resolving',
    key: selection.key,
    fingerprint,
    ...(previousPlan ? { previousPlan } : {}),
  });
  requestGeneration += 1;
  if (pendingTimer !== null) clearTimeout(pendingTimer);
  pendingTimer = setTimeout((): void => {
    pendingTimer = null;
    void runResolution(selection, fingerprint);
  }, HOME_LINK_RESOLVE_DEBOUNCE_MS);
  return selection;
}

async function clearGitHubSendErrorOnceConnected(): Promise<void> {
  const failure = currentLinkSendFailure(useHomeComposerStore.getState());
  if (!failure?.needsGitHub) return;
  if ((await probeGitHubConnected()) !== 'connected') return;
  useHomeComposerStore
    .getState()
    .clearLinkSendError((current) => current.failure === failure.failure);
}

function connectedSiteCount(sites: readonly { state: string }[]): number {
  return sites.filter(({ state }) => state === 'connected').length;
}

let watchingConnections = false;

function watchConnections(): void {
  if (watchingConnections) return;
  watchingConnections = true;
  subscribeToConnectionChange(GITHUB_CONNECTION_CHANGED_EVENT, () => {
    connectionGeneration += 1;
    void clearGitHubSendErrorOnceConnected();
    syncHomeLinkTarget();
  });
  subscribeToConnectionChange(LINEAR_CONNECTION_CHANGED_EVENT, (connected) => {
    connectionGeneration += 1;
    if (connected)
      useHomeComposerStore
        .getState()
        .clearLinkSendError(
          ({ connectTracker }) => connectTracker === LINEAR_ISSUE_TRACKER.id,
        );
    syncHomeLinkTarget();
  });
  useJiraSitesStore.subscribe(({ sites }, previous) => {
    if (sites === previous.sites) return;
    connectionGeneration += 1;
    const connected = connectedSiteCount(sites);
    const lostSite = previous.sites.some(
      (before) => !sites.some(({ site }) => site === before.site),
    );
    if (
      connected > 0 &&
      connected >= connectedSiteCount(previous.sites) &&
      !lostSite
    )
      useHomeComposerStore
        .getState()
        .clearLinkSendError(
          ({ connectTracker }) => connectTracker === JIRA_ISSUE_TRACKER.id,
        );
    syncHomeLinkTarget();
  });
}

export type HomeLinkSendGate =
  | { kind: 'none' }
  | { kind: 'stop'; message: string }
  | { kind: 'ready'; key: string; fingerprint: string; plan: HomeLinkPlan };

function evaluateHomeLinkSend(selection: HomeLinkSelection): HomeLinkSendGate {
  if (selection.kind === 'none') return { kind: 'none' };
  const { linkTarget } = useHomeComposerStore.getState();
  const current =
    linkTarget.status !== 'idle' &&
    linkTarget.key === selection.key &&
    linkTarget.fingerprint === currentHomeLinkFingerprint(selection.key);
  if (current && linkTarget.status === 'inactive') return { kind: 'none' };
  if (current && linkTarget.status === 'ready') {
    return {
      kind: 'ready',
      key: linkTarget.key,
      fingerprint: linkTarget.fingerprint,
      plan: linkTarget.plan,
    };
  }
  if (linkTarget.status === 'blocked') {
    return {
      kind: 'stop',
      message: 'Resolve the link above, or dismiss it to send this as a chat.',
    };
  }
  return {
    kind: 'stop',
    message:
      'Checking the link above. Send again once its destination appears, or dismiss it to send this as a chat.',
  };
}

export function gateHomeLinkSend():
  | HomeLinkSendGate
  | { kind: 'settle'; settle: () => Promise<HomeLinkSendGate> } {
  const selection = syncHomeLinkTarget();
  const pending = useHomeComposerStore.getState().linkTarget;
  if (
    selection.kind === 'single' &&
    selection.bareIdentifier &&
    pending.status === 'resolving'
  ) {
    return {
      kind: 'settle',
      settle: async (): Promise<HomeLinkSendGate> => {
        if (pendingTimer !== null) clearTimeout(pendingTimer);
        pendingTimer = null;
        await runResolution(selection, pending.fingerprint);
        const result = evaluateHomeLinkSend(syncHomeLinkTarget());
        return result.kind === 'ready'
          ? {
              kind: 'stop',
              message:
                'Check the destination above, then send again to create the worktree.',
            }
          : result;
      },
    };
  }
  return evaluateHomeLinkSend(selection);
}

export function useHomeLinkTargetSync(): void {
  const {
    text,
    mode,
    workspaceId,
    workspaceSelectionExplicit,
    dismissedLinkKeys,
    chosenLinkKey,
    linkRetryGeneration,
  } = useHomeComposerStore(
    useShallow((s) => ({
      text: s.text,
      mode: s.mode,
      workspaceId: s.workspaceId,
      workspaceSelectionExplicit: s.workspaceSelectionExplicit,
      dismissedLinkKeys: s.dismissedLinkKeys,
      chosenLinkKey: s.chosenLinkKey,
      linkRetryGeneration: s.linkRetryGeneration,
    })),
  );
  const homeScope = useHomeScope();
  const scopingContext = useSidebarScopingContext();
  const issueTracker = useProjectIssueTracker(workspaceId);
  const issueTrackerUndecided = useIsProjectIssueTrackerUndecided(workspaceId);
  const jiraOffered = useJiraEnabled();
  useJiraSites();

  useEffect(watchConnections, []);

  useEffect(() => {
    syncHomeLinkTarget();
  }, [
    text,
    mode,
    workspaceId,
    workspaceSelectionExplicit,
    dismissedLinkKeys,
    chosenLinkKey,
    linkRetryGeneration,
    homeScope,
    scopingContext,
    issueTracker,
    issueTrackerUndecided,
    jiraOffered,
  ]);
}
