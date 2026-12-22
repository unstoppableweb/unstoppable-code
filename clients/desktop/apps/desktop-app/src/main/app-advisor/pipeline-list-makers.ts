/**
 * Orchestrator's `pipeline.list` lists in the renderer, which cannot read
 * the local workflow history. Main adds each user workflow's `createdBy`
 * and applies the `createdBy` filter to the renderer's rows (BOTS-17
 * phase 02), so the renderer's request and result shapes are unchanged.
 */
import type { AgentJson } from '@canopy/agent-actions';
import type {
  AppAdvisorAction,
  AppAdvisorActionResponse,
} from '@canopy/desktop-shared/types';
import type { WorkflowProvenanceChat } from '@canopy/protocol/pipelines';
import {
  callerProvenanceChatReadDecider,
  withReadableMakerChats,
  withWorkflowMakers,
} from '../pipelines/workflow-provenance-reads';

/** The renderer's own bounds for `pipeline.list`. */
const RENDERER_PIPELINE_LIST_DEFAULT_LIMIT = 50;
const RENDERER_PIPELINE_LIST_MAX_LIMIT = 200;

export const PIPELINE_LIST_CREATED_BY_TRUNCATED_WARNING = `The createdBy filter looked at the first ${RENDERER_PIPELINE_LIST_MAX_LIMIT} matching workflows only. Narrow the query to see the rest.`;

type PipelineListAction = Extract<AppAdvisorAction, { type: 'pipeline.list' }>;

type Row = { [key: string]: AgentJson } & { id: string; source: string };

function isRecord(value: unknown): value is { [key: string]: AgentJson } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRow(value: AgentJson): value is Row {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.source === 'string'
  );
}

function clampLimit(value: number | undefined): number {
  return Math.max(
    1,
    Math.min(
      RENDERER_PIPELINE_LIST_MAX_LIMIT,
      Math.floor(value ?? RENDERER_PIPELINE_LIST_DEFAULT_LIMIT),
    ),
  );
}

export async function dispatchAppAdvisorPipelineList(
  action: PipelineListAction,
  caller: WorkflowProvenanceChat,
  dispatch: (action: PipelineListAction) => Promise<AppAdvisorActionResponse>,
): Promise<AppAdvisorActionResponse> {
  const { createdBy, ...listed } = action;
  const response = await dispatch(
    createdBy === undefined
      ? listed
      : { ...listed, limit: RENDERER_PIPELINE_LIST_MAX_LIMIT },
  );
  const result = response.result;
  if (
    response.ok !== true ||
    !isRecord(result) ||
    !Array.isArray(result.pipelines)
  )
    return response;
  // Only the renderer's rows are decorated, and a maker's chat address
  // stays only when the caller may read that chat.
  const rows = await withReadableMakerChats(
    await withWorkflowMakers(result.pipelines.filter(isRow), createdBy, caller),
    callerProvenanceChatReadDecider(caller),
  );
  if (createdBy === undefined)
    return { ...response, result: { ...result, pipelines: rows } };
  const limit = clampLimit(action.limit);
  const filters = isRecord(result.filters) ? result.filters : {};
  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  const truncated =
    typeof result.totalMatches === 'number' &&
    result.totalMatches > result.pipelines.length;
  return {
    ...response,
    result: {
      ...result,
      filters: { ...filters, createdBy, limit },
      totalMatches: rows.length,
      returned: Math.min(rows.length, limit),
      pipelines: rows.slice(0, limit),
      warnings: truncated
        ? [...warnings, PIPELINE_LIST_CREATED_BY_TRUNCATED_WARNING]
        : warnings,
    },
  };
}
