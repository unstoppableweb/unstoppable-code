'use client';

import { useEffect, useState, type JSX } from 'react';
import {
  Button,
  ChoiceField,
  ChoiceList,
  DialogModal,
  EmptyStateRow,
  ErrorBanner,
  Notice,
  SearchEmptyState,
  SearchField,
  Skeleton,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  SHARED_CONNECTION_PROJECT_CHANGES_MAX,
  SHARED_CONNECTION_PROJECT_USES_MAX,
  type OrganizationConnection,
} from '@canopy/protocol/canopy-core';
import { useSettingsClient } from '../../host';
import {
  useSettingsErrorCopy,
  useSettingsLoadFailure,
  type KnownSettingsError,
  type SettingsFailure,
} from '../../errors';
import { listOrganizationProjects } from '../team-api';
import {
  connectionProjectChanges,
  initialChosenProjects,
  saveConnectionProjects,
  type ConnectionProject,
  type ConnectionProjectsMode,
} from './connection-projects-model';

const ERROR_SCOPE = 'settings.organization.connectors.projects';

const PROJECT_PAGE_LIMIT = 500;
const PROJECT_PAGES_MAX = 200;

async function activeProjects(
  client: ReturnType<typeof useSettingsClient>,
  organizationId: string,
): Promise<ConnectionProject[]> {
  const projects: ConnectionProject[] = [];
  let cursor: string | undefined;
  for (let page = 0; ; page += 1) {
    if (page === PROJECT_PAGES_MAX)
      throw new Error('The project list did not end.');
    const result = await listOrganizationProjects(
      client,
      organizationId,
      'management',
      {
        limit: PROJECT_PAGE_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      },
    );
    for (const project of result.data)
      if (
        project.state === 'ACTIVE' &&
        project.organizationId === organizationId
      )
        projects.push({ id: project.id, name: project.name });
    if (result.nextCursor === null) break;
    cursor = result.nextCursor;
  }
  return projects.sort((a, b) => a.name.localeCompare(b.name));
}

const SAVE_KNOWN: readonly KnownSettingsError[] = [
  {
    status: 409,
    serverCode: 'core.integration.sharedConnection.changed',
    copy: "Couldn't save. Someone else changed where it's used, and the latest is shown here.",
  },
  {
    status: 409,
    serverCode: 'core.integration.sharedConnection.tooMany',
    copy: "Couldn't save. A project or the organization's defaults can't hold more connectors, or the connector is already in as many projects as it can be.",
  },
  {
    status: 404,
    copy: "Couldn't save. It was deleted from the organization, or a project was.",
  },
];

const PROJECT_SEARCH_MIN = 8;

function matchesProjectSearch(
  project: ConnectionProject,
  query: string,
): boolean {
  const needle = query.trim().toLocaleLowerCase();
  return needle === '' || project.name.toLocaleLowerCase().includes(needle);
}

