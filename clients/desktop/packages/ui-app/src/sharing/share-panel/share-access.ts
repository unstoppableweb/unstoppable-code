import type {
  ShareActionState,
  ShareTarget,
} from '@canopy/ui-shared/components';

export type ShareAccess =
  | { readonly kind: 'none' }
  | { readonly kind: 'private' }
  | { readonly kind: 'invited' }
  | { readonly kind: 'team'; readonly target: ShareTarget }
  | { readonly kind: 'organization'; readonly target: ShareTarget }
  | { readonly kind: 'public' };

export type ShareAccessChoice = Exclude<ShareAccess, { readonly kind: 'none' }>;

export type ShareAccessKind = ShareAccessChoice['kind'];

export const NOT_SHARED: ShareAccess = { kind: 'none' };

export interface ShareAccessOption {
  readonly access: ShareAccessChoice;
  readonly label: string;
  readonly description: string;
  readonly unavailableReason?: string;
}

export function shareAccessKey(access: ShareAccess): string {
  switch (access.kind) {
    case 'none':
    case 'private':
    case 'invited':
    case 'public':
      return access.kind;
    case 'team':
    case 'organization':
      return `${access.kind}:${access.target.id}`;
  }
}

export function sameShareAccess(a: ShareAccess, b: ShareAccess): boolean {
  return shareAccessKey(a) === shareAccessKey(b);
}

const ACCESS_RANK: Record<ShareAccess['kind'], number> = {
  none: 0,
  private: 1,
  invited: 2,
  team: 3,
  organization: 4,
  public: 5,
};

export function widensShareAccess(from: ShareAccess, to: ShareAccess): boolean {
  return ACCESS_RANK[to.kind] > ACCESS_RANK[from.kind];
}

export function shareAccessButtonState(
  access: ShareAccess,
  {
    withPeople = false,
  }: {
    readonly withPeople?: boolean;
  } = {},
): ShareActionState {
  switch (access.kind) {
    case 'none':
      return { icon: 'lock', label: SHARE_PANEL_COPY.notShared };
    case 'private':
      return withPeople
        ? { icon: 'people', label: SHARE_PANEL_COPY.sharedWithYouAndPeople }
        : { icon: 'lock', label: SHARE_PANEL_COPY.sharedWithJustYou };
    case 'invited':
      return { icon: 'lock', label: SHARE_PANEL_COPY.invitedStatus };
    case 'team':
      return {
        icon: 'people',
        label: SHARE_PANEL_COPY.sharedWith(access.target.name),
      };
    case 'organization':
      return {
        icon: 'building',
        label: SHARE_PANEL_COPY.sharedWithEveryoneAt(access.target.name),
      };
    case 'public':
      return { icon: 'globe', label: SHARE_PANEL_COPY.anyoneWithLink };
  }
}

export function shareAccessStatusLine(
  access: ShareAccess,
  {
    withPeople = false,
    linkless = false,
  }: {
    readonly withPeople?: boolean;
    readonly linkless?: boolean;
  } = {},
): string {
  switch (access.kind) {
    case 'none':
      return SHARE_PANEL_COPY.notSharedHint;
    case 'private':
      return withPeople
        ? SHARE_PANEL_COPY.privateWithPeopleStatus
        : SHARE_PANEL_COPY.privateStatus;
    case 'invited':
      return SHARE_PANEL_COPY.invitedStatus;
    case 'team':
      return linkless
        ? SHARE_PANEL_COPY.teamJoinStatus(access.target.name)
        : SHARE_PANEL_COPY.teamStatus(access.target.name);
    case 'organization':
      return linkless
        ? SHARE_PANEL_COPY.organizationJoinStatus(access.target.name)
        : SHARE_PANEL_COPY.organizationStatus(access.target.name);
    case 'public':
      return SHARE_PANEL_COPY.publicStatus;
  }
}

export function shareAccessLabel(access: ShareAccess): string {
  switch (access.kind) {
    case 'none':
      return SHARE_PANEL_COPY.notShared;
    case 'private':
      return SHARE_PANEL_COPY.justMe;
    case 'invited':
      return SHARE_PANEL_COPY.invitedOnly;
    case 'team':
      return access.target.name;
    case 'organization':
      return SHARE_PANEL_COPY.anyoneAt(access.target.name);
    case 'public':
      return SHARE_PANEL_COPY.anyoneWithLink;
  }
}

