import { classifyError } from '@canopy/protocol/app-errors';

export type CombineAction = 'combine' | 'join';

export const NOTHING_CHANGED = 'Nothing was moved or removed.';
export const FOLDER_KEPT = 'That folder was kept.';
export const DESTINATION_KEPT = 'It was kept.';

export type CombineOutcome =
  | typeof NOTHING_CHANGED
  | typeof FOLDER_KEPT
  | typeof DESTINATION_KEPT;

const FIXED_COPY = {
  'uncommitted-changes': {
    title: 'A worktree folder has uncommitted changes.',
    advice: 'Commit, move or discard them, then try again.',
  },
  'files-left': {
    title:
      "A worktree folder has files or checkouts that wouldn't move with it.",
    advice: 'Move them somewhere else, then try again.',
  },
  'check-failed': {
    title: "Couldn't check a worktree folder for unsaved work.",
    advice:
      'Make sure the folder can be opened and Git works in it, then try again.',
  },
  locked: {
    title: 'A worktree folder is locked in Git.',
    advice: 'Unlock it with "git worktree unlock", then try again.',
  },
  'in-use': {
    title: 'A worktree folder may still be in use.',
    advice: 'Stop anything running in it, then try again.',
  },
  'same-repository': {
    title: 'The same repository is included twice.',
    advice:
      'A combined worktree can have only one checkout of it. Remove one of the two from its project, then try again.',
  },
  'destination-taken': {
    title: 'Something is already where a checkout had to go.',
    advice: 'Try again.',
  },
  'removal-stopped': {
    title: 'Removing a worktree folder stopped partway.',
    advice:
      'Some of its files may be gone, including files Git ignores, such as .env. Check that worktree before you try again.',
  },
} as const;

export type CombineRefusalReason = keyof typeof FIXED_COPY;

const MAX_DESCRIPTION = 1024;

export class CombineRefusedError extends Error {
  readonly fixedCopy: { readonly title: string; readonly description: string };

  constructor(
    readonly reason: CombineRefusalReason,
    message: string,
    outcome?: CombineOutcome,
  ) {
    super(message);
    const { title, advice } = FIXED_COPY[reason];
    this.fixedCopy = {
      title,
      description: outcome ? `${outcome} ${advice}` : advice,
    };
    classifyError(this, 'input.not_accepted', {
      copy: { title, description: message.slice(0, MAX_DESCRIPTION) },
    });
  }
}
