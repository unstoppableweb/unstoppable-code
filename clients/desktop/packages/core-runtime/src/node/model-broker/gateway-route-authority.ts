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

export interface DaemonGatewayDeviceUseReader {
  read(): Promise<DaemonModelGatewayDeviceOptOuts>;
}

const refused = (
  reason: DaemonGatewayRouteUnavailable,
): DaemonGatewayRouteRead => ({ kind: 'refused', reason });

const UNAVAILABLE = refused('gateway-unavailable');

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
      readonly policy: CloudAccountAuthorityRead | null;
    }
  | DaemonGatewayRouteRead;

export function createDaemonGatewayRouteAuthority(options: {
  readonly cloudAccount: Pick<CloudAccountAuthority, 'read'>;
  readonly custody: Pick<ModelGatewayCustody, 'readDevice'>;
  readonly deviceUse?: DaemonGatewayDeviceUseReader;
}): DaemonGatewayRouteAuthority {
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

  function endpointHolds(
    query: DaemonGatewayRouteQuery,
    route: DaemonModelGatewayRoute,
  ): boolean {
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
      let listed: ReadonlyMap<string, DaemonGatewayModel> | undefined;
      return {
        kind: 'routed',
        modelPolicy: (governedModelId, mode, upstreamModel) => {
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
            routed.model.gatewayId !== upstreamModel
          )
            return 'blocked';
          if (policy === null) return 'allowed';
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