export function shareAccessDescription(access: ShareAccess): string {
  switch (access.kind) {
    case 'none':
      return SHARE_PANEL_COPY.notSharedHint;
    case 'private':
      return SHARE_PANEL_COPY.privateDescription;
    case 'invited':
      return SHARE_PANEL_COPY.invitedDescription;
    case 'team':
      return SHARE_PANEL_COPY.teamDescription(access.target.name);
    case 'organization':
      return SHARE_PANEL_COPY.organizationDescription(access.target.name);
    case 'public':
      return SHARE_PANEL_COPY.publicDescription;
  }
}

export type ShareAccessUnavailable = Partial<Record<ShareAccessKind, string>>;

export type ShareAccessDescriber = (access: ShareAccessChoice) => string;

function option(
  access: ShareAccessChoice,
  unavailableReason: string | undefined,
  describe: ShareAccessDescriber,
): ShareAccessOption {
  return {
    access,
    label: shareAccessLabel(access),
    description: describe(access),
    ...(unavailableReason === undefined ? {} : { unavailableReason }),
  };
}

function withCurrent(
  targets: readonly ShareTarget[],
  current: ShareTarget | null,
): readonly ShareTarget[] {
  if (current === null || targets.some((target) => target.id === current.id))
    return targets;
  return [current, ...targets];
}

export function buildShareAccessOptions(input: {
  readonly offered: readonly ShareAccessKind[];
  readonly teams: readonly ShareTarget[];
  readonly organizations: readonly ShareTarget[];
  readonly current: ShareAccess;
  readonly unavailable?: ShareAccessUnavailable;
  readonly describe?: ShareAccessDescriber;
}): readonly ShareAccessOption[] {
  const {
    offered,
    current,
    unavailable = {},
    describe = shareAccessDescription,
  } = input;
  const rows: ShareAccessOption[] = [];
  if (offered.includes('private'))
    rows.push(option({ kind: 'private' }, unavailable.private, describe));
  if (offered.includes('invited'))
    rows.push(option({ kind: 'invited' }, unavailable.invited, describe));
  if (offered.includes('team')) {
    const teams = withCurrent(
      input.teams,
      current.kind === 'team' ? current.target : null,
    );
    if (teams.length === 0) {
      rows.push({
        access: { kind: 'team', target: { id: '', name: '' } },
        label: SHARE_PANEL_COPY.teamPlaceholder,
        description: SHARE_PANEL_COPY.teamPlaceholderDescription,
        unavailableReason: unavailable.team ?? SHARE_PANEL_COPY.noTeam,
      });
    }
    for (const target of teams)
      rows.push(option({ kind: 'team', target }, unavailable.team, describe));
  }
  if (offered.includes('organization')) {
    const organizations = withCurrent(
      input.organizations,
      current.kind === 'organization' ? current.target : null,
    );
    if (organizations.length === 0) {
      rows.push({
        access: { kind: 'organization', target: { id: '', name: '' } },
        label: SHARE_PANEL_COPY.organizationPlaceholder,
        description: SHARE_PANEL_COPY.organizationPlaceholderDescription,
        unavailableReason:
          unavailable.organization ?? SHARE_PANEL_COPY.noOrganization,
      });
    }
    for (const target of organizations)
      rows.push(
        option(
          { kind: 'organization', target },
          unavailable.organization,
          describe,
        ),
      );
  }
  if (offered.includes('public'))
    rows.push(option({ kind: 'public' }, unavailable.public, describe));
  return rows;
}

function plural(count: number, one: string, many: string): string {
  return `${String(count)} ${count === 1 ? one : many}`;
}

