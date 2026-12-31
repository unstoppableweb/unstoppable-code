import type { OrgProjectSummary } from '@canopy/protocol/org-projects';
import type {
  DesktopOrgProjectCatalogSnapshot,
  OrgProjectConversionErrorCode,
  OrgProjectConversionResult,
  OrgProjectConvertMultiRepoWorkspaceRequest,
  OrgProjectConvertWorkspaceRequest,
  WorkspaceOwnerBinding,
} from '@canopy/desktop-shared/types';
import type { OrgProjectConversionOptions } from '../lib/org-project-materialization';
import {
  isMigrationPassOrganizationId,
  isMigrationPassWorkspaceId,
  ORG_PROJECT_MIGRATION_PASSES_UNREADABLE,
  type OrgProjectMigrationPass,
  type OrgProjectMigrationPassStore,
} from '../lib/org-project-migration-passes';
import {
  holdsOrganizationRepository,
  matchOrganizationRepository,
} from '../lib/org-project-relationships';
import type { WorkspaceOwnershipRead } from '../lib/workspace-persistence';

export const ORG_PROJECTS_CAPABILITY_V1 = 'org-projects-v1';
export const ORG_PROJECT_AUTO_CONVERSION_DEBOUNCE_MS = 2_000;
export const ORG_PROJECT_AUTO_CONVERSION_STARTUP_DELAY_MS = 5_000;
export const ORG_PROJECT_AUTO_CONVERSION_RETRY_BASE_MS = 60_000;
export const ORG_PROJECT_AUTO_CONVERSION_RETRY_MAX_MS = 60 * 60_000;
export const ORG_PROJECT_MIGRATION_PASS_MAX_MS = 7 * 24 * 60 * 60_000;

const PERMANENT_REFUSALS: ReadonlySet<OrgProjectConversionErrorCode> =
  new Set<OrgProjectConversionErrorCode>([
    'repository-mismatch',
    'unsupported-workspace',
    'not-personal',
    'workspace-not-found',
    'project-already-bound',
    'previously-converted',
  ]);

export type OrgProjectAutoConversionSkipReason =
  | 'moved-back'
  | 'previously-converted'
  | 'ambiguous-organizations'
  | 'ambiguous-projects'
  | 'catalog-unavailable'
  | 'repository-unavailable'
  | 'project-already-bound'
  | 'repositories-span-organizations'
  | 'outside-migration-pass';

export type OrgProjectAutoConversionEvent =
  | {
      outcome: 'converted';
      workspaceId: string;
      organizationId: string;
      projectId: string;
    }
  | {
      outcome: 'skipped';
      workspaceId: string;
      reason: OrgProjectAutoConversionSkipReason;
      organizationId?: string;
      projectId?: string;
      organizationCount?: number;
    }
  | {
      outcome: 'failed';
      workspaceId: string;
      organizationId: string;
      projectId?: string;
      reason: OrgProjectConversionErrorCode;
      retry: 'later' | 'never-this-session';
    };

export type OrgProjectMigrationPassEvent =
  | {
      outcome: 'started';
      organizationId: string;
      workspaceCount: number;
    }
  | {
      outcome: 'completed';
      organizationId: string;
      completion: 'settled' | 'expired';
    };

export interface OrgProjectAutoConversionWorkspace {
  id: string;
  repoPath: string | null;
  repoPaths?: readonly string[];
  retired?: boolean;
  temporary?: boolean;
  owner?: WorkspaceOwnerBinding;
}

export interface OrgProjectAutoConversionWorkspaces {
  items: OrgProjectAutoConversionWorkspace[];
  indexedIds: readonly string[] | null;
}

export interface OrgProjectAutoConversionDeps {
  enabled(): boolean;
  access(): Promise<{
    accountId: string | null;
    capabilities: readonly string[];
    organizationIds: readonly string[];
    excludedOrganizationIds?: readonly string[];
  }>;
  loadCatalog(
    organizationId: string,
  ): Promise<DesktopOrgProjectCatalogSnapshot>;
  readWorkspaces(): Promise<OrgProjectAutoConversionWorkspaces>;
  readOwnership(workspaceId: string): Promise<WorkspaceOwnershipRead>;
  readRemoteUrl(repoPath: string): Promise<string | null>;
  convert(
    request: OrgProjectConvertWorkspaceRequest,
    options: OrgProjectConversionOptions,
  ): Promise<OrgProjectConversionResult>;
  convertMultiRepo(
    request: OrgProjectConvertMultiRepoWorkspaceRequest,
    options: OrgProjectConversionOptions,
  ): Promise<OrgProjectConversionResult>;
  record(event: OrgProjectAutoConversionEvent): void;
  reportFailure(error: unknown): void;
  passes: OrgProjectMigrationPassStore;
  recordPass(event: OrgProjectMigrationPassEvent): void;
  now(): number;
}

