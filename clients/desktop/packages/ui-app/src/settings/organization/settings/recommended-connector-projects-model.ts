import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import {
  RECOMMENDED_CONNECTOR_PROJECT_CHANGES_MAX,
  type OrganizationRecommendedConnector,
} from '@canopy/protocol/canopy-core';
import { settingsErrorFacts } from '../../errors';
import { searchFold } from './project-defaults-model';

const PROJECT_MEMBERSHIP_PAGES_MAX = 200;
const OVERVIEW_PAGES_MAX = 50;
const SNAPSHOT_RETRIES_MAX = 5;

function isSnapshotChangedError(error: unknown): boolean {
  const facts = settingsErrorFacts(error);
  return (
    facts.status === 409 &&
    facts.serverCode === 'core.catalog.recommendedConnectors.changed'
  );
}

export interface RecommendedConnectorProject {
  readonly id: string;
  readonly name: string;
}

export type RecommendedConnectorProjectsMode = 'every' | 'chosen';

export type RecommendedConnectorProjectsSummary =
  | { readonly kind: 'default' }
  | {
      readonly kind: 'every';
      readonly excluded: readonly RecommendedConnectorProject[];
    }
  | {
      readonly kind: 'some';
      readonly projects: readonly RecommendedConnectorProject[];
      readonly totalCount: number;
    }
  | { readonly kind: 'none' };

export function recommendedConnectorProjectsSummary(
  item: Pick<
    OrganizationRecommendedConnector,
    'organizationDefault' | 'projects' | 'excludedProjects' | 'projectCount'
  >,
  scopeKnown = true,
): RecommendedConnectorProjectsSummary {
  if (!scopeKnown)
    return item.organizationDefault ? { kind: 'default' } : { kind: 'none' };
  if (item.organizationDefault)
    return { kind: 'every', excluded: item.excludedProjects };
  const totalCount = item.projectCount ?? item.projects.length;
  return totalCount > 0
    ? { kind: 'some', projects: item.projects, totalCount }
    : { kind: 'none' };
}

export interface CompleteOrganizationRecommendedConnector {
  readonly item: OrganizationRecommendedConnector | null;
  readonly recommendingProjectIds: ReadonlySet<string>;
  readonly organizationDefaultCount: number;
  readonly affectedProjectsFingerprint?: string;
  readonly visibleProjectsFingerprint?: string;
}

export async function loadAllOrganizationRecommendedConnectors(
  client: AccountOrganizationSettingsClient,
  organizationId: string,
): Promise<OrganizationRecommendedConnector[]> {
  for (let attempt = 0; attempt < SNAPSHOT_RETRIES_MAX; attempt += 1) {
    const items: OrganizationRecommendedConnector[] = [];
    let cursor: string | undefined;
    let snapshotVisibleFp: string | undefined;
    let drifted = false;

    for (let page = 0; ; page += 1) {
      if (page === OVERVIEW_PAGES_MAX)
        throw new Error('The recommended connectors list did not end.');
      let result;
      try {
        result = await client.read(
          'organization.settings.recommendedConnectors',
          {
            organizationId,
            ...(cursor === undefined ? {} : { cursor }),
          },
        );
      } catch (error) {
        if (page > 0 && isSnapshotChangedError(error)) {
          drifted = true;
          break;
        }
        throw error;
      }
      if (page === 0) {
        snapshotVisibleFp = result.visibleProjectsFingerprint;
      } else if (
        snapshotVisibleFp !== undefined &&
        result.visibleProjectsFingerprint !== snapshotVisibleFp
      ) {
        drifted = true;
        break;
      }
      items.push(...result.items);
      const nextCursor = result.nextCursor ?? null;
      if (nextCursor === null) break;
      cursor = nextCursor;
    }

    if (!drifted) return items;
  }
  throw new Error(
    'Recommended connectors kept changing while loading. Try again.',
  );
}

