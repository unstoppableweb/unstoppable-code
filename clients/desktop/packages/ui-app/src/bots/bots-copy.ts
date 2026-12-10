/**
 * Copy for the Bots section, pinned Bots and the Bots list (BOTS-08). "Bot"
 * and "Bots" name the product surface, as "Orchestrator" does, so they keep
 * their capital inside a sentence.
 */
import { SHARED_BOT_MAX_ROUTINES } from '@canopy/protocol/bots';

export const BOTS_COPY = {
  sectionLabel: 'Bots',
  expandSection: 'Expand Bots',
  collapseSection: 'Collapse Bots',
  openList: 'All Bots',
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
  // BOTS-15: how many workflows run in a Bot, on its row and in settings.
  workflowCount: (count: number): string =>
    `${count} ${count === 1 ? 'workflow' : 'workflows'}`,
  workflowCountInBot: (count: number, botName: string): string =>
    `${count} ${count === 1 ? 'workflow runs' : 'workflows run'} in ${botName}.`,
  firstRunTitle: 'Only the Orchestrator so far',
  firstRunBody:
    'A Bot is an Orchestrator you name and point at a job, like release coordination or project triage. It works across your projects by starting and watching tasks in them. Pin a Bot to a project to keep it close at hand.',
  noMatches: 'No Bots match',
  clearFilters: 'Clear filters',
  // Sidebar placement (BOTS-08). Hide from sidebar hides the Bots section
  // row only: the Bot keeps running, and its primary chat and pins stay.
  // Archive (BOTS-56) is a separate entry below it. Settings, first in a
  // row's menu and the row's hover cog, opens the Bot's settings, as the Bot
  // page header's gear does.
  rowMenuLabel: 'Bot actions',
  openSettings: 'Settings',
  // The spinner standing in for a row's glyph while its chat opens
  // (CAN-8917). The Bot page's line meanwhile reads "Opening <name>…".
  rowOpening: 'Opening',
  pinToTop: 'Pin to top',
  unpinFromTop: 'Unpin from top',
  pinToProject: 'Pin to project',
  noProjects: 'No projects yet',
  hideFromSidebar: 'Hide from sidebar',
  unpinFromProject: 'Unpin from this project',
  // A project's own menu: one row per Bot pinned to it (CAN-8938).
  unpinBotFromProject: (name: string): string => `Unpin ${name} Bot`,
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

/**
 * The New Bot dialog (BOTS-26). "Create Bot" matches the proposal card's
 * action, so both ways of making a Bot say the same thing.
 */
export const NEW_BOT_COPY = {
  newBot: 'New Bot',
  title: 'New Bot',
  startFrom: 'Start from',
  blankTemplate: 'Blank',
  name: 'Name',
  namePlaceholder: 'Release coordinator',
  description: 'Description',
  descriptionHelp:
    'One line. Other agents read it to know when to message this Bot.',
  descriptionPlaceholder: 'What this Bot is for',
  pins: 'Pinned projects',
  pinsHelp: 'The Bot also shows under these projects.',
  pinsSummary: (on: number, total: number): string =>
    on === 0 ? 'None' : on === total ? 'All projects' : `${on} of ${total}`,
  instructions: 'Instructions',
  instructionsHelp:
    'Prefilled from the orchestration template, which follows the name and description until you edit it.',
  create: 'Create Bot',
  creating: 'Creating…',
  tryAgain: 'Try again',
  cancel: 'Cancel',
  close: 'Close',
  failedTitle: 'Couldn’t create this Bot',
  instructionsNotSavedTitle: 'Bot created',
  instructionsNotSaved:
    'Its instructions weren’t saved. Try again to save them, or close to keep the template instructions.',
} as const;

/** Why a field can't be used, as one sentence. */
/**
 * Bot settings (BOTS-26): the Orchestrator's settings dialog, generalized.
 * Delete (BOTS-27, D6) is refused while the Bot has a running chat; it stops
 * everything else the Bot is doing first, as Archive does, then moves its
 * tasks to Archived and deleted; the default Bot can't be deleted.
 */
export const BOT_SETTINGS_COPY = {
  settings: 'Bot settings',
  generalTab: 'General',
  readOnlyTitle: 'Read-only here',
  readOnlyBody: 'Change this Bot’s settings in the app on your computer.',
  saveFailedTitle: 'Couldn’t save this Bot',
  deleteTitle: 'Delete Bot',
  deleteDescription:
    'Stops everything this Bot is doing and moves its tasks to Archived and deleted. Restore one there to bring the Bot back.',
  deleteAction: 'Delete Bot',
  deleteConfirmTitle: 'Delete this Bot?',
  deleteConfirmBody:
    'This stops everything the Bot is doing: its workflow runs, queued messages and watchers. Its schedules, and workflows that run it, are turned off. Its tasks move to Archived and deleted, where restoring one brings the Bot back with its settings, instructions and memory. A Bot with a running chat can’t be deleted until the chat finishes.',
  deleteConfirm: 'Delete Bot',
  deleteBusy: 'Deleting…',
  cancel: 'Cancel',
  deleteFailedTitle: 'Couldn’t delete this Bot',
  deleteFailedFallback:
    'The Bot was not deleted. Some of its activity may still be running. Try again.',
  insertGuidance: 'Insert orchestration guidance',
  insertGuidanceHelp:
    'Adds the orchestration paragraphs that new Bots start with. Your own text stays as it is.',
} as const;

/**
 * Bot settings' "Don't ask again" choices for agents' proposals, one per
 * kind of change (CAN-8702, CAN-8925). Only a proposal card's Apply turns
 * one on.
 */
export const BOT_PROPOSAL_AUTO_APPLY_COPY = {
  title: 'Agent proposals',
  failedTitle: "Couldn't turn this off",
  scopes: {
    placement: {
      label: 'Apply pin and sidebar changes without asking',
      onDescription:
        "Agents' proposals to change only this Bot's pinned projects or sidebar placement apply at once. Turn this off to be asked again.",
      offDescription:
        "Agents ask before changing this Bot's pinned projects or sidebar placement. To stop asking, check Don't ask again on one of their proposals.",
      failedBody:
        'Pin and sidebar changes may still apply without asking. Try again.',
    },
    instructions: {
      label: 'Apply instruction changes without asking',
      onDescription:
        "Agents' proposals to change this Bot's instructions apply at once. Turn this off to be asked again.",
      offDescription:
        "Agents ask before changing this Bot's instructions. To stop asking, check Don't ask again on one of their proposals.",
      failedBody:
        'Instruction changes may still apply without asking. Try again.',
    },
    details: {
      label: 'Apply name, description and avatar changes without asking',
      onDescription:
        "Agents' proposals to change only this Bot's name, description or avatar apply at once. Turn this off to be asked again.",
      offDescription:
        "Agents ask before changing this Bot's name, description or avatar. To stop asking, check Don't ask again on one of their proposals.",
      failedBody:
        'Name, description and avatar changes may still apply without asking. Try again.',
    },
  },
} as const;

/** Why a Bot settings Save failed, as one sentence. */
export const BOT_SETTINGS_FAILURE_COPY = {
  name_conflict: 'Another Bot already uses this name.',
  unknown_project: 'A pinned project is no longer available.',
  revision_conflict:
    'This Bot changed somewhere else. Its settings were reloaded; check them and save again.',
  experiment_off: 'Bots are turned off in Labs.',
  offline:
    'The change may not have been saved. Check the settings and try again.',
  // Retention saves last, after the Bot's identity and instructions, so
  // only it is named as unsaved (CAN-9525).
  settings_unreadable:
    'Couldn’t save how long to keep chats, because this Bot’s settings file couldn’t be read. Your other changes were saved.',
  fallback: 'The change wasn’t saved. Try again.',
  // Plugins save on their own as soon as they change, so nothing else is
  // claimed as saved.
  pluginsUnreadable:
    'Couldn’t save plugins, because this Bot’s settings file couldn’t be read. Try again.',
} as const;

export const NEW_BOT_FIELD_ERRORS = {
  nameRequired: 'Enter a name.',
  nameTooLong: 'Use 40 characters or fewer.',
  nameTaken: 'Another Bot already uses this name.',
  descriptionOneLine: 'Keep the description to one line.',
  descriptionTooLong: 'Use 200 characters or fewer.',
  instructionsTooLong: 'These instructions are too long.',
} as const;

/** Why a Create failed, as one sentence. */
export const NEW_BOT_FAILURE_COPY = {
  name_conflict: 'Another Bot already uses this name.',
  unknown_project: 'A pinned project is no longer available.',
  experiment_off: 'Bots are turned off in Labs.',
  offline: 'The Bot may not have been created. Try again.',
  fallback: 'The Bot wasn’t created. Try again.',
} as const;

/**
 * Migrate into a Bot (CAN-9530): a legacy Orchestrator task moves into a new
 * Bot of its own and is archived; the task's handoff waits in the Bot's chat
 * as a draft (CAN-9556).
 */
export const MIGRATE_TO_BOT_COPY = {
  action: 'Migrate into a Bot',
  title: 'Migrate into a Bot',
  /** Follows the quoted task title, which the dialog masks for replay. */
  bodyAfterTitle:
    'moves into a new Bot of its own in the Bots list, and the task is archived. The Bot’s chat then has a handoff from this task as a draft for you to send. You can restore the task from Archived and deleted.',
  /** Followed by the Bot's name while main holds this task's migration. */
  archiveIntoPrefix: 'Archive into',
  /**
   * The sidebar's entry for a migration main still holds, followed by the
   * quoted Bot name; its action is Try again (CAN-9556 Rule P).
   */
  pendingEntryPrefix: 'Still finishing the migration into',
  moreOptions: 'More options',
  confirm: 'Migrate',
  migrating: 'Migrating…',
  tryAgain: 'Try again',
  cancel: 'Cancel',
  failedTitle: 'Couldn’t migrate this task',
  /** A step's outcome isn't known yet; Try again continues from it. */
  pending: 'Still finishing. Try again to complete it.',
} as const;

/**
 * Why a migration stopped, one sentence per step it stopped at; the task
 * stays where it is.
 */
export const MIGRATE_TO_BOT_FAILURE_COPY = {
  admission: 'This task can’t be migrated right now.',
  create: 'The Bot wasn’t created. Try again.',
  primary: 'The Bot was created, but its chat isn’t ready. Try again.',
  accept: 'The new Bot is ready, but this task wasn’t archived. Try again.',
  archive: 'The new Bot is ready, but this task wasn’t archived. Try again.',
} as const;

/**
 * Why a migration stopped, one sentence per reason the host names (CAN-9556);
 * a reason without its own line shows its step's line above.
 */
export const MIGRATE_TO_BOT_REASON_COPY = {
  no_conversation: 'This task has no conversation to hand off.',
  handoff_model_unavailable:
    'The handoff summary model isn’t available. Choose another in Settings, then try again.',
  handoff_failed: 'The handoff couldn’t be written. Try again.',
  /** Refused before any call: even an empty draft can't hold it. */
  handoff_too_long:
    'The handoff is too long for a chat draft, so this task wasn’t migrated.',
  instructions_not_saved:
    'The Bot was created, but its instructions weren’t saved. Try again to save them.',
  destination_unavailable:
    'The new Bot or its chat isn’t available, so this task wasn’t archived. Check the Bot, then try again.',
  /**
   * `bot_inactive` from the archive step or later: main may already have
   * archived the task before it found the Bot gone (Rule J), so this line
   * holds either way.
   */
  destination_removed:
    'The new Bot isn’t available anymore. If this task was archived, you can restore it from Archived and deleted.',
  archive_failed:
    'The new Bot is ready, but this task wasn’t archived. Try again.',
  source_removed:
    'Another app action removed this task first. The new Bot is in the Bots list.',
  /** A turn or background work ran when the archive began. */
  task_busy:
    'This task is still working, so it wasn’t archived. Try again when it finishes.',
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

/**
 * The creator mark on work a Bot created (BOTS-21).
 * "Monitoring" is the Bot following the item's activity in its Primary chat.
 */
export const BOT_CREATOR_COPY = {
  // The mark's accessible name is "Open" followed by the Bot's masked name.
  open: 'Open',
  createdAndMonitoring: (name: string): string =>
    `${name} created this and is monitoring it.`,
  created: (name: string): string => `${name} created this.`,
  // The monitor list could not be read: say so rather than "not monitoring".
  createdMonitoringUnknown: (name: string): string =>
    `${name} created this. Monitoring could not be checked.`,
  stopMonitoring: 'Stop monitoring',
  stopFailed: 'Monitoring could not be stopped. Try again.',
} as const;

/**
 * A Bot's monitors listed in the background tray and the Workflows panel
 * (CAN-8332). A row names the task, then the Bot ("Monitored by" and the
 * Bot's masked name).
 */
export const BOT_MONITOR_LIST_COPY = {
  // The Workflows panel's kind word, as it says "Watcher" for a watcher.
  kind: 'Monitor',
  filter: 'Monitors',
  monitoredBy: 'Monitored by',
  // A Bot the directory cannot name (rows list only live Bots).
  unnamedBot: 'a Bot',
  // A monitor whose task title the host could not read.
  untitledTask: 'Untitled task',
  openTask: 'Open task',
  stopMonitoring: BOT_CREATOR_COPY.stopMonitoring,
  stopFailed: BOT_CREATOR_COPY.stopFailed,
  // The monitor list could not be read: say so rather than list none.
  unchecked: 'Bot monitors could not be checked.',
  // The Library's search and filter match nothing while it lists monitors.
  noMatch: 'No workflows, watchers or monitors match.',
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

/** Share a Bot (CAN-9525). */
export const BOT_SHARE_COPY = {
  share: 'Share…',
  neverShared: 'Memory, chats and logins are never shared.',
  instructions: 'Instructions',
  instructionsEmpty: 'No instructions yet.',
  plugins: 'Plugins',
  pluginCount: (count: number): string =>
    count === 1 ? '1 plugin' : `${String(count)} plugins`,
  routines: 'Routines',
  // Neutral counts, as for plugins: adding a shared Bot's routines on the
  // other side is CAN-9833, so this copy promises nothing about them.
  routineCount: (count: number): string =>
    count === 1 ? '1 routine' : `${String(count)} routines`,
  notIncluded: 'Not included',
  exclusionReason: {
    'local-only': 'only on this computer',
    'project-target': 'sends to one task',
    'if-command': 'has a custom condition',
    'one-time': 'runs only once',
    // Also a chat routine stored as its own pipeline: Share reads it as the
    // workflow it runs (CAN-9550), never as a chat action.
    workflow: 'runs as a workflow, which can’t be shared yet',
    'needs-plugin': 'mentions a plugin, which isn’t added with the Bot',
    'plan-only': 'runs in plan mode, which a shared routine can’t keep',
    'approval-mode':
      'sets its own tool approvals, which a shared routine can’t keep',
    'too-many': `over the ${String(SHARED_BOT_MAX_ROUTINES)} routine limit`,
    'not-installable': 'can’t be added on another computer',
  },
  warning: {
    'local-path': (line: number): string =>
      `Line ${String(line)} looks like a path on this computer. People you share with won’t have it.`,
    email: (line: number): string =>
      `Line ${String(line)} has an email address. Check that you want to share it.`,
  },
  /** A finding outside the instructions, named by its field. */
  fieldWarning: {
    'local-path': (field: string): string =>
      `${field}: looks like a path on this computer. People you share with won’t have it.`,
    email: (field: string): string =>
      `${field}: has an email address. Check that you want to share it.`,
  },
  field: {
    name: 'Name',
    description: 'Description',
    glyph: 'Icon',
    plugins: 'Plugins',
    routine: (index: number): string => `Routine ${String(index)}`,
  },
  archiveStopSharing: 'This Bot is shared. Stop sharing too?',
  archiveStopSharingUnknown:
    'Couldn’t check whether this Bot is shared. Stop any sharing too?',
  deleteStopsSharing:
    'This also stops sharing it. People who already added a copy keep theirs.',
  deleteStopsSharingUnknown:
    'Couldn’t check whether this Bot is shared. Deleting it also stops any sharing.',
  unconfirmedShare:
    'Couldn’t confirm whether this Bot is still shared. This account may have lost access to the team or organization it was shared with. Forget this share to stop tracking it here; anyone who still has access keeps it.',
  forgetShare: 'Forget this share',
  /** Rule Q″: the share read cancelled an earlier Share that didn't finish. */
  earlierShareCancelled:
    'Your earlier share didn’t finish, so it was cancelled. Share again to share it.',
  /** Rule U: the share couldn't be read or confirmed gone; nothing stopped. */
  deleteAnyway: 'Delete anyway',
  archiveAnyway: 'Archive anyway',
  deleteAnywayForgets:
    'Delete anyway forgets this share on this computer. Anyone it was shared with may keep it.',
  archiveAnywayForgets:
    'Archive anyway forgets this share on this computer. Anyone it was shared with may keep it.',
  loading: 'Checking what this Bot shares…',
} as const;

/** The shared Bot preview (CAN-9526): web page, install modal, share dialog. */
export const SHARED_BOT_PREVIEW_COPY = {
  byAuthor: (username: string): string => `by @${username}`,
  showDetails: 'Show details',
  instructions: 'Instructions',
  instructionsEmpty: 'No instructions.',
  needs: 'Needs',
  needsNothing: 'No plugins or skills.',
  needKind: { skill: 'Skill', plugin: 'Plugin' },
  routines: 'Routines',
  // Adding a shared Bot doesn't add its routines yet (CAN-9833).
  routinesNotAdded: 'Routines aren’t added with the Bot yet.',
  neverIncluded: 'Never included',
} as const;
