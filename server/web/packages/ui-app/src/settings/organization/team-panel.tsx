'use client';

import { StatusIllustration } from '@canopy/ui-shared/components';
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { Check, Mail, Plus, Users, X } from '@canopy/ui-shared/icons/AppIcons';
import {
  Stack,
  Button,
  DelayedLoadingPlaceholder,
  EmptyState,
  ErrorBanner,
  OrgEnforcedConsentList,
  Heading,
} from '@canopy/ui-shared/components';
import type {
  IncomingTeamInvitation,
  OrganizationSummary,
} from '@canopy/protocol/settings';
import {
  SettingsConfirmDialog,
  useSettingsClient,
  useSettingsPrivacy,
  useSettingsRouter,
  useSettingsWorkspaceContext,
} from '../host';
import { useSettingsErrorCopy } from '../errors';
import {
  listIncomingInvitations,
  listOrganizations,
  respondToInvitation,
} from './team-api';
import { ROLE_LABEL } from './team-role-label';
import { OrganizationListSkeleton } from './organization-list-skeleton';
import { OrganizationRow } from './organization-row';
import { useMembershipChangeFollowUp } from './membership-change';
import { resolveJoinedOrganization } from './resolve-joined-organization';
import type { SettingsFailure } from '../errors';
import { Surface } from '@canopy/ui-shared/components';
import { recordSurfacedError } from '@canopy/ui-shared/lib';

export type TeamPanelStatus = 'loading' | 'ready' | 'error';

export interface TeamPanelState {
  readonly status: TeamPanelStatus;
  readonly hasOrgs: boolean;
}

export interface TeamPanelProps {
  readonly initialOrganizations?: OrganizationSummary[];
  readonly initialInvitations?: IncomingTeamInvitation[];
  readonly onCreate: () => void;
  readonly onStateChange?: (state: TeamPanelState) => void;
}

