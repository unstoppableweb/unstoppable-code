import type {
  ExplorerEvidenceType,
  ExplorerFact,
  ExplorerRankedFact,
  EXPLORER_LIVENESS_FILTERS,
} from '@canopy/protocol/settings/organization-memory';

export type FactCorpusMode = 'search' | 'preview';
export type EvidenceFilter = ExplorerEvidenceType | '';
export type LivenessFilter = (typeof EXPLORER_LIVENESS_FILTERS)[number];

export interface FactCorpusFilters {
  readonly mode: FactCorpusMode;
  readonly query: string;
  readonly submittedQuery: string;
  readonly evidenceType: EvidenceFilter;
  readonly liveness: LivenessFilter;
  readonly from: string;
  readonly to: string;
}

export const INITIAL_FACT_CORPUS_FILTERS: FactCorpusFilters = {
  mode: 'search',
  query: '',
  submittedQuery: '',
  evidenceType: '',
  liveness: 'live',
  from: '',
  to: '',
};

export function isDefaultFilters(filters: FactCorpusFilters): boolean {
  return (
    filters.mode === INITIAL_FACT_CORPUS_FILTERS.mode &&
    filters.query === INITIAL_FACT_CORPUS_FILTERS.query &&
    filters.submittedQuery === INITIAL_FACT_CORPUS_FILTERS.submittedQuery &&
    filters.evidenceType === INITIAL_FACT_CORPUS_FILTERS.evidenceType &&
    filters.liveness === INITIAL_FACT_CORPUS_FILTERS.liveness &&
    filters.from === INITIAL_FACT_CORPUS_FILTERS.from &&
    filters.to === INITIAL_FACT_CORPUS_FILTERS.to
  );
}

export interface FactCorpusFirstPage {
  readonly facts: ReadonlyArray<ExplorerFact | ExplorerRankedFact>;
  readonly nextCursor: string | null;
  readonly readWithDefaultFilters: boolean;
}

export function isEmptyCorpus(
  filters: FactCorpusFilters,
  page: FactCorpusFirstPage,
): boolean {
  return (
    isDefaultFilters(filters) &&
    page.readWithDefaultFilters &&
    page.facts.length === 0 &&
    page.nextCursor === null
  );
}
