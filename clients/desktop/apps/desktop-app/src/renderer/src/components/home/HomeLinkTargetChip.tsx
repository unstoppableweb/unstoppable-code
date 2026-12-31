import type { JSX } from 'react';
import { useShallow } from 'zustand/shallow';
import {
  LinkTargetChip,
  type LinkTargetChipAction,
  type LinkTargetChipChoice,
} from '@canopy/ui-shared/components';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import { cancelHomeLinkSubmission } from './homeSend';
import {
  currentHomeLinkResolveContext,
  createHomeLinkResolveDeps,
  homeProjectSwitchBlocker,
} from './homeLinkTargetHost';
import {
  currentHomeLinkFingerprint,
  syncHomeLinkTarget,
} from './homeLinkTargetSync';
import { switchContextForWorkspace } from '@/lib/contextScope';
import { isProjectIssueTrackerUndecided } from '@/lib/projectIssueTracker';
import {
  describeHomeLinkPlan,
  selectHomeLink,
  resolveHomeLink,
  type HomeLinkAction,
  type HomeLinkPlan,
} from './homeLinkTarget';
import { openGitHubSettings } from '@/lib/navigation/settings-destinations';
import {
  connectIssueTrackerLabel,
  openIssueTrackerSettings,
} from '@/lib/issueTrackers';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import {
  homeLinkChoicesFor,
  type HomeLinkProjectDecision,
} from './homeLinkChoices';
import { useGitHubConnectOfferStore } from '@/stores/githubConnectOfferStore';

interface HomeLinkTargetChipProps {
  onChooseProject: () => void;
}

function actionLabel(action: HomeLinkAction): string {
  switch (action.kind) {
    case 'retry':
      return 'Try again';
    case 'connect-github':
    case 'sign-in-github':
      return 'Connect GitHub';
    case 'connect-issue-tracker':
      return connectIssueTrackerLabel(action.providerId);
    case 'choose-project':
      return 'Choose project';
    case 'add-new-project':
      return 'Add as new project';
    case 'use-project':
    case 'choose-reference':
    case 'choose-attachment':
    case 'switch-context':
      return action.label;
  }
}

function actionId(action: HomeLinkAction): string {
  switch (action.kind) {
    case 'use-project':
      return `use-project-${action.workspaceId}`;
    case 'choose-reference':
    case 'choose-attachment':
      return `choose-reference-${action.key}`;
    case 'switch-context':
      return `switch-context-${action.workspaceId}`;
    case 'connect-issue-tracker':
      return `connect-${action.providerId}`;
    default:
      return action.kind;
  }
}