export function TeamPanel({
  initialOrganizations,
  initialInvitations,
  onCreate,
  onStateChange,
}: TeamPanelProps): JSX.Element {
  const router = useSettingsRouter();
  const client = useSettingsClient();
  const { blockClassName } = useSettingsPrivacy();
  const errorCopy = useSettingsErrorCopy('settings.organizations');
  const followMembershipChange = useMembershipChangeFollowUp();
  const { selectOrganization } = useSettingsWorkspaceContext();
  const [prefilled] = useState(
    initialOrganizations !== undefined && initialInvitations !== undefined,
  );
  const [status, setStatus] = useState<TeamPanelStatus>(
    prefilled ? 'ready' : 'loading',
  );
  const [organizations, setOrganizations] = useState<OrganizationSummary[]>(
    initialOrganizations ?? [],
  );
  const [invitations, setInvitations] = useState<IncomingTeamInvitation[]>(
    initialInvitations ?? [],
  );
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [actionError, setActionError] = useState<SettingsFailure | null>(null);
  const [respondingId, setRespondingId] = useState<string | null>(null);
  const [pendingDecline, setPendingDecline] =
    useState<IncomingTeamInvitation | null>(null);

  const refreshGenerationRef = useRef(0);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
      refreshGenerationRef.current += 1;
    };
  }, [client]);

  const refresh = useCallback(async (): Promise<
    OrganizationSummary[] | null
  > => {
    refreshGenerationRef.current += 1;
    const generation = refreshGenerationRef.current;
    try {
      setStatus((current) => (current === 'ready' ? current : 'loading'));
      setLoadError(null);
      const loadInvitations = async (): Promise<IncomingTeamInvitation[]> => {
        try {
          return await listIncomingInvitations(client);
        } catch (error: unknown) {
          if (
            mountedRef.current &&
            refreshGenerationRef.current === generation
          ) {
            recordSurfacedError({
              chokePoint: 'notice',
              identifier: 'team-panel-invitations-load',
              error,
            });
          }
          return [];
        }
      };
      const [orgs, incoming] = await Promise.all([
        listOrganizations(client),
        loadInvitations(),
      ]);
      setOrganizations(orgs);
      setInvitations(incoming);
      setStatus('ready');
      return orgs;
    } catch (err) {
      setLoadError(errorCopy.loadFailure(err));
      setStatus('error');
      return null;
    }
  }, [client, errorCopy]);

  const handleRespond = useCallback(
    async (
      invite: IncomingTeamInvitation,
      action: 'accept' | 'decline',
    ): Promise<void> => {
      try {
        setRespondingId(invite.id);
        setActionError(null);
        await respondToInvitation(client, invite.id, action);
        if (action === 'accept') followMembershipChange();
        const listed = await refresh();
        const match =
          action === 'accept' && listed !== null
            ? resolveJoinedOrganization({
                invite,
                before: organizations,
                after: listed,
              })
            : null;
        if (match !== null) selectOrganization(match.id);
      } catch (err) {
        setActionError(
          errorCopy.actionFailure(err, {
            action:
              action === 'accept'
                ? 'accept the invitation'
                : 'decline the invitation',
          }),
        );
      } finally {
        setRespondingId(null);
        setPendingDecline(null);
      }
    },
    [
      client,
      errorCopy,
      followMembershipChange,
      organizations,
      refresh,
      selectOrganization,
    ],
  );

  useEffect(() => {
    if (prefilled) return undefined;
    const timeoutId = window.setTimeout(() => {
      void refresh();
    }, 0);
    return (): void => {
      window.clearTimeout(timeoutId);
    };
  }, [prefilled, refresh]);

  const hasOrgs = organizations.length > 0;

  useEffect(() => {
    onStateChange?.({ status, hasOrgs });
  }, [onStateChange, status, hasOrgs]);

  return (
    <section className="flex flex-col gap-6" data-testid="team-panel">
      <ErrorBanner
        errorSource="team-panel-load"
        className=""
        error={loadError?.copy}
        details={loadError?.details}
        onRetry={() => void refresh()}
      />
      <ErrorBanner
        errorSource="team-panel-action"
        className=""
        error={actionError?.copy}
        details={actionError?.details}
      />

      {status === 'ready' && invitations.length > 0 && (
        <div className="flex flex-col gap-3" data-testid="team-invitations">
          <Heading level={2} variant="title">
            Pending invitations
          </Heading>

          <ul className="flex flex-col gap-3">
            {invitations.map((invite) => {
              const busy = respondingId === invite.id;
              return (
                <Surface
                  as="li"
                  variant="outline"
                  corner="8"
                  key={invite.id}
                  data-testid="team-invitation-row"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <StatusIllustration variant="member" tone="neutral">
                        <Mail size={14} />
                      </StatusIllustration>
                      <Stack gap="tight" className="min-w-0">
                        <p className="truncate text-s font-medium fg-primary">
                          {invite.organizationName}
                        </p>
                        <p className="truncate text-xs fg-secondary">
                          {[
                            ROLE_LABEL[invite.role],
                            invite.organizationTeamName,
                          ]
                            .filter(Boolean)
                            .join(' · ')}{' '}
                          · from{' '}
                          <span className={blockClassName}>
                            {invite.invitedByName}
                          </span>
                        </p>
                      </Stack>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="secondary"
                        size="compact"
                        onClick={() => void handleRespond(invite, 'accept')}
                        loading={busy}
                        loadingLabel="Joining…"
                        loadingSpinnerOnly
                        data-testid="team-invitation-accept"
                      >
                        <Check size={13} />
                        Accept
                      </Button>
                      <Button
                        variant="secondary"
                        size="compact"
                        onClick={() => setPendingDecline(invite)}
                        disabled={busy}
                        data-testid="team-invitation-decline"
                      >
                        <X size={13} />
                        Decline
                      </Button>
                    </div>
                    <div className="w-full basis-full pt-2 empty:hidden">
                      <OrgEnforcedConsentList
                        settings={invite.enforcedSettings}
                        heading="Required organization settings:"
                      />
                    </div>
                  </div>
                </Surface>
              );
            })}
          </ul>
        </div>
      )}

      {status === 'loading' && (
        <DelayedLoadingPlaceholder>
          <OrganizationListSkeleton />
        </DelayedLoadingPlaceholder>
      )}

      {status === 'ready' && !hasOrgs && (
        <EmptyState
          testId="team-panel-empty"
          icon={<Users size={20} className="fg-secondary" aria-hidden />}
          title="You’re not part of an organization yet."
          subtitle="Create one to invite collaborators and organize teams."
          action={
            <Button
              variant="secondary"
              size="compact"
              onClick={onCreate}
              data-testid="team-panel-create-empty"
            >
              <Plus size={14} />
              Create an organization
            </Button>
          }
        />
      )}

      {status === 'ready' && hasOrgs && (
        <ul className="flex flex-col gap-3">
          {organizations.map((org) => (
            <li key={org.id}>
              <OrganizationRow
                org={org}
                onOpen={() => {
                  selectOrganization(org.id);
                  router.push(`/organization/${org.id}`);
                }}
              />
            </li>
          ))}
        </ul>
      )}

      {pendingDecline && (
        <SettingsConfirmDialog
          title="Decline invitation?"
          message={
            <>
              Decline the invitation to join{' '}
              <span className="font-medium fg-primary">
                {pendingDecline.organizationName}
              </span>
              ? An owner will have to invite you again to rejoin.
            </>
          }
          confirmLabel="Decline invitation"
          busyLabel="Declining…"
          busy={respondingId === pendingDecline.id}
          destructive
          dataTestId="confirm-decline-invitation"
          onConfirm={() => void handleRespond(pendingDecline, 'decline')}
          onCancel={() => setPendingDecline(null)}
        />
      )}
    </section>
  );
}
