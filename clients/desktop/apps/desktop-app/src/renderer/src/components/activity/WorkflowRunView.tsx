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
  WORKFLOW_DETAILS_ELSEWHERE_LABEL,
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

export function WorkflowAgentTranscript({
  agentId,
  transcriptDir,
  resultPreview,
  readAgentTranscript,
}: {
  agentId: string;
  transcriptDir: string | undefined;
  resultPreview: string | undefined;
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
  if (!runsServed)
    return (
      <div
        role="status"
        data-testid="paired-workflow-run-unavailable"
        className="py-6 text-s fg-secondary"
      >
        {WORKFLOW_DETAILS_ELSEWHERE_LABEL}
      </div>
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
