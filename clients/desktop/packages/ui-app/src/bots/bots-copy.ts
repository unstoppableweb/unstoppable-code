/**
 * Copy for the Bots section, pinned Bots and the Bots list (BOTS-08). "Bot"
 * and "Bots" name the product surface, as "Orchestrator" does, so they keep
 * their capital inside a sentence.
 */
import type { BotsWriteFailureReason } from '@canopy/app-core';
import {
  SHARED_BOT_MAX_ROUTINES,
  type BotShareFixFailure,
} from '@canopy/protocol/bots';
import { LINEAR_APP_NAME } from '@canopy/protocol/settings/account-linear-link';

export const BOTS_COPY = {
  sectionLabel: 'Bots',
  expandSection: 'Expand Bots',
  collapseSection: 'Collapse Bots',
  openList: 'All Bots',
  pageTitle: 'Bots',
  pageDescription: 'Teammates you name and give a job.',
  /** The New Bot split button's chevron and its menu rows. */
  newBotMore: 'More ways to make a Bot',
  newFromTemplate: 'New from template',
  archivedBots: 'Archived Bots',
  noArchivedBots: 'No archived Bots.',
  pageUnavailable: 'Bots are not available right now.',
  /** The Bots section's row when the registry could not be read. */
  listFailed: "Couldn't load Bots",
  searchPlaceholder: 'Search Bots',
  resultCount: (count: number): string =>
    `${count} ${count === 1 ? 'Bot' : 'Bots'}`,
  projectFilterTitle: 'Project',
  projectFilterAny: 'Any project',
  defaultBadge: 'Default',
  // BOTS-15: how many workflows run in a Bot, in its settings.
  workflowCountInBot: (count: number, botName: string): string =>
    `${count} ${count === 1 ? 'workflow runs' : 'workflows run'} in ${botName}.`,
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
  // CAN-10683: a Bot of an organization the person left, listed under
  // Personal so it can still be found and deleted.
  rowUnavailable: 'Unavailable',
  rowUnavailableTooltip:
    'This Bot belongs to an organization you’re no longer in. You can still delete it.',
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
 * New Bot (BOTS-26): its entry label, and the identity and instructions
 * fields Bot settings and Migrate into a Bot share.
 */
export const NEW_BOT_COPY = {
  newBot: 'New Bot',
  name: 'Name',
  namePlaceholder: 'Release coordinator',
  description: 'Description',
  descriptionHelp:
    'One line. Other agents read it to know when to message this Bot.',
  descriptionPlaceholder: 'What this Bot is for',
  pins: 'Pinned projects',
  pinsHelp: 'The Bot also shows under these projects.',
  /** The picker's trigger with nothing pinned; pinned projects show by name. */
  pinsNone: 'None',
  // CAN-10683: pins outside the Bot's Personal/organization scope, which
  // the next pin save drops. `where` is the scope's name.
  pinsOutOfScope: (where: string, projects: string): string =>
    `Pinned outside ${where}: ${projects}. Changing pinned projects unpins them.`,
  instructions: 'Instructions',
  instructionsHelp:
    'Prefilled from the orchestration template and the template’s job, which follow the name and description until you edit them.',
} as const;

/**
 * The conversational New Bot setup (CAN-10617): the Bot's own lines, as the
 * onboarding bot steps say them, and the step controls.
 */
export const NEW_BOT_SETUP_COPY = {
  hello: 'Hi! Let’s make me yours: give me a name and a face.',
  askJob: 'What should I start? Pick a template, or describe my job below.',
  nameHint: 'Or type a name for me…',
  jobHint: 'Or describe my job, e.g. Fix failing CI on my pull requests',
  afterSetupHint: (name: string): string => `Message ${name}…`,
  namePlaceholder: 'Name your Bot',
  chooseAvatar: 'Choose avatar',
  continue: 'Continue',
  templates: 'Templates',
  pickTemplate: (templateName: string): string =>
    `Use the ${templateName} template.`,
  creating: 'Setting myself up…',
  done: (name: string, job: string): string =>
    `Done. I’m **${name}**. My job: ${job}`,
  editIdentity: 'Edit name and avatar',
  editJob: 'Edit job',
  saving: 'Saving…',
  stepCurrent: (step: number): string => `Step ${String(step)}`,
  stepDone: (step: number): string => `Step ${String(step)}, done`,
  templateChanged: 'This template changed. Pick it again.',
  changedElsewhere: 'This Bot changed somewhere else. Try again.',
  notAvailable: 'New Bot isn’t available here.',
  setupNotFinished:
    'I was created, but part of my setup wasn’t saved. Try again to finish it.',
  tryAgain: 'Try again',
  // CAN-10625: the first job, sent into the new Bot's Primary chat. Fixed
  // copy: it never repeats the job.
  firstJobSending: (name: string): string => `Sending to ${name}…`,
  firstJobNotShown: (name: string): string =>
    `${name} didn’t get this message.`,
  sendAgain: 'Send again',
  // CAN-10626: a chat's create proposal, as one card that opens this setup.
  proposalUnnamed: 'A new Bot',
  setUpProposal: (name: string): string =>
    name === '' ? 'Set up' : `Set up ${name}`,
  openProposalBot: (name: string): string =>
    name === '' ? 'Open' : `Open ${name}`,
  // CAN-10651: Back from a draft with edits asks first.
  discardTitle: 'Discard this new Bot?',
  discardMessage: 'What you entered so far won’t be kept.',
  discard: 'Discard',
  backWhileCreating: 'Creating your Bot…',
} as const;

/** CAN-10622: the New Bot setup's steps 3 (project) and 4 (how I start). */
export const BOT_START_COPY = {
  askProject: 'Which project should I work in?',
  pickProject: 'Pick a project',
  editProject: 'Change project',
  noProjects: 'No projects yet. Add one, then pin it here.',
  pinFailed: 'I couldn’t pin that project. Try again.',
  askStart: 'How should I start working?',
  askStartTemplate:
    'How should I start working? I’ve ticked what this job usually needs. Change anything, then turn me on.',
  askStartSuggested:
    'How should I start working? I’ve ticked what I suggest for this job. Change anything, then turn me on.',
  askStartTyped:
    'How should I start working? Besides your messages, I can run on a schedule or start when something happens.',
  messages: 'When you message me',
  messagesLine: 'Chat with me here, from your phone or in Telegram.',
  schedule: 'On a schedule',
  scheduleLine: 'Start on my own, like a summary every weekday at 09:00.',
  triggers: 'When something happens',
  triggersLine: 'When something happens on',
  triggersLineWebhook: 'or a',
  webhook: 'webhook',
  sourcesLabel: 'Where I start from',
  routineHeading: 'What I’ll run',
  routineLoading: 'Reading my routine…',
  routineUnreadable: 'I couldn’t read my routine. Try again in a moment.',
  routineHeld:
    'Turn on starts only this routine. Any other routine from my template stays off in Triggers.',
  routineNew: 'Turn on adds this routine to my Schedules.',
  turnOn: 'Turn on',
  turningOn: 'Turning on…',
  changeLater: 'You can change this anytime in my settings.',
  finishSetup: (source: string): string =>
    `Finish setting up ${source}, or skip it.`,
  skipSource: (source: string): string => `Skip ${source}`,
  startsWhen: 'Starts when: ',
  editStart: 'Edit how I start',
  closing: 'All set. Tell me what to change anytime.',
  parts: { schedule: 'Schedule', triggers: 'Triggers', telegram: 'Telegram' },
  failed: {
    refused: 'wasn’t saved.',
    unknown: 'may not have saved: I didn’t hear back.',
    unreadable: 'wasn’t saved: I couldn’t read what’s there now.',
    not_applied: 'didn’t save as chosen.',
  },
  githubSetup: {
    title: 'GitHub needs a project',
    line: 'Pick the project whose pull requests start me.',
  },
  gmailNote: 'New email starts me once Gmail is connected in Claude.',
  gmailConnect: 'Connect Gmail in Claude',
  /** Telegram's one event in step 4 (CAN-10623). */
  telegramMessages: 'Telegram messages',
  telegramChecking: 'Checking your Telegram connection…',
} as const;

/** Why a field can't be used, as one sentence. */
/** CAN-10100: a Bot's Work at once in Bot settings. */
export const BOT_WORK_AT_ONCE_COPY = {
  label: 'Work at once',
  description:
    'How many tasks this Bot can work on at the same time. Lowering it doesn’t stop tasks already running.',
  /** What the skeleton announces while the value is read. */
  loading: 'Loading Work at once',
  loadFailed: 'Couldn’t load how many tasks this Bot works on at once.',
  unreadable:
    'Couldn’t save Work at once, because this Bot’s settings file couldn’t be read. Try again.',
} as const;

/** CAN-10174: a custom Bot's Resume after usage limits switch. */
export const BOT_RESUME_AFTER_USAGE_LIMITS_COPY = {
  label: 'Resume after usage limits',
  description: 'Continue on its own after a usage limit clears.',
  /** What the skeleton announces while the value is read. */
  loading: 'Loading Resume after usage limits',
  loadFailed: 'Couldn’t load whether this Bot resumes after usage limits.',
  unreadable:
    'Couldn’t save Resume after usage limits, because this Bot’s settings file couldn’t be read. Try again.',
} as const;

/**
 * Bot settings (BOTS-26): the Orchestrator's settings dialog, generalized.
 * Delete (BOTS-27, D6) is refused while the Bot has a running chat; it stops
 * everything else the Bot is doing first, as Archive does, then moves its
 * tasks to Archived and deleted; the default Bot can't be deleted. A task
 * it started in one of the person's projects is the person's (CAN-10391):
 * delete neither waits for it nor stops it. A start still held for a free
 * slot is dropped once the Bot is archived.
 */
export const BOT_SETTINGS_COPY = {
  settings: 'Bot settings',
  generalTab: 'General',
  readOnlyTitle: 'Read-only here',
  readOnlyBody: 'Change this Bot’s settings in the app on your computer.',
  saveFailedTitle: 'Couldn’t save this Bot',
  deleteTitle: 'Delete Bot',
  deleteDescription:
    'Stops this Bot’s own work and moves its tasks to Archived and deleted. Restore one there to bring the Bot back.',
  deleteAction: 'Delete Bot',
  deleteConfirmTitle: 'Delete this Bot?',
  deleteConfirmBody:
    'This stops the Bot’s own work: its workflow runs, queued messages and watchers. Its schedules, and workflows that run it, are turned off. Its tasks move to Archived and deleted, where restoring one brings the Bot back with its settings, instructions and memory. A Bot with a running chat can’t be deleted until the chat finishes. Tasks it started in your projects keep running; ones still waiting for a free slot won’t start.',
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
 * Settings' Always allow Bot changes (CAN-9953). A consent: it names every
 * Bot, and both lists say exactly what `botProposalChangeDecision` does.
 * Change them together. Adding, changing, pausing and removing routines
 * never asks, whatever this switch says, so that is said only in the
 * description; a wake check is still a proposal and is listed.
 */
export const BOT_ALWAYS_ALLOW_COPY = {
  label: 'Always allow Bot changes',
  description:
    "Agents can change all your Bots without asking you each time. Adding, changing, pausing and removing routines doesn't ask either way.",
  covered: {
    title: 'No longer asks',
    items: [
      'New Bots',
      "Any Bot's name, description, avatar, instructions and sidebar placement, and unpinning its projects",
    ],
  },
  asks: {
    title: 'Still asks every time',
    items: [
      'Pinning a project, and new Bots with pins or a first message',
      'Wake checks on a routine',
      'Instructions for a Bot whose routines have their own approval mode, plugins or permissions',
      "Anything proposed during a routine's run",
    ],
  },
  personOnly: 'Only you can delete or share a Bot.',
  failed: {
    load: {
      title: "Couldn't read this setting",
      body: 'Agents may still change Bots without asking. Restart the app and try again.',
    },
    save: {
      title: "Couldn't change this setting",
      body: 'It stays as shown. Try again.',
    },
  },
} as const;

/** Why a Bot settings Save failed, as one sentence. */
export const BOT_SETTINGS_FAILURE_COPY = {
  name_conflict: 'Another Bot already uses this name.',
  unknown_project: 'A pinned project is no longer available.',
  revision_conflict:
    'This Bot changed somewhere else. Its settings were reloaded; check them and save again.',
  experiment_off: "Bots aren't available.",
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
  experiment_off: "Bots aren't available.",
  offline: 'The Bot may not have been created. Try again.',
  fallback: 'The Bot wasn’t created. Try again.',
} as const;

/** Why a Create failed, as one sentence. */
export function newBotFailureCopy(reason: BotsWriteFailureReason): string {
  switch (reason) {
    case 'name_conflict':
    case 'unknown_project':
    case 'experiment_off':
    case 'offline':
      return NEW_BOT_FAILURE_COPY[reason];
    default:
      return NEW_BOT_FAILURE_COPY.fallback;
  }
}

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
 * A Bot task held until its Bot has a free slot (CAN-10290, Sergii's design
 * 2026-12-16): one quiet line in its chat and a quiet row status. Waiting is
 * a state, not a failure, so nothing here reads as an error.
 */
export const BOT_HELD_TASK_COPY = {
  title: 'Waiting for a free slot',
  limit: (workAtOnce: number): string =>
    `This Bot runs ${workAtOnce} ${workAtOnce === 1 ? 'task' : 'tasks'} at a time.`,
  change: 'Change',
  changeLabel: 'Change how many tasks this Bot runs at once',
  status: 'Waiting',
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
  experiment_off: "Bots aren't available.",
  offline: 'The change may not have been saved. Try again.',
  archive_in_progress:
    'This Bot is being archived. Try again when it finishes.',
  fallback: 'Try again in a moment.',
} as const;

/** Where a Bot lives: Personal or one organization (CAN-10684). */
export const BOT_SCOPE_COPY = {
  livesIn: 'Lives in',
  // A Bot saved before scopes that nothing places yet.
  notChosen: 'Not chosen yet',
  moveTo: 'Move to…',
  moveTitle: 'Move this Bot to',
  move: 'Move Bot',
  moving: 'Moving…',
  cancel: 'Cancel',
  unpinnedTitle: 'These pinned projects will be unpinned',
  // Asked on the first click of a Bot saved before scopes, when nothing
  // tells which of the person's scopes it belongs to.
  belongsTitle: (name: string): string => `Where does ${name} belong?`,
  belongsDetail:
    'Afterwards it’s listed only where you choose. Its routines and triggers keep running either way.',
  suggestedFromPins: (where: string): string =>
    `Suggested: pinned to projects in ${where}`,
  moveFailed: 'Couldn’t move this Bot. Close this and try again.',
} as const;

/** Publish update's "what changed" for a shared Bot (CAN-10655). */
export const BOT_PUBLISH_CHANGES_COPY = {
  unavailable:
    'Couldn’t load what changed. Publishing sends the Bot as it is now.',
  none: 'Nothing that people see changed.',
  name: 'Name',
  renamed: (before: string, after: string): string => `${before} → ${after}`,
  details: 'Description and icon',
  edited: 'Edited',
  instructions: 'Instructions',
  seeChanges: 'See changes',
  hideChanges: 'Hide changes',
  pluginsAdded: 'Plugins added',
  pluginsUpdated: 'Plugins updated',
  pluginsRemoved: 'Plugins removed',
  routinesAdded: 'Routines added',
  routinesChanged: 'Routines changed',
  routinesRemoved: 'Routines removed',
  other: 'Other details',
  otherDetail: 'Settings that aren’t listed here changed',
} as const;

/**
 * CAN-10682: Hide from sidebar's choice to pause a Bot's routines and
 * triggers, its Paused mark and Resume.
 */
export const BOT_PAUSE_COPY = {
  hideTitlePrefix: 'Hide',
  hideChoices: 'What happens to its work',
  hideAndPause: 'Hide and pause its routines and triggers',
  hideAndPauseDetail:
    'Nothing runs until you resume it from the Bot’s settings.',
  hideOnly: 'Hide only',
  hideOnlyDetail: 'Its routines and triggers keep running in the background.',
  hide: 'Hide',
  cancel: 'Cancel',
  pausedTitle: 'Paused',
  pausedDetail: 'Its routines and triggers don’t run.',
  // A pause whose schedules weren't all turned off yet (main retries it at
  // the next start, or Try again now).
  pauseUnfinishedDetail:
    'Pausing didn’t finish, so some routines may still run.',
  pauseAgain: 'Try again',
  resume: 'Resume',
  rowPaused: 'Paused',
  pauseFailed: 'Couldn’t pause this Bot. Try again.',
  resumeFailed: 'Couldn’t resume this Bot. Try again.',
} as const;

/** Share a Bot (CAN-9525). */
export const BOT_SHARE_COPY = {
  // CAN-9529: a newer version of a shared Bot's copy.
  updateAvailable: 'Update available',
  // CAN-10655: the notice names the change and what Update keeps.
  newVersion: (name: string): string => `New version of ${name}`,
  newVersionDetail:
    'Its creator published an update. Your copy stays as it is until you update.',
  // CAN-10655: `source-gone`, the share stopped or this account can't see it.
  noUpdates: (name: string): string =>
    `${name} isn’t getting updates right now. Its creator may have stopped sharing it, or you may have lost access. Your copy keeps working.`,
  ok: 'OK',
  reviewUpdate: 'Review update',
  notNow: 'Not now',
  share: 'Share…',
  neverShared: 'Memory, chats and logins are never shared.',
  instructions: 'Instructions',
  instructionsEmpty: 'No instructions yet.',
  pluginCount: (count: number): string =>
    count === 1 ? '1 plugin' : `${String(count)} plugins`,
  // With a GitHub source listed. A saved plugin list can't tell that a
  // repository is private, so the person checks the names (CAN-9924).
  pluginSourcesVisible:
    'People who open this Bot can see these names and sources, including any private repository names.',
  // Neutral counts, as for plugins: adding a shared Bot's routines on the
  // other side is CAN-9833, so this copy promises nothing about them.
  routineCount: (count: number): string =>
    count === 1 ? '1 routine' : `${String(count)} routines`,
  workflowRoutines: 'Workflow routines',
  // The whole text travels; only the values set on the routine stay behind.
  workflowTextShared:
    'Each workflow’s whole text is shared, including its prompts and default values. Values you set on a routine aren’t shared, only their names.',
  notIncluded: 'Not included',
  exclusionReason: {
    'local-only': 'only on this computer',
    // Its marketplace may be removed, or never or badly loaded: the place to
    // look is the same, and Share never loads the list itself.
    'not-in-catalog':
      'not in this computer’s plugin list. Check your marketplaces in Customize',
    'not-set-up': 'not set up yet',
    'project-target': 'sends to one task',
    'if-command': 'has a custom condition',
    'one-time': 'runs only once',
    // A workflow routine travels (CAN-9550) unless its workflow is in a
    // project or the cloud, came from a share, can't be read, or isn't set to
    // this Bot. One the install check refuses says why itself.
    workflow: 'runs a workflow that can’t be shared with the Bot',
    'agent-limits':
      'runs with its agent’s limits. Save the workflow yourself to share it',
    'needs-plugin': 'mentions a plugin, which isn’t added with the Bot',
    'plan-only': 'runs in plan mode, which a shared routine can’t keep',
    'approval-mode':
      'sets its own tool approvals, which a shared routine can’t keep',
    'too-many': `over the ${String(SHARED_BOT_MAX_ROUTINES)} routine limit`,
    'not-installable': 'can’t be added on another computer',
  },
  // CAN-10029: every problem in one callout and one table, never one line
  // each. Any problem blocks Share until it is fixed.
  problems: (count: number): string =>
    count === 1
      ? '1 problem to fix before sharing'
      : `${String(count)} problems to fix before sharing`,
  problemsTitle: 'Problems',
  problemWhere: 'Where',
  problemWhat: 'Problem',
  problemLine: (line: number): string => `Line ${String(line)}`,
  problem: {
    'local-path':
      'Looks like a path on this computer. People you share with won’t have it.',
    email: 'Has an email address. Remove it to share this Bot.',
  },
  fixProblemsFirst: 'Fix the problems below to share this Bot.',
  // CAN-10030: AI rewrites flagged lines; nothing is saved until Apply.
  fix: 'Fix',
  fixAll: 'Fix all',
  fixing: 'Fixing…',
  fixReviewTitle: 'Suggested fixes',
  fixBefore: 'Before',
  fixAfter: 'After',
  fixCouldNot: 'Couldn’t fix this line. Edit it in the Bot’s instructions.',
  fixApply: 'Apply fixes',
  fixDiscard: 'Discard',
  fixChanged: 'The instructions changed. Fix again.',
  fixSaveFailed: 'Couldn’t save the instructions.',
  // Fixed copy: it never repeats the instructions or what the model wrote.
  fixErrors: {
    no_access:
      'Fixing needs access to a model. Check your provider in Settings.',
    policy_blocked:
      'Your organization doesn’t allow the model used for small tasks.',
    timeout: 'That took too long. Try again.',
    nothing_to_fix: 'The instructions changed. Review the problems again.',
    failed: 'Couldn’t fix that. Try again.',
  } satisfies Readonly<
    Record<Exclude<BotShareFixFailure, 'cancelled'>, string>
  >,
  review: 'Review',
  preview: 'Preview',
  details: 'Details',
  previewTitle: (name: string): string => `${name} instructions`,
  instructionLines: (count: number): string =>
    count === 1 ? '1 line' : `${String(count)} lines`,
  instructionsOnly: 'Instructions only',
  sharedWithIt: 'Shared with it',
  // CAN-9924 rule O: the repositories themselves, which may be private.
  gitHubSources: (repos: readonly string[]): string =>
    `People who open this Bot can see its plugin sources: ${repos.join(', ')}.`,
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
  archiveAnywayKeepsShare:
    'Archive anyway leaves any sharing as it is. Anyone it was shared with may still have it.',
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
  // Where a plugin or skill comes from, when it isn't a GitHub repository.
  source: {
    builtIn: 'Built in',
    codexCatalog: 'Codex catalog',
    otherCodex: 'Another Codex marketplace',
  },
  routines: 'Routines',
  // CAN-9833 and CAN-9819: a routine runs only once the person turns it
  // on, in the Add dialog's "Turn on routines" or later in the app.
  routinesArrivePaused: 'Each routine runs only after you turn it on.',
  // CAN-9550: what a workflow routine runs, the same in Share, in Add and on
  // the Bot's page.
  workflowRoutines: 'Workflow routines',
  workflowSteps: (steps: readonly string[]): string =>
    `Uses: ${steps.join(', ')}`,
  workflowStep: {
    startChat: 'Start a chat',
    sendMessage: 'Send a message',
    agentPrompt: 'Run an agent prompt',
  },
  workflowInputs: (names: readonly string[]): string =>
    `Inputs set by its creator: ${names.join(', ')}`,
  showWorkflow: 'Show workflow',
  workflowRoutinesArriveOff:
    'They’re added turned off. Review each workflow, then turn its routine on. Times are in your time zone, and inputs start with the workflow’s defaults.',
  // Next to "Turn on routines", which covers chat routines only.
  turnOnRoutinesNotWorkflows:
    'This doesn’t turn on the workflow routines. Each stays off until you review it.',
  neverIncluded: 'Never included',
  // CAN-9819: the Add dialog's consent, ticked by default.
  turnOnRoutines: 'Turn on routines',
  turnOnRoutinesOn: 'They run on their schedules once the Bot is added.',
  turnOnRoutinesOff:
    'They’re added turned off. Review and turn on each one in the Bot’s routines.',
  // After Add: the shared plugins and skills it couldn't install, and which
  // of them were pinned to a commit that couldn't be downloaded (CAN-10045).
  notInstalled: (
    names: readonly string[],
    reviewedUnavailable: readonly string[],
  ): string => {
    const them = names.length === 1 ? 'it' : 'them';
    const reviewed =
      reviewedUnavailable.length === 0
        ? ''
        : names.length === 1
          ? ' The reviewed version of this plugin could not be downloaded.'
          : ` The reviewed ${reviewedUnavailable.length === 1 ? 'version' : 'versions'} of ${reviewedUnavailable.join(', ')} could not be downloaded.`;
    return `Couldn’t install ${names.join(', ')}.${reviewed} The Bot works without ${them}. Install from Plugins or Skills to use ${them}.`;
  },
} as const;

/**
 * A shared Bot's landing card on the web (CAN-10052): one line of chips that
 * sums up what it carries; each chip opens a dialog with that part in full.
 */
export const SHARED_BOT_LANDING_COPY = {
  chipInstructions: 'Instructions',
  chipPlugins: (count: number): string =>
    count === 1 ? '1 plugin' : `${count} plugins`,
  chipSkills: (count: number): string =>
    count === 1 ? '1 skill' : `${count} skills`,
  chipRoutines: (count: number): string =>
    count === 1 ? '1 routine' : `${count} routines`,
  pluginsTitle: 'Plugins',
  skillsTitle: 'Skills',
  sharedWithTeam: 'Shared with your team',
  sharedWithOrganization: 'Shared with your organization',
  // Said above Add, which names the app.
  addConsent: (addLabel: string): string =>
    `By clicking “${addLabel}”, you get your own copy.`,
  terms: 'Terms',
} as const;

/**
 * An organization's suggested Bot in the member's Bots list (CAN-9818). The
 * row names who suggests it in its tooltip; Turn on opens the normal Add dialog, and Hide
 * takes the row away for this member only.
 */
export const SUGGESTED_BOT_COPY = {
  suggestedBy: (organizationName: string | null): string =>
    organizationName === null || organizationName.trim() === ''
      ? 'Suggested by your organization'
      : `Suggested by ${organizationName}`,
  turnOn: 'Turn on',
  /** The ✓ icon's tooltip; the source line is otherwise only the row's. */
  turnOnTooltip: (source: string): string => `Turn on · ${source}`,
  /** Read with the Bot's name after it. */
  hideSuggestion: 'Hide suggestion',
  /** The preview's Hide suggestion button while it is answered (CAN-10751). */
  hiding: 'Hiding…',
  hideFailed: 'Couldn’t hide this Bot. Try again.',
} as const;

/** A custom Bot's Triggers tab (CAN-10216). */
export const BOT_TRIGGERS_COPY = {
  tab: 'Triggers',
  tabsLabel: 'Trigger source',
  /** New trigger's dialog for one source. */
  add: (count: number): string =>
    count > 1 ? `Add ${String(count)} triggers` : 'Add',
  allAdded: (source: string): string =>
    `All ${source} triggers are already added.`,
  cancel: 'Cancel',
  close: 'Close',
  save: 'Save',
  /** New trigger's GitHub step: pins the picked project, then the events. */
  continue: 'Continue',
  /**
   * The add and edit dialogs' titles: fixed words and a source or event
   * name only, never the person's own words.
   */
  dialog: {
    add: (source: string): string => `New ${source} trigger`,
    edit: (event: string): string => `Edit “${event}”`,
  },
  sources: {
    linear: 'Linear',
    github: 'GitHub',
    webhook: 'Webhook',
    gmail: 'Gmail',
  },
  /** A source's heading before it is set up: what it does, verb first. */
  notSetUp: {
    linear: 'Start when Linear issues change',
    github: 'Start when something happens on GitHub',
    webhook: 'Start from any app with a webhook',
    gmail: 'Start when an email arrives',
    telegram: 'Telegram isn’t set up',
  },
  setUpLine: {
    linear: 'Connect Linear and pick which issues I watch.',
    github: 'Pick a project and the events I react to.',
    githubNoPins: 'Pin a project first, then pick the events I react to.',
    /** GitHub with the project picker inline (CAN-10616 P7). */
    githubPickProject: 'Pick a project and the events I react to.',
    webhook: 'Get a URL that any app can call to start me.',
    gmail: 'Turn it on and I start when new mail reaches your inbox.',
  },
  setUpAction: {
    linear: 'Connect Linear',
    github: 'Turn on',
    webhook: 'Create URL',
    gmail: 'Turn on',
  },
  events: {
    assigned: 'Assigned',
    mentioned: 'Mentioned',
    labelled: 'Labelled',
    ci_failed: 'CI failed',
    pr_merged: 'PR merged',
    review_requested: 'Review requested',
    call: 'Webhook call',
    new_mail: 'New email',
  },
  /**
   * CAN-10493: a source not set up on a Bot made from a template. The
   * template's name is the catalog's, never typed by a person.
   */
  suggestedBy: (templateName: string, events: readonly string[]): string =>
    `Suggested by ${templateName}: ${events.join(', ')}`,
  /** GitHub's event lines, before any project is pinned. */
  pinnedProjects: 'its pinned projects',
  webhookAvailableSoon: 'Available soon',
  webhookUrlLoading: 'Loading the webhook URL',
  webhookUrlNone: 'This URL no longer works.',
  copyUrl: 'Copy URL',
  regenerateUrl: 'Regenerate URL',
  regenerate: 'Regenerate',
  regenerateTitle: 'Regenerate URL?',
  regenerateBody: 'Anything using the old URL stops working.',
  moreActions: 'More actions',
  changeLabel: 'Change label',
  labelPicker: 'Label',
  remove: 'Remove',
  removeTitle: {
    linear: 'Remove the Linear trigger?',
    github: 'Remove the GitHub trigger?',
    webhook: 'Remove the webhook trigger?',
    gmail: 'Remove the Gmail trigger?',
  },
  removeBody: 'Events from it stop reaching this Bot.',
  copied: 'Copied',
  clickToCopy: 'Click to copy',
  copyFailed: 'Couldn’t copy',
  loading: 'Loading triggers',
  loadFailed: 'Couldn’t load this Bot’s triggers.',
  unreadable:
    'Couldn’t save, because this Bot’s settings file couldn’t be read. Try again.',
  saveFailed: 'The change wasn’t saved. Try again.',
  /** The inline project picker's placeholder (CAN-10616 P7). */
  pickProject: 'Pick a project',
  /** The inline project picker's pin was refused (CAN-10616 P7). */
  pinFailed: 'The project wasn’t pinned. Try again.',
  /** Where triggers can't be changed: web Remote Control (CAN-10466). */
  readOnly: {
    title: 'Read-only here',
    body: 'Change this Bot’s triggers in the app on your computer.',
    setUpLine: 'Set it up in the app on your computer.',
    webhookUrlSet: 'A URL is set. Copy it in the app on your computer.',
    webhookUrlNotSet: 'No URL yet.',
    off: 'Bot triggers are off on your computer.',
    unsupported:
      'Update the app on your computer to see this Bot’s triggers here.',
    gmailUnknown: 'Gmail settings can’t be shown for this computer.',
    /** A filter field with nothing set. */
    notSet: 'Not set',
  },
  /** Setting this computer up from the Linear and Webhook tabs (CAN-10271). */
  thisComputer: {
    line: 'Linear and webhooks reach your Bots through this computer. Set it up once to continue.',
    action: 'Set up this computer',
    busy: 'Setting up…',
    retry: 'Try again',
    confirmTitle: 'Set up this computer?',
    confirmBody: (appName: string, allowsUpdates: boolean): string =>
      `Your other devices and ${appName} agents can then reach and control this computer, including running commands.${allowsUpdates ? ' Your other devices can also install its app updates.' : ''} You can turn this off in Settings, under Remote control.`,
    confirm: 'Set up',
  },
  /** The Linear tab's connection for this computer (CAN-10221). */
  linear: {
    turnOn: 'Turn on',
    connectAgain: 'Connect again',
    connectHere: 'Connect this computer',
    connecting: 'Opening Linear…',
    /** Stops waiting for the browser (CAN-10457). */
    cancel: 'Cancel',
    retry: 'Try again',
    signedOut:
      'Log in first, then connect Linear and pick which issues I watch.',
    /** Signed out, where this window can log in (CAN-10689). */
    logIn: 'Log in',
    logInTitle: 'Log in to connect Linear',
    logInToast: 'You’re logged in. You can connect Linear now.',
    loadFailed: 'Couldn’t check your Linear connection.',
    unavailable: 'Linear isn’t available for your account.',
    /** Only where the host can't set this computer up in place. */
    notPaired:
      'Linear can’t reach this computer yet. Set it up for agents in Settings.',
    continueInBrowser: 'Finish connecting to Linear in your browser.',
    /** Around the linked workspace's name, which is shown masked. */
    connectedTo: ['Connected to ', ' in Linear.'] as const,
    connectedAnyWorkspace: 'Connected to Linear.',
    disconnect: 'Disconnect',
    disconnecting: 'Disconnecting…',
    disconnectTitle: 'Disconnect Linear?',
    disconnectBody:
      'Linear events stop starting your Bots on this computer. You can connect again at any time.',
    needsAttention: 'Your Linear connection needs attention.',
    /** The Linear app's name in a workspace: its assignee and installs. */
    appName: LINEAR_APP_NAME,
    askAdminAnyWorkspace: `Ask a Linear admin to install the ${LINEAR_APP_NAME} app.`,
    /** Around the workspace's name, which is shown masked. */
    askAdmin: [
      `Ask a Linear admin to install the ${LINEAR_APP_NAME} app in `,
      '.',
    ] as const,
    /** Around the other computer's name, which is shown masked. */
    elsewhere: ['Linear starts Bots on ', '.'] as const,
    moveBody: [
      'Bots on ',
      ' stop getting Linear events. Pick the same workspace in Linear to move it here.',
    ] as const,
    notConnectedNotice:
      'Linear events won’t start this Bot until Linear is connected.',
    moveTitle: 'Move Linear to this computer?',
    move: 'Move',
    refusals: {
      computer_not_paired:
        'This computer isn’t paired for agents, so Linear can’t reach it.',
      too_many_attempts:
        'Too many connection attempts. Try again in a few minutes.',
      failed: 'Couldn’t start connecting to Linear. Try again.',
      not_finished: 'Linear didn’t finish connecting. Try again.',
      disconnect_failed: 'Couldn’t disconnect Linear. Try again.',
    },
    sharedHandle:
      'Its name has no letters or numbers, so other such Bots share this too.',
  },
  /**
   * The Telegram tab (CAN-10499). Telegram's own states (paused, needs
   * attention, unavailable, not listening) use the Connections page's words.
   */
  telegram: {
    tab: 'Telegram',
    answer: 'Answer Telegram messages',
    turnOn: 'Turn on',
    turningOn: 'Turning on…',
    retry: 'Try again',
    loadFailed: 'Couldn’t check your Telegram connection.',
    /** Around the Telegram account's name. */
    unknownComputer: ['Telegram connected as ', '.'] as const,
    /** Around the account's name, then the computer. */
    ready: ['Connected as ', ' on '] as const,
    thisComputer: 'this computer',
    /** Web Remote Control, when the computer is too old to say. */
    answersUnknown: 'Update the app on your computer to see this here.',
    /** The setup steps (T6) and the ready tab's worked example (T9). */
    steps: {
      notSetUpLine:
        'Telegram reaches your Bots through this computer. Set it up once to continue.',
      connectTitle: 'Connect Telegram',
      /** Around the Bot's name. */
      connectLine: [
        'Link your Telegram account so you can message ',
        ' from your phone.',
      ],
      connectWaiting:
        'Finish in Telegram: tap Start. This page updates by itself.',
      connect: 'Connect Telegram',
      connecting: 'Opening Telegram…',
      waiting: 'Waiting for Telegram…',
      connectFailed: 'Telegram wasn’t connected. Try again.',
      elsewhereShared: 'Telegram goes to your other computer',
      /** Followed by the computer's name. */
      elsewhereNamed: ['Telegram goes to '],
      /** Around the Bot's name. */
      elsewhereLine: ['Send it here so ', ' can answer on this computer.'],
      /** Web Remote Control: after the Bot's name, around its computer's. */
      elsewhereControlled: [' runs on ', ', so it doesn’t get these messages.'],
      sendHere: 'Send Telegram here',
      sending: 'Moving…',
      moveFailed: 'Telegram wasn’t moved. Try again.',
      moveConfirmTitle: 'Send Telegram to this computer?',
      moveConfirmBody: (otherName: string | null): string =>
        `Telegram messages will come here instead of ${otherName ?? 'your other computer'}. Bots on that computer stop answering them.`,
      moveConfirm: 'Send here',
      pausedHereTitle: 'Telegram is paused on this computer',
      pausedHereLine: 'Turn it on so Bots here can answer Telegram messages.',
      pausedTitle: 'Telegram is paused',
      attentionTitle: 'Telegram needs attention',
      unavailableTitle: 'Telegram isn’t available',
      unknownTitle: 'Telegram is connected',
      loadFailedTitle: 'Couldn’t check Telegram',
      manage: 'Manage in Connections',
      cancel: 'Cancel',
      theBot: 'the Telegram bot',
      messageIntro: 'Message ',
      /** Each after the Bot's name. */
      exampleReplies: ' replies',
      exampleKeeps: ' keeps answering until you name another Bot',
      /** The example's first message: the Bot's name, then this. */
      exampleHi: ', hi',
      exampleNext: 'what’s next?',
      groupIntro: 'In a group, mention ',
      groupOutro: ' first.',
    },
  },
  /**
   * The Gmail tab (CAN-10507). The status line only ever names fixed kinds
   * from the computer's poller (CAN-10506), never mail or filter text.
   */
  gmail: {
    eventLine:
      'New email that matches the filter below starts this Bot. Anyone can send email, so these runs are read only.',
    /** New trigger's checkbox: the filter is set in the row's Edit. */
    addLine:
      'New email that matches its filter starts this Bot. Anyone can send email, so these runs are read only.',
    filterTitle: 'Filter',
    from: 'From',
    fromLine: 'Addresses or @domain, separated by commas. Empty means anyone.',
    fromPlaceholder: 'name@example.com, @example.com',
    subject: 'Subject has',
    subjectLine: 'Words the subject must contain.',
    subjectPlaceholder: 'invoice',
    label: 'Label',
    labelLine:
      'One Gmail label. Each computer checks up to 5 labels across its Bots.',
    labelPlaceholder: 'Label name',
    errors: {
      fromInvalid: 'Use email addresses or @domain, separated by commas.',
      fromTooMany: 'Use up to 20 addresses.',
      subjectInvalid: 'Use words of up to 80 characters.',
      subjectTooMany: 'Use up to 10 words.',
      labelInvalid:
        'Use one label of up to 80 characters, without quotation marks.',
    },
    connect: 'Connect Gmail in Claude',
    checkAgain: 'Check again',
    checking: 'Checking…',
    needsBotModes:
      'Gmail triggers need Bot modes, which aren’t available on this computer yet.',
    usageLimit: 'Gmail checks are paused until your Claude usage limit resets.',
    unchecked:
      'Gmail hasn’t been checked yet. It’s checked every 10 minutes while the app is open.',
    checked: (ago: string): string =>
      `Gmail was checked ${ago}. It’s checked every 10 minutes while the app is open.`,
    stale: (ago: string): string => `Gmail was last checked ${ago}.`,
    /** The check's age in its first minute. */
    justNow: 'just now',
    notLinked:
      'Gmail isn’t connected in Claude, or you aren’t logged in to Claude.',
    noGmailTool:
      'Gmail is connected in Claude, but its search isn’t available.',
    ownSignIn:
      'Gmail triggers need your own Claude login. They don’t work with AI Credits or a gateway.',
    apiKey:
      'Gmail triggers don’t work while a Claude API key is set. Use your Claude login instead.',
    modelBlocked:
      'Can’t check Gmail, because the model it uses isn’t allowed for your account.',
    unreadable: 'Couldn’t read Gmail’s answer.',
    failed: 'Couldn’t check Gmail.',
    failing: 'Trying again every 30 minutes.',
    caughtUp: 'Caught up on email from while the app was closed.',
    skipped: 'Some emails were skipped: too many at once.',
    labelsOverLimit:
      'More than 5 labels are in use on this computer, so some aren’t checked.',
    searchFailed: 'One Gmail search failed this time.',
    checkedMomentsAgo:
      'Gmail was checked moments ago. Try again in a couple of minutes.',
    checkFailed: 'Couldn’t check Gmail. Try again.',
  },
} as const;

/**
 * A Bot's conversations (CAN-10248): its Primary chat, pinned first under a
 * stable role name that a generated title never replaces (the wording the
 * mobile app's Primary chat row uses), and its other chats, Tasks and
 * messaging channel conversations, found from the Bot page.
 */
export const BOT_CONVERSATIONS_COPY = {
  primaryChat: 'Primary chat',
  primaryChatDetail: 'Your ongoing conversation',
  open: 'Conversations',
  panelLabel: (botName: string): string => `${botName} conversations`,
  searchLabel: 'Search conversations',
  searchPlaceholder: 'Search conversations',
  filterLabel: 'Show',
  filterAll: 'All',
  filterChats: 'Chats',
  filterTasks: 'Tasks',
  filterChannels: 'Channels',
  filterAttention: 'Needs you',
  sourceChat: 'Chat',
  sourceTask: 'Task',
  /** A Task's chat count in its row, when it has more than one. */
  taskChats: (count: number): string => `${count} chats`,
  noMatches: 'No conversations match.',
  /** The row closing a list capped to its most recent conversations. */
  showAll: 'Show all conversations',
  /** How many conversations that row holds back. */
  hiddenCount: (count: number): string => `${count} more`,
  /** A conversation's ••• menu beside its row. */
  rowActions: 'Conversation actions',
  /** A conversation tab's menu: takes the tab off the strip, archives nothing. */
  closeTab: 'Close tab',
  archive: 'Archive',
  working: 'Working',
  unread: 'Unread',
  needsAttention: 'Needs your answer',
  /** A conversation tab whose chat asks the person something: the grid's own label. */
  questionWaiting: 'Question waiting',
  /**
   * What the ⌄'s dot stands for, spoken after its name: the other
   * conversations with something new, a waiting answer outranking unread
   * replies.
   */
  countLabel: (count: number, needsAttention: boolean): string =>
    needsAttention
      ? `${count} ${count === 1 ? 'needs' : 'need'} you`
      : `${count} unread`,
} as const;

/**
 * A custom Bot's Schedules tab (CAN-10489 slice 2, CAN-10510): the routines
 * that start this Bot on a schedule, as `BotSchedulesPanel` lists them.
 */
export const BOT_SCHEDULES_COPY = {
  tab: 'Schedules',
  loading: 'Loading schedules',
  loadFailed: 'Couldn’t load this Bot’s schedules.',
  /** The computer answered that Bots are off there (web Portal). */
  off: 'Bots are off on your computer.',
  emptyTitle: 'No schedules yet',
  /** Where schedules can't be changed: web Remote Control. */
  readOnly: {
    title: 'Read-only here',
    body: 'Change this Bot’s schedules in the app on your computer.',
    /** The computer is older and doesn't serve the read (CAN-10513). */
    unsupported:
      'Update the app on your computer to see this Bot’s schedules here.',
  },
  timeZone: (zone: string): string => `Times are in ${zone}.`,
  /** A one-time schedule's date and time, as `formatOneTimeTrigger` says it. */
  once: (when: string): string => `Once, ${when}`,
  onceUnknownTime: 'Once',
  unknownSchedule: 'This schedule can’t be shown here',
  statusOn: 'On',
  statusOff: 'Off',
  held: {
    'shared-bot': 'Came with a shared Bot',
    'bot-template': 'Came with the Bot’s template',
    other: 'Needs your review',
  },
  waitingForUsageLimit: 'Waiting for usage limits to reset',
  waitingForCredits: 'Waiting for credits',
  next: (when: string): string => `Next: ${when}`,
  lastRun: {
    success: (age: string): string => `Last ran ${age}`,
    failure: (age: string): string => `Last run failed ${age}`,
    skipped: (age: string): string => `Last run skipped ${age}`,
    canceled: (age: string): string => `Last run canceled ${age}`,
  },
  deleteTitle: 'Delete this schedule?',
  deleteBody: 'It stops running, and it’s removed from Workflows.',
  /** The editor's preset picker (CAN-10511). */
  picker: {
    repeats: 'Repeats',
    hourly: 'Every hour',
    daily: 'Every day',
    weekdays: 'Every weekday',
    weekly: 'Every week',
    custom: 'Custom',
    // Custom's own field, where a host shows none of its own.
    cron: 'Cron expression',
    cronHint:
      'Minute, hour, day of month, month, day of week. Example: 0 9 * * 1-5',
    day: 'Day',
    time: 'Time',
    days: [
      'Sunday',
      'Monday',
      'Tuesday',
      'Wednesday',
      'Thursday',
      'Friday',
      'Saturday',
    ],
  },
} as const;
