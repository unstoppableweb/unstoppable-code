import { DialogActionFooter } from '@canopy/ui-shared/components';
import { type JSX } from 'react';
import { Stack, Button, Notice } from '@canopy/ui-shared/components';
import { DialogModal } from '@/components/shared/DialogModal';
import { useActivityStore } from '@/stores/activityStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useBrowserStore } from '@/stores/browserStore';
import { useScriptsStore, isScriptRunActive } from '@/stores/scriptsStore';
import { useGitHubStore } from '@/stores/githubStore';
import { useSplitPrReadiness } from '@/hooks/useSplitPrReadiness';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  SPLIT_PR_BLOCKER_COPY,
  type SplitPrReadiness,
} from '@/lib/splitPrEligibilityInputs';

export interface SplitPreflightRunningResources {
  terminals: number;
  browsers: number;
  scripts: number;
}

const SPLIT_PREFLIGHT_STEPS: readonly string[] = [
  'Plan — analyze the PR diff',
  'Review — approve or edit the proposed split',
  'Create the integration branch',
  'Carve, verify, and open a PR for each child',
  'Finalize — close the original PR',
];

export interface SplitPreflightModalProps {
  projectId: string;
  worktreeId: string;
  runningResources: SplitPreflightRunningResources;
  readiness: SplitPrReadiness;
  onStart: () => void;
  onCancel: () => void;
}

function describeRunningResources(resources: {
  terminals: number;
  browsers: number;
  scripts: number;
}): string {
  const parts: string[] = [];
  if (resources.terminals > 0) {
    parts.push(
      `${String(resources.terminals)} ${resources.terminals === 1 ? 'terminal' : 'terminals'}`,
    );
  }
  if (resources.browsers > 0) {
    parts.push(
      `${String(resources.browsers)} ${resources.browsers === 1 ? 'browser tab' : 'browser tabs'}`,
    );
  }
  if (resources.scripts > 0) {
    parts.push(
      `${String(resources.scripts)} ${resources.scripts === 1 ? 'running script' : 'running scripts'}`,
    );
  }
  if (parts.length <= 1) return parts.join('');
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`;
}

export function SplitPreflightModal({
  projectId,
  worktreeId,
  runningResources,
  readiness,
  onStart,
  onCancel,
}: SplitPreflightModalProps): JSX.Element {
  const worktreeName =
    useProjectsStore((state) => {
      const project = state.projects.find((item) => item.id === projectId);
      return project && project.type !== 'cowork'
        ? project.worktrees.find((worktree) => worktree.uuid === worktreeId)
            ?.displayName
        : undefined;
    }) ?? 'Worktree';
  const hasRunningResources =
    runningResources.terminals > 0 ||
    runningResources.browsers > 0 ||
    runningResources.scripts > 0;
  const blocked = readiness.blockers.length > 0;

  return (
    <DialogModal
      inset="flush"
      onClose={onCancel}
      title="Start Split PR"
      subtitle={`Worktree ${worktreeName}`}
      maxWidth="lg"
      dataTestId="split-preflight-modal"
    >
      <div className="flex flex-col px-6 py-4 gap-4">
        <Stack gap="inline">
          <p className="text-xs font-medium fg-secondary">What happens next</p>
          <ol
            className="flex flex-col list-decimal pl-6 text-s fg-primary/90 gap-1"
            data-testid="split-preflight-steps"
          >
            {SPLIT_PREFLIGHT_STEPS.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </Stack>

        <Notice
          role="none"
          intent="neutral"
          data-testid="split-preflight-lock-notice"
        >
          This worktree will be locked while the split runs to keep it clean —
          no chats, workflows, scripts, terminals, or hooks until it finishes.
        </Notice>

        {hasRunningResources && (
          <Notice
            role="none"
            intent="attention"
            data-testid="split-preflight-termination-warning"
            title="Running work will be closed"
          >
            Starting closes {describeRunningResources(runningResources)}.
          </Notice>
        )}

        {blocked && (
          <Notice
            errorSource="split-preflight-blockers"
            role="none"
            intent="destructive"
            data-testid="split-preflight-blockers"
            title="Not ready to start"
          >
            {readiness.blockers
              .map((blocker) => `${SPLIT_PR_BLOCKER_COPY[blocker]}.`)
              .join(' ')}
          </Notice>
        )}
      </div>

      <DialogActionFooter center>
        <Button
          size="compact"
          onClick={onCancel}
          data-testid="split-preflight-cancel"
        >
          Cancel
        </Button>
        <Button
          variant="primary"
          size="compact"
          disabled={blocked}
          onClick={onStart}
          data-testid="split-preflight-start"
        >
          Start
        </Button>
      </DialogActionFooter>
    </DialogModal>
  );
}

function useLiveTerminalCount(projectId: string, worktreeId: string): number {
  const key = `${projectId}/${worktreeId}`;
  return useTerminalStore((state) => {
    const bucket = state.worktrees[key];
    if (!bucket) return 0;
    return Object.values(bucket.sessions).filter((session) => session.live)
      .length;
  });
}

function useLiveBrowserCount(projectId: string, worktreeId: string): number {
  const key = `${projectId}/${worktreeId}`;
  return useBrowserStore((state) => {
    const bucket = state.worktrees[key];
    if (!bucket) return 0;
    return bucket.live.size;
  });
}

function useRunningScriptCount(projectId: string, worktreeId: string): number {
  const key = `${projectId}/${worktreeId}`;
  return useScriptsStore((state) => {
    const runs = state.runs[key];
    if (!runs) return 0;
    return Object.values(runs).filter((run) => isScriptRunActive(run.status))
      .length;
  });
}

export function SplitPreflightModalHost(): JSX.Element {
  const splitPreflight = useActivityStore((state) => state.splitPreflight);
  const closeSplitPreflight = useActivityStore(
    (state) => state.closeSplitPreflight,
  );
  const startSplitWorkflow = useGitHubStore(
    (state) => state.startSplitWorkflow,
  );
  const isSingleRepoWorkspace = useProjectsStore((state) =>
    splitPreflight
      ? state.projects.find((item) => item.id === splitPreflight.projectId)
          ?.type === 'single-repo'
      : false,
  );
  const readiness = useSplitPrReadiness(
    splitPreflight?.projectId ?? '',
    splitPreflight?.worktreeId ?? '',
    isSingleRepoWorkspace,
  );
  const terminals = useLiveTerminalCount(
    splitPreflight?.projectId ?? '',
    splitPreflight?.worktreeId ?? '',
  );
  const browsers = useLiveBrowserCount(
    splitPreflight?.projectId ?? '',
    splitPreflight?.worktreeId ?? '',
  );
  const scripts = useRunningScriptCount(
    splitPreflight?.projectId ?? '',
    splitPreflight?.worktreeId ?? '',
  );

  if (!splitPreflight) {
    return <></>;
  }

  const { projectId, worktreeId } = splitPreflight;
  const runningResources: SplitPreflightRunningResources = {
    terminals,
    browsers,
    scripts,
  };

  return (
    <SplitPreflightModal
      projectId={projectId}
      worktreeId={worktreeId}
      runningResources={runningResources}
      readiness={readiness}
      onStart={(): void => {
        closeSplitPreflight();
        void startSplitWorkflow(projectId, worktreeId);
      }}
      onCancel={closeSplitPreflight}
    />
  );
}
