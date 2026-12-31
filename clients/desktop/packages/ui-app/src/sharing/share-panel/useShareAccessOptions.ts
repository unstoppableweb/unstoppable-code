'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { ShareTarget } from '@canopy/ui-shared/components';
import type { ShareResourceAccount } from '../ShareResourceDialog';
import {
  buildShareAccessOptions,
  SHARE_PANEL_COPY,
  type ShareAccess,
  type ShareAccessDescriber,
  type ShareAccessKind,
  type ShareAccessOption,
  type ShareAccessUnavailable,
} from './share-access';

const TEAMS_CAPABILITY = 'teams-v1';
const ORGANIZATIONS_CAPABILITY = 'organizations-v1';

/** Why the panel can't offer General access to this account at all. */
export type ShareAccessGate = 'guest' | 'disconnected' | 'unsupported';

export type ShareAccessOptionsState =
  | { readonly status: 'loading' }
  | {
      readonly status: 'gate';
      readonly gate: ShareAccessGate;
      readonly account: ShareResourceAccount | null;
    }
  | { readonly status: 'failed'; readonly retry: () => void }
  | {
      readonly status: 'ready';
      readonly options: readonly ShareAccessOption[];
      /** The account the rows were built for. */
      readonly account: ShareResourceAccount | null;
    };

/** The account ports a share panel reads its audiences from. */
export interface ShareAccessPorts {
  readonly loadAccount: () => Promise<ShareResourceAccount | null>;
  readonly subscribeAccountChanged?: (listener: () => void) => () => void;
  readonly listTeams: (query: string) => Promise<readonly ShareTarget[]>;
  readonly listOrganizations: (
    query: string,
  ) => Promise<readonly ShareTarget[]>;
}

export interface UseShareAccessOptionsInput extends ShareAccessPorts {
  /** False in read-only mode: nothing loads. */
  readonly enabled: boolean;
  readonly offered: readonly ShareAccessKind[];
  readonly current: ShareAccess;
  /** Resource reasons, over the account's own. */
  readonly unavailable?: ShareAccessUnavailable;
  /** Navigation context filters and explains; it never authorizes. */
  readonly context?: WorkspaceContext;
  /** The resource's own account capability, e.g. `plans-crud-v1`. */
  readonly requiredCapability?: string;
  /** Where each audience finds the resource, over who can open it. */
  readonly describe?: ShareAccessDescriber;
  /** Changing it reloads the account, e.g. after creating a team. */
  readonly reloadKey?: number;
}

interface Loaded {
  readonly account: ShareResourceAccount | null;
  readonly teams: readonly ShareTarget[];
  readonly organizations: readonly ShareTarget[];
  /** Loaded in Personal, which lists no team or organization. */
  readonly personal: boolean;
}

function accountGate(
  account: ShareResourceAccount | null,
  requiredCapability: string | undefined,
): ShareAccessGate | null {
  if (account?.kind === 'guest') return 'guest';
  if (account === null || !account.connected) return 'disconnected';
  if (
    requiredCapability !== undefined &&
    !account.capabilities.includes(requiredCapability)
  )
    return 'unsupported';
  return null;
}

/**
 * Account and context reasons; a resource's own reasons win. In Personal, or
 * without an organization, only a resource's current team or organization
 * audience still shows (`shownAudiences`), and it carries this reason.
 */
function accountUnavailable(
  account: ShareResourceAccount | null,
  context: WorkspaceContext | undefined,
): ShareAccessUnavailable {
  if (context?.kind === 'personal')
    return {
      team: SHARE_PANEL_COPY.personalContext,
      organization: SHARE_PANEL_COPY.personalContext,
    };
  const reasons: { team?: string; organization?: string } = {};
  if (account?.hasOrganization === false) {
    reasons.team = SHARE_PANEL_COPY.noOrganization;
    reasons.organization = SHARE_PANEL_COPY.noOrganization;
    return reasons;
  }
  if (account?.capabilities.includes(TEAMS_CAPABILITY) !== true)
    reasons.team = SHARE_PANEL_COPY.teamsUnavailable;
  else if (account.hasTeam === false) reasons.team = SHARE_PANEL_COPY.noTeam;
  if (account?.capabilities.includes(ORGANIZATIONS_CAPABILITY) !== true)
    reasons.organization = SHARE_PANEL_COPY.organizationsUnavailable;
  return reasons;
}

/**
 * Whether a team or organization belongs to the selected context. Personal
 * holds none of them, so its panel lists no organization's names.
 */
function inContext(
  organizationId: string | undefined,
  context: WorkspaceContext | undefined,
): boolean {
  if (context?.kind === 'personal') return false;
  if (context === undefined || organizationId === undefined) return true;
  return organizationId.toLowerCase() === context.organizationId.toLowerCase();
}

function isPersonalOrganization(
  organizationId: string | null,
  personalOrganizationId: string | null | undefined,
): boolean {
  return (
    organizationId !== null &&
    typeof personalOrganizationId === 'string' &&
    organizationId.toLowerCase() === personalOrganizationId.toLowerCase()
  );
}

/**
 * The context, with the account's own personal organization read as
 * Personal, as `isOwnerInContext` and `sharedArtifactWorkOrganizationId` do:
 * work that organization owns is Personal work.
 */
