'use client';

import {
  Badge,
  Button,
  DialogModal,
  EmptyStateRow,
  ErrorBanner,
  FormField,
  Notice,
  TextInput,
  isEmailRecipientValid,
} from '@canopy/ui-shared/components';
import {
  LIVE_SHARE_MAX_EMAILS_PER_ADD,
  type LiveShareAddRefusal,
  type LiveShareOwnerResult,
  type LiveShareOwnerState,
} from '@canopy/protocol/live-share';
import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import {
  LiveSharePersonRow,
  liveSharePersonDetail,
  liveSharePersonIdentity,
} from './live-share-people';
import { LIVE_COLLABORATION_TITLE } from './live-collaboration-copy';

/**
 * The owner's Collaborate live dialog for a worktree or Cowork entry
 * (CAN-10120, D20, D24, CAN-10741): invite people by email, see who has
 * access and who is here now, remove anyone at once. Invite sits beside its
 * field and the dialog has no
 * footer (CAN-10560, by decision): unlike "Share chat"
 * (`InviteTeammateDialog`), it closes from its corner, Escape or a press
 * outside. Host-neutral: the host supplies the calls.
 */
export interface LiveShareDialogProps {
  readonly entryTitle: string;
  /** The owning organization's name, for the outside-sharing refusal. */
  readonly organizationName?: string;
  /**
   * Only for a Cowork Work Entry (CAN-10742): people see every saved file in
   * its project, which its other chats share, so the dialog says so. The
   * project's name, or `null` for a Cowork entry whose project isn't known.
   * Omitted for a worktree.
   */
  readonly sharedProjectName?: string | null;
  readonly load: () => Promise<LiveShareOwnerResult>;
  readonly add: (emails: readonly string[]) => Promise<LiveShareOwnerResult>;
  readonly remove: (viewerId: string) => Promise<LiveShareOwnerResult>;
  /** Bumped by the host when who is watching changed. */
  readonly presenceRevision?: number;
  readonly onClose: () => void;
}

/**
 * What invited people see. A Cowork Work Entry shares its project's folder
 * with the project's other chats, so its people see every file there
 * (D7, CAN-10742).
 */
function liveShareAccessDescription(
  sharedProjectName: string | null | undefined,
): string {
  if (sharedProjectName === undefined)
    return "They'll see its chats, tool output included, and its saved files.";
  const where =
    sharedProjectName === null || sharedProjectName.trim() === ''
      ? 'its project'
      : sharedProjectName.trim();
  return `They'll see its chats, tool output included, and every saved file in ${where}, not just this chat's.`;
}

/** Splits what was typed into addresses: commas, semicolons or spaces. */
export function parseLiveShareEmails(value: string): string[] {
  const seen = new Set<string>();
  const emails: string[] = [];
  for (const part of value.split(/[\s,;]+/)) {
    const email = part.trim();
    if (email === '' || seen.has(email.toLowerCase())) continue;
    seen.add(email.toLowerCase());
    emails.push(email);
  }
  return emails;
}

function refusalNotice(
  reason: LiveShareAddRefusal,
  organizationName: string | undefined,
  maxViewers: number,
): string {
  switch (reason) {
    case 'viewerLimit':
      return `${maxViewers} people max. Remove someone to add another.`;
    case 'outsideSharingDisabled':
      return `${organizationName ?? 'Your organization'} only allows live collaboration inside the organization.`;
    case 'rateLimited':
      return 'Too many invites right now. Try again later.';
    case 'failed':
      return "Couldn't add everyone. Try again.";
  }
}

