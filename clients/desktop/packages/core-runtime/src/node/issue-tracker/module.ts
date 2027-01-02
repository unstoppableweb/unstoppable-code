import {
  CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES,
  CORE_INTEGRATION_ISSUE_TRACKER_IN_EFFECT_UNAVAILABLE_CODE,
  CORE_INTEGRATION_ISSUE_TRACKER_PROVIDER_UNKNOWN_CODE,
  CORE_INTEGRATION_ISSUE_TRACKER_QUERY_DEFINITIONS,
  ISSUE_TRACKER_SEARCH_RESULTS_MAX,
  LINEAR_ISSUE_TRACKER_PROVIDER_ID,
  type CanopyErrorPayload,
  type IssueTrackerFailureKind,
  type IssueTrackerInEffect,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  automaticIssueTrackerInEffect,
  IssueTrackerProviderError,
  issueTrackerInEffectConsults,
  issueTrackerInEffectSite,
  type IssueTrackerInEffectLookup,
  type IssueTrackerProvider,
  type IssueTrackerRegistry,
} from './provider';

const FAILURE_PAYLOADS: Record<
  IssueTrackerFailureKind,
  Pick<CanopyErrorPayload, 'kind' | 'retry'>
> = {
  notAuthenticated: { kind: 'failed_precondition', retry: { kind: 'never' } },
  credentialStale: {
    kind: 'failed_precondition',
    retry: { kind: 'same_request' },
  },
  unauthorized: { kind: 'permission_denied', retry: { kind: 'never' } },
  rateLimited: { kind: 'unavailable', retry: { kind: 'same_request' } },
  unreachable: { kind: 'unavailable', retry: { kind: 'same_request' } },
};

export function issueTrackerOperationError(
  error: IssueTrackerProviderError,
  codes: Readonly<Record<IssueTrackerFailureKind, `core.${string}.${string}`>>,
): CanopyOperationError {
  return new CanopyOperationError({
    ...FAILURE_PAYLOADS[error.failure],
    code: codes[error.failure],
    message: error.message,
  });
}

function neutralFailure(error: unknown): unknown {
  return error instanceof IssueTrackerProviderError
    ? issueTrackerOperationError(
        error,
        CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES,
      )
    : error;
}

export function issueTrackerProviderUnknown(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: CORE_INTEGRATION_ISSUE_TRACKER_PROVIDER_UNKNOWN_CODE,
    message: 'No issue tracker provider is registered with this id.',
    retry: { kind: 'never' },
  });
}

function issueTrackerInEffectUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: CORE_INTEGRATION_ISSUE_TRACKER_IN_EFFECT_UNAVAILABLE_CODE,
    message: "Couldn't read which issue tracker this project uses.",
    retry: { kind: 'same_request' },
  });
}

function withoutUnofferedTracker(
  inEffect: IssueTrackerInEffect,
  choiceOffered: boolean,
): IssueTrackerInEffect {
  return choiceOffered ||
    issueTrackerInEffectConsults(inEffect, LINEAR_ISSUE_TRACKER_PROVIDER_ID)
    ? inEffect
    : { kind: 'automatic' };
}

