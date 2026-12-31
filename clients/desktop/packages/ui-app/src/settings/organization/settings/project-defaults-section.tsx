'use client';

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import {
  Badge,
  DelayedLoadingPlaceholder,
  EmptyState,
  EmptyStateRow,
  ErrorBanner,
  Notice,
  PageSearchField,
  PageSearchRow,
  SearchEmptyState,
} from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_ROW_CLASS,
  SettingsCard,
  SettingsCardSwitch,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import {
  RecommendedConnectorPicker,
  RecommendedConnectorRows,
} from '../../../capability/project-setup/RecommendedConnectorPicker';
import {
  organizationRecommendationsWith,
  organizationRecommendationRows,
  recommendationListFull,
} from '../../../capability/project-setup/recommended-connectors-model';
import type { OrganizationDetail } from '@canopy/protocol/settings/organization';
import { canEditOrg } from '@canopy/protocol/settings/organization-permissions';
import {
  CAPABILITY_SETUP_INVALID_ITEM_CODE,
  CAPABILITY_SETUP_REVISION_CONFLICT_CODE,
} from '@canopy/protocol/settings/operations-organization';
import { useSettingsClient } from '../../host';
import {
  SuggestedBotsCard,
  suggestedBotRows,
  suggestedBotsWith,
} from './suggested-bots-card';
import {
  findKnownSettingsError,
  useSettingsErrorCopy,
  useSettingsLoadFailure,
  type KnownSettingsError,
  type SettingsFailure,
} from '../../errors';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import type {
  CapabilitySetupConnectorRef,
  CapabilitySetupItemRef,
  CapabilitySetupRecommendedConnectorItem,
  CapabilitySetupRecommendedConnectorRef,
  CapabilitySetupSuggestedBotRef,
  OrganizationRecommendedConnector,
} from '@canopy/protocol/canopy-core';
import {
  availableDefaultRefs,
  defaultConnectorsWith,
  matchesProjectDefaultSearch,
  projectDefaultConnectorRows,
  projectDefaultRows,
  projectDefaultsWith,
  type ProjectDefaultConnectorRow,
  type ProjectDefaultRow,
  type ProjectDefaultsState,
} from './project-defaults-model';
import { OrganizationRecommendedConnectorsCard } from './recommended-connectors-card';
import {
  PROJECT_DEFAULT_CONNECTORS_EMPTY,
  PROJECT_DEFAULT_CONNECTORS_SUBTITLE,
  PROJECT_DEFAULT_CONNECTORS_TITLE,
  PROJECT_DEFAULTS_READ_ONLY_NOTE,
  ProjectDefaultsCard,
  ProjectDefaultsSkeleton,
  projectDefaultKinds,
  ScrollableProjectDefaultsCard,
} from './project-defaults-skeleton';

const PROJECT_DEFAULTS_ERROR_SCOPE = 'settings.organization.project-defaults';

/** A server that predates the page (desktop against an older web). */
const LOAD_KNOWN: readonly KnownSettingsError[] = [
  {
    code: 'unsupported_server',
    copy: "Project defaults aren't available yet.",
  },
];

/**
 * A refused save the page answers by reading the defaults again: they
 * changed since this page read them, or an item stopped being the
 * organization's. Both say what is shown now, since the reload replaces it.
 */
const SAVE_KNOWN: readonly KnownSettingsError[] = [
  {
    status: 409,
    serverCode: CAPABILITY_SETUP_REVISION_CONFLICT_CODE,
    copy: "Couldn't update project defaults. Someone else changed them, and the latest are shown here.",
  },
  {
    status: 400,
    serverCode: CAPABILITY_SETUP_INVALID_ITEM_CODE,
    copy: "Couldn't update project defaults. An item is no longer shared with this organization, and the latest are shown here.",
  },
];

interface ProjectDefaultsSectionProps {
  detail: OrganizationDetail;
  /**
   * The organization's Agents (CAN-6237, phase 10a) and pipelines (phase
   * 10b) can be defaults while organization projects are on, the switch
   * that keeps a desktop's organization resources to the organization's
   * workspaces. Off, the page lists neither, and saves keep their defaults
   * as stored.
   */
  agentsAndPipelinesEnabled?: boolean;
}

