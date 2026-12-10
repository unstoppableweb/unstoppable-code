'use client';

import type { FormEvent, JSX, ReactNode } from 'react';
import {
  Button,
  CenteredLoadingSpinner,
  DelayedLoadingPlaceholder,
  SearchField,
  SegmentedControl,
  SettingsSelect,
  Surface,
  TextInput,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import type {
  EvidenceFilter,
  FactCorpusMode,
  LivenessFilter,
} from './fact-corpus-filters';
import type { EntityGraphLiveness } from './graph-helpers';

/**
 * The Memory views' controls as plain display parts, so each view and its
 * loading skeleton draw the same ones. State and requests stay in the views.
 */

const FACT_CORPUS_MODES: ReadonlyArray<{
  readonly key: FactCorpusMode;
  readonly label: string;
}> = [
  { key: 'search', label: 'Search corpus' },
  { key: 'preview', label: 'Preview retrieval' },
];

const EVIDENCE_TYPE_OPTIONS: readonly SettingsSelectOption<EvidenceFilter>[] = [
  { value: '', label: 'All evidence' },
  { value: 'OBSERVED', label: 'Observed' },
  { value: 'ASSERTED', label: 'Asserted' },
  { value: 'INFERRED', label: 'Inferred' },
];

const FACT_LIVENESS_OPTIONS: readonly SettingsSelectOption<LivenessFilter>[] = [
  { value: 'live', label: 'Live' },
  { value: 'superseded', label: 'Superseded' },
  { value: 'all', label: 'All' },
];

/** Facts: search the corpus or preview retrieval. */
export function FactCorpusModeSwitch({
  mode,
  onChange,
}: {
  readonly mode: FactCorpusMode;
  readonly onChange: (mode: FactCorpusMode) => void;
}): JSX.Element {
  return (
    <SegmentedControl
      label="Facts tab mode"
      semantics="toggle"
      width="content"
      value={mode}
      onChange={onChange}
      options={FACT_CORPUS_MODES.map((item) => ({
        value: item.key,
        label: item.label,
      }))}
    />
  );
}

export interface FactCorpusSearchCardProps {
  readonly query: string;
  readonly evidenceType: EvidenceFilter;
  readonly liveness: LivenessFilter;
  readonly from: string;
  readonly to: string;
  readonly searchDisabled: boolean;
  readonly onQueryChange: (value: string) => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  readonly onEvidenceTypeChange: (value: string) => void;
  readonly onLivenessChange: (value: string) => void;
  readonly onFromChange: (value: string) => void;
  readonly onToChange: (value: string) => void;
}

/** The corpus search box and its filters. */
export function FactCorpusSearchCard({
  query,
  evidenceType,
  liveness,
  from,
  to,
  searchDisabled,
  onQueryChange,
  onSubmit,
  onEvidenceTypeChange,
  onLivenessChange,
  onFromChange,
  onToChange,
}: FactCorpusSearchCardProps): JSX.Element {
  return (
    <Surface gap="item" variant="base" corner="16" padding="default">
      <form onSubmit={onSubmit} className="flex gap-2">
        <SearchField
          value={query}
          onValueChange={onQueryChange}
          placeholder="Search organization memory"
          aria-label="Search organization memory"
          className="min-w-0 flex-1"
        />
        <Button
          type="submit"
          size="compact"
          disabled={searchDisabled}
          className="self-center"
        >
          Search
        </Button>
      </form>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <SettingsSelect
          value={evidenceType}
          onValueChange={onEvidenceTypeChange}
          width="fill"
          aria-label="Evidence type"
          options={EVIDENCE_TYPE_OPTIONS}
        />
        <SettingsSelect
          value={liveness}
          onValueChange={onLivenessChange}
          width="fill"
          aria-label="Fact liveness"
          options={FACT_LIVENESS_OPTIONS}
        />
        <TextInput
          density="settings"
          type="date"
          value={from}
          onChange={(event) => onFromChange(event.target.value)}
          aria-label="Created from"
        />
        <TextInput
          density="settings"
          type="date"
          value={to}
          onChange={(event) => onToChange(event.target.value)}
          aria-label="Created to"
        />
      </div>
    </Surface>
  );
}

// The graph area fills the space below the page header instead of a fixed
// 650px band; the floor keeps it usable in short windows. Shared by the graph
// section, the facts sidebar, and the loading/empty placeholders so the layout
// doesn't jump between states.
//
// `AppSidebarShell` makes its right-hand scrollport a size query container, so
// `cqh` measures the ACTUAL content region after the optional trial banner and
// mobile fallback header have taken their space. Viewport units are wrong here:
// the graph no longer lives directly in the viewport, and using `dvh` can make
// it overflow the inner scrollport or reserve space for chrome that is not in
// that region. The offset accounts for this page's own heading, tabs, gaps, and
// vertical gutters; the floor keeps the canvas usable in a short window.
export const GRAPH_AREA_HEIGHT = 'h-[max(560px,calc(100cqh-9rem))]';

/**
 * The graph area while its first graph loads. A spinner, not a skeleton: the
 * graph is drawn on a canvas, so there is nothing to measure. `delayMs={0}`
 * shows it at once, inside a skeleton already on screen.
 */
export function GraphAreaLoading({
  delayMs,
}: {
  readonly delayMs?: number;
}): JSX.Element {
  return (
    <div className={`flex ${GRAPH_AREA_HEIGHT}`}>
      <DelayedLoadingPlaceholder delayMs={delayMs}>
        <CenteredLoadingSpinner />
      </DelayedLoadingPlaceholder>
    </div>
  );
}

const GRAPH_LIVENESS_OPTIONS: readonly SettingsSelectOption<EntityGraphLiveness>[] =
  [
    { value: 'live', label: 'Live' },
    { value: 'superseded', label: 'Superseded' },
    { value: 'all', label: 'All' },
  ];

export interface EntityGraphFilterCardProps {
  readonly query: string;
  readonly liveness: EntityGraphLiveness;
  readonly from: string;
  readonly to: string;
  readonly filterDisabled: boolean;
  readonly onQueryChange: (value: string) => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  readonly onLivenessChange: (value: string) => void;
  readonly onFromChange: (value: string) => void;
  readonly onToChange: (value: string) => void;
}

/** The graph's entity-name filter and its fact filters. */
export function EntityGraphFilterCard({
  query,
  liveness,
  from,
  to,
  filterDisabled,
  onQueryChange,
  onSubmit,
  onLivenessChange,
  onFromChange,
  onToChange,
}: EntityGraphFilterCardProps): JSX.Element {
  return (
    <Surface gap="item" variant="base" corner="16" padding="default">
      <form onSubmit={onSubmit} className="flex gap-2">
        <SearchField
          value={query}
          onValueChange={onQueryChange}
          placeholder="Filter entities by name"
          aria-label="Filter entities by name"
          className="min-w-0 flex-1"
        />
        <Button
          type="submit"
          size="compact"
          disabled={filterDisabled}
          className="self-center"
        >
          Filter
        </Button>
      </form>
      <div className="grid gap-2 sm:grid-cols-3">
        <SettingsSelect
          value={liveness}
          onValueChange={onLivenessChange}
          width="fill"
          aria-label="Fact liveness"
          options={GRAPH_LIVENESS_OPTIONS}
        />
        <TextInput
          density="settings"
          type="date"
          value={from}
          onChange={(event) => onFromChange(event.target.value)}
          aria-label="Facts created from"
        />
        <TextInput
          density="settings"
          type="date"
          value={to}
          onChange={(event) => onToChange(event.target.value)}
          aria-label="Facts created to"
        />
      </div>
    </Surface>
  );
}

export interface GraphRetrievalCardProps {
  readonly query: string;
  readonly loading: boolean;
  readonly onQueryChange: (value: string) => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  /** The preview's error and result, under the explanation. */
  readonly children?: ReactNode;
}

/** The graph's retrieval probe: a query box and what a preview does. */
export function GraphRetrievalCard({
  query,
  loading,
  onQueryChange,
  onSubmit,
  children,
}: GraphRetrievalCardProps): JSX.Element {
  return (
    <Surface variant="base" corner="16" padding="default">
      <form onSubmit={onSubmit} className="flex gap-2">
        <SearchField
          value={query}
          onValueChange={onQueryChange}
          placeholder="Preview retrieval and highlight matched entities"
          aria-label="Retrieval highlight query"
          className="min-w-0 flex-1"
        />
        <Button
          type="submit"
          size="compact"
          disabled={query.trim().length === 0}
          loading={loading}
          loadingLabel="Previewing…"
          loadingSpinnerOnly
          className="self-center"
        >
          Highlight
        </Button>
      </form>
      <p className="pt-2 text-xs fg-secondary">
        Runs the exact turn-time retrieval pipeline. Entities of injected facts
        get a solid ring, near-miss candidates a dashed ring. Each preview
        counts against the shared search rate limit.
      </p>
      {children}
    </Surface>
  );
}
