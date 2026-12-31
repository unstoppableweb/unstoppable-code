import type { JSX } from 'react';

export function ChatsSelectedPinSeat(): JSX.Element {
  return (
    <div
      aria-hidden="true"
      hidden
      inert
      className="sticky z-40 h-0"
      style={{ top: '1px' }}
      data-sidebar-chats-selected-pin=""
      data-testid="sidebar-chats-selected-pin"
    >
      <div
        className="sidebar-chats-selected-pin-row"
        data-sidebar-selected-pin-part="row"
      />
    </div>
  );
}
