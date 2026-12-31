import { useMemo, useRef, type JSX } from 'react';
import { Popover } from '@canopy/ui-shared/components';
import {
  LiveShareMentionMenu,
  LiveShareRecipientControl,
} from '@canopy/ui-app/sharing';
import type { LiveShareRoomComposerState } from './useLiveShareRoomComposerState';

export function RoomRecipientControl({
  roomComposer,
}: {
  readonly roomComposer: LiveShareRoomComposerState;
}): JSX.Element {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const { chipMenu } = roomComposer;
  const { people } = roomComposer.room;
  const here = useMemo(
    () => people.filter((person) => person.where === 'here'),
    [people],
  );
  const ordered = useMemo(
    () =>
      [...people].sort(
        (a, b) => Number(b.where === 'here') - Number(a.where === 'here'),
      ),
    [people],
  );
  return (
    <>
      <LiveShareRecipientControl
        recipient={roomComposer.recipient}
        here={here}
        open={chipMenu.open}
        onClick={(): void => roomComposer.chipMenu.setOpen(!chipMenu.open)}
        buttonRef={anchorRef}
      />
      <Popover
        open={chipMenu.open}
        onOpenChange={chipMenu.setOpen}
        anchorRef={anchorRef}
        placement="top-right"
        width="md"
        inset="flush"
        motion="none"
        aria-label="Send to"
        data-testid="live-share-recipient-menu"
      >
        <LiveShareMentionMenu
          people={ordered}
          activeIndex={-1}
          absenceKnown
          onPickAgent={chipMenu.pickAgent}
          onPickPerson={chipMenu.pickPerson}
        />
      </Popover>
    </>
  );
}
