import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import type { JSX } from 'react';
import { ChoiceField } from '../primitives/Choice';
import { ChoiceList } from '../primitives/ChoiceList';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { SegmentedControl } from '../primitives/SegmentedControl';
import { SettingsSelect } from '../primitives/SettingsSelect';
import { SettingsRowsRow } from './settings/SettingsRows';

/**
 * Who the setting is about. With Bots on it covers every Bot (BOTS-26), so
 * it reads "Allow project agents to message Bots"; off, it is the
 * Orchestrator's setting exactly as before.
 */
export type AppAdvisorProjectAgentAccessSubject = 'orchestrator' | 'bots';

interface AccessCopy {
  readonly label: string;
  readonly blockDescription: string;
  readonly rowsLabel: string;
  readonly rowsDescription: string;
  readonly ownersDescription: string;
  readonly noOwners: string;
  readonly modes: Record<AppAdvisorProjectAgentAccessControlMode, string>;
}

const ACCESS_COPY: Record<AppAdvisorProjectAgentAccessSubject, AccessCopy> = {
  orchestrator: {
    label: `Allow project agents to use ${ORCHESTRATOR_LABEL} chats and create automations`,
    blockDescription: `Controls whether code and cowork agents can use ${ORCHESTRATOR_LABEL} tools and create automations that prompt ${ORCHESTRATOR_LABEL}.`,
    rowsLabel: `${ORCHESTRATOR_LABEL} access`,
    rowsDescription: `Whether code and cowork agents may message ${ORCHESTRATOR_LABEL} and create automations.`,
    ownersDescription: `Agents in projects these owners own may use ${ORCHESTRATOR_LABEL}.`,
    noOwners: `No owners selected, so no project agents can use ${ORCHESTRATOR_LABEL}.`,
    modes: {
      enabled: `Code and cowork agents can message, read, and watch ${ORCHESTRATOR_LABEL} chats, and can create automations that prompt ${ORCHESTRATOR_LABEL}.`,
      'selected-owners': `Only agents in projects owned by the selected owners (Personal or an organization) can message, read, and watch ${ORCHESTRATOR_LABEL} chats or create ${ORCHESTRATOR_LABEL} automations.`,
      disabled: `Code and cowork agents can't message, read, or watch ${ORCHESTRATOR_LABEL} chats, or create automations that prompt ${ORCHESTRATOR_LABEL}. Automations that already exist keep running.`,
    },
  },
  bots: {
    label: 'Allow project agents to message Bots',
    blockDescription:
      'Controls whether code and cowork agents can use Bot tools and create automations that prompt a Bot. It applies to every Bot.',
    rowsLabel: 'Bots access',
    rowsDescription:
      'Whether code and cowork agents may message Bots and create automations.',
    ownersDescription: 'Agents in projects these owners own may use Bots.',
    noOwners: 'No owners selected, so no project agents can use Bots.',
    modes: {
      enabled:
        'Code and cowork agents can message, read, and watch Bot chats, and can create automations that prompt a Bot.',
      'selected-owners':
        'Only agents in projects owned by the selected owners (Personal or an organization) can message, read, and watch Bot chats or create Bot automations.',
      disabled:
        "Code and cowork agents can't message, read, or watch Bot chats, or create automations that prompt a Bot. Automations that already exist keep running.",
    },
  },
};

export type AppAdvisorProjectAgentAccessOwner =
  | { kind: 'personal' }
  | { kind: 'organization'; organizationId: string };

export type AppAdvisorProjectAgentAccessControlMode =
  | 'enabled'
  | 'selected-owners'
  | 'disabled';

export interface AppAdvisorProjectAgentAccessValue {
  mode: AppAdvisorProjectAgentAccessControlMode;
  selectedOwners: AppAdvisorProjectAgentAccessOwner[];
}

export interface AppAdvisorProjectAgentAccessOwnerOption {
  readonly owner: AppAdvisorProjectAgentAccessOwner;
  readonly label: string;
  readonly unavailable?: boolean;
}

