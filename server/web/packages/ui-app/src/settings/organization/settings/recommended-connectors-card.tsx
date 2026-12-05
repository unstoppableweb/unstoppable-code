'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  CapabilitySetupRecommendedConnectorItem,
  OrganizationRecommendedConnector,
} from '@canopy/protocol/canopy-core';
import {
  Badge,
  Button,
  EmptyStateRow,
  ErrorBanner,
  OverlayScrollArea,
  Picker,
  PickerOptionContent,
  PickerOptionLabel,
  PickerSearchList,
  Skeleton,
} from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_ROW_CLASS,
  SettingsCard,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { SettingsConfirmDialog, useSettingsClient } from '../../host';
import {
  settingsErrorFacts,
  useSettingsErrorCopy,
  useSettingsLoadFailure,
  type KnownSettingsError,
  type SettingsFailure,
} from '../../errors';
import { MaskedNameList } from './shared-connection-display';
import { RecommendedConnectorProjectsDialog } from './recommended-connector-projects-dialog';
import {
  loadAllOrganizationRecommendedConnectors,
  matchesRecommendedConnectorSearch,
  recommendedConnectorProjectsSummary,
  removeOrganizationRecommendedConnector,
  type RecommendedConnectorProjectsMode,
  type RecommendedConnectorProjectsSummary,
} from './recommended-connector-projects-model';

const ERROR_SCOPE = 'settings.organization.recommended-connectors';
const REMOVE_NAME_LIST_LIMIT = 3;

const REMOVE_KNOWN: readonly KnownSettingsError[] = [
  {
    status: 409,
    serverCode: 'core.catalog.recommendedConnectors.changed',
    copy: "Couldn't remove it. Someone else changed where it's recommended, and the latest affected projects are shown below. Confirm again to remove it.",
  },
];

function isUnavailableError(error: unknown): boolean {
  const facts = settingsErrorFacts(error);
  return (
    facts.status === 404 ||
    facts.code === 'not_found' ||
    facts.code === 'unsupported_server' ||
    facts.serverCode === 'capability_unavailable'
  );
}

export interface OrganizationRecommendedConnectorsCardProps {
  readonly organizationId: string;
  /**
   * When provided, renders these rows without calling the admin endpoint (used
   * for the read-only member view on Project defaults). When omitted, loads
   * `organization.settings.recommendedConnectors` independently with its own
   * loading, error, and retry states so the rest of the page stays usable.
   */
  readonly items?: readonly OrganizationRecommendedConnector[];
  readonly canEdit: boolean;
  /**
   * Whether per-project scope (projects & exclusions) is known for each row.
   * False for the read-only member view, which shows "Organization default."
   * instead of claiming every project without knowing exclusions.
   */
  readonly scopeKnown?: boolean;
  /** Optional page-level search query (e.g. Integrations' Search connectors). */
  readonly query?: string;
  /** Starting scope when adding a new recommendation. */
  readonly defaultAddMode?: RecommendedConnectorProjectsMode;
  /** Called after a dialog save or removal so the host page can sync if needed. */
  readonly onChanged?: () => void;
  /** Notifies the host page whenever self-loaded items change (e.g. for search counts). */
  readonly onItemsChange?: (
    items: readonly OrganizationRecommendedConnector[] | null,
  ) => void;
  /**
   * Optional fallback rendered when self-loading hits an unsupported/older
   * server (e.g. legacy org-wide controls on Project defaults).
   */
  readonly unavailableFallback?: ReactNode;
  readonly testId?: string;
}

/**
 * Organization-wide and per-project recommended connectors in one Settings
 * card. Owners and admins see every connector recommended across the
 * organization and its active, organization-visible projects, pre-select
 * projects when adding a new recommendation, and edit project scope in place.
 * Members on Project defaults see organization defaults read-only.
 */
