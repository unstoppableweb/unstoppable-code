import { Stack } from '../../primitives/Stack';
import type { JSX, ReactNode } from 'react';
import { LoadingSpinner } from '../../primitives/LoadingSpinner';
import {
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
} from '../settings/SettingsRows';
import { Notice, NoticeButton } from '../../primitives/Notice';
import { StatusLabel } from '../../primitives/StatusLabel';
import { Surface } from '../../primitives/Surface';
import { EmptyStateRow } from '../../primitives/StatusBlocks';
import { Button } from '../../primitives/Button';

export type CodeGraphSummaryViewState =
  | 'missing'
  | 'ready'
  | 'partial'
  | 'stale'
  | 'error';

export type CodeGraphSummaryViewSnapshotState =
  | 'missing'
  | 'summary-pending'
  | 'readable'
  | 'read-error';

export type CodeGraphSummaryViewBuildState = 'idle' | 'queued' | 'running';

export const CODE_GRAPH_SUMMARY_PENDING_MESSAGE =
  'Code Graph details are being prepared. Try again.';

export const CODE_GRAPH_SUMMARY_READ_FAILURE_MESSAGE =
  'Could not read the Code Graph. Try again.';

export const CODE_GRAPH_SUMMARY_BUSY_MESSAGE =
  'Code Graph is busy. Try again in a moment.';

export interface CodeGraphSummaryViewTotals {
  fileCount: number;
  symbolCount: number;
  edgeCount: number;
  unresolvedEdgeCount: number;
  filesWithErrors: number;
  communityCount: number;
  flowCount: number;
}

export interface CodeGraphSummaryViewRepository {
  repoId: string;
  name: string;
  state: CodeGraphSummaryViewState;
  lastBuildAt: number | null;
  gitHead: string | null;
}

export interface CodeGraphSummaryViewData {
  enabled: boolean;
  state: CodeGraphSummaryViewState;
  repositories: readonly CodeGraphSummaryViewRepository[];
  totals: CodeGraphSummaryViewTotals;
  lastBuildAt: number | null;
  message?: string;
  snapshotState?: CodeGraphSummaryViewSnapshotState;
  buildState?: CodeGraphSummaryViewBuildState;
}

export interface CodeGraphSummaryViewProps {
  phase: 'loading' | 'loaded' | 'error';
  summary: CodeGraphSummaryViewData | null;
  loadErrorMessage: string;
  loadSnapshotState?: CodeGraphSummaryViewSnapshotState;
  buildErrorMessage: string | null;
  building: boolean;
  onRetry: () => void;
  onBuild: () => void;
  onOpenSettings: () => void;
  testId?: string;
  layout?: 'cards' | 'rows';
}

type SummaryReadiness = 'missing' | 'pending' | 'unreadable' | 'measured';

function summaryReadiness(summary: CodeGraphSummaryViewData): SummaryReadiness {
  switch (summary.snapshotState) {
    case 'missing':
      return 'missing';
    case 'summary-pending':
      return 'pending';
    case 'read-error':
      return 'unreadable';
    case 'readable':
      return 'measured';
    default:
      if (summary.state === 'missing') return 'missing';
      if (summary.state === 'error') return 'unreadable';
      return 'measured';
  }
}

function formatCount(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString() : '0';
}

function formatTimestamp(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) {
    return 'Never';
  }
  return new Date(ms).toLocaleString();
}

function shortGitHead(gitHead: string | null): string | null {
  if (!gitHead) {
    return null;
  }
  const trimmed = gitHead.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 7) : null;
}

function repositoryStateLabel(state: CodeGraphSummaryViewState): string {
  switch (state) {
    case 'ready':
      return 'Ready';
    case 'missing':
      return 'Not generated';
    case 'stale':
      return 'Stale';
    case 'error':
      return 'Error';
    default:
      return 'Ready';
  }
}