export interface AppAdvisorProjectAgentAccessControlProps {
  readonly value: AppAdvisorProjectAgentAccessValue;
  /** Host-ordered: Personal first, then organizations by name. Render in the given order; never re-sort. */
  readonly ownerOptions: readonly AppAdvisorProjectAgentAccessOwnerOption[];
  /** Always receives the complete next object (mode + selectedOwners). */
  readonly onChange: (next: AppAdvisorProjectAgentAccessValue) => void;
  readonly disabled?: boolean;
  readonly saving?: boolean;
  readonly testIdPrefix?: string;
  /**
   * `block` (the default) is the labelled block with a segmented choice and
   * an explanation, for a dialog. `settings-rows` is two Settings rows for a
   * settings group: "Orchestrator access" with a dropdown, then, while
   * "Select owners" is chosen, the owners to pick from.
   */
  readonly layout?: 'block' | 'settings-rows';
  /** `bots` while Bots is on; the Orchestrator's wording otherwise. */
  readonly subject?: AppAdvisorProjectAgentAccessSubject;
}

const MODE_OPTIONS: readonly {
  readonly value: AppAdvisorProjectAgentAccessControlMode;
  readonly label: string;
}[] = [
  { value: 'enabled', label: 'Enabled' },
  { value: 'selected-owners', label: 'Select owners' },
  { value: 'disabled', label: 'Disabled' },
];

function isAccessMode(
  value: string,
): value is AppAdvisorProjectAgentAccessControlMode {
  return MODE_OPTIONS.some((option) => option.value === value);
}

interface OwnerRow {
  readonly owner: AppAdvisorProjectAgentAccessOwner;
  readonly label: string;
  readonly unavailable: boolean;
  readonly staleOrganizationId: string | null;
}

function ownerKey(owner: AppAdvisorProjectAgentAccessOwner): string {
  return owner.kind === 'personal'
    ? 'personal'
    : `organization:${owner.organizationId}`;
}

function ownersMatch(
  left: AppAdvisorProjectAgentAccessOwner,
  right: AppAdvisorProjectAgentAccessOwner,
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'personal') return true;
  return (
    right.kind === 'organization' &&
    left.organizationId === right.organizationId
  );
}

function ownerTestId(
  testIdPrefix: string,
  owner: AppAdvisorProjectAgentAccessOwner,
): string {
  return owner.kind === 'personal'
    ? `${testIdPrefix}-owner-personal`
    : `${testIdPrefix}-owner-organization-${owner.organizationId}`;
}