export function OrganizationRecommendedConnectorsCard({
  organizationId,
  items: controlledItems,
  canEdit,
  scopeKnown = true,
  query = '',
  defaultAddMode = 'chosen',
  onChanged,
  onItemsChange,
  unavailableFallback,
  testId = 'organization-recommended-connectors',
}: OrganizationRecommendedConnectorsCardProps): ReactNode {
  const client = useSettingsClient();
  const loadFailure = useSettingsLoadFailure(ERROR_SCOPE);
  const errorCopy = useSettingsErrorCopy(ERROR_SCOPE);
  const selfManaged = controlledItems === undefined;

  const [loadedItems, setLoadedItems] = useState<
    readonly OrganizationRecommendedConnector[] | null
  >(null);
  const [unavailable, setUnavailable] = useState(false);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const generation = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
    };
  }, []);

  const [editing, setEditing] = useState<{
    readonly server: { readonly serverKey: string; readonly name: string };
    readonly existing: OrganizationRecommendedConnector | null;
  } | null>(null);
  const [removing, setRemoving] =
    useState<OrganizationRecommendedConnector | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<SettingsFailure | null>(null);

  const reloadSelf = useCallback((): void => {
    setLoadAttempt((attempt) => attempt + 1);
  }, []);

  const handleMutated = useCallback((): void => {
    if (selfManaged) reloadSelf();
    onChanged?.();
  }, [selfManaged, reloadSelf, onChanged]);

  const lastOrgId = useRef(organizationId);
  useEffect(() => {
    if (lastOrgId.current !== organizationId) {
      lastOrgId.current = organizationId;
      setLoadedItems(null);
      setUnavailable(false);
      setLoadError(null);
      setEditing(null);
      setRemoving(null);
      setActionError(null);
      onItemsChange?.(null);
    }
    if (!selfManaged) return;
    const current = ++generation.current;
    let active = true;
    void (async (): Promise<void> => {
      try {
        const loaded = await loadAllOrganizationRecommendedConnectors(
          client,
          organizationId,
        );
        if (!active || current !== generation.current) return;
        setUnavailable(false);
        setLoadError(null);
        setLoadedItems(loaded);
        onItemsChange?.(loaded);
      } catch (error) {
        if (!active || current !== generation.current) return;
        if (isUnavailableError(error)) {
          setUnavailable(true);
          setLoadError(null);
          setLoadedItems(null);
          onItemsChange?.(null);
          return;
        }
        setUnavailable(false);
        setLoadError(loadFailure(error));
      }
    })();
    return (): void => {
      active = false;
    };
  }, [
    selfManaged,
    client,
    organizationId,
    loadAttempt,
    loadFailure,
    onItemsChange,
  ]);

  const items = selfManaged ? loadedItems : controlledItems;

  // Keep an open removal confirmation synced with refreshed project scope so a
  // concurrent change (e.g. a newly inheriting project) updates the affected
  // list before the admin confirms again, or closes if already removed.
  useEffect(() => {
    if (removing === null || items === null) return;
    const latest =
      items.find((item) => item.serverKey === removing.serverKey) ?? null;
    if (latest === null) {
      setRemoving(null);
      setActionError(null);
    } else if (latest !== removing) {
      setRemoving(latest);
    }
  }, [items, removing]);

  if (selfManaged && unavailable) return unavailableFallback ?? null;

  const subtitle =
    !canEdit && !scopeKnown
      ? 'Each person connects their own account. These connectors are recommended by default across the organization.'
      : 'Each person connects their own account. Recommend a connector for every project or only the ones you choose.';

  if (selfManaged && items === null) {
    return (
      <SettingsCard
        title="Recommended connectors"
        subtitle={subtitle}
        testId={testId}
      >
        {loadError !== null ? (
          <div className="py-3">
            <ErrorBanner
              errorSource="organization-recommended-connectors-load"
              testId="organization-recommended-connectors-load-error"
              className=""
              error={loadError.copy}
              details={loadError.details}
              onRetry={() => {
                setLoadError(null);
                reloadSelf();
              }}
            />
          </div>
        ) : (
          <RecommendedConnectorsSkeleton />
        )}
      </SettingsCard>
    );
  }

  const currentItems = items ?? [];
  const visible = currentItems.filter((item) =>
    matchesRecommendedConnectorSearch(item, query),
  );

  const confirmRemove = (): void => {
    if (removing === null) return;
    const target = removing;
    setBusy(true);
    setActionError(null);
    void (async (): Promise<void> => {
      try {
        await removeOrganizationRecommendedConnector({
          client,
          organizationId,
          item: target,
        });
        setRemoving(null);
        handleMutated();
      } catch (error) {
        const failure = errorCopy.actionFailure(error, {
          action: `remove ${target.name} recommendation`,
          known: REMOVE_KNOWN,
        });
        if (selfManaged) {
          if (!mountedRef.current || lastOrgId.current !== organizationId)
            return;
          const current = ++generation.current;
          try {
            const refreshed = await loadAllOrganizationRecommendedConnectors(
              client,
              organizationId,
            );
            if (!mountedRef.current || current !== generation.current) return;
            setUnavailable(false);
            setLoadError(null);
            setLoadedItems(refreshed);
            onItemsChange?.(refreshed);
            const latest =
              refreshed.find((item) => item.serverKey === target.serverKey) ??
              null;
            if (latest === null) {
              setRemoving(null);
              setActionError(null);
            } else {
              setRemoving(latest);
              setActionError(failure);
            }
          } catch (refreshError) {
            if (!mountedRef.current || current !== generation.current) return;
            setActionError(failure);
            setLoadError(loadFailure(refreshError));
          }
          onChanged?.();
        } else {
          setActionError(failure);
          onChanged?.();
        }
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    })();
  };

  return (
    <>
      <SettingsCard
        title="Recommended connectors"
        subtitle={subtitle}
        testId={testId}
      >
        {selfManaged && loadError !== null && (
          <div className="py-2">
            <ErrorBanner
              errorSource="organization-recommended-connectors-load"
              testId="organization-recommended-connectors-load-error"
              className=""
              error={loadError.copy}
              details={loadError.details}
              onRetry={() => {
                setLoadError(null);
                reloadSelf();
              }}
            />
          </div>
        )}
        <ErrorBanner
          errorSource="organization-recommended-connectors-action"
          testId="organization-recommended-connectors-error"
          className=""
          error={removing === null ? actionError?.copy : undefined}
          details={removing === null ? actionError?.details : undefined}
        />
        {currentItems.length === 0 ? (
          <EmptyStateRow
            title="No connectors are recommended yet"
            testId="organization-recommended-connectors-empty"
          />
        ) : visible.length === 0 ? (
          <EmptyStateRow
            title="No recommended connectors match your search"
            testId="organization-recommended-connectors-no-results"
          />
        ) : (
          <OverlayScrollArea
            className="-mx-4 max-h-88"
            contentClassName="px-4"
            edgeFadeSize={24}
            viewportProps={{
              'data-testid': 'organization-recommended-connectors-list',
            }}
          >
            {visible.map((item) => (
              <RecommendedConnectorRowView
                key={item.serverKey}
                item={item}
                canEdit={canEdit}
                scopeKnown={scopeKnown}
                disabled={busy}
                onChooseProjects={() => {
                  setActionError(null);
                  setEditing({
                    server: { serverKey: item.serverKey, name: item.name },
                    existing: item,
                  });
                }}
                onRemove={() => {
                  setActionError(null);
                  setRemoving(item);
                }}
              />
            ))}
          </OverlayScrollArea>
        )}
        {canEdit && (
          <AddRecommendedConnectorRow
            organizationId={organizationId}
            excludedServerKeys={currentItems.map((item) => item.serverKey)}
            disabled={busy}
            onPick={(candidate) => {
              setActionError(null);
              setEditing({
                server: {
                  serverKey: candidate.ref.serverKey,
                  name: candidate.name,
                },
                existing: null,
              });
            }}
          />
        )}
      </SettingsCard>
      {editing !== null && (
        <RecommendedConnectorProjectsDialog
          organizationId={organizationId}
          server={editing.server}
          existing={editing.existing}
          defaultMode={defaultAddMode}
          onClose={() => setEditing(null)}
          onSaved={handleMutated}
        />
      )}
      {removing !== null && (
        <SettingsConfirmDialog
          title={`Remove ${removing.name} recommendation?`}
          message={<RemoveMessage item={removing} />}
          confirmLabel="Remove"
          busyLabel="Removing…"
          busy={busy}
          destructive
          onConfirm={confirmRemove}
          onCancel={() => {
            setRemoving(null);
            setActionError(null);
          }}
          errorMessage={actionError?.copy ?? null}
          errorSource="organization-recommended-connectors-remove"
          {...(actionError?.details === undefined
            ? {}
            : { errorDetails: actionError.details })}
          dataTestId="organization-recommended-connectors-confirm-remove"
        />
      )}
    </>
  );
}

