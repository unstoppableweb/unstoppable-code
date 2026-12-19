import { useRef, type JSX } from 'react';
import { Popover } from '@canopy/ui-shared/components';
import {
  LiveShareMentionMenu,
  LiveShareRecipientControl,
} from '@canopy/ui-app/sharing';
import type { LiveShareRoomComposerState } from './useLiveShareRoomComposerState';

/**
 * The owner's "To everyone ▾" / "To agent ▾" chip in room mode (CAN-10563).
 * It opens the same list `@` does: Agent first, then the share's people.
 */
export function RoomRecipientControl({
  roomComposer,
}: {
  readonly roomComposer: LiveShareRoomComposerState;
}): JSX.Element {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const { chipMenu } = roomComposer;
  return (
    <>
      <LiveShareRecipientControl
        recipient={roomComposer.recipient}
        open={chipMenu.open}
        onClick={(): void => roomComposer.chipMenu.setOpen(!chipMenu.open)}
        buttonRef={anchorRef}
      />
      <Popover
        open={chipMenu.open}
        onOpenChange={chipMenu.setOpen}
        anchorRef={anchorRef}
        placement="top-left"
        width="md"
        inset="flush"
        motion="none"
        aria-label="Send to"
        data-testid="live-share-recipient-menu"
      >
        <LiveShareMentionMenu
          people={roomComposer.room.people}
          activeIndex={-1}
          onPickAgent={chipMenu.pickAgent}
          onPickPerson={chipMenu.pickPerson}
        />
      </Popover>
    </>
  );
}
