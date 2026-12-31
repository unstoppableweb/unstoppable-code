import type { JSX } from 'react';
import { useShallow } from 'zustand/shallow';
import { Button, Notice } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { issueTrackerLabel } from '@canopy/protocol/issue-trackers';
import { useProjectsUsingIssueTracker } from '@/lib/projectIssueTracker';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import {
  pickedIssueInDraft,
  useHomeComposerStore,
} from '@/stores/homeComposerStore';
import { homeProjectSwitchBlocker } from './homeLinkTargetHost';
import { useHomeScope } from './homeScope';

const SUGGESTED_PROJECTS_MAX = 3;

function switchToProject(workspaceId: string): void {
  const composer = useHomeComposerStore.getState();
  const blocker = homeProjectSwitchBlocker(workspaceId);
  if (blocker !== null) {
    composer.setSendError(`${blocker}.`);
    return;
  }
  const { branchTarget } = composer;
  composer.selectWorkspace(workspaceId, {
    explicit: true,
    preserveDraft: true,
  });
  if (branchTarget.kind === 'issue') composer.setBranchTarget(branchTarget);
}

export function HomeIssueProjectSuggestion(): JSX.Element | null {
  const { projects } = useHomeScope();
  const {
    pickedIssue,
    isBranchTarget,
    workspaceId,
    explicit,
    mode,
    setPickedIssue,
  } = useHomeComposerStore(
    useShallow((s) => ({
      pickedIssue: pickedIssueInDraft(s),
      isBranchTarget: s.branchTarget.kind === 'issue',
      workspaceId: s.workspaceId,
      explicit: s.workspaceSelectionExplicit,
      mode: s.mode,
      setPickedIssue: s.setPickedIssue,
    })),
  );
  const suggestible = explicit || mode !== 'chat' ? null : pickedIssue;
  const trackedBy = useProjectsUsingIssueTracker(projects, suggestible);
  if (suggestible === null) return null;
  const using = trackedBy.filter(
    (project) => !isBranchTarget || project.type !== 'cowork',
  );
  if (using.length === 0 || using.some((project) => project.id === workspaceId))
    return null;
  const label = issueTrackerLabel(suggestible.providerId);
  return (
    <Notice
      intent="neutral"
      shape="row"
      data-testid="home-issue-project-suggestion"
      onDismiss={(): void => setPickedIssue(null)}
      actions={using.slice(0, SUGGESTED_PROJECTS_MAX).map((project) => (
        <Button
          key={project.id}
          variant="secondary"
          data-testid={`home-issue-project-suggestion-${project.id}`}
          onClick={(): void => switchToProject(project.id)}
        >
          <span className={REPLAY_MASK_CLASS}>
            {`Use ${getWorkspaceDisplayName(project)}`}
          </span>
        </Button>
      ))}
    >
      <span className={REPLAY_MASK_CLASS}>
        {using.length === 1
          ? `${suggestible.identifier} is in ${label}, which ${getWorkspaceDisplayName(using[0])} uses.`
          : `${suggestible.identifier} is in ${label}. Choose a project that uses it.`}
      </span>
    </Notice>
  );
}
