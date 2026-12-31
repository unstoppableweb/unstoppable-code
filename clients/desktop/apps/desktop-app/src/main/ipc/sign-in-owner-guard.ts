import type { WebContents } from 'electron';

export const SIGN_IN_ALREADY_RUNNING_MESSAGE =
  'A sign-in is already running on the computer.';

let openCodeSignInElsewhere: (sender: WebContents) => boolean = () => false;

export function setOpenCodeSignInOwnerCheck(
  check: (sender: WebContents) => boolean,
): void {
  openCodeSignInElsewhere = check;
}

export function wouldEndAnotherOwnersOpenCodeSignIn(
  sender: WebContents,
): boolean {
  return openCodeSignInElsewhere(sender);
}

export const OPENCODE_SETUP_RUNNING_MESSAGE =
  'OpenCode setup is already running.';

const openCodeSetupHolds = new Map<symbol, WebContents>();

export function holdOpenCodeSignInStarts(sender: WebContents): () => void {
  const hold = Symbol('opencode setup');
  openCodeSetupHolds.set(hold, sender);
  return () => {
    openCodeSetupHolds.delete(hold);
  };
}

export function openCodeSetupHeldByAnother(sender: WebContents): boolean {
  return Array.from(openCodeSetupHolds.values()).some(
    (holder) => holder !== sender,
  );
}
