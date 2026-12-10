'use client';

import { useRef, useState, type JSX } from 'react';
import type {
  ExplorerIngestJob,
  ExplorerIngestJobStatus,
  ExplorerMemoryConfigSnapshot,
  ExplorerSearchLogEntry,
} from '@canopy/protocol/settings/organization-memory';
import {
  DelayedLoadingPlaceholder,
  ErrorBanner,
  Skeleton,
} from '@canopy/ui-shared/components';
import { useSettingsClient } from '../host';
import { fetchMemoryJobs } from './api';
import { useMemoryErrorCopy } from './memory-error-copy';
import type { SettingsFailure } from '../errors';
import {
  IngestJobsSampleTable,
  IngestJobsTable,
  OPS_JOB_STATUSES,
  OpsViewLayout,
} from './ops-view-layout';

interface OpsViewProps {
  orgId: string;
  jobs: ExplorerIngestJob[];
  counts: Record<ExplorerIngestJobStatus, number>;
  searchEntries: ExplorerSearchLogEntry[];
  config: ExplorerMemoryConfigSnapshot;
}

function isJobStatus(value: string): value is ExplorerIngestJobStatus {
  return OPS_JOB_STATUSES.some((status) => status === value);
}

export function OpsView({
  orgId,
  jobs,
  counts,
  searchEntries,
  config,
}: OpsViewProps): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useMemoryErrorCopy();
  const [status, setStatus] = useState<ExplorerIngestJobStatus | 'ALL'>('ALL');
  // Status selection refetches from the status-aware endpoint — the initial
  // server payload is only the first page, so filtering it client-side would
  // hide older jobs of the selected status while counts still report them.
  const [filteredJobs, setFilteredJobs] = useState<ExplorerIngestJob[] | null>(
    null,
  );
  const [jobsLoading, setJobsLoading] = useState(false);
  const [jobsError, setJobsError] = useState<SettingsFailure | null>(null);
  const requestSeq = useRef(0);
  const selectStatus = (next: ExplorerIngestJobStatus | 'ALL'): void => {
    setStatus(next);
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    if (next === 'ALL') {
      setFilteredJobs(null);
      setJobsLoading(false);
      setJobsError(null);
      return;
    }
    setFilteredJobs(null);
    setJobsLoading(true);
    setJobsError(null);
    void fetchMemoryJobs(client, orgId, next)
      .then((payload) => {
        if (requestSeq.current !== seq) return;
        setFilteredJobs(payload.jobs);
      })
      .catch((caught: unknown) => {
        if (requestSeq.current !== seq) return;
        setJobsError(errorCopy.loadFailure(caught));
      })
      .finally(() => {
        if (requestSeq.current === seq) setJobsLoading(false);
      });
  };
  const visibleJobs = status === 'ALL' ? jobs : (filteredJobs ?? []);

  return (
    <OpsViewLayout
      status={status}
      counts={counts}
      onStatusChange={(value) => {
        if (value === 'ALL' || isJobStatus(value)) {
          selectStatus(value);
        }
      }}
      jobs={
        jobsError !== null && visibleJobs.length === 0 ? (
          <ErrorBanner
            errorSource="ops-jobs"
            className=""
            error={jobsError.copy}
            details={jobsError.details}
            onRetry={() => selectStatus(status)}
          />
        ) : jobsLoading && visibleJobs.length === 0 ? (
          <DelayedLoadingPlaceholder slowNote="Still loading ingest jobs…">
            <Skeleton
              loading
              label="Loading ingest jobs"
              testId="memory-jobs-table-loading"
            >
              <IngestJobsSampleTable />
            </Skeleton>
          </DelayedLoadingPlaceholder>
        ) : (
          <IngestJobsTable jobs={visibleJobs} />
        )
      }
      searchEntries={searchEntries}
      config={config}
    />
  );
}
