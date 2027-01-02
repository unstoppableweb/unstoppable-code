'use client';

import { useEffect, type JSX } from 'react';
import {
  ORGANIZATION_CONNECTION_PROJECTS_MAX,
  type OrganizationConnection,
} from '@canopy/protocol/canopy-core';
import { Button, type BadgeTone } from '@canopy/ui-shared/components';
import { SETTINGS_CARD_ROW_CLASS } from '@canopy/ui-shared/components/settings/SettingsCard';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

type SharedConnectionStatus = OrganizationConnection['status'];

const STATUS: Partial<
  Record<SharedConnectionStatus, { label: string; tone: BadgeTone }>
> = {
  needsSignIn: { label: 'Needs login', tone: 'warning' },
  pending: { label: 'Not signed in', tone: 'warning' },
  disconnected: { label: 'Disconnected', tone: 'neutral' },
};

export function sharedConnectionStatus(
  status: SharedConnectionStatus,
): { readonly label: string; readonly tone: BadgeTone } | undefined {
  return STATUS[status];
}

const NAME_LIST_LIMIT = 3;

export function MaskedNameList({
  names,
  noun = 'project',
}: {
  names: readonly { readonly id: string; readonly name: string }[];
  noun?: 'project' | 'connection';
}): JSX.Element {
  const shown =
    names.length > NAME_LIST_LIMIT + 1
      ? names.slice(0, NAME_LIST_LIMIT)
      : names;
  const rest = names.length - shown.length;
  const atLeast =
    names.length >= ORGANIZATION_CONNECTION_PROJECTS_MAX ? 'at least ' : '';
  return (
    <>
      {shown.map((entry, index) => (
        <span key={entry.id}>
          {index === 0
            ? ''
            : index === shown.length - 1 && rest === 0
              ? ' and '
              : ', '}
          <span className={REPLAY_MASK_CLASS}>{entry.name}</span>
        </span>
      ))}
      {rest > 0 && ` and ${atLeast}${rest} other ${noun}s`}
    </>
  );
}

export function useReadAgainOnReturn(
  active: boolean,
  readAgain: (() => void) | undefined,
): void {
  useEffect(() => {
    if (!active || readAgain === undefined) return;
    const onReturn = (): void => {
      if (document.visibilityState === 'visible') readAgain();
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return (): void => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [active, readAgain]);
}

export function SignInPendingRow({
  connectionName,
  onOpen,
  testId,
  openTestId,
}: {
  connectionName?: string;
  onOpen: () => void;
  testId: string;
  openTestId: string;
}): JSX.Element {
  return (
    <div className={SETTINGS_CARD_ROW_CLASS} data-testid={testId}>
      <p className="text-xs text-pretty fg-secondary">
        {connectionName === undefined ? (
          'Finish logging in with your browser, then come back here.'
        ) : (
          <>
            Finish logging in to{' '}
            <span className={REPLAY_MASK_CLASS}>{connectionName}</span> with
            your browser, then come back here.
          </>
        )}
      </p>
      <Button
        size="compact"
        variant="secondary"
        onClick={onOpen}
        data-testid={openTestId}
      >
        Open login
      </Button>
    </div>
  );
}
