'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type JSX,
} from 'react';
import { LogOut, Mail, Trash2 } from '@canopy/ui-shared/icons/AppIcons';
import {
  Stack,
  Button,
  CopyButton,
  DetailMoreMenu,
  FormField,
  DialogModal,
  ErrorBanner,
  SettingsRowsSection,
  SettingsSelect,
  TextInput,
  type DetailMoreMenuItem,
} from '@canopy/ui-shared/components';
import {
  type OrganizationCreatedInvite,
  type OrganizationDetail,
  type OrganizationOpenInvite,
  type OrganizationMember,
  type OrganizationRole,
  type OrganizationSubTeam,
  settingsRouteToPath,
} from '@canopy/protocol/settings';
import {
  canManageMembers,
  canAssignRole,
  canRemoveMember,
} from '@canopy/protocol/settings/organization-permissions';
import {
  SettingsConfirmDialog,
  useSettingsClient,
  useSettingsHost,
  useSettingsPrivacy,
  useSettingsRouter,
} from '../host';
import { useSettingsErrorCopy, type KnownSettingsError } from '../errors';
import { changeMemberRole, leaveOrganization, removeMember } from './team-api';
import { MEMBER_LIST_COLUMNS_CLASS, TeamMemberRow } from './team-member-row';
import { joinClassNames } from './join-class-names';
import {
  SETTINGS_GROUP_GRID_CLASS,
  SETTINGS_GROUP_GRID_ROW_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import type { SettingsFailure } from '../errors';
import { Surface } from '@canopy/ui-shared/components';

interface TeamMembersSectionProps {
  detail: OrganizationDetail;
  viewerEmail: string;
  onDetailChange: (detail: OrganizationDetail) => void;
  onInvited?: () => void;
  onLeft: () => void;
  adding: boolean;
  onAddingChange: (adding: boolean) => void;
}

type AddableRole = 'MEMBER' | 'ADMIN';

const ADDABLE_ROLES: AddableRole[] = ['MEMBER', 'ADMIN'];
const ASSIGNABLE_ROLES: OrganizationRole[] = ['OWNER', 'ADMIN', 'MEMBER'];

type PendingAction =
  | { type: 'leave' }
  | { type: 'remove'; member: OrganizationMember }
  | { type: 'revoke'; inviteId: string; email: string | null };

type TeamInvite = OrganizationOpenInvite;

function buildInviteUrl(origin: string, code: string): string {
  return `${origin}/invite/${encodeURIComponent(code)}`;
}

const MEMBERS_ERROR_SCOPE = 'settings.organization.members';

const LAST_OWNER_KNOWN_ERRORS: readonly KnownSettingsError[] = [
  {
    status: 409,
    copy: 'An organization needs at least one owner. Make someone else an owner first.',
  },
];

const ROLE_CHANGE_KNOWN_ERRORS: readonly KnownSettingsError[] = [
  {
    status: 409,
    serverCode: 'member_role_changed',
    copy: 'This member’s role changed. Refresh the page and try again.',
  },
  ...LAST_OWNER_KNOWN_ERRORS,
];

const INVITE_KNOWN_ERRORS: readonly KnownSettingsError[] = [
  {
    status: 429,
    copy: "You've sent a lot of invitations recently. Try again later.",
  },
  {
    status: 409,
    serverCode: 'invite_refused',
    copy: "Couldn't add this member. They may already be in the organization or have a pending invitation.",
  },
];

function titleCaseRole(role: OrganizationRole): string {
  return role.charAt(0) + role.slice(1).toLowerCase();
}

export function TeamMembersSection({
  detail,
  viewerEmail,
  onDetailChange,
  onInvited,
  onLeft,
  adding,
  onAddingChange,
}: TeamMembersSectionProps): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(MEMBERS_ERROR_SCOPE);
  const { blockClassName } = useSettingsPrivacy();
  const manageMembers = canManageMembers(detail.viewerRole);
  const membersListRef = useRef<HTMLUListElement | null>(null);

  const [error, setError] = useState<SettingsFailure | null>(null);
  const [busyMemberId, setBusyMemberId] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const router = useSettingsRouter();
  const viewerIsLastOwner =
    detail.viewerRole === 'OWNER' &&
    detail.members.filter((member) => member.role === 'OWNER').length <= 1;
  const viewerIsOnlyMember = detail.members.length <= 1;
  const [loadedInvites, setPendingInvites] = useState<TeamInvite[]>([]);
  const inviteRefreshVersion = useRef(0);
  const [loadedInviteScope, setLoadedInviteScope] = useState('');
  const inviteScope = `${detail.id}:${detail.viewerRole}`;
  const pendingInvites = loadedInviteScope === inviteScope ? loadedInvites : [];
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(
    null,
  );

  const memberTeamNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const team of detail.subTeams) {
      if (team.memberCount < detail.members.length) map.set(team.id, team.name);
    }
    return map;
  }, [detail.subTeams, detail.members.length]);

  const normalizedViewerEmail = viewerEmail.trim().toLowerCase();
  const roleLabelPrefix = useId();

  const refreshInvites = useCallback(async (): Promise<void> => {
    const version = ++inviteRefreshVersion.current;
    if (!manageMembers) {
      return;
    }
    try {
      const invites: TeamInvite[] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await client.read('organization.invitations.list', {
          organizationId: detail.id,
          ...(cursor === undefined ? {} : { cursor }),
        });
        if (version !== inviteRefreshVersion.current) return;
        if (!page.enabled) {
          setPendingInvites([]);
          return;
        }
        invites.push(
          ...page.items.filter(
            (invite) =>
              invite.organizationId === detail.id && invite.status === 'ACTIVE',
          ),
        );
        cursor = page.nextCursor ?? undefined;
        if (cursor !== undefined) {
          if (cursors.has(cursor))
            throw new Error('Repeated invitation cursor');
          cursors.add(cursor);
        }
      } while (cursor !== undefined);
      setPendingInvites(invites);
      setLoadedInviteScope(inviteScope);
    } catch {
      if (version === inviteRefreshVersion.current) setPendingInvites([]);
    }
  }, [client, detail.id, manageMembers, inviteScope]);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      void refreshInvites();
    }, 0);
    return (): void => {
      window.clearTimeout(timeoutId);
      inviteRefreshVersion.current += 1;
    };
  }, [refreshInvites]);

  const handleChangeRole = async (
    member: OrganizationMember,
    role: OrganizationRole,
  ): Promise<void> => {
    if (
      role === member.role ||
      !canAssignRole(detail.viewerRole, member.role, role) ||
      (detail.viewerRole === 'ADMIN' &&
        member.email.trim().toLowerCase() === normalizedViewerEmail)
    ) {
      return;
    }
    try {
      setBusyMemberId(member.id);
      setError(null);
      const updated = await changeMemberRole(
        client,
        detail.id,
        member.id,
        role,
      );
      onDetailChange(updated);
    } catch (err) {
      setError(
        errorCopy.actionFailure(err, {
          action: 'change the role',
          known: ROLE_CHANGE_KNOWN_ERRORS,
        }),
      );
    } finally {
      setBusyMemberId(null);
    }
  };

  const handleRemove = async (member: OrganizationMember): Promise<void> => {
    try {
      setBusyMemberId(member.id);
      setError(null);
      const updated = await removeMember(client, detail.id, member.id);
      onDetailChange(updated);
    } catch (err) {
      setError(errorCopy.actionFailure(err, { action: 'remove the member' }));
    } finally {
      setBusyMemberId(null);
      setPendingAction(null);
    }
  };

  const handleLeave = async (): Promise<void> => {
    try {
      setLeaving(true);
      setError(null);
      await leaveOrganization(client, detail.id);
      setPendingAction(null);
      setLeaving(false);
      onLeft();
    } catch (err) {
      setError(
        errorCopy.actionFailure(err, {
          action: 'leave the organization',
          known: LAST_OWNER_KNOWN_ERRORS,
        }),
      );
      setLeaving(false);
      setPendingAction(null);
    }
  };

  const handleRevokeInvite = async (id: string): Promise<void> => {
    try {
      setRevokingId(id);
      setError(null);
      await client.write('organization.invitations.revoke', {
        organizationId: detail.id,
        inviteId: id,
      });
      await refreshInvites();
    } catch (err) {
      setError(
        errorCopy.actionFailure(err, { action: 'revoke the invitation' }),
      );
    } finally {
      setRevokingId(null);
      setPendingAction(null);
    }
  };

  return (
    <section className="flex flex-col gap-6" data-testid="team-members-section">
      <span id={`${roleLabelPrefix}-caption`} hidden>
        Role for
      </span>
      <ErrorBanner
        errorSource="team-members-section"
        className=""
        error={error?.copy}
        details={error?.details}
      />

      <ul
        ref={membersListRef}
        tabIndex={-1}
        aria-label="Members"
        className={`${SETTINGS_GROUP_GRID_CLASS} ${MEMBER_LIST_COLUMNS_CLASS}`}
      >
        {detail.members.map((member) => {
          const isViewer =
            member.email.trim().toLowerCase() === normalizedViewerEmail;
          const roleOptions = ASSIGNABLE_ROLES.filter((nextRole) =>
            canAssignRole(detail.viewerRole, member.role, nextRole),
          );
          const canEditRole =
            roleOptions.length > 0 &&
            !(detail.viewerRole === 'ADMIN' && isViewer);
          const canRemove =
            !isViewer && canRemoveMember(detail.viewerRole, member.role);
          const busy = busyMemberId === member.id;
          const teamNames = member.subTeamIds.flatMap((id) => {
            const name = memberTeamNameById.get(id);
            return name === undefined ? [] : [name];
          });
          const moreItems: DetailMoreMenuItem[] = [
            ...(isViewer
              ? [
                  {
                    id: 'leave',
                    label: 'Leave organization',
                    icon: <LogOut size="sm" aria-hidden />,
                    testId: 'team-leave',
                    disabled: leaving || viewerIsLastOwner,
                    ...(viewerIsLastOwner
                      ? {
                          reason: viewerIsOnlyMember
                            ? 'You’re the only member. Delete the organization instead.'
                            : 'Make someone else an owner first.',
                        }
                      : {}),
                    destructive: true,
                    onSelect: (): void => setPendingAction({ type: 'leave' }),
                  },
                  ...(viewerIsLastOwner && viewerIsOnlyMember
                    ? [
                        {
                          id: 'delete-organization',
                          label: 'Delete organization…',
                          icon: <Trash2 size="sm" aria-hidden />,
                          testId: 'team-delete-organization',
                          destructive: true,
                          onSelect: (): void =>
                            router.push(
                              settingsRouteToPath({
                                scope: 'organization',
                                organizationId: detail.id,
                                page: 'settings',
                              }),
                            ),
                        },
                      ]
                    : []),
                ]
              : []),
            ...(canRemove
              ? [
                  {
                    id: 'remove',
                    label: 'Remove member',
                    icon: <Trash2 size="sm" aria-hidden />,
                    testId: 'team-member-remove',
                    disabled: busy,
                    destructive: true,
                    onSelect: (): void =>
                      setPendingAction({ type: 'remove', member }),
                  },
                ]
              : []),
          ];
          return (
            <TeamMemberRow
              key={member.id}
              orgId={detail.id}
              member={member}
              isViewer={isViewer}
              teamNames={teamNames}
              nameId={`${roleLabelPrefix}-name-${member.id}`}
              roleControl={
                canEditRole ? (
                  <SettingsSelect
                    appearance="quiet"
                    value={member.role}
                    disabled={busy}
                    onValueChange={(next) => {
                      if (
                        next === 'OWNER' ||
                        next === 'ADMIN' ||
                        next === 'MEMBER'
                      ) {
                        void handleChangeRole(member, next);
                      }
                    }}
                    aria-labelledby={`${roleLabelPrefix}-caption ${roleLabelPrefix}-name-${member.id}`}
                    data-testid="team-member-role"
                    options={roleOptions.map((role) => ({
                      value: role,
                      label: titleCaseRole(role),
                    }))}
                  />
                ) : undefined
              }
              menu={
                <DetailMoreMenu
                  name={isViewer ? 'your membership' : 'this member'}
                  items={moreItems}
                  variant="ghost"
                  placement="bottom-right"
                  triggerTestId="team-member-more"
                  menuTestId="team-member-more-menu"
                />
              }
            />
          );
        })}
      </ul>

      {manageMembers && pendingInvites.length > 0 && (
        <SettingsRowsSection
          title="Pending invitations"
          description={
            detail.viewerRole === 'OWNER'
              ? undefined
              : 'Only the invitations you sent.'
          }
          dataTestId="team-pending-invites"
        >
          <ul
            aria-label="Pending invitations"
            className={`${SETTINGS_GROUP_GRID_CLASS} ${MEMBER_LIST_COLUMNS_CLASS}`}
          >
            {pendingInvites.map((invite) => (
              <li
                key={invite.externalId}
                data-testid="team-pending-invite-row"
                className={SETTINGS_GROUP_GRID_ROW_CLASS}
              >
                <div className="flex min-h-10 min-w-0 items-center gap-3">
                  <span className="flex size-8 shrink-0 items-center justify-center fg-tertiary">
                    <Mail size="md" aria-hidden />
                  </span>
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span
                      className={joinClassNames(
                        'truncate text-s font-medium fg-primary',
                        invite.invitedEmail ? blockClassName : '',
                      )}
                    >
                      {invite.invitedEmail ?? 'Invite link'}
                    </span>
                    {invite.organizationTeamName && (
                      <span className="truncate text-xs fg-secondary">
                        {invite.organizationTeamName}
                      </span>
                    )}
                  </span>
                </div>
                <div className="flex items-center justify-end gap-2 sm:contents">
                  <div className="flex items-center justify-end">
                    {invite.role && (
                      <span className="px-3 text-xs fg-secondary">
                        {titleCaseRole(invite.role)}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center justify-end">
                    <Button
                      size="compact"
                      variant="ghost"
                      onClick={() =>
                        setPendingAction({
                          type: 'revoke',
                          inviteId: invite.externalId,
                          email: invite.invitedEmail,
                        })
                      }
                      loading={revokingId === invite.externalId}
                      loadingLabel="Revoking…"
                      loadingSpinnerOnly
                      data-testid="team-invite-revoke"
                    >
                      Revoke
                    </Button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </SettingsRowsSection>
      )}

      {adding && (
        <AddMemberDialog
          orgId={detail.id}
          teamName={detail.name}
          subTeams={detail.subTeams}
          canAssignAdmin={canAssignRole(detail.viewerRole, 'MEMBER', 'ADMIN')}
          onClose={() => onAddingChange(false)}
          onInvited={() => {
            onInvited?.();
            void refreshInvites();
          }}
        />
      )}

      {pendingAction?.type === 'leave' && (
        <SettingsConfirmDialog
          title="Leave this organization?"
          message="You'll lose access to this organization and its teams. Worktrees, chats and Cowork entries you shared here stop being available to everyone. Your private projects here are archived, but your local files stay."
          confirmLabel="Leave organization"
          busyLabel="Leaving…"
          busy={leaving}
          destructive
          dataTestId="confirm-leave-team"
          onConfirm={() => void handleLeave()}
          onCancel={() => setPendingAction(null)}
        />
      )}

      {pendingAction?.type === 'remove' && (
        <SettingsConfirmDialog
          title={
            <>
              Remove{' '}
              <span className={blockClassName}>
                {pendingAction.member.name}
              </span>
              ?
            </>
          }
          message="They'll lose access to this organization and its teams. Worktrees, chats and Cowork entries they shared here stop being available to everyone. Their private projects here are archived. They keep their local files, but this organization's projects move to their Personal space."
          confirmLabel="Remove member"
          busyLabel="Removing…"
          busy={busyMemberId === pendingAction.member.id}
          destructive
          dataTestId="confirm-remove-member"
          onConfirm={() => void handleRemove(pendingAction.member)}
          onCancel={() => setPendingAction(null)}
          restoreFocusRef={membersListRef}
        />
      )}

      {pendingAction?.type === 'revoke' && (
        <SettingsConfirmDialog
          title="Revoke invite?"
          message={
            <>
              Revoke the invite
              {pendingAction.email ? (
                <>
                  {' '}
                  for{' '}
                  <span
                    className={joinClassNames(
                      'font-medium fg-primary',
                      blockClassName,
                    )}
                  >
                    {pendingAction.email}
                  </span>
                </>
              ) : null}
              ? The invite link will stop working.
            </>
          }
          confirmLabel="Revoke invite"
          busyLabel="Revoking…"
          busy={revokingId === pendingAction.inviteId}
          destructive
          dataTestId="confirm-revoke-invite"
          onConfirm={() => void handleRevokeInvite(pendingAction.inviteId)}
          onCancel={() => setPendingAction(null)}
          restoreFocusRef={membersListRef}
        />
      )}
    </section>
  );
}

interface AddMemberDialogProps {
  orgId: string;
  teamName: string;
  subTeams: OrganizationSubTeam[];
  canAssignAdmin: boolean;
  onClose: () => void;
  onInvited: () => void;
}

type AddAttempt =
  | { kind: 'created' }
  | { kind: 'failed'; failure: SettingsFailure };

const ADD_MEMBER_ACTION = 'add this member';

interface AddOutcome {
  emailQueued: boolean;
  emailSuppressed: boolean;
  email: string;
  role: OrganizationRole;
  url: string;
}

function AddMemberDialog({
  orgId,
  teamName,
  subTeams,
  canAssignAdmin,
  onClose,
  onInvited,
}: AddMemberDialogProps): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(MEMBERS_ERROR_SCOPE);
  const webOrigin = useSettingsHost().webOrigin();
  const { blockClassName } = useSettingsPrivacy();
  const fieldId = useId();
  const formId = `${fieldId}-form`;
  const roleOptions: AddableRole[] = canAssignAdmin
    ? ADDABLE_ROLES
    : ['MEMBER'];
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<AddableRole>('MEMBER');
  const [groupId, setGroupId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [outcome, setOutcome] = useState<AddOutcome | null>(null);
  const createInvite = async (trimmedEmail: string): Promise<AddAttempt> => {
    let parsed: OrganizationCreatedInvite;
    try {
      parsed = await client.write('organization.members.invite', {
        organizationId: orgId,
        ...(groupId ? { organizationTeamId: groupId } : {}),
        email: trimmedEmail,
        role,
      });
    } catch (error: unknown) {
      return {
        kind: 'failed',
        failure: errorCopy.actionFailure(error, {
          action: ADD_MEMBER_ACTION,
          known: INVITE_KNOWN_ERRORS,
        }),
      };
    }
    setOutcome({
      email: trimmedEmail,
      emailQueued: parsed.emailQueued,
      emailSuppressed: parsed.emailSuppressed,
      role: parsed.role,
      url: buildInviteUrl(webOrigin, parsed.code),
    });
    onInvited();
    return { kind: 'created' };
  };

  const handleSubmit = async (
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    const trimmed = email.trim();
    if (!trimmed) {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const result = await createInvite(trimmed);
      if (result.kind === 'failed') {
        setError(result.failure);
      }
    } catch (err) {
      setError(errorCopy.actionFailure(err, { action: ADD_MEMBER_ACTION }));
    } finally {
      setSubmitting(false);
    }
  };

  const footer = outcome ? (
    <>
      <Button
        size="compact"
        onClick={() => {
          setOutcome(null);
          setEmail('');
          setRole('MEMBER');
          setGroupId('');
          setError(null);
        }}
      >
        Add another
      </Button>
      <Button
        size="compact"
        variant="primary"
        onClick={onClose}
        data-testid="add-member-done"
      >
        Done
      </Button>
    </>
  ) : (
    <>
      <Button
        size="compact"
        variant="secondary"
        onClick={onClose}
        disabled={submitting}
        data-testid="add-member-cancel"
      >
        Cancel
      </Button>
      <Button
        size="compact"
        variant="primary"
        type="submit"
        form={formId}
        disabled={!email.trim()}
        loading={submitting}
        loadingLabel="Adding…"
        loadingSpinnerOnly
        data-testid="add-member-submit"
      >
        Add member
      </Button>
    </>
  );

  return (
    <DialogModal
      onClose={onClose}
      title="Add member"
      subtitle={`Add someone by email. We'll send them an invitation to join ${teamName}.`}
      maxWidth="md"
      footer={footer}
      closeOnBackdrop={!submitting}
      closeButtonDisabled={submitting}
      dataTestId="add-member-dialog"
    >
      {outcome ? (
        <div className="flex flex-col gap-4" data-testid="add-member-success">
          <Surface variant="subtle" corner="8" padding="default">
            <Stack gap="item">
              <Stack gap="tight">
                <p className="text-s font-medium fg-primary">
                  {outcome.emailSuppressed
                    ? 'Invitation requested recently'
                    : outcome.emailQueued
                      ? 'Invitation sent'
                      : 'Invitation created'}
                </p>
                <p
                  className={joinClassNames(
                    'text-s fg-secondary',
                    blockClassName,
                  )}
                >
                  {outcome.emailSuppressed ? (
                    <>
                      This invitation was requested recently, so we didn&apos;t
                      send another email. Copy the link below so {outcome.email}{' '}
                      can join {teamName} as {titleCaseRole(outcome.role)}.
                    </>
                  ) : outcome.emailQueued ? (
                    <>
                      We sent an invitation email to {outcome.email}.
                      They&apos;ll join {teamName} as{' '}
                      {titleCaseRole(outcome.role)}.
                    </>
                  ) : (
                    <>
                      Invitation created, but we couldn&apos;t send the email.
                      Copy the link below so {outcome.email} can join {teamName}{' '}
                      as {titleCaseRole(outcome.role)}.
                    </>
                  )}
                </p>
              </Stack>
              {outcome.emailQueued && !outcome.emailSuppressed ? (
                <div>
                  <CopyButton
                    value={outcome.url}
                    label="Copy invite link"
                    copiedLabel="Copied"
                    ariaLabel="Copy invite link"
                    size="compact"
                  />
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <Surface variant="base" corner="8" className="min-w-0 flex-1">
                    <code
                      className={joinClassNames(
                        'block truncate px-3 py-2 text-xs fg-secondary',
                        blockClassName,
                      )}
                    >
                      {outcome.url}
                    </code>
                  </Surface>
                  <CopyButton
                    value={outcome.url}
                    label="Copy"
                    copiedLabel="Copied"
                    ariaLabel="Copy invite link"
                    variant="secondary"
                    size="compact"
                  />
                </div>
              )}
            </Stack>
          </Surface>
        </div>
      ) : (
        <form
          id={formId}
          onSubmit={handleSubmit}
          className="flex flex-col gap-4"
        >
          <ErrorBanner
            errorSource="add-member-dialog"
            error={error?.copy}
            details={error?.details}
          />
          <FormField label="Email" id={`${fieldId}-email`}>
            <div className={joinClassNames('min-w-0 flex-1', blockClassName)}>
              <TextInput
                id={`${fieldId}-email`}
                density="settings"
                type="email"
                autoFocus
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                data-testid="add-member-email"
              />
            </div>
          </FormField>
          <div className="flex flex-wrap gap-3">
            <div className="min-w-0 flex-1">
              <FormField label="Role" id={`${fieldId}-role`}>
                <SettingsSelect
                  id={`${fieldId}-role`}
                  value={role}
                  onValueChange={(next) => {
                    if (
                      next === 'MEMBER' ||
                      (next === 'ADMIN' && canAssignAdmin)
                    ) {
                      setRole(next);
                    }
                  }}
                  data-testid="add-member-role"
                  width="fill"
                  options={roleOptions.map((option) => ({
                    value: option,
                    label: titleCaseRole(option),
                  }))}
                />
              </FormField>
            </div>
            {subTeams.length > 0 && (
              <div className="min-w-0 flex-1">
                <FormField label="Team (optional)" id={`${fieldId}-group`}>
                  <SettingsSelect
                    id={`${fieldId}-group`}
                    value={groupId}
                    onValueChange={setGroupId}
                    data-testid="add-member-group"
                    width="fill"
                    options={[
                      { value: '', label: 'No team' },
                      ...subTeams.map((team) => ({
                        value: team.id,
                        label: team.name,
                      })),
                    ]}
                  />
                </FormField>
              </div>
            )}
          </div>
        </form>
      )}
    </DialogModal>
  );
}
