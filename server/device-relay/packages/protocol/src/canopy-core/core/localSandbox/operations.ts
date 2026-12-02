import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { keyedOperationErrorSchema } from '../shared';
import {
  CoreLocalSandboxBindingGetParamsSchema,
  CoreLocalSandboxBindingGetResultSchema,
  CoreLocalSandboxEnvironmentGetResultSchema,
  CoreLocalSandboxEnvironmentParamsSchema,
  CoreLocalSandboxGrantRequestListResultSchema,
  CoreLocalSandboxGrantRequestResolveParamsSchema,
  CoreLocalSandboxGrantRequestResolveResultSchema,
  CoreLocalSandboxProtectedFileReviewListResultSchema,
  CoreLocalSandboxProtectedFileReviewResolveParamsSchema,
  CoreLocalSandboxProtectedFileReviewResolveResultSchema,
  CoreLocalSandboxStatusGetResultSchema,
  CoreLocalSandboxWorktreeParamsSchema,
} from './schemas';

export const CORE_LOCAL_SANDBOX_GRANTS = {
  read: 'core.localSandbox.read',
  review: 'core.localSandbox.review',
} as const;

const queryError = CanopyErrorPayloadSchema.omit({ code: true }).extend({
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CORE_LOCAL_SANDBOX_QUERIES = defineCanopyQueryRegistry('core', {
  'core.localSandbox.environment.get': defineCanopyQuery({
    plane: 'core',
    domain: 'localSandbox',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.localSandbox.read'],
    error: queryError,
    params: CoreLocalSandboxWorktreeParamsSchema,
    result: CoreLocalSandboxEnvironmentGetResultSchema,
  }),
  'core.localSandbox.binding.get': defineCanopyQuery({
    plane: 'core',
    domain: 'localSandbox',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.localSandbox.read'],
    error: queryError,
    params: CoreLocalSandboxBindingGetParamsSchema,
    result: CoreLocalSandboxBindingGetResultSchema,
  }),
  'core.localSandbox.status.get': defineCanopyQuery({
    plane: 'core',
    domain: 'localSandbox',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.localSandbox.read'],
    error: queryError,
    params: CoreLocalSandboxWorktreeParamsSchema,
    result: CoreLocalSandboxStatusGetResultSchema,
  }),
  'core.localSandbox.protectedFileReview.list': defineCanopyQuery({
    plane: 'core',
    domain: 'localSandbox',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.localSandbox.read'],
    error: queryError,
    params: CoreLocalSandboxEnvironmentParamsSchema,
    result: CoreLocalSandboxProtectedFileReviewListResultSchema,
  }),
  'core.localSandbox.grantRequest.list': defineCanopyQuery({
    plane: 'core',
    domain: 'localSandbox',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.localSandbox.read'],
    error: queryError,
    params: CoreLocalSandboxEnvironmentParamsSchema,
    result: CoreLocalSandboxGrantRequestListResultSchema,
  }),
});

export const CORE_LOCAL_SANDBOX_INSTRUCTIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.localSandbox.protectedFileReview.resolve': defineCanopyInstruction({
      plane: 'core',
      domain: 'localSandbox',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.localSandbox.review'],
      params: CoreLocalSandboxProtectedFileReviewResolveParamsSchema,
      result: CoreLocalSandboxProtectedFileReviewResolveResultSchema,
      error: CanopyErrorPayloadSchema.omit({ code: true }).extend({
        retry: CanopyKeyedRetryDirectiveSchema,
      }),
    }),
    'core.localSandbox.grantRequest.resolve': defineCanopyInstruction({
      plane: 'core',
      domain: 'localSandbox',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.localSandbox.review'],
      params: CoreLocalSandboxGrantRequestResolveParamsSchema,
      result: CoreLocalSandboxGrantRequestResolveResultSchema,
      error: keyedOperationErrorSchema(['core.localSandbox.revisionConflict']),
    }),
  },
);
