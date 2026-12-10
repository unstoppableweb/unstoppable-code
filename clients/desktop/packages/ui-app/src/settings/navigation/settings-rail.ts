import type {
  OrganizationSettingsNavModel,
  SettingsNavModel,
} from '@canopy/protocol/settings';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { useResourceContext } from '../../capability/ResourceContext';
import { AI_CREDITS_LABEL } from '@canopy/ui-shared';
import { useSettingsWorkspaceContext } from '../host/settings-host';
import { matchAccountNavKey } from './account-nav-items';
import {
  accountNavRows,
  buildSettingsNavGroups,
  organizationNavGroups,
  organizationReadingRows,
  type SettingsNavGroup,
  type SettingsNavRow,
} from './settings-nav-model';

/**
 * Which organization the rail shows below the account. `single-scope` while
 * the workspace context is unavailable (its flag off or unread): the rail
 * then shows the account or the browsed organization, as the route says.
 * `organizationId` is `null` until the workspace context is read.
 */
export type SettingsRailTarget =
  | { readonly kind: 'single-scope' }
  | {
      readonly kind: 'organization';
      readonly organizationId: string | null;
      /** The viewer's Personal organization. */
      readonly personal: boolean;
      /**
       * The viewer's Personal organization is known, so the rail can place
       * Personal's account rows (AI Credits) under it.
       */
      readonly hasPersonal: boolean;
    };

export interface SettingsRailTargetInput {
  /** The organization the current route names, or `null`. */
  readonly routeOrganizationId: string | null;
  /**
   * The route is one of Personal's pages that live under `/account` (AI
   * Credits, AI gateway), so it names the Personal organization.
   */
  readonly personalRoute?: boolean;
  /** The workspace context feature is on for this viewer. */
  readonly enabled: boolean;
  /** `false` while the host has not read the workspace context yet. */
  readonly ready: boolean;
  readonly workspaceContext: WorkspaceContext;
  readonly personalOrganizationId: string | null;
}

/**
 * The organization a route names (Personal for its `/account` pages), else
 * the app's active organization (in the Personal context, the Personal
 * organization). Never chosen from membership order.
 */
export function settingsRailTarget({
  routeOrganizationId,
  personalRoute = false,
  enabled,
  ready,
  workspaceContext,
  personalOrganizationId,
}: SettingsRailTargetInput): SettingsRailTarget {
  if (!enabled) return { kind: 'single-scope' };
  const organizationId =
    routeOrganizationId ??
    (personalRoute ? personalOrganizationId : null) ??
    (!ready
      ? null
      : workspaceContext.kind === 'organization'
        ? workspaceContext.organizationId
        : personalOrganizationId);
  // An account without a Personal organization has nothing to show below.
  if (ready && organizationId === null && workspaceContext.kind === 'personal')
    return { kind: 'single-scope' };
  return {
    kind: 'organization',
    organizationId,
    personal:
      organizationId !== null && organizationId === personalOrganizationId,
    hasPersonal: personalOrganizationId !== null,
  };
}

/**
 * The account pages that belong to Personal: your wallet (AI Credits,
 * invoices included) and your AI gateway. Opening one shows Personal below
 * You. AI Credits is Personal's own row there, so it is selected; Personal's
 * AI gateway row opens its organization route, so `/account/ai-gateway`
 * selects nothing.
 */
export function isPersonalAccountRoute(
  path: string | null | undefined,
): boolean {
  const key = matchAccountNavKey(path);
  return key === 'billing' || key === 'ai-gateway';
}

/** {@link settingsRailTarget} from the host's workspace context. */
export function useSettingsRailTarget(
  routeOrganizationId: string | null,
  currentPath: string | null = null,
): SettingsRailTarget {
  const { enabled, workspaceContext } = useSettingsWorkspaceContext();
  const { ready, personalOrganizationId } = useResourceContext();
  return settingsRailTarget({
    routeOrganizationId,
    personalRoute: isPersonalAccountRoute(currentPath),
    enabled,
    ready,
    workspaceContext,
    personalOrganizationId,
  });
}

/**
 * The settings rail. `single-scope` is the rail before the workspace
 * context: `nav.organization` is the browsed organization, or `null` for
 * the account. `combined` shows the account and, below it, one
 * organization: `nav.organization` is that organization, a stand-in with no
 * rows while `loading`, or `null` when it could not be read.
 */
export type SettingsRailModel =
  | { readonly kind: 'single-scope'; readonly nav: SettingsNavModel }
  | {
      readonly kind: 'combined';
      readonly nav: SettingsNavModel;
      readonly loading: boolean;
      /** The organization's rows could not be read; a stand-in names it. */
      readonly failed: boolean;
      /** Why they could not be read; `null` unless `failed`. */
      readonly failure: SettingsRailFailure | null;
      /** See {@link SettingsRailTarget}: Personal's rows have a place. */
      readonly hasPersonal: boolean;
    };

