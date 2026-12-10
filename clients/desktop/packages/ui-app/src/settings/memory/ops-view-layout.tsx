'use client';

import type { JSX, ReactNode } from 'react';
import {
  Badge,
  DataTable,
  EmptyStateRow,
  Heading,
  MemoryJobStatusLabel,
  MemoryTimelineMark,
  SettingsSelect,
  SKELETON_KEEP,
  Stack,
  Surface,
  ValueRow,
  ValueRows,
  type DataTableColumn,
} from '@canopy/ui-shared/components';
import type {
  ExplorerIngestJob,
  ExplorerIngestJobStatus,
  ExplorerMemoryConfigSnapshot,
  ExplorerSearchLogEntry,
} from '@canopy/protocol/settings/organization-memory';
import { withPrivacyClass } from '../account/privacy-class';
import { useSettingsPrivacy } from '../host';

/**
 * The Operations view as plain display parts, so the view and its loading
 * skeleton draw the same ones. The status filter's requests stay in the view.
 */

export const OPS_JOB_STATUSES: readonly ExplorerIngestJobStatus[] = [
  'PENDING',
  'RUNNING',
  'DONE',
  'FAILED',
  'DEAD',
];

const JOB_COLUMNS: ReadonlyArray<DataTableColumn<ExplorerIngestJob>> = [
  {
    key: 'status',
    header: 'Status',
    render: (job) => <MemoryJobStatusLabel status={job.status} />,
  },
  {
    key: 'created',
    header: 'Created',
    render: (job) => new Date(job.createdAt).toLocaleString(),
  },
  {
    key: 'attempts',
    header: 'Attempts',
    align: 'right',
    render: (job) => job.attempts,
  },
  {
    key: 'heartbeat',
    header: 'Heartbeat',
    render: (job) =>
      job.heartbeatStale ? (
        <Badge tone="danger">Stale</Badge>
      ) : job.lastHeartbeatAt === null ? (
        '—'
      ) : (
        new Date(job.lastHeartbeatAt).toLocaleString()
      ),
  },
  {
    key: 'lastError',
    header: 'Last error',
    overflow: 'truncate',
    render: (job) => job.lastError ?? '—',
  },
];

/** Plain jobs the loading skeleton measures. */
const SAMPLE_JOBS: readonly ExplorerIngestJob[] = [1, 2, 3].map(
  (index): ExplorerIngestJob => ({
    id: `memory-job-skeleton-${String(index)}`,
    status: 'DONE',
    attempts: 1,
    notBefore: '2026-01-01T12:00:00.000Z',
    lockedBy: null,
    lockedAt: null,
    lastHeartbeatAt: '2026-01-01T12:00:00.000Z',
    heartbeatStale: false,
    lastError: null,
    createdAt: '2026-01-01T12:00:00.000Z',
    updatedAt: '2026-01-01T12:00:00.000Z',
  }),
);

/** The ingest jobs table. */
export function IngestJobsTable({
  jobs,
}: {
  readonly jobs: readonly ExplorerIngestJob[];
}): JSX.Element {
  return (
    <DataTable
      columns={JOB_COLUMNS}
      rows={jobs}
      rowKey={(job) => job.id}
      caption="Ingest jobs"
      testId="memory-jobs-table"
      emptyLabel="No ingest jobs"
      minWidth="47.5rem"
    />
  );
}

/** The ingest jobs table with sample jobs, for a skeleton to measure. */
export function IngestJobsSampleTable(): JSX.Element {
  return <IngestJobsTable jobs={SAMPLE_JOBS} />;
}

export interface OpsViewLayoutProps {
  readonly status: ExplorerIngestJobStatus | 'ALL';
  readonly counts: Record<ExplorerIngestJobStatus, number>;
  readonly onStatusChange: (value: string) => void;
  /** The jobs table, or its loading or error state. */
  readonly jobs: ReactNode;
  readonly searchEntries: readonly ExplorerSearchLogEntry[];
  readonly config: ExplorerMemoryConfigSnapshot;
}

