import type { JSX } from 'react';
import type { IssueTrackerConnection } from '@canopy/protocol/canopy-core/core/integration/issue-tracker-provider-id';
import {
  issueTrackerLabel,
  type IssueTrackerProviderDescriptor,
} from '@canopy/protocol/issue-trackers';
import {
  SettingsRowFailureActions,
  SettingsRowFailureText,
  SettingsRowsRow,
  SettingsSelect,
  type SettingsRowFailure,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

const DEFAULT_CHOICE = 'default';

export interface IssueTrackerOffer {
  readonly provider: Pick<IssueTrackerProviderDescriptor, 'id' | 'label'>;
  readonly site: string | null;
}

export interface IssueTrackerChoiceRowProps {
  readonly id: string;
  readonly value: IssueTrackerConnection | null;
  readonly offers: readonly IssueTrackerOffer[];
  readonly defaultLabel: string;
  readonly description: string;
  readonly onChange: (value: IssueTrackerConnection | null) => void;
  readonly width?: 'field' | 'wide';
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly failure?: SettingsRowFailure | null;
}

function choiceKey(connection: IssueTrackerConnection): string {
  return `${connection.providerId}:${connection.site ?? ''}`;
}

export function IssueTrackerChoiceRow({
  id,
  value,
  offers,
  defaultLabel,
  description,
  onChange,
  width = 'field',
  busy = false,
  disabled = false,
  readOnly = false,
  failure = null,
}: IssueTrackerChoiceRowProps): JSX.Element {
  const choices = new Map<
    string,
    { connection: IssueTrackerConnection; label: string }
  >(
    offers.map(({ provider, site }) => {
      const connection = { providerId: provider.id, site };
      return [
        choiceKey(connection),
        {
          connection,
          label: site === null ? provider.label : `${provider.label} · ${site}`,
        },
      ];
    }),
  );
  if (value !== null && !choices.has(choiceKey(value))) {
    const label =
      offers.find(({ provider }) => provider.id === value.providerId)?.provider
        .label ?? issueTrackerLabel(value.providerId);
    choices.set(choiceKey(value), {
      connection: value,
      label: value.site === null ? label : `${label} · ${value.site}`,
    });
  }
  const options: SettingsSelectOption[] = [
    { value: DEFAULT_CHOICE, label: defaultLabel, testId: `${id}-default` },
    ...Array.from(choices, ([key, { connection, label }]) => ({
      value: key,
      label,
      testId: `${id}-${connection.providerId}`,
    })),
  ];
  return (
    <SettingsRowsRow
      htmlFor={id}
      label="Issue tracker"
      description={
        failure ? <SettingsRowFailureText failure={failure} /> : description
      }
      control={
        <>
          {failure ? <SettingsRowFailureActions failure={failure} /> : null}
          <SettingsSelect
            id={id}
            data-testid={id}
            options={options}
            value={value === null ? DEFAULT_CHOICE : choiceKey(value)}
            onValueChange={(next) =>
              onChange(choices.get(next)?.connection ?? null)
            }
            width={width}
            busy={busy}
            disabled={disabled}
            readOnly={readOnly}
            replayPrivacy={{ maskClassName: REPLAY_MASK_CLASS }}
          />
        </>
      }
    />
  );
}