export async function loadCompleteOrganizationRecommendedConnector(
  client: AccountOrganizationSettingsClient,
  organizationId: string,
  serverKey: string,
): Promise<CompleteOrganizationRecommendedConnector> {
  for (let attempt = 0; attempt < SNAPSHOT_RETRIES_MAX; attempt += 1) {
    const recommendingProjectIds = new Set<string>();
    let item: OrganizationRecommendedConnector | null = null;
    let organizationDefaultCount = 0;
    let affectedProjectsFingerprint: string | undefined;
    let visibleProjectsFingerprint: string | undefined;
    let projectsCursor: string | undefined;
    let drifted = false;

    for (let page = 0; ; page += 1) {
      if (page === PROJECT_MEMBERSHIP_PAGES_MAX)
        throw new Error('The recommended connector project list did not end.');
      let result;
      try {
        result = await client.read(
          'organization.settings.recommendedConnectors',
          {
            organizationId,
            serverKey,
            ...(projectsCursor === undefined ? {} : { projectsCursor }),
          },
        );
      } catch (error) {
        if (page > 0 && isSnapshotChangedError(error)) {
          drifted = true;
          break;
        }
        throw error;
      }
      const match =
        result.items.find((entry) => entry.serverKey === serverKey) ?? null;
      const pageAffectedFp =
        match?.affectedProjectsFingerprint ??
        result.affectedProjectsFingerprint;
      if (page === 0) {
        item = match;
        organizationDefaultCount =
          result.organizationDefaultCount ??
          result.items.filter((entry) => entry.organizationDefault).length;
        affectedProjectsFingerprint = pageAffectedFp;
        visibleProjectsFingerprint = result.visibleProjectsFingerprint;
      } else if (
        match === null ||
        (affectedProjectsFingerprint !== undefined &&
          pageAffectedFp !== affectedProjectsFingerprint) ||
        (visibleProjectsFingerprint !== undefined &&
          result.visibleProjectsFingerprint !== visibleProjectsFingerprint)
      ) {
        drifted = true;
        break;
      }
      if (match !== null) {
        for (const project of match.projects) {
          if (recommendingProjectIds.has(project.id)) {
            drifted = true;
            break;
          }
          recommendingProjectIds.add(project.id);
        }
        if (drifted) break;
      }
      const nextCursor = result.nextProjectsCursor ?? null;
      if (nextCursor === null || match === null) {
        if (
          item !== null &&
          item.projectCount !== undefined &&
          recommendingProjectIds.size !== item.projectCount
        ) {
          drifted = true;
        }
        break;
      }
      projectsCursor = nextCursor;
    }

    if (!drifted) {
      return {
        item,
        recommendingProjectIds,
        organizationDefaultCount,
        ...(affectedProjectsFingerprint === undefined
          ? {}
          : { affectedProjectsFingerprint }),
        ...(visibleProjectsFingerprint === undefined
          ? {}
          : { visibleProjectsFingerprint }),
      };
    }
  }
  throw new Error(
    'Recommended connector membership kept changing while loading. Try again.',
  );
}

export function initialRecommendedProjects(
  source:
    | Pick<OrganizationRecommendedConnector, 'projects'>
    | ReadonlySet<string>
    | null,
  projects: readonly RecommendedConnectorProject[],
): ReadonlySet<string> {
  if (source === null) return new Set();
  const recommending =
    'projects' in source
      ? new Set(source.projects.map((project) => project.id))
      : source;
  return new Set(
    projects
      .filter((project) => recommending.has(project.id))
      .map((project) => project.id),
  );
}

export interface RecommendedConnectorProjectChange {
  readonly projectId: string;
  readonly recommend: boolean;
  readonly recommending: boolean;
}

export function recommendedConnectorProjectChanges(
  projects: readonly RecommendedConnectorProject[],
  chosen: ReadonlySet<string>,
  initial: ReadonlySet<string>,
): RecommendedConnectorProjectChange[] {
  return projects
    .filter((project) => chosen.has(project.id) !== initial.has(project.id))
    .map((project) => ({
      projectId: project.id,
      recommend: chosen.has(project.id),
      recommending: initial.has(project.id),
    }));
}

export function recommendedConnectorEveryProjectExclusions(
  projects: readonly RecommendedConnectorProject[],
  chosen: ReadonlySet<string>,
  initial: ReadonlySet<string>,
): RecommendedConnectorProjectChange[] {
  return projects
    .filter((project) => !chosen.has(project.id))
    .map((project) => ({
      projectId: project.id,
      recommend: false,
      recommending: initial.has(project.id),
    }));
}

export function matchesRecommendedConnectorSearch(
  item: Pick<OrganizationRecommendedConnector, 'name' | 'serverKey'>,
  query: string,
): boolean {
  const needle = searchFold(query.trim());
  if (needle === '') return true;
  return (
    searchFold(item.name).includes(needle) ||
    searchFold(item.serverKey).includes(needle)
  );
}

export interface RecommendedConnectorProjectsUpdatePlanInput {
  readonly projects: readonly RecommendedConnectorProject[];
  readonly mode: RecommendedConnectorProjectsMode;
  readonly chosen: ReadonlySet<string>;
  readonly initial: ReadonlySet<string>;
  readonly initialDefault: boolean;
  readonly expectedAffectedProjectsFingerprint?: string;
  readonly expectedVisibleProjectsFingerprint?: string;
}

