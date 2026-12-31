'use client';

import type { JSX } from 'react';
import type {
  ExplorerFactDetail,
  ExplorerMemoryConfigSnapshot,
  ExplorerSearchLogEntry,
  ExplorerSourceTranscript,
} from '@canopy/protocol/settings/organization-memory';
import type { SettingsRoute } from '@canopy/protocol/settings';
import { Skeleton, Stack } from '@canopy/ui-shared/components';
import { INITIAL_FACT_CORPUS_FILTERS } from './fact-corpus-filters';
import { FactCardsSample } from './FactCardsSkeleton';
import { FactDetailDrawer } from './FactDetailDrawer';
import { DEFAULT_ENTITY_GRAPH_FILTERS } from './graph-helpers';
import {
  EntityGraphFilterCard,
  FactCorpusModeSwitch,
  FactCorpusSearchCard,
  GraphAreaLoading,
  GraphRetrievalCard,
} from './memory-controls';
import { memoryOrganizationId } from './memory-route';
import {
  MEMORY_FACT_PAGE_GRID_CLASS,
  MemoryFactsBackLink,
  MemoryViewFrame,
} from './memory-views';
import { IngestJobsSampleTable, OpsViewLayout } from './ops-view-layout';
import {
  PlainTranscriptMessage,
  SourceTranscriptPanel,
} from './source-transcript-panel';

/**
 * The Memory pages' loading skeletons: each view's own parts with plain
 * sample data inside `Skeleton`, under an inert copy of the view tabs, so
 * the loaded view replaces them in place. Nothing here starts a request.
 */

const noop = (): void => undefined;

const SAMPLE_TIME = '2026-01-01T12:00:00.000Z';

/** A plain transcript the loading skeletons measure: two short messages. */
export const SAMPLE_SOURCE_TRANSCRIPT: ExplorerSourceTranscript = {
  restricted: false,
  evidenceQuote: null,
  source: {
    id: 'memory-source-skeleton',
    transcriptTurnId: null,
    referenceTime: SAMPLE_TIME,
    actor: { id: 'memory-source-skeleton', name: 'Sam Lee', email: '' },
  },
  messages: [
    {
      scope: 'worktree',
      localChatId: 'memory-source-skeleton',
      localMessageId: 'memory-source-skeleton-1',
      role: 'user',
      status: 'complete',
      content: 'Which database do the integration tests use?',
      occurredAt: SAMPLE_TIME,
    },
    {
      scope: 'worktree',
      localChatId: 'memory-source-skeleton',
      localMessageId: 'memory-source-skeleton-2',
      role: 'assistant',
      status: 'complete',
      content: 'They run against the staging database on port 5433.',
      occurredAt: '2026-01-01T12:01:00.000Z',
    },
  ],
};

/** A plain fact with one source, of the fact page's shape. */
const SAMPLE_FACT_DETAIL: ExplorerFactDetail = {
  id: 'memory-fact-skeleton',
  factText: 'Integration tests run against the staging database.',
  evidenceType: 'OBSERVED',
  evidenceQuote: null,
  validAt: null,
  invalidAt: null,
  createdAt: SAMPLE_TIME,
  expiredAt: null,
  invalidatedById: null,
  liveness: 'live',
  entities: [],
  sources: [SAMPLE_SOURCE_TRANSCRIPT.source],
  supersessionChain: [],
};

/**
 * The Facts view while its first read settles: the mode switch and search
 * card above sample cards, drawn as bars.
 */
export function FactCorpusSkeleton(): JSX.Element {
  const initial = INITIAL_FACT_CORPUS_FILTERS;
  return (
    <Skeleton
      loading
      label="Loading memory facts"
      testId="settings-skeleton-list"
      className="w-full"
    >
      <Stack gap="group">
        <FactCorpusModeSwitch mode={initial.mode} onChange={noop} />
        <FactCorpusSearchCard
          query={initial.query}
          evidenceType={initial.evidenceType}
          liveness={initial.liveness}
          from={initial.from}
          to={initial.to}
          searchDisabled
          onQueryChange={noop}
          onSubmit={noop}
          onEvidenceTypeChange={noop}
          onLivenessChange={noop}
          onFromChange={noop}
          onToChange={noop}
        />
        <FactCardsSample layout="grid" />
      </Stack>
    </Skeleton>
  );
}