export function HomeLinkTarget({
  onChooseProject,
}: HomeLinkTargetChipProps): JSX.Element | null {
  const { linkTarget, linkChoices, mode } = useHomeComposerStore(
    useShallow((s) => ({
      linkTarget: s.linkTarget,
      linkChoices: s.linkChoices,
      mode: s.mode,
    })),
  );
  const canChangeStartPoint = useFeatureFlagsStore((s) =>
    s.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira.key),
  );
  if (
    mode !== 'chat' ||
    linkTarget.status === 'idle' ||
    linkTarget.status === 'inactive'
  ) {
    return null;
  }

  const runAction = async (action: HomeLinkAction): Promise<void> => {
    const store = useHomeComposerStore.getState();
    switch (action.kind) {
      case 'retry':
        store.retryLinkTarget();
        return;
      case 'sign-in-github':
        if (
          useGitHubConnectOfferStore.getState().requestOffer({
            kind: 'home-link-add-project',
            operationId: crypto.randomUUID(),
            resume: 'resolve',
          }) === 'busy'
        )
          store.retryLinkTarget();
        return;
      case 'connect-github':
        openGitHubSettings();
        return;
      case 'connect-issue-tracker':
        openIssueTrackerSettings(action.providerId);
        return;
      case 'choose-project':
        onChooseProject();
        return;
      case 'use-project':
      case 'switch-context': {
        if (linkTarget.status !== 'blocked' || store.linkContextSwitchPending)
          return;
        const selection = selectHomeLink(
          store.text,
          store.dismissedLinkKeys,
          store.chosenLinkKey,
        );
        const context = currentHomeLinkResolveContext(action.workspaceId, true);
        const decision: HomeLinkProjectDecision = {
          kind: 'use-project',
          projectId: action.workspaceId,
          ...(action.kind === 'use-project' && action.leavesLinks
            ? { leavesLinks: true }
            : {}),
        };
        const project = [
          ...context.projects,
          ...context.otherScopeProjects,
        ].find((candidate) => candidate.id === action.workspaceId);
        if (!project) {
          store.retryLinkTarget();
          return;
        }
        const isElsewhere = context.otherScopeProjects.includes(project);
        const resolution = await resolveHomeLink(
          selection,
          {
            ...context,
            ...(isElsewhere
              ? { projects: [project], otherScopeProjects: [] }
              : {}),
            choices: {
              ...homeLinkChoicesFor(context.choices, linkTarget.key),
              project: decision,
            },
          },
          createHomeLinkResolveDeps(),
        );
        if (
          currentHomeLinkFingerprint(linkTarget.key) !== linkTarget.fingerprint
        )
          return;
        const isTrackerUnchecked =
          selection.kind === 'single' &&
          selection.bareIdentifier &&
          isProjectIssueTrackerUndecided(project.id);
        const isDestination =
          resolution.status === 'ready'
            ? resolution.plan.kind === 'existing-project'
            : resolution.status === 'blocked' &&
              (isTrackerUnchecked ||
                resolution.actions.some(
                  ({ kind }) => kind === 'choose-attachment',
                ));
        if (!isDestination) {
          if (resolution.status === 'blocked')
            store.setLinkTarget({
              ...linkTarget,
              ...resolution,
              actions: resolution.actions.filter(
                ({ kind }) => !isElsewhere || kind !== 'add-new-project',
              ),
            });
          return;
        }
        const current = useHomeComposerStore.getState();
        const blocker = homeProjectSwitchBlocker(action.workspaceId);
        if (blocker !== null) {
          current.setLinkSendError(`${blocker}, or dismiss the link.`);
          return;
        }
        if (isElsewhere) {
          useHomeComposerStore.setState({ linkContextSwitchPending: true });
          try {
            if (!(await switchContextForWorkspace(action.workspaceId))) return;
            const latest = useHomeComposerStore.getState();
            if (
              latest.draftGeneration !== current.draftGeneration ||
              latest.linkDraftRevision !== current.linkDraftRevision ||
              latest.workspaceId !== current.workspaceId ||
              latest.attachments !== current.attachments ||
              latest.fileReferences !== current.fileReferences ||
              latest.scheduledSendDraft !== current.scheduledSendDraft ||
              latest.dismissedLinkKeys !== current.dismissedLinkKeys ||
              latest.chosenLinkKey !== current.chosenLinkKey ||
              latest.linkChoices !== current.linkChoices ||
              latest.pluginSelections !== current.pluginSelections ||
              latest.executionHarness !== current.executionHarness
            )
              return;
            store.selectWorkspace(action.workspaceId, {
              explicit: true,
              preserveDraft: true,
            });
          } finally {
            useHomeComposerStore.setState({ linkContextSwitchPending: false });
          }
        } else if (current.workspaceId === action.workspaceId)
          store.markWorkspaceSelectionExplicit();
        else
          store.selectWorkspace(action.workspaceId, {
            explicit: true,
            preserveDraft: true,
          });
        store.decideLinkProject(decision, linkTarget.key);
        syncHomeLinkTarget();
        return;
      }
      case 'add-new-project':
        if (action.issueProjectId !== undefined)
          store.decideLinkProject(
            { kind: 'add-repository', projectId: action.issueProjectId },
            linkTarget.key,
          );
        store.markWorkspaceSelectionInherited();
        return;
      case 'choose-reference':
        store.chooseLinkReference(action.key);
        return;
      case 'choose-attachment':
        store.chooseLinkStartPoint(
          { issueKey: action.issueKey, key: action.key },
          linkTarget.key,
        );
        return;
    }
  };

  const dismiss = (): void => {
    const { text, dismissedLinkKeys, chosenLinkKey, dismissLinkReferences } =
      useHomeComposerStore.getState();
    dismissLinkReferences(
      selectHomeLink(text, dismissedLinkKeys, chosenLinkKey).referenceKeys,
    );
  };

  const choiceOf = (plan: HomeLinkPlan): LinkTargetChipChoice | undefined => {
    const { startPoints } = plan;
    return canChangeStartPoint && startPoints && startPoints.options.length > 1
      ? {
          label: 'Change',
          selectedKey: startPoints.selectedKey,
          options: startPoints.options,
          onChange: (key): void =>
            useHomeComposerStore
              .getState()
              .chooseLinkStartPoint(
                { issueKey: startPoints.issueKey, key },
                linkTarget.key,
              ),
        }
      : undefined;
  };

  const changedChoiceOf = (
    plan: HomeLinkPlan,
  ): LinkTargetChipChoice | undefined => {
    const choice = choiceOf(plan);
    const changed = homeLinkChoicesFor(
      linkChoices,
      linkTarget.key,
    ).startPoints.find(
      ({ issueKey }) => issueKey === plan.startPoints?.issueKey,
    );
    return choice && changed && changed.key !== choice.selectedKey
      ? { ...choice, selectedKey: changed.key }
      : undefined;
  };

  if (linkTarget.status === 'resolving') {
    return (
      <LinkTargetChip
        data-testid="home-link-target"
        status="resolving"
        label="Checking link…"
        choice={linkTarget.previousPlan && choiceOf(linkTarget.previousPlan)}
        onDismiss={dismiss}
      />
    );
  }
  if (linkTarget.status === 'blocked') {
    const actions: LinkTargetChipAction[] = linkTarget.actions.map(
      (action) => ({
        id: actionId(action),
        label: actionLabel(action),
        onSelect: (): void => {
          void runAction(action).catch((): void =>
            useHomeComposerStore.getState().retryLinkTarget(),
          );
        },
      }),
    );
    return (
      <LinkTargetChip
        data-testid="home-link-target"
        status="blocked"
        label={linkTarget.message}
        actions={actions}
        choice={
          linkTarget.previousPlan && changedChoiceOf(linkTarget.previousPlan)
        }
        onDismiss={dismiss}
      />
    );
  }
  const description = describeHomeLinkPlan(linkTarget.plan);
  if (linkTarget.status === 'submitting') {
    return (
      <LinkTargetChip
        data-testid="home-link-target"
        status="submitting"
        label={linkTarget.progress}
        detail={description.label}
        actions={
          linkTarget.canCancel
            ? [
                {
                  id: 'cancel',
                  label: 'Cancel creation',
                  onSelect: cancelHomeLinkSubmission,
                },
              ]
            : []
        }
      />
    );
  }
  return (
    <LinkTargetChip
      data-testid="home-link-target"
      status="ready"
      label={description.label}
      detail={description.detail}
      choice={choiceOf(linkTarget.plan)}
      onDismiss={dismiss}
    />
  );
}
