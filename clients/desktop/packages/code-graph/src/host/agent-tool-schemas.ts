import { z } from 'zod';
import {
  CODE_GRAPH_IMPACT_MAX_DEPTH,
  CODE_GRAPH_IMPACT_MAX_NODES,
  CODE_GRAPH_QUERY_MODES,
  CODE_GRAPH_TOOL_MAX_RESULTS,
} from '../types/code-graph-tools';

export const CODE_GRAPH_IPC_CHANNEL_TARGET_NOTE =
  'For mode "ipc-channel", target is the channel\'s bare declaration key (e.g. `panelLayoutLoad`) or a qualified name (`path/to/file.ts::ipc.<key>`); its string value (e.g. `panel-layout:load`) also resolves it, as a fallback when the key lookup finds no match.';
export const CODE_GRAPH_DERIVED_MODE_TARGET_NOTE =
  'target is ignored for modes "communities"/"hubs" (omit it); for mode "flows" it is an optional symbol qualified name filter (omit to list top flows overall, or provide one to list only flows containing that symbol). Every other mode requires target. Modes "call-path" (directed calls) and "relationship-path" (undirected explanation) also require to; the returned hops preserve edge direction and evidence, and distinguish no path from budget exhaustion.';
export const CODE_GRAPH_TARGET_FIELD_DESCRIPTION = `Symbol qualified name (path/to/file.ts::Parent.name form) or file path, depending on mode. ${CODE_GRAPH_IPC_CHANNEL_TARGET_NOTE} ${CODE_GRAPH_DERIVED_MODE_TARGET_NOTE}`;

export const CODE_GRAPH_BASE_REF_PARAM_DESCRIPTION =
  'Git ref/branch/commit to diff against. Omit to use the default resolution chain: merge-base against origin/develop, then develop, then origin/main, then main (first that resolves), else HEAD.';
export const CODE_GRAPH_CHANGE_IMPACT_REPO_ID_DESCRIPTION =
  'Optional repo id/name for multi-repo projects. Omit to use the first repository in this worktree.';

export const getCodeGraphContextSchema = z.object({}).strict();

export const buildOrUpdateCodeGraphSchema = z.object({}).strict();

const codeGraphDetailLevelSchema = z.enum(['minimal', 'standard']);

export const queryCodeGraphSchema = z.object({
  mode: z
    .enum(CODE_GRAPH_QUERY_MODES)
    .describe(`Query mode. One of: ${CODE_GRAPH_QUERY_MODES.join(', ')}.`),
  target: z
    .string()
    .min(1)
    .optional()
    .describe(CODE_GRAPH_TARGET_FIELD_DESCRIPTION),
  to: z
    .string()
    .min(1)
    .optional()
    .describe('Second endpoint for call-path or relationship-path.'),
  maxDepth: z
    .number()
    .int()
    .min(1)
    .max(12)
    .optional()
    .describe('Path depth budget (default 6, maximum 12).'),
  maxNodes: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe('Path visited-node budget (default 200, maximum 500).'),
  repoId: z
    .string()
    .optional()
    .describe(
      'Optional repo id/name for multi-repo projects. Omit for a single-repo worktree.',
    ),
  detailLevel: codeGraphDetailLevelSchema
    .optional()
    .describe(
      'minimal (default) returns up to 5 hits; standard returns up to `limit` hits.',
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(CODE_GRAPH_TOOL_MAX_RESULTS)
    .optional()
    .describe(
      `Maximum hits to return at detailLevel "standard" (1-${CODE_GRAPH_TOOL_MAX_RESULTS}).`,
    ),
});

export const searchCodeGraphSchema = z.object({
  query: z.string().min(1).describe('Search text for symbol name or fragment.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(CODE_GRAPH_TOOL_MAX_RESULTS)
    .optional()
    .describe(
      `Maximum hits to return at detailLevel "standard" (1-${CODE_GRAPH_TOOL_MAX_RESULTS}).`,
    ),
  detailLevel: codeGraphDetailLevelSchema
    .optional()
    .describe(
      'minimal (default) returns up to 5 hits; standard returns up to `limit` hits.',
    ),
});

export const explainCodeSymbolSchema = z.object({
  qualifiedName: z
    .string()
    .min(1)
    .describe('Symbol qualified name in path/to/file.ts::Parent.name form.'),
  repoId: z
    .string()
    .optional()
    .describe(
      'Optional repo id/name for multi-repo projects. Omit for a single-repo worktree.',
    ),
});

export const getImpactRadiusSchema = z.object({
  target: z
    .string()
    .min(1)
    .describe(
      'Symbol qualified name (path/to/file.ts::Parent.name form) or file path.',
    ),
  maxDepth: z
    .number()
    .int()
    .min(1)
    .max(CODE_GRAPH_IMPACT_MAX_DEPTH)
    .optional()
    .describe(`Maximum traversal depth (1-${CODE_GRAPH_IMPACT_MAX_DEPTH}).`),
  maxNodes: z
    .number()
    .int()
    .min(1)
    .max(CODE_GRAPH_IMPACT_MAX_NODES)
    .optional()
    .describe(`Maximum impacted nodes (1-${CODE_GRAPH_IMPACT_MAX_NODES}).`),
  detailLevel: codeGraphDetailLevelSchema
    .optional()
    .describe(
      'minimal (default) returns up to 5 hits; standard returns up to maxNodes hits.',
    ),
});

export const detectChangedSymbolsSchema = z.object({
  baseRef: z
    .string()
    .optional()
    .describe(CODE_GRAPH_BASE_REF_PARAM_DESCRIPTION),
  repoId: z
    .string()
    .optional()
    .describe(CODE_GRAPH_CHANGE_IMPACT_REPO_ID_DESCRIPTION),
  detailLevel: codeGraphDetailLevelSchema
    .optional()
    .describe(
      'minimal (default) returns up to 5 changed symbols; standard returns up to 200.',
    ),
});

export const compareChangeImpactSchema = z.object({
  baseRef: z
    .string()
    .optional()
    .describe(CODE_GRAPH_BASE_REF_PARAM_DESCRIPTION),
  repoId: z
    .string()
    .optional()
    .describe(CODE_GRAPH_CHANGE_IMPACT_REPO_ID_DESCRIPTION),
  maxDepth: z
    .number()
    .int()
    .min(1)
    .max(CODE_GRAPH_IMPACT_MAX_DEPTH)
    .optional()
    .describe(`Maximum traversal depth (1-${CODE_GRAPH_IMPACT_MAX_DEPTH}).`),
  detailLevel: codeGraphDetailLevelSchema
    .optional()
    .describe(
      'minimal (default) returns up to 5 items per list field; standard returns full lists (capped at 200 for added/removed/signature-changed and impacted symbols).',
    ),
});

export const getReviewContextSchema = z.object({
  baseRef: z
    .string()
    .optional()
    .describe(CODE_GRAPH_BASE_REF_PARAM_DESCRIPTION),
  repoId: z
    .string()
    .optional()
    .describe(CODE_GRAPH_CHANGE_IMPACT_REPO_ID_DESCRIPTION),
  detailLevel: codeGraphDetailLevelSchema
    .optional()
    .describe(
      'minimal (default) returns up to 5 items per list field; standard returns full lists (capped at 200 changed symbols).',
    ),
});
