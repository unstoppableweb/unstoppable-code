import {
  AgentPortError,
  type AgentActionCall,
  type AgentExperimentChoiceResult,
  type AgentExperimentsPort,
  type AgentExperimentWriteResult,
} from '@canopy/agent-actions';
import { readDesktopLocalSandboxChoice } from '@canopy/core-platform/local-sandbox/labs-choice';
import {
  LOCAL_SANDBOX_EXPERIMENT_ID,
  type LabsExperimentChoiceRequest,
} from '@canopy/protocol/experiments';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import { getLabsExperimentsService } from '../services/labs-experiments-runtime';
import { LabsExperimentError } from '../services/labs-experiments-service';
import { getDataDir } from '../lib/paths';
import { requestApprovalDecision } from '../approvals/prompt-bridge';
import { cancelApproval } from '../approvals/pending-approvals';
import {
  CanopyCloudClientError,
  isTransientCanopyCloudFailure,
} from '../canopy-cloud/client';

async function approveLocalSandboxChoice(
  enabled: boolean,
  call: AgentActionCall<CanopyInjectedToolRuntime>,
): Promise<void> {
  const scope = call.scope;
  if (!scope)
    throw new AgentPortError(
      'authorization_conflict',
      'Local sandbox changes require your approval.',
    );
  const { signal } = call;
  signal?.throwIfAborted();
  let requestId: string | undefined;
  const cancel = (): void => {
    if (requestId) cancelApproval(requestId, 'experiment_update_cancelled');
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const title = enabled
      ? 'Turn on Local sandbox?'
      : 'Turn off Local sandbox?';
    const result = await requestApprovalDecision({
      sessionKey: `${scope.workspaceId}/${scope.worktreeId}/${scope.chatId}`,
      localWindowOnly: true,
      getWindow: () =>
        call.host.worktreeActionRuntime?.getWindow() ??
        call.host.approvalWindow?.() ??
        null,
      timeoutMs: 120_000,
      event: {
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
        chatId: scope.chatId,
        provider: 'claude',
        ...(call.toolUseId ? { toolUseId: call.toolUseId } : {}),
        title,
        details: {
          kind: 'tool',
          toolName: 'experiments.set_enabled',
          inputSummary: title,
        },
      },
      revalidate: () => Promise.resolve('prompt'),
      onRegistered: (id) => {
        requestId = id;
        if (signal?.aborted) cancel();
      },
    });
    if (
      result.kind !== 'decision' ||
      result.by !== 'client' ||
      result.decision.behavior !== 'allow' ||
      signal?.aborted
    )
      throw new AgentPortError(
        'authorization_conflict',
        'The Local sandbox change was not approved.',
      );
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

export const desktopExperimentsPort: AgentExperimentsPort<CanopyInjectedToolRuntime> =
  {
    getChoice: async (): Promise<AgentExperimentChoiceResult> => {
      try {
        return await readDesktopLocalSandboxChoice(getDataDir());
      } catch {
        throw new AgentPortError(
          'surface_unavailable',
          'Saved experiment choices could not be read.',
        );
      }
    },
    setEnabled: async (
      request: LabsExperimentChoiceRequest,
      call,
    ): Promise<AgentExperimentWriteResult> => {
      try {
        if (request.experimentId === LOCAL_SANDBOX_EXPERIMENT_ID)
          await approveLocalSandboxChoice(request.enabled, call);
        const snapshot = await getLabsExperimentsService().setChoice(request);
        const entry = snapshot.experiments.find(
          (entry) => entry.id === request.experimentId,
        );
        if (!entry || entry.choice === null)
          throw new AgentPortError(
            'execution_failed',
            'Experiment choice was not committed.',
          );
        return {
          experimentId: entry.id,
          storedChoice: entry.choice,
          effectiveEnabledAtCommit: entry.enabled,
          listedAtCommit: entry.listed,
          generationAtCommit: snapshot.generation,
          revisionAtCommit: snapshot.revision,
        };
      } catch (error) {
        if (error instanceof LabsExperimentError)
          throw new AgentPortError(
            error.code,
            error.message,
            error.code === 'surface_unavailable',
          );
        if (error instanceof CanopyCloudClientError)
          throw new AgentPortError(
            isTransientCanopyCloudFailure(error)
              ? 'surface_unavailable'
              : 'execution_failed',
            error.message,
            isTransientCanopyCloudFailure(error),
          );
        if (error instanceof AgentPortError) throw error;
        throw new AgentPortError(
          'execution_failed',
          error instanceof Error
            ? error.message
            : 'Could not persist experiment choice.',
        );
      }
    },
  };
