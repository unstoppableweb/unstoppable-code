import {
  RECOMMENDED_CONNECTORS_LIST_ITEM_LIMIT,
  RECOMMENDED_CONNECTORS_SCOPE_LIMIT,
  RECOMMENDED_CONNECTORS_ACCOUNT_LIMIT,
  resolveProjectRecommendedConnectorSet,
  type RecommendedConnectorScope,
  type RecommendedConnectorScopeEntry,
  type RecommendedConnectorAccount,
  type CatalogRecommendedConnectorsListResult,
  type CatalogRecommendedConnectorsDismissResult,
} from '@canopy/protocol/canopy-core';
import type { McpConnectionStatusRow } from '@/lib/mcp-connections/service';
import {
  clip,
  recommendationItem,
  storedRecommendations,
  storedRecommendationSetup,
  projectConnectorsInUse,
  type CapabilitySetupStore,
} from './service';

export interface MemberRecommendationOrganization {
  readonly id: number;
  readonly externalId: string;
  readonly name: string;
}

export interface MemberRecommendationProject {
  readonly trackedWorkspaceId: number;
  readonly externalId: string;
  readonly name: string;
  readonly organizationId: number;
}

export interface RecommendationDismissal {
  readonly organizationId: number;
  readonly scopeKey: string;
  readonly serverKey: string;
}

export interface RecommendedConnectorsStore {
  readonly setup: CapabilitySetupStore;
  organizations(userId: number): Promise<MemberRecommendationOrganization[]>;
  /** Projects the member may use; only `projectExternalId` when given. */
  projects(
    userId: number,
    organizationIds: readonly number[],
    projectExternalId?: string,
  ): Promise<MemberRecommendationProject[]>;
  /**
   * Holds off the organization's setup writes until the transaction ends, so
   * one that removes the recommendation, with its cleanup, can't interleave
   * with a dismissal.
   */
  lockScope(organizationId: number): Promise<void>;
  accounts(userId: number): Promise<McpConnectionStatusRow[]>;
  accountEligible(
    brand: string | null,
    requestBrand: string,
    serverKey: string,
  ): Promise<boolean>;
  dismissals(userId: number): Promise<RecommendationDismissal[]>;
  setDismissal(
    userId: number,
    scope: RecommendationDismissal,
    trackedWorkspaceId: number | null,
  ): Promise<void>;
  clearDismissal(
    userId: number,
    scope: RecommendedConnectorScope,
    serverKey: string,
  ): Promise<void>;
}

