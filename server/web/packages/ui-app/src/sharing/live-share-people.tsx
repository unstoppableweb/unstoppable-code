'use client';

import type { LiveSharePerson } from '@canopy/protocol/live-share';
import { Badge } from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { createContext, useContext, type JSX, type ReactNode } from 'react';
import {
  SharePersonRow,
  sharePersonDetail,
  sharePersonIdentity,
  type SharePersonIdentity,
  type SharePersonRowProps,
} from './share-panel/share-people';

export type LiveSharePersonIdentity = SharePersonIdentity;

function sameEmail(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

export function liveSharePersonIdentity(
  person: LiveSharePerson,
): LiveSharePersonIdentity {
  return sharePersonIdentity(person);
}

export function liveSharePersonByEmail(
  people: readonly LiveSharePerson[],
  email: string,
): LiveSharePerson | null {
  return people.find((person) => sameEmail(person.email, email)) ?? null;
}

export function liveShareAuthorIdentity(
  people: readonly LiveSharePerson[],
  authorName: string,
  authorRemoved: boolean,
): LiveSharePersonIdentity {
  const person = authorRemoved
    ? null
    : liveSharePersonByEmail(people, authorName);
  if (person === null)
    return {
      displayName: authorName,
      email: authorName,
      image: null,
      external: false,
      removed: authorRemoved,
    };
  return liveSharePersonIdentity(person);
}

const NO_PEOPLE: readonly LiveSharePerson[] = [];

export const LiveSharePeopleContext =
  createContext<readonly LiveSharePerson[]>(NO_PEOPLE);

export function useLiveSharePeople(): readonly LiveSharePerson[] {
  return useContext(LiveSharePeopleContext);
}

export function LiveSharePersonName({
  identity,
  strong = false,
  muted = false,
}: {
  readonly identity: LiveSharePersonIdentity;
  readonly strong?: boolean;
  readonly muted?: boolean;
}): JSX.Element {
  const showEmail =
    identity.external && identity.displayName !== identity.email;
  const name = (
    <span
      className={`min-w-0 truncate ${muted ? 'fg-tertiary' : 'fg-primary'} ${strong ? 'font-medium' : ''} ${REPLAY_BLOCK_CLASS}`}
    >
      {identity.displayName}
    </span>
  );
  const details = (showEmail || identity.external) && (
    <span className="flex min-w-0 shrink-4 items-center gap-2">
      {showEmail && (
        <span
          className={`min-w-0 truncate fg-tertiary ${REPLAY_BLOCK_CLASS}`}
          data-testid="live-share-person-email"
        >
          {identity.email}
        </span>
      )}
      {identity.external && (
        <Badge data-testid="live-share-external">External</Badge>
      )}
    </span>
  );
  return (
    <span className="flex min-w-0 items-center gap-2">
      {name}
      {details}
    </span>
  );
}

const LIVE_SHARE_TEST_ID_PREFIX = 'live-share';

export function liveSharePersonDetail(
  identity: LiveSharePersonIdentity,
  words: readonly (ReactNode | false | null | undefined)[],
): ReactNode | undefined {
  return sharePersonDetail(identity, words, LIVE_SHARE_TEST_ID_PREFIX);
}

export function LiveSharePersonRow(
  props: Omit<SharePersonRowProps, 'testIdPrefix' | 'iconColumn'>,
): JSX.Element {
  return <SharePersonRow {...props} testIdPrefix={LIVE_SHARE_TEST_ID_PREFIX} />;
}
