export const GUEST_FILES_MESSAGE =
  'Attachments and workspace files need an account.';

export const ATTACHMENT_SIGN_IN_COPY = {
  title: 'Log in to add files',
  body: `${GUEST_FILES_MESSAGE} Log in and this chat comes with you.`,
} as const;
