export interface StickyStackHeights {
  readonly topPx: number;
  readonly more: number;
  readonly seatedBots: number;
  readonly chatsHeader: number;
  readonly chatsSelectedPin: number;
  readonly botsAfterChats: boolean;
  readonly chatsAboveProjects: boolean;
  readonly externalProjectsHeader: number;
  readonly controls: number;
}

export interface StickyStackSeats {
  readonly botsTop: number | null;
  readonly chatsHeaderTop: number;
  readonly chatsPinSeatTop: number;
  readonly chatsStackHeight: number;
  readonly stackHeight: number;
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