function readOnlyRecommendationsFromDefaults(
  items: readonly CapabilitySetupRecommendedConnectorItem[],
): OrganizationRecommendedConnector[] {
  return items.map((item) => ({
    ref: item.ref,
    serverKey: item.ref.serverKey,
    name: item.name,
    logoUrl: item.logoUrl,
    desktopOnly: item.desktopOnly,
    available: item.available,
    organizationDefault: true,
    projects: [],
    excludedProjects: [],
  }));
}

/**
 * The organization's project defaults (CAN-6237, spec FR-4.2): the skills
 * and plugins the organization owns, each with a switch that makes it a
 * default for every project in the organization, new ones included. Owners
 * and admins change them; members read them. The server decides `canEdit`
 * and re-checks every save. A page search row narrows every card at once by
 * name, description or sharer, as the organization's other searched lists do.
 */
export function ProjectDefaultsSection({
  detail,
  agentsAndPipelinesEnabled = false,
}: ProjectDefaultsSectionProps): JSX.Element {
  const client = useSettingsClient();
  const orgId = detail.id;
  const loadFailure = useSettingsLoadFailure(PROJECT_DEFAULTS_ERROR_SCOPE);
  const errorCopy = useSettingsErrorCopy(PROJECT_DEFAULTS_ERROR_SCOPE);
  const [state, setState] = useState<ProjectDefaultsState | null>(null);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [saveError, setSaveError] = useState<SettingsFailure | null>(null);
  /** The row being saved and the value it was switched to. */
  const [pending, setPending] = useState<{
    readonly key: string;
    readonly on: boolean;
  } | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  /**
   * Set when a save found the shown defaults out of date: the switches stay
   * off until a read replaces them, so no save goes out at the old revision.
   */
  const [stale, setStale] = useState(false);
  const [query, setQuery] = useState('');
  // A read started for an older attempt or organization never lands.
  const generation = useRef(0);

  const reload = useCallback((): void => {
    setLoadAttempt((attempt) => attempt + 1);
  }, []);

  useEffect(() => {
    const current = ++generation.current;
    let active = true;
    void (async (): Promise<void> => {
      try {
        const result = await client.read(
          'organization.settings.projectDefaults',
          {
            organizationId: orgId,
          },
        );
        if (!active || current !== generation.current) return;
        setState({
          revision: result.revision,
          items: result.items,
          candidates: result.candidates,
          canEdit: result.canEdit,
          connectors: result.connectors ?? null,
          recommendedConnectors: result.recommendedConnectors,
          suggestedBots: result.suggestedBots,
        });
        setLoadError(null);
        setStale(false);
      } catch (error) {
        if (!active || current !== generation.current) return;
        setLoadError(loadFailure(error, LOAD_KNOWN));
      }
    })();
    return (): void => {
      active = false;
    };
  }, [client, orgId, loadFailure, loadAttempt]);

  /**
   * Saves one switch: the items to store, and the default connections when
   * a connection's switch changed (left out otherwise, which keeps them).
   */
  const save = async (
    key: string,
    on: boolean,
    write: {
      readonly items: CapabilitySetupItemRef[];
      readonly connectors?: CapabilitySetupConnectorRef[];
      readonly recommendedConnectors?: CapabilitySetupRecommendedConnectorRef[];
      readonly suggestedBots?: CapabilitySetupSuggestedBotRef[];
    },
  ): Promise<void> => {
    if (state === null || pending !== null || stale || !state.canEdit) return;
    setPending({ key, on });
    setSaveError(null);
    const readAt = ++generation.current;
    try {
      const saved = await client.write(
        'organization.settings.projectDefaults.update',
        {
          organizationId: orgId,
          expectedRevision: state.revision,
          ...write,
          idempotencyKey: crypto.randomUUID(),
        },
      );
      if (readAt === generation.current) {
        setState((previous) =>
          previous === null
            ? previous
            : {
                ...previous,
                revision: saved.revision,
                recommendedConnectors:
                  saved.recommendedConnectors ?? previous.recommendedConnectors,
                suggestedBots:
                  previous.suggestedBots === undefined || !saved.suggestedBots
                    ? previous.suggestedBots
                    : {
                        ...previous.suggestedBots,
                        items: saved.suggestedBots.items,
                      },
                items: saved.items,
                connectors:
                  previous.connectors === null || !saved.connectors
                    ? previous.connectors
                    : { ...previous.connectors, items: saved.connectors.items },
              },
        );
        // Refresh candidates and attribution from the read endpoint after a
        // successful save; update outcomes intentionally omit attribution.
        reload();
      }
    } catch (error) {
      setSaveError(
        errorCopy.actionFailure(error, {
          action: 'update project defaults',
          known: SAVE_KNOWN,
        }),
      );
      if (findKnownSettingsError(error, SAVE_KNOWN) !== undefined) {
        setStale(true);
        reload();
      }
    } finally {
      setPending(null);
    }
  };

  const toggle = (row: ProjectDefaultRow, on: boolean): Promise<void> =>
    state === null
      ? Promise.resolve()
      : save(row.key, on, {
          items: projectDefaultsWith(state.items, row.ref, on),
        });

  const toggleConnector = (
    row: ProjectDefaultConnectorRow,
    on: boolean,
  ): Promise<void> =>
    state === null || state.connectors === null
      ? Promise.resolve()
      : save(row.key, on, {
          items: availableDefaultRefs(state.items),
          connectors: defaultConnectorsWith(
            state.connectors.items,
            row.ref,
            on,
          ),
        });

  if (state === null) {
    if (loadError !== null)
      return (
        <ErrorBanner
          errorSource="organization-project-defaults-load"
          testId="organization-project-defaults-load-error"
          className=""
          error={loadError.copy}
          details={loadError.details}
          onRetry={() => {
            setLoadError(null);
            reload();
          }}
        />
      );
    return (
      <DelayedLoadingPlaceholder>
        <ProjectDefaultsSkeleton
          agentsAndPipelinesEnabled={agentsAndPipelinesEnabled}
          // The server decides `canEdit`; until it answers, the role says.
          canEdit={canEditOrg(detail.viewerRole)}
        />
      </DelayedLoadingPlaceholder>
    );
  }

  const kinds = projectDefaultKinds(agentsAndPipelinesEnabled);
  const rowsByKind = kinds.map(
    (kind) => [kind, projectDefaultRows(state, kind)] as const,
  );
  const total = rowsByKind.reduce((sum, [, rows]) => sum + rows.length, 0);
  // While searching, a card keeps only its matching rows, and a card with
  // none is left out rather than saying it has nothing shared. With nothing
  // shared the search field is off, so a query kept from before a reload
  // applies to nothing and every empty card stays.
  const searching = total > 0 && query.trim() !== '';
  const matchedByKind = rowsByKind
    .map(
      ([kind, rows]) =>
        [
          kind,
          rows.filter((row) => matchesProjectDefaultSearch(row, query)),
        ] as const,
    )
    .filter(([, rows]) => !searching || rows.length > 0);
  const matchCount = matchedByKind.reduce(
    (sum, [, rows]) => sum + rows.length,
    0,
  );
  const busy = pending !== null || !state.canEdit || stale;
  const shown = (row: ProjectDefaultRow): ProjectDefaultRow =>
    pending?.key === row.key ? { ...row, isDefault: pending.on } : row;
  const cards = (
    <div className="flex flex-col gap-10">
      {matchedByKind.map(([kind, rows]) => (
        <ProjectDefaultsCard
          key={kind}
          kind={kind}
          rows={rows.map(shown)}
          disabled={busy}
          pendingKey={pending?.key ?? null}
          onToggle={(row, on) => void toggle(row, on)}
        />
      ))}
    </div>
  );

  const showRecommendedCard = state.recommendedConnectors !== undefined;
  const readOnlyRecommendations =
    state.recommendedConnectors === undefined
      ? []
      : readOnlyRecommendationsFromDefaults(state.recommendedConnectors.items);

  return (
    <div
      className="flex flex-col gap-10"
      data-testid="organization-project-defaults"
    >
      {!state.canEdit && (
        <Notice data-testid="organization-project-defaults-read-only">
          {PROJECT_DEFAULTS_READ_ONLY_NOTE}
        </Notice>
      )}
      {/* A reload that failed after a save conflict: the list shown is out of
          date, and stays read-only until a retry reads it again. */}
      {stale && loadError !== null && (
        <ErrorBanner
          errorSource="organization-project-defaults-load"
          testId="organization-project-defaults-load-error"
          className=""
          error={loadError.copy}
          details={loadError.details}
          onRetry={() => {
            setLoadError(null);
            reload();
          }}
        />
      )}
      <ErrorBanner
        errorSource="organization-project-defaults-save"
        testId="organization-project-defaults-error"
        className=""
        error={saveError?.copy}
        details={saveError?.details}
      />
      {/* With nothing shared, the page is only empty when it has no
          connectors either. Beside the Connectors card, each card keeps its
          place with an empty row, as it looks once something is shared. The
          search row keeps its place too, switched off, so the page matches
          its loading state (`ProjectDefaultsSkeleton`) and nothing moves. */}
      {total === 0 && state.connectors === null && !showRecommendedCard ? (
        agentsAndPipelinesEnabled ? (
          <EmptyState
            testId="organization-project-defaults-empty"
            title="No skills, plugins, model presets or workflows are shared with this organization yet"
            subtitle="Share one with this organization to make it a default for every project."
          />
        ) : (
          <EmptyState
            testId="organization-project-defaults-empty"
            title="No skills or plugins are shared with this organization yet"
            subtitle="Share a skill or plugin with this organization to make it a default for every project."
          />
        )
      ) : (
        <div className="flex flex-col gap-4">
          <PageSearchRow>
            <PageSearchField
              aria-label="Search project defaults"
              placeholder="Search project defaults"
              data-testid="organization-project-defaults-search"
              clearTestId="organization-project-defaults-search-clear"
              value={total === 0 ? '' : query}
              onValueChange={setQuery}
              disabled={total === 0}
              count={searching ? `${matchCount} of ${total}` : undefined}
            />
          </PageSearchRow>
          {matchedByKind.length === 0 ? (
            <SearchEmptyState
              testId="organization-project-defaults-no-results"
              title="Nothing matches your search."
              actionLabel="Clear search"
              onAction={() => setQuery('')}
              actionTestId="organization-project-defaults-clear-search"
            />
          ) : (
            cards
          )}
        </div>
      )}
      {state.connectors !== null && (
        <ProjectDefaultConnectorsCard
          rows={projectDefaultConnectorRows(state.connectors).map((row) =>
            pending?.key === row.key ? { ...row, isDefault: pending.on } : row,
          )}
          disabled={busy}
          pendingKey={pending?.key ?? null}
          onToggle={(row, on) => void toggleConnector(row, on)}
        />
      )}
      {state.canEdit && state.suggestedBots !== undefined && (
        <SuggestedBotsCard
          organizationName={detail.name}
          rows={suggestedBotRows(state.suggestedBots).map((row) =>
            pending?.key === row.key ? { ...row, suggested: pending.on } : row,
          )}
          disabled={busy}
          pendingKey={pending?.key ?? null}
          onToggle={(row, on) =>
            void save(row.key, on, {
              items: availableDefaultRefs(state.items),
              suggestedBots: suggestedBotsWith(
                state.suggestedBots?.items ?? [],
                row.ref,
                on,
              ),
            })
          }
        />
      )}
      {showRecommendedCard &&
        state.recommendedConnectors !== undefined &&
        (state.canEdit ? (
          <OrganizationRecommendedConnectorsCard
            organizationId={orgId}
            canEdit={!stale}
            defaultAddMode="every"
            onChanged={reload}
            unavailableFallback={
              <SettingsCard
                title="Recommended connectors"
                subtitle="Each person connects their own account. A connector added here is recommended for every project, including new ones."
                testId="organization-project-defaults-recommended-fallback"
              >
                <RecommendedConnectorRows
                  rows={organizationRecommendationRows(
                    state.recommendedConnectors.items,
                  )}
                  organizationDefaults
                  canEdit={state.canEdit}
                  disabled={busy}
                  onChange={(row, on) =>
                    void save(`recommended:${row.ref.serverKey}`, on, {
                      items: availableDefaultRefs(state.items),
                      recommendedConnectors: organizationRecommendationsWith(
                        state.recommendedConnectors?.items ?? [],
                        row.ref,
                        on,
                      ),
                    })
                  }
                />
                <RecommendedConnectorPicker
                  key={orgId}
                  client={client}
                  scope={{ kind: 'organization', organizationId: orgId }}
                  connections={[]}
                  canEditConnections={false}
                  canEditRecommendations={state.canEdit}
                  excluded={state.recommendedConnectors.items.map(
                    (item) => item.ref,
                  )}
                  atLimit={recommendationListFull(
                    state.recommendedConnectors.items.map((item) => item.ref),
                  )}
                  disabled={busy}
                  onAddRecommendation={(item) =>
                    void save(`recommended:${item.ref.serverKey}`, true, {
                      items: availableDefaultRefs(state.items),
                      recommendedConnectors: organizationRecommendationsWith(
                        state.recommendedConnectors?.items ?? [],
                        item.ref,
                        true,
                      ),
                    })
                  }
                />
              </SettingsCard>
            }
          />
        ) : (
          <OrganizationRecommendedConnectorsCard
            organizationId={orgId}
            items={readOnlyRecommendations}
            canEdit={false}
            scopeKnown={false}
          />
        ))}
    </div>
  );
}

