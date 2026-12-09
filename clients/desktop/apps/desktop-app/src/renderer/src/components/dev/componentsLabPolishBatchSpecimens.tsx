import type { JSX } from 'react';
import {
  ChatEmptyState,
  SettingsButtonRow,
  SettingsLoadMoreRow,
  SettingsRowsGroup,
} from '@canopy/ui-shared/components';
import { ChatTranscriptSkeleton } from '@canopy/ui-app/chat-panel';
import { PanelTabLabelSkeleton } from '@canopy/ui-shared/components/panels';
import { ChatIcon } from '@canopy/ui-shared/icons';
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

/**
 * A chat whose transcript or chat list has not arrived: the measured message
 * rows, shown after the shared loading delay. The cell pads like the
 * transcript slot the skeleton steps back out of.
 */
export function ChatTranscriptSkeletonSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Every state"
      hint="One state: loading. It appears after the shared delay, and the slow note joins it once the load runs long."
    >
      <SpecimenGrid min={360}>
        <SpecimenCell label="Loading conversation">
          <div className="flex h-64 p-6">
            <ChatTranscriptSkeleton slowNote="Loading conversation…" />
          </div>
        </SpecimenCell>
      </SpecimenGrid>
    </SpecimenPanel>
  );
}

/** A panel tab whose chat is not known yet: a measured bar for its title. */
export function PanelTabLabelSkeletonSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Every state"
      hint="One state: the tab's chat list is still loading. The chat's title replaces the bar."
    >
      <SpecimenGrid min={240}>
        <SpecimenCell label="Loading chats">
          <div className="flex items-center gap-2 text-s">
            <ChatIcon size="sm" aria-hidden="true" className="fg-secondary" />
            <PanelTabLabelSkeleton label="Loading chats" />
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
