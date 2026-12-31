import type { CapabilityItemRef } from '@canopy/desktop-shared/node/delegation/agent-artifacts';
import {
  encodeDeferredCatalogRef,
  encodeMcpRef,
  encodePluginRef,
  encodeSkillRef,
} from '../../deferred-tools/catalog';

export function delegationCapabilityIdentity(ref: CapabilityItemRef): string {
  if (ref.kind === 'skill') return encodeSkillRef(ref.sourceId, ref.skillName);
  if (ref.kind === 'plugin')
    return encodePluginRef(ref.marketplaceId, ref.pluginName);
  return encodeMcpRef(ref.serverId, ref.configId);
}

export function delegationCapabilityIdForIdentity(identityRef: string): string {
  return encodeDeferredCatalogRef(identityRef);
}

export function delegationCapabilityIdForRef(ref: CapabilityItemRef): string {
  return delegationCapabilityIdForIdentity(delegationCapabilityIdentity(ref));
}
