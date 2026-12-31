import {
  CanopyErrorPayloadSchema,
  type CanopyErrorKind,
  type CanopyErrorPayload,
  type CanopyInstructionDefinition,
  type CanopyRetryDirective,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import { w5PathFreeMessage } from '../w5/workspace-metadata/wire-errors';
import { toCoreWorkspaceMetadataWireError } from './metadata-wire-errors';

type Retry = 'never' | 'refresh';
type CodeSuffix =
  | 'notFound'
  | 'readOnly'
  | 'configurationUnavailable'
  | 'invalidState'
  | 'originUnchecked';

interface RefusalShape {
  readonly kind: Exclude<CanopyErrorKind, 'internal'>;
  readonly retry: Retry;
  readonly code?: CodeSuffix;
}

const NOT_FOUND: RefusalShape = {
  kind: 'not_found',
  retry: 'never',
  code: 'notFound',
};
const INVALID: RefusalShape = { kind: 'invalid_argument', retry: 'never' };
const UNAVAILABLE: RefusalShape = {
  kind: 'capability_unavailable',
  retry: 'never',
};
const STATE: RefusalShape = {
  kind: 'failed_precondition',
  retry: 'never',
  code: 'invalidState',
};
const STALE_STATE: RefusalShape = { ...STATE, retry: 'refresh' };

const REFUSALS = {
  'not-found': NOT_FOUND,
  'invalid-request': INVALID,
  'invalid-branch-name': INVALID,
  'invalid-destination': INVALID,
  'not-multi-repo': INVALID,
  'duplicate-workspace': INVALID,
  'configuration-unavailable': {
    kind: 'failed_precondition',
    retry: 'refresh',
    code: 'configurationUnavailable',
  },
  'read-only-scope': {
    kind: 'failed_precondition',
    retry: 'never',
    code: 'readOnly',
  },
  'option-unavailable': UNAVAILABLE,
  'preview-unavailable': UNAVAILABLE,
  'feature-unavailable': UNAVAILABLE,
  'index-unavailable': STALE_STATE,
  'worktrees-unavailable': STALE_STATE,
  'has-worktrees': STALE_STATE,
  'branch-unavailable': STALE_STATE,
  'checkout-unavailable': STALE_STATE,
  'source-unavailable': STALE_STATE,
  'destination-unavailable': STALE_STATE,
  temporary: STATE,
  'not-temporary': STATE,
  'already-initialized': STATE,
  'no-source-repository': STATE,
  'repair-failed': STATE,
  'origin-unchecked': { ...STATE, code: 'originUnchecked' },
  'not-single-repo': STALE_STATE,
  'cowork-workspace': STATE,
  'organization-owned': STATE,
  'owner-mismatch': STATE,
  'organization-creation-unavailable': STATE,
  'organization-project-limit': STATE,
  'organization-already-bound': STATE,
  'organization-repository-inaccessible': STATE,
  'organization-shape-unsupported': STATE,
  'organization-repositories-missing': STATE,
  'organization-creation-failed': STATE,
  'organization-catalog-unavailable': STALE_STATE,
  'organization-remote-unreadable': STALE_STATE,
  'organization-repository-outside': STATE,
  'organization-repository-mismatch': STALE_STATE,
  'organization-sync-failed': STALE_STATE,
  'repository-not-local': STATE,
  'repository-id-conflict': STATE,
} as const satisfies Readonly<Record<string, RefusalShape>>;

export type CoreLifecycleRefusal = keyof typeof REFUSALS;

export function isCoreLifecycleRefusal(
  reason: string,
): reason is CoreLifecycleRefusal {
  return Object.prototype.hasOwnProperty.call(REFUSALS, reason);
}

export class CoreLifecycleRefusedError extends Error {
  constructor(
    readonly reason: CoreLifecycleRefusal,
    message: string,
    readonly hostError?: unknown,
  ) {
    super(message);
    this.name = 'CoreLifecycleRefusedError';
  }
}

const REFRESH_RESOURCES: Readonly<Record<string, string>> = {
  'core.worktree.branch.rename': 'core.worktree.get',
  'core.worktree.repair': 'core.worktree.get',
  'core.workspace.composition.combine': 'core.workspace.composition.options',
  'core.workspace.composition.split':
    'core.workspace.composition.split.preview',
};

function refreshResource(operation: string): string {
  return REFRESH_RESOURCES[operation] ?? 'core.workspace.get';
}

function operationDomain(operation: string): string {
  return operation.split('.')[1] ?? 'workspace';
}

function retryDirective(retry: Retry, operation: string): CanopyRetryDirective {
  return retry === 'never'
    ? { kind: 'never' }
    : { kind: 'after_refresh', resource: refreshResource(operation) };
}

function wireMessage(message: string): string {
  const text = w5PathFreeMessage(message).slice(0, 4_096);
  return text.length > 0 ? text : 'This change was refused.';
}

function conformed(
  definition: Pick<CanopyInstructionDefinition, 'error'>,
  payload: CanopyErrorPayload,
): CanopyErrorPayload {
  if (payload.code === undefined || definition.error.safeParse(payload).success)
    return payload;
  return {
    kind: payload.kind,
    message: payload.message,
    retry: payload.retry,
    ...(payload.details !== undefined && { details: payload.details }),
  };
}

function refusalPayload(
  error: CoreLifecycleRefusedError,
  operation: string,
): CanopyErrorPayload {
  const shape: RefusalShape = REFUSALS[error.reason];
  return {
    kind: shape.kind,
    message: wireMessage(error.message),
    details: { reason: error.reason },
    retry: retryDirective(shape.retry, operation),
    ...(shape.code && {
      code: `core.${operationDomain(operation)}.${shape.code}`,
    }),
  };
}

function commitPayload(
  payload: CanopyErrorPayload,
  operation: string,
): CanopyErrorPayload {
  const prefix = 'core.workspace.';
  const suffix = payload.code?.startsWith(prefix)
    ? payload.code.slice(prefix.length)
    : undefined;
  const { retry } = payload;
  return {
    ...payload,
    ...(suffix !== undefined && {
      code: `core.${operationDomain(operation)}.${suffix}`,
    }),
    retry:
      retry.kind === 'after_refresh'
        ? { ...retry, resource: refreshResource(operation) }
        : retry,
  };
}

export function toCoreLifecycleWireError(
  definition: Pick<CanopyInstructionDefinition, 'error'>,
  operation: string,
  error: unknown,
): unknown {
  if (error instanceof CoreLifecycleRefusedError)
    return new CanopyOperationError(
      conformed(definition, refusalPayload(error, operation)),
      error.hostError ?? error,
    );
  const mapped = toCoreWorkspaceMetadataWireError(
    { error: CanopyErrorPayloadSchema },
    operation,
    error,
  );
  if (!(mapped instanceof CanopyOperationError) || mapped === error)
    return mapped;
  return new CanopyOperationError(
    conformed(definition, commitPayload(mapped.payload, operation)),
    mapped.runtimeCause,
  );
}
