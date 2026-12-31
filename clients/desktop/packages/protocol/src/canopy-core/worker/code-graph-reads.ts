import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';
import { utf8ByteLength } from '../utf8-length';
import { WORKER_CODE_GRAPH_GRANTS } from './code-graph';

const id = z.string().min(1).max(512);

export const WorkerCodeGraphJsonValueSchema = z
  .unknown()
  .refine((value) => isGraphJsonValue(value), 'Expected JSON-safe data');

export const WORKER_CODE_GRAPH_SNAPSHOT_MAX_BYTES = 256 * 1024 * 1024;

export const CODE_GRAPH_SNAPSHOT_MAX_BYTES_MARKER = Symbol.for(
  'canopy.codeGraphSnapshotMaxBytes',
);

export function codeGraphSnapshotJsonWithin(maxBytes: number): z.ZodUnknown {
  const schema = z
    .unknown()
    .refine(
      (value) => isGraphJsonValue(value, maxBytes),
      'Expected JSON-safe data within the snapshot size limit',
    );
  Object.defineProperty(schema, CODE_GRAPH_SNAPSHOT_MAX_BYTES_MARKER, {
    value: maxBytes,
  });
  return schema;
}

function isGraphJsonValue(
  value: unknown,
  maxBytes = Number.POSITIVE_INFINITY,
): boolean {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return false;
  }
  if (
    serialized !== undefined &&
    (serialized.length > maxBytes ||
      (Number.isFinite(maxBytes) && utf8ByteLength(serialized) > maxBytes))
  )
    return false;
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (
      next === null ||
      typeof next === 'string' ||
      typeof next === 'boolean' ||
      (typeof next === 'number' && Number.isFinite(next))
    )
      continue;
    if (typeof next !== 'object') return false;
    if (Array.isArray(next)) {
      const items: readonly unknown[] = next;
      for (const item of items) pending.push(item);
      continue;
    }
    const prototype: unknown = Object.getPrototypeOf(next);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const members: readonly unknown[] = Object.values(next);
    for (const member of members) pending.push(member);
  }
  return true;
}
const target = z.string().max(4_096);
const limit = z.number().int().min(0).max(10_000);
const depth = z.number().int().min(0).max(1_000);

export const WorkerCodeGraphScopeSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
});

export type WorkerCodeGraphScope = z.output<typeof WorkerCodeGraphScopeSchema>;

export const WorkerCodeGraphWorkspaceBaseScopeSchema = z.strictObject({
  kind: z.literal('workspace_base'),
  workspaceId: id,
});

export type WorkerCodeGraphWorkspaceBaseScope = z.output<
  typeof WorkerCodeGraphWorkspaceBaseScopeSchema
>;

export const WorkerCodeGraphReadCallSchema = z.union([
  z.strictObject({
    method: z.literal('relationship-path'),
    options: z.strictObject({
      mode: z.enum(['call-path', 'relationship-path']),
      target,
      to: target,
      repoId: id.optional(),
      maxDepth: depth.optional(),
      maxNodes: limit.optional(),
    }),
  }),
  z.strictObject({ method: z.literal('status') }),
  z.strictObject({
    method: z.enum([
      'file-summary',
      'scripts-for-file',
      'ipc-channel',
      'symbol-detail',
      'community-for-symbol',
      'callers',
      'callees',
      'importers',
      'imports',
      'children',
      'tests-for',
      'docs-for',
      'rationale-for',
    ]),
    target,
    repoId: id.optional(),
  }),
  z.strictObject({ method: z.literal('derived-stats'), repoId: id.optional() }),
  z.strictObject({
    method: z.enum(['communities', 'flows', 'hubs']),
    repoId: id.optional(),
    limit,
  }),
  z.strictObject({
    method: z.literal('flows-for-symbol'),
    target,
    repoId: id.optional(),
    limit,
  }),
  z.strictObject({
    method: z.literal('search'),
    query: z.string().max(4_096),
    limit,
  }),
  z.strictObject({
    method: z.literal('impact-radius'),
    target,
    options: z.strictObject({
      maxDepth: depth.optional(),
      maxNodes: limit.optional(),
    }),
  }),
]);

export const WorkerCodeGraphReadSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('calls'),
    calls: z.array(WorkerCodeGraphReadCallSchema).max(64),
  }),
  z.strictObject({ kind: z.literal('summary') }),
  z.strictObject({ kind: z.literal('build-stamp') }),
  z.strictObject({
    kind: z.literal('detect-changed'),
    repoId: id,
    baseRef: z.string().min(1).max(1_024),
  }),
  z.strictObject({
    kind: z.literal('change-impact'),
    repoId: id,
    baseRef: z.string().min(1).max(1_024),
    maxDepth: depth.optional(),
  }),
]);