export interface OrgProjectAutoConversion {
  start(): void;
  trigger(): void;
  convertNow(
    workspaceId: string,
  ): Promise<OrgProjectAutoConversionEvent | null>;
  dispose(): void;
}

interface Catalog {
  organizationId: string;
  projects: OrgProjectSummary[] | null;
  complete: boolean;
}

type ConversionOutcome = (
  | { kind: 'converted'; projectId: string }
  | { kind: 'retry' }
  | { kind: 'refused' }
) & { event?: OrgProjectAutoConversionEvent };

interface MigrationRun {
  eligible: ReadonlyMap<string, ReadonlySet<string>>;
  pending: Set<string>;
}

export function isMovablePersonalProject(
  workspace: OrgProjectAutoConversionWorkspace,
): boolean {
  return (
    workspace.owner === undefined &&
    (workspace.repoPath !== null || workspace.repoPaths !== undefined)
  );
}

function inPass(
  run: MigrationRun,
  workspaceId: string,
  organizationId: string,
): boolean {
  return run.eligible.get(organizationId)?.has(workspaceId) ?? false;
}

function passesListing(run: MigrationRun, workspaceId: string): string[] {
  return Array.from(run.eligible.keys()).filter((organizationId) =>
    inPass(run, workspaceId, organizationId),
  );
}

function keepOpen(
  run: MigrationRun,
  workspaceId: string,
  organizationId?: string,
): void {
  const organizations =
    organizationId === undefined
      ? passesListing(run, workspaceId)
      : [organizationId].filter((id) => inPass(run, workspaceId, id));
  for (const id of organizations) run.pending.add(id);
}

function convertible(project: OrgProjectSummary): boolean {
  return (
    project.state === 'ACTIVE' &&
    project.capabilities.use &&
    !project.memberOwned &&
    project.kind === 'CODE' &&
    project.location === 'LOCAL' &&
    project.topology !== 'multi-repo' &&
    project.repository !== null
  );
}

function couldReceive(project: OrgProjectSummary): boolean {
  return convertible(project) || holdsOrganizationRepository(project);
}

function organizationCatalog(
  snapshot: DesktopOrgProjectCatalogSnapshot,
  organizationId: string,
): OrgProjectSummary[] | null {
  if (snapshot.error === 'access-changed') return [];
  if (snapshot.error !== null && snapshot.revision === '') return null;
  return snapshot.projects.filter(
    (project): boolean =>
      project.organizationId?.toLowerCase() === organizationId,
  );
}

