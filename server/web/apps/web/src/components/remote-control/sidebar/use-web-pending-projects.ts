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
  /** The computer the jobs were read from. */
  readonly authorityId: string;
  readonly jobs: readonly PortableCloneJob[];
}

interface WebPendingProjectsOptions {
  /** The composite client: `cloneJobs` is on only for a live direct leg. */
  readonly client: Pick<
    CanopyClient,
    'capabilities' | 'query' | 'command' | 'subscribe'
  >;
  /** The direct computer's authority id, or `null` with none. */
  readonly authorityId: string | null;
  readonly context: WorkspaceContext | undefined;
  /**
   * The projects the rail lists. A succeeded clone keeps its row until its
   * project is among them, so the row never blinks out before the project.
   */
  readonly listedWorkspaceIds: ReadonlySet<string>;
  /** Reports a rejected Dismiss, as desktop's toast does. */
  readonly onError: (message: string) => void;
}

/**
 * The controlled computer's background Add project clones as the shared
 * pending project rows (CAN-7433), with Cancel on running rows and Dismiss on
 * failed ones. A failed Cancel shows in its row; a failed Dismiss is a toast,
 * as on desktop. Retry is not offered: controllers receive no remote URL to
 * reopen Add project with.
 *
 * While the composite reports `cloneJobs` it subscribes to
 * `cloneJobs.changed` first and then lists once, so no change between the two
 * is lost, and a list reply that lands after a newer push does not overwrite
 * it. A new computer, or a leg that stops being live, clears the rows: rows
 * read from one computer never show for another. An older desktop answers
 * `remote_channel_unavailable`, which reads as no rows with no toast and no
 * retry until the leg changes.
 */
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
    // A push supersedes any list reply still in flight.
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
      // An older desktop (`remote_channel_unavailable`), a timeout or a
      // dropped leg: no rows, and nothing to tell the user. The next push or
      // leg change lists again.
      (): void => {
        if (disposed || pushed) return;
        setCurrent({ authorityId, jobs: NO_JOBS });
      },
    );
    return () => {
      disposed = true;
      unsubscribe();
      // A leg that comes back lists afresh rather than showing old rows.
      setCurrent(null);
    };
  }, [client, enabled, authorityId]);

  const jobs =
    enabled && current !== null && current.authorityId === authorityId
      ? current.jobs
      : NO_JOBS;

  const actions = useMemo(
    (): PendingCloneJobActions<PortableCloneJob> => ({
      // A Cancel for a job that already finished is a no-op on the host; the
      // next push corrects the row. A rejection is shown in the row.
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
