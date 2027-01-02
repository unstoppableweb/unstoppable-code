import {
  CORE_WORKSPACE_REPO_RULES_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyErrorKind,
  type CanopyInstructionHandler,
  type CanopyQueryHandler,
  type CoreWorkspaceRepoRulesComposeParams,
  type CoreWorkspaceRepoRulesErrorCode,
  type CoreWorkspaceRepoRulesPresenceParams,
  type CoreWorkspaceRepoRulesPresenceResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import {
  isStorageOutcomeUnknownError,
  StorageWriteRefusedError,
} from '../../storage';
import type { CanopyHandlerContext } from '../../runtime/types';
import { repoRulesPolicyErrorCode, type RepoRulesPolicy } from './repo-rules';

export const DAEMON_WORKSPACE_REPO_RULES_CALLER_GRANTS = [
  CORE_WORKSPACE_REPO_RULES_GRANTS.read,
  CORE_WORKSPACE_REPO_RULES_GRANTS.write,
] as const;

export const DAEMON_WORKSPACE_REPO_RULES_PEER_GRANT =
  'core.workspace.repoRules.local';
export const DAEMON_WORKSPACE_REPO_RULES_PEER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [DAEMON_WORKSPACE_REPO_RULES_PEER_GRANT];

export const REPO_RULES_LOCAL_ONLY_MESSAGE =
  'Editor setup is available on the local desktop.';

export function isRepoRulesLocalCaller(
  caller: Pick<CanopyCallerDescriptor, 'principalId' | 'interfaceKind'>,
): boolean {
  return (
    caller.principalId === 'local-desktop-user' &&
    caller.interfaceKind === 'desktop'
  );
}

export function repoRulesSessionKey(
  caller: Pick<CanopyCallerDescriptor, 'principalId' | 'clientInstanceId'>,
): string {
  return `${caller.principalId}:${caller.clientInstanceId}`;
}

export interface CoreWorkspaceRepoRulesBinding {
  policy: RepoRulesPolicy;
  errorCode?: (error: unknown) => CoreWorkspaceRepoRulesErrorCode | undefined;
  compose(params: CoreWorkspaceRepoRulesComposeParams): Promise<string>;
  presence(
    params: CoreWorkspaceRepoRulesPresenceParams,
  ): Promise<CoreWorkspaceRepoRulesPresenceResult>;
}

export interface CoreWorkspaceRepoRulesHost {
  load(): Promise<CoreWorkspaceRepoRulesBinding>;
}

export interface CoreWorkspaceRepoRulesHandlers {
  queries: {
    'core.workspace.repoRules.scan': CanopyQueryHandler<
      'core.workspace.repoRules.scan',
      CanopyHandlerContext
    >;
    'core.workspace.repoRules.preview': CanopyQueryHandler<
      'core.workspace.repoRules.preview',
      CanopyHandlerContext
    >;
    'core.workspace.repoRules.status': CanopyQueryHandler<
      'core.workspace.repoRules.status',
      CanopyHandlerContext
    >;
    'core.workspace.repoRules.check': CanopyQueryHandler<
      'core.workspace.repoRules.check',
      CanopyHandlerContext
    >;
    'core.workspace.repoRules.compose': CanopyQueryHandler<
      'core.workspace.repoRules.compose',
      CanopyHandlerContext
    >;
    'core.workspace.repoRules.presence': CanopyQueryHandler<
      'core.workspace.repoRules.presence',
      CanopyHandlerContext
    >;
  };
  instructions: {
    'core.workspace.repoRules.apply': CanopyInstructionHandler<
      'core.workspace.repoRules.apply',
      CanopyHandlerContext
    >;
  };
}

const ERROR_KINDS: Record<CoreWorkspaceRepoRulesErrorCode, CanopyErrorKind> = {
  'core.workspace.repoRules.localOnly': 'permission_denied',
  'core.workspace.repoRules.checkoutUnavailable': 'failed_precondition',
  'core.workspace.repoRules.reviewExpired': 'failed_precondition',
  'core.workspace.repoRules.ruleNotInReview': 'not_found',
  'core.workspace.repoRules.selectionInvalid': 'invalid_argument',
  'core.workspace.repoRules.policyChanged': 'conflict',
  'core.workspace.repoRules.checkoutChanged': 'conflict',
  'core.workspace.repoRules.policyTooLarge': 'resource_exhausted',
  'core.workspace.repoRules.saveFailed': 'internal',
  'core.workspace.repoRules.outcomeUnknown': 'unavailable',
};

export const REPO_RULES_OUTCOME_UNKNOWN_MESSAGE =
  'Your rule settings may already be saved. Scan again before changing them.';

function typedError(
  error: unknown,
  binding: CoreWorkspaceRepoRulesBinding,
): unknown {
  if (isStorageOutcomeUnknownError(error))
    return new CanopyOperationError(
      {
        kind: ERROR_KINDS['core.workspace.repoRules.outcomeUnknown'],
        code: 'core.workspace.repoRules.outcomeUnknown',
        message: REPO_RULES_OUTCOME_UNKNOWN_MESSAGE,
        retry: { kind: 'never' },
      },
      new Error(REPO_RULES_OUTCOME_UNKNOWN_MESSAGE),
    );
  if (error instanceof StorageWriteRefusedError)
    return new CanopyOperationError(
      {
        kind: 'capability_unavailable',
        message: error.message,
        details: { namespaceId: error.namespaceId, reason: error.reason },
        retry: { kind: 'never' },
      },
      error,
    );
  if (!(error instanceof Error) || !error.message) return error;
  const code = repoRulesPolicyErrorCode(error) ?? binding.errorCode?.(error);
  if (!code) return error;
  return new CanopyOperationError(
    {
      kind: ERROR_KINDS[code],
      code,
      message: error.message.slice(0, 4_096),
      retry: { kind: 'never' },
    },
    error,
  );
}

export interface CoreWorkspaceRepoRulesHandlerOptions {
  isLocalCaller?: (caller: CanopyCallerDescriptor) => boolean;
}

function localSession(
  context: CanopyHandlerContext,
  isLocalCaller: (caller: CanopyCallerDescriptor) => boolean,
): string {
  if (!isLocalCaller(context.caller))
    throw new CanopyOperationError(
      {
        kind: 'permission_denied',
        code: 'core.workspace.repoRules.localOnly',
        message: REPO_RULES_LOCAL_ONLY_MESSAGE,
        retry: { kind: 'never' },
      },
      new Error(REPO_RULES_LOCAL_ONLY_MESSAGE),
    );
  return repoRulesSessionKey(context.caller);
}

export function createCoreWorkspaceRepoRulesHandlers(
  host: CoreWorkspaceRepoRulesHost,
  options: CoreWorkspaceRepoRulesHandlerOptions = {},
): CoreWorkspaceRepoRulesHandlers {
  const isLocalCaller = options.isLocalCaller ?? isRepoRulesLocalCaller;
  const run = async <Result>(
    context: CanopyHandlerContext,
    operation: (
      policy: RepoRulesPolicy,
      session: string,
      binding: CoreWorkspaceRepoRulesBinding,
    ) => Promise<Result>,
  ): Promise<Result> => {
    const session = localSession(context, isLocalCaller);
    const binding = await host.load();
    try {
      return await operation(binding.policy, session, binding);
    } catch (error) {
      throw typedError(error, binding);
    }
  };
  return {
    queries: {
      'core.workspace.repoRules.scan': (params, context) =>
        run(context, (policy, session) => policy.scan(session, params)),
      'core.workspace.repoRules.preview': (params, context) =>
        run(context, (policy, session) =>
          Promise.resolve(policy.preview(session, params)),
        ),
      'core.workspace.repoRules.status': ({ workspaceId }, context) =>
        run(context, (policy) => policy.status(workspaceId)),
      'core.workspace.repoRules.check': ({ workspaceId }, context) =>
        run(context, (policy) => policy.check(workspaceId)),
      'core.workspace.repoRules.compose': (params, context) =>
        run(context, async (_policy, _session, binding) => ({
          block: await binding.compose(params),
        })),
      'core.workspace.repoRules.presence': (params, context) =>
        run(context, (_policy, _session, binding) => binding.presence(params)),
    },
    instructions: {
      'core.workspace.repoRules.apply': (params, context) =>
        run(context, (policy, session) => policy.apply(session, params)),
    },
  };
}