export function createOrgProjectAutoConversion(
  deps: OrgProjectAutoConversionDeps,
): OrgProjectAutoConversion {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let pending = false;
  let disposed = false;
  const permanent = new Set<string>();
  const backoff = new Map<string, { failures: number; retryAt: number }>();
  const recorded = new Set<string>();
  let accountId: string | null = null;
  let ledgerReported = false;
  const unsupportedReported = new Set<string>();
  const startFailuresReported = new Set<string>();

  function clearTimer(): void {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function schedule(delayMs: number): void {
    if (disposed || !deps.enabled()) {
      clearTimer();
      return;
    }
    if (running) {
      pending = true;
      return;
    }
    clearTimer();
    timer = setTimeout((): void => {
      timer = null;
      void runNow();
    }, delayMs);
    timer.unref?.();
  }

  function reportFailure(error: unknown): void {
    try {
      deps.reportFailure(error);
    } catch {}
  }

  function record(event: OrgProjectAutoConversionEvent): void {
    try {
      deps.record(event);
    } catch (error) {
      reportFailure(error);
    }
  }

  function skip(
    event: Extract<OrgProjectAutoConversionEvent, { outcome: 'skipped' }>,
  ): OrgProjectAutoConversionEvent {
    const key = JSON.stringify([
      event.workspaceId,
      event.reason,
      event.organizationId ?? null,
      event.projectId ?? null,
      event.organizationCount ?? null,
    ]);
    if (!recorded.has(key)) {
      recorded.add(key);
      record(event);
    }
    return event;
  }

  async function convertOne(
    workspace: OrgProjectAutoConversionWorkspace,
    organizationId: string,
    projectId: string | undefined,
    run: () => Promise<OrgProjectConversionResult>,
    inline = false,
  ): Promise<ConversionOutcome> {
    const key = `${workspace.id}:${organizationId}:${projectId ?? 'multi-repo'}`;
    if (permanent.has(key)) return { kind: 'refused' };
    const wait = backoff.get(key);
    if (wait && deps.now() < wait.retryAt) return { kind: 'retry' };
    let result: OrgProjectConversionResult;
    try {
      const fresh = await deps.access();
      if (disposed || !deps.enabled()) return { kind: 'refused' };
      if (
        fresh.accountId !== accountId ||
        fresh.excludedOrganizationIds?.some(
          (id) => id.toLowerCase() === organizationId,
        )
      ) {
        const event = skip({
          outcome: 'skipped',
          workspaceId: workspace.id,
          organizationId,
          reason: 'outside-migration-pass',
        });
        return { kind: 'refused', event };
      }
      if (
        inline &&
        (!fresh.capabilities.includes(ORG_PROJECTS_CAPABILITY_V1) ||
          !memberOrganizationIds(fresh).includes(organizationId))
      )
        return { kind: 'refused' };
      result = await run();
    } catch (error) {
      reportFailure(error);
      result = { ok: false, code: 'conversion-failed' };
    }
    if (result.ok) {
      backoff.delete(key);
      const boundTo = projectId ?? result.owner.projectId;
      const event: OrgProjectAutoConversionEvent = {
        outcome: 'converted',
        workspaceId: workspace.id,
        organizationId,
        projectId: boundTo,
      };
      record(event);
      return { kind: 'converted', projectId: boundTo, event };
    }
    const never = PERMANENT_REFUSALS.has(result.code);
    if (never) {
      permanent.add(key);
      backoff.delete(key);
    } else {
      const failures = (wait?.failures ?? 0) + 1;
      backoff.set(key, {
        failures,
        retryAt:
          deps.now() +
          Math.min(
            ORG_PROJECT_AUTO_CONVERSION_RETRY_BASE_MS * 2 ** (failures - 1),
            ORG_PROJECT_AUTO_CONVERSION_RETRY_MAX_MS,
          ),
      });
    }
    const event: OrgProjectAutoConversionEvent = {
      outcome: 'failed',
      workspaceId: workspace.id,
      organizationId,
      ...(projectId === undefined ? {} : { projectId }),
      reason: result.code,
      retry: never ? 'never-this-session' : 'later',
    };
    record(event);
    return { kind: never ? 'refused' : 'retry', event };
  }

  function skipTransferred(
    workspaceId: string,
    ownership: Extract<WorkspaceOwnershipRead, { authority: 'ok' }>,
  ): OrgProjectAutoConversionEvent | null {
    if (ownership.ownershipTransfer === undefined) return null;
    return skip({
      outcome: 'skipped',
      workspaceId,
      reason:
        ownership.ownershipTransfer.movedBackAt === undefined
          ? 'previously-converted'
          : 'moved-back',
    });
  }

  async function considerMultiRepo(
    workspace: OrgProjectAutoConversionWorkspace,
    repoPaths: readonly string[],
    catalogs: readonly Catalog[],
    migration: MigrationRun | null,
  ): Promise<OrgProjectAutoConversionEvent | null> {
    if (workspace.retired === true) return null;
    const ownership = await deps.readOwnership(workspace.id);
    if (migration && ownership.authority === 'unreadable')
      keepOpen(migration, workspace.id);
    if (
      ownership.authority !== 'ok' ||
      ownership.type !== 'multi-repo' ||
      ownership.owner !== undefined
    )
      return null;
    const transferred = skipTransferred(workspace.id, ownership);
    if (transferred) return transferred;
    if (repoPaths.length === 0) return null;
    const holders: Array<Set<string>> = [];
    let unknown = false;
    for (const repoPath of repoPaths) {
      let remoteUrl: string | null;
      try {
        remoteUrl = await deps.readRemoteUrl(repoPath);
      } catch {
        const event = skip({
          outcome: 'skipped',
          workspaceId: workspace.id,
          reason: 'repository-unavailable',
        });
        if (migration) keepOpen(migration, workspace.id);
        return event;
      }
      if (remoteUrl === null) continue;
      const match = matchOrganizationRepository(
        catalogs,
        remoteUrl,
        holdsOrganizationRepository,
      );
      if (match.unknown || catalogs.some(({ complete }) => !complete))
        unknown = true;
      holders.push(
        new Set(match.matches.map(({ organizationId }) => organizationId)),
      );
    }
    const held = holders.filter((organizations) => organizations.size > 0);
    if (held.length === 0) return null;
    if (unknown) {
      const event = skip({
        outcome: 'skipped',
        workspaceId: workspace.id,
        reason: 'catalog-unavailable',
      });
      if (migration) keepOpen(migration, workspace.id);
      return event;
    }
    const organizations = new Set(held.flatMap((holder) => Array.from(holder)));
    const [first, ...rest] = held;
    const common = Array.from(first ?? []).filter((organizationId) =>
      rest.every((holder) => holder.has(organizationId)),
    );
    if (organizations.size > 1) {
      const event = skip({
        outcome: 'skipped',
        workspaceId: workspace.id,
        reason:
          common.length > 0
            ? 'ambiguous-organizations'
            : 'repositories-span-organizations',
        organizationCount: organizations.size,
      });
      return event;
    }
    const [organizationId] = Array.from(organizations);
    if (organizationId === undefined) return null;
    if (migration && !inPass(migration, workspace.id, organizationId)) {
      const event = skip({
        outcome: 'skipped',
        workspaceId: workspace.id,
        reason: 'outside-migration-pass',
        organizationId,
      });
      return event;
    }
    const outcome = await convertOne(
      workspace,
      organizationId,
      undefined,
      () =>
        deps.convertMultiRepo(
          { workspaceId: workspace.id, organizationId },
          { automatic: true },
        ),
      migration === null,
    );
    if (migration && outcome.kind === 'retry')
      keepOpen(migration, workspace.id, organizationId);
    return outcome.event ?? null;
  }

  async function startPasses(
    ledger: Readonly<Record<string, OrgProjectMigrationPass>>,
    organizationIds: readonly string[],
    workspaces: OrgProjectAutoConversionWorkspaces,
  ): Promise<Map<string, OrgProjectMigrationPass> | null> {
    let known = ledger;
    const indexedIds = workspaces.indexedIds;
    for (const organizationId of organizationIds)
      if (
        !isMigrationPassOrganizationId(organizationId) &&
        !unsupportedReported.has(organizationId)
      ) {
        unsupportedReported.add(organizationId);
        deps.reportFailure(
          new Error('migration-pass-organization-id-unsupported'),
        );
      }
    const starting =
      indexedIds === null
        ? []
        : organizationIds.filter(
            (organizationId): boolean =>
              known[organizationId] === undefined &&
              isMigrationPassOrganizationId(organizationId),
          );
    if (indexedIds !== null && starting.length > 0) {
      const projected = new Map(
        workspaces.items.map((workspace): [string, boolean] => [
          workspace.id,
          isMovablePersonalProject(workspace),
        ]),
      );
      const pass: OrgProjectMigrationPass = {
        startedAt: new Date(deps.now()).toISOString(),
        eligibleWorkspaceIds: indexedIds.filter(
          (id): boolean =>
            isMigrationPassWorkspaceId(id) && (projected.get(id) ?? true),
        ),
      };
      try {
        await deps.passes.update((current) => ({
          ...current,
          organizations: {
            ...Object.fromEntries(
              starting.map(
                (organizationId): [string, OrgProjectMigrationPass] => [
                  organizationId,
                  pass,
                ],
              ),
            ),
            ...current.organizations,
          },
        }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!startFailuresReported.has(message)) {
          startFailuresReported.add(message);
          deps.reportFailure(error);
        }
        return null;
      }
      const persisted = await deps.passes.read();
      if (persisted.status === 'unreadable') {
        deps.reportFailure(new Error(ORG_PROJECT_MIGRATION_PASSES_UNREADABLE));
        return null;
      }
      known = persisted.file.organizations;
      for (const organizationId of starting) {
        const started = known[organizationId];
        if (started === undefined) continue;
        deps.recordPass({
          outcome: 'started',
          organizationId,
          workspaceCount: started.eligibleWorkspaceIds.length,
        });
      }
    }
    const passes = new Map<string, OrgProjectMigrationPass>();
    for (const organizationId of organizationIds) {
      const pass = known[organizationId];
      if (pass === undefined) continue;
      passes.set(organizationId, pass);
    }
    return passes;
  }

  async function completePasses(
    passes: ReadonlyMap<string, OrgProjectMigrationPass>,
    migration: MigrationRun,
    current: ReadonlySet<string>,
  ): Promise<void> {
    const now = deps.now();
    const completing: Array<{
      organizationId: string;
      completion: 'settled' | 'expired';
    }> = [];
    for (const organizationId of Array.from(migration.eligible.keys())) {
      const pass = passes.get(organizationId);
      if (pass === undefined) continue;
      if (current.has(organizationId) && !migration.pending.has(organizationId))
        completing.push({ organizationId, completion: 'settled' });
      else if (
        now - Date.parse(pass.startedAt) >=
        ORG_PROJECT_MIGRATION_PASS_MAX_MS
      )
        completing.push({ organizationId, completion: 'expired' });
    }
    if (completing.length === 0) return;
    const completedAt = new Date(now).toISOString();
    await deps.passes.update((file) => ({
      ...file,
      organizations: {
        ...file.organizations,
        ...Object.fromEntries(
          completing.flatMap(
            ({ organizationId }): Array<[string, OrgProjectMigrationPass]> => {
              const pass = file.organizations[organizationId];
              return pass === undefined
                ? []
                : [[organizationId, { ...pass, completedAt }]];
            },
          ),
        ),
      },
    }));
    for (const event of completing)
      deps.recordPass({ outcome: 'completed', ...event });
  }

  async function convertEligible(
    workspaces: readonly OrgProjectAutoConversionWorkspace[],
    catalogs: readonly Catalog[],
    migration: MigrationRun,
  ): Promise<boolean> {
    const boundProjects = new Set(
      workspaces.flatMap((workspace): string[] =>
        workspace.owner
          ? [`${workspace.owner.organizationId}:${workspace.owner.projectId}`]
          : [],
      ),
    );
    for (const workspace of workspaces) {
      if (!deps.enabled() || disposed) return false;
      if (workspace.owner !== undefined) continue;
      if (passesListing(migration, workspace.id).length === 0) continue;
      if (workspace.repoPaths !== undefined) {
        await considerMultiRepo(
          workspace,
          workspace.repoPaths,
          catalogs,
          migration,
        );
        continue;
      }
      if (workspace.repoPath === null) continue;
      const ownership = await deps.readOwnership(workspace.id);
      if (ownership.authority === 'unreadable')
        keepOpen(migration, workspace.id);
      if (
        ownership.authority !== 'ok' ||
        ownership.type !== 'single-repo' ||
        ownership.owner !== undefined
      )
        continue;
      if (skipTransferred(workspace.id, ownership)) continue;
      let remoteUrl: string | null;
      try {
        remoteUrl = await deps.readRemoteUrl(workspace.repoPath);
      } catch {
        skip({
          outcome: 'skipped',
          workspaceId: workspace.id,
          reason: 'repository-unavailable',
        });
        keepOpen(migration, workspace.id);
        continue;
      }
      if (remoteUrl === null) continue;
      const { matches, unknown } = matchOrganizationRepository(
        catalogs,
        remoteUrl,
        convertible,
      );
      if (matches.length === 0) continue;
      const organizations = new Set(
        matches.map((match): string => match.organizationId),
      );
      if (organizations.size > 1) {
        skip({
          outcome: 'skipped',
          workspaceId: workspace.id,
          reason: 'ambiguous-organizations',
          organizationCount: organizations.size,
        });
        continue;
      }
      const [match] = matches;
      if (matches.length > 1 || !match) {
        skip({
          outcome: 'skipped',
          workspaceId: workspace.id,
          reason: 'ambiguous-projects',
          organizationId: matches[0]?.organizationId,
        });
        continue;
      }
      if (unknown) {
        skip({
          outcome: 'skipped',
          workspaceId: workspace.id,
          reason: 'catalog-unavailable',
          organizationId: match.organizationId,
          projectId: match.project.id,
        });
        keepOpen(migration, workspace.id);
        continue;
      }
      if (!inPass(migration, workspace.id, match.organizationId)) {
        skip({
          outcome: 'skipped',
          workspaceId: workspace.id,
          reason: 'outside-migration-pass',
          organizationId: match.organizationId,
        });
        continue;
      }
      if (
        boundProjects.has(`${match.organizationId}:${match.project.id}`) ||
        match.project.instance?.state === 'READY'
      ) {
        skip({
          outcome: 'skipped',
          workspaceId: workspace.id,
          reason: 'project-already-bound',
          organizationId: match.organizationId,
          projectId: match.project.id,
        });
        continue;
      }
      const outcome = await convertOne(
        workspace,
        match.organizationId,
        match.project.id,
        () =>
          deps.convert(
            {
              workspaceId: workspace.id,
              organizationId: match.organizationId,
              projectId: match.project.id,
            },
            { automatic: true },
          ),
      );
      if (outcome.kind === 'converted')
        boundProjects.add(`${match.organizationId}:${outcome.projectId}`);
      else if (outcome.kind === 'retry')
        keepOpen(migration, workspace.id, match.organizationId);
    }
    return true;
  }

  type Access = Awaited<ReturnType<OrgProjectAutoConversionDeps['access']>>;

  function memberOrganizationIds(access: Access): string[] {
    const excluded = new Set(
      access.excludedOrganizationIds?.map((id) => id.toLowerCase()) ?? [],
    );
    return Array.from(
      new Set(access.organizationIds.map((id) => id.toLowerCase())),
    ).filter((id) => !excluded.has(id));
  }

  function synchronizeAccount(access: Access): void {
    if (access.accountId !== accountId) {
      accountId = access.accountId;
      permanent.clear();
      backoff.clear();
      recorded.clear();
      ledgerReported = false;
      unsupportedReported.clear();
      startFailuresReported.clear();
    }
  }

  async function execute(): Promise<void> {
    if (!deps.enabled()) return;
    const access = await deps.access();
    if (
      !access.accountId ||
      !access.capabilities.includes(ORG_PROJECTS_CAPABILITY_V1) ||
      access.organizationIds.length === 0
    )
      return;
    synchronizeAccount(access);
    const ledger = await deps.passes.read();
    if (ledger.status === 'unreadable') {
      if (!ledgerReported) {
        ledgerReported = true;
        deps.reportFailure(new Error(ORG_PROJECT_MIGRATION_PASSES_UNREADABLE));
      }
      return;
    }
    const excluded = new Set(
      access.excludedOrganizationIds?.map((id) => id.toLowerCase()) ?? [],
    );
    if (excluded.size > 0) {
      await deps.passes.update((file) => {
        const organizations = { ...file.organizations };
        for (const id of Array.from(excluded)) {
          if (!isMigrationPassOrganizationId(id)) continue;
          const existing = organizations[id];
          organizations[id] = {
            ...existing,
            startedAt:
              existing?.startedAt ?? new Date(deps.now()).toISOString(),
            eligibleWorkspaceIds: existing?.eligibleWorkspaceIds ?? [],
            completedAt:
              existing?.completedAt ?? new Date(deps.now()).toISOString(),
          };
        }
        return { ...file, organizations };
      });
    }
    const organizationIds = memberOrganizationIds(access);
    if (
      organizationIds.every(
        (organizationId): boolean =>
          ledger.file.organizations[organizationId]?.completedAt !==
            undefined || !isMigrationPassOrganizationId(organizationId),
      )
    )
      return;
    const read = await deps.readWorkspaces();
    const workspaces = read.items;
    const passes = await startPasses(
      ledger.file.organizations,
      organizationIds,
      read,
    );
    if (passes === null) return;
    const migration: MigrationRun = {
      eligible: new Map(
        Array.from(passes)
          .filter(([, pass]): boolean => pass.completedAt === undefined)
          .map(([organizationId, pass]): [string, ReadonlySet<string>] => [
            organizationId,
            new Set(pass.eligibleWorkspaceIds),
          ]),
      ),
      pending: new Set(),
    };
    if (migration.eligible.size === 0) return;
    const projectedIds = new Set(
      workspaces.map((workspace): string => workspace.id),
    );
    const indexed = read.indexedIds === null ? null : new Set(read.indexedIds);
    migration.eligible.forEach((eligible, organizationId): void => {
      if (
        Array.from(eligible).some(
          (id): boolean =>
            !projectedIds.has(id) && (indexed === null || indexed.has(id)),
        )
      )
        migration.pending.add(organizationId);
    });
    const catalogs: Catalog[] = [];
    const current = new Set<string>();
    for (const organizationId of organizationIds) {
      const snapshot = await deps.loadCatalog(organizationId);
      if (snapshot.error === 'unavailable') return;
      const projects = organizationCatalog(snapshot, organizationId);
      catalogs.push({
        organizationId,
        projects,
        complete:
          snapshot.error === 'access-changed' ||
          (!snapshot.stale && snapshot.error === null),
      });
      const startedAt = passes.get(organizationId)?.startedAt;
      if (
        projects !== null &&
        !snapshot.stale &&
        snapshot.error === null &&
        startedAt !== undefined &&
        Date.parse(snapshot.fetchedAt) >= Date.parse(startedAt) &&
        projects.some(couldReceive)
      )
        current.add(organizationId);
    }
    if (
      catalogs.some(
        ({ projects }): boolean => projects?.some(couldReceive) ?? false,
      ) &&
      !(await convertEligible(workspaces, catalogs, migration))
    )
      return;
    if (!deps.enabled() || disposed) return;
    await completePasses(passes, migration, current);
  }

  function serialize<T>(work: () => Promise<T>, fallback: T): Promise<T> {
    const previous = running ?? Promise.resolve();
    const result = previous.then(async (): Promise<T> => {
      if (disposed) return fallback;
      try {
        return await work();
      } catch (error) {
        reportFailure(error);
        return fallback;
      }
    });
    const run = result.then((): void => {
      if (running !== run) return;
      running = null;
      if (pending) {
        pending = false;
        try {
          schedule(ORG_PROJECT_AUTO_CONVERSION_DEBOUNCE_MS);
        } catch (error) {
          reportFailure(error);
        }
      }
    });
    running = run;
    return run.then((): Promise<T> => result);
  }

  function runNow(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (running) {
      pending = true;
      return running;
    }
    return serialize(execute, undefined);
  }

  function convertNow(
    workspaceId: string,
  ): Promise<OrgProjectAutoConversionEvent | null> {
    return serialize(
      async (): Promise<OrgProjectAutoConversionEvent | null> => {
        if (!deps.enabled()) return null;
        const access = await deps.access();
        if (
          !access.accountId ||
          !access.capabilities.includes(ORG_PROJECTS_CAPABILITY_V1) ||
          access.organizationIds.length === 0
        )
          return null;
        synchronizeAccount(access);
        const catalogs: Catalog[] = [];
        for (const organizationId of memberOrganizationIds(access)) {
          const snapshot = await deps.loadCatalog(organizationId);
          if (snapshot.error === 'unavailable') return null;
          catalogs.push({
            organizationId,
            projects: organizationCatalog(snapshot, organizationId),
            complete:
              snapshot.error === 'access-changed' ||
              (!snapshot.stale && snapshot.error === null),
          });
        }
        if (
          !catalogs.some(
            ({ projects }) => projects?.some(couldReceive) ?? false,
          )
        )
          return null;
        const workspace = (await deps.readWorkspaces()).items.find(
          (candidate) => candidate.id === workspaceId,
        );
        if (
          disposed ||
          !deps.enabled() ||
          !workspace ||
          workspace.owner !== undefined ||
          workspace.temporary !== true ||
          workspace.repoPaths === undefined ||
          workspace.retired === true
        )
          return null;
        return considerMultiRepo(
          workspace,
          workspace.repoPaths,
          catalogs,
          null,
        );
      },
      null,
    );
  }

  return {
    start(): void {
      schedule(ORG_PROJECT_AUTO_CONVERSION_STARTUP_DELAY_MS);
    },
    trigger(): void {
      schedule(ORG_PROJECT_AUTO_CONVERSION_DEBOUNCE_MS);
    },
    convertNow,
    dispose(): void {
      disposed = true;
      pending = false;
      clearTimer();
    },
  };
}
