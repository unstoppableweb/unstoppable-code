import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import type { JSX } from 'react';
import { ChoiceField } from '../primitives/Choice';
import { ChoiceList } from '../primitives/ChoiceList';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { SettingsSelect } from '../primitives/SettingsSelect';
import { SettingsRowsRow } from './settings/SettingsRows';

export type AppAdvisorProjectAgentAccessSubject = 'orchestrator' | 'bots';

interface AccessCopy {
  readonly label: string;
  readonly description: string;
  readonly ownersDescription: string;
  readonly noOwners: string;
}

const ACCESS_COPY: Record<AppAdvisorProjectAgentAccessSubject, AccessCopy> = {
  orchestrator: {
    label: `${ORCHESTRATOR_LABEL} access`,
    description: `Whether code and cowork agents may message ${ORCHESTRATOR_LABEL} and create schedules.`,
    ownersDescription: `Agents in projects these owners own may use ${ORCHESTRATOR_LABEL}.`,
    noOwners: `No owners selected, so no project agents can use ${ORCHESTRATOR_LABEL}.`,
  },
  bots: {
    label: 'Bots access',
    description:
      'Whether code and cowork agents may message Bots and create schedules.',
    ownersDescription: 'Agents in projects these owners own may use Bots.',
    noOwners: 'No owners selected, so no project agents can use Bots.',
  },
};

export function projectAgentAccessLabel(
  subject: AppAdvisorProjectAgentAccessSubject,
): string {
  return ACCESS_COPY[subject].label;
}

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
  readonly ownerOptions: readonly AppAdvisorProjectAgentAccessOwnerOption[];
  readonly onChange: (next: AppAdvisorProjectAgentAccessValue) => void;
  readonly disabled?: boolean;
  readonly saving?: boolean;
  readonly testIdPrefix?: string;
  readonly subject?: AppAdvisorProjectAgentAccessSubject;
  readonly layout?: 'row' | 'wide';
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

export function AppAdvisorProjectAgentAccessControl({
  value,
  ownerOptions,
  onChange,
  disabled = false,
  saving = false,
  testIdPrefix = 'app-advisor-project-agent-access',
  subject = 'orchestrator',
  layout = 'row',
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
    ...ownerOptions.map((option): OwnerRow => ({
      owner: option.owner,
      label: option.label,
      unavailable: option.unavailable === true,
      staleOrganizationId: null,
    })),
    ...selectedOwnersWithoutOptions.map((owner): OwnerRow =>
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

  return (
    <>
      <SettingsRowsRow
        label={copy.label}
        description={layout === 'wide' ? undefined : copy.description}
        dataTestId={testIdPrefix}
        control={
          <SettingsSelect<AppAdvisorProjectAgentAccessControlMode>
            aria-label={copy.label}
            data-testid={`${testIdPrefix}-mode`}
            width={layout === 'wide' ? 'wide' : 'control'}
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
