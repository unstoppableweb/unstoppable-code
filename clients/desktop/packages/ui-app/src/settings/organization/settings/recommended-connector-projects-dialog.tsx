'use client';

import { useEffect, useRef, useState, type JSX } from 'react';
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
  CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT,
  RECOMMENDED_CONNECTOR_PROJECT_CHANGES_MAX,
  type OrganizationRecommendedConnector,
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
  initialRecommendedProjects,
  loadCompleteOrganizationRecommendedConnector,
  planRecommendedConnectorProjectsUpdate,
  saveRecommendedConnectorProjects,
  type RecommendedConnectorProject,
  type RecommendedConnectorProjectsMode,
} from './recommended-connector-projects-model';

const ERROR_SCOPE = 'settings.organization.recommended-connectors.projects';
const PROJECT_PAGE_LIMIT = 500;
const PROJECT_PAGES_MAX = 200;
const PROJECT_SEARCH_MIN = 8;

async function activeProjects(
  client: ReturnType<typeof useSettingsClient>,
  organizationId: string,
): Promise<RecommendedConnectorProject[]> {
  const projects: RecommendedConnectorProject[] = [];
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
    serverCode: 'core.catalog.recommendedConnectors.changed',
    copy: "Couldn't save. Someone else changed where it's recommended, and the latest is shown here.",
  },
  {
    status: 409,
    serverCode: 'core.catalog.recommendedConnectors.tooMany',
    copy: `Couldn't save. A project or the organization's defaults already recommends ${CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT} connectors.`,
  },
  {
    status: 400,
    serverCode: 'core.catalog.recommendedConnectors.invalidServer',
    copy: "Couldn't save. This connector isn't available to recommend anymore.",
  },
  {
    status: 404,
    copy: "Couldn't save. A project was deleted or is no longer available.",
  },
];

