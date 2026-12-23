import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import type {
  CloudAccountAuthority,
  CloudAccountAuthorityRead,
} from '../cloud-account/authority';
import { evaluateCloudModelPolicy } from '../cloud-account/availability';
import {
  hasCloudAccountCredential,
  isGuestCloudAccount,
  type CloudAccountRecord,
} from '../cloud-account/record';
import type { ModelGatewayCustody } from '../vault/model-gateway-custody';
import type {
  DaemonGatewayRouteAuthority,
  DaemonGatewayRouteQuery,
  DaemonGatewayRouteRead,
  DaemonGatewayRouteUnavailable,
} from './gateway-broker';
import {
  daemonGatewayRequirementForOwner,
  daemonLocalModelGatewayProjection,
  daemonModelGatewayAccount,
  findDaemonOwnerGateway,
  isSameDaemonGatewayRoute,
  listDaemonGatewayModels,
  resolveDaemonModelGatewayIndex,
  type DaemonGatewayModel,
  type DaemonModelGatewayAccount,
  type DaemonModelGatewayDeviceOptOuts,
  type DaemonModelGatewayRoute,
  type DaemonPersonalModelGateway,
} from './gateway-index';

/*
 * CAN-10600 (G-4a-2): the gateway broker's route authority over daemon-held
 * state. Each read takes one snapshot of the Cloud account record, the device
 * gateway (device routes only) and this computer's opt-outs (account Personal
 * routes only), builds the daemon's gateway index from it, and answers whether
 * the bound gateway still carries the owner's work, with the governed check of
 * each `<id>@<orgId>` model. Where main falls back to its marker, this refuses.
 */

/** This computer's gateway opt-outs (`core.config.modelGatewayDeviceUse`), read live. */
export interface DaemonGatewayDeviceUseReader {
  read(): Promise<DaemonModelGatewayDeviceOptOuts>;
}

const refused = (
  reason: DaemonGatewayRouteUnavailable,
): DaemonGatewayRouteRead => ({ kind: 'refused', reason });

const UNAVAILABLE = refused('gateway-unavailable');

/**
 * Whether the signed-in account's policies govern the device gateway. A guest
 * belongs to no organization, so, as signed out, none does; its record never
 * proves policy, and the check would block every model main runs. A guest
 * record that still carries a model policy, or can't rule one out, is judged.
 */
export function governsDeviceRoute(record: CloudAccountRecord): boolean {
  return (
    !isGuestCloudAccount(record) ||
    record.modelPolicyEnforcementUnavailable ||
    record.enforcedSettings.some((setting) =>
      setting.policies.some((policy) => policy.kind === 'model-policy'),
    )
  );
}

type Snapshot =
  | {
      readonly kind: 'ok';
      readonly account: DaemonModelGatewayAccount | null;
      readonly local: DaemonPersonalModelGateway | null;
      readonly optOuts?: DaemonModelGatewayDeviceOptOuts;
      /** The Cloud read the governed check evaluates; null while signed out. */
      readonly policy: CloudAccountAuthorityRead | null;
    }
  | DaemonGatewayRouteRead;

