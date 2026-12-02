import type { JSX } from 'react';
import {
  ChatEmptyState,
  SettingsButtonRow,
  SettingsLoadMoreRow,
  SettingsRowsGroup,
} from '@canopy/ui-shared/components';
import {
  SpecimenCell,
  SpecimenGrid,
  SpecimenPanel,
} from './componentsLabParts';

/** The empty chat: one state, words only, centered in its space. */
export function ChatEmptyStateSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Every state"
      hint="One state: a chat with no messages yet. The composer below it is the way on."
    >
      <SpecimenGrid min={360}>
        <SpecimenCell label="Empty chat">
          <div className="flex h-48 items-center justify-center">
            <ChatEmptyState />
          </div>
        </SpecimenCell>
      </SpecimenGrid>
    </SpecimenPanel>
  );
}

const SAMPLE_ROWS = ['INV-20261101', 'INV-20261001', 'INV-20260901'];

function ListWithLoadMore({
  loading = false,
  disabled = false,
}: {
  readonly loading?: boolean;
  readonly disabled?: boolean;
}): JSX.Element {
  return (
    <SettingsRowsGroup>
      {SAMPLE_ROWS.map((label) => (
        <SettingsButtonRow
          key={label}
          trailing="open"
          label={label}
          onClick={() => undefined}
        />
      ))}
      <SettingsLoadMoreRow
        loading={loading}
        disabled={disabled}
        onClick={() => undefined}
      />
    </SettingsRowsGroup>
  );
}

/** A paged settings list's last row in each state. */
export function SettingsLoadMoreRowSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Every state"
      hint="The last row of a paged list. Hover and focus are the settings row's; while the next page loads a spinner takes the chevron's place and the row keeps its size."
    >
      <SpecimenGrid min={420}>
        <SpecimenCell label="Default">
          <ListWithLoadMore />
        </SpecimenCell>
        <SpecimenCell label="Loading the next page">
          <ListWithLoadMore loading />
        </SpecimenCell>
        <SpecimenCell label="Disabled (first page still loading)">
          <ListWithLoadMore disabled />
        </SpecimenCell>
      </SpecimenGrid>
    </SpecimenPanel>
  );
}