function matchesProjectSearch(
  project: RecommendedConnectorProject,
  query: string,
): boolean {
  const needle = query.trim().toLocaleLowerCase();
  return needle === '' || project.name.toLocaleLowerCase().includes(needle);
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

export interface RecommendedConnectorProjectsDialogProps {
  readonly organizationId: string;
  readonly server: {
    readonly serverKey: string;
    readonly name: string;
  };
  /** Null when adding a new recommendation from the catalog picker. */
  readonly existing: OrganizationRecommendedConnector | null;
  /**
   * Starting scope when adding a new recommendation: `chosen` on Integrations,
   * `every` on Project defaults. Falls back to `every` when the organization
   * has no active projects yet.
   */
  readonly defaultMode?: RecommendedConnectorProjectsMode;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}

/**
 * Sets where one connector is recommended across the organization: every
 * project (including new ones, with optional exclusions) or only chosen
 * projects. Used for both pre-selecting projects when adding a recommendation
 * and editing an existing recommendation's scope.
 */
export function RecommendedConnectorProjectsDialog({
  organizationId,
  server,
  existing,
  defaultMode = 'chosen',
  onClose,
  onSaved,
}: RecommendedConnectorProjectsDialogProps): JSX.Element {
  const client = useSettingsClient();
  const loadFailure = useSettingsLoadFailure(ERROR_SCOPE);
  const errorCopy = useSettingsErrorCopy(ERROR_SCOPE);
  const isAdding = existing === null;
  const serverKey = server.serverKey;

  const [baseline, setBaseline] = useState<{
    readonly current: OrganizationRecommendedConnector | null;
    readonly projects: readonly RecommendedConnectorProject[];
    readonly initial: ReadonlySet<string>;
    readonly organizationDefaultsCount: number;
    readonly affectedProjectsFingerprint?: string;
    readonly visibleProjectsFingerprint?: string;
  } | null>(null);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [mode, setMode] = useState<RecommendedConnectorProjectsMode>(
    existing === null
      ? defaultMode
      : existing.organizationDefault
        ? 'every'
        : 'chosen',
  );
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<SettingsFailure | null>(null);
  const [query, setQuery] = useState('');
  // Tracks whether the admin manually toggled individual project checkboxes
  // during an add flow, so flipping Every project -> Only chosen starts clean
  // instead of forcing Clear all first.
  const touchedProjects = useRef(false);

  useEffect(() => {
    let active = true;
    void (async (): Promise<void> => {
      try {
        // Load the server snapshot (and visibleProjectsFingerprint) before
        // reading the project checklist so any project created afterwards is
        // guaranteed to mismatch the fingerprint under the write lock.
        const complete = await loadCompleteOrganizationRecommendedConnector(
          client,
          organizationId,
          serverKey,
        );
        if (!active) return;
        const listed = await activeProjects(client, organizationId);
        if (!active) return;
        const current = complete.item;
        const initial = initialRecommendedProjects(
          current === null ? null : complete.recommendingProjectIds,
          listed,
        );
        setBaseline({
          current,
          projects: listed,
          initial,
          organizationDefaultsCount: complete.organizationDefaultCount,
          ...(complete.affectedProjectsFingerprint === undefined
            ? {}
            : {
                affectedProjectsFingerprint:
                  complete.affectedProjectsFingerprint,
              }),
          ...(complete.visibleProjectsFingerprint === undefined
            ? {}
            : {
                visibleProjectsFingerprint: complete.visibleProjectsFingerprint,
              }),
        });
        touchedProjects.current = false;
        if (current !== null) {
          setMode(current.organizationDefault ? 'every' : 'chosen');
          setChosen(initial);
        } else {
          const initialMode: RecommendedConnectorProjectsMode =
            listed.length === 0 ? 'every' : defaultMode;
          setMode(initialMode);
          setChosen(
            initialMode === 'every'
              ? new Set(listed.map((project) => project.id))
              : new Set(),
          );
        }
        setLoadError(null);
      } catch (error) {
        if (active) setLoadError(loadFailure(error));
      }
    })();
    return (): void => {
      active = false;
    };
  }, [
    client,
    organizationId,
    serverKey,
    defaultMode,
    loadFailure,
    loadAttempt,
  ]);

  const projects = baseline?.projects ?? null;
  const initialDefault = baseline?.current?.organizationDefault ?? false;
  const changed =
    baseline !== null &&
    (mode !== (initialDefault ? 'every' : 'chosen') ||
      !sameSet(chosen, baseline.initial));
  const updatePlan =
    baseline === null
      ? null
      : planRecommendedConnectorProjectsUpdate({
          projects: baseline.projects,
          mode,
          chosen,
          initial: baseline.initial,
          initialDefault,
          ...(baseline.affectedProjectsFingerprint === undefined
            ? {}
            : {
                expectedAffectedProjectsFingerprint:
                  baseline.affectedProjectsFingerprint,
              }),
          ...(baseline.visibleProjectsFingerprint === undefined
            ? {}
            : {
                expectedVisibleProjectsFingerprint:
                  baseline.visibleProjectsFingerprint,
              }),
        });
  const tooManyChanges =
    updatePlan !== null &&
    updatePlan.changes.length > RECOMMENDED_CONNECTOR_PROJECT_CHANGES_MAX;
  const orgDefaultsAtLimit =
    baseline !== null &&
    mode === 'every' &&
    !initialDefault &&
    baseline.organizationDefaultsCount >=
      CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT;
  const emptyChosenSelection = mode === 'chosen' && chosen.size === 0;

  const chooseMode = (next: RecommendedConnectorProjectsMode): void => {
    if (next === mode) return;
    setSaveError(null);
    setMode(next);
    if (projects === null) return;
    if (next === 'every') {
      setChosen(new Set(projects.map((project) => project.id)));
      return;
    }
    if (baseline?.current === null && !touchedProjects.current) {
      setChosen(new Set());
    }
  };

  const toggle = (projectId: string): void => {
    setSaveError(null);
    touchedProjects.current = true;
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

  const setShown = (recommend: boolean): void => {
    setSaveError(null);
    touchedProjects.current = true;
    setChosen((current) => {
      const next = new Set(current);
      for (const project of shown)
        if (recommend) next.add(project.id);
        else next.delete(project.id);
      return next;
    });
  };

  const save = async (): Promise<void> => {
    if (baseline === null) return;
    setSaving(true);
    setSaveError(null);
    try {
      await saveRecommendedConnectorProjects({
        client,
        organizationId,
        serverKey,
        projects: baseline.projects,
        mode,
        chosen,
        initial: baseline.initial,
        initialDefault,
        ...(baseline.affectedProjectsFingerprint === undefined
          ? {}
          : {
              expectedAffectedProjectsFingerprint:
                baseline.affectedProjectsFingerprint,
            }),
        ...(baseline.visibleProjectsFingerprint === undefined
          ? {}
          : {
              expectedVisibleProjectsFingerprint:
                baseline.visibleProjectsFingerprint,
            }),
      });
      onSaved();
      onClose();
    } catch (error) {
      setSaveError(
        errorCopy.actionFailure(error, {
          action: 'update recommended connector projects',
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

  const addingFresh = baseline === null ? isAdding : baseline.current === null;
  const canSave =
    baseline !== null &&
    changed &&
    !tooManyChanges &&
    !orgDefaultsAtLimit &&
    !emptyChosenSelection &&
    !saving;

  return (
    <DialogModal
      title={
        addingFresh ? (
          <>
            Recommend <span className={REPLAY_MASK_CLASS}>{server.name}</span>
          </>
        ) : (
          <>
            Choose projects for{' '}
            <span className={REPLAY_MASK_CLASS}>{server.name}</span>
          </>
        )
      }
      subtitle="Each person connects their own account. Choose where it’s recommended."
      dataTestId="organization-recommended-connector-projects-dialog"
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
            data-testid="organization-recommended-connector-projects-cancel"
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={saving}
            loadingLabel="Saving…"
            disabled={!canSave}
            onClick={(): void => void save()}
            data-testid="organization-recommended-connector-projects-save"
          >
            {addingFresh ? 'Recommend' : 'Save changes'}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-5">
        <ChoiceList
          kind="radio"
          aria-label="Where it's recommended"
          data-testid="organization-recommended-connector-projects-mode"
        >
          <ChoiceField
            layout="row"
            kind="radio"
            checked={mode === 'every'}
            disabled={saving || projects === null}
            onChange={(): void => chooseMode('every')}
            data-testid="organization-recommended-connector-projects-mode-every"
            label="Every project"
            description="Projects created later get it too"
          />
          <ChoiceField
            layout="row"
            kind="radio"
            checked={mode === 'chosen'}
            disabled={saving || projects === null}
            onChange={(): void => chooseMode('chosen')}
            data-testid="organization-recommended-connector-projects-mode-chosen"
            label="Only the projects you choose"
            description="Projects created later don't get it"
          />
        </ChoiceList>
        <div className="flex flex-col gap-2">
          <p className="text-xs text-pretty fg-secondary">
            {mode === 'every'
              ? 'Clear a project to leave it out.'
              : 'Choose the projects where it’s recommended.'}
          </p>
          {loadError !== null ? (
            <ErrorBanner
              errorSource="organization-recommended-connector-projects-load"
              testId="organization-recommended-connector-projects-load-error"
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
            <>
              <EmptyStateRow
                title="The organization doesn't have any projects yet"
                testId="organization-recommended-connector-projects-empty"
              />
              {mode === 'chosen' && (
                <p
                  className="text-xs text-pretty fg-secondary"
                  data-testid="organization-recommended-connector-projects-empty-hint"
                >
                  Choose Every project so projects created later get it.
                </p>
              )}
            </>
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
                  data-testid="organization-recommended-connector-projects-search"
                />
              )}
              <div className="flex min-h-7 items-center justify-between gap-3">
                <p
                  className="text-xs tabular-nums fg-secondary"
                  aria-live="polite"
                  data-testid="organization-recommended-connector-projects-count"
                >
                  {chosen.size} of {projects.length} selected
                </p>
                <div className="flex items-center gap-1">
                  <Button
                    size="compact"
                    variant="ghost"
                    disabled={saving || shownChosen === shown.length}
                    onClick={(): void => setShown(true)}
                    data-testid="organization-recommended-connector-projects-select-all"
                  >
                    {searching ? 'Select matches' : 'Select all'}
                  </Button>
                  <Button
                    size="compact"
                    variant="ghost"
                    disabled={saving || shownChosen === 0}
                    onClick={(): void => setShown(false)}
                    data-testid="organization-recommended-connector-projects-clear-all"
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
                  testId="organization-recommended-connector-projects-no-results"
                  actionTestId="organization-recommended-connector-projects-clear-search"
                />
              ) : (
                <ChoiceList
                  aria-label="Projects"
                  height="bounded"
                  data-testid="organization-recommended-connector-projects-list"
                >
                  {shown.map((project) => (
                    <ChoiceField
                      key={project.id}
                      layout="row"
                      checked={chosen.has(project.id)}
                      disabled={saving}
                      onChange={(): void => toggle(project.id)}
                      data-testid={`organization-recommended-connector-projects-row-${project.id}`}
                      label={
                        <span className={`block truncate ${REPLAY_MASK_CLASS}`}>
                          {project.name}
                        </span>
                      }
                    />
                  ))}
                </ChoiceList>
              )}
              {emptyChosenSelection && (
                <p
                  className="text-xs text-pretty fg-secondary"
                  data-testid="organization-recommended-connector-projects-select-hint"
                >
                  {addingFresh
                    ? 'Choose at least one project.'
                    : 'Choose at least one project, or remove the recommendation.'}
                </p>
              )}
            </>
          )}
        </div>
        <Notice data-testid="organization-recommended-connector-projects-access">
          Members connect their own account and turn it on themselves. When on
          for every project, eligible existing and future projects, including
          private ones, inherit this default unless they exclude it. Private
          projects keep their own additions and exclusions.
        </Notice>
        {orgDefaultsAtLimit && (
          <Notice
            intent="attention"
            data-testid="organization-recommended-connector-projects-defaults-limit"
          >
            The organization already recommends{' '}
            {CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT} connectors for every
            project. Choose specific projects, or remove an organization
            recommendation first.
          </Notice>
        )}
        {tooManyChanges && (
          <Notice
            intent="attention"
            data-testid="organization-recommended-connector-projects-too-many"
          >
            You can change up to{' '}
            {RECOMMENDED_CONNECTOR_PROJECT_CHANGES_MAX.toLocaleString()}{' '}
            projects at a time. Change fewer, save, then change the rest.
          </Notice>
        )}
        <ErrorBanner
          errorSource="organization-recommended-connector-projects-save"
          testId="organization-recommended-connector-projects-error"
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
      testId="organization-recommended-connector-projects-loading"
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