function unlistedUsing(
  connection: OrganizationConnection,
  listed: readonly ConnectionProject[],
): number {
  const ids = new Set(listed.map((project) => project.id));
  return connection.projects.filter((project) => !ids.has(project.id)).length;
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

export interface ConnectionProjectsDialogProps {
  readonly organizationId: string;
  readonly connection: OrganizationConnection;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}

export function ConnectionProjectsDialog({
  organizationId,
  connection,
  onClose,
  onSaved,
}: ConnectionProjectsDialogProps): JSX.Element {
  const client = useSettingsClient();
  const loadFailure = useSettingsLoadFailure(ERROR_SCOPE);
  const errorCopy = useSettingsErrorCopy(ERROR_SCOPE);
  const [baseline, setBaseline] = useState<{
    readonly connection: OrganizationConnection;
    readonly projects: readonly ConnectionProject[];
    readonly initial: ReadonlySet<string>;
  } | null>(null);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [mode, setMode] = useState<ConnectionProjectsMode>(
    connection.organizationDefault ? 'every' : 'chosen',
  );
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<SettingsFailure | null>(null);
  const [query, setQuery] = useState('');
  const connectionId = connection.id;

  useEffect(() => {
    let active = true;
    void (async (): Promise<void> => {
      try {
        const [listed, connections] = await Promise.all([
          activeProjects(client, organizationId),
          client.read('organization.settings.connections', { organizationId }),
        ]);
        const current = connections.connections.find(
          (item) => item.id === connectionId,
        );
        if (current === undefined)
          throw new Error('The connection is no longer the organization’s.');
        if (!active) return;
        const initial = initialChosenProjects(current, listed);
        setBaseline({ connection: current, projects: listed, initial });
        setMode(current.organizationDefault ? 'every' : 'chosen');
        setChosen(initial);
        setLoadError(null);
      } catch (error) {
        if (active) setLoadError(loadFailure(error));
      }
    })();
    return (): void => {
      active = false;
    };
  }, [client, organizationId, connectionId, loadFailure, loadAttempt]);

  const projects = baseline?.projects ?? null;
  const changed =
    baseline !== null &&
    (mode !== (baseline.connection.organizationDefault ? 'every' : 'chosen') ||
      !sameSet(chosen, baseline.initial));
  const tooManyChanges =
    baseline !== null &&
    connectionProjectChanges(baseline.projects, chosen, baseline.initial)
      .length > SHARED_CONNECTION_PROJECT_CHANGES_MAX;
  const tooManyUses =
    baseline !== null &&
    chosen.size + unlistedUsing(baseline.connection, baseline.projects) >
      SHARED_CONNECTION_PROJECT_USES_MAX;

  const chooseMode = (next: ConnectionProjectsMode): void => {
    if (next === mode) return;
    setSaveError(null);
    setMode(next);
    if (next === 'every' && projects !== null)
      setChosen(new Set(projects.map((project) => project.id)));
  };

  const toggle = (projectId: string): void => {
    setSaveError(null);
    setChosen((current) => {
      const next = new Set(current);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const searchable = projects !== null && projects.length > PROJECT_SEARCH_MIN;
  const activeQuery = searchable ? query : '';
  const searching = activeQuery.trim() !== '';
  const shown =
    projects?.filter((project) => matchesProjectSearch(project, activeQuery)) ??
    [];
  const shownChosen = shown.filter((project) => chosen.has(project.id)).length;

  const setShown = (use: boolean): void => {
    setSaveError(null);
    setChosen((current) => {
      const next = new Set(current);
      for (const project of shown)
        if (use) next.add(project.id);
        else next.delete(project.id);
      return next;
    });
  };

  const save = async (): Promise<void> => {
    if (baseline === null) return;
    setSaving(true);
    setSaveError(null);
    try {
      await saveConnectionProjects({
        client,
        organizationId,
        connectionId: baseline.connection.id,
        projects: baseline.projects,
        mode,
        chosen,
        initial: baseline.initial,
        initialDefault: baseline.connection.organizationDefault,
      });
      onSaved();
      onClose();
    } catch (error) {
      setSaveError(
        errorCopy.actionFailure(error, {
          action: 'update project access',
          known: SAVE_KNOWN,
        }),
      );
      setBaseline(null);
      onSaved();
      setLoadAttempt((attempt) => attempt + 1);
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogModal
      title={
        <>
          Choose projects for{' '}
          <span className={REPLAY_MASK_CLASS}>{connection.name}</span>
        </>
      }
      subtitle="People on these projects can use it without seeing its login."
      dataTestId="organization-connector-projects-dialog"
      maxWidth="md"
      trapFocus
      closeOnBackdrop={!saving}
      closeButtonDisabled={saving}
      onClose={(): void => {
        if (!saving) onClose();
      }}
      footer={
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            disabled={saving}
            onClick={onClose}
            data-testid="organization-connector-projects-cancel"
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={saving}
            loadingLabel="Saving…"
            disabled={!changed || tooManyChanges || tooManyUses || saving}
            onClick={(): void => void save()}
            data-testid="organization-connector-projects-save"
          >
            Save changes
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-5">
        <ChoiceList
          kind="radio"
          aria-label="Where it's used"
          data-testid="organization-connector-projects-mode"
        >
          <ChoiceField
            layout="row"
            kind="radio"
            checked={mode === 'every'}
            disabled={saving || projects === null}
            onChange={(): void => chooseMode('every')}
            data-testid="organization-connector-projects-mode-every"
            label="Every project"
            description="Projects created later get it too"
          />
          <ChoiceField
            layout="row"
            kind="radio"
            checked={mode === 'chosen'}
            disabled={saving || projects === null}
            onChange={(): void => chooseMode('chosen')}
            data-testid="organization-connector-projects-mode-chosen"
            label="Only the projects you choose"
            description="Projects created later don't get it"
          />
        </ChoiceList>
        <div className="flex flex-col gap-2">
          <p className="text-xs text-pretty fg-secondary">
            {mode === 'every'
              ? 'Clear a project to leave it out.'
              : 'Choose the projects that can use it.'}
          </p>
          {loadError !== null ? (
            <ErrorBanner
              errorSource="organization-connector-projects-load"
              testId="organization-connector-projects-load-error"
              className=""
              error={loadError.copy}
              details={loadError.details}
              onRetry={(): void => {
                setLoadError(null);
                setLoadAttempt((attempt) => attempt + 1);
              }}
            />
          ) : projects === null ? (
            <ProjectListSkeleton />
          ) : projects.length === 0 ? (
            <EmptyStateRow
              title="The organization doesn't have any projects yet"
              testId="organization-connector-projects-empty"
            />
          ) : (
            <>
              {searchable && (
                <SearchField
                  size="sm"
                  aria-label="Search projects"
                  placeholder="Search projects"
                  value={query}
                  onValueChange={setQuery}
                  disabled={saving}
                  data-testid="organization-connector-projects-search"
                />
              )}
              <div className="flex min-h-7 items-center justify-between gap-3">
                <p
                  className="text-xs tabular-nums fg-secondary"
                  aria-live="polite"
                  data-testid="organization-connector-projects-count"
                >
                  {chosen.size} of {projects.length} selected
                </p>
                <div className="flex items-center gap-1">
                  <Button
                    size="compact"
                    variant="ghost"
                    disabled={saving || shownChosen === shown.length}
                    onClick={(): void => setShown(true)}
                    data-testid="organization-connector-projects-select-all"
                  >
                    {searching ? 'Select matches' : 'Select all'}
                  </Button>
                  <Button
                    size="compact"
                    variant="ghost"
                    disabled={saving || shownChosen === 0}
                    onClick={(): void => setShown(false)}
                    data-testid="organization-connector-projects-clear-all"
                  >
                    {searching ? 'Clear matches' : 'Clear all'}
                  </Button>
                </div>
              </div>
              {shown.length === 0 ? (
                <SearchEmptyState
                  title="No projects match your search"
                  actionLabel="Clear search"
                  onAction={(): void => setQuery('')}
                  testId="organization-connector-projects-no-results"
                  actionTestId="organization-connector-projects-clear-search"
                />
              ) : (
                <ChoiceList
                  aria-label="Projects"
                  height="bounded"
                  data-testid="organization-connector-projects-list"
                >
                  {shown.map((project) => (
                    <ChoiceField
                      key={project.id}
                      layout="row"
                      checked={chosen.has(project.id)}
                      disabled={saving}
                      onChange={(): void => toggle(project.id)}
                      data-testid={`organization-connector-projects-row-${project.id}`}
                      label={
                        <span className={`block truncate ${REPLAY_MASK_CLASS}`}>
                          {project.name}
                        </span>
                      }
                    />
                  ))}
                </ChoiceList>
              )}
            </>
          )}
        </div>
        <Notice data-testid="organization-connector-projects-access">
          Only people added to a project can use it there. Add them from the
          project&apos;s Access. Existing projects not listed here, such as
          private ones, never get it from here. Projects created later, private
          ones too, get it while it&apos;s on for every project.
        </Notice>
        {tooManyUses ? (
          <Notice
            intent="attention"
            data-testid="organization-connector-projects-too-many-uses"
          >
            A connection can be used in up to{' '}
            {SHARED_CONNECTION_PROJECT_USES_MAX.toLocaleString()} projects.
            Clear some to save.
          </Notice>
        ) : (
          tooManyChanges && (
            <Notice
              intent="attention"
              data-testid="organization-connector-projects-too-many"
            >
              You can change up to{' '}
              {SHARED_CONNECTION_PROJECT_CHANGES_MAX.toLocaleString()} projects
              at a time. Change fewer, save, then change the rest.
            </Notice>
          )
        )}
        <ErrorBanner
          errorSource="organization-connector-projects-save"
          testId="organization-connector-projects-error"
          className=""
          error={saveError?.copy}
          details={saveError?.details}
        />
      </div>
    </DialogModal>
  );
}

const SAMPLE_PROJECTS = ['Sample project', 'Another project', 'Third project'];

function ProjectListSkeleton(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading projects"
      testId="organization-connector-projects-loading"
      className="w-full"
    >
      <ChoiceList aria-label="Projects">
        {SAMPLE_PROJECTS.map((name) => (
          <ChoiceField
            key={name}
            layout="row"
            checked={false}
            disabled
            label={name}
          />
        ))}
      </ChoiceList>
    </Skeleton>
  );
}
