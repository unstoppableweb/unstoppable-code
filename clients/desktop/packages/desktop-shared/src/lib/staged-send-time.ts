interface StagedTimeMark {
  readonly stagedSendTimeUnknown?: boolean;
}

export function markStagedTimeUnknown<Tab extends object>(tab: Tab): Tab {
  const mark: StagedTimeMark = { stagedSendTimeUnknown: true };
  return Object.assign(tab, mark);
}

export function isStagedTimeUnknown(tab: object | undefined): boolean {
  const mark: StagedTimeMark | undefined = tab;
  return mark?.stagedSendTimeUnknown === true;
}
