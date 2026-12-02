import type {
  OrganizationSettingsNavModel,
  SettingsNavModel,
} from '@canopy/protocol/settings';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { useResourceContext } from '../../capability/ResourceContext';
import { useSettingsWorkspaceContext } from '../host/settings-host';
import {
  accountNavRows,
  buildSettingsNavGroups,
  organizationNavGroups,
  type SettingsNavGroup,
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
    };

export interface SettingsRailTargetInput {
  /** The organization the current route names, or `null`. */
  readonly routeOrganizationId: string | null;
  /** The workspace context feature is on for this viewer. */
  readonly enabled: boolean;
  /** `false` while the host has not read the workspace context yet. */
  readonly ready: boolean;
  readonly workspaceContext: WorkspaceContext;
  readonly personalOrganizationId: string | null;
}

/**
 * The organization a route names, else the app's active organization (in the
 * Personal context, the Personal organization). Never chosen from
 * membership order.
 */
export function settingsRailTarget({
  routeOrganizationId,
  enabled,
  ready,
  workspaceContext,
  personalOrganizationId,
}: SettingsRailTargetInput): SettingsRailTarget {
  if (!enabled) return { kind: 'single-scope' };
  const organizationId =
    routeOrganizationId ??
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
  };
}

/** {@link settingsRailTarget} from the host's workspace context. */
export function useSettingsRailTarget(
  routeOrganizationId: string | null,
): SettingsRailTarget {
  const { enabled, workspaceContext } = useSettingsWorkspaceContext();
  const { ready, personalOrganizationId } = useResourceContext();
  return settingsRailTarget({
    routeOrganizationId,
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
    };

/**
 * The rail model for a host's account model and the organization it read
 * for the target: `undefined` while that read is under way, `null` when it
 * failed or the viewer is not a member. The route's own organization, when
 * the model has it, needs no read.
 */
export function settingsRailModel(
  model: SettingsNavModel,
  target: SettingsRailTarget,
  read: OrganizationSettingsNavModel | null | undefined,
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
      // the picker never falls back to your own name. A no-break space holds
      // the title's line until the name is known.
      organization: {
        id: id ?? '',
        name: membership?.name ?? ' ',
        visibleTabs: [],
        disabledTabs: [],
        billingNeedsAttention: false,
        viewerRole: membership?.role,
        logoUrl: membership?.logoUrl ?? null,
        isPersonal: target.personal,
      },
    },
    loading: !failed,
    failed,
  };
}

/** Shown under the picker when the organization's rows could not be read. */
export const SETTINGS_RAIL_ORGANIZATION_FAILED_NOTE =
  "Couldn't load this organization's settings.";

/** Shown under Personal's picker when it has no settings pages. */
export const SETTINGS_RAIL_PERSONAL_EMPTY_NOTE =
  'Personal has no organization settings.';

export interface SettingsRailGroups {
  /** Your account's rows. */
  readonly account: readonly SettingsNavGroup[];
  /** The organization's rows; empty while they load. */
  readonly organization: readonly SettingsNavGroup[];
}

/**
 * The rail's shared groups. The combined rail heads the account's rows You
 * and leaves AI gateway out of them: each organization, Personal included,
 * has its own AI gateway page. `/account/ai-gateway` still opens.
 */
export function settingsRailGroups(
  rail: SettingsRailModel,
): SettingsRailGroups {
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
    rows: accountNavRows({ ...rail.nav.account, aiGatewayEnabled: false }),
  };
  if (organization === null || rail.loading)
    return { account: [account], organization: [] };
  const ariaLabel =
    organization.isPersonal === true ? 'Personal' : organization.name;
  if (rail.failed)
    return {
      account: [account],
      organization: [
        {
          id: 'organization',
          label: null,
          ariaLabel,
          rows: [],
          note: SETTINGS_RAIL_ORGANIZATION_FAILED_NOTE,
        },
      ],
    };
  const groups = organizationNavGroups(organization);
  // A bare picker reads as broken, so Personal without its AI gateway page
  // says why it has no rows.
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
