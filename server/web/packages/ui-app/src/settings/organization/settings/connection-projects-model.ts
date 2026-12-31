import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type { OrganizationConnection } from '@canopy/protocol/canopy-core';

export interface ConnectionProject {
  readonly id: string;
  readonly name: string;
}

export type ConnectionProjectsMode = 'every' | 'chosen';

export type ConnectionProjectsSummary =
  | {
      readonly kind: 'every';
      readonly excluded: readonly ConnectionProject[] | undefined;
    }
  | { readonly kind: 'some'; readonly projects: readonly ConnectionProject[] }
  | { readonly kind: 'none' };

export function connectionProjectsSummary(
  connection: Pick<
    OrganizationConnection,
    'organizationDefault' | 'projects' | 'excludedProjects'
  >,
): ConnectionProjectsSummary {
  if (connection.organizationDefault)
    return { kind: 'every', excluded: connection.excludedProjects };
  return connection.projects.length > 0
    ? { kind: 'some', projects: connection.projects }
    : { kind: 'none' };
}

export function initialChosenProjects(
  connection: Pick<OrganizationConnection, 'projects'>,
  projects: readonly ConnectionProject[],
): ReadonlySet<string> {
  const using = new Set(connection.projects.map((project) => project.id));
  return new Set(
    projects.filter((project) => using.has(project.id)).map((p) => p.id),
  );
}

export interface ConnectionProjectChange {
  readonly projectId: string;
  readonly use: boolean;
  readonly using: boolean;
}

export function connectionProjectChanges(
  projects: readonly ConnectionProject[],
  chosen: ReadonlySet<string>,
  initial: ReadonlySet<string>,
): ConnectionProjectChange[] {
  return projects
    .filter((project) => chosen.has(project.id) !== initial.has(project.id))
    .map((project) => ({
      projectId: project.id,
      use: chosen.has(project.id),
      using: initial.has(project.id),
    }));
}

export interface SaveConnectionProjectsInput {
  readonly client: AccountOrganizationSettingsClient;
  readonly organizationId: string;
  readonly connectionId: string;
  readonly projects: readonly ConnectionProject[];
  readonly mode: ConnectionProjectsMode;
  readonly chosen: ReadonlySet<string>;
  readonly initial: ReadonlySet<string>;
  readonly initialDefault: boolean;
}

export async function saveConnectionProjects({
  client,
  organizationId,
  connectionId,
  projects,
  mode,
  chosen,
  initial,
  initialDefault,
}: SaveConnectionProjectsInput): Promise<OrganizationConnection> {
  const saved = await client.write(
    'organization.settings.connections.projects',
    {
      organizationId,
      connectionId,
      everyProject: mode === 'every',
      expectedEveryProject: initialDefault,
      changes: connectionProjectChanges(projects, chosen, initial),
      idempotencyKey: crypto.randomUUID(),
    },
  );
  return saved.connection;
}
