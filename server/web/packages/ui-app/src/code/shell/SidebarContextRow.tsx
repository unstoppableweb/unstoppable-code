'use client';

import { ControlButton } from '@canopy/ui-shared/components';
import { ImageThumbnail } from '@canopy/ui-shared/components';
import { Badge, Dot } from '@canopy/ui-shared/primitives/Badge';
import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react';
import type { IncomingTeamInvitation } from '@canopy/protocol/settings/organization';
import type {
  WorkspaceContext,
  WorkspaceContextOrganization,
} from '@canopy/protocol/workspace-context';
import { isSameWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  ActionMenuRowStyle,
  Button,
  ConfirmDialog,
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  MenuLabel,
  Menu,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';
import { BalanceSurface } from '../../credits/BalanceSurface';
import {
  BuildingIcon,
  CheckIcon,
  ChevronDownMediumIcon,
  PersonIcon,
  SettingsIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { creditsBillingTargetPath } from '@canopy/protocol/billing';
import {
  SidebarCreateOrganizationMenuItem,
  SidebarDigestsMenuItem,
  SidebarFeedMenuItem,
  SidebarInviteTeamMenuItem,
  SidebarStatisticsMenuItem,
} from './AccountMenuActivityItem';
import {
  currentSidebarContextPage,
  resolveSidebarContextActions,
  type SidebarContextActions,
  type SidebarContextPage,
} from './sidebar-context-actions';
import type { SidebarContextInvitations } from './usePendingOrganizationInvitations';
import { ROLE_LABEL } from '../../settings/organization/team-role-label';

export interface SidebarContextOrgScopedActions {
  readonly authenticated?: boolean;
  readonly personalOrganizationId: string | null;
  readonly creditsVisible: boolean;
  readonly digestsVisible?: boolean;
  readonly personalDigestsVisible?: boolean;
  readonly currentPath?: string | null;
  readonly onOpenPath: (path: string) => void;
  readonly onSignIn?: () => void;
  readonly onCreateTeam?: () => void;
  readonly onInviteToTeam?: (
    organization: WorkspaceContextOrganization,
  ) => void;
  readonly credits?: {
    readonly organizationId: string;
    readonly balanceCredits: number | null;
    readonly refresh: () => void;
    readonly otherBillingSourceReady?: boolean;
  };
}

export interface SidebarContextRowProps {
  readonly context: WorkspaceContext;
  readonly organizations: readonly WorkspaceContextOrganization[];
  readonly onSelect: (context: WorkspaceContext) => void;
  readonly orgScoped: SidebarContextOrgScopedActions;
  readonly onOpenChange?: (open: boolean) => void;
  readonly disabled?: boolean;
  readonly placement?: 'footer' | 'top';
  readonly contextsWithUpdates?: ReadonlySet<string>;
  readonly invitations?: SidebarContextInvitations;
  readonly menuInstantInteractions?: boolean;
  readonly testIds?: {
    readonly row?: string;
    readonly menu?: string;
    readonly optionPersonal?: string;
    readonly optionOrganizationPrefix?: string;
    readonly credits?: string;
    readonly organizationSettings?: string;
    readonly attentionDot?: string;
    readonly activityPrefix?: string;
  };
}

interface NamedOrganization {
  readonly id: string;
  readonly name: string;
}

interface OrganizationOption<T extends NamedOrganization> {
  readonly organization: T;
  readonly secondary: string | null;
}

const IDENTITY_SUFFIX_LENGTH = 6;

function identitySuffix(id: string): string {
  return id.replace(/-/g, '').slice(-IDENTITY_SUFFIX_LENGTH);
}

export function buildOrganizationOptions<T extends NamedOrganization>(
  organizations: readonly T[],
): OrganizationOption<T>[] {
  const counts = new Map<string, number>();
  for (const organization of organizations) {
    const key = organization.name.trim().toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...organizations]
    .sort(
      (a, b) =>
        a.name
          .trim()
          .toLowerCase()
          .localeCompare(b.name.trim().toLowerCase()) ||
        a.id.localeCompare(b.id),
    )
    .map((organization) => ({
      organization,
      secondary:
        (counts.get(organization.name.trim().toLowerCase()) ?? 0) > 1
          ? identitySuffix(organization.id)
          : null,
    }));
}

function pendingInvitationsPhrase(count: number): string {
  return `${count} pending ${count === 1 ? 'invitation' : 'invitations'}`;
}

interface ContextAttention {
  readonly updated: boolean;
}

function contextAttention(
  currentKey: string,
  contextsWithUpdates: ReadonlySet<string> | undefined,
): (key: string) => ContextAttention {
  return (key) => ({
    updated: key !== currentKey && (contextsWithUpdates?.has(key) ?? false),
  });
}

function contextOptionLabel(name: string, attention: ContextAttention): string {
  return [name, ...(attention.updated ? ['has updates'] : [])].join(', ');
}

function contextTriggerLabel(
  currentLabel: string,
  options: readonly OrganizationOption<NamedOrganization>[],
  attentionOf: (key: string) => ContextAttention,
  pendingInvitations: number,
): { readonly label: string; readonly attention: boolean } {
  const listedContexts = [
    { name: 'Personal', ...attentionOf('personal') },
    ...options.map(({ organization, secondary }) => ({
      name: secondary ? `${organization.name} ${secondary}` : organization.name,
      ...attentionOf(organization.id),
    })),
  ];
  const updatedContextNames = listedContexts
    .filter(({ updated }) => updated)
    .map(({ name }) => name);
  return {
    label: [
      `Workspace context: ${currentLabel}`,
      ...(updatedContextNames.length > 0
        ? [`updates in ${updatedContextNames.join(', ')}`]
        : []),
      ...(pendingInvitations > 0
        ? [pendingInvitationsPhrase(pendingInvitations)]
        : []),
    ].join(', '),
    attention: updatedContextNames.length > 0 || pendingInvitations > 0,
  };
}

function UpdatesDot({ testId }: { readonly testId: string }): JSX.Element {
  return (
    <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
      <Dot tone="unread" data-testid={testId} />
    </span>
  );
}

export function SidebarContextGlyph({
  kind,
  logoUrl,
}: {
  readonly kind: WorkspaceContext['kind'];
  readonly logoUrl?: string | null;
}): JSX.Element {
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  if (kind === 'personal') {
    return (
      <PersonIcon
        size={16}
        aria-hidden="true"
        data-testid="sidebar-context-glyph-person"
      />
    );
  }
  if (logoUrl && brokenSrc !== logoUrl) {
    return (
      <ImageThumbnail
        variant="sidebar-icon"
        src={logoUrl}
        width={16}
        height={16}
        alt=""
        aria-hidden="true"
        data-testid="sidebar-context-glyph-logo"
        onError={() => setBrokenSrc(logoUrl)}
      />
    );
  }
  return (
    <BuildingIcon
      size={16}
      aria-hidden="true"
      data-testid="sidebar-context-glyph-building"
    />
  );
}

function contextActions(
  context: WorkspaceContext,
  organizations: readonly WorkspaceContextOrganization[],
  orgScoped: SidebarContextOrgScopedActions,
): SidebarContextActions {
  return resolveSidebarContextActions({
    context,
    organizations,
    authenticated: orgScoped.authenticated,
    personalOrganizationId: orgScoped.personalOrganizationId,
    creditsVisible: orgScoped.creditsVisible,
    digestsVisible: orgScoped.digestsVisible,
    personalDigestsVisible: orgScoped.personalDigestsVisible,
  });
}

export function SidebarContextRow({
  context,
  organizations,
  onSelect,
  orgScoped,
  onOpenChange,
  disabled = false,
  placement = 'footer',
  contextsWithUpdates,
  invitations: invitationsProp,
  menuInstantInteractions = false,
  testIds,
}: SidebarContextRowProps): JSX.Element {
  const invitations =
    orgScoped.authenticated === false ? undefined : invitationsProp;
  const [open, setOpenState] = useState(false);
  const setOpen = (next: boolean): void => {
    setOpenState(next);
    if (next !== open) onOpenChange?.(next);
    if (next && !open) invitations?.refresh();
  };
  const [declining, setDeclining] = useState<IncomingTeamInvitation | null>(
    null,
  );
  const declineScope = useRef<object | null | undefined>(undefined);
  const declineRequest = useRef(0);
  const declineSubmitting = useRef(false);
  const [declineError, setDeclineError] = useState<string | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const options = useMemo(
    () => buildOrganizationOptions(organizations),
    [organizations],
  );

  const current =
    context.kind === 'organization'
      ? (organizations.find(
          (organization) => organization.id === context.organizationId,
        ) ?? null)
      : null;
  const currentLabel =
    context.kind === 'personal'
      ? 'Personal'
      : (current?.name ?? 'Organization');
  const currentKey =
    context.kind === 'personal' ? 'personal' : context.organizationId;
  const { label: triggerLabel, attention: triggerAttention } =
    contextTriggerLabel(
      currentLabel,
      options,
      contextAttention(currentKey, contextsWithUpdates),
      invitations?.items.length ?? 0,
    );
  const closeMenu = (): void => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const declineBusy =
    declining !== null &&
    invitations?.pending?.inviteId === declining.id &&
    invitations.pending.action === 'decline';
  const declineListed =
    declining !== null &&
    (invitations?.items.some((invite) => invite.id === declining.id) ?? false);
  const declineTarget =
    declining !== null &&
    invitations &&
    declineScope.current === invitations.scope &&
    (declineListed || declineBusy)
      ? declining
      : null;
  useEffect(() => {
    if (declining !== null && declineTarget === null) {
      declineRequest.current += 1;
      declineSubmitting.current = false;
      setDeclining(null);
      setDeclineError(null);
    }
  }, [declining, declineTarget]);
  const confirmDecline = (invite: IncomingTeamInvitation): void => {
    if (!invitations || declineBusy || declineSubmitting.current) return;
    declineSubmitting.current = true;
    const request = ++declineRequest.current;
    setDeclineError(null);
    void invitations.decline(invite).then((result) => {
      if (request !== declineRequest.current) return;
      declineSubmitting.current = false;
      if (result.kind === 'failed') {
        setDeclineError(result.message);
        return;
      }
      if (result.kind === 'declined' || result.kind === 'unavailable')
        setDeclining(null);
    });
  };
  const cancelDecline = (): void => {
    declineRequest.current += 1;
    declineSubmitting.current = false;
    if (declineError !== null) invitations?.dismissError();
    setDeclining(null);
    setDeclineError(null);
  };

  useEffect(
    () => (): void => {
      declineRequest.current += 1;
    },
    [],
  );

  const atTop = placement === 'top';
  const currentPage = currentSidebarContextPage(
    contextActions(context, organizations, orgScoped),
    orgScoped.currentPath,
  );

  return (
    <div className="relative w-full min-w-0">
      <div
        ref={rowRef}
        className="group/sidebar-item flex w-full items-center gap-0"
      >
        <ControlButton
          ref={triggerRef}
          disabled={disabled}
          onClick={() => setOpen(!open)}
          data-testid={testIds?.row ?? 'sidebar-context-row'}
          aria-expanded={open}
          aria-haspopup="menu"
          aria-controls={open ? menuId : undefined}
          aria-label={triggerLabel}
          aria-current={currentPage === null ? undefined : 'page'}
          {...(atTop
            ? { presentation: 'sidebar-context-picker-top' }
            : { presentation: 'sidebar-nav', appearance: {} })}
        >
          <span
            className={
              atTop
                ? 'ml-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center fg-secondary'
                : 'inline-flex h-4 w-4 shrink-0 items-center justify-center fg-secondary'
            }
          >
            <SidebarContextGlyph
              kind={context.kind}
              logoUrl={current?.logoUrl}
            />
          </span>
          <span
            className={
              atTop
                ? 'min-w-0 truncate-fade leading-snug'
                : 'min-w-0 flex-1 truncate-fade leading-snug'
            }
            title={currentLabel}
          >
            {currentLabel}
          </span>
          {triggerAttention ? (
            <UpdatesDot
              testId={testIds?.attentionDot ?? 'sidebar-context-attention-dot'}
            />
          ) : null}
          <ChevronDownMediumIcon
            size={16}
            aria-hidden="true"
            className="shrink-0 fg-secondary"
          />
        </ControlButton>
      </div>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={rowRef}
        returnFocusRef={triggerRef}
        placement={atTop ? 'bottom-left' : 'top-left'}
        aria-label="Switch context"
        data-testid={testIds?.menu ?? 'sidebar-context-menu'}
        className={`pointer-coarse:[&_.canopy-dropdown-menu-item]:min-h-11 ${
          menuInstantInteractions ? 'sidebar-instant-interactions w-64' : 'w-64'
        }`}
        closeOnSelect={false}
      >
        <SidebarContextMenuItems
          context={context}
          organizations={organizations}
          contextsWithUpdates={contextsWithUpdates}
          onClose={closeMenu}
          onSelect={onSelect}
          orgScoped={orgScoped}
          invitations={invitations}
          onRequestDecline={(invite): void => {
            declineRequest.current += 1;
            declineScope.current = invitations?.scope;
            setDeclineError(null);
            setDeclining(invite);
          }}
          disabled={disabled}
          testIds={testIds}
        />
      </Menu>
      {!open && invitations?.error && declineTarget === null ? (
        <InvitationAlert
          error={invitations.error}
          onReview={invitations.review}
          onDismiss={invitations.dismissError}
          placement="row"
        />
      ) : null}
      {declineTarget !== null ? (
        <ConfirmDialog
          title="Decline invitation?"
          message={
            <>
              Decline the invitation to join{' '}
              <span className="font-medium fg-primary">
                {declineTarget.organizationName}
              </span>
              ? An owner will have to invite you again to rejoin.
            </>
          }
          confirmLabel="Decline invitation"
          busyLabel="Declining…"
          busy={declineBusy}
          errorMessage={declineError}
          errorSource="sidebar-context-invitations-error"
          destructive
          focusCancel
          dataTestId="sidebar-context-decline-invitation"
          confirmTestId="sidebar-context-decline-invitation-confirm"
          cancelTestId="sidebar-context-decline-invitation-cancel"
          restoreFocusRef={triggerRef}
          onConfirm={(): void => confirmDecline(declineTarget)}
          onCancel={cancelDecline}
        />
      ) : null}
    </div>
  );
}

function InvitationAlert({
  error,
  onReview,
  onDismiss,
  placement,
}: {
  readonly error: NonNullable<SidebarContextInvitations['error']>;
  readonly onReview: () => void;
  readonly onDismiss: () => void;
  readonly placement: 'menu' | 'row';
}): JSX.Element {
  if (placement === 'menu') {
    return (
      <>
        <div className="px-1 py-1">
          <Notice
            errorSource="sidebar-context-invitations-error"
            intent="destructive"
            data-testid="sidebar-context-invitations-error"
          >
            {error.message}
          </Notice>
        </div>
        {error.kind === 'follow-up' ? (
          <ActionMenuRowStyle>
            <MenuItem
              data-testid="sidebar-context-invitations-open-organizations"
              onClick={onReview}
            >
              <MenuItemIcon>
                <BuildingIcon size="xl" />
              </MenuItemIcon>
              Open organizations
            </MenuItem>
          </ActionMenuRowStyle>
        ) : null}
      </>
    );
  }
  return (
    <div className="pt-1">
      <Notice
        errorSource="sidebar-context-invitations-error"
        intent="destructive"
        data-testid="sidebar-context-invitations-error"
        actionsPlacement="below"
        onDismiss={onDismiss}
        dismissTestId="sidebar-context-invitations-dismiss"
        actions={
          error.kind === 'follow-up' ? (
            <NoticeButton
              data-testid="sidebar-context-invitations-open-organizations"
              onClick={(): void => {
                onDismiss();
                onReview();
              }}
            >
              Open organizations
            </NoticeButton>
          ) : undefined
        }
      >
        {error.message}
      </Notice>
    </div>
  );
}

function invitationLabels(
  items: readonly IncomingTeamInvitation[],
): Map<string, string> {
  const counts = new Map<string, number>();
  for (const invite of items) {
    const key = invite.organizationName.trim().toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Map(
    items.map((invite) => {
      const repeated =
        (counts.get(invite.organizationName.trim().toLowerCase()) ?? 0) > 1;
      const detail = [invite.organizationTeamName, ROLE_LABEL[invite.role]]
        .filter(Boolean)
        .join(', ');
      return [
        invite.id,
        repeated
          ? `${invite.organizationName} (${detail})`
          : invite.organizationName,
      ];
    }),
  );
}

function ContextInvitationItems({
  invitations,
  onClose,
  onRequestDecline,
}: {
  readonly invitations: SidebarContextInvitations;
  readonly onClose: () => void;
  readonly onRequestDecline?: (invite: IncomingTeamInvitation) => void;
}): JSX.Element | null {
  const { items, pending, error } = invitations;
  const labels = useMemo(() => invitationLabels(items), [items]);
  if (items.length === 0 && error === null) return null;
  const busy = pending !== null;
  return (
    <div role="presentation" data-testid="sidebar-context-invitations">
      <MenuDivider />
      {items.length > 0 ? <MenuLabel>Invitations</MenuLabel> : null}
      {items.map((invite) => {
        const label = labels.get(invite.id) ?? invite.organizationName;
        const needsReview = (invite.enforcedSettings ?? []).some((org) =>
          org.policies.some((policy) => policy.kind !== 'usage-data'),
        );
        const joining =
          pending?.inviteId === invite.id && pending.action === 'accept';
        return (
          <div
            key={invite.id}
            role="presentation"
            data-testid={`sidebar-context-invitation-${invite.id}`}
            className="flex flex-col px-2 pb-1"
          >
            <div
              role="presentation"
              className="flex h-8 min-w-0 items-center gap-2 text-s fg-primary"
            >
              <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
                <SidebarContextGlyph kind="organization" />
              </span>
              <span
                className="min-w-0 flex-1 truncate-fade"
                title={invite.organizationName}
              >
                {invite.organizationName}
              </span>
              <Badge>{ROLE_LABEL[invite.role]}</Badge>
            </div>
            <div role="presentation" className="flex items-center gap-1 pl-5">
              {needsReview ? (
                <Button
                  variant="ghost"
                  size="compact"
                  role="menuitem"
                  aria-label={`Review invitation to ${label}`}
                  data-testid={`sidebar-context-invitation-review-${invite.id}`}
                  disabled={busy}
                  onClick={(): void => {
                    onClose();
                    invitations.review();
                  }}
                >
                  Review invitation
                </Button>
              ) : (
                <Button
                  variant="ghost"
                  size="compact"
                  role="menuitem"
                  aria-label={`Accept invitation to ${label}`}
                  data-testid={`sidebar-context-invitation-accept-${invite.id}`}
                  disabled={busy}
                  onClick={(): void => {
                    let closed = false;
                    void invitations
                      .accept(invite, (): void => {
                        closed = true;
                        onClose();
                      })
                      .then((result) => {
                        if (!closed && result.kind === 'accepted') onClose();
                      });
                  }}
                >
                  {joining ? 'Joining…' : 'Accept'}
                </Button>
              )}
              {onRequestDecline ? (
                <Button
                  variant="ghost"
                  size="compact"
                  role="menuitem"
                  aria-label={`Decline invitation to ${label}`}
                  data-testid={`sidebar-context-invitation-decline-${invite.id}`}
                  disabled={busy}
                  onClick={(): void => {
                    onClose();
                    onRequestDecline(invite);
                  }}
                >
                  Decline
                </Button>
              ) : null}
            </div>
          </div>
        );
      })}
      {error !== null ? (
        <InvitationAlert
          error={error}
          onReview={(): void => {
            onClose();
            invitations.dismissError();
            invitations.review();
          }}
          onDismiss={invitations.dismissError}
          placement="menu"
        />
      ) : null}
    </div>
  );
}

export interface SidebarContextMenuItemsProps {
  readonly context: WorkspaceContext;
  readonly organizations: readonly WorkspaceContextOrganization[];
  readonly onSelect: (context: WorkspaceContext) => void;
  readonly orgScoped: SidebarContextOrgScopedActions;
  readonly onClose: () => void;
  readonly contextsWithUpdates?: ReadonlySet<string>;
  readonly invitations?: SidebarContextInvitations;
  readonly onRequestDecline?: (invite: IncomingTeamInvitation) => void;
  readonly disabled?: boolean;
  readonly testIds?: SidebarContextRowProps['testIds'];
}

function ContextCreditsMenuItem({
  organizationId,
  credits,
  onSelect,
  testId,
}: {
  readonly organizationId: string;
  readonly credits: SidebarContextOrgScopedActions['credits'];
  readonly onSelect: () => void;
  readonly testId: string;
}): JSX.Element {
  const current = credits?.organizationId === organizationId ? credits : null;
  const refresh = current?.refresh;
  useEffect(() => {
    refresh?.();
  }, [refresh]);
  return (
    <BalanceSurface
      density="row"
      balanceCredits={current?.balanceCredits ?? null}
      onSelect={onSelect}
      otherBillingSourceReady={current?.otherBillingSourceReady === true}
      data-testid={testId}
    />
  );
}

function ContextOrgScopedItems({
  actions,
  orgScoped,
  onClose,
  testIds,
}: {
  readonly actions: SidebarContextActions;
  readonly orgScoped: SidebarContextOrgScopedActions;
  readonly onClose: () => void;
  readonly testIds: SidebarContextRowProps['testIds'];
}): JSX.Element | null {
  const { onOpenPath, onCreateTeam, onInviteToTeam } = orgScoped;
  const currentPage: SidebarContextPage | null = currentSidebarContextPage(
    actions,
    orgScoped.currentPath,
  );
  const openPath = (path: string): void => {
    onClose();
    onOpenPath(path);
  };
  const invite = actions.invite;
  let inviteClick: (() => void) | null = null;
  if (invite?.kind === 'create-team' && onCreateTeam) {
    inviteClick = (): void => {
      onClose();
      onCreateTeam();
    };
  } else if (invite?.kind === 'invite' && onInviteToTeam) {
    const organization = invite.organization;
    inviteClick = (): void => {
      onClose();
      onInviteToTeam(organization);
    };
  }
  const creditsOrganizationId = actions.creditsOrganizationId;
  if (
    actions.feedPath === null &&
    actions.statisticsPath === null &&
    actions.digestsPath === null &&
    !inviteClick &&
    creditsOrganizationId === null &&
    actions.settingsPath === null
  ) {
    return null;
  }
  return (
    <>
      <MenuDivider />
      <ActionMenuRowStyle>
        {invite && inviteClick ? (
          <SidebarInviteTeamMenuItem kind={invite.kind} onClick={inviteClick} />
        ) : null}
        {actions.feedPath !== null ? (
          <SidebarFeedMenuItem
            path={actions.feedPath}
            onOpenPath={openPath}
            current={currentPage === 'feed'}
          />
        ) : null}
        {actions.statisticsPath !== null ? (
          <SidebarStatisticsMenuItem
            path={actions.statisticsPath}
            onOpenPath={openPath}
            current={currentPage === 'statistics'}
          />
        ) : null}
        {actions.digestsPath !== null ? (
          <SidebarDigestsMenuItem
            path={actions.digestsPath}
            onOpenPath={openPath}
            current={currentPage === 'digests'}
          />
        ) : null}
        {creditsOrganizationId !== null ? (
          <ContextCreditsMenuItem
            organizationId={creditsOrganizationId}
            credits={orgScoped.credits}
            onSelect={(): void =>
              openPath(
                creditsBillingTargetPath({
                  kind: 'organization',
                  organizationId: creditsOrganizationId,
                }),
              )
            }
            testId={testIds?.credits ?? 'sidebar-context-menu-item-ai-credits'}
          />
        ) : null}
        {actions.settingsPath !== null ? (
          <MenuItem
            data-testid={
              testIds?.organizationSettings ??
              'sidebar-context-organization-settings'
            }
            onClick={(): void => {
              if (actions.settingsPath !== null) openPath(actions.settingsPath);
            }}
          >
            <MenuItemIcon>
              <SettingsIcon />
            </MenuItemIcon>
            Organization settings
          </MenuItem>
        ) : null}
      </ActionMenuRowStyle>
    </>
  );
}

export function SidebarContextMenuItems({
  context,
  organizations,
  onSelect,
  orgScoped,
  onClose,
  contextsWithUpdates,
  invitations,
  onRequestDecline,
  disabled = false,
  testIds,
}: SidebarContextMenuItemsProps): JSX.Element {
  const options = useMemo(
    () => buildOrganizationOptions(organizations),
    [organizations],
  );
  const currentKey =
    context.kind === 'personal' ? 'personal' : context.organizationId;
  const attentionOf = contextAttention(currentKey, contextsWithUpdates);
  const personalAttention = attentionOf('personal');
  const personalNeedsAttention = personalAttention.updated;
  const activityPrefix = testIds?.activityPrefix ?? 'sidebar-context-activity-';
  const optionPrefix =
    testIds?.optionOrganizationPrefix ?? 'sidebar-context-option-';
  const select = (next: WorkspaceContext): void => {
    onClose();
    invitations?.cancelFollowUp?.();
    if (!isSameWorkspaceContext(next, context)) {
      onSelect(next);
    }
  };
  const actions = contextActions(context, organizations, orgScoped);
  const createOrganizationPath = actions.createOrganizationPath;
  return (
    <>
      <MenuItem
        role="menuitemradio"
        aria-checked={context.kind === 'personal'}
        aria-label={
          personalNeedsAttention
            ? contextOptionLabel('Personal', personalAttention)
            : undefined
        }
        data-testid={
          testIds?.optionPersonal ?? 'sidebar-context-option-personal'
        }
        disabled={disabled}
        onClick={() => select({ kind: 'personal' })}
      >
        <MenuItemIcon>
          <SidebarContextGlyph kind="personal" />
        </MenuItemIcon>
        <span className="min-w-0 flex-1 truncate">Personal</span>
        {personalNeedsAttention ? (
          <UpdatesDot testId={`${activityPrefix}personal`} />
        ) : null}
        {context.kind === 'personal' ? (
          <CheckIcon size={16} aria-hidden="true" className="shrink-0" />
        ) : null}
      </MenuItem>
      {options.map(({ organization, secondary }) => {
        const selected =
          context.kind === 'organization' &&
          context.organizationId === organization.id;
        const attention = attentionOf(organization.id);
        const needsAttention = attention.updated;
        const name = secondary
          ? `${organization.name} ${secondary}`
          : organization.name;
        return (
          <MenuItem
            key={organization.id}
            role="menuitemradio"
            aria-checked={selected}
            aria-label={
              needsAttention
                ? contextOptionLabel(name, attention)
                : secondary
                  ? name
                  : undefined
            }
            data-testid={`${optionPrefix}${organization.id}`}
            disabled={disabled}
            onClick={() =>
              select({
                kind: 'organization',
                organizationId: organization.id,
              })
            }
          >
            <MenuItemIcon>
              <SidebarContextGlyph
                kind="organization"
                logoUrl={organization.logoUrl}
              />
            </MenuItemIcon>
            <span className="min-w-0 flex-1 truncate">{organization.name}</span>
            {secondary ? (
              <span className="shrink-0 text-xs fg-secondary">{secondary}</span>
            ) : null}
            {needsAttention ? (
              <UpdatesDot testId={`${activityPrefix}${organization.id}`} />
            ) : null}
            {selected ? (
              <CheckIcon size={16} aria-hidden="true" className="shrink-0" />
            ) : null}
          </MenuItem>
        );
      })}
      {invitations && orgScoped.authenticated !== false ? (
        <ContextInvitationItems
          invitations={invitations}
          onClose={onClose}
          onRequestDecline={onRequestDecline}
        />
      ) : null}
      {createOrganizationPath !== null ? (
        <ActionMenuRowStyle>
          <SidebarCreateOrganizationMenuItem
            onClick={(): void => {
              onClose();
              orgScoped.onOpenPath(createOrganizationPath);
            }}
          />
        </ActionMenuRowStyle>
      ) : orgScoped.authenticated === false &&
        orgScoped.onSignIn !== undefined ? (
        <ActionMenuRowStyle>
          <SidebarCreateOrganizationMenuItem
            onClick={(): void => {
              onClose();
              orgScoped.onSignIn?.();
            }}
          />
        </ActionMenuRowStyle>
      ) : null}
      <ContextOrgScopedItems
        actions={actions}
        orgScoped={orgScoped}
        onClose={onClose}
        testIds={testIds}
      />
    </>
  );
}
