import type {
  ShareActionState,
  ShareTarget,
} from '@canopy/ui-shared/components';

/**
 * Share panel v2 (CAN-8226): a resource's access is one state, not a form.
 * It is never shared, shared with one team, shared with one organization, or
 * open to anyone with the link. A public resource may still have a team or
 * organization owner underneath; the panel shows only the widest access.
 */
export type ShareAccess =
  | { readonly kind: 'none' }
  | { readonly kind: 'team'; readonly target: ShareTarget }
  | { readonly kind: 'organization'; readonly target: ShareTarget }
  | { readonly kind: 'public' };

/** An access the person can pick: anything but never shared. */
export type ShareAccessChoice = Exclude<ShareAccess, { readonly kind: 'none' }>;

/** The audiences a resource offers in General access. */
export type ShareAccessKind = ShareAccessChoice['kind'];

export const NOT_SHARED: ShareAccess = { kind: 'none' };

/** One General access row. */
export interface ShareAccessOption {
  readonly access: ShareAccessChoice;
  readonly label: string;
  /** Who can open it, and whether they sign in, in one line. */
  readonly description: string;
  /** Why it can't be picked; the row stays visible, greyed out. */
  readonly unavailableReason?: string;
}

/** A stable key for an access, for comparison and test ids. */
export function shareAccessKey(access: ShareAccess): string {
  switch (access.kind) {
    case 'none':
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
  team: 1,
  organization: 2,
  public: 3,
};

/**
 * Whether moving from `from` to `to` lets more people open the link: the
 * panel copies the link for the person when it does.
 */
export function widensShareAccess(from: ShareAccess, to: ShareAccess): boolean {
  return ACCESS_RANK[to.kind] > ACCESS_RANK[from.kind];
}

/** The Share button's glyph and tooltip for an access. */
export function shareAccessButtonState(access: ShareAccess): ShareActionState {
  switch (access.kind) {
    case 'none':
      return { icon: 'lock', label: SHARE_PANEL_COPY.notShared };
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

/** The footer's status line once a link exists. */
export function shareAccessStatusLine(access: ShareAccess): string {
  switch (access.kind) {
    case 'none':
      return SHARE_PANEL_COPY.notSharedHint;
    case 'team':
      return SHARE_PANEL_COPY.teamStatus(access.target.name);
    case 'organization':
      return SHARE_PANEL_COPY.organizationStatus(access.target.name);
    case 'public':
      return SHARE_PANEL_COPY.publicStatus;
  }
}

/** The General access label for an access. */
export function shareAccessLabel(access: ShareAccess): string {
  switch (access.kind) {
    case 'none':
      return SHARE_PANEL_COPY.notShared;
    case 'team':
      return access.target.name;
    case 'organization':
      return SHARE_PANEL_COPY.anyoneAt(access.target.name);
    case 'public':
      return SHARE_PANEL_COPY.anyoneWithLink;
  }
}

/** The one-line description under an access. */
export function shareAccessDescription(access: ShareAccess): string {
  switch (access.kind) {
    case 'none':
      return SHARE_PANEL_COPY.notSharedHint;
    case 'team':
      return SHARE_PANEL_COPY.teamDescription(access.target.name);
    case 'organization':
      return SHARE_PANEL_COPY.organizationDescription(access.target.name);
    case 'public':
      return SHARE_PANEL_COPY.publicDescription;
  }
}

/** Why each audience can't be picked right now, when it can't. */
export type ShareAccessUnavailable = Partial<Record<ShareAccessKind, string>>;

/** A resource's own one-line description for an access, over the default. */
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

/**
 * The General access rows, in order: each team, each organization, then
 * anyone with the link. An audience the person can't use keeps one row,
 * greyed out with its reason, so they can see what exists and why it's
 * out of reach. The current access is always listed, even when the list no
 * longer holds its team or organization. `useShareAccessOptions` leaves team
 * and organization out of `offered` for someone without an organization.
 */
export function buildShareAccessOptions(input: {
  readonly offered: readonly ShareAccessKind[];
  readonly teams: readonly ShareTarget[];
  readonly organizations: readonly ShareTarget[];
  readonly current: ShareAccess;
  readonly unavailable?: ShareAccessUnavailable;
  /** Where each audience finds the resource, over who can open it. */
  readonly describe?: ShareAccessDescriber;
}): readonly ShareAccessOption[] {
  const {
    offered,
    current,
    unavailable = {},
    describe = shareAccessDescription,
  } = input;
  const rows: ShareAccessOption[] = [];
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

/**
 * The panel's copy. Sentence case, no terminal punctuation on labels, and
 * straight apostrophes (docs/ux-writing/mechanics.md). Resource-specific
 * sentences take the resource noun.
 */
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
  // The Copy link button's confirmation (CAN-8222); the screen reader hears
  // the longer sentence, since the status line no longer changes.
  copied: 'Copied',
  linkCopiedAnnouncement: 'Link copied',
  open: 'Open',
  settings: 'Sharing settings',
  stopSharing: 'Stop sharing',
  stopSharingBusy: 'Stopping…',
  /** Around the title, which the panel masks from session replay. */
  stopSharingTitle: { before: 'Stop sharing “', after: '”?' },
  /** The narrow sheet's name: never the title, which may be personal. */
  sheetLabel: (noun: string): string => `Share ${noun}`,
  stopSharingBody: (noun: string): string =>
    `The link stops working and people lose access. Your ${noun} stays as it is.`,
  stopSharingToast: 'Sharing stopped',
  // Staged access (CAN-10035): a pick waits for Share.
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
  // Already shared: the share and its link stay; only changing it waits.
  loadFailedShared:
    "Couldn't load your teams and organizations, so who has access can't change right now.",
  tryAgain: 'Try again',
  close: 'Close',
} as const;

/**
 * The staged panel's one primary button (CAN-10035 rule S1): what a pending
 * access change, or its absence, offers. The only place its label and
 * enabled state are decided.
 */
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
  /** The committed access. */
  readonly access: ShareAccess;
  /** The pick waiting for Share, already validated for this review. */
  readonly staged: ShareAccessChoice | null;
  /** Share may send now: not busy, the picker usable, nothing blocking. */
  readonly canApply: boolean;
  /** The host can stop: it passes Stop sharing only with something to stop. */
  readonly canStop: boolean;
  readonly busy: boolean;
}): SharePanelPrimaryAction {
  if (staged !== null && !sameShareAccess(staged, access))
    return { kind: 'share', enabled: canApply };
  if (canStop) return { kind: 'stop', enabled: !busy };
  if (access.kind === 'none') return { kind: 'share', enabled: false };
  return null;
}