/** `organization.memory.facts` */
export function organizationMemoryFactsLoadingBody(): JSX.Element {
  return (
    <MemoryViewFrame view="facts">
      <FactCorpusSkeleton />
    </MemoryViewFrame>
  );
}

/**
 * `organization.memory.graph`: the filter and retrieval cards as bars over
 * the graph area's spinner (a canvas has nothing to measure).
 */
export function organizationMemoryGraphLoadingBody(): JSX.Element {
  const filters = DEFAULT_ENTITY_GRAPH_FILTERS;
  return (
    <MemoryViewFrame view="graph">
      <Stack gap="group">
        <Skeleton loading label="Loading memory graph" className="w-full">
          <Stack gap="group">
            <EntityGraphFilterCard
              query={filters.q}
              liveness={filters.liveness}
              from={filters.from}
              to={filters.to}
              filterDisabled
              onQueryChange={noop}
              onSubmit={noop}
              onLivenessChange={noop}
              onFromChange={noop}
              onToChange={noop}
            />
            <GraphRetrievalCard
              query=""
              loading={false}
              onQueryChange={noop}
              onSubmit={noop}
            />
          </Stack>
        </Skeleton>
        {/* Inside the route's visible skeleton: no second delay. */}
        <GraphAreaLoading delayMs={0} />
      </Stack>
    </MemoryViewFrame>
  );
}

const SAMPLE_COUNTS = { PENDING: 0, RUNNING: 0, DONE: 3, FAILED: 0, DEAD: 0 };

const SAMPLE_SEARCH_ENTRIES: readonly ExplorerSearchLogEntry[] = [1, 2].map(
  (index): ExplorerSearchLogEntry => ({
    id: `memory-search-skeleton-${String(index)}`,
    query: 'Which database do the tests use?',
    queryDecryptFailed: false,
    topScores: null,
    injectedFacts: [],
    gatePassed: true,
    truncated: false,
    latencyMs: 120,
    createdAt: SAMPLE_TIME,
    user: { id: 'memory-search-skeleton', name: 'Sam Lee', email: '' },
  }),
);

const SAMPLE_CONFIG: ExplorerMemoryConfigSnapshot = {
  embedderId: 'sample-embedder',
  rerankerId: 'sample-reranker',
  tauRerank: 0.5,
  tauCosine: 0.5,
  efSearch: 64,
  triageModel: 'sample-model',
  distillModel: 'sample-model',
  judgeModel: 'sample-model',
};

/** `organization.memory.ops` */
export function organizationMemoryOpsLoadingBody(): JSX.Element {
  return (
    <MemoryViewFrame view="ops">
      <Skeleton
        loading
        label="Loading memory operations"
        testId="settings-skeleton-list"
        className="w-full"
      >
        <OpsViewLayout
          status="ALL"
          counts={SAMPLE_COUNTS}
          onStatusChange={noop}
          jobs={<IngestJobsSampleTable />}
          searchEntries={SAMPLE_SEARCH_ENTRIES}
          config={SAMPLE_CONFIG}
        />
      </Skeleton>
    </MemoryViewFrame>
  );
}

/**
 * `organization.memory.fact`: the way back to Facts, then the fact beside
 * its source transcript.
 */
export function organizationMemoryFactLoadingBody(
  route: SettingsRoute,
): JSX.Element {
  const orgId = memoryOrganizationId(route);
  return (
    <MemoryViewFrame view="facts">
      <div className="contents" inert>
        <MemoryFactsBackLink orgId={orgId} />
      </div>
      <Skeleton
        loading
        label="Loading memory fact"
        testId="settings-skeleton-list"
        className="w-full"
      >
        <div className={MEMORY_FACT_PAGE_GRID_CLASS}>
          <FactDetailDrawer
            orgId={orgId}
            detail={SAMPLE_FACT_DETAIL}
            embedded
          />
          <SourceTranscriptPanel
            transcript={SAMPLE_SOURCE_TRANSCRIPT}
            fallbackMessage={PlainTranscriptMessage}
          />
        </div>
      </Skeleton>
    </MemoryViewFrame>
  );
}
