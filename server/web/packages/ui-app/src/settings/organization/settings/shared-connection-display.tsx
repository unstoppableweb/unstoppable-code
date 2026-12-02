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

/**
 * A shared connection's sign-in state, in the same words on the Connectors
 * page and in project setup. A connected one shows nothing.
 */
const STATUS: Partial<
  Record<SharedConnectionStatus, { label: string; tone: BadgeTone }>
> = {
  needsSignIn: { label: 'Needs sign-in', tone: 'warning' },
  pending: { label: 'Not signed in', tone: 'warning' },
  disconnected: { label: 'Disconnected', tone: 'neutral' },
};

export function sharedConnectionStatus(
  status: SharedConnectionStatus,
): { readonly label: string; readonly tone: BadgeTone } | undefined {
  return STATUS[status];
}

/**
 * How many names a sentence spells out before it counts the rest. An
 * organization can hold hundreds of projects, and a sentence naming them
 * all fills a row or a dialog with a wall of names nobody reads.
 */
const NAME_LIST_LIMIT = 3;

/**
 * Names joined for a sentence ("A, B and C"), masked in session replay.
 * Past three it names the first three and counts the rest ("A, B, C and
 * 12 other projects"); `noun` is what the rest are.
 */
export function MaskedNameList({
  names,
  noun = 'project',
}: {
  names: readonly { readonly id: string; readonly name: string }[];
  noun?: 'project' | 'connection';
}): JSX.Element {
  // Counting one leftover name saves nothing over naming it.
  const shown =
    names.length > NAME_LIST_LIMIT + 1
      ? names.slice(0, NAME_LIST_LIMIT)
      : names;
  const rest = names.length - shown.length;
  // A connection's project lists arrive cut at the server's cap with no
  // total, so a full one may hold more than it counts.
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

/**
 * Reads again each time the person comes back from a sign-in in the
 * browser. A desktop window beside the browser is never hidden, so its
 * return is a window focus, not a visibility change.
 */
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

/**
 * A sign-in waiting in the browser, offered again: on web it opens after the
 * start request, outside the click, so the browser may have blocked it.
 */
export function SignInPendingRow({
  connectionName,
  onOpen,
  testId,
  openTestId,
}: {
  /** The connection being signed in to, when the row isn't already about it. */
  connectionName?: string;
  onOpen: () => void;
  testId: string;
  openTestId: string;
}): JSX.Element {
  return (
    <div className={SETTINGS_CARD_ROW_CLASS} data-testid={testId}>
      <p className="text-xs text-pretty fg-secondary">
        {connectionName === undefined ? (
          'Finish signing in with your browser, then come back here.'
        ) : (
          <>
            Finish signing in to{' '}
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
        Open sign-in
      </Button>
    </div>
  );
}