function RecommendedConnectorsSkeleton(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading recommended connectors"
      testId="organization-recommended-connectors-loading"
      className="w-full"
    >
      <div className={SETTINGS_CARD_ROW_CLASS}>
        <div className="flex flex-col gap-1">
          <p className="text-s font-medium fg-primary">Sample connector</p>
          <p className="text-xs fg-secondary">
            Recommended for every project, including new ones.
          </p>
        </div>
      </div>
    </Skeleton>
  );
}

function RecommendedProjectsSummaryText({
  summary,
}: {
  readonly summary: RecommendedConnectorProjectsSummary;
}): JSX.Element {
  switch (summary.kind) {
    case 'default':
      return <>Organization default.</>;
    case 'every':
      return summary.excluded.length > 0 ? (
        <>
          Recommended for every project, except{' '}
          <MaskedNameList names={summary.excluded} />.
        </>
      ) : (
        <>Recommended for every project, including new ones.</>
      );
    case 'some':
      return summary.totalCount > summary.projects.length ? (
        <>Recommended in {summary.totalCount} projects.</>
      ) : (
        <>
          Recommended in <MaskedNameList names={summary.projects} />.
        </>
      );
    case 'none':
      return <>Not in any project yet.</>;
  }
}

function RecommendedConnectorRowView({
  item,
  canEdit,
  scopeKnown,
  disabled,
  onChooseProjects,
  onRemove,
}: {
  readonly item: OrganizationRecommendedConnector;
  readonly canEdit: boolean;
  readonly scopeKnown: boolean;
  readonly disabled: boolean;
  readonly onChooseProjects: () => void;
  readonly onRemove: () => void;
}): JSX.Element {
  const summary = recommendedConnectorProjectsSummary(item, scopeKnown);
  return (
    <div
      className={SETTINGS_CARD_ROW_CLASS}
      data-testid={`organization-recommended-connector-row-${item.serverKey}`}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <p className="truncate text-s font-medium fg-primary">{item.name}</p>
          {!item.available && <Badge>Unavailable</Badge>}
        </div>
        <p
          className="text-xs text-pretty fg-secondary"
          data-testid={`organization-recommended-connector-projects-${item.serverKey}`}
        >
          <RecommendedProjectsSummaryText summary={summary} />
        </p>
      </div>
      {canEdit && (
        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="compact"
            variant="secondary"
            disabled={disabled}
            onClick={onChooseProjects}
            data-testid={`organization-recommended-connector-choose-projects-${item.serverKey}`}
          >
            Choose projects
          </Button>
          <Button
            size="compact"
            variant="ghost-destructive"
            disabled={disabled}
            onClick={onRemove}
            data-testid={`organization-recommended-connector-remove-${item.serverKey}`}
          >
            Remove
          </Button>
        </div>
      )}
    </div>
  );
}