/**
 * Why the rail could not read its organization. The rail answers each with
 * its own line and way out: reconnect and retry, sign in, or retry.
 */
export type SettingsRailFailure = 'offline' | 'signed-out' | 'other';

/** Settings client codes that mean there is no session to read with. */
const SIGNED_OUT_CODES: ReadonlySet<string> = new Set([
  'unauthenticated',
  'expired',
]);

/**
 * The cause of a failed organization read, from a settings error payload or
 * `settingsErrorFacts`. Lost access (403) is `other`: signing in again does
 * not bring it back.
 */
export function settingsRailFailure(facts: {
  readonly code?: string;
  readonly status?: number;
  readonly offline?: boolean;
}): SettingsRailFailure {
  if (facts.offline === true || facts.code === 'offline') return 'offline';
  if (
    facts.status === 401 ||
    (facts.code !== undefined && SIGNED_OUT_CODES.has(facts.code))
  )
    return 'signed-out';
  return 'other';
}

/**
 * The rail model for a host's account model and the organization it read
 * for the target: `undefined` while that read is under way, `null` when it
 * failed or the viewer is not a member, with `failure` saying why. The
 * route's own organization, when the model has it, needs no read.
 */
export function settingsRailModel(
  model: SettingsNavModel,
  target: SettingsRailTarget,
  read: OrganizationSettingsNavModel | null | undefined,
  failure: SettingsRailFailure = 'other',
): SettingsRailModel {
  if (target.kind === 'single-scope')
    return { kind: 'single-scope', nav: model };
  const id = target.organizationId;
  const known =
    id === null
      ? undefined
      : model.organization?.id === id
        ? model.organization
        : read === null || read?.id === id
          ? read
          : undefined;
  if (known !== undefined && known !== null)
    return {
      kind: 'combined',
      nav: { ...model, organization: known },
      loading: false,
      failed: false,
      failure: null,
      hasPersonal: target.hasPersonal,
    };
  const failed = known === null;
  const membership =
    id === null
      ? undefined
      : model.organizations?.find((organization) => organization.id === id);
  return {
    kind: 'combined',
    nav: {
      ...model,
      // Names the section while its rows load, or after they failed to, so
      // the picker never falls back to your own name. Personal always goes
      // by "Personal", so its logo has an initial; otherwise a no-break
      // space holds the title's line until the name is known.
      organization: {
        id: id ?? '',
        name: membership?.name ?? (target.personal ? 'Personal' : '\u00a0'),
        visibleTabs: [],
        disabledTabs: [],
        billingNeedsAttention: false,
        // Only its owner ever has a Personal organization (see
        // `personalOrganizationScope`), so its role line shows from the start.
        viewerRole: membership?.role ?? (target.personal ? 'OWNER' : undefined),
        logoUrl: membership?.logoUrl ?? null,
        isPersonal: target.personal,
      },
    },
    loading: !failed,
    failed,
    failure: failed ? failure : null,
    hasPersonal: target.hasPersonal,
  };
}

/**
 * Shown under the picker when the organization's rows could not be read: the
 * cause and the one way out. The rail is narrow, so each is a short sentence
 * with its action beside it, where a page's banner has room for more.
 */
function failedNote(
  failure: SettingsRailFailure,
  personal: boolean,
): Pick<SettingsNavGroup, 'note' | 'noteAction'> {
  if (failure === 'offline')
    return { note: "You're offline.", noteAction: 'retry' };
  if (failure === 'signed-out')
    return { note: "You're signed out.", noteAction: 'signIn' };
  return {
    note: personal
      ? "Couldn't load Personal's settings."
      : "Couldn't load this organization's settings.",
    noteAction: 'retry',
  };
}

/**
 * The cause of a failed read as the picker's second line, where the role
 * would be, or `undefined` when the read did not fail.
 */
export function settingsRailFailureLabel(
  rail: SettingsRailModel,
): string | undefined {
  if (rail.kind !== 'combined' || rail.failure === null) return undefined;
  if (rail.failure === 'offline') return 'Offline';
  if (rail.failure === 'signed-out') return 'Signed out';
  return 'Unavailable';
}

/** Shown under Personal's picker when it has no settings pages. */
export const SETTINGS_RAIL_PERSONAL_EMPTY_NOTE =
  'Personal has no organization settings.';

