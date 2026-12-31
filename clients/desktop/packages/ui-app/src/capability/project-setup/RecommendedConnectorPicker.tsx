'use client';

import { useEffect, useRef, useState, type JSX } from 'react';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type {
  CapabilitySetupConnectorItem,
  CapabilitySetupRecommendedConnectorItem,
  CapabilitySetupRecommendedConnectorRef,
  RecommendedConnectorScope,
} from '@canopy/protocol/canopy-core';
import {
  Badge,
  Button,
  ChoiceField,
  ChoiceList,
  ErrorBanner,
  Picker,
  PickerOptionContent,
  PickerOptionLabel,
  PickerOptionDescription,
  PickerSearchList,
} from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_ROW_CLASS,
  SettingsCardSwitch,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import { settingsErrorFacts } from '../../settings/errors';
import { sharedConnectionStatus } from '../../settings/organization/settings/shared-connection-display';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { PROJECT_SETUP_SOURCE_LABEL } from './project-setup-model';
import type { RecommendedConnectorRow } from './recommended-connectors-model';

interface ConnectorAddPickerProps {
  readonly client: AccountOrganizationSettingsClient;
  readonly scope: RecommendedConnectorScope;
  readonly connections: readonly CapabilitySetupConnectorItem[];
  readonly canEditConnections: boolean;
  readonly canEditRecommendations: boolean;
  readonly excluded: readonly CapabilitySetupRecommendedConnectorRef[];
  readonly atLimit: boolean;
  readonly disabled: boolean;
  /** A save from this picker is in flight. */
  readonly busy?: boolean;
  /** Absent where connections are not added here. */
  readonly onAddConnection?: (item: CapabilitySetupConnectorItem) => void;
  readonly onAddRecommendation: (
    item: CapabilitySetupRecommendedConnectorItem,
  ) => void;
}

