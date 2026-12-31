import {
  useEffect,
  useMemo,
  useState,
  type ComponentProps,
  type JSX,
} from 'react';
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
import { ChatMarkdownFileTargetContext } from '../chat/chat-markdown-file-target';
import { useWorkflowRun } from '@/hooks/useWorkflowRun';
import { pairedWorkflowAgentTranscriptSource } from '@/stores/chat/paired-computer/workflow-run-seam';
import {
  usePairedWorkflowAgentTranscriptReads,
  usePairedWorkflowRunReads,
} from './usePairedActivityReads';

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
  const [tooLarge, setTooLarge] = useState(false);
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
        setTooLarge(res.tooLarge === true);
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
  return (
    <WorkflowAgentTranscriptFallback
      resultPreview={resultPreview}
      tooLarge={tooLarge}
    />
  );
}

/**
 * The shared run view, with each agent's transcript read from this computer,
 * or through `readAgentTranscript` where given.
 */
export function WorkflowRunView({
  run,
  transcriptDir,
  loading,
  markdownOptions,
  readAgentTranscript,
}: {
  run: WorkflowRunState | null;
  transcriptDir: string | undefined;
  loading: boolean;
  /** How the result's Markdown renders, such as a chat's image checks. */
  markdownOptions?: ComponentProps<
    typeof SharedWorkflowRunView
  >['markdownOptions'];
  readAgentTranscript?: ComponentProps<
    typeof WorkflowAgentTranscript
  >['readAgentTranscript'];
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
          readAgentTranscript={readAgentTranscript}
        />
      )}
    />
  );
}

/**
 * A paired chat's workflow run, read on its computer by the chat's ids
 * (CAN-8572), with its agents' transcripts where that computer serves them
 * (CAN-9219). An older or offline computer leaves the run unread. Its result
 * renders with the chat's Markdown options under the paired target, so its
 * images get the paired chat's limits.
 */
export function PairedWorkflowRunView({
  projectId,
  worktreeId,
  chatId,
  runId,
  processStatusTerminal,
  markdownOptions,
}: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  runId: string;
  processStatusTerminal: boolean;
  markdownOptions: ComponentProps<typeof WorkflowRunView>['markdownOptions'];
}): JSX.Element {
  const runsServed = usePairedWorkflowRunReads(projectId) === 'served';
  const agentsServed =
    usePairedWorkflowAgentTranscriptReads(projectId) === 'served';
  const chat = useMemo(
    () => (runsServed ? { projectId, worktreeId, chatId } : undefined),
    [runsServed, projectId, worktreeId, chatId],
  );
  const workflow = useWorkflowRun(
    undefined,
    chat ? runId : undefined,
    processStatusTerminal,
    chat,
  );
  const readAgentTranscript = useMemo(() => {
    const read = pairedWorkflowAgentTranscriptSource();
    if (!chat || !agentsServed || !read) return undefined;
    return (
      agentId: string,
    ): Promise<ActivityReadWorkflowAgentTranscriptResponse> =>
      read(chat, runId, agentId);
  }, [chat, agentsServed, runId]);
  const fileTarget = useMemo(
    () => ({ projectId, worktreeId }),
    [projectId, worktreeId],
  );
  return (
    <ChatMarkdownFileTargetContext.Provider value={fileTarget}>
      <WorkflowRunView
        run={workflow.run}
        transcriptDir={undefined}
        loading={workflow.loading}
        markdownOptions={markdownOptions}
        readAgentTranscript={readAgentTranscript}
      />
    </ChatMarkdownFileTargetContext.Provider>
  );
}