export interface SettingsRailGroups {
  /** Your account's rows. */
  readonly account: readonly SettingsNavGroup[];
  /** The organization's rows; empty while they load. */
  readonly organization: readonly SettingsNavGroup[];
  /**
   * Rows no group draws that a rail search still lists: your AI Credits
   * while another organization is below You, so its page's settings stay
   * findable, and the organization's pages to read (Timeline, Statistics,
   * Digests), which open in the main window.
   */
  readonly searchOnly: readonly SettingsNavRow[];
}

/**
 * Personal's AI Credits row: the account's Billing page, your own wallet. It
 * keeps the account row's key, so `/account/billing` selects it.
 */
function personalAiCreditsRow(
  flags: SettingsNavModel['account'],
): SettingsNavRow | null {
  return (
    accountNavRows(flags).find((row) => row.key === 'account-billing') ?? null
  );
}

/**
 * The rail's shared groups. The combined rail heads the account's rows You
 * and leaves AI gateway and Billing out of them: each organization, Personal
 * included, has its own AI gateway and AI Credits pages, and Personal's are
 * your account's. `/account/ai-gateway` and `/account/billing` still open,
 * and while Personal's AI Credits row isn't drawn, search still lists it.
 */
export function settingsRailGroups(
  rail: SettingsRailModel,
): SettingsRailGroups {
  const groups = drawnSettingsRailGroups(rail);
  if (rail.kind !== 'combined') return { ...groups, searchOnly: [] };
  // Only once the rail is known to show another organization: You keeps AI
  // Credits without a known Personal, and Personal draws it itself.
  const organization = rail.nav.organization;
  const anotherOrganization =
    rail.hasPersonal &&
    organization !== null &&
    organization.id !== '' &&
    organization.isPersonal !== true;
  const credits = anotherOrganization
    ? personalAiCreditsRow(rail.nav.account)
    : null;
  const reading =
    organization === null || rail.loading || rail.failed
      ? []
      : organizationReadingRows(organization, rail.nav.account);
  return {
    ...groups,
    // Named for Personal, so search tells it from the organization's own
    // AI Credits row.
    searchOnly: [
      ...(credits === null
        ? []
        : [{ ...credits, label: `Personal ${AI_CREDITS_LABEL}` }]),
      ...reading,
    ],
  };
}

function drawnSettingsRailGroups(
  rail: SettingsRailModel,
): Omit<SettingsRailGroups, 'searchOnly'> {
  const organization = rail.nav.organization;
  if (rail.kind === 'single-scope') {
    const groups = buildSettingsNavGroups(rail.nav);
    return organization === null
      ? { account: groups, organization: [] }
      : { account: [], organization: groups };
  }
  const account: SettingsNavGroup = {
    id: 'account',
    label: 'You',
    ariaLabel: 'You',
    // Without a known Personal organization, your AI Credits has nowhere
    // else to go, so You keeps it.
    rows: accountNavRows({
      ...rail.nav.account,
      aiGatewayEnabled: false,
      billingEnabled: rail.hasPersonal
        ? false
        : rail.nav.account.billingEnabled,
    }),
  };
  if (organization === null || rail.loading)
    return { account: [account], organization: [] };
  const ariaLabel =
    organization.isPersonal === true ? 'Personal' : organization.name;
  if (rail.failed) {
    // Personal's AI Credits row needs only your account, so it stays
    // reachable when Personal's own rows could not be read.
    const credits =
      organization.isPersonal === true
        ? personalAiCreditsRow(rail.nav.account)
        : null;
    return {
      account: [account],
      organization: [
        {
          id: 'organization',
          label: null,
          ariaLabel,
          rows: credits === null ? [] : [credits],
          ...failedNote(
            rail.failure ?? 'other',
            organization.isPersonal === true,
          ),
        },
      ],
    };
  }
  const groups = organizationNavGroups(organization);
  if (organization.isPersonal === true) {
    const credits = personalAiCreditsRow(rail.nav.account);
    if (credits !== null) {
      // Personal has one group, its Settings pages: AI Credits closes it,
      // after AI gateway, as an organization's AI Credits row does.
      const [personal] = groups;
      return {
        account: [account],
        organization: [
          personal === undefined
            ? { id: 'organization', label: null, ariaLabel, rows: [credits] }
            : { ...personal, rows: [...personal.rows, credits] },
        ],
      };
    }
  }
  // A bare picker reads as broken, so Personal without its AI gateway and
  // AI Credits pages says why it has no rows.
  if (groups.length === 0 && organization.isPersonal === true)
    return {
      account: [account],
      organization: [
        {
          id: 'organization',
          label: null,
          ariaLabel,
          rows: [],
          note: SETTINGS_RAIL_PERSONAL_EMPTY_NOTE,
        },
      ],
    };
  return { account: [account], organization: groups };
}
