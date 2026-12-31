'use client';

import {
  Badge,
  Button,
  EmailChipsInput,
  EmptyStateRow,
  ErrorBanner,
  Notice,
  PresenceAvatar,
  commitEmailDraft,
  invalidEmailAddresses,
  type AvatarPresence,
  type EmailChipsValue,
} from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';

export interface SharePersonIdentity {
  readonly displayName: string;
  readonly email: string;
  readonly image: string | null;
  readonly external: boolean;
  readonly removed: boolean;
}

export interface SharePerson {
  readonly id: string;
  readonly email: string;
  readonly name?: string | null;
  readonly image?: string | null;
  readonly external: boolean;
  readonly pending: boolean;
  readonly invitedBy?: string | null;
  readonly presence?: AvatarPresence | null;
  readonly detail?: readonly (ReactNode | false | null | undefined)[];
  readonly removable?: boolean;
}

export function sharePersonIdentity(person: {
  readonly email: string;
  readonly name?: string | null;
  readonly image?: string | null;
  readonly external?: boolean;
}): SharePersonIdentity {
  return {
    displayName: person.name ?? person.email,
    email: person.email,
    image: person.image ?? null,
    external: person.external === true,
    removed: false,
  };
}

export function sharePersonDetail(
  identity: SharePersonIdentity,
  words: readonly (ReactNode | false | null | undefined)[],
  testIdPrefix: string,
): ReactNode | undefined {
  const parts: ReactNode[] = [];
  if (identity.external && identity.displayName !== identity.email)
    parts.push(
      <span
        key="email"
        className={REPLAY_BLOCK_CLASS}
        data-testid={`${testIdPrefix}-person-email`}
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

export interface SharePersonRowProps {
  readonly identity: SharePersonIdentity;
  readonly presence: AvatarPresence | null;
  readonly detail?: ReactNode;
  readonly end?: ReactNode;
  readonly size?: 'sm' | 'md' | 'lg';
  readonly iconColumn?: boolean;
  readonly testIdPrefix: string;
}

export function SharePersonRow({
  identity,
  presence,
  detail,
  end,
  size = 'md',
  iconColumn = false,
  testIdPrefix,
}: SharePersonRowProps): JSX.Element {
  const avatar = (
    <PresenceAvatar
      name={identity.displayName}
      image={identity.image}
      size={size}
      presence={presence}
    />
  );
  return (
    <span className="flex min-w-0 flex-1 items-center gap-3">
      {iconColumn ? (
        <span className="flex size-7 shrink-0 items-center justify-center">
          {avatar}
        </span>
      ) : (
        avatar
      )}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-2">
          <span
            className={`min-w-0 truncate text-s fg-primary ${REPLAY_BLOCK_CLASS}`}
          >
            {identity.displayName}
          </span>
          {identity.external && (
            <Badge data-testid={`${testIdPrefix}-external`}>External</Badge>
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

export type SharePeopleResult =
  | {
      readonly ok: true;
      readonly people: readonly SharePerson[];
      readonly maxPeople: number;
      readonly canInvite: boolean;
      readonly refusal?: string | null;
      readonly retry?: readonly string[];
    }
  | {
      readonly ok: false;
      readonly unavailable?: boolean;
      readonly message?: string;
    };

export interface SharePeopleAdapter {
  load(): Promise<SharePeopleResult>;
  add(emails: readonly string[]): Promise<SharePeopleResult>;
  remove(personId: string): Promise<SharePeopleResult>;
}

export interface SharePeopleCopy {
  readonly fieldLabel: string;
  readonly description?: string;
  readonly invite: string;
  readonly inviting: string;
  readonly invited: string;
  readonly remove: string;
  readonly removeLabel: (name: string) => string;
  readonly invitedBy: (name: string) => string;
  readonly limit: (max: number) => string;
  readonly unavailable: string;
  readonly inviteFailed: string;
  readonly removeFailed: string;
  readonly loadFailed: string;
  readonly loading: string;
  readonly empty: string;
  readonly peopleWithAccess: string;
  readonly count: (count: number, max: number) => string;
}

export const SHARE_PEOPLE_COPY: SharePeopleCopy = {
  fieldLabel: 'Add people by email',
  invite: 'Invite',
  inviting: 'Inviting…',
  invited: 'Invited',
  remove: 'Remove',
  removeLabel: (name) => `Remove ${name}`,
  invitedBy: (name) => `Invited by ${name}`,
  limit: (max) => `${String(max)} people max. Remove someone to add another.`,
  unavailable: "Sharing by email isn't available right now.",
  inviteFailed: "Couldn't invite. Try again.",
  removeFailed: "Couldn't remove. Try again.",
  loadFailed: "Couldn't load people with access.",
  loading: 'Loading people…',
  empty: 'No one has access yet.',
  peopleWithAccess: 'People with access',
  count: (count, max) => `${String(count)} of ${String(max)}`,
};

export interface SharePeopleState {
  readonly loaded: boolean;
  readonly loadFailed: boolean;
  readonly unavailable: boolean;
  readonly people: readonly SharePerson[];
  readonly maxPeople: number;
  readonly canInvite: boolean;
  readonly atLimit: boolean;
  readonly refusal: string | null;
  readonly mutationError: string | null;
  readonly submitting: boolean;
  readonly input: EmailChipsValue;
  readonly setInput: (next: EmailChipsValue) => void;
  readonly canSubmit: boolean;
  readonly invite: (value?: EmailChipsValue) => Promise<void>;
  readonly remove: (personId: string) => Promise<void>;
  readonly refresh: () => Promise<void>;
}

const NO_PEOPLE: readonly SharePerson[] = [];
const EMPTY_INPUT: EmailChipsValue = { addresses: [], draft: '' };

export function useSharePeople(
  adapter: SharePeopleAdapter | null,
  {
    refreshKey,
    maxPerAdd,
    copy = SHARE_PEOPLE_COPY,
  }: {
    readonly refreshKey?: unknown;
    readonly maxPerAdd?: number;
    readonly copy?: Pick<SharePeopleCopy, 'inviteFailed' | 'removeFailed'>;
  } = {},
): SharePeopleState {
  const [list, setList] = useState<{
    readonly people: readonly SharePerson[];
    readonly maxPeople: number;
    readonly canInvite: boolean;
  } | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [input, setInputState] = useState<EmailChipsValue>(EMPTY_INPUT);
  const [submitting, setSubmitting] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const sequence = useRef(0);
  const inviteFailed = copy.inviteFailed;
  const removeFailed = copy.removeFailed;

  const apply = useCallback((result: SharePeopleResult): boolean => {
    if (!result.ok) {
      if (result.unavailable === true) setUnavailable(true);
      return false;
    }
    setList({
      people: result.people,
      maxPeople: result.maxPeople,
      canInvite: result.canInvite,
    });
    setLoadFailed(false);
    setRefusal(result.refusal ?? null);
    return true;
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    if (adapter === null) return;
    const current = ++sequence.current;
    try {
      const result = await adapter.load();
      if (current !== sequence.current) return;
      if (!result.ok && result.unavailable !== true) setLoadFailed(true);
      else apply(result);
    } catch {
      if (current === sequence.current) setLoadFailed(true);
    }
  }, [adapter, apply]);

  useEffect(() => void refresh(), [refresh, refreshKey]);

  const setInput = useCallback((next: EmailChipsValue): void => {
    setInputState(next);
    setRefusal(null);
  }, []);

  const pending = commitEmailDraft(input, maxPerAdd);
  const canSubmit =
    !submitting &&
    pending.addresses.length > 0 &&
    invalidEmailAddresses(pending.addresses).length === 0;

  const invite = useCallback(
    async (value?: EmailChipsValue): Promise<void> => {
      if (adapter === null) return;
      const next = commitEmailDraft(value ?? input, maxPerAdd);
      setInputState(next);
      if (
        next.addresses.length === 0 ||
        invalidEmailAddresses(next.addresses).length > 0
      )
        return;
      sequence.current += 1;
      setSubmitting(true);
      setMutationError(null);
      try {
        const result = await adapter.add(next.addresses);
        if (apply(result))
          setInputState({
            addresses: result.ok ? (result.retry ?? []) : [],
            draft: next.draft,
          });
        else if (!result.ok && result.unavailable !== true)
          setMutationError(result.message ?? inviteFailed);
      } catch {
        setMutationError(inviteFailed);
      } finally {
        setSubmitting(false);
      }
    },
    [adapter, apply, input, inviteFailed, maxPerAdd],
  );

  const remove = useCallback(
    async (personId: string): Promise<void> => {
      if (adapter === null) return;
      sequence.current += 1;
      setSubmitting(true);
      setMutationError(null);
      try {
        const result = await adapter.remove(personId);
        if (!apply(result))
          setMutationError(
            (!result.ok ? result.message : undefined) ?? removeFailed,
          );
      } catch {
        setMutationError(removeFailed);
      } finally {
        setSubmitting(false);
      }
    },
    [adapter, apply, removeFailed],
  );

  const people = list?.people ?? NO_PEOPLE;
  const maxPeople = list?.maxPeople ?? 0;
  return {
    loaded: list !== null,
    loadFailed,
    unavailable,
    people,
    maxPeople,
    canInvite: list?.canInvite === true && !unavailable,
    atLimit: list !== null && people.length >= maxPeople,
    refusal,
    mutationError,
    submitting,
    input,
    setInput,
    canSubmit,
    invite,
    remove,
    refresh,
  };
}

export function ShareInviteBox({
  state,
  copy = SHARE_PEOPLE_COPY,
  maxPerAdd,
  testIdPrefix: p,
}: {
  readonly state: SharePeopleState;
  readonly copy?: SharePeopleCopy;
  readonly maxPerAdd?: number;
  readonly testIdPrefix: string;
}): JSX.Element {
  return (
    <>
      {state.canInvite && !state.atLimit && (
        <EmailChipsInput
          id={`${p}-emails`}
          dataTestId={`${p}-emails`}
          label={copy.fieldLabel}
          {...(copy.description === undefined
            ? {}
            : { description: copy.description })}
          value={state.input}
          onChange={state.setInput}
          onSubmit={(addresses): void =>
            void state.invite({ addresses, draft: '' })
          }
          {...(maxPerAdd === undefined ? {} : { max: maxPerAdd })}
          disabled={state.submitting}
          trailingAction={
            <Button
              type="button"
              variant="primary"
              size="md"
              data-testid={`${p}-submit`}
              disabled={!state.canSubmit}
              onClick={(): void => void state.invite()}
            >
              {state.submitting ? copy.inviting : copy.invite}
            </Button>
          }
        />
      )}
      {state.canInvite && state.atLimit && (
        <Notice intent="attention" data-testid={`${p}-limit`}>
          {copy.limit(state.maxPeople)}
        </Notice>
      )}
      {state.refusal !== null && (
        <Notice intent="attention" data-testid={`${p}-refusal`}>
          {state.refusal}
        </Notice>
      )}
      {state.unavailable && (
        <Notice intent="neutral" data-testid={`${p}-unavailable`}>
          {copy.unavailable}
        </Notice>
      )}
    </>
  );
}

export function SharePersonItem({
  person,
  size,
  copy = SHARE_PEOPLE_COPY,
  disabled = false,
  onRemove,
  testIdPrefix: p,
}: {
  readonly person: SharePerson;
  readonly size: 'lg' | 'compact';
  readonly copy?: SharePeopleCopy;
  readonly disabled?: boolean;
  readonly onRemove?: (personId: string) => void;
  readonly testIdPrefix: string;
}): JSX.Element {
  const identity = sharePersonIdentity(person);
  const invitedBy =
    person.invitedBy === undefined ||
    person.invitedBy === null ||
    person.invitedBy.trim() === '' ? null : (
      <span key="invited-by" className={REPLAY_BLOCK_CLASS}>
        {copy.invitedBy(person.invitedBy)}
      </span>
    );
  const removable = onRemove !== undefined && person.removable !== false;
  const end =
    !person.pending && !removable ? undefined : (
      <span className="-mr-3 flex shrink-0 items-center gap-2">
        {person.pending && <Badge>{copy.invited}</Badge>}
        {removable && (
          <Button
            type="button"
            variant="ghost"
            size="compact"
            aria-label={copy.removeLabel(identity.displayName)}
            data-testid={`${p}-remove-${person.id}`}
            disabled={disabled}
            onClick={(): void => onRemove?.(person.id)}
          >
            {copy.remove}
          </Button>
        )}
      </span>
    );
  const row = (
    <SharePersonRow
      size={size === 'lg' ? 'lg' : 'md'}
      iconColumn={size === 'compact'}
      identity={identity}
      presence={person.presence ?? null}
      detail={sharePersonDetail(
        identity,
        [invitedBy, ...(person.detail ?? [])],
        p,
      )}
      end={end}
      testIdPrefix={p}
    />
  );
  if (size === 'compact')
    return (
      <li
        className="flex min-h-8 min-w-0 items-center"
        data-testid={`${p}-person-${person.id}`}
      >
        {row}
      </li>
    );
  return (
    <div
      className="flex min-h-12 min-w-0 items-center gap-3 py-1.5"
      data-testid={`${p}-person-${person.id}`}
    >
      {row}
    </div>
  );
}

export function SharePeopleList({
  state,
  copy = SHARE_PEOPLE_COPY,
  testIdPrefix: p,
  loadErrorSource,
}: {
  readonly state: SharePeopleState;
  readonly copy?: SharePeopleCopy;
  readonly testIdPrefix: string;
  readonly loadErrorSource: string;
}): JSX.Element {
  const { people } = state;
  return (
    <div className="flex flex-col gap-1">
      {!state.loaded && !state.loadFailed && (
        <p className="text-s fg-secondary">{copy.loading}</p>
      )}
      {state.loadFailed && (
        <Notice errorSource={loadErrorSource} intent="destructive">
          {copy.loadFailed}
        </Notice>
      )}
      {state.loaded && people.length === 0 && (
        <EmptyStateRow title={copy.empty} />
      )}
      {state.loaded && people.length > 0 && (
        <div className="flex items-baseline justify-between">
          <p className="text-xs fg-secondary">{copy.peopleWithAccess}</p>
          <p className="text-xs fg-quaternary tabular-nums">
            {copy.count(people.length, state.maxPeople)}
          </p>
        </div>
      )}
      <div className="flex flex-col">
        {people.map((person) => (
          <SharePersonItem
            key={person.id}
            person={person}
            size="lg"
            copy={copy}
            disabled={state.submitting}
            onRemove={(id): void => void state.remove(id)}
            testIdPrefix={p}
          />
        ))}
      </div>
    </div>
  );
}

export function SharePeopleError({
  state,
  errorSource,
}: {
  readonly state: SharePeopleState;
  readonly errorSource: string;
}): JSX.Element {
  return (
    <ErrorBanner
      errorSource={errorSource}
      className=""
      error={state.mutationError}
    />
  );
}
