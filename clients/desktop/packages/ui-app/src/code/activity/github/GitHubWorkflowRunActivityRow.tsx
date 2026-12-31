'use client';

import { useMemo, type JSX } from 'react';
import { DrawerRowPresentationContext } from '../background-tray/drawer-presentation';
import { useDrawerClock } from '../background-tray/drawer-layout';
import {
  RunJobRows,
  githubBackgroundTrayRun,
  type BackgroundTrayRun,
  type BackgroundTrayRunDag,
} from '../background-tray/RunRow';
import {
  GitHubWorkflowRunRow,
  type GitHubWorkflowRunRowJob,
  type GitHubWorkflowRunRowProps,
} from './GitHubWorkflowRunRow';

export interface GitHubWorkflowRunActivityRowProps extends Omit<
  GitHubWorkflowRunRowProps,
  'renderJobs'
> {
  onJobClick: (job: GitHubWorkflowRunRowJob) => void;
}

function GitHubWorkflowRunJobs({
  run,
  dag,
  onJobClick,
  canOpenJob,
}: {
  readonly run: BackgroundTrayRun;
  readonly dag: BackgroundTrayRunDag;
  readonly onJobClick: (jobId: string) => void;
  readonly canOpenJob: (jobId: string) => boolean;
}): JSX.Element {
  const running = Object.values(dag.jobs).some(
    (job) => job.status === 'running' || job.status === 'restarting',
  );
  const now = useDrawerClock(running);
  return (
    <DrawerRowPresentationContext.Provider value="modal">
      <RunJobRows
        run={run}
        dag={dag}
        now={now}
        onJobClick={(_runId, jobId): void => onJobClick(jobId)}
        canOpenJob={canOpenJob}
      />
    </DrawerRowPresentationContext.Provider>
  );
}

export function GitHubWorkflowRunActivityRow({
  run,
  onJobClick,
  ...row
}: GitHubWorkflowRunActivityRowProps): JSX.Element {
  const trayRun = useMemo(() => githubBackgroundTrayRun(run.runId, run), [run]);
  const { dag } = trayRun;
  const observed = useMemo(
    () => new Map((run.jobs ?? []).map((job) => [job.jobId, job])),
    [run.jobs],
  );
  return (
    <GitHubWorkflowRunRow
      {...row}
      run={run}
      renderJobs={
        dag === null
          ? undefined
          : (): JSX.Element => (
              <GitHubWorkflowRunJobs
                run={trayRun}
                dag={dag}
                canOpenJob={(jobId): boolean => observed.has(jobId)}
                onJobClick={(jobId): void => {
                  const job = observed.get(jobId);
                  if (job) onJobClick(job);
                }}
              />
            )
      }
    />
  );
}
