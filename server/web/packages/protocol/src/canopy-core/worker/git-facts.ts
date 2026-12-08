import { z } from 'zod';
import { defineCanopyQuery, defineCanopyQueryRegistry } from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';
import {
  WorkerGitCheckoutScopeSchema,
  WorkerGitObjectIdSchema,
} from './git-branch-writes';

/** A ref name or full object id; never a revision expression or command option. */
export function isWorkerGitFactRef(value: string): boolean {
  return value.length <= 256 && isWorkerGitFactRefShape(value);
}

/**
 * The shape rules of {@link isWorkerGitFactRef} without its length cap, for a
 * ref the daemon derives from HEAD rather than one a caller supplies.
 */
export function isWorkerGitFactRefShape(value: string): boolean {
  return (
    value.length > 0 &&
    !value.startsWith('-') &&
    !value.startsWith('/') &&
    !value.endsWith('/') &&
    Array.from(value).every(
      (character) =>
        character.charCodeAt(0) > 32 && character.charCodeAt(0) !== 127,
    ) &&
    !/[~^:?*\[\\]/.test(value) &&
    !value.includes('..') &&
    !value.includes('@{') &&
    !value.includes('//') &&
    value !== '@' &&
    value
      .split('/')
      .every(
        (part) =>
          !part.startsWith('.') &&
          !part.endsWith('.') &&
          !part.endsWith('.lock'),
      )
  );
}

export const WorkerGitFactRefSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(isWorkerGitFactRef);
export const WORKER_GIT_FACT_MAX_REFS = 64;
/** Omitted worktreeId selects the workspace's recorded reference repository. */
export const WorkerGitFactScopeSchema = WorkerGitCheckoutScopeSchema.partial({
  worktreeId: true,
});
export type WorkerGitFactScope = z.output<typeof WorkerGitFactScopeSchema>;
const repositoryParams = z.strictObject({ scope: WorkerGitFactScopeSchema });
export const WORKER_GIT_FACT_ERROR_CODES = [
  'worker.git.facts.invalidScope',
  'worker.git.facts.scopeUnsupported',
] as const;
const queryError = CanopyErrorPayloadSchema.extend({
  code: z.enum(WORKER_GIT_FACT_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const WorkerGitMergeBaseGetParamsSchema = repositoryParams.extend({
  candidates: z
    .array(WorkerGitFactRefSchema)
    .min(1)
    .max(WORKER_GIT_FACT_MAX_REFS),
});
export const WorkerGitMergeBaseGetResultSchema = z.strictObject({
  selectedRef: WorkerGitFactRefSchema.nullable(),
  mergeBaseSha: WorkerGitObjectIdSchema.nullable(),
});

/** Publication is the current branch's local origin tracking ref, not a network probe. */
export const WorkerGitBranchPublicationGetParamsSchema = repositoryParams;
export const WorkerGitBranchPublicationGetResultSchema = z.strictObject({
  published: z.boolean().nullable(),
});

export const WORKER_GIT_FACT_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'worker',
  {
    'worker.git.mergeBase.get': defineCanopyQuery({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitMergeBaseGetParamsSchema,
      result: WorkerGitMergeBaseGetResultSchema,
      error: queryError,
      idempotency: 'inherent',
      requiredGrants: ['worker.git.read'],
    }),
    'worker.git.branch.publication.get': defineCanopyQuery({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitBranchPublicationGetParamsSchema,
      result: WorkerGitBranchPublicationGetResultSchema,
      error: queryError,
      idempotency: 'inherent',
      requiredGrants: ['worker.git.read'],
    }),
  },
);
export type WorkerGitMergeBaseGetParams = z.output<
  typeof WorkerGitMergeBaseGetParamsSchema
>;
export type WorkerGitMergeBaseGetResult = z.output<
  typeof WorkerGitMergeBaseGetResultSchema
>;
export type WorkerGitBranchPublicationGetParams = z.output<
  typeof WorkerGitBranchPublicationGetParamsSchema
>;
export type WorkerGitBranchPublicationGetResult = z.output<
  typeof WorkerGitBranchPublicationGetResultSchema
>;
