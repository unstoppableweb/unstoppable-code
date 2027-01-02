import { useMemo, useState, type JSX } from 'react';
import {
  RepoRulesReview,
  repoRulesAppliedToastCopy,
  type RepoRulesOfferOutcome,
} from '@canopy/ui-app/repo-rules';
import { DialogModal } from '@/components/shared/DialogModal';
import { brandText } from '@/lib/brand';
import {
  captureRepoRulesReviewOrigin,
  retargetHomeAfterRepoRulesApplied,
} from '@/lib/repoRulesHomeRetarget';
import { useGitHubStore } from '@/stores/githubStore';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  useRepoRulesModalStore,
  repoRulesOfferEligibleIds,
  type RepoRulesModalTarget,
} from '@/stores/repoRulesModalStore';
import { evaluateEditorSetupGate } from './editorSetupCompletionGate';
import {
  recordRepoRulesOfferDecision,
  recordRepoRulesSave,
} from './repoRulesOfferCompletion';

interface RepoRulesModalProps {
  target: RepoRulesModalTarget;
  onClose: () => void;
}

export function RepoRulesModal({
  target,
  onClose,
}: RepoRulesModalProps): JSX.Element {
  const projects = useProjectsStore((state) => state.projects);
  const [origin] = useState(() => captureRepoRulesReviewOrigin(target.source));
  const offer = useRepoRulesModalStore((state) => state.offer);
  const codeProjects = useMemo(
    () =>
      projects
        .filter((project) => project.type !== 'cowork')
        .map((project) => ({ id: project.id, name: project.name })),
    [projects],
  );
  const eligibleIds = useMemo(
    () => new Set(codeProjects.map((project) => project.id)),
    [codeProjects],
  );
  const [offerFlow] = useState(
    () =>
      offer !== null &&
      target.workspaceId === undefined &&
      (target.workspaceIds !== undefined ||
        (target.source === 'settings' &&
          evaluateEditorSetupGate(
            offer,
            repoRulesOfferEligibleIds(eligibleIds),
          ) === 'pending')),
  );
  const offerMemberIds = offerFlow ? offer?.memberIds : undefined;
  const workspaces = useMemo(
    () =>
      offerMemberIds
        ? codeProjects.filter((project) => offerMemberIds.includes(project.id))
        : codeProjects,
    [codeProjects, offerMemberIds],
  );
  return (
    <DialogModal
      inset="flush"
      onClose={onClose}
      title="Cursor rules"
      subtitle="Use a project's Cursor rules in new chats"
      maxWidth="2xl"
      dataTestId="repo-rules-modal"
    >
      <div className="p-6">
        <RepoRulesReview
          appName={brandText.appName}
          workspaces={workspaces}
          {...(target.workspaceId
            ? { initialWorkspaceId: target.workspaceId }
            : {})}
          onClose={onClose}
          {...(offerFlow && offer
            ? {
                offer: {
                  decisions: offer.decisions,
                  onDecide: (workspaceId, decision): RepoRulesOfferOutcome =>
                    recordRepoRulesOfferDecision(
                      workspaceId,
                      decision,
                      eligibleIds,
                    ),
                },
              }
            : {})}
          onApplied={(result): void => {
            if (!offerFlow) recordRepoRulesSave(result, eligibleIds);
            const { title, message } = repoRulesAppliedToastCopy(result);
            const workspaceName = workspaces.find(
              (workspace) => workspace.id === result.workspaceId,
            )?.name;
            useGitHubStore.getState().addToast(message, 'success', undefined, {
              title,
              ...(workspaceName ? { workspaceName } : {}),
              projectId: result.workspaceId,
              forceInApp: true,
              suppressOsNotification: true,
            });
            retargetHomeAfterRepoRulesApplied(origin, result);
          }}
        />
      </div>
    </DialogModal>
  );
}