export function personalWorkContext(
  context: WorkspaceContext | undefined,
  personalOrganizationId: string | null | undefined,
): WorkspaceContext | undefined {
  return context?.kind === 'organization' &&
    isPersonalOrganization(context.organizationId, personalOrganizationId)
    ? { kind: 'personal' }
    : context;
}

/** Personal, or an account with no organization: no team or organization to use. */
function withoutOrganization(
  personal: boolean,
  account: ShareResourceAccount | null,
): boolean {
  return personal || account?.hasOrganization === false;
}

/**
 * The audiences a panel lists. Without an organization, team and organization
 * sharing isn't something the person can use, so those rows don't show at
 * all, not even greyed out. A resource already shared with a team or
 * organization keeps that kind, and `buildShareAccessOptions` lists its current
 * target, so the panel still says who has access.
 */
function shownAudiences(
  offered: readonly ShareAccessKind[],
  current: ShareAccess,
  reasons: ShareAccessUnavailable,
  hideOrganizationAudiences: boolean,
): readonly ShareAccessKind[] {
  if (!hideOrganizationAudiences) return offered;
  const shown = offered.filter(
    (kind) => kind === 'public' || kind === current.kind,
  );
  // With nothing left to pick (a plan or a run, or a resource whose public
  // link is off), every row stays greyed with its reason, so the menu says why.
  return shown.some((kind) => reasons[kind] === undefined) ? shown : offered;
}

/**
 * The General access rows for a share panel: the account's teams and
 * organizations, filtered to the selected context, with a greyed-out reason
 * for each audience the account can't use in an organization. A guest, a
 * disconnected account, or one without the resource's capability gets a gate
 * instead.
 */
export function useShareAccessOptions({
  enabled,
  offered,
  current,
  unavailable,
  context,
  requiredCapability,
  describe,
  reloadKey = 0,
  loadAccount,
  subscribeAccountChanged,
  listTeams,
  listOrganizations,
}: UseShareAccessOptionsInput): ShareAccessOptionsState {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const offersTeam = offered.includes('team');
  const offersOrganization = offered.includes('organization');
  const personal = context?.kind === 'personal';
  const contextOrganizationId =
    context?.kind === 'organization' ? context.organizationId : null;

  useEffect(() => {
    if (!enabled) return undefined;
    let active = true;
    // An account change can start a load while another runs; only the
    // latest one started may apply.
    let latest = 0;
    const load = async (): Promise<void> => {
      const read = ++latest;
      const current = (): boolean => active && read === latest;
      setFailed(false);
      try {
        const account = await loadAccount();
        const loadedPersonal =
          personal ||
          isPersonalOrganization(
            contextOrganizationId,
            account?.personalOrganizationId,
          );
        // Without an organization nothing is listed, so nothing is fetched.
        const lists =
          !withoutOrganization(loadedPersonal, account) &&
          accountGate(account, requiredCapability) === null;
        const [teams, organizations] = await Promise.all([
          lists &&
          offersTeam &&
          account?.capabilities.includes(TEAMS_CAPABILITY) === true
            ? listTeams('')
            : Promise.resolve([]),
          lists &&
          offersOrganization &&
          account?.capabilities.includes(ORGANIZATIONS_CAPABILITY) === true
            ? listOrganizations('')
            : Promise.resolve([]),
        ]);
        if (current())
          setLoaded({
            account,
            teams,
            organizations,
            personal: loadedPersonal,
          });
      } catch {
        if (current()) setFailed(true);
      }
    };
    void load();
    const unsubscribe = subscribeAccountChanged?.((): void => {
      void load();
    });
    return (): void => {
      active = false;
      unsubscribe?.();
    };
  }, [
    attempt,
    reloadKey,
    enabled,
    listOrganizations,
    listTeams,
    loadAccount,
    contextOrganizationId,
    offersOrganization,
    offersTeam,
    personal,
    requiredCapability,
    subscribeAccountChanged,
  ]);

  const retry = useCallback((): void => setAttempt((n) => n + 1), []);

  return useMemo((): ShareAccessOptionsState => {
    if (failed) return { status: 'failed', retry };
    if (loaded === null) return { status: 'loading' };
    const workContext = personalWorkContext(
      context,
      loaded.account?.personalOrganizationId,
    );
    const personalHere = workContext?.kind === 'personal';
    // Leaving Personal waits for the teams and organizations it skipped.
    if (loaded.personal && !personalHere) return { status: 'loading' };
    const gate = accountGate(loaded.account, requiredCapability);
    if (gate !== null) return { status: 'gate', gate, account: loaded.account };
    const personalId = loaded.account?.personalOrganizationId;
    const reasons: ShareAccessUnavailable = {
      ...accountUnavailable(loaded.account, workContext),
      ...unavailable,
    };
    return {
      status: 'ready',
      account: loaded.account,
      options: buildShareAccessOptions({
        offered: shownAudiences(
          offered,
          current,
          reasons,
          withoutOrganization(personalHere, loaded.account),
        ),
        current,
        teams: loaded.teams.filter((team) =>
          inContext(team.organizationId, workContext),
        ),
        organizations: loaded.organizations.filter(
          (organization) =>
            organization.id !== personalId &&
            inContext(organization.id, workContext),
        ),
        unavailable: reasons,
        ...(describe === undefined ? {} : { describe }),
      }),
    };
  }, [
    context,
    current,
    describe,
    failed,
    loaded,
    offered,
    requiredCapability,
    retry,
    unavailable,
  ]);
}
