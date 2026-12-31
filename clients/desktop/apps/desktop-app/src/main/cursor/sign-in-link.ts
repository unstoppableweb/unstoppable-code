import { openExternalGuarded } from '../lib/open-external';

export interface CursorSignInOptions {
  remote?: boolean;
  showsLink?: boolean;
}

export function readCursorSignInOptions(
  remote: boolean,
  client: unknown,
): CursorSignInOptions {
  if (!remote) return {};
  const showsLink =
    typeof client === 'object' &&
    client !== null &&
    'signInLink' in client &&
    client.signInLink === true;
  return showsLink ? { remote, showsLink } : { remote };
}

export function assertCursorSignInReachable(
  options: CursorSignInOptions,
): void {
  if (options.remote === true && options.showsLink !== true)
    throw new Error(
      'Update the app on the computer you are using to sign in to Cursor from it.',
    );
}

export function cursorSignInLinkOpener(
  options: CursorSignInOptions,
  present: (url: string) => void,
): (url: string) => Promise<void> {
  if (options.remote !== true) return openExternalGuarded;
  return (url) => {
    present(url);
    return Promise.resolve();
  };
}
