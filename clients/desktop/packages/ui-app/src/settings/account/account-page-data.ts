'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AccountSettingsPage,
  SettingsPageData,
} from '@canopy/protocol/settings';
import type { SettingsPageDataFor } from '../pages/page-props';
import { useSettingsClient } from '../host';
import { useSettingsErrorCopy, type SettingsFailure } from '../errors';

export type AccountIdentityData =
  SettingsPageDataFor<'account.account'>['data'];

export type AccountSignInData = SettingsPageDataFor<'account.security'>['data'];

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

export function useAccountIdentityData(
  initial: AccountIdentityData | null,
): AccountPageDataLoad<AccountIdentityData> {
  return useAccountPageData('account', initial, pickIdentity);
}

export function useAccountSignInData(
  initial: AccountSignInData | null,
): AccountPageDataLoad<AccountSignInData> {
  return useAccountPageData('security', initial, pickSignIn);
}
