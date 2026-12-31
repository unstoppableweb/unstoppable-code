'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AccountSettingsPage,
  SettingsPageData,
} from '@canopy/protocol/settings';
import type { SettingsPageDataFor } from '../pages/page-props';
import { useSettingsClient } from '../host';
import { useSettingsErrorCopy, type SettingsFailure } from '../errors';

/** The signed-in person's identity: the `/account` page's data. */
export type AccountIdentityData =
  SettingsPageDataFor<'account.account'>['data'];

/** How this account signs in: the `/account/security` page's data. */
export type AccountSignInData = SettingsPageDataFor<'account.security'>['data'];

/** One account page's data, read for a page that shows it beside its own. */
export type AccountPageDataLoad<T> =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly data: T }
  | {
      readonly status: 'error';
      readonly error: SettingsFailure;
      readonly retry: () => void;
    };

function pickIdentity(result: SettingsPageData): AccountIdentityData | null {
  return result.kind === 'account.account' ? result.data : null;
}

function pickSignIn(result: SettingsPageData): AccountSignInData | null {
  return result.kind === 'account.security' ? result.data : null;
}

/**
 * Another account page's first-screen data, through the same
 * `settings.pageData` read the host makes for that page. Account and
 * Security are one page now: each route renders both sections, gets its own
 * data from its route and reads the other's here. `initial` skips the read.
 *
 * The read runs again when a page kept alive hidden shows again. Once the
 * data is ready it stays ready: a later read that fails keeps the data it
 * had, so the sections drawn from it are never taken down with what they
 * hold (a typed draft, an open dialog, an API key shown once). Only a first
 * read, or one made through another client, shows its failure.
 */
function useAccountPageData<T>(
  page: AccountSettingsPage,
  initial: T | null,
  pick: (result: SettingsPageData) => T | null,
): AccountPageDataLoad<T> {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(`settings.account.${page}`);
  const [state, setState] = useState<AccountPageDataLoad<T>>(
    initial === null
      ? { status: 'loading' }
      : { status: 'ready', data: initial },
  );
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback((): void => {
    setState({ status: 'loading' });
    setAttempt((current) => current + 1);
  }, []);
  const needsRead = initial === null;
  // The client the ready data was read through.
  const readThroughRef = useRef<typeof client | null>(null);
  useEffect(() => {
    if (!needsRead) return undefined;
    let cancelled = false;
    void client
      .read('settings.pageData', { route: { scope: 'account', page } })
      .then((result) => {
        if (cancelled) return;
        const data = pick(result);
        if (data === null) throw new Error('Unexpected page data kind');
        readThroughRef.current = client;
        setState({ status: 'ready', data });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        // Logged either way.
        const failure = errorCopy.loadFailure(error);
        const sameClient = readThroughRef.current === client;
        setState((current) =>
          current.status === 'ready' && sameClient
            ? current
            : { status: 'error', error: failure, retry },
        );
      });
    return (): void => {
      cancelled = true;
    };
  }, [attempt, client, errorCopy, needsRead, page, pick, retry]);
  return state;
}

/** The Profile section's identity, read unless the route already has it. */
export function useAccountIdentityData(
  initial: AccountIdentityData | null,
): AccountPageDataLoad<AccountIdentityData> {
  return useAccountPageData('account', initial, pickIdentity);
}

/** The Sign-in section's data, read unless the route already has it. */
export function useAccountSignInData(
  initial: AccountSignInData | null,
): AccountPageDataLoad<AccountSignInData> {
  return useAccountPageData('security', initial, pickSignIn);
}