export function createCoreIntegrationIssueTrackerModule(options: {
  readonly registry: IssueTrackerRegistry;
  readonly reportIgnoredLookup: (error: unknown) => void;
  readonly hasTrackerChoice?: () => boolean;
  readonly trackerInEffect?: IssueTrackerInEffectLookup;
}): RuntimeModule {
  const { registry } = options;
  const hasTrackerChoice =
    options.hasTrackerChoice ?? ((): boolean => registry.list().length > 1);
  const trackerInEffect =
    options.trackerInEffect ?? automaticIssueTrackerInEffect;

  const providerFor = (providerId: string): IssueTrackerProvider => {
    const provider = registry.get(providerId);
    if (provider) return provider;
    throw issueTrackerProviderUnknown();
  };

  const inEffectFor = async (
    projectId: string,
    choiceOffered: boolean,
  ): Promise<IssueTrackerInEffect> => {
    try {
      return withoutUnofferedTracker(
        await trackerInEffect({
          projectId,
          includesOrganization: choiceOffered,
        }),
        choiceOffered,
      );
    } catch {
      throw issueTrackerInEffectUnavailable();
    }
  };

  const inEffectToConsult = async (
    projectId: string | undefined,
    choiceOffered: boolean,
  ): Promise<IssueTrackerInEffect> => {
    try {
      return withoutUnofferedTracker(
        await trackerInEffect({
          projectId: projectId ?? null,
          includesOrganization: choiceOffered,
        }),
        choiceOffered,
      );
    } catch (error) {
      if (choiceOffered && hasTrackerChoice())
        throw issueTrackerInEffectUnavailable();
      options.reportIgnoredLookup(error);
      return { kind: 'automatic' };
    }
  };

  const connectsTo = async (
    provider: IssueTrackerProvider,
    site: string | undefined,
    context: CanopyHandlerContext,
  ): Promise<boolean> => {
    if (site === undefined) return true;
    const { connections } = await provider.readCredentialPresence(context);
    return (
      connections.length === 0 ||
      connections.some(
        (connection) => connection.site === null || connection.site === site,
      )
    );
  };

  return defineRuntimeModule({
    name: 'core.integration.issueTracker',
    plane: 'core',
    services: [],
    definitions: {
      queries: CORE_INTEGRATION_ISSUE_TRACKER_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.integration.issueTracker.issues.search': async (
          { providerId, projectId, trackerChoiceOffered = false, ...request },
          context,
        ) => {
          const provider = providerFor(providerId);
          const linked = provider.isIssueLink
            ? await provider.isIssueLink(request.query, context)
            : provider.descriptor.parseLink(request.query) !== null;
          const inEffect = await inEffectToConsult(
            linked ? undefined : projectId,
            trackerChoiceOffered,
          );
          if (!issueTrackerInEffectConsults(inEffect, providerId))
            return { issues: [], excluded: true };
          const site = issueTrackerInEffectSite(inEffect);
          try {
            if (!(await connectsTo(provider, site, context)))
              throw new IssueTrackerProviderError(
                'notAuthenticated',
                `${provider.descriptor.label} isn't connected to the site this project uses.`,
              );
            const issues = await provider.searchIssues(
              {
                ...request,
                ...(trackerChoiceOffered ? { reportsTextFailures: true } : {}),
                ...(site === undefined ? {} : { site }),
              },
              context,
            );
            return {
              issues: issues.slice(0, ISSUE_TRACKER_SEARCH_RESULTS_MAX),
              excluded: false,
            };
          } catch (error) {
            throw neutralFailure(error);
          }
        },
        'core.integration.issueTracker.inEffect.get': async ({
          projectId,
          trackerChoiceOffered = false,
        }) => ({
          inEffect: await inEffectFor(projectId, trackerChoiceOffered),
        }),
        'core.integration.issueTracker.issue.read': async (
          { providerId, ...request },
          context,
        ) => providerFor(providerId).readIssue(request, context),
        'core.integration.issueTracker.keyPrefixes.list': async (
          { providerId, projectId, trackerChoiceOffered = false, ...request },
          context,
        ) => {
          const provider = providerFor(providerId);
          const inEffect = await inEffectToConsult(
            projectId,
            trackerChoiceOffered,
          );
          if (!issueTrackerInEffectConsults(inEffect, providerId))
            return { status: 'excluded' as const };
          const site = issueTrackerInEffectSite(inEffect);
          if (!(await connectsTo(provider, site, context)))
            return { status: 'disconnected' as const };
          try {
            return await provider.listKeyPrefixes(context, {
              ...request,
              ...(site === undefined ? {} : { site }),
            });
          } catch (error) {
            throw neutralFailure(error);
          }
        },
        'core.integration.issueTracker.credential.check': async (
          { providerId, ...request },
          context,
        ) => {
          try {
            return await providerFor(providerId).checkCredential(
              request,
              context,
            );
          } catch (error) {
            throw neutralFailure(error);
          }
        },
        'core.integration.issueTracker.credential.presence': async (
          { providerId },
          context,
        ) => providerFor(providerId).readCredentialPresence(context),
      },
      instructions: {},
      streams: {},
    },
  });
}