export class RecommendedConnectorsError extends Error {
  constructor(readonly code: 'notFound' | 'notInForce') {
    super(
      code === 'notFound'
        ? 'The recommendation scope was not found.'
        : 'The recommendation is not in force.',
    );
    this.name = 'RecommendedConnectorsError';
  }
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface RecommendationsLeavingScope {
  readonly scopeKey: string;
  readonly serverKeys: readonly string[];
}

/**
 * The servers a setup write takes out of each scope's effective
 * recommendations, whose Not now rows are deleted with the write. A project's
 * effective set includes the organization recommendations it inherits.
 */
export function recommendationsLeaving(
  defaults: { readonly before: unknown; readonly after: unknown },
  projects: readonly {
    readonly externalId: string;
    readonly before: unknown;
    readonly after: unknown;
  }[],
): RecommendationsLeavingScope[] {
  const leaving = (before: string[], after: string[]): string[] => {
    const kept = new Set(after);
    return before.filter((key) => !kept.has(key));
  };
  const keys = (value: unknown): string[] =>
    storedRecommendations(value).map((ref) => ref.serverKey);
  const effective = (organization: unknown, setup: unknown): string[] =>
    resolveProjectRecommendedConnectorSet({
      organizationDefaults: storedRecommendations(organization),
      setup: storedRecommendationSetup(setup),
    }).map(({ ref }) => ref.serverKey);
  return [
    {
      scopeKey: 'organization',
      serverKeys: leaving(keys(defaults.before), keys(defaults.after)),
    },
    ...projects.map((project) => ({
      scopeKey: `project:${project.externalId}`,
      serverKeys: leaving(
        effective(defaults.before, project.before),
        effective(defaults.after, project.after),
      ),
    })),
  ].filter((scope) => scope.serverKeys.length > 0);
}

const ACCOUNT_STATE_ORDER: Record<
  RecommendedConnectorAccount['state'],
  number
> = { connected: 0, needsSignIn: 1, disabled: 2, unavailable: 3 };

async function accountView(
  store: RecommendedConnectorsStore,
  row: McpConnectionStatusRow,
  brandId: string,
  desktopOnly: boolean,
): Promise<RecommendedConnectorAccount> {
  const state = !row.enabled
    ? 'disabled'
    : desktopOnly ||
        !(await store.accountEligible(
          row.brandExternalId,
          brandId,
          row.serverKey,
        ))
      ? 'unavailable'
      : row.status === 'CONNECTED'
        ? 'connected'
        : 'needsSignIn';
  return {
    connectionId: row.id,
    configId: row.configId,
    label:
      row.label === null || row.label === undefined
        ? row.displayName === null || row.displayName === undefined
          ? null
          : clip(row.displayName, 512)
        : clip(row.label, 512),
    isDefault: row.isDefault,
    state,
  };
}

export async function listRecommendedConnectors(
  store: RecommendedConnectorsStore,
  userId: number,
  brandId: string,
  filter: { readonly organizationId?: string; readonly projectId?: string },
): Promise<CatalogRecommendedConnectorsListResult> {
  let organizations = await store.organizations(userId);
  if (filter.organizationId !== undefined)
    organizations = organizations.filter(
      (org) => org.externalId === filter.organizationId,
    );
  const projects = await store.projects(
    userId,
    organizations.map((org) => org.id),
    filter.projectId,
  );
  if (filter.projectId !== undefined) {
    organizations = organizations.filter((org) =>
      projects.some((project) => project.organizationId === org.id),
    );
  }
  organizations.sort(
    (a, b) => compare(a.name, b.name) || compare(a.externalId, b.externalId),
  );
  projects.sort(
    (a, b) => compare(a.name, b.name) || compare(a.externalId, b.externalId),
  );
  const dismissals = await store.dismissals(userId);
  const dismissed = (
    organizationId: number,
    scopeKey: string,
    serverKey: string,
  ): boolean =>
    dismissals.some(
      (row) =>
        row.organizationId === organizationId &&
        row.scopeKey === scopeKey &&
        row.serverKey === serverKey,
    );
  const scopes = new Map<string, RecommendedConnectorScopeEntry[]>();
  const add = (key: string, scope: RecommendedConnectorScopeEntry): void => {
    const entries = scopes.get(key) ?? [];
    entries.push(scope);
    scopes.set(key, entries);
  };
  for (const org of organizations) {
    const defaults = storedRecommendations(
      (await store.setup.readDefaults(org.id)).recommendedConnectorItems,
    );
    const filteredProject =
      filter.projectId === undefined ? undefined : projects[0];
    let suppressed = new Set<string>();
    if (filteredProject) {
      const setup = storedRecommendationSetup(
        (await store.setup.readProjectSetup(filteredProject.trackedWorkspaceId))
          .recommendedConnectorSetup,
      );
      suppressed = new Set([
        ...setup.removed.map((ref) => ref.serverKey),
        ...(await sharedServerKeys(store, filteredProject)),
      ]);
    }
    for (const ref of defaults)
      if (!suppressed.has(ref.serverKey))
        add(ref.serverKey, {
          kind: 'organization',
          organizationId: org.externalId,
          organizationName: clip(org.name, 512),
          // On a project's read, a Not now set in that project for this
          // inherited recommendation counts too.
          dismissed:
            dismissed(org.id, 'organization', ref.serverKey) ||
            (filteredProject !== undefined &&
              dismissed(
                org.id,
                `project:${filteredProject.externalId}`,
                ref.serverKey,
              )),
        });
  }
  for (const project of projects) {
    const org = organizations.find((row) => row.id === project.organizationId);
    if (!org) continue;
    const setup = storedRecommendationSetup(
      (await store.setup.readProjectSetup(project.trackedWorkspaceId))
        .recommendedConnectorSetup,
    );
    if (setup.added.length === 0) continue;
    const shared = await sharedServerKeys(store, project);
    for (const ref of setup.added)
      if (!shared.has(ref.serverKey))
        add(ref.serverKey, {
          kind: 'project',
          projectId: project.externalId,
          projectName: clip(project.name, 512),
          organizationId: org.externalId,
          dismissed: dismissed(
            org.id,
            `project:${project.externalId}`,
            ref.serverKey,
          ),
        });
  }
  const catalog = await store.setup.catalogServers(brandId, [...scopes.keys()]);
  const rows = await store.accounts(userId);
  const items: CatalogRecommendedConnectorsListResult['items'] = [];
  for (const record of catalog) {
    const entries = scopes.get(record.key);
    // A saved recommendation stays visible when the catalog moves it to
    // desktop only. An inactive or delisted entry still stays hidden.
    if ((!record.available && !record.desktopOnly) || !entries?.length)
      continue;
    const description = recommendationItem(
      { kind: 'recommendedConnector', serverKey: record.key },
      record,
    );
    const views = await Promise.all(
      rows
        .filter((row) => row.serverKey === record.key)
        .map((row) => accountView(store, row, brandId, record.desktopOnly)),
    );
    // Usable accounts first, so the cap never hides the one that counts.
    const accounts = views
      .sort(
        (a, b) =>
          ACCOUNT_STATE_ORDER[a.state] - ACCOUNT_STATE_ORDER[b.state] ||
          compare(a.connectionId, b.connectionId),
      )
      .slice(0, RECOMMENDED_CONNECTORS_ACCOUNT_LIMIT);
    items.push({
      serverKey: record.key,
      name: description.name,
      logoUrl: description.logoUrl,
      desktopOnly: description.desktopOnly,
      scopes: entries.slice(0, RECOMMENDED_CONNECTORS_SCOPE_LIMIT),
      accounts,
      hasUsableAccount: accounts.some(
        (account) => account.state === 'connected',
      ),
    });
  }
  return {
    items: items
      .sort(
        (a, b) => compare(a.name, b.name) || compare(a.serverKey, b.serverKey),
      )
      .slice(0, RECOMMENDED_CONNECTORS_LIST_ITEM_LIMIT),
  };
}

async function sharedServerKeys(
  store: RecommendedConnectorsStore,
  project: MemberRecommendationProject,
): Promise<Set<string>> {
  const effective = await projectConnectorsInUse(store.setup, project);
  const connections = await store.setup.connections(
    effective.map(({ ref }) => ref.id),
  );
  return new Set(
    connections
      .filter((row) => row.ownerOrganizationId === project.organizationId)
      .map((row) => row.serverKey),
  );
}

export async function dismissRecommendedConnector(
  store: RecommendedConnectorsStore,
  userId: number,
  input: {
    readonly scope: RecommendedConnectorScope;
    readonly serverKey: string;
    readonly dismissed: boolean;
  },
): Promise<CatalogRecommendedConnectorsDismissResult> {
  const { scope, serverKey, dismissed } = input;
  const result = { scope, serverKey, dismissed };
  if (!dismissed) {
    await store.clearDismissal(userId, scope, serverKey);
    return result;
  }
  const organizations = await store.organizations(userId);
  let organization: MemberRecommendationOrganization | undefined;
  let project: MemberRecommendationProject | undefined;
  if (scope.kind === 'organization')
    organization = organizations.find(
      (org) => org.externalId === scope.organizationId,
    );
  else {
    project = (
      await store.projects(
        userId,
        organizations.map((org) => org.id),
        scope.projectId,
      )
    ).find((row) => row.externalId === scope.projectId);
    organization = organizations.find(
      (org) => org.id === project?.organizationId,
    );
  }
  if (!organization) throw new RecommendedConnectorsError('notFound');
  await store.lockScope(organization.id);
  const defaults = storedRecommendations(
    (await store.setup.readDefaults(organization.id)).recommendedConnectorItems,
  );
  const effective = project
    ? resolveProjectRecommendedConnectorSet({
        organizationDefaults: defaults,
        setup: storedRecommendationSetup(
          (await store.setup.readProjectSetup(project.trackedWorkspaceId))
            .recommendedConnectorSetup,
        ),
      }).map(({ ref }) => ref)
    : defaults;
  if (!effective.some((ref) => ref.serverKey === serverKey))
    throw new RecommendedConnectorsError('notInForce');
  await store.setDismissal(
    userId,
    {
      organizationId: organization.id,
      scopeKey: project ? `project:${project.externalId}` : 'organization',
      serverKey,
    },
    project?.trackedWorkspaceId ?? null,
  );
  return result;
}
