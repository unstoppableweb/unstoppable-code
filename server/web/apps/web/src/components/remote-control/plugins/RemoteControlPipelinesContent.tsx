'use client';

import type { JSX, ReactNode } from 'react';
import {
  Stack,
  DelayedLoadingPlaceholder,
  MarketplaceSearchField,
  PageHeader,
  PageSearchRow,
  Skeleton,
  WORKFLOWS_PAGE_DESCRIPTION,
  WORKFLOWS_PAGE_TITLE,
  EmptyState,
  ErrorBanner,
  ErrorState,
  ListRow,
  SearchEmptyState,
  Surface,
} from '@canopy/ui-shared/components';
import type { UnifiedPluginEntry } from '@canopy/ui-app/capability';
import type { MarketplaceUi } from './marketplace-ui';

export function RemoteControlPipelinesHeader({
  ui,
  status,
  notices,
}: {
  ui: MarketplaceUi;
  status?: ReactNode;
  notices?: ReactNode;
}): JSX.Element {
  return (
    <div className="pb-4 empty:hidden">
      <Stack gap="group" data-testid="remote-control-pipelines-header">
        <div>
          <PageHeader
            inset="none"
            title={WORKFLOWS_PAGE_TITLE}
            description={WORKFLOWS_PAGE_DESCRIPTION}
          />
          {status}
        </div>
        {notices}
        <PageSearchRow>
          <MarketplaceSearchField
            inputRef={ui.searchRef}
            value={ui.query}
            onChange={ui.setQuery}
            ariaLabel="Search your workflows"
            clearAriaLabel="Clear workflow search"
            testId="pipeline-search"
            clearTestId="pipeline-search-clear"
          />
        </PageSearchRow>
      </Stack>
    </div>
  );
}

const PIPELINES_LOAD_ERROR = "Couldn't load workflows from the paired desktop.";

function samplePipelineEntry(
  id: string,
  name: string,
  description: string,
): UnifiedPluginEntry {
  return {
    id,
    kind: 'pipeline',
    origin: 'custom',
    name,
    description,
    categories: [],
    sourceLabel: 'Desktop',
    components: { skills: 0, mcpServers: 0, commands: 0, agents: 0 },
    providerSupport: { claude: true, codex: true },
    state: 'installed',
    recommended: false,
    ref: { type: 'pipeline', pipelineId: id, source: 'user' },
  };
}

/**
 * Plain sample workflows: a name, a one-line description and a source, so
 * each row stands at a loaded row's height.
 */
const SAMPLE_PIPELINES: readonly UnifiedPluginEntry[] = [
  samplePipelineEntry(
    'sample-review',
    'Review pull requests',
    'Checks each change',
  ),
  samplePipelineEntry('sample-release', 'Release notes', 'Drafts the notes'),
  samplePipelineEntry(
    'sample-triage',
    'Triage new issues',
    'Labels and assigns',
  ),
  samplePipelineEntry('sample-tests', 'Fix failing tests', 'Runs the suite'),
];

const noop = (): void => undefined;

/** The owned workflows, one row each: name, description and source. */
function RemoteControlPipelinesRows({
  entries,
  onOpen,
}: {
  entries: readonly UnifiedPluginEntry[];
  onOpen: (entry: UnifiedPluginEntry) => void;
}): JSX.Element {
  return (
    <Surface variant="outline">
      <ul className="divide-y" data-testid="remote-control-owned-pipelines">
        {entries.map((entry) => (
          <li
            key={entry.id}
            className="flex min-w-0 items-center gap-3 py-1.5 pl-1.5 pr-3"
            data-testid={`plugins-entry-${entry.id}`}
          >
            <ListRow
              className="min-w-0 flex-1"
              onClick={() => onOpen(entry)}
              description={entry.description ? entry.description : undefined}
            >
              {entry.name}
            </ListRow>
            <span className="text-xs fg-secondary">{entry.sourceLabel}</span>
          </li>
        ))}
      </ul>
    </Surface>
  );
}

/**
 * The list while it loads: the real rows, rendered from sample workflows
 * inside the measured `Skeleton`, so the rows replace it in place.
 */
function RemoteControlPipelinesListSkeleton(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading workflows"
      testId="remote-control-pipelines-skeleton"
    >
      <RemoteControlPipelinesRows entries={SAMPLE_PIPELINES} onOpen={noop} />
    </Skeleton>
  );
}

export function RemoteControlPipelinesList({
  entries,
  filters,
  onOpen,
  loading,
  error,
  onRetry,
  searchActive,
  filtersActive,
}: {
  entries: UnifiedPluginEntry[];
  filters?: ReactNode;
  onOpen: (entry: UnifiedPluginEntry) => void;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  searchActive: boolean;
  filtersActive: boolean;
}): JSX.Element {
  return (
    <section
      aria-label="Your workflows"
      data-testid="plugins-section-pipelines"
    >
      {filters && <div className="pb-4">{filters}</div>}
      {loading && entries.length === 0 && (
        // Rows already listed stay while a reload runs; only an empty list
        // waits on a skeleton.
        <DelayedLoadingPlaceholder slowNote="Still loading workflows…">
          <RemoteControlPipelinesListSkeleton />
        </DelayedLoadingPlaceholder>
      )}
      {error && entries.length > 0 && (
        <ErrorBanner
          errorSource="portal-pipelines-list-load"
          error={PIPELINES_LOAD_ERROR}
          onRetry={onRetry}
        />
      )}
      {error && entries.length === 0 && (
        <ErrorState message={PIPELINES_LOAD_ERROR} onRetry={onRetry} />
      )}
      {entries.length > 0 ? (
        <RemoteControlPipelinesRows entries={entries} onOpen={onOpen} />
      ) : !loading && !error ? (
        filtersActive || searchActive ? (
          <SearchEmptyState
            title={
              filtersActive
                ? 'No workflows match these filters.'
                : 'No workflows match your search.'
            }
          />
        ) : (
          <EmptyState title="No workflows yet." />
        )
      ) : null}
    </section>
  );
}