export function LiveShareDialog({
  entryTitle,
  organizationName,
  sharedProjectName,
  load,
  add,
  remove,
  presenceRevision = 0,
  onClose,
}: LiveShareDialogProps): JSX.Element {
  const [state, setState] = useState<LiveShareOwnerState | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [input, setInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const sequence = useRef(0);

  const apply = useCallback(
    (result: LiveShareOwnerResult): boolean => {
      if (!result.ok) {
        if (result.reason === 'unavailable') setUnavailable(true);
        return false;
      }
      setState(result.state);
      setLoadFailed(false);
      const first = result.refused?.[0];
      setRefusal(
        first === undefined
          ? null
          : refusalNotice(
              first.reason,
              organizationName,
              result.state.maxViewers,
            ),
      );
      return true;
    },
    [organizationName],
  );

  const refresh = useCallback(async (): Promise<void> => {
    const current = ++sequence.current;
    try {
      const result = await load();
      if (current !== sequence.current) return;
      if (!result.ok && result.reason === 'failed') setLoadFailed(true);
      else apply(result);
    } catch {
      if (current === sequence.current) setLoadFailed(true);
    }
  }, [apply, load]);

  useEffect(() => void refresh(), [refresh, presenceRevision]);

  const emails = parseLiveShareEmails(input);
  const invalid = emails.some((email) => !isEmailRecipientValid(email));
  const people = state?.people ?? [];
  const maxViewers = state?.maxViewers ?? 10;
  const atLimit = people.length >= maxViewers;
  const canShare = state?.canShare === true && !unavailable;

  const submit = useCallback(async (): Promise<void> => {
    if (emails.length === 0 || invalid) return;
    sequence.current += 1;
    setSubmitting(true);
    setMutationError(null);
    try {
      const result = await add(emails.slice(0, LIVE_SHARE_MAX_EMAILS_PER_ADD));
      if (apply(result)) setInput('');
      else if (!result.ok && result.reason === 'workspaceUnverified')
        setMutationError(
          "Couldn't confirm who owns this project. Try again in a moment.",
        );
      else if (!result.ok && result.reason === 'organizationChanged')
        setMutationError(
          "This project now belongs to another organization, so you can't invite people to it from here.",
        );
      else if (!result.ok && result.reason === 'failed')
        setMutationError("Couldn't invite. Try again.");
    } catch {
      setMutationError("Couldn't invite. Try again.");
    } finally {
      setSubmitting(false);
    }
  }, [add, apply, emails, invalid]);

  const removePerson = useCallback(
    async (viewerId: string): Promise<void> => {
      sequence.current += 1;
      setSubmitting(true);
      setMutationError(null);
      try {
        const result = await remove(viewerId);
        if (!apply(result)) setMutationError("Couldn't remove. Try again.");
      } catch {
        setMutationError("Couldn't remove. Try again.");
      } finally {
        setSubmitting(false);
      }
    },
    [apply, remove],
  );

  return (
    <DialogModal
      inset="flush"
      title={LIVE_COLLABORATION_TITLE}
      subtitle={entryTitle}
      maxWidth="md"
      onClose={onClose}
      dataTestId="live-share-dialog"
    >
      <div className="flex flex-col gap-4 px-6 py-4">
        {canShare && !atLimit && (
          <FormField
            id="live-share-emails"
            label="Add people by email"
            description={liveShareAccessDescription(sharedProjectName)}
          >
            {(control) => (
              // Invite sits on the field's row: the dialog has no footer.
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <TextInput
                    {...control}
                    value={input}
                    placeholder="name@example.com"
                    type="text"
                    inputMode="email"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={submitting}
                    data-testid="live-share-emails"
                    onChange={(event): void => {
                      setInput(event.target.value);
                      setRefusal(null);
                    }}
                    onKeyDown={(event): void => {
                      if (event.key === 'Enter') void submit();
                    }}
                  />
                </div>
                <Button
                  type="button"
                  variant="primary"
                  size="md"
                  data-testid="live-share-submit"
                  disabled={emails.length === 0 || invalid || submitting}
                  onClick={(): void => void submit()}
                >
                  {submitting ? 'Inviting…' : 'Invite'}
                </Button>
              </div>
            )}
          </FormField>
        )}
        {canShare && atLimit && (
          <Notice intent="attention" data-testid="live-share-limit">
            {refusalNotice('viewerLimit', organizationName, maxViewers)}
          </Notice>
        )}
        {refusal !== null && (
          <Notice intent="attention" data-testid="live-share-refusal">
            {refusal}
          </Notice>
        )}
        {unavailable && (
          <Notice intent="neutral" data-testid="live-share-unavailable">
            Live collaboration isn't available right now.
          </Notice>
        )}

        <div className="flex flex-col gap-1">
          {state === null && !loadFailed && (
            <p className="text-s fg-secondary">Loading people…</p>
          )}
          {loadFailed && (
            <Notice errorSource="live-share-dialog-load" intent="destructive">
              Couldn't load people with access.
            </Notice>
          )}
          {state !== null && people.length === 0 && (
            <EmptyStateRow title="No one has access yet." />
          )}
          {state !== null && people.length > 0 && (
            <div className="flex items-baseline justify-between">
              <p className="text-xs fg-secondary">People with access</p>
              <p className="text-xs fg-quaternary tabular-nums">
                {people.length} of {maxViewers}
              </p>
            </div>
          )}
          <div className="flex flex-col">
            {people.map((person) => {
              // Their registered name and avatar once they've opened the
              // share; a pending invite is the email alone (CAN-10562).
              const identity = liveSharePersonIdentity(person);
              return (
                <div
                  key={person.viewerId}
                  // No side inset: the rows line up with the field.
                  className="flex min-h-12 min-w-0 items-center gap-3 py-1.5"
                  data-testid={`live-share-person-${person.viewerId}`}
                >
                  <LiveSharePersonRow
                    size="lg"
                    identity={identity}
                    presence={person.viewing ? 'here' : null}
                    detail={liveSharePersonDetail(identity, [
                      person.viewing && 'Here now',
                      person.following === true && 'Following you',
                    ])}
                    end={
                      <span className="-mr-3 flex shrink-0 items-center gap-2">
                        {person.invited && <Badge>Invited</Badge>}
                        {/* Undone by inviting again: quiet, not destructive. */}
                        <Button
                          variant="ghost"
                          size="compact"
                          data-testid={`live-share-remove-${person.viewerId}`}
                          disabled={submitting}
                          onClick={(): void =>
                            void removePerson(person.viewerId)
                          }
                        >
                          Remove
                        </Button>
                      </span>
                    }
                  />
                </div>
              );
            })}
          </div>
        </div>

        <ErrorBanner
          errorSource="live-share-dialog-mutation"
          className=""
          error={mutationError}
        />
      </div>
    </DialogModal>
  );
}