export function RecommendedConnectorPicker({
  client,
  scope,
  connections,
  canEditConnections,
  canEditRecommendations,
  excluded,
  atLimit,
  disabled,
  busy = false,
  onAddConnection,
  onAddRecommendation,
}: ConnectorAddPickerProps): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<'organization' | 'person'>(
    canEditConnections ? 'organization' : 'person',
  );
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
  const scopeKind = scope.kind;
  const scopeId =
    scope.kind === 'project' ? scope.projectId : scope.organizationId;

  useEffect(() => {
    if (!canEditRecommendations) return;
    const current = ++generation.current;
    let active = true;
    setLoading(true);
    setFailed(false);
    void (async (): Promise<void> => {
      try {
        const params = {
          query,
          ...(cursor === null ? {} : { cursor }),
          limit: 50,
        };
        const result =
          scopeKind === 'project'
            ? await client.read(
                'organization.projects.setup.recommendedConnectorCandidates',
                { projectId: scopeId, ...params },
              )
            : await client.read(
                'organization.settings.projectDefaults.recommendedConnectorCandidates',
                { organizationId: scopeId, ...params },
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
        setAvailability('available');
      } catch (error) {
        if (!active || current !== generation.current) return;
        const facts = settingsErrorFacts(error);
        if (
          facts.status === 404 ||
          facts.code === 'not_found' ||
          facts.code === 'unsupported_server' ||
          facts.serverCode === 'capability_unavailable'
        ) {
          setAvailability('unavailable');
          setChoice('organization');
        } else {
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
  }, [
    client,
    scopeKind,
    scopeId,
    canEditRecommendations,
    query,
    cursor,
    attempt,
    // Each opening reads the catalog again, so a retired server drops out.
    open,
  ]);

  const personal = canEditRecommendations && availability !== 'unavailable';
  if (!canEditConnections && !personal) return null;
  const personalSelected =
    personal && (!canEditConnections || choice === 'person');
  const noConnections = !canEditConnections || connections.length === 0;
  const nothingToAdd = noConnections && (!personal || atLimit);
  // No navigation from here: the panel opens in desktop project settings
  // too, where the organization's pages are elsewhere.
  const addNote = !personal
    ? connections.length === 0
      ? 'No other connections to add. Connect one in the organization’s Connectors settings.'
      : scopeKind === 'project'
        ? 'Add one of the organization’s connections for everyone in this project.'
        : 'Turn on one of the organization’s connections for every project.'
    : atLimit && noConnections
      ? 'You can recommend up to 10 connectors. Remove one to add another.'
      : canEditConnections
        ? 'Add one of the organization’s connections, or recommend a connector each person connects with their own account.'
        : 'Recommend a connector each person connects with their own account.';
  const excludedKeys = new Set(excluded.map((ref) => ref.serverKey));
  const offered = items.filter(
    (item) => item.available && !excludedKeys.has(item.ref.serverKey),
  );
  return (
    <div className={SETTINGS_CARD_ROW_CLASS}>
      <p
        className="text-xs text-pretty fg-secondary"
        data-testid="project-setup-add-connector-note"
      >
        {addNote}
      </p>
      <Button
        ref={anchorRef}
        variant="secondary"
        size="compact"
        disabled={disabled || nothingToAdd}
        aria-busy={busy}
        aria-expanded={open}
        onClick={() => {
          if (!open) setCursor(null);
          setOpen(!open);
        }}
        data-testid="project-setup-add-connector"
      >
        Add connector
      </Button>
      <Picker
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="bottom-right"
        role="dialog"
        aria-label="Add connector"
      >
        {canEditConnections && personal && (
          <div className="flex flex-col gap-1.5 px-2 pt-2">
            <p className="text-s font-medium fg-primary">Who connects?</p>
            <ChoiceList kind="radio" aria-label="Who connects?">
              {canEditConnections && (
                <ChoiceField
                  layout="row"
                  kind="radio"
                  label="The organization’s connection"
                  checked={!personalSelected}
                  onChange={() => setChoice('organization')}
                />
              )}
              {personal && (
                <ChoiceField
                  layout="row"
                  kind="radio"
                  label="Each person’s own account"
                  checked={personalSelected}
                  disabled={availability === 'loading'}
                  onChange={() => setChoice('person')}
                />
              )}
            </ChoiceList>
          </div>
        )}
        {personalSelected ? (
          <>
            <ErrorBanner
              errorSource="recommended-connector-candidates"
              error={
                failed ? "Couldn't load connectors. Try again." : undefined
              }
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
              listLabel="Recommended connectors"
              emptyLabel={
                atLimit
                  ? 'Remove a recommendation to add another.'
                  : 'No connectors match your search.'
              }
              loading={loading && cursor === null}
              loadingLabel="Loading connectors"
              listMaxHeight="md"
              isItemDisabled={() => disabled || atLimit || loading}
              onPick={(item) => {
                if (disabled || atLimit) return;
                setOpen(false);
                onAddRecommendation(item);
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
              >
                Load more
              </Button>
            )}
          </>
        ) : (
          <PickerSearchList
            items={connections}
            getKey={(item) => item.ref.id}
            getLabel={(item) => item.name}
            searchLabel="Search connectors"
            listLabel="Organization connections"
            emptyLabel="No other connections to add."
            listMaxHeight="md"
            isItemDisabled={() => disabled}
            optionTestId={(item) => `project-setup-add-option-${item.ref.id}`}
            onPick={(item) => {
              if (disabled) return;
              setOpen(false);
              onAddConnection?.(item);
            }}
            renderItem={(item) => (
              <PickerOptionContent>
                <PickerOptionLabel>
                  <span className={REPLAY_MASK_CLASS}>{item.name}</span>
                </PickerOptionLabel>
                {sharedConnectionStatus(item.status) !== undefined && (
                  <PickerOptionDescription>
                    {sharedConnectionStatus(item.status)?.label}
                  </PickerOptionDescription>
                )}
              </PickerOptionContent>
            )}
          />
        )}
      </Picker>
    </div>
  );
}

export function RecommendedConnectorRows({
  rows,
  canEdit,
  disabled,
  removedAtLimit = false,
  organizationDefaults = false,
  onChange,
}: {
  readonly rows: readonly RecommendedConnectorRow[];
  readonly canEdit: boolean;
  readonly disabled: boolean;
  readonly removedAtLimit?: boolean;
  readonly organizationDefaults?: boolean;
  readonly onChange: (row: RecommendedConnectorRow, on: boolean) => void;
}): JSX.Element {
  return (
    <>
      {rows.map((row) => (
        <div
          key={row.ref.serverKey}
          className={SETTINGS_CARD_ROW_CLASS}
          data-testid={`recommended-connector-${row.ref.serverKey}`}
        >
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-w-0 items-center gap-2">
              <p className="truncate text-s font-medium fg-primary">
                {row.name}
              </p>
              {!row.available && <Badge>Unavailable</Badge>}
            </div>
            <p className="text-xs text-pretty fg-secondary">
              {organizationDefaults
                ? 'Every project'
                : PROJECT_SETUP_SOURCE_LABEL[row.source]}{' '}
              · Each person connects
            </p>
            {row.source === 'organization' && row.on && removedAtLimit && (
              <p className="text-xs text-pretty fg-secondary">
                You can turn off up to 10 organization recommendations. Turn one
                back on first.
              </p>
            )}
          </div>
          {row.source === 'organization' && !organizationDefaults ? (
            <SettingsCardSwitch
              checked={row.on}
              disabled={disabled || !canEdit || (row.on && removedAtLimit)}
              label={`Recommend in this project: ${row.name}`}
              onChange={(on) => onChange(row, on)}
              dataTestId={`recommended-connector-toggle-${row.ref.serverKey}`}
            />
          ) : canEdit ? (
            <Button
              variant="secondary"
              size="compact"
              disabled={disabled}
              aria-label={`Remove ${row.name} recommendation`}
              onClick={() => onChange(row, false)}
            >
              Remove
            </Button>
          ) : null}
        </div>
      ))}
    </>
  );
}
