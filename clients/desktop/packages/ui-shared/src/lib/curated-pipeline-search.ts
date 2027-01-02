import type {
  CuratedPipelineListQuery,
  CuratedPipelineSummary,
} from '@canopy/protocol/pipeline-catalog';

export function filterCuratedPipelinesBySearch(
  rows: readonly CuratedPipelineSummary[],
  search: string | undefined,
): CuratedPipelineSummary[] {
  const needle = search?.trim().toLowerCase() ?? '';
  if (needle === '') return [...rows];
  return rows.filter(
    (row) =>
      row.name.toLowerCase().includes(needle) ||
      row.shortDescription.toLowerCase().includes(needle) ||
      row.key.toLowerCase().includes(needle),
  );
}

export function filterCuratedPipelines(
  rows: readonly CuratedPipelineSummary[],
  query: CuratedPipelineListQuery,
): CuratedPipelineSummary[] {
  return filterCuratedPipelinesBySearch(rows, query.q).filter(
    (row) =>
      (!query.category || row.categories.includes(query.category)) &&
      (!query.triggerType || row.triggerTypes.includes(query.triggerType)) &&
      (!query.scope || row.scopes.includes(query.scope)),
  );
}

export function curatedPipelineFiltersActive(
  query: CuratedPipelineListQuery,
): boolean {
  return Boolean(
    query.q?.trim() || query.category || query.triggerType || query.scope,
  );
}

export function sameCuratedPipelineFilters(
  a: CuratedPipelineListQuery,
  b: CuratedPipelineListQuery,
): boolean {
  return (
    (a.q?.trim() ?? '') === (b.q?.trim() ?? '') &&
    (a.category ?? '') === (b.category ?? '') &&
    a.triggerType === b.triggerType &&
    a.scope === b.scope
  );
}