function AffectedProjectsScope({
  projects,
  totalCount,
}: {
  readonly projects: readonly { readonly id: string; readonly name: string }[];
  readonly totalCount: number;
}): JSX.Element {
  const countLabel = `${totalCount} ${totalCount === 1 ? 'project' : 'projects'}`;
  if (projects.length === 0) return <>{countLabel}</>;
  const shown =
    totalCount > projects.length || projects.length > REMOVE_NAME_LIST_LIMIT + 1
      ? projects.slice(0, REMOVE_NAME_LIST_LIMIT)
      : projects;
  const rest = Math.max(0, totalCount - shown.length);
  return (
    <>
      {countLabel} (
      {shown.map((entry, index) => (
        <span key={entry.id}>
          {index === 0
            ? ''
            : index === shown.length - 1 && rest === 0
              ? ' and '
              : ', '}
          <span className={REPLAY_MASK_CLASS}>{entry.name}</span>
        </span>
      ))}
      {rest > 0 && ` and ${rest} other ${rest === 1 ? 'project' : 'projects'}`})
    </>
  );
}

function RemoveMessage({
  item,
}: {
  readonly item: OrganizationRecommendedConnector;
}): JSX.Element {
  const totalCount = item.projectCount ?? item.projects.length;
  return (
    <p>
      {item.organizationDefault ? (
        totalCount > 0 ? (
          <>
            It stops being recommended as an organization default, including for
            new projects, and in{' '}
            <AffectedProjectsScope
              projects={item.projects}
              totalCount={totalCount}
            />
            . People who already connected it keep their connections.
          </>
        ) : (
          'It stops being recommended as an organization default, including for new projects (0 active projects affected). People who already connected it keep their connections.'
        )
      ) : totalCount > 0 ? (
        <>
          It stops being recommended in{' '}
          <AffectedProjectsScope
            projects={item.projects}
            totalCount={totalCount}
          />
          . People who already connected it keep their connections.
        </>
      ) : (
        'It stops being recommended. People who already connected it keep their connections.'
      )}
    </p>
  );
}