export type WorkerCodeGraphRead = z.output<typeof WorkerCodeGraphReadSchema>;

export const WORKER_CODE_GRAPH_QUERY_KINDS = [
  'context',
  'query',
  'search',
  'explain',
  'impact-radius',
  'detect-changed',
  'compare-impact',
  'review-context',
  'ui-summary',
  'fingerprint-metadata',
] as const;

export const WorkerCodeGraphQueryParamsSchema = z
  .strictObject({
    scope: z.union([
      WorkerCodeGraphScopeSchema,
      WorkerCodeGraphWorkspaceBaseScopeSchema,
    ]),
    queryKind: z.enum(WORKER_CODE_GRAPH_QUERY_KINDS),
    read: WorkerCodeGraphReadSchema,
  })
  .refine(
    ({ scope, queryKind, read }) =>
      !('kind' in scope) ||
      (queryKind === 'ui-summary' && read.kind === 'summary'),
    {
      message: 'A workspace base graph answers only its summary.',
      path: ['read'],
    },
  );

export type WorkerCodeGraphQueryParams = z.output<
  typeof WorkerCodeGraphQueryParamsSchema
>;

const graphState = {
  buildState: z.enum(['idle', 'queued', 'running']),
};

export const WorkerCodeGraphStatusGetParamsSchema = z.strictObject({
  scope: WorkerCodeGraphScopeSchema,
});

export const WorkerCodeGraphStatusGetResultSchema = z.strictObject({
  presence: z.enum(['present', 'absent']),
  ...graphState,
});

export type WorkerCodeGraphStatusGetResult = z.output<
  typeof WorkerCodeGraphStatusGetResultSchema
>;

export const WORKER_CODE_GRAPH_READ_REPORT_CAPABILITY =
  'worker.codeGraph.readReport';

export const WORKER_CODE_GRAPH_READ_KINDS = [
  ...WORKER_CODE_GRAPH_QUERY_KINDS,
  'base-validation',
  'snapshot-export',
  'snapshot-import',
] as const;

export const WORKER_CODE_GRAPH_READ_FAILURES = [
  'queue-timeout',
  'execution-timeout',
  'busy',
  'worker-exit',
  'canceled',
  'invalid-response',
  'database-error',
] as const;

const milliseconds = z.number().min(0).max(86_400_000);

export const WorkerCodeGraphReportedReadSchema = z.strictObject({
  kind: z.enum(WORKER_CODE_GRAPH_READ_KINDS),
  outcome: z.enum(['success', 'error', 'timeout', 'canceled']),
  queueDurationMs: milliseconds,
  executionDurationMs: milliseconds,
  readFailure: z.enum(WORKER_CODE_GRAPH_READ_FAILURES).optional(),
});

export type WorkerCodeGraphReportedRead = z.output<
  typeof WorkerCodeGraphReportedReadSchema
>;

export const WorkerCodeGraphReadReportSchema = z.strictObject({
  reads: z.array(WorkerCodeGraphReportedReadSchema).max(64),
});

export type WorkerCodeGraphReadReport = z.output<
  typeof WorkerCodeGraphReadReportSchema
>;

export const WorkerCodeGraphReadFailureDetailsSchema = z.strictObject({
  read: WorkerCodeGraphReadReportSchema,
});

export const WorkerCodeGraphQueryResultSchema = z.strictObject({
  presence: z.enum(['present', 'absent']),
  ...graphState,
  result: z.strictObject({
    kind: z.enum([
      'calls',
      'readonly-summary',
      'fingerprint-metadata',
      'detect-changed',
      'change-impact',
      'workspace-base-summary',
    ]),
    value: WorkerCodeGraphJsonValueSchema,
  }),
  read: WorkerCodeGraphReadReportSchema.optional(),
});

export type WorkerCodeGraphQueryResult = z.output<
  typeof WorkerCodeGraphQueryResultSchema
>;

export const WORKER_CODE_GRAPH_READ_FAILURE_CODES = [
  'worker.codeGraph.read.busy',
  'worker.codeGraph.read.queueTimeout',
  'worker.codeGraph.read.executionTimeout',
  'worker.codeGraph.read.hostExit',
  'worker.codeGraph.read.canceled',
  'worker.codeGraph.read.invalidResponse',
  'worker.codeGraph.read.databaseError',
] as const;

export const WORKER_CODE_GRAPH_REQUEST_ERROR_CODES = [
  'worker.codeGraph.invalidScope',
  'worker.codeGraph.notFound',
  'worker.codeGraph.invalidState',
] as const;

const readErrorCode = z.enum([
  ...WORKER_CODE_GRAPH_READ_FAILURE_CODES,
  ...WORKER_CODE_GRAPH_REQUEST_ERROR_CODES,
]);