export function createDaemonGatewayRouteAuthority(options: {
  readonly cloudAccount: Pick<CloudAccountAuthority, 'read'>;
  readonly custody: Pick<ModelGatewayCustody, 'readDevice'>;
  /**
   * Absent while the daemon doesn't serve the opt-outs: an account Personal
   * route that isn't enforced then refuses, since an opt-out can't be ruled
   * out.
   */
  readonly deviceUse?: DaemonGatewayDeviceUseReader;
}): DaemonGatewayRouteAuthority {
  /** The bound gateway's account route's opt-out, read only when it can apply. */
  async function optOutsFor(
    account: DaemonModelGatewayAccount,
    organizationId: string,
  ): Promise<
    | {
        readonly kind: 'ok';
        readonly optOuts?: DaemonModelGatewayDeviceOptOuts;
      }
    | DaemonGatewayRouteRead
  > {
    const personal = account.personalModelGateway;
    if (
      personal === undefined ||
      personal.enforced ||
      normalizeUuid(account.personalOrganizationId) !== organizationId
    )
      return { kind: 'ok' };
    if (options.deviceUse === undefined) return refused('opt-outs-unknown');
    let optOuts: DaemonModelGatewayDeviceOptOuts;
    try {
      optOuts = await options.deviceUse.read();
    } catch {
      return refused('opt-outs-unknown');
    }
    return optOuts.has(organizationId)
      ? refused('opted-out')
      : { kind: 'ok', optOuts };
  }

  async function snapshot(query: DaemonGatewayRouteQuery): Promise<Snapshot> {
    const cloud = await options.cloudAccount.read();
    if (cloud.kind === 'unavailable') return UNAVAILABLE;
    const record =
      cloud.kind === 'ok' && hasCloudAccountCredential(cloud.record)
        ? cloud.record
        : null;
    const account = record === null ? null : daemonModelGatewayAccount(record);
    const organizationId = normalizeUuid(query.gateway.organizationId);
    if (organizationId === null) return UNAVAILABLE;
    if (query.gateway.kind === 'account') {
      if (account === null || account.accountId !== query.gateway.accountId)
        return refused('account-changed');
      const opted = await optOutsFor(account, organizationId);
      if (opted.kind !== 'ok') return opted;
      return {
        kind: 'ok',
        account,
        local: null,
        ...(opted.optOuts ? { optOuts: opted.optOuts } : {}),
        policy: cloud,
      };
    }
    // The device gateway routes only while the account names no Personal
    // organization; a sign-in that adds one retires it.
    if (normalizeUuid(account?.personalOrganizationId) !== null)
      return UNAVAILABLE;
    const device = await options.custody.readDevice();
    if (device.kind !== 'ok') return UNAVAILABLE;
    const local = daemonLocalModelGatewayProjection(
      device.gateway,
      device.gatewayKind,
    );
    if (local?.organizationId !== organizationId) return UNAVAILABLE;
    return {
      kind: 'ok',
      account,
      local,
      policy: record !== null && governsDeviceRoute(record) ? cloud : null,
    };
  }

  /** Whether the route's URL is still the one its gateway is routed at. */
  function endpointHolds(
    query: DaemonGatewayRouteQuery,
    route: DaemonModelGatewayRoute,
  ): boolean {
    // A device URL names its stored endpoint as is (CAN-10670).
    if (query.gateway.kind === 'device') return route.baseUrl === query.baseUrl;
    const routed = normalizeModelGatewayBaseUrl(route.baseUrl);
    return (
      routed !== null && routed === normalizeModelGatewayBaseUrl(query.baseUrl)
    );
  }

  return {
    read: async (query): Promise<DaemonGatewayRouteRead> => {
      const taken = await snapshot(query);
      if (taken.kind !== 'ok') return taken;
      const organizationId = normalizeUuid(query.gateway.organizationId);
      if (organizationId === null) return UNAVAILABLE;
      const index = resolveDaemonModelGatewayIndex(
        taken.account,
        taken.local,
        taken.optOuts,
      );
      const { owner } = query;
      // Main's owner rule: Personal work on the effective Personal gateway,
      // an organization's on its own.
      const ownerOrganizationId =
        owner.kind === 'personal'
          ? normalizeUuid(index.personalOrganizationId)
          : normalizeUuid(owner.organizationId);
      if (ownerOrganizationId !== organizationId) return UNAVAILABLE;
      const requirement = daemonGatewayRequirementForOwner(index, owner);
      if (
        requirement.kind === 'blocked' ||
        (requirement.kind === 'enforced' &&
          !requirement.organizationIds.includes(organizationId))
      )
        return UNAVAILABLE;
      const gateway = index.byOrganization.get(organizationId);
      if (gateway === undefined || gateway.unavailable) return UNAVAILABLE;
      const route = findDaemonOwnerGateway(
        gateway,
        query.gateway.kind === 'account' ? query.gateway.gatewayId : undefined,
      );
      if (route === undefined) return UNAVAILABLE;
      if (!endpointHolds(query, route)) return refused('endpoint-changed');
      const { policy } = taken;
      // Listed once per read: side-model selection asks for each sibling.
      let listed: ReadonlyMap<string, DaemonGatewayModel> | undefined;
      return {
        kind: 'routed',
        modelPolicy: (governedModelId, mode, upstreamModel) => {
          // Only a model of this gateway, as the catalog lists it.
          listed ??= new Map(
            listDaemonGatewayModels(index).map((entry) => [
              entry.modelId,
              entry,
            ]),
          );
          const routed = listed.get(governedModelId);
          if (
            routed === undefined ||
            routed.organizationId !== organizationId ||
            !isSameDaemonGatewayRoute(routed.route, route) ||
            // The route still forwards the slug launch bound; an id since
            // remapped would be judged by a slug it never sends.
            routed.model.gatewayId !== upstreamModel
          )
            return 'blocked';
          // Signed out or a guest, no organization's policy applies, as in main.
          if (policy === null) return 'allowed';
          // Governed by its upstream slug; the gateway's own organization is
          // exempt, as main's `isOutsideModelPolicyForKey` exempts it.
          return evaluateCloudModelPolicy({
            read: policy,
            owner,
            scope: query.policyScope,
            governedModelId: upstreamModel,
            mode,
            exemptOrganizationId: organizationId,
          }).kind === 'allowed'
            ? 'allowed'
            : 'blocked';
        },
      };
    },
  };
}