/**
 * The organization's shared connections (CAN-6246): a connection that is on
 * is a default for every project, so people on each project can use it.
 */
function ProjectDefaultConnectorsCard({
  rows,
  disabled,
  pendingKey,
  onToggle,
}: {
  rows: readonly ProjectDefaultConnectorRow[];
  disabled: boolean;
  pendingKey: string | null;
  onToggle: (row: ProjectDefaultConnectorRow, on: boolean) => void;
}): JSX.Element {
  return (
    <ScrollableProjectDefaultsCard
      title={PROJECT_DEFAULT_CONNECTORS_TITLE}
      subtitle={PROJECT_DEFAULT_CONNECTORS_SUBTITLE}
      testId="organization-project-defaults-connectors"
    >
      {rows.length === 0 ? (
        <EmptyStateRow
          title={PROJECT_DEFAULT_CONNECTORS_EMPTY}
          testId="organization-project-defaults-connectors-empty"
        />
      ) : (
        rows.map((row) => (
          <div
            key={row.key}
            className={SETTINGS_CARD_ROW_CLASS}
            data-testid={`organization-project-default-row-${row.key}`}
          >
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex min-w-0 items-center gap-2">
                <p
                  className={`truncate text-s font-medium fg-primary ${REPLAY_MASK_CLASS}`}
                >
                  {row.name}
                </p>
                {/* Who the service sees acting. A person is the usual case, so
                    only a bot is marked. */}
                {row.available && row.identityKind === 'bot' && (
                  <Badge>Bot</Badge>
                )}
                {!row.available && <Badge>Unavailable</Badge>}
                {row.needsSignIn && <Badge tone="warning">Needs login</Badge>}
              </div>
              {!row.available ? (
                <p className="text-xs text-pretty fg-secondary">
                  It was deleted from the organization.
                </p>
              ) : row.connectedBy !== null ? (
                <p
                  className="text-xs text-pretty fg-tertiary"
                  data-testid={`organization-project-default-connected-by-${row.key}`}
                >
                  Connected by{' '}
                  <span className={REPLAY_BLOCK_CLASS}>{row.connectedBy}</span>
                </p>
              ) : null}
            </div>
            <SettingsCardSwitch
              checked={row.isDefault}
              disabled={disabled || (!row.available && !row.isDefault)}
              busy={pendingKey === row.key}
              label={`Default for every project: ${row.name}`}
              onChange={(on) => onToggle(row, on)}
              dataTestId={`organization-project-default-toggle-${row.key}`}
            />
          </div>
        ))
      )}
    </ScrollableProjectDefaultsCard>
  );
}