/**
 * Ingest jobs and recently injected searches beside the effective
 * configuration.
 */
export function OpsViewLayout({
  status,
  counts,
  onStatusChange,
  jobs,
  searchEntries,
  config,
}: OpsViewLayoutProps): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(280px,1fr)]">
      <Stack gap="section">
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Stack gap="tight">
              <Heading level={2} variant="section" {...SKELETON_KEEP}>
                Ingest jobs
              </Heading>
              <p className="text-xs fg-secondary">
                Attempts, worker heartbeat, and terminal errors.
              </p>
            </Stack>
            <SettingsSelect
              value={status}
              onValueChange={onStatusChange}
              width="fill"
              aria-label="Filter ingest jobs"
              options={[
                { value: 'ALL', label: 'All jobs' },
                ...OPS_JOB_STATUSES.map((item) => ({
                  value: item,
                  label: `${item} (${counts[item]})`,
                })),
              ]}
            />
          </div>
          {jobs}
        </section>

        <Surface
          gap="group"
          as="section"
          variant="base"
          corner="16"
          padding="default"
        >
          <Heading level={2} variant="section" {...SKELETON_KEEP}>
            Recently injected
          </Heading>
          <Surface
            variant="section"
            boundary="left"
            gap="group"
            padding="nested"
          >
            {searchEntries.length === 0 ? (
              <EmptyStateRow title="No search activity yet." />
            ) : (
              searchEntries.map((entry) => (
                <Stack
                  as="article"
                  gap="inline"
                  key={entry.id}
                  className="relative"
                >
                  <MemoryTimelineMark gatePassed={entry.gatePassed} />
                  <Stack gap="tight">
                    <div className="flex flex-wrap items-center gap-2 text-xs fg-secondary">
                      <time dateTime={entry.createdAt}>
                        {new Date(entry.createdAt).toLocaleString()}
                      </time>
                      <span>·</span>
                      <span>{entry.latencyMs} ms</span>
                      <span
                        className={
                          entry.gatePassed ? 'fg-success' : 'fg-secondary'
                        }
                      >
                        {entry.gatePassed ? 'gate passed' : 'gate blocked'}
                      </span>
                    </div>
                    <p
                      className={withPrivacyClass(
                        'text-s font-medium fg-primary',
                        blockClassName,
                      )}
                    >
                      {entry.query ??
                        (entry.queryDecryptFailed
                          ? 'Encrypted query unavailable'
                          : 'Empty query')}
                    </p>
                    <p className="text-xs fg-secondary">
                      {blockClassName === '' ? (
                        (entry.user.name ?? entry.user.email)
                      ) : (
                        <span className={blockClassName}>
                          {entry.user.name ?? entry.user.email}
                        </span>
                      )}{' '}
                      · {entry.injectedFacts.length} facts injected
                    </p>
                  </Stack>
                  {entry.injectedFacts.length > 0 && (
                    <Stack as="ul" gap="tight">
                      {entry.injectedFacts.map((fact) => (
                        <Surface
                          as="li"
                          variant="sunken"
                          corner="8"
                          key={fact.id}
                        >
                          <div
                            className={withPrivacyClass(
                              'line-clamp-2 px-2 py-1.5 text-xs fg-secondary',
                              blockClassName,
                            )}
                          >
                            {fact.factText}
                          </div>
                        </Surface>
                      ))}
                    </Stack>
                  )}
                </Stack>
              ))
            )}
          </Surface>
        </Surface>
      </Stack>

      <Surface
        as="aside"
        gap="inline"
        variant="base"
        corner="16"
        padding="default"
        className="self-start xl:sticky xl:top-6"
      >
        <Heading level={2} variant="section" {...SKELETON_KEEP}>
          Effective configuration
        </Heading>
        <ValueRows>
          {Object.entries(config).map(([key, value]) => (
            <ValueRow
              key={key}
              label={key}
              value={value === null ? 'not set' : String(value)}
              numeric={false}
              mono
            />
          ))}
        </ValueRows>
      </Surface>
    </div>
  );
}