function AddRecommendedConnectorRow({
  organizationId,
  excludedServerKeys,
  disabled,
  onPick,
}: {
  readonly organizationId: string;
  readonly excludedServerKeys: readonly string[];
  readonly disabled: boolean;
  readonly onPick: (item: CapabilitySetupRecommendedConnectorItem) => void;
}): JSX.Element | null {
  const client = useSettingsClient();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [items, setItems] = useState<CapabilitySetupRecommendedConnectorItem[]>(
    [],
  );
  const [availability, setAvailability] = useState<
    'loading' | 'available' | 'unavailable'
  >('loading');
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const probedOrg = useRef<string | null>(null);

  useEffect(() => {
    if (!open && probedOrg.current === organizationId) return;
    const current = ++generation.current;
    let active = true;
    setLoading(true);
    setFailed(false);
    void (async (): Promise<void> => {
      try {
        const result = await client.read(
          'organization.settings.projectDefaults.recommendedConnectorCandidates',
          {
            organizationId,
            query,
            ...(cursor === null ? {} : { cursor }),
            limit: 50,
          },
        );
        if (!active || current !== generation.current) return;
        setItems((previous) =>
          Array.from(
            new Map(
              [...(cursor === null ? [] : previous), ...result.items].map(
                (item) => [item.ref.serverKey, item],
              ),
            ).values(),
          ),
        );
        setNextCursor(result.nextCursor);
        probedOrg.current = organizationId;
        setAvailability('available');
      } catch (error) {
        if (!active || current !== generation.current) return;
        if (isUnavailableError(error)) {
          probedOrg.current = organizationId;
          setAvailability('unavailable');
        } else {
          probedOrg.current = organizationId;
          setAvailability('available');
          setFailed(true);
        }
      } finally {
        if (active && current === generation.current) setLoading(false);
      }
    })();
    return (): void => {
      active = false;
    };
  }, [client, organizationId, query, cursor, attempt, open]);

  if (availability === 'unavailable') return null;

  const excluded = new Set(excludedServerKeys);
  const offered = items.filter(
    (item) => item.available && !excluded.has(item.ref.serverKey),
  );

  return (
    <div className={SETTINGS_CARD_ROW_CLASS}>
      <p
        className="text-xs text-pretty fg-secondary"
        data-testid="organization-recommended-connectors-add-note"
      >
        Pick a connector, then choose which projects see the recommendation.
      </p>
      <Button
        ref={anchorRef}
        variant="secondary"
        size="compact"
        disabled={disabled || availability === 'loading'}
        aria-expanded={open}
        onClick={() => {
          if (!open) {
            setQuery('');
            setCursor(null);
          }
          setOpen((current) => !current);
        }}
        data-testid="organization-recommended-connectors-add"
      >
        Recommend connector
      </Button>
      <Picker
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="bottom-right"
        role="dialog"
        aria-label="Recommend connector"
      >
        <ErrorBanner
          errorSource="organization-recommended-connector-candidates"
          error={failed ? "Couldn't load connectors. Try again." : undefined}
          onRetry={() => setAttempt((value) => value + 1)}
        />
        <PickerSearchList
          items={offered}
          getKey={(item) => item.ref.serverKey}
          getLabel={(item) => item.name}
          query={query}
          onQueryChange={(value) => {
            ++generation.current;
            setQuery(value);
            setCursor(null);
            setNextCursor(null);
            setItems([]);
          }}
          filter={() => true}
          searchLabel="Search connectors"
          listLabel="Recommend connector"
          emptyLabel="No connectors match your search."
          loading={loading && cursor === null}
          loadingLabel="Loading connectors"
          listMaxHeight="md"
          optionTestId={(item) =>
            `organization-recommended-connector-option-${item.ref.serverKey}`
          }
          isItemDisabled={() => disabled || loading}
          onPick={(item) => {
            if (disabled) return;
            setOpen(false);
            onPick(item);
          }}
          renderItem={(item) => (
            <PickerOptionContent>
              <PickerOptionLabel>{item.name}</PickerOptionLabel>
            </PickerOptionContent>
          )}
        />
        {nextCursor !== null && (
          <Button
            variant="secondary"
            size="compact"
            disabled={loading}
            onClick={() => setCursor(nextCursor)}
            data-testid="organization-recommended-connectors-more"
          >
            Load more
          </Button>
        )}
      </Picker>
    </div>
  );
}
