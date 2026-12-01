import { z } from 'zod';
import {
  orgTranscriptRangeProblem,
  type OrgTranscriptExportRequestParams,
} from '@canopy/protocol/canopy-core';
import { OrgTranscriptError } from './errors';
import type { SessionSelectionFilters } from './session-selection';

/**
 * `OrganizationTranscriptExport.filtersJson`, written and read only through
 * this schema. A row the worker can't parse fails permanently.
 */
export const exportFiltersSchema = z.strictObject({
  version: z.literal(1),
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
  memberUserId: z.uuid().optional(),
  projectId: z.uuid().optional(),
  model: z.string().min(1).max(256).optional(),
  includePlans: z.boolean(),
  includeSummaries: z.boolean(),
});
export type ExportFilters = z.output<typeof exportFiltersSchema>;

type FilterInput = Pick<
  OrgTranscriptExportRequestParams,
  'from' | 'to' | 'memberUserId' | 'projectId' | 'model'
>;

/** Validates the server-enforced range rule and returns selection filters. */
export function selectionFilters(input: FilterInput): SessionSelectionFilters {
  const problem = orgTranscriptRangeProblem(input);
  if (problem !== null) throw new OrgTranscriptError('invalid', problem);
  return {
    from: new Date(input.from),
    to: new Date(input.to),
    ...(input.memberUserId === undefined
      ? {}
      : { memberUserId: input.memberUserId }),
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    ...(input.model === undefined ? {} : { model: input.model }),
  };
}

export function toExportFilters(
  input: OrgTranscriptExportRequestParams,
): ExportFilters {
  selectionFilters(input);
  return {
    version: 1,
    from: new Date(input.from).toISOString(),
    to: new Date(input.to).toISOString(),
    ...(input.memberUserId === undefined
      ? {}
      : { memberUserId: input.memberUserId }),
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    ...(input.model === undefined ? {} : { model: input.model }),
    includePlans: input.includePlans,
    includeSummaries: input.includeSummaries,
  };
}

/** Null when the stored JSON doesn't parse. */
export function parseExportFilters(value: unknown): ExportFilters | null {
  const parsed = exportFiltersSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
