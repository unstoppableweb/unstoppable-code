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
  newBotMore: 'More ways to make a Bot',
  newFromTemplate: 'New from template',
  archivedBots: 'Archived Bots',
  noArchivedBots: 'No archived Bots.',
  pageUnavailable: 'Bots are not available right now.',
  listFailed: "Couldn't load Bots",
  searchPlaceholder: 'Search Bots',
  resultCount: (count: number): string =>
    `${count} ${count === 1 ? 'Bot' : 'Bots'}`,
  projectFilterTitle: 'Project',
  projectFilterAny: 'Any project',
  defaultBadge: 'Default',
  workflowCountInBot: (count: number, botName: string): string =>
    `${count} ${count === 1 ? 'workflow runs' : 'workflows run'} in ${botName}.`,
  noMatches: 'No Bots match',
  clearFilters: 'Clear filters',
  rowMenuLabel: 'Bot actions',
  openSettings: 'Settings',
  searchHistory: 'Search history',
  rowOpening: 'Opening',
  rowUnavailable: 'Unavailable',
  rowUnavailableTooltip:
    'This Bot belongs to an organization you’re no longer in. You can still delete it.',
  pinToTop: 'Pin to top',
  unpinFromTop: 'Unpin from top',
  pinToProject: 'Pin to project',
  noProjects: 'No projects yet',
  hideFromSidebar: 'Hide from sidebar',
  unpinFromProject: 'Unpin from this project',
  unpinBotFromProject: (name: string): string => `Unpin ${name} Bot`,
  sectionMenuLabel: 'More actions for Bots',
  hiddenBotsSection: 'Hidden Bots',
  noHiddenBots: 'No hidden Bots',
  writePending: 'Saving this change',
  writeFailedTitle: 'Couldn’t update this Bot',
  dismissWriteFailure: 'Dismiss',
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
  chatsUnavailableTitle: 'This Bot’s chats aren’t available here yet',
  chatsUnavailableBody:
    'Open the Bot on your computer to read and send its chats.',
  showInList: 'Show in Bots list',
} as const;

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
  pinsNone: 'None',
  pinsOutOfScope: (where: string, projects: string): string =>
    `Pinned outside ${where}: ${projects}. Changing pinned projects unpins them.`,
  pinsOwnerUnread: (projects: readonly string[]): string =>
    projects.length === 1
      ? `This Bot isn’t using ${projects.join('')} because the project’s owner can’t be read. The project stays pinned and counts again once its workspace.json can be read.`
      : `This Bot isn’t using these projects because their owners can’t be read: ${projects.join(', ')}. They stay pinned and count again once each workspace.json can be read.`,
  instructions: 'Instructions',
  instructionsHelp:
    'Prefilled from the orchestration template and the template’s job, which follow the name and description until you edit them.',
} as const;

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
    `Done. I'm **${name}**. My job description: “${job}”`,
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
  firstJobSending: (name: string): string => `Sending to ${name}…`,
  firstJobNotShown: (name: string): string =>
    `${name} didn’t get this message.`,
  sendAgain: 'Send again',
  proposalUnnamed: 'A new Bot',
  setUpProposal: (name: string): string =>
    name === '' ? 'Set up' : `Set up ${name}`,
  openProposalBot: (name: string): string =>
    name === '' ? 'Open' : `Open ${name}`,
  discardTitle: 'Discard this new Bot?',
  discardMessage: 'What you entered so far won’t be kept.',
  discard: 'Discard',
  backWhileCreating: 'Creating your Bot…',
} as const;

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
  telegramMessages: 'Telegram messages',
  telegramChecking: 'Checking your Telegram connection…',
} as const;

export const BOT_WORK_AT_ONCE_COPY = {
  label: 'Work at once',
  description:
    'How many tasks this Bot can work on at the same time. Lowering it doesn’t stop tasks already running.',
  loading: 'Loading Work at once',
  loadFailed: 'Couldn’t load how many tasks this Bot works on at once.',
  unreadable:
    'Couldn’t save Work at once, because this Bot’s settings file couldn’t be read. Try again.',
} as const;

