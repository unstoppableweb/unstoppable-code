/**
 * Copy for the Bots section, pinned rows and the Bots list (BOTS-08). "Bot"
 * and "Bots" name the product surface, as "Orchestrator" does, so they keep
 * their capital inside a sentence.
 */
export const BOTS_COPY = {
  sectionLabel: 'Bots',
  expandSection: 'Expand Bots',
  collapseSection: 'Collapse Bots',
  openList: 'All Bots',
  pinnedMoreLabel: (count: number): string =>
    `More, show ${count} more pinned ${count === 1 ? 'Bot' : 'Bots'}`,
  pinnedLessLabel: 'Less, show fewer pinned Bots',
  pageTitle: 'Bots',
  pageDescription:
    'Orchestrators you name and point at a job. Pin one to a project to keep it close at hand.',
  pageUnavailable: 'Bots are not available right now.',
  searchPlaceholder: 'Search Bots',
  resultCount: (count: number): string =>
    `${count} ${count === 1 ? 'Bot' : 'Bots'}`,
  projectFilterTitle: 'Project',
  projectFilterAny: 'Any project',
  defaultSection: 'Default',
  globalSection: 'Global',
  pinnedSection: 'Pinned to projects',
  defaultBadge: 'Default',
  open: 'Open',
  morePins: (count: number): string => `+${count}`,
  firstRunTitle: 'Only the Orchestrator so far',
  firstRunBody:
    'A Bot is an Orchestrator you name and point at a job, like release coordination or project triage. It works across your projects by starting and watching tasks in them. Pin a Bot to a project to keep it close at hand.',
  noMatches: 'No Bots match',
  clearFilters: 'Clear filters',
  // Sidebar placement (BOTS-08). Hide from sidebar hides the Bots section
  // row only: the Bot keeps running, and its primary chat and pins stay.
  // Archive (BOTS-56) is a separate entry below it.
  rowMenuLabel: 'Bot actions',
  pinToTop: 'Pin to top',
  unpinFromTop: 'Unpin from top',
  pinToProject: 'Pin to project',
  noProjects: 'No projects yet',
  hideFromSidebar: 'Hide from sidebar',
  unpinFromProject: 'Unpin from this project',
  sectionMenuLabel: 'More actions for Bots',
  hiddenBotsSection: 'Hidden Bots',
  noHiddenBots: 'No hidden Bots',
  writePending: 'Saving this change',
  writeFailedTitle: 'Couldn’t update this Bot',
  dismissWriteFailure: 'Dismiss',
  // Archive (BOTS-56): it stops all of a custom Bot's activity first and
  // archives it only when all of it has stopped.
  archive: 'Archive',
  archiveConfirm: 'Archive Bot',
  archiveBusy: 'Archiving…',
  archivingBadge: 'Archiving',
  archiveMessage:
    'This first stops everything the Bot is doing: its schedules, workflow runs, queued messages, running chats and watchers. If any of it can’t be stopped, the Bot isn’t archived.',
  archiveFailedFallback:
    'The Bot was not archived. Some of its activity may still be running. Try again.',
  archivedNote: 'Bot archived. Everything it was doing has stopped.',
  archivedSection: 'Archived',
  unarchive: 'Unarchive',
  unarchivedNote:
    'Bot unarchived. Its schedules stay off until you turn them back on.',
  unarchiveFailedTitle: 'Couldn’t unarchive this Bot',
  dismissNote: 'Dismiss',
  // A custom Bot opened where its chats can't load yet (BOTS-09): the top
  // bar still names the Bot, and the list is one step away.
  chatsUnavailableTitle: 'This Bot’s chats aren’t available here yet',
  chatsUnavailableBody:
    'Open the Bot on your computer to read and send its chats.',
  showInList: 'Show in Bots list',
} as const;

/** Each kind of activity an archive stops, in the order it stops them. */
export const BOT_ARCHIVE_STEP_LABELS = {
  schedules: 'Schedules',
  workflow_runs: 'Workflow runs',
  queued_messages: 'Queued messages',
  turns: 'Running chats',
  watchers: 'Watchers and wakeups',
} as const;

/** One step's state under its label. */
export const BOT_ARCHIVE_STEP_COPY = {
  stopping: (remaining: number, found: number): string =>
    `Stopping, ${remaining} of ${found} left`,
  stopped: (found: number): string =>
    found === 0 ? 'Nothing running' : `Stopped ${found}`,
  failed: (remaining: number): string =>
    remaining === 0
      ? 'Could not be stopped'
      : `Could not be stopped, ${remaining} still running`,
} as const;

/** Why a sidebar placement write failed, as one sentence. */
export const BOTS_WRITE_FAILURE_COPY = {
  revision_conflict: 'It changed somewhere else. Try again.',
  unknown_project: 'That project is no longer available.',
  unknown_bot: 'This Bot is no longer available.',
  experiment_off: 'Bots are turned off in Labs.',
  offline: 'The change may not have been saved. Try again.',
  archive_in_progress:
    'This Bot is being archived. Try again when it finishes.',
  fallback: 'Try again in a moment.',
} as const;
