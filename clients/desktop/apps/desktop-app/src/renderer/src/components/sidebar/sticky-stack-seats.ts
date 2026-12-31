/**
 * The rail's sticky stack, top to bottom: the pinned More row, then the Bots
 * and Chats headers the user's section order puts ABOVE Projects, in that
 * order (the selected chat's copy seated under the Chats header), then the
 * Projects band. Each seat is the sum of the heights above it, so a hidden
 * section's header (height 0) leaves no stale offset, and stacked headers
 * keep their at-rest order and spacing instead of one covering the next
 * (CAN-10631).
 *
 * A header ordered after Projects takes no seat above the band (CAN-10648):
 * it left an empty strip a header tall over the Projects header. A Chats
 * header there seats directly under the band instead. The band is see-through
 * (only the rows it covers are clipped), so a header scrolling up under it
 * would show through it.
 *
 * Arithmetic only: `AppSidebar` measures the heights before any of its
 * writes and applies these seats in the same pass.
 */
export interface StickyStackHeights {
  /** The rail's 1px top inset every seat starts from. */
  readonly topPx: number;
  /** The pinned More row; 0 when More sits in the top nav instead. */
  readonly more: number;
  /** A Bots header holding a seat in the stack; 0 otherwise. */
  readonly seatedBots: number;
  /** The Chats header; 0 when Chats is hidden. */
  readonly chatsHeader: number;
  /** The selected chat's copy seated under the Chats header; else 0. */
  readonly chatsSelectedPin: number;
  /** The user's order puts Bots after Chats. */
  readonly botsAfterChats: boolean;
  /** The user's order puts Chats above Projects (or Chats is hidden). */
  readonly chatsAboveProjects: boolean;
  /** A host-rendered Projects header seated under the band; else 0. */
  readonly externalProjectsHeader: number;
  /** The Projects band itself. */
  readonly controls: number;
}

export interface StickyStackSeats {
  /** Where a seated Bots header sticks, or null to leave its stylesheet's. */
  readonly botsTop: number | null;
  /** Above the band, or right under it when Chats follows Projects. */
  readonly chatsHeaderTop: number;
  readonly chatsPinSeatTop: number;
  /** The Chats header plus the selected chat seated under it. */
  readonly chatsStackHeight: number;
  /** Everything between the top inset and the band. */
  readonly stackHeight: number;
  /** The band's bottom: the line every workspace offset is measured from. */
  readonly workspaceHeaderTop: number;
}

export function deriveStickyStackSeats(
  heights: StickyStackHeights,
): StickyStackSeats {
  const chatsStackHeight = heights.chatsHeader + heights.chatsSelectedPin;
  let next = heights.topPx + heights.more;
  let botsTop: number | null = null;
  const seatBots = (): void => {
    if (heights.seatedBots <= 0) return;
    botsTop = next;
    next += heights.seatedBots;
  };
  const chatsHeaderTopFor = (): number => {
    const top = next;
    next += chatsStackHeight;
    return top;
  };
  let chatsHeaderTop: number | null = null;
  if (!heights.chatsAboveProjects) {
    seatBots();
  } else if (heights.botsAfterChats) {
    chatsHeaderTop = chatsHeaderTopFor();
    seatBots();
  } else {
    seatBots();
    chatsHeaderTop = chatsHeaderTopFor();
  }
  const workspaceHeaderTop = next + heights.controls;
  chatsHeaderTop ??= workspaceHeaderTop + heights.externalProjectsHeader;
  return {
    botsTop,
    chatsHeaderTop,
    chatsPinSeatTop: chatsHeaderTop + heights.chatsHeader,
    chatsStackHeight,
    stackHeight: next - heights.topPx,
    workspaceHeaderTop,
  };
}
