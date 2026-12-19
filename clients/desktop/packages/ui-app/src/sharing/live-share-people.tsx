'use client';

import type { LiveSharePerson } from '@canopy/protocol/live-share';
import { Badge } from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { createContext, useContext, type JSX } from 'react';

/**
 * Who a live share's people are (CAN-10562): one identity source for every
 * place live share shows a person: the Share dialog, the Share control's
 * presence, message bubbles, and room mode's `@` menu after it.
 *
 * A person is the email the owner entered for their grant, which is also
 * the name their messages were recorded under. Once they've opened the
 * share, their registered name and avatar come with it, and whether they're
 * outside the share's organization. A pending invite is the email alone.
 */
export interface LiveSharePersonIdentity {
  /** What to call them: their registered name, else the email. */
  readonly displayName: string;
  /** The email the owner entered for them. */
  readonly email: string;
  readonly image: string | null;
  /** Outside the share's organization: also shows the email and External. */
  readonly external: boolean;
  /** The person no longer has access (a removed message author). */
  readonly removed: boolean;
}

function sameEmail(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

export function liveSharePersonIdentity(
  person: LiveSharePerson,
): LiveSharePersonIdentity {
  return {
    displayName: person.name ?? person.email,
    email: person.email,
    image: person.image ?? null,
    external: person.external === true,
    removed: false,
  };
}

/** The person with this recorded email, when the share lists them. */
export function liveSharePersonByEmail(
  people: readonly LiveSharePerson[],
  email: string,
): LiveSharePerson | null {
  return people.find((person) => sameEmail(person.email, email)) ?? null;
}

/**
 * A message's author. Messages keep the email they were written under
 * (`authorName`), which is the email the owner entered for the author's
 * grant, so it finds them among the share's people. An author who was
 * removed shows that recorded email alone, whoever holds the address now.
 */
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

/** The share's people, provided by the surface that shows its chat. */
export const LiveSharePeopleContext =
  createContext<readonly LiveSharePerson[]>(NO_PEOPLE);

export function useLiveSharePeople(): readonly LiveSharePerson[] {
  return useContext(LiveSharePeopleContext);
}

/**
 * A person's name as live share shows it: the registered name, and for
 * someone outside the organization their email and External too. Inline
 * (a bubble's header, the presence list), the email shrinks before the
 * name; stacked (the Share dialog), the email and External sit
 * under the name. Names and emails stay out of session replay.
 */
export function LiveSharePersonName({
  identity,
  strong = false,
  stacked = false,
}: {
  readonly identity: LiveSharePersonIdentity;
  /** The name in medium weight, as a bubble's author; the email stays quieter. */
  readonly strong?: boolean;
  readonly stacked?: boolean;
}): JSX.Element {
  const showEmail =
    identity.external && identity.displayName !== identity.email;
  const name = (
    <span
      className={`min-w-0 truncate fg-primary ${strong ? 'font-medium' : ''} ${REPLAY_BLOCK_CLASS}`}
    >
      {identity.displayName}
    </span>
  );
  const details = (showEmail || identity.external) && (
    // Inline, the email gives way before the name does.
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
  if (stacked)
    return (
      <span className="flex min-w-0 flex-col items-start gap-0.5">
        {name}
        {details}
      </span>
    );
  return (
    <span className="flex min-w-0 items-center gap-2">
      {name}
      {details}
    </span>
  );
}
