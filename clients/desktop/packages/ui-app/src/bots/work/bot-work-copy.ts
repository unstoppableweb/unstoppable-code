/** The Work panel's copy: one place for every string it shows. */
export const BOT_WORK_COPY = {
  title: 'Work',
  /** The header trigger's accessible name: a static word, never the Bot's name. */
  open: 'Work',
  close: 'Close work',
  back: 'Back to work',
  moreActions: 'More actions',
  filters: { all: 'All', open: 'Open', done: 'Done' },
  filterLabel: 'Show',
  emptyTitle: 'No work yet',
  emptyBody: 'Work this Bot takes on shows here with its progress and results.',
  emptyFiltered: 'Nothing here',
  loadFailed: "Couldn't load this Bot's work.",
  doneWhen: 'Done when',
  nextStep: 'Next step',
  nextCheck: 'Next check',
  checkInsOff: 'Check-ins are off',
  turnOn: 'Turn on',
  progress: 'Progress',
  related: 'Related',
  whereStarted: 'Where this started',
  earlier: (count: number): string =>
    count === 1
      ? 'Show 1 earlier update'
      : `Show ${String(count)} earlier updates`,
  pause: 'Pause',
  resume: 'Resume',
  markDone: 'Mark as done',
  stop: 'Stop',
  delete: 'Delete',
  deleteTitle: 'Delete this work item?',
  deleteMessage:
    "It's removed from this Bot's Work panel with its progress. This can't be undone.",
  saveFailed: "Couldn't save that change. Try again.",
  changed: 'This item changed, so it was reloaded. Try again.',
  repeats: 'Repeats',
  linkChat: 'Chat',
  linkFile: 'Bot files',
  linkPullRequest: 'Pull request',
  itemGone: 'This item is no longer here.',
} as const;

/** The check-in rows on a Bot's settings General tab. */
export const BOT_CHECK_IN_SETTINGS_COPY = {
  checkIns: 'Check-ins',
  checkInsDescription:
    'When open work is due for a check, this Bot picks it up and moves it along.',
  activeHours: 'Active hours',
  activeHoursDescription:
    'Check-ins and suggestions happen only during these hours.',
  suggestions: 'Suggestions',
  suggestionsDescription:
    'How often this Bot may suggest work you didn’t ask for.',
  anyTime: 'Any time',
  days: 'Days',
  start: 'Start',
  end: 'End',
  to: 'to',
  suggestionsOff: 'Off',
  suggestionsOne: 'Up to 1 a day',
  suggestionsThree: 'Up to 3 a day',
  /** What the skeleton announces while the values are read. */
  loading: 'Loading check-in settings',
  loadFailed: "Couldn't load this Bot's check-in settings.",
  unreadable:
    "Couldn't save, because this Bot's settings file couldn't be read. Try again.",
} as const;
