'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

// ---------------------------------------------------------------------------
// The Slack connection row at the top of an agent's Slack tab.
//
// The row is the shared `SlackAgentConnection` (`../settings/slack`), the
// same link controller and Connect flow as Settings → Connections. It needs
// the settings host and Slack's host ports, which each host mounts its own
// way, and the computer the agent runs on, which only the host knows. So
// each host supplies the row through this slot. Without a provider, or with
// a null slot (the host can't render the row now), the tab shows no
// connection row and stays hidden while Slack isn't listening.
// ---------------------------------------------------------------------------

export interface SlackConnectionSlotProps {
  /** Whether the agent's computer listens for Slack, from its terms read. */
  readonly listening: boolean;
  /** Reads the agent's terms again: a link landed or listening changed. */
  readonly onChanged: () => void;
  readonly testIdPrefix: string;
}

/** Renders the row. Memoized by the host. */
export type SlackConnectionSlot = (
  props: SlackConnectionSlotProps,
) => ReactNode;

const SlackConnectionSlotContext = createContext<SlackConnectionSlot | null>(
  null,
);

export function SlackConnectionSlotProvider({
  slot,
  children,
}: {
  readonly slot: SlackConnectionSlot | null;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <SlackConnectionSlotContext.Provider value={slot}>
      {children}
    </SlackConnectionSlotContext.Provider>
  );
}

export function useSlackConnectionSlot(): SlackConnectionSlot | null {
  return useContext(SlackConnectionSlotContext);
}