export interface RecommendedConnectorProjectsUpdatePlan {
  readonly applyEveryVisibleProject: boolean;
  readonly sendVisibleProjectsFingerprint: boolean;
  readonly sendAffectedProjectsFingerprint: boolean;
  readonly changes: RecommendedConnectorProjectChange[];
}

export function planRecommendedConnectorProjectsUpdate({
  projects,
  mode,
  chosen,
  initial,
  initialDefault,
  expectedAffectedProjectsFingerprint,
  expectedVisibleProjectsFingerprint,
}: RecommendedConnectorProjectsUpdatePlanInput): RecommendedConnectorProjectsUpdatePlan {
  const delta = recommendedConnectorProjectChanges(projects, chosen, initial);
  const enablingEveryProject = mode === 'every' && !initialDefault;
  if (
    mode === 'every' &&
    expectedVisibleProjectsFingerprint !== undefined &&
    delta.length > RECOMMENDED_CONNECTOR_PROJECT_CHANGES_MAX
  ) {
    return {
      applyEveryVisibleProject: true,
      sendVisibleProjectsFingerprint: true,
      sendAffectedProjectsFingerprint:
        expectedAffectedProjectsFingerprint !== undefined,
      changes: recommendedConnectorEveryProjectExclusions(
        projects,
        chosen,
        initial,
      ),
    };
  }
  return {
    applyEveryVisibleProject: false,
    sendVisibleProjectsFingerprint:
      enablingEveryProject && expectedVisibleProjectsFingerprint !== undefined,
    sendAffectedProjectsFingerprint: false,
    changes: delta,
  };
}

export interface SaveRecommendedConnectorProjectsInput extends RecommendedConnectorProjectsUpdatePlanInput {
  readonly client: AccountOrganizationSettingsClient;
  readonly organizationId: string;
  readonly serverKey: string;
}

export async function saveRecommendedConnectorProjects({
  client,
  organizationId,
  serverKey,
  projects,
  mode,
  chosen,
  initial,
  initialDefault,
  expectedAffectedProjectsFingerprint,
  expectedVisibleProjectsFingerprint,
}: SaveRecommendedConnectorProjectsInput): Promise<OrganizationRecommendedConnector | null> {
  const plan = planRecommendedConnectorProjectsUpdate({
    projects,
    mode,
    chosen,
    initial,
    initialDefault,
    ...(expectedAffectedProjectsFingerprint === undefined
      ? {}
      : { expectedAffectedProjectsFingerprint }),
    ...(expectedVisibleProjectsFingerprint === undefined
      ? {}
      : { expectedVisibleProjectsFingerprint }),
  });
  const saved = await client.write(
    'organization.settings.recommendedConnectors.projects',
    {
      organizationId,
      serverKey,
      everyProject: mode === 'every',
      expectedEveryProject: initialDefault,
      changes: plan.changes,
      ...(plan.applyEveryVisibleProject
        ? { applyEveryVisibleProject: true }
        : {}),
      ...(plan.sendVisibleProjectsFingerprint &&
      expectedVisibleProjectsFingerprint !== undefined
        ? { expectedVisibleProjectsFingerprint }
        : {}),
      ...(plan.sendAffectedProjectsFingerprint &&
      expectedAffectedProjectsFingerprint !== undefined
        ? { expectedAffectedProjectsFingerprint }
        : {}),
      idempotencyKey: crypto.randomUUID(),
    },
  );
  return saved.item;
}

export async function removeOrganizationRecommendedConnector({
  client,
  organizationId,
  item,
}: {
  readonly client: AccountOrganizationSettingsClient;
  readonly organizationId: string;
  readonly item: OrganizationRecommendedConnector;
}): Promise<OrganizationRecommendedConnector | null> {
  const useFingerprint = item.affectedProjectsFingerprint !== undefined;
  const saved = await client.write(
    'organization.settings.recommendedConnectors.projects',
    {
      organizationId,
      serverKey: item.serverKey,
      everyProject: false,
      expectedEveryProject: item.organizationDefault,
      changes: useFingerprint
        ? []
        : item.projects.map((project) => ({
            projectId: project.id,
            recommend: false,
            recommending: true,
          })),
      removeEverywhere: true,
      ...(useFingerprint
        ? {
            expectedAffectedProjectsFingerprint:
              item.affectedProjectsFingerprint,
          }
        : {}),
      idempotencyKey: crypto.randomUUID(),
    },
  );
  return saved.item;
}
