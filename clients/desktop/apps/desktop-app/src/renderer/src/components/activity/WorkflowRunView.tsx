import { useEffect, useState, type ComponentProps, type JSX } from 'react';
import type {
  ActivityReadWorkflowAgentTranscriptResponse,
  WorkflowRunState,
} from '@canopy/desktop-shared/types';
import {
  WorkflowAgentTranscriptFallback,
  WorkflowRunView as SharedWorkflowRunView,
} from '@canopy/ui-app/workflow-run';
import { LoadingSpinner } from '../shared/loading/spinners/LoadingSpinner';
import { TranscriptViewer } from '../chat/TranscriptViewer';

/**
 * Lazily loads and renders a workflow sub-agent's transcript. Used as the
 * `subBlocks` of `AgentBlockCard`, which only mounts its sub-blocks once the
 * card is expanded — so the transcript fetch happens on first expand.
 */
export function WorkflowAgentTranscript({
  agentId,
  transcriptDir,
  resultPreview,
  readAgentTranscript,
}: {
  agentId: string;
  transcriptDir: string | undefined;
  resultPreview: string | undefined;
  /**
   * Reads the agent's transcript elsewhere, such as a paired chat's computer
   * by its ids (CAN-9219). Without it, this computer reads `transcriptDir`.
   */
  readAgentTranscript?: (
    agentId: string,
  ) => Promise<ActivityReadWorkflowAgentTranscriptResponse>;
}): JSX.Element {
  const [lines, setLines] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const read = readAgentTranscript
      ? readAgentTranscript(agentId)
      : transcriptDir
        ? window.api.activity.readWorkflowAgentTranscript({
            transcriptDir,
            agentId,
          })
        : undefined;
    if (!read) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void read
      .then((res) => {
        if (cancelled) return;
        setLines(res.lines);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setLines([]);
        setLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [agentId, transcriptDir, readAgentTranscript]);

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-2 text-xs fg-secondary">
        <LoadingSpinner tone="active" /> Loading transcript…
      </div>
    );
  }
  if (lines && lines.length > 0) {
    return (
      <TranscriptViewer
        transcriptKey={`wf-agent-${agentId}`}
        lines={lines}
        providerHint="claude"
        closeOpenTurnAtEnd
        emptyMessage="No transcript available."
        className="max-h-90 overflow-auto"
      />
    );
  }
  return <WorkflowAgentTranscriptFallback resultPreview={resultPreview} />;
}

/** The shared run view, with each agent's transcript read from this computer. */
export function WorkflowRunView({
  run,
  transcriptDir,
  loading,
  markdownOptions,
}: {
  run: WorkflowRunState | null;
  transcriptDir: string | undefined;
  loading: boolean;
  /** How the result's Markdown renders, such as a chat's image checks. */
  markdownOptions?: ComponentProps<
    typeof SharedWorkflowRunView
  >['markdownOptions'];
}): JSX.Element {
  return (
    <SharedWorkflowRunView
      run={run}
      loading={loading}
      markdownOptions={markdownOptions}
      renderAgentTranscript={(agentId, resultPreview) => (
        <WorkflowAgentTranscript
          agentId={agentId}
          transcriptDir={transcriptDir}
          resultPreview={resultPreview}
        />
      )}
    />
  );
}
