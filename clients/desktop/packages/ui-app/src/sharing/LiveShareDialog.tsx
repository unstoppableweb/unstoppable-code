'use client';

import { splitEmailAddresses } from '@canopy/ui-shared/components';
import type {
  LiveShareAudience,
  LiveShareAudienceInput,
} from '@canopy/protocol/canopy-core';
import {
  LIVE_SHARE_MAX_EMAILS_PER_ADD,
  type LiveShareAddRefusal,
  type LiveShareOwnerResult,
  type LiveShareOwnerState,
} from '@canopy/protocol/live-share';
import {
  type JSX,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { LIVE_COLLABORATION_TITLE } from './live-collaboration-copy';
import {
  buildShareAccessOptions,
  type ShareAccess,
  type ShareAccessChoice,
  type ShareAccessKind,
  type ShareAccessUnavailable,
  shareAccessDescription,
} from './share-panel/share-access';
import { SharePanel, type SharePanelPeople } from './share-panel/SharePanel';
import {
  SHARE_PEOPLE_COPY,
  type SharePeopleAdapter,
  type SharePeopleCopy,
  type SharePeopleResult,
  type SharePerson,
} from './share-panel/share-people';
import {
  useShareAccessOptions,
  type ShareAccessOptionsState,
  type ShareAccessPorts,
} from './share-panel/useShareAccessOptions';

export interface LiveShareDialogProps {
  readonly entryTitle: string;
  readonly organizationName?: string;
  readonly sharedProjectName?: string | null;
  readonly load: () => Promise<LiveShareOwnerResult>;
  readonly add: (emails: readonly string[]) => Promise<LiveShareOwnerResult>;
  readonly remove: (viewerId: string) => Promise<LiveShareOwnerResult>;
  readonly setAudience?: (
    audience: LiveShareAudienceInput,
    organizationId: string | undefined,
  ) => Promise<LiveShareOwnerResult>;
  readonly accessPorts?: ShareAccessPorts;
  readonly workOrganizationId?: string | null;
  readonly presenceRevision?: number;
  readonly onClose: () => void;
}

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

export const parseLiveShareEmails = splitEmailAddresses;

function liveSharePeopleCopy(
  sharedProjectName: string | null | undefined,
): SharePeopleCopy {
  return {
    ...SHARE_PEOPLE_COPY,
    description: liveShareAccessDescription(sharedProjectName),
    unavailable: "Live collaboration isn't available right now.",
  };
}

export const LIVE_SHARE_DIALOG_COPY = {
  resourceNoun: 'live collaboration',
  viaOrganization: 'Via your organization',
  viaTeam: (team: string): string => `Via ${team}`,
  viaATeam: 'Via a team',
  hereNow: 'Here now',
  followingYou: 'Following you',
  personal: 'This project is personal, so only the people you invite can join.',
  earlierWeb: "Letting your organization or a team join isn't available yet.",
  organizationUnknown:
    'Invite someone first, then you can let your organization or a team join.',
  unavailable: "Live collaboration isn't available right now.",
  audienceUnavailable:
    'Only the people you invite can join this collaboration right now.',
  organizationChanged:
    "This project now belongs to another organization, so who can join can't change from here.",
  workspaceUnverified:
    "Couldn't confirm who owns this project. Try again in a moment.",
  changeFailed: "Couldn't change who can join. Try again.",
  teamJoins: (team: string): string =>
    `Members of ${team} can join, after logging in`,
  organizationJoins: (organization: string): string =>
    `Everyone at ${organization} can join, after logging in`,
} as const;

function describeJoin(access: ShareAccessChoice): string {
  switch (access.kind) {
    case 'team':
      return LIVE_SHARE_DIALOG_COPY.teamJoins(access.target.name);
    case 'organization':
      return LIVE_SHARE_DIALOG_COPY.organizationJoins(access.target.name);
    default:
      return shareAccessDescription(access);
  }
}

function refusalNotice(
  reason: LiveShareAddRefusal,
  organizationName: string | undefined,
  maxViewers: number,
): string {
  switch (reason) {
    case 'viewerLimit':
      return SHARE_PEOPLE_COPY.limit(maxViewers);
    case 'outsideSharingDisabled':
      return `${organizationName ?? 'Your organization'} only allows live collaboration inside the organization.`;
    case 'rateLimited':
      return 'Too many invites right now. Try again later.';
    case 'failed':
      return "Couldn't add everyone. Try again.";
  }
}

export function liveShareAccess(
  audience: LiveShareAudience | undefined,
): ShareAccess {
  switch (audience?.scope) {
    case undefined:
    case 'invited':
      return { kind: 'invited' };
    case 'organization':
      return {
        kind: 'organization',
        target: {
          id: audience.organization.id,
          name: audience.organization.name,
        },
      };
    case 'team':
      return {
        kind: 'team',
        target: { id: audience.team.id, name: audience.team.name },
      };
  }
}

function audienceInput(access: ShareAccessChoice): LiveShareAudienceInput {
  switch (access.kind) {
    case 'team':
      return { scope: 'team', teamId: access.target.id };
    case 'organization':
      return { scope: 'organization' };
    default:
      return { scope: 'invited' };
  }
}

function liveSharePeopleResult(
  result: LiveShareOwnerResult,
  organizationName: string | undefined,
): SharePeopleResult {
  if (!result.ok) {
    switch (result.reason) {
      case 'unavailable':
        return { ok: false, unavailable: true };
      case 'workspaceUnverified':
        return {
          ok: false,
          message: LIVE_SHARE_DIALOG_COPY.workspaceUnverified,
        };
      case 'organizationChanged':
        return {
          ok: false,
          message:
            "This project now belongs to another organization, so you can't invite people to it from here.",
        };
      case 'audienceUnavailable':
      case 'failed':
        return { ok: false };
    }
  }
  const { state } = result;
  const first = result.refused?.[0];
  const audience = state.audience;
  return {
    ok: true,
    people: state.people.map((person): SharePerson => {
      const via =
        person.access === 'organization'
          ? LIVE_SHARE_DIALOG_COPY.viaOrganization
          : person.access === 'team'
            ? audience?.scope === 'team'
              ? LIVE_SHARE_DIALOG_COPY.viaTeam(audience.team.name)
              : LIVE_SHARE_DIALOG_COPY.viaATeam
            : null;
      return {
        id: person.viewerId,
        email: person.email,
        name: person.name ?? null,
        image: person.image ?? null,
        external: person.external === true,
        pending: person.invited,
        invitedBy: null,
        presence: person.viewing ? 'here' : null,
        removable: via === null,
        detail: [
          via,
          person.viewing && LIVE_SHARE_DIALOG_COPY.hereNow,
          person.following && LIVE_SHARE_DIALOG_COPY.followingYou,
        ],
      };
    }),
    maxPeople: state.maxViewers,
    canInvite: state.canShare,
    refusal:
      first === undefined
        ? null
        : refusalNotice(first.reason, organizationName, state.maxViewers),
  };
}

function audienceRefusal(
  result: Extract<LiveShareOwnerResult, { readonly ok: false }>,
): string {
  switch (result.reason) {
    case 'unavailable':
      return LIVE_SHARE_DIALOG_COPY.unavailable;
    case 'audienceUnavailable':
      return LIVE_SHARE_DIALOG_COPY.audienceUnavailable;
    case 'organizationChanged':
      return LIVE_SHARE_DIALOG_COPY.organizationChanged;
    case 'workspaceUnverified':
      return LIVE_SHARE_DIALOG_COPY.workspaceUnverified;
    case 'failed':
      return LIVE_SHARE_DIALOG_COPY.changeFailed;
  }
}

const OFFERED: readonly ShareAccessKind[] = ['invited', 'team', 'organization'];
const NO_PORTS: ShareAccessPorts = {
  loadAccount: () => Promise.resolve(null),
  listTeams: () => Promise.resolve([]),
  listOrganizations: () => Promise.resolve([]),
};

function invitedOnlyOptions(
  current: ShareAccess,
  reason: string,
): ShareAccessOptionsState {
  const unavailable: ShareAccessUnavailable = {
    team: reason,
    organization: reason,
  };
  return {
    status: 'ready',
    account: null,
    options: buildShareAccessOptions({
      offered: OFFERED,
      teams: [],
      organizations: [],
      current,
      unavailable,
      describe: describeJoin,
    }),
  };
}

export function LiveShareDialog({
  entryTitle,
  organizationName,
  sharedProjectName,
  load,
  add,
  remove,
  setAudience,
  accessPorts,
  workOrganizationId,
  presenceRevision = 0,
  onClose,
}: LiveShareDialogProps): JSX.Element {
  const [owned, setOwned] = useState<LiveShareOwnerState | null>(null);
  const [audienceRevision, setAudienceRevision] = useState(0);
  const organizationNameRef = useRef(organizationName);
  const keep = useCallback(
    (result: LiveShareOwnerResult): LiveShareOwnerResult => {
      if (result.ok) setOwned(result.state);
      return result;
    },
    [],
  );
  const adapter = useMemo(
    (): SharePeopleAdapter => ({
      load: async () =>
        liveSharePeopleResult(keep(await load()), organizationNameRef.current),
      add: async (emails) =>
        liveSharePeopleResult(
          keep(await add(emails)),
          organizationNameRef.current,
        ),
      remove: async (viewerId) =>
        liveSharePeopleResult(
          keep(await remove(viewerId)),
          organizationNameRef.current,
        ),
    }),
    [add, keep, load, remove],
  );
  const copy = useMemo(
    () => liveSharePeopleCopy(sharedProjectName),
    [sharedProjectName],
  );
  const people = useMemo(
    (): SharePanelPeople => ({
      adapter,
      copy,
      maxPerAdd: LIVE_SHARE_MAX_EMAILS_PER_ADD,
      refreshKey: `${String(presenceRevision)}:${String(audienceRevision)}`,
      showAll: true,
      testIdPrefix: 'live-share',
    }),
    [adapter, audienceRevision, copy, presenceRevision],
  );

  const access = useMemo(() => liveShareAccess(owned?.audience), [owned]);
  const shareOrganizationId =
    owned?.organizationId !== undefined
      ? owned.organizationId
      : workOrganizationId;
  const served =
    owned?.audience !== undefined &&
    setAudience !== undefined &&
    accessPorts !== undefined;
  const listed =
    served &&
    owned.canShare &&
    shareOrganizationId !== null &&
    shareOrganizationId !== undefined;
  const context = useMemo(
    () =>
      typeof shareOrganizationId === 'string'
        ? {
            kind: 'organization' as const,
            organizationId: shareOrganizationId.toLowerCase(),
          }
        : undefined,
    [shareOrganizationId],
  );
  const loadedOptions = useShareAccessOptions({
    enabled: listed,
    offered: OFFERED,
    current: access,
    describe: describeJoin,
    ...(context === undefined ? {} : { context }),
    ...(accessPorts ?? NO_PORTS),
  });
  const options = useMemo((): ShareAccessOptionsState => {
    if (owned === null) return { status: 'loading' };
    if (!served)
      return invitedOnlyOptions(access, LIVE_SHARE_DIALOG_COPY.earlierWeb);
    if (!owned.canShare)
      return invitedOnlyOptions(access, LIVE_SHARE_DIALOG_COPY.unavailable);
    if (shareOrganizationId === null)
      return invitedOnlyOptions(access, LIVE_SHARE_DIALOG_COPY.personal);
    if (shareOrganizationId === undefined)
      return invitedOnlyOptions(
        access,
        LIVE_SHARE_DIALOG_COPY.organizationUnknown,
      );
    return loadedOptions;
  }, [access, loadedOptions, owned, served, shareOrganizationId]);
  const shareOrganizationName = useMemo((): string | undefined => {
    if (organizationName !== undefined) return organizationName;
    if (access.kind === 'organization') return access.target.name;
    if (options.status !== 'ready' || typeof shareOrganizationId !== 'string')
      return undefined;
    for (const option of options.options)
      if (
        option.access.kind === 'organization' &&
        option.access.target.id.toLowerCase() ===
          shareOrganizationId.toLowerCase()
      )
        return option.access.target.name;
    return undefined;
  }, [access, options, organizationName, shareOrganizationId]);
  useEffect(() => {
    organizationNameRef.current = shareOrganizationName;
  }, [shareOrganizationName]);

  const changeAccess = useCallback(
    async (
      next: ShareAccessChoice,
    ): Promise<{ readonly link: null; readonly access: ShareAccess }> => {
      if (setAudience === undefined)
        throw new Error(LIVE_SHARE_DIALOG_COPY.unavailable);
      const input = audienceInput(next);
      const result = await setAudience(
        input,
        input.scope === 'invited' || typeof shareOrganizationId !== 'string'
          ? undefined
          : shareOrganizationId,
      );
      if (!result.ok) {
        void load().then(keep, () => undefined);
        throw new Error(audienceRefusal(result));
      }
      setOwned(result.state);
      setAudienceRevision((revision) => revision + 1);
      return { link: null, access: liveShareAccess(result.state.audience) };
    },
    [keep, load, setAudience, shareOrganizationId],
  );

  return (
    <SharePanel
      resourceNoun={LIVE_SHARE_DIALOG_COPY.resourceNoun}
      testIdPrefix="live-share"
      title={LIVE_COLLABORATION_TITLE}
      titleDescription={entryTitle}
      access={access}
      link={null}
      linkless
      owner={{ name: null, isYou: true }}
      people={people}
      options={options}
      onChangeAccess={changeAccess}
      copyText={(): Promise<boolean> => Promise.resolve(false)}
      onClose={onClose}
    />
  );
}
