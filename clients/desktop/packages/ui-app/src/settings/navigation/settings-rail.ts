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

export type SettingsRailTarget =
  | { readonly kind: 'single-scope' }
  | {
      readonly kind: 'organization';
      readonly organizationId: string | null;
      readonly personal: boolean;
      readonly hasPersonal: boolean;
    };

export interface SettingsRailTargetInput {
  readonly routeOrganizationId: string | null;
  readonly personalRoute?: boolean;
  readonly enabled: boolean;
  readonly ready: boolean;
  readonly workspaceContext: WorkspaceContext;
  readonly personalOrganizationId: string | null;
}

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

export function isPersonalAccountRoute(
  path: string | null | undefined,
): boolean {
  const key = matchAccountNavKey(path);
  return key === 'billing' || key === 'ai-gateway';
}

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

export type SettingsRailModel =
  | { readonly kind: 'single-scope'; readonly nav: SettingsNavModel }
  | {
      readonly kind: 'combined';
      readonly nav: SettingsNavModel;
      readonly loading: boolean;
      readonly failed: boolean;
      readonly failure: SettingsRailFailure | null;
      readonly hasPersonal: boolean;
    };

export type SettingsRailFailure = 'offline' | 'signed-out' | 'other';

const SIGNED_OUT_CODES: ReadonlySet<string> = new Set([
  'unauthenticated',
  'expired',
]);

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
      organization: {
        id: id ?? '',
        name: membership?.name ?? (target.personal ? 'Personal' : '\u00a0'),
        visibleTabs: [],
        disabledTabs: [],
        billingNeedsAttention: false,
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

export function settingsRailFailureLabel(
  rail: SettingsRailModel,
): string | undefined {
  if (rail.kind !== 'combined' || rail.failure === null) return undefined;
  if (rail.failure === 'offline') return 'Offline';
  if (rail.failure === 'signed-out') return 'Signed out';
  return 'Unavailable';
}

export const SETTINGS_RAIL_PERSONAL_EMPTY_NOTE =
  'Personal has no organization settings.';

export interface SettingsRailGroups {
  readonly account: readonly SettingsNavGroup[];
  readonly organization: readonly SettingsNavGroup[];
  readonly searchOnly: readonly SettingsNavRow[];
}

function personalAiCreditsRow(
  flags: SettingsNavModel['account'],
): SettingsNavRow | null {
  return (
    accountNavRows(flags).find((row) => row.key === 'account-billing') ?? null
  );
}

export function settingsRailGroups(
  rail: SettingsRailModel,
): SettingsRailGroups {
  const groups = drawnSettingsRailGroups(rail);
  if (rail.kind !== 'combined') return { ...groups, searchOnly: [] };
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
