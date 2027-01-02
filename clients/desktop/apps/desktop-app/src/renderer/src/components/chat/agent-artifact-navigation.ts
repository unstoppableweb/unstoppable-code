import type { AppNavigationRequest } from '@canopy/desktop-shared/types';
import { normalizeCapabilityHttpsUrl } from '@canopy/protocol/agent-artifacts';
import { unifiedEntryIdForRef } from '@canopy/ui-app/capability';
import { requestDecisionFocus } from '@canopy/ui-app/bots/decisions';
import { requestAgentEditor } from '@/lib/agents/agent-editor-request';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  failureDetails,
  raiseActionFailure,
  type ActionFailureInput,
  type ActionFailurePlace,
} from '@/stores/actionFailureStore';
import { useGitHubStore } from '@/stores/githubStore';
import { detectChatStoreSurface } from '@/stores/chat/surface';
import { openPipelineExecutionFromUi } from '@/lib/panels/open-pipeline-execution';
import { readRemoteControlContext } from '@/stores/remoteControlStore';
import { useChatStore } from '@/stores/chatStore';
import { openChatTurnDestination } from '@/components/automations/resolveAutomationRunDestination';

const OPEN_FAILED = "Couldn't open this item.";

export function raiseCardFailure(
  origin: ActionFailurePlace | undefined,
  failure: ActionFailureInput,
): void {
  if (origin !== undefined) {
    raiseActionFailure(origin, failure);
    return;
  }
  const { message, details, caught } = failure;
  useGitHubStore.getState().addToast(message, 'error', undefined, {
    ...(caught === undefined ? {} : { caught }),
    ...(details ? { copyDetails: details } : {}),
  });
}

export async function openAgentArtifactNavigation(
  target: AppNavigationRequest,
  origin?: ActionFailurePlace,
): Promise<void> {
  const reportFailure = (
    reason: Pick<ActionFailureInput, 'caught' | 'details'>,
  ): void =>
    raiseCardFailure(origin, {
      source: 'agent-artifact-open',
      message: OPEN_FAILED,
      ...reason,
      retry: () => openAgentArtifactNavigation(target, origin),
    });
  try {
    if (
      target.kind === 'github_workflow_run' &&
      readRemoteControlContext().mode === 'remote'
    ) {
      window.open(target.htmlUrl, '_blank', 'noopener,noreferrer');
      return;
    }
    if (detectChatStoreSurface() === 'app-advisor') {
      const response = await window.api.appAdvisor.openAgentArtifact(target);
      if (!response.ok) {
        reportFailure({ details: response.error.message });
      }
      return;
    }
    const navigation = useNavigationStore.getState();
    switch (target.kind) {
      case 'pipeline_editor': {
        if (target.source === 'shared' && target.sharedRemoteId) {
          navigation.openPipelineEdit({
            pipelineId: null,
            sharedRemoteId: target.sharedRemoteId,
          });
          return;
        }
        if (
          target.source === 'project' &&
          target.projectId &&
          target.worktreeId
        ) {
          const cwd = await window.api.getWorktreePath({
            projectId: target.projectId,
            worktreeId: target.worktreeId,
            ...(target.repoId ? { repoId: target.repoId } : {}),
          });
          const result = await window.pipelines.discoverProject(cwd);
          const pipeline = result.data?.find(
            (candidate) => candidate.id === target.pipelineId,
          );
          if (!result.success || !pipeline?.filePath) {
            throw new Error(
              result.error ??
                `Project workflow ${target.pipelineId} not found.`,
            );
          }
          navigation.openPipelineEdit({
            pipelineId: target.pipelineId,
            cwd,
            filePath: pipeline.filePath,
            worktree: {
              projectId: target.projectId,
              worktreeId: target.worktreeId,
            },
          });
          return;
        }
        navigation.openPipelineEdit({
          pipelineId: target.pipelineId,
          ...(target.source === 'bundled' ||
          target.source === 'user' ||
          target.source === 'curated'
            ? { source: target.source }
            : {}),
        });
        return;
      }
      case 'pipeline_execution':
        await openPipelineExecutionFromUi({
          executionId: target.executionId,
          owner: { projectId: target.projectId, worktreeId: target.worktreeId },
          ...(target.jobId ? { target: { jobId: target.jobId } } : {}),
        });
        return;
      case 'worktree_chat':
        if (target.chatId !== undefined) {
          const result = await openChatTurnDestination({
            projectId: target.projectId,
            worktreeId: target.worktreeId,
            chatId: target.chatId,
          });
          if (!result.ok) throw new Error(result.error);
          return;
        }
        navigation.navigate('main');
        useChatStore
          .getState()
          .selectWorktree(target.projectId, target.worktreeId);
        return;
      case 'installed_skill':
        navigation.openSkillViewer({
          kind: 'installed',
          sourceId: target.sourceId,
          skillName: target.skillName,
          ...(target.filePath ? { filePath: target.filePath } : {}),
        });
        return;
      case 'shared_skill':
        navigation.openSkillViewer({
          kind: 'shared',
          skillId: target.skillId,
        });
        return;
      case 'automation_editor':
        navigation.openAutomationEdit({
          activityId: target.activityId,
          ...(target.section ? { section: target.section } : {}),
          ...(target.runId ? { runId: target.runId } : {}),
        });
        return;
      case 'agent_editor':
        requestAgentEditor(target.agentId);
        return;
      case 'shared_agent':
        navigation.openPluginsNavigation({
          kind: 'entry-detail',
          entryId: `agent:shared:${target.agentId}`,
        });
        return;
      case 'capability_entry': {
        const entryId = unifiedEntryIdForRef(target.entry);
        if (!entryId) throw new Error('This item cannot be opened here.');
        navigation.openPluginsNavigation({ kind: 'entry-detail', entryId });
        return;
      }
      case 'external_url': {
        const url = normalizeCapabilityHttpsUrl(target.url);
        if (!url) throw new Error('This link cannot be opened.');
        await window.api.browser.openLink({ url });
        return;
      }
      case 'github_workflow_run':
        await window.api.browser.openLink({ url: target.htmlUrl });
        return;
      case 'bot_decision':
        requestDecisionFocus({ decisionId: target.decisionId });
        navigation.navigate('decisions');
    }
  } catch (cause) {
    reportFailure(failureDetails(cause));
  }
}
