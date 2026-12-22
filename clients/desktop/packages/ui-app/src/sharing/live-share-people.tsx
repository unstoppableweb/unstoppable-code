'use client';

import type { LiveSharePerson } from '@canopy/protocol/live-share';
import {
  Badge,
  PresenceAvatar,
  type AvatarPresence,
} from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  createContext,
  Fragment,
  useContext,
  type JSX,
  type ReactNode,
} from 'react';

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
 * A person's name as live share shows it inline (a room message's byline):
 * the registered name, and for someone outside the organization their email
 * and External too; the email shrinks before the name. Names and emails
 * stay out of session replay.
 */
export function LiveSharePersonName({
  identity,
  strong = false,
  muted = false,
}: {
  readonly identity: LiveSharePersonIdentity;
  /** The name in medium weight, as a bubble's author; the email stays quieter. */
  readonly strong?: boolean;
  /** The name in the quiet ink, for an author who no longer has access. */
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
  return (
    <span className="flex min-w-0 items-center gap-2">
      {name}
      {details}
    </span>
  );
}

/**
 * A person's quiet second line: an outside person's email, then the words,
 * joined by " · ". Undefined when there is nothing to show, so the row draws
 * one line. The email stays out of session replay.
 */
export function liveSharePersonDetail(
  identity: LiveSharePersonIdentity,
  /** Strings, or a node for words that take a replay class of their own. */
  words: readonly (ReactNode | false | null | undefined)[],
): ReactNode | undefined {
  const parts: ReactNode[] = [];
  if (identity.external && identity.displayName !== identity.email)
    parts.push(
      <span
        key="email"
        className={REPLAY_BLOCK_CLASS}
        data-testid="live-share-person-email"
      >
        {identity.email}
      </span>,
    );
  for (const word of words)
    if (word !== false && word !== null && word !== undefined && word !== '')
      parts.push(word);
  if (parts.length === 0) return undefined;
  return parts.map((part, index) => (
    <Fragment key={index}>
      {index > 0 && ' · '}
      {part}
    </Fragment>
  ));
}

/**
 * One person as every live share list shows them: the avatar with their
 * presence when it is known, the name and External, an optional quiet second
 * line, and whatever the list puts at the row's end.
 */
export function LiveSharePersonRow({
  identity,
  presence,
  detail,
  end,
  size = 'md',
}: {
  readonly identity: LiveSharePersonIdentity;
  /** Green while here now; null when not, or not known. */
  readonly presence: AvatarPresence | null;
  /** The quiet second line. The caller blocks personal text in it. */
  readonly detail?: ReactNode;
  readonly end?: ReactNode;
  readonly size?: 'sm' | 'md' | 'lg';
}): JSX.Element {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-3">
      <PresenceAvatar
        name={identity.displayName}
        image={identity.image}
        size={size}
        presence={presence}
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-2">
          <span
            className={`min-w-0 truncate text-s fg-primary ${REPLAY_BLOCK_CLASS}`}
          >
            {identity.displayName}
          </span>
          {identity.external && (
            <Badge data-testid="live-share-external">External</Badge>
          )}
        </span>
        {detail !== undefined && (
          <span className="min-w-0 truncate text-xs fg-tertiary">{detail}</span>
        )}
      </span>
      {end}
    </span>
  );
}