function repositoryStateClassName(state: CodeGraphSummaryViewState): string {
  switch (state) {
    case 'ready':
      return 'fg-accent';
    case 'stale':
      return 'fg-warning';
    case 'error':
      return 'fg-destructive';
    default:
      return 'fg-secondary';
  }
}

function MetricCard({
  label,
  value,
  testId,
}: {
  label: string;
  value: string;
  testId?: string;
}): JSX.Element {
  return (
    <Surface variant="base" corner="16" padding="compact" data-testid={testId}>
      <div className="text-lg font-semibold tabular-nums fg-primary">
        {value}
      </div>
      <div className="text-xs fg-secondary">{label}</div>
    </Surface>
  );
}

function SummaryDetails({
  summary,
}: {
  summary: CodeGraphSummaryViewData;
}): JSX.Element {
  const { totals } = summary;
  return (
    <Stack gap="group" data-testid="code-graph-summary-details">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <MetricCard
          label="Files"
          value={formatCount(totals.fileCount)}
          testId="code-graph-metric-files"
        />
        <MetricCard
          label="Symbols"
          value={formatCount(totals.symbolCount)}
          testId="code-graph-metric-symbols"
        />
        <MetricCard
          label="Edges"
          value={formatCount(totals.edgeCount)}
          testId="code-graph-metric-edges"
        />
        <MetricCard
          label="Repositories"
          value={formatCount(summary.repositories.length)}
          testId="code-graph-metric-repositories"
        />
      </div>

      <SettingsRowsGroup dataTestId="code-graph-summary-health">
        <HealthRows totals={totals} />
        <SummaryRow
          label="Last generated"
          trailing={
            <span className="text-s tabular-nums fg-secondary">
              {formatTimestamp(summary.lastBuildAt)}
            </span>
          }
        />
      </SettingsRowsGroup>

      {summary.repositories.length > 1 && (
        <ul
          className="flex flex-col gap-1.5"
          data-testid="code-graph-repository-list"
        >
          {summary.repositories.map((repository) => (
            <RepositoryRow key={repository.repoId} repository={repository} />
          ))}
        </ul>
      )}
    </Stack>
  );
}