export const BOT_RESUME_AFTER_USAGE_LIMITS_COPY = {
  label: 'Resume after usage limits',
  description: 'Continue on its own after a usage limit clears.',
  loading: 'Loading Resume after usage limits',
  loadFailed: 'Couldn’t load whether this Bot resumes after usage limits.',
  unreadable:
    'Couldn’t save Resume after usage limits, because this Bot’s settings file couldn’t be read. Try again.',
} as const;

export const BOT_SETTINGS_COPY = {
  settings: 'Bot settings',
  description: 'Description (optional)',
  readOnlyBody: 'These settings are read-only. Edit them in the desktop app.',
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

export const BOT_SETTINGS_FAILURE_COPY = {
  name_conflict: 'Another Bot already uses this name.',
  unknown_project: 'A pinned project is no longer available.',
  revision_conflict:
    'This Bot changed somewhere else. Its settings were reloaded; check them and save again.',
  experiment_off: "Bots aren't available.",
  offline:
    'The change may not have been saved. Check the settings and try again.',
  settings_unreadable:
    'Couldn’t save how long to keep chats, because this Bot’s settings file couldn’t be read. Your other changes were saved.',
  fallback: 'The change wasn’t saved. Try again.',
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

export const NEW_BOT_FAILURE_COPY = {
  name_conflict: 'Another Bot already uses this name.',
  unknown_project: 'A pinned project is no longer available.',
  experiment_off: "Bots aren't available.",
  offline: 'The Bot may not have been created. Try again.',
  fallback: 'The Bot wasn’t created. Try again.',
} as const;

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

export const MIGRATE_TO_BOT_COPY = {
  action: 'Migrate into a Bot',
  title: 'Migrate into a Bot',
  bodyAfterTitle:
    'moves into a new Bot of its own in the Bots list, and the task is archived. The Bot’s chat then has a handoff from this task as a draft for you to send. You can restore the task from Archived and deleted.',
  archiveIntoPrefix: 'Archive into',
  pendingEntryPrefix: 'Still finishing the migration into',
  moreOptions: 'More options',
  confirm: 'Migrate',
  migrating: 'Migrating…',
  tryAgain: 'Try again',
  cancel: 'Cancel',
  failedTitle: 'Couldn’t migrate this task',
  pending: 'Still finishing. Try again to complete it.',
} as const;

export const MIGRATE_TO_BOT_FAILURE_COPY = {
  admission: 'This task can’t be migrated right now.',
  create: 'The Bot wasn’t created. Try again.',
  primary: 'The Bot was created, but its chat isn’t ready. Try again.',
  accept: 'The new Bot is ready, but this task wasn’t archived. Try again.',
  archive: 'The new Bot is ready, but this task wasn’t archived. Try again.',
} as const;

export const MIGRATE_TO_BOT_REASON_COPY = {
  no_conversation: 'This task has no conversation to hand off.',
  handoff_model_unavailable:
    'The handoff summary model isn’t available. Choose another in Settings, then try again.',
  handoff_failed: 'The handoff couldn’t be written. Try again.',
  handoff_too_long:
    'The handoff is too long for a chat draft, so this task wasn’t migrated.',
  instructions_not_saved:
    'The Bot was created, but its instructions weren’t saved. Try again to save them.',
  destination_unavailable:
    'The new Bot or its chat isn’t available, so this task wasn’t archived. Check the Bot, then try again.',
  destination_removed:
    'The new Bot isn’t available anymore. If this task was archived, you can restore it from Archived and deleted.',
  archive_failed:
    'The new Bot is ready, but this task wasn’t archived. Try again.',
  source_removed:
    'Another app action removed this task first. The new Bot is in the Bots list.',
  task_busy:
    'This task is still working, so it wasn’t archived. Try again when it finishes.',
} as const;

export const BOT_ARCHIVE_STEP_LABELS = {
  schedules: 'Schedules',
  workflow_runs: 'Workflow runs',
  queued_messages: 'Queued messages',
  turns: 'Running chats',
  watchers: 'Watchers and wakeups',
} as const;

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

export const BOT_CREATOR_COPY = {
  open: 'Open',
  createdAndMonitoring: (name: string): string =>
    `${name} created this and is monitoring it.`,
  created: (name: string): string => `${name} created this.`,
  createdMonitoringUnknown: (name: string): string =>
    `${name} created this. Monitoring could not be checked.`,
  stopMonitoring: 'Stop monitoring',
  stopFailed: 'Monitoring could not be stopped. Try again.',
} as const;

export const BOT_HELD_TASK_COPY = {
  title: 'Waiting for a free slot',
  limit: (workAtOnce: number): string =>
    `This Bot runs ${workAtOnce} ${workAtOnce === 1 ? 'task' : 'tasks'} at a time.`,
  change: 'Change',
  changeLabel: 'Change how many tasks this Bot runs at once',
  status: 'Waiting',
} as const;

export const BOT_SIGN_IN_COPY = {
  regionLabel: 'Sites that need you to log in',
  title: (site: string): string => `${site} needs you to log in`,
  skipped: (botName: string): string =>
    `${botName} couldn't use it in that run.`,
  openOnComputer: (botName: string): string =>
    `Open ${botName} in the app on your computer to log in.`,
  lastNeeded: (when: string, runTitle: string | null): string =>
    runTitle === null
      ? `Last needed ${when}`
      : `Last needed ${when} in ${runTitle}`,
  dismiss: 'Dismiss',
  markDone: 'Mark done',
  open: 'Open and log in',
  saving: 'Saving',
  failed: "Couldn't save that. Try again.",
  dot: (sites: readonly string[]): string =>
    sites.length === 1
      ? `Needs you to log in to ${sites[0]}`
      : `Needs you to log in to ${sites.length} sites`,
  markedDoneTitle: (site: string): string => `${site} marked done`,
  markedDoneMessage: (botName: string): string =>
    `${botName} uses your login on its next run.`,
  notificationTitle: (botName: string, site: string): string =>
    `${botName} needs you to log in to ${site}`,
  notificationBody: (site: string, runTitle: string | null): string =>
    runTitle === null
      ? `It couldn't use ${site} in its last run.`
      : `It couldn't use ${site} in ${runTitle}.`,
} as const;

export function botSignInSite(origin: string): string {
  try {
    const host = new URL(origin).host;
    return host.startsWith('www.') ? host.slice(4) : host;
  } catch {
    return origin;
  }
}

export const BOT_MONITOR_LIST_COPY = {
  kind: 'Monitor',
  filter: 'Monitors',
  monitoredBy: 'Monitored by',
  unnamedBot: 'a Bot',
  untitledTask: 'Untitled task',
  openTask: 'Open task',
  stopMonitoring: BOT_CREATOR_COPY.stopMonitoring,
  stopFailed: BOT_CREATOR_COPY.stopFailed,
  unchecked: 'Bot monitors could not be checked.',
  noMatch: 'No workflows, watchers or monitors match.',
} as const;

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

export const BOT_SCOPE_COPY = {
  livesIn: 'Lives in',
  notChosen: 'Not chosen yet',
  moveTo: 'Move to…',
  moveTitle: 'Move this Bot to',
  move: 'Move Bot',
  moving: 'Moving…',
  cancel: 'Cancel',
  unpinnedTitle: 'These pinned projects will be unpinned',
  belongsTitle: (name: string): string => `Where does ${name} belong?`,
  belongsDetail:
    'Afterwards it’s listed only where you choose. Its routines and triggers keep running either way.',
  suggestedFromPins: (where: string): string =>
    `Suggested: pinned to projects in ${where}`,
  moveFailed: 'Couldn’t move this Bot. Close this and try again.',
} as const;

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
  pauseUnfinishedDetail:
    'Pausing didn’t finish, so some routines may still run.',
  pauseAgain: 'Try again',
  resume: 'Resume',
  rowPaused: 'Paused',
  pauseFailed: 'Couldn’t pause this Bot. Try again.',
  resumeFailed: 'Couldn’t resume this Bot. Try again.',
} as const;

export const BOT_SHARE_COPY = {
  updateAvailable: 'Update available',
  newVersion: (name: string): string => `New version of ${name}`,
  newVersionDetail:
    'Its creator published an update. Your copy stays as it is until you update.',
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
  pluginSourcesVisible:
    'People who open this Bot can see these names and sources, including any private repository names.',
  routineCount: (count: number): string =>
    count === 1 ? '1 routine' : `${String(count)} routines`,
  workflowRoutines: 'Workflow routines',
  workflowTextShared:
    'Each workflow’s whole text is shared, including its prompts and default values. Values you set on a routine aren’t shared, only their names.',
  notIncluded: 'Not included',
  exclusionReason: {
    'local-only': 'only on this computer',
    'not-in-catalog':
      'not in this computer’s plugin list. Check your marketplaces in Customize',
    'not-set-up': 'not set up yet',
    'project-target': 'sends to one task',
    'if-command': 'has a custom condition',
    'one-time': 'runs only once',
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
  earlierShareCancelled:
    'Your earlier share didn’t finish, so it was cancelled. Share again to share it.',
  deleteAnyway: 'Delete anyway',
  archiveAnyway: 'Archive anyway',
  deleteAnywayForgets:
    'Delete anyway forgets this share on this computer. Anyone it was shared with may keep it.',
  archiveAnywayKeepsShare:
    'Archive anyway leaves any sharing as it is. Anyone it was shared with may still have it.',
  loading: 'Checking what this Bot shares…',
} as const;

export const SHARED_BOT_PREVIEW_COPY = {
  byAuthor: (username: string): string => `by @${username}`,
  showDetails: 'Show details',
  instructions: 'Instructions',
  instructionsEmpty: 'No instructions.',
  needs: 'Needs',
  needsNothing: 'No plugins or skills.',
  needKind: { skill: 'Skill', plugin: 'Plugin' },
  source: {
    builtIn: 'Built in',
    codexCatalog: 'Codex catalog',
    otherCodex: 'Another Codex marketplace',
  },
  routines: 'Routines',
  routinesArrivePaused: 'Each routine runs only after you turn it on.',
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
  turnOnRoutinesNotWorkflows:
    'This doesn’t turn on the workflow routines. Each stays off until you review it.',
  neverIncluded: 'Never included',
  turnOnRoutines: 'Turn on routines',
  turnOnRoutinesOn: 'They run on their schedules once the Bot is added.',
  turnOnRoutinesOff:
    'They’re added turned off. Review and turn on each one in the Bot’s routines.',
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
  addConsent: (addLabel: string): string =>
    `By clicking “${addLabel}”, you get your own copy.`,
  terms: 'Terms',
} as const;

export const SUGGESTED_BOT_COPY = {
  suggestedBy: (organizationName: string | null): string =>
    organizationName === null || organizationName.trim() === ''
      ? 'Suggested by your organization'
      : `Suggested by ${organizationName}`,
  turnOn: 'Turn on',
  turnOnTooltip: (source: string): string => `Turn on · ${source}`,
  hideSuggestion: 'Hide suggestion',
  hiding: 'Hiding…',
  hideFailed: 'Couldn’t hide this Bot. Try again.',
} as const;

export const BOT_TRIGGERS_COPY = {
  tab: 'Triggers',
  tabsLabel: 'Trigger source',
  add: (count: number): string =>
    count > 1 ? `Add ${String(count)} triggers` : 'Add',
  allAdded: (source: string): string =>
    `All ${source} triggers are already added.`,
  cancel: 'Cancel',
  close: 'Close',
  save: 'Save',
  continue: 'Continue',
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
  suggestedBy: (templateName: string, events: readonly string[]): string =>
    `Suggested by ${templateName}: ${events.join(', ')}`,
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
  pickProject: 'Pick a project',
  pinFailed: 'The project wasn’t pinned. Try again.',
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
    notSet: 'Not set',
  },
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
  linear: {
    turnOn: 'Turn on',
    connectAgain: 'Connect again',
    connectHere: 'Connect this computer',
    connecting: 'Opening Linear…',
    cancel: 'Cancel',
    retry: 'Try again',
    signedOut:
      'Log in first, then connect Linear and pick which issues I watch.',
    logIn: 'Log in',
    logInTitle: 'Log in to connect Linear',
    logInToast: 'You’re logged in. You can connect Linear now.',
    loadFailed: 'Couldn’t check your Linear connection.',
    unavailable: 'Linear isn’t available for your account.',
    notPaired:
      'Linear can’t reach this computer yet. Set it up for agents in Settings.',
    continueInBrowser: 'Finish connecting to Linear in your browser.',
    connectedTo: ['Connected to ', ' in Linear.'] as const,
    connectedAnyWorkspace: 'Connected to Linear.',
    disconnect: 'Disconnect',
    disconnecting: 'Disconnecting…',
    disconnectTitle: 'Disconnect Linear?',
    disconnectBody:
      'Linear events stop starting your Bots on this computer. You can connect again at any time.',
    needsAttention: 'Your Linear connection needs attention.',
    appName: LINEAR_APP_NAME,
    askAdminAnyWorkspace: `Ask a Linear admin to install the ${LINEAR_APP_NAME} app.`,
    askAdmin: [
      `Ask a Linear admin to install the ${LINEAR_APP_NAME} app in `,
      '.',
    ] as const,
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
  telegram: {
    tab: 'Telegram',
    answer: 'Answer Telegram messages',
    turnOn: 'Turn on',
    turningOn: 'Turning on…',
    retry: 'Try again',
    loadFailed: 'Couldn’t check your Telegram connection.',
    unknownComputer: ['Telegram connected as ', '.'] as const,
    ready: ['Connected as ', ' on '] as const,
    thisComputer: 'this computer',
    answersUnknown: 'Update the app on your computer to see this here.',
    steps: {
      notSetUpLine:
        'Telegram reaches your Bots through this computer. Set it up once to continue.',
      connectTitle: 'Connect Telegram',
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
      elsewhereNamed: ['Telegram goes to '],
      elsewhereLine: ['Send it here so ', ' can answer on this computer.'],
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
      exampleReplies: ' replies',
      exampleKeeps: ' keeps answering until you name another Bot',
      exampleHi: ', hi',
      exampleNext: 'what’s next?',
      groupIntro: 'In a group, mention ',
      groupOutro: ' first.',
    },
  },
  gmail: {
    eventLine:
      'New email that matches the filter below starts this Bot. Anyone can send email, so these runs are read only.',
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

export const BOT_CONVERSATIONS_COPY = {
  primaryChat: 'Primary chat',
  rowActions: 'Conversation actions',
  closeTab: 'Close tab',
  archive: 'Archive',
  unread: 'Unread',
  questionWaiting: 'Question waiting',
} as const;

export const BOT_SCHEDULES_COPY = {
  tab: 'Schedules',
  loading: 'Loading schedules',
  loadFailed: 'Couldn’t load this Bot’s schedules.',
  off: 'Bots are off on your computer.',
  emptyTitle: 'No schedules yet',
  readOnly: {
    title: 'Read-only here',
    body: 'Change this Bot’s schedules in the app on your computer.',
    unsupported:
      'Update the app on your computer to see this Bot’s schedules here.',
  },
  timeZone: (zone: string): string => `Times are in ${zone}.`,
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
  picker: {
    repeats: 'Repeats',
    hourly: 'Every hour',
    daily: 'Every day',
    weekdays: 'Every weekday',
    weekly: 'Every week',
    custom: 'Custom',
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
