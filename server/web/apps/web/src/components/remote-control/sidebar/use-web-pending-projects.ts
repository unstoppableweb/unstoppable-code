'use client';

import { useEffect, useMemo, useState } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import type { PortableCloneJob } from '@canopy/protocol/clone-jobs';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  pendingCloneRowsVisible,
  pendingProjectsFromCloneJobs,
  type PendingCloneJobActions,
  type SidebarPendingProject,
} from '@canopy/ui-app';

const NO_JOBS: readonly PortableCloneJob[] = [];

interface ComputerJobs {
  readonly authorityId: string;
  readonly jobs: readonly PortableCloneJob[];
}

interface WebPendingProjectsOptions {
  readonly client: Pick<
    CanopyClient,
    'capabilities' | 'query' | 'command' | 'subscribe'
  >;
  readonly authorityId: string | null;
  readonly context: WorkspaceContext | undefined;
  readonly listedWorkspaceIds: ReadonlySet<string>;
  readonly onError: (message: string) => void;
}

export function useWebPendingProjects({
  client,
  authorityId,
  context,
  listedWorkspaceIds,
  onError,
}: WebPendingProjectsOptions): readonly SidebarPendingProject[] {
  const enabled = client.capabilities.cloneJobs === true;
  const [current, setCurrent] = useState<ComputerJobs | null>(null);

  useEffect(() => {
    if (!enabled || authorityId === null) return undefined;
    let disposed = false;
    let pushed = false;
    const unsubscribe = client.subscribe('cloneJobs.changed', (event) => {
      if (disposed) return;
      pushed = true;
      setCurrent({ authorityId, jobs: event.jobs });
    });
    client.query('cloneJobs.list', {}).then(
      (jobs) => {
        if (disposed || pushed) return;
        setCurrent({ authorityId, jobs });
      },
      (): void => {
        if (disposed || pushed) return;
        setCurrent({ authorityId, jobs: NO_JOBS });
      },
    );
    return () => {
      disposed = true;
      unsubscribe();
      setCurrent(null);
    };
  }, [client, enabled, authorityId]);

  const jobs =
    enabled && current !== null && current.authorityId === authorityId
      ? current.jobs
      : NO_JOBS;

  const actions = useMemo(
    (): PendingCloneJobActions<PortableCloneJob> => ({
      onCancel: (job): Promise<void> =>
        client.command('cloneJobs.cancel', { jobId: job.id }),
      onDismiss: (job): void => {
        void client
          .command('cloneJobs.dismiss', { jobId: job.id })
          .catch((): void => onError(`Couldn't dismiss ${job.repoName}`));
      },
    }),
    [client, onError],
  );

  const visible = pendingCloneRowsVisible(context);
  return useMemo(
    () =>
      pendingProjectsFromCloneJobs(jobs, actions, visible, listedWorkspaceIds),
    [jobs, actions, visible, listedWorkspaceIds],
  );
}