function RepositoryRow({
  repository,
}: {
  repository: CodeGraphSummaryViewRepository;
}): JSX.Element {
  const sha = shortGitHead(repository.gitHead);
  return (
    <Surface
      as="li"
      variant="outline"
      padding="section-compact"
      data-testid={`code-graph-repository-${repository.repoId}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="min-w-0">
          <div className="truncate text-s font-medium fg-primary">
            {repository.name}
          </div>
          <div className="text-xs fg-secondary">
            Last published {formatTimestamp(repository.lastBuildAt)}
            {sha ? ` · ${sha}` : ''}
          </div>
        </div>
        <span
          className={`shrink-0 text-xs font-medium ${repositoryStateClassName(
            repository.state,
          )}`}
        >
          {repositoryStateLabel(repository.state)}
        </span>
      </div>
    </Surface>
  );
}

function SummaryRow({
  label,
  description,
  trailing,
  testId,
}: {
  label: string;
  description?: ReactNode;
  trailing: ReactNode;
  testId?: string;
}): JSX.Element {
  return (
    <SettingsRowsRow
      label={label}
      description={description}
      control={trailing}
      dataTestId={testId}
    />
  );
}

function SummarySection({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <SettingsRowsSection title={title} description={description}>
      <SettingsRowsGroup>{children}</SettingsRowsGroup>
    </SettingsRowsSection>
  );
}

function CountValue({ value }: { value: number }): JSX.Element {
  return (
    <span className="text-s tabular-nums fg-secondary">
      {formatCount(value)}
    </span>
  );
}

function BuildButton({
  building,
  label,
  onBuild,
  testId,
}: {
  building: boolean;
  label: string;
  onBuild: () => void;
  testId: string;
}): JSX.Element {
  return (
    <Button
      size="compact"
      onClick={onBuild}
      loading={building}
      data-testid={testId}
    >
      {label}
    </Button>
  );
}

function HealthRows({
  totals,
}: {
  totals: CodeGraphSummaryViewData['totals'];
}): JSX.Element {
  return (
    <>
      <SummaryRow
        label="Unresolved edges"
        description="Calls the graph could not link to a definition."
        trailing={<CountValue value={totals.unresolvedEdgeCount} />}
      />
      <SummaryRow
        label="Files with errors"
        description="Files the parser could not read completely."
        trailing={<CountValue value={totals.filesWithErrors} />}
      />
      <SummaryRow
        label="Communities"
        trailing={<CountValue value={totals.communityCount} />}
      />
      <SummaryRow
        label="Flows"
        trailing={<CountValue value={totals.flowCount} />}
      />
    </>
  );
}

function SummaryRows({
  summary,
  status,
  buildAction,
}: {
  summary: CodeGraphSummaryViewData;
  status: ReactNode;
  buildAction: ReactNode;
}): JSX.Element {
  const { totals } = summary;
  return (
    <div
      className="flex flex-col gap-10"
      data-testid="code-graph-summary-details"
    >
      <SummarySection title="Index">
        <SummaryRow
          label="Code Graph"
          description={status}
          trailing={buildAction}
        />
        <SummaryRow
          label="Files"
          trailing={<CountValue value={totals.fileCount} />}
          testId="code-graph-metric-files"
        />
        <SummaryRow
          label="Symbols"
          trailing={<CountValue value={totals.symbolCount} />}
          testId="code-graph-metric-symbols"
        />
        <SummaryRow
          label="Edges"
          trailing={<CountValue value={totals.edgeCount} />}
          testId="code-graph-metric-edges"
        />
        <SummaryRow
          label="Repositories"
          trailing={<CountValue value={summary.repositories.length} />}
          testId="code-graph-metric-repositories"
        />
      </SummarySection>
      <SummarySection
        title="Health"
        description="High numbers are normal in large repositories. They matter when they grow suddenly."
      >
        <HealthRows totals={totals} />
      </SummarySection>
      {summary.repositories.length > 1 && (
        <SummarySection title="Repositories">
          {summary.repositories.map((repository) => {
            const sha = shortGitHead(repository.gitHead);
            return (
              <SummaryRow
                key={repository.repoId}
                testId={`code-graph-repository-${repository.repoId}`}
                label={repository.name}
                description={`Last published ${formatTimestamp(repository.lastBuildAt)}${sha ? ` · ${sha}` : ''}`}
                trailing={
                  <span
                    className={`text-xs font-medium ${repositoryStateClassName(repository.state)}`}
                  >
                    {repositoryStateLabel(repository.state)}
                  </span>
                }
              />
            );
          })}
        </SummarySection>
      )}
    </div>
  );
}

function RetryButton({
  onRetry,
  busy = false,
  disabled = false,
  testId,
}: {
  onRetry: () => void;
  busy?: boolean;
  disabled?: boolean;
  testId: string;
}): JSX.Element {
  return (
    <NoticeButton
      onClick={onRetry}
      busy={busy}
      disabled={disabled}
      busyLabel="Trying again…"
      data-testid={testId}
    >
      Try again
    </NoticeButton>
  );
}

function ReadinessNotice({
  readiness,
  snapshotState,
  message,
  refreshing,
  onRetry,
  testId,
}: {
  readiness: 'pending' | 'unreadable';
  snapshotState?: CodeGraphSummaryViewSnapshotState;
  message?: string;
  refreshing: boolean;
  onRetry: () => void;
  testId: string;
}): JSX.Element {
  if (readiness === 'pending') {
    return (
      <Notice
        intent="neutral"
        shape="settings"
        data-testid={`${testId}-pending`}
        actions={
          <RetryButton
            onRetry={onRetry}
            busy={refreshing}
            testId={`${testId}-retry`}
          />
        }
      >
        {CODE_GRAPH_SUMMARY_PENDING_MESSAGE}
      </Notice>
    );
  }
  return (
    <Notice
      errorSource="code-graph-summary"
      intent="destructive"
      shape="settings"
      data-testid={`${testId}-message`}
      actions={
        snapshotState === 'read-error' ? (
          <RetryButton
            onRetry={onRetry}
            busy={refreshing}
            testId={`${testId}-retry`}
          />
        ) : undefined
      }
    >
      {message || CODE_GRAPH_SUMMARY_READ_FAILURE_MESSAGE}
    </Notice>
  );
}

export function CodeGraphSummaryView({
  phase,
  summary,
  loadErrorMessage,
  loadSnapshotState,
  buildErrorMessage,
  building,
  onRetry,
  onBuild,
  onOpenSettings,
  testId = 'code-graph-summary',
  layout = 'cards',
}: CodeGraphSummaryViewProps): JSX.Element {
  if (phase === 'loading' && !summary) {
    return (
      <div
        className="flex items-center justify-center gap-2 py-12"
        data-testid={`${testId}-loading`}
      >
        <LoadingSpinner tone="secondary" />
        <span className="text-s fg-secondary">Loading Code Graph…</span>
      </div>
    );
  }

  if (phase === 'error' || !summary) {
    const pending = loadSnapshotState === 'summary-pending';
    const unreadable = loadSnapshotState === 'read-error';
    return (
      <div
        className="flex flex-col gap-3 py-4"
        data-testid={pending ? testId : `${testId}-error`}
      >
        {pending || unreadable ? (
          <ReadinessNotice
            readiness={pending ? 'pending' : 'unreadable'}
            snapshotState={loadSnapshotState}
            message={loadErrorMessage}
            refreshing={building}
            onRetry={onRetry}
            testId={testId}
          />
        ) : (
          <Notice
            errorSource="code-graph-summary-load"
            intent="destructive"
            shape="settings"
            actions={
              <RetryButton
                onRetry={onRetry}
                disabled={building}
                testId={`${testId}-retry`}
              />
            }
          >
            {loadErrorMessage}
          </Notice>
        )}
        {buildErrorMessage && (
          <Notice
            errorSource="code-graph-summary-build"
            intent="destructive"
            shape="settings"
            data-testid={`${testId}-build-error`}
          >
            {buildErrorMessage}
          </Notice>
        )}
        {unreadable && (
          <Button
            className="self-start"
            variant="primary"
            size="compact"
            onClick={onBuild}
            loading={building}
            loadingLabel="Updating Code Graph…"
            data-testid={`${testId}-build`}
          >
            Update Code Graph
          </Button>
        )}
      </div>
    );
  }

  const refreshing = phase === 'loading';
  const readiness = summaryReadiness(summary);
  const measured = readiness === 'measured';
  const hasData = readiness !== 'missing';
  const buildActionLabel = hasData
    ? 'Update Code Graph'
    : 'Generate Code Graph';
  const buildingLabel = hasData
    ? 'Updating Code Graph…'
    : 'Generating Code Graph…';

  return (
    <Stack gap="group" data-testid={testId} aria-busy={refreshing || undefined}>
      {!summary.enabled ? (
        <Stack gap="item">
          <Notice
            intent="neutral"
            shape="settings"
            role="none"
            data-testid={`${testId}-disabled-callout`}
            actions={
              <NoticeButton
                onClick={onOpenSettings}
                data-testid={`${testId}-open-settings`}
              >
                Open Code Graph settings
              </NoticeButton>
            }
          >
            Code Graph is not enabled for this project.
          </Notice>
          {(readiness === 'pending' || readiness === 'unreadable') && (
            <ReadinessNotice
              readiness={readiness}
              snapshotState={summary.snapshotState}
              message={summary.message}
              refreshing={refreshing}
              onRetry={onRetry}
              testId={testId}
            />
          )}
          {measured && <SummaryDetails summary={summary} />}
        </Stack>
      ) : layout === 'rows' && readiness === 'measured' ? (
        <div className="flex flex-col gap-4">
          {buildErrorMessage && (
            <Notice
              errorSource="code-graph-summary-build"
              intent="destructive"
              shape="settings"
              data-testid={`${testId}-build-error`}
            >
              {buildErrorMessage}
            </Notice>
          )}
          <SummaryRows
            summary={summary}
            status={
              building ? (
                buildingLabel
              ) : summary.message ? (
                summary.state === 'error' ? (
                  <StatusLabel data-testid={`${testId}-message`}>
                    {summary.message}
                  </StatusLabel>
                ) : (
                  <span data-testid={`${testId}-message`}>
                    {summary.message}
                  </span>
                )
              ) : (
                `Updated ${formatTimestamp(summary.lastBuildAt)}`
              )
            }
            buildAction={
              <BuildButton
                building={building}
                label="Update"
                onBuild={onBuild}
                testId={`${testId}-build`}
              />
            }
          />
        </div>
      ) : layout === 'rows' && readiness === 'missing' ? (
        <div className="flex flex-col gap-4" data-testid={`${testId}-missing`}>
          {buildErrorMessage && (
            <Notice
              errorSource="code-graph-summary-build"
              intent="destructive"
              shape="settings"
              data-testid={`${testId}-build-error`}
            >
              {buildErrorMessage}
            </Notice>
          )}
          <SummarySection title="Index">
            <SummaryRow
              label="Code Graph"
              description={
                building
                  ? buildingLabel
                  : 'No Code Graph has been generated yet.'
              }
              trailing={
                <BuildButton
                  building={building}
                  label="Generate"
                  onBuild={onBuild}
                  testId={`${testId}-build`}
                />
              }
            />
          </SummarySection>
        </div>
      ) : readiness === 'missing' ? (
        <div className="flex flex-col gap-3" data-testid={`${testId}-missing`}>
          <EmptyStateRow title="No Code Graph has been generated yet." />
          {buildErrorMessage && (
            <Notice
              errorSource="code-graph-summary-build"
              intent="destructive"
              shape="settings"
              data-testid={`${testId}-build-error`}
            >
              {buildErrorMessage}
            </Notice>
          )}
          <Button
            className="self-start"
            variant="primary"
            size="compact"
            onClick={onBuild}
            loading={building}
            loadingLabel={buildingLabel}
            data-testid={`${testId}-build`}
          >
            {buildActionLabel}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {readiness === 'pending' || readiness === 'unreadable' ? (
            <ReadinessNotice
              readiness={readiness}
              snapshotState={summary.snapshotState}
              message={summary.message}
              refreshing={refreshing}
              onRetry={onRetry}
              testId={testId}
            />
          ) : (
            <>
              {summary.message && (
                <p
                  className="text-xs fg-secondary"
                  data-testid={`${testId}-message`}
                >
                  {summary.state === 'error' ? (
                    <StatusLabel>{summary.message}</StatusLabel>
                  ) : (
                    summary.message
                  )}
                </p>
              )}
              <SummaryDetails summary={summary} />
            </>
          )}
          {buildErrorMessage && (
            <Notice
              errorSource="code-graph-summary-build"
              intent="destructive"
              shape="settings"
              data-testid={`${testId}-build-error`}
            >
              {buildErrorMessage}
            </Notice>
          )}
          <Button
            className="self-start"
            variant="primary"
            size="compact"
            onClick={onBuild}
            loading={building}
            loadingLabel={buildingLabel}
            data-testid={`${testId}-build`}
          >
            {buildActionLabel}
          </Button>
        </div>
      )}
    </Stack>
  );
}
