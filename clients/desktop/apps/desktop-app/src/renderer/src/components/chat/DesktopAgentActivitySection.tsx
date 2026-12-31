import { memo, type JSX } from 'react';
import type {
  AgentArtifactReceiptV1,
  GitHubWorkflowRunArtifactReceiptV1,
  PipelineRunArtifactReceiptV1,
} from '@canopy/desktop-shared/types';
import {
  AgentActivitySection,
  TurnAgentArtifacts,
  useAgentArtifactTileHost,
} from '@canopy/ui-app/agent-activity';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import { isCapabilityTileReceipt } from '@canopy/ui-shared/components';
import { AgentArtifactCard } from './AgentArtifactCard';
import { GitHubWorkflowRunArtifactCard } from './GitHubWorkflowRunArtifactCard';
import { PipelineRunArtifactCard } from './PipelineRunArtifactCard';

const NO_MESSAGES: readonly RemoteControlChatMessage[] = [];

interface AgentActivityChatTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

interface DesktopAgentActivitySectionProps {
  artifacts: readonly AgentArtifactReceiptV1[];
  defaultExpanded?: boolean;
  chatTarget?: AgentActivityChatTarget;
  ownerUserMessageId?: string;
}

export const DesktopAgentActivitySection = memo(
  function DesktopAgentActivitySection({
    artifacts,
    defaultExpanded,
    chatTarget,
    ownerUserMessageId,
  }: DesktopAgentActivitySectionProps): JSX.Element | null {
    const pairedTileHost = useAgentArtifactTileHost();
    if (pairedTileHost !== null) {
      return (
        <TurnAgentArtifacts
          messages={NO_MESSAGES}
          receipts={artifacts}
          defaultExpanded={defaultExpanded}
        />
      );
    }
    const artifactItems = artifacts
      .filter(isCapabilityTileReceipt)
      .map((receipt) => (
        <AgentArtifactCard
          key={receipt.dedupeKey}
          receipt={receipt}
          chatTarget={chatTarget}
        />
      ));
    const pipelineRunItems = artifacts
      .filter(
        (receipt): receipt is PipelineRunArtifactReceiptV1 =>
          receipt.kind === 'pipeline_run',
      )
      .map((receipt) => (
        <PipelineRunArtifactCard
          key={receipt.dedupeKey}
          receipt={receipt}
          chatTarget={chatTarget}
        />
      ));
    const githubRunItems = artifacts
      .filter(
        (receipt): receipt is GitHubWorkflowRunArtifactReceiptV1 =>
          receipt.kind === 'github_workflow_run',
      )
      .map((receipt) => (
        <GitHubWorkflowRunArtifactCard
          key={receipt.dedupeKey}
          receipt={receipt}
          chatTarget={chatTarget}
          ownerUserMessageId={ownerUserMessageId}
        />
      ));
    return (
      <AgentActivitySection
        artifactItems={artifactItems}
        pipelineRunItems={pipelineRunItems}
        githubRunItems={githubRunItems}
        defaultExpanded={defaultExpanded}
      />
    );
  },
);