/** Pure shared control for the saved project-agent access preference. */
export function AppAdvisorProjectAgentAccessControl({
  value,
  ownerOptions,
  onChange,
  disabled = false,
  saving = false,
  testIdPrefix = 'app-advisor-project-agent-access',
  layout = 'block',
  subject = 'orchestrator',
}: AppAdvisorProjectAgentAccessControlProps): JSX.Element {
  const copy = ACCESS_COPY[subject];
  const optionOwnerKeys = new Set(
    ownerOptions.map(({ owner }) => ownerKey(owner)),
  );
  const selectedOwnersWithoutOptions = value.selectedOwners.filter(
    (owner, index, selectedOwners) =>
      !optionOwnerKeys.has(ownerKey(owner)) &&
      selectedOwners.findIndex((candidate) => ownersMatch(candidate, owner)) ===
        index,
  );

  const ownerRows: OwnerRow[] = [
    ...ownerOptions.map(
      (option): OwnerRow => ({
        owner: option.owner,
        label: option.label,
        unavailable: option.unavailable === true,
        staleOrganizationId: null,
      }),
    ),
    ...selectedOwnersWithoutOptions.map(
      (owner): OwnerRow =>
        owner.kind === 'personal'
          ? {
              owner,
              label: 'Personal',
              unavailable: false,
              staleOrganizationId: null,
            }
          : {
              owner,
              label: 'Unavailable organization',
              unavailable: true,
              staleOrganizationId: owner.organizationId,
            },
    ),
  ];

  const handleModeChange = (
    mode: AppAdvisorProjectAgentAccessControlMode,
  ): void => {
    if (mode === value.mode) return;
    onChange({ mode, selectedOwners: [...value.selectedOwners] });
  };

  const handleOwnerToggle = (
    owner: AppAdvisorProjectAgentAccessOwner,
    unavailable: boolean,
    selected: boolean,
  ): void => {
    if (disabled || saving || (unavailable && !selected)) return;
    const selectedOwners = selected
      ? value.selectedOwners.filter(
          (selectedOwner) => !ownersMatch(selectedOwner, owner),
        )
      : [...value.selectedOwners, owner];
    onChange({ mode: 'selected-owners', selectedOwners });
  };

  const ownersList = (
    <>
      <ChoiceList
        aria-label="Owners"
        data-testid={`${testIdPrefix}-owner-list`}
      >
        {ownerRows.map((row, index) => {
          const selected = value.selectedOwners.some((owner) =>
            ownersMatch(owner, row.owner),
          );
          return (
            <ChoiceField
              key={`${ownerKey(row.owner)}-${index}`}
              layout="row"
              checked={selected}
              aria-disabled={row.unavailable && !selected ? 'true' : undefined}
              data-testid={ownerTestId(testIdPrefix, row.owner)}
              data-unavailable={row.unavailable ? 'true' : undefined}
              disabled={disabled || saving}
              onChange={(): void =>
                handleOwnerToggle(row.owner, row.unavailable, selected)
              }
              label={
                row.staleOrganizationId !== null ? (
                  <>
                    <span className="block truncate font-medium">
                      {row.label}
                    </span>
                    <span className="block truncate font-mono text-xs fg-secondary">
                      {row.staleOrganizationId}
                    </span>
                  </>
                ) : (
                  <span
                    className={`block truncate font-medium ${
                      row.owner.kind === 'organization' ? REPLAY_MASK_CLASS : ''
                    }`}
                  >
                    {row.label}
                    {row.unavailable ? ' (unavailable)' : ''}
                  </span>
                )
              }
            />
          );
        })}
      </ChoiceList>
      {value.selectedOwners.length === 0 ? (
        <div
          className="text-xs fg-secondary"
          data-testid={`${testIdPrefix}-no-owners`}
        >
          {copy.noOwners}
        </div>
      ) : null}
    </>
  );

  if (layout === 'settings-rows') {
    return (
      <>
        <SettingsRowsRow
          label={copy.rowsLabel}
          description={copy.rowsDescription}
          dataTestId={testIdPrefix}
          control={
            <SettingsSelect<AppAdvisorProjectAgentAccessControlMode>
              aria-label={copy.rowsLabel}
              data-testid={`${testIdPrefix}-mode`}
              options={MODE_OPTIONS.map((option) => ({
                value: option.value,
                label: option.label,
                testId: `${testIdPrefix}-mode-${option.value}`,
              }))}
              value={value.mode}
              disabled={disabled}
              busy={saving}
              onValueChange={(next): void => {
                if (isAccessMode(next)) handleModeChange(next);
              }}
            />
          }
        />
        {value.mode === 'selected-owners' ? (
          <SettingsRowsRow
            label="Owners"
            description={copy.ownersDescription}
            dataTestId={`${testIdPrefix}-owners`}
          >
            {ownersList}
          </SettingsRowsRow>
        ) : null}
      </>
    );
  }

  return (
    <div
      className="flex flex-col gap-3"
      data-testid={testIdPrefix}
      aria-busy={saving || undefined}
    >
      <SettingsRowsRow
        label={copy.label}
        labelId={`${testIdPrefix}-label`}
        description={copy.blockDescription}
        control={
          <SegmentedControl<AppAdvisorProjectAgentAccessControlMode>
            value={value.mode}
            options={[
              {
                value: 'enabled',
                label: 'Enabled',
                dataTestId: `${testIdPrefix}-mode-enabled`,
              },
              {
                value: 'selected-owners',
                label: 'Select owners',
                dataTestId: `${testIdPrefix}-mode-selected-owners`,
              },
              {
                value: 'disabled',
                label: 'Disabled',
                dataTestId: `${testIdPrefix}-mode-disabled`,
              },
            ]}
            onChange={handleModeChange}
            label={copy.label}
            width="control"
            disabled={disabled || saving}
            dataTestId={`${testIdPrefix}-mode`}
          />
        }
      />
      <div
        className="text-xs fg-secondary"
        aria-live="polite"
        data-testid={`${testIdPrefix}-mode-description`}
      >
        {copy.modes[value.mode]}
      </div>
      {value.mode === 'selected-owners' ? ownersList : null}
    </div>
  );
}
