import {
  ISSUE_TRACKER_PROVIDER_ID_PATTERN,
  isReservedIssueTrackerProviderId,
  type CoreIntegrationIssueTrackerCredentialCheckResult,
  type CoreIntegrationIssueTrackerCredentialPresenceResult,
  type CoreIntegrationIssueTrackerIssueReadResult,
  type CoreIntegrationIssueTrackerKeyPrefixesListResult,
  type IssueTrackerFailureKind,
  type IssueTrackerInEffect,
  type IssueTrackerIssueSearchItem,
  type IssueTrackerProviderDescriptor,
} from '@canopy/protocol/canopy-core';
import type { CanopyHandlerContext } from '../../runtime/types';

export interface IssueTrackerSearchRequest {
  readonly query: string;
  readonly exactIdentifier?: string;
  readonly expectedEndpoint?: string;
  readonly requireGuardedEgress?: boolean;
  readonly reportsTextFailures?: boolean;
  readonly site?: string;
}

export interface IssueTrackerIssueReadRequest {
  readonly identifier: string;
  readonly site?: string;
  readonly requireGuardedEgress?: boolean;
}

export interface IssueTrackerKeyPrefixesRequest {
  readonly site?: string;
  readonly requireGuardedEgress?: boolean;
}

export interface IssueTrackerCredentialCheckRequest {
  readonly expectedEndpoint?: string;
  readonly requireGuardedEgress?: boolean;
}

export type IssueTrackerKeyPrefixesResult = Exclude<
  CoreIntegrationIssueTrackerKeyPrefixesListResult,
  { readonly status: 'excluded' }
>;

export interface IssueTrackerProvider {
  readonly descriptor: IssueTrackerProviderDescriptor;
  isIssueLink?(query: string, context: CanopyHandlerContext): Promise<boolean>;
  searchIssues(
    request: IssueTrackerSearchRequest,
    context: CanopyHandlerContext,
  ): Promise<readonly IssueTrackerIssueSearchItem[]>;
  readIssue(
    request: IssueTrackerIssueReadRequest,
    context: CanopyHandlerContext,
  ): Promise<CoreIntegrationIssueTrackerIssueReadResult>;
  listKeyPrefixes(
    context: CanopyHandlerContext,
    request?: IssueTrackerKeyPrefixesRequest,
  ): Promise<IssueTrackerKeyPrefixesResult>;
  checkCredential(
    request: IssueTrackerCredentialCheckRequest,
    context: CanopyHandlerContext,
  ): Promise<CoreIntegrationIssueTrackerCredentialCheckResult>;
  readCredentialPresence(
    context: CanopyHandlerContext,
  ): Promise<CoreIntegrationIssueTrackerCredentialPresenceResult>;
}

export class IssueTrackerProviderError extends Error {
  override readonly name = 'IssueTrackerProviderError';
  constructor(
    readonly failure: IssueTrackerFailureKind,
    message: string,
  ) {
    super(message);
  }
}

export interface IssueTrackerRegistry {
  get(providerId: string): IssueTrackerProvider | undefined;
  list(): readonly IssueTrackerProvider[];
}

export function createIssueTrackerRegistry(
  providers: readonly IssueTrackerProvider[],
): IssueTrackerRegistry {
  const byId = new Map<string, IssueTrackerProvider>();
  for (const provider of providers) {
    const { id } = provider.descriptor;
    if (
      !ISSUE_TRACKER_PROVIDER_ID_PATTERN.test(id) ||
      isReservedIssueTrackerProviderId(id)
    )
      throw new Error(`Invalid issue tracker provider id: ${id}`);
    if (byId.has(id))
      throw new Error(`Issue tracker provider already registered: ${id}`);
    byId.set(id, provider);
  }
  const registered = [...byId.values()];
  return {
    get: (providerId) => byId.get(providerId),
    list: () => registered,
  };
}

export type IssueTrackerInEffectLookup = (request: {
  readonly projectId: string | null;
  readonly includesOrganization?: boolean;
}) => Promise<IssueTrackerInEffect>;

export const automaticIssueTrackerInEffect: IssueTrackerInEffectLookup = () =>
  Promise.resolve({ kind: 'automatic' });

export function issueTrackerInEffectConsults(
  inEffect: IssueTrackerInEffect,
  providerId: string,
): boolean {
  return inEffect.kind === 'automatic' || inEffect.providerId === providerId;
}

export function issueTrackerInEffectSite(
  inEffect: IssueTrackerInEffect,
): string | undefined {
  return inEffect.kind === 'automatic'
    ? undefined
    : (inEffect.site ?? undefined);
}