export const SHARE_PANEL_COPY = {
  shareLabel: 'Share',
  notShared: 'Not shared',
  notSharedHint: 'Pick who can open it to get a link.',
  generalAccess: 'General access',
  peopleWithAccess: 'People with access',
  you: (name: string): string => `${name} (you)`,
  youAlone: 'You',
  owner: 'Owner',
  morePeople: (count: number): string => `+${String(count)} more`,
  members: (count: number): string => plural(count, 'member', 'members'),
  teamRole: 'Team',
  organizationRole: 'Organization',
  anyoneAt: (organization: string): string => `Anyone at ${organization}`,
  anyoneWithLink: 'Anyone with the link',
  justMe: 'Just me',
  sharedWithJustYou: 'Only you can open it',
  privateDescription: 'Only you can open it, after logging in',
  privateStatus: 'Only you can open this link',
  privateWithPeopleDescription:
    'You and the people you added can open it, after logging in',
  privateWithPeopleStatus: 'You and the people you added can open this link',
  sharedWithYouAndPeople: 'You and the people you added can open it',
  peopleLoadFailed: "Couldn't load the people you added.",
  invitedOnly: 'Only people you invite',
  invitedDescription: 'Only the people you invite can join, after logging in',
  invitedStatus: 'Only the people you invite can join',
  teamJoinStatus: (team: string): string => `Members of ${team} can join`,
  organizationJoinStatus: (organization: string): string =>
    `Everyone at ${organization} can join`,
  sharedWith: (team: string): string => `Shared with ${team}`,
  sharedWithEveryoneAt: (organization: string): string =>
    `Shared with everyone at ${organization}`,
  teamDescription: (team: string): string =>
    `Members of ${team} can open it after logging in`,
  organizationDescription: (organization: string): string =>
    `Everyone at ${organization} can open it after logging in`,
  publicDescription:
    'Anyone with the link can view it, even without logging in',
  teamStatus: (team: string): string => `Members of ${team} can open this link`,
  organizationStatus: (organization: string): string =>
    `Everyone at ${organization} can open this link`,
  publicStatus: 'Anyone with the link can view',
  teamPlaceholder: 'A team',
  teamPlaceholderDescription: 'Members of a team you belong to',
  organizationPlaceholder: 'Anyone at your organization',
  organizationPlaceholderDescription:
    'Everyone in an organization you belong to',
  noTeam: "You're not on a team yet.",
  noOrganization:
    'Sharing with a team or organization starts with an organization.',
  personalContext:
    'Switch to an organization to share with a team or organization.',
  teamsUnavailable: "Team sharing isn't available for this account.",
  organizationsUnavailable:
    "Organization sharing isn't available for this account.",
  copyLink: 'Copy link',
  copied: 'Copied',
  linkCopiedAnnouncement: 'Link copied',
  open: 'Open',
  settings: 'Sharing settings',
  stopSharing: 'Stop sharing',
  stopSharingBusy: 'Stopping…',
  stopSharingTitle: { before: 'Stop sharing “', after: '”?' },
  sheetLabel: (noun: string): string => `Share ${noun}`,
  stopSharingBody: (noun: string): string =>
    `The link stops working and people lose access. Your ${noun} stays as it is.`,
  stopSharingToast: 'Sharing stopped',
  stagedHint: 'Press Share to apply.',
  sharing: 'Sharing…',
  publicConfirmTitle: 'Share with anyone who has the link?',
  publicConfirmBody: (noun: string): string =>
    `Anyone with the link can view this ${noun}, even without logging in. Check that it doesn't contain private data, such as keys, customer details or internal notes.`,
  publicConfirmAction: 'Share publicly',
  publicConfirmBusy: 'Sharing…',
  applying: 'Saving…',
  title: 'Title',
  loading: 'Loading who you can share with…',
  readOnlyHint: (noun: string): string =>
    `Only people who manage this ${noun} can change who has access.`,
  changeFailed: "Couldn't change who has access. Try again.",
  loadFailed: "Couldn't load your teams and organizations.",
  loadFailedShared:
    "Couldn't load your teams and organizations, so who has access can't change right now.",
  tryAgain: 'Try again',
  close: 'Close',
} as const;

export type SharePanelPrimaryAction =
  | { readonly kind: 'share'; readonly enabled: boolean }
  | { readonly kind: 'stop'; readonly enabled: boolean }
  | null;

export function sharePanelPrimaryAction({
  access,
  staged,
  canApply,
  canStop,
  busy,
}: {
  readonly access: ShareAccess;
  readonly staged: ShareAccessChoice | null;
  readonly canApply: boolean;
  readonly canStop: boolean;
  readonly busy: boolean;
}): SharePanelPrimaryAction {
  if (staged !== null && !sameShareAccess(staged, access))
    return { kind: 'share', enabled: canApply };
  if (canStop) return { kind: 'stop', enabled: !busy };
  if (access.kind === 'none') return { kind: 'share', enabled: false };
  return null;
}
