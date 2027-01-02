import type { WorkflowLibraryArchiveFailure } from '@canopy/desktop-shared/types';

const MESSAGES: Readonly<Record<WorkflowLibraryArchiveFailure, string>> = {
  none_archived: 'Couldn’t archive your workflow assistant chats.',
  some_archived: 'Some workflow assistant chats couldn’t be archived.',
  attachments_missing:
    'Some attachments in your archived workflow assistant chats couldn’t be copied.',
  unfinished: 'Couldn’t finish archiving your workflow assistant chats.',
};

export const libraryArchiveFailureMessage = (
  failure: WorkflowLibraryArchiveFailure,
): string => MESSAGES[failure];
