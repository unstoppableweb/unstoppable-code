import { useMemo, useSyncExternalStore } from 'react';
import {
  resolveKnownModel,
  type ChatModel,
} from '@canopy/desktop-shared/types';
import type { ModelGatewayIndex } from '@canopy/desktop-shared/lib/org-model-gateway';
import {
  resolveChatModelChangeHarness,
  supportsChatHarnessChoice,
} from '@canopy/desktop-shared/lib/chat-model-selection';
import { parseOrgGatewayModelId } from '@canopy/execution-engine/lib/gateway-model-availability';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';
import {
  getRendererModelFactsVersion,
  getRendererModelGatewayIndex,
  isRendererModelPolicyHydrated,
  subscribeRendererModelFacts,
} from '@/stores/modelPolicyRuntime';
import { useModelCatalogStore } from '@/stores/modelCatalogStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useLocalModelGateway } from '@/hooks/useLocalModelGateway';
import { findOrganizationName } from './organizationName';

export interface StrandedGatewayModel {
  readonly modelLabel: string;
  readonly reason: string;
}

export function strandedGatewayModel(
  model: ChatModel | undefined,
  index: ModelGatewayIndex,
  organizations: readonly { id: string; name: string }[] | undefined,
  deviceOrganizationId?: string,
): StrandedGatewayModel | null {
  const parsed = parseOrgGatewayModelId(model);
  if (!model || !parsed || !isRendererModelPolicyHydrated()) return null;
  if (resolveKnownModel(model) !== undefined) return null;
  const organizationId = normalizeUuid(parsed.organizationId);
  const gateway = organizationId
    ? index.byOrganization.get(organizationId)
    : undefined;
  const personal =
    organizationId !== null &&
    (organizationId === normalizeUuid(index.personalOrganizationId) ||
      organizationId === normalizeUuid(deviceOrganizationId));
  if (
    gateway?.unavailable === true ||
    (personal ? index.personalUnavailable === true : index.accountUnavailable)
  )
    return null;
  const listed =
    gateway?.models.some((entry) => entry.id === parsed.modelId) === true;
  if (listed) return null;
  const organizationName = personal
    ? undefined
    : (gateway?.organizationName ??
      findOrganizationName(organizations, parsed.organizationId) ??
      undefined);
  const modelLabel = parsed.modelId;
  const reason =
    gateway && gateway.models.length > 0
      ? personal
        ? 'Your AI gateway no longer lists this model.'
        : `${organizationName ?? 'Your organization'}'s AI gateway no longer lists this model.`
      : personal
        ? 'Your AI gateway is off or was removed.'
        : organizationName
          ? `${organizationName}'s AI gateway is off or was removed.`
          : 'The AI gateway for this model is off or was removed.';
  return { modelLabel, reason };
}

export function strandedSwitchTarget(
  tab: Parameters<typeof resolveChatModelChangeHarness>[0],
  defaultModel: ChatModel | undefined,
): ChatModel | undefined {
  if (
    !defaultModel ||
    defaultModel === tab?.model ||
    resolveKnownModel(defaultModel) === undefined
  )
    return undefined;
  const harness = resolveChatModelChangeHarness(tab, defaultModel);
  return harness && supportsChatHarnessChoice(defaultModel, harness)
    ? defaultModel
    : undefined;
}

export function useStrandedGatewayModel(
  model: ChatModel | undefined,
): StrandedGatewayModel | null {
  const modelFactsVersion = useSyncExternalStore(
    subscribeRendererModelFacts,
    getRendererModelFactsVersion,
    getRendererModelFactsVersion,
  );
  const snapshot = useModelCatalogStore((state) => state.snapshot);
  const gatewayIndex = useModelCatalogStore((state) => state.gatewayIndex);
  const organizations = useWorkspaceContextStore(
    (state) => state.state.organizations,
  );
  const deviceOrganizationId = useLocalModelGateway()?.organizationId;
  return useMemo(() => {
    void modelFactsVersion;
    void snapshot;
    void gatewayIndex;
    return strandedGatewayModel(
      model,
      getRendererModelGatewayIndex(),
      organizations,
      deviceOrganizationId,
    );
  }, [
    model,
    modelFactsVersion,
    snapshot,
    gatewayIndex,
    organizations,
    deviceOrganizationId,
  ]);
}