export const WorkerCodeGraphQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: readErrorCode.optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const WorkerCodeGraphSnapshotExportParamsSchema = z.strictObject({
  scope: WorkerCodeGraphScopeSchema,
  repoId: id.optional(),
});

export const WorkerCodeGraphSnapshotExportResultSchema = z.strictObject({
  snapshot: WorkerCodeGraphJsonValueSchema,
});

export const WorkerCodeGraphSnapshotImportParamsSchema = z.strictObject({
  scope: WorkerCodeGraphScopeSchema,
  repoId: id.optional(),
  snapshot: codeGraphSnapshotJsonWithin(WORKER_CODE_GRAPH_SNAPSHOT_MAX_BYTES),
});

export type WorkerCodeGraphSnapshotImportParams = z.output<
  typeof WorkerCodeGraphSnapshotImportParamsSchema
>;

export const WorkerCodeGraphSnapshotImportResultSchema = z.strictObject({
  filesImported: z.number().int().nonnegative(),
  symbolsImported: z.number().int().nonnegative(),
  edgesImported: z.number().int().nonnegative(),
  warnings: z.array(z.string().max(4_096)).max(1_000),
});

export const WorkerCodeGraphSnapshotImportErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        ...WORKER_CODE_GRAPH_READ_FAILURE_CODES,
        ...WORKER_CODE_GRAPH_REQUEST_ERROR_CODES,
        'worker.codeGraph.idempotencyKeyReused',
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const WORKER_CODE_GRAPH_LANGUAGE_CHECKS = ['static', 'load'] as const;

export const WorkerCodeGraphLanguagesValidateParamsSchema = z.strictObject({
  scope: WorkerCodeGraphScopeSchema,
  check: z.enum(WORKER_CODE_GRAPH_LANGUAGE_CHECKS).optional(),
});

export type WorkerCodeGraphLanguagesValidateParams = z.output<
  typeof WorkerCodeGraphLanguagesValidateParamsSchema
>;

export const WorkerCodeGraphLanguagesValidateResultSchema = z.strictObject({
  config: z.enum(['absent', 'invalid', 'present']),
  languages: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(512),
        extensions: z.array(z.string().min(1).max(256)).max(256),
        index: z.number().int().nonnegative().optional(),
        abiVersion: z.number().int().nonnegative().optional(),
      }),
    )
    .max(256),
  diagnostics: z
    .array(
      z.strictObject({
        entryId: z.string().max(512).nullable(),
        index: z.number().int().min(-1),
        message: z.string().max(4_096),
      }),
    )
    .max(1_024),
});

export type WorkerCodeGraphLanguagesValidateResult = z.output<
  typeof WorkerCodeGraphLanguagesValidateResultSchema
>;

export const WORKER_CODE_GRAPH_READ_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('worker', {
    'worker.codeGraph.status.get': defineCanopyQuery({
      plane: 'worker',
      domain: 'codeGraph',
      version: 1,
      placement: 'target-selectable',
      params: WorkerCodeGraphStatusGetParamsSchema,
      result: WorkerCodeGraphStatusGetResultSchema,
      error: WorkerCodeGraphQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_CODE_GRAPH_GRANTS.read],
    }),
    'worker.codeGraph.query': defineCanopyQuery({
      plane: 'worker',
      domain: 'codeGraph',
      version: 1,
      placement: 'target-selectable',
      params: WorkerCodeGraphQueryParamsSchema,
      result: WorkerCodeGraphQueryResultSchema,
      error: WorkerCodeGraphQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_CODE_GRAPH_GRANTS.read],
    }),
    'worker.codeGraph.snapshot.export': defineCanopyQuery({
      plane: 'worker',
      domain: 'codeGraph',
      version: 1,
      placement: 'target-selectable',
      params: WorkerCodeGraphSnapshotExportParamsSchema,
      result: WorkerCodeGraphSnapshotExportResultSchema,
      error: WorkerCodeGraphQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_CODE_GRAPH_GRANTS.read],
    }),
    'worker.codeGraph.languages.validate': defineCanopyQuery({
      plane: 'worker',
      domain: 'codeGraph',
      version: 1,
      placement: 'target-selectable',
      params: WorkerCodeGraphLanguagesValidateParamsSchema,
      result: WorkerCodeGraphLanguagesValidateResultSchema,
      error: WorkerCodeGraphQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_CODE_GRAPH_GRANTS.read],
    }),
  });

export const WORKER_CODE_GRAPH_WRITE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.codeGraph.snapshot.import': defineCanopyInstruction({
      plane: 'worker',
      domain: 'codeGraph',
      version: 1,
      placement: 'target-selectable',
      params: WorkerCodeGraphSnapshotImportParamsSchema,
      result: WorkerCodeGraphSnapshotImportResultSchema,
      error: WorkerCodeGraphSnapshotImportErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_CODE_GRAPH_GRANTS.write],
    }),
  });
