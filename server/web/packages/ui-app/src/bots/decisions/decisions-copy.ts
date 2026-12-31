import type { SnoozeChoice } from './decisions-model';

export const DECISIONS_COPY = {
  title: 'Decisions',
  waitingCount: (count: number): string =>
    count === 1
      ? '1 decision waiting for you'
      : `${String(count)} decisions waiting for you`,
  waitingAndSignIn: (waiting: string, signIn: string): string =>
    `${waiting}. ${signIn}`,
  tabs: { open: 'Open', answered: 'Answered' },
  botFilterLabel: 'Bot',
  allBots: 'All Bots',
  groups: {
    waiting: 'Waiting for you',
    held: 'On hold',
    snoozed: 'Snoozed',
  },
  loading: 'Loading decisions',
  loadFailed: "Couldn't load decisions.",
  retry: 'Try again',
  unavailable: "Decisions come from Bots, which aren't available right now",
  emptyOpenTitle: 'Nothing to decide',
  emptyOpenBody:
    'When a Bot needs your call to keep going, the decision shows here with its context and a suggested answer.',
  emptyAnsweredTitle: 'No answers yet',
  emptyAnsweredBody: 'Decisions you answer show here with what you chose.',
  emptyFiltered: 'No decisions from this Bot',
  selectTitle: 'Pick a decision',
  selectBody: 'Its context, the suggested answer and any files show here.',
  gone: 'This decision is no longer here.',
  back: 'Back to decisions',
  blocks: 'Blocks',
  waited: (duration: string | null): string =>
    duration === null ? 'New' : `Waiting ${duration}`,
  waitedShort: (duration: string | null): string => duration ?? 'now',
  snoozedUntil: (when: string): string => `Snoozed until ${when}`,
  recommendation: 'Suggested approach',
  questions: 'Questions',
  recommended: 'Recommended',
  context: 'Context',
  artifacts: 'Files',
  links: 'Links',
  openChat: 'Open Bot chat',
  openWorktree: 'Open worktree',
  openTicket: (label: string): string => `Open ${label}`,
  openPullRequest: (label: string): string => `Open ${label}`,
  preview: (label: string): string => `Preview ${label}`,
  closePreview: 'Close preview',
  previousScreen: 'Previous screen',
  nextScreen: 'Next screen',
  screenOf: (index: number, total: number): string =>
    `Screen ${String(index)} of ${String(total)}`,
  previewLoading: 'Loading preview',
  previewUnreadable: {
    not_found: "This file isn't there anymore.",
    too_large: 'This file is too large to preview.',
    unsupported: "This kind of file can't be previewed.",
    failed: "Couldn't open this file.",
  },
  commentOnScreen: 'Comment on this screen',
  commentOnFile: 'Comment on this file',
  commentPlaceholder: 'What should change on this screen?',
  addComment: 'Add comment',
  cancel: 'Cancel',
  removeComment: 'Remove comment',
  commentChip: (title: string): string => title,
  commentsHeading: (count: number): string =>
    count === 1
      ? '1 comment goes with your answer'
      : `${String(count)} comments go with your answer`,
  commentLimit: 'You can add up to 10 comments.',
  note: 'Note',
  notePlaceholder: (botName: string): string =>
    `Add a note for ${botName} (optional)`,
  approve: 'Approve as recommended',
  approveChanges: 'Approve with my changes',
  hold: 'Hold',
  snooze: 'Snooze',
  snoozeChoices: {
    hour: 'For 1 hour',
    evening: 'Until this evening',
    tomorrow: 'Until tomorrow morning',
    week: 'Until next week',
  } satisfies Record<SnoozeChoice, string>,
  sentTitle: (botName: string): string => `Answer for ${botName}`,
  sendingIn: (seconds: number): string => `Sends in ${String(seconds)} s`,
  sendNow: 'Send now',
  undo: 'Undo',
  next: 'Next decision',
  answeredTitle: 'Your answer',
  answerKinds: {
    approve_recommended: 'Approved as recommended',
    approve_with_changes: 'Approved with changes',
    hold: 'On hold',
    snooze: 'Snoozed',
  },
  yourPick: 'Your pick',
  delivery: {
    holding: 'Not sent yet',
    sending: 'Sending',
    pending: (botName: string): string => `Waiting to reach ${botName}`,
    delivered: (botName: string): string => `Sent to ${botName}`,
    undeliverable: (botName: string): string => `Couldn't reach ${botName}`,
  },
  undeliverableTitle: "Your answer didn't reach the Bot",
  undeliverableBody:
    'Open its chat and tell it what you decided, or answer again if the decision is still open.',
  withdrawn: 'Withdrawn by the Bot',
  replaced: 'Replaced by a newer decision',
  replacedBody: 'The Bot opened a newer decision in place of this one.',
  openReplacement: 'Open the newer decision',
  changedTitle: 'This decision changed before your answer was sent',
  changedBody: 'Review it and answer again.',
  refusedTitle: "This answer can't be accepted",
  refusedBody:
    'A snooze must end in the future, and a decision can be held or snoozed only a few times. Choose another answer.',
  failedTitle: "Your answer wasn't sent",
  failedBody: 'Nothing reached the Bot. Try again.',
  unconfirmedBody:
    "Couldn't confirm that your answer reached the Bot. Try again.",
  dismiss: 'Dismiss',
  nextStep: 'What happens next',
  nextStepApproved: (botName: string): string =>
    `${botName} picks this up in its chat.`,
  nextStepHeld: (botName: string): string =>
    `${botName} leaves this alone until you answer.`,
  nextStepSnoozed: (when: string): string =>
    `This comes back to Waiting for you ${when}.`,
  answeredOn: (when: string): string => `Answered ${when}`,
  noteLabel: 'Your note',
  commentsLabel: 'Your comments',
  botUnknown: 'Bot',
  waitingShort: (count: number): string =>
    count === 1 ? '1 decision waiting' : `${String(count)} decisions waiting`,
  card: {
    title: (title: string): string => `Decision needed: ${title}`,
    recommends: (botName: string, label: string): string =>
      `${botName} recommends: ${label}`,
    questions: (count: number): string =>
      `${String(count)} questions, each with a suggested answer`,
    files: (count: number): string =>
      count === 1 ? '1 file attached' : `${String(count)} files attached`,
    open: 'Open in Decisions',
    shared: 'Answering here or in Decisions answers both.',
  },
  notification: {
    title: (botName: string): string => `${botName} needs a decision`,
    body: (title: string, recommendation: string | null): string =>
      recommendation === null ? title : `${title} · ${recommendation}`,
    open: 'Open',
    approving: 'Sending',
  },
} as const;
