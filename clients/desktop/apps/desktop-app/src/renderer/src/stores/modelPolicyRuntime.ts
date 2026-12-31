import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  modelPolicyForOwner,
  type ModelPolicyIndex,
} from '@canopy/desktop-shared/lib/model-policy';
import {
  gatewayRequirementForOwner,
  isModelExcludedByGatewayRequirement,
  type ModelGatewayIndex,
  type ModelGatewayRequirement,
} from '@canopy/desktop-shared/lib/org-model-gateway';
import { resolveOrgGatewayOrganizationId } from '@canopy/execution-engine/lib/gateway-model-availability';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';

const NO_MODEL_POLICY: ReadonlySet<string> = new Set<string>();
const EMPTY_POLICY_INDEX: ModelPolicyIndex = {
  byOrganization: new Map(),
  union: NO_MODEL_POLICY,
};
const EMPTY_GATEWAY_INDEX: ModelGatewayIndex = {
  byOrganization: new Map(),
  accountUnavailable: false,
};
const UNRESTRICTED: ModelGatewayRequirement = { kind: 'unrestricted' };

let currentPolicyIndex: ModelPolicyIndex = EMPTY_POLICY_INDEX;
let currentGatewayIndex: ModelGatewayIndex = EMPTY_GATEWAY_INDEX;
let currentActiveOwner: WorkOwner | undefined;
let currentModelPolicy: ReadonlySet<string> = NO_MODEL_POLICY;
let currentPolicyHydrated = false;
let currentPolicyReadAvailable = false;
let currentGatewayRequirement: ModelGatewayRequirement = UNRESTRICTED;
let modelFactsVersion = 0;
const modelFactsListeners = new Set<() => void>();

export function getRendererModelFactsVersion(): number {
  return modelFactsVersion;
}

export function subscribeRendererModelFacts(listener: () => void): () => void {
  modelFactsListeners.add(listener);
  return (): void => {
    modelFactsListeners.delete(listener);
  };
}

export function bumpRendererModelFactsVersion(): void {
  modelFactsVersion += 1;
  modelFactsListeners.forEach((listener) => listener());
}

function sameOwner(
  left: WorkOwner | undefined,
  right: WorkOwner | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.kind === 'personal' || right.kind === 'personal') {
    return left.kind === right.kind;
  }
  return (
    normalizeUuid(left.organizationId) === normalizeUuid(right.organizationId)
  );
}

function affordanceRequirement(
  requirement: ModelGatewayRequirement,
  owner: WorkOwner | undefined,
): ModelGatewayRequirement {
  if (
    requirement.kind === 'blocked' &&
    owner?.kind === 'personal' &&
    currentGatewayIndex.personalOrganizationId
  ) {
    return {
      kind: 'enforced',
      organizationIds: [currentGatewayIndex.personalOrganizationId],
    };
  }
  return requirement.kind === 'blocked' ? UNRESTRICTED : requirement;
}

function recomputeOwnerFacts(): void {
  currentModelPolicy = modelPolicyForOwner(
    currentPolicyIndex,
    currentActiveOwner,
  );
  currentGatewayRequirement = affordanceRequirement(
    gatewayRequirementForOwner(currentGatewayIndex, currentActiveOwner),
    currentActiveOwner,
  );
}

export function setRendererModelPolicyIndex(
  index: ModelPolicyIndex,
  fromAccountRead: boolean,
): void {
  currentPolicyIndex = index;
  currentPolicyHydrated = currentPolicyHydrated || fromAccountRead;
  recomputeOwnerFacts();
  bumpRendererModelFactsVersion();
}

export function getRendererModelPolicy(): ReadonlySet<string> {
  return currentModelPolicy;
}

export function getRendererModelPolicyForOwner(
  owner: WorkOwner | undefined,
): ReadonlySet<string> {
  return modelPolicyForOwner(currentPolicyIndex, owner);
}

export function isRendererModelPolicyHydrated(): boolean {
  return currentPolicyHydrated;
}

export function isRendererModelPolicyReadAvailable(): boolean {
  return currentPolicyReadAvailable;
}

export function setRendererModelPolicyReadAvailable(available: boolean): void {
  if (currentPolicyReadAvailable === available) return;
  currentPolicyReadAvailable = available;
  bumpRendererModelFactsVersion();
}

export function setRendererModelGatewayIndex(index: ModelGatewayIndex): void {
  currentGatewayIndex = index;
  const previous = currentGatewayRequirement;
  recomputeOwnerFacts();
  if (!sameRequirement(previous, currentGatewayRequirement)) {
    bumpRendererModelFactsVersion();
  }
}

export function getRendererModelGatewayIndex(): ModelGatewayIndex {
  return currentGatewayIndex;
}

function sameRequirement(
  left: ModelGatewayRequirement,
  right: ModelGatewayRequirement,
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind !== 'enforced' || right.kind !== 'enforced') return true;
  return (
    left.organizationIds.length === right.organizationIds.length &&
    left.organizationIds.every(
      (id, index) => right.organizationIds[index] === id,
    )
  );
}

export function getRendererModelGatewayRequirement(): ModelGatewayRequirement {
  return currentGatewayRequirement;
}

export function getRendererModelGatewayEnforced(): boolean {
  return currentGatewayRequirement.kind === 'enforced';
}

export function isRendererModelExcludedByGateway(
  modelId: string | undefined,
): boolean {
  return isModelExcludedByGatewayRequirement(
    modelId,
    currentGatewayRequirement,
    currentActiveOwner,
    currentGatewayIndex.personalOrganizationId,
  );
}

export function listRendererEnforcedGatewayModels(
  models: readonly string[],
): readonly string[] {
  const requirement = currentGatewayRequirement;
  if (requirement.kind !== 'enforced') return [];
  return models.filter((model) => {
    const organizationId = normalizeUuid(
      resolveOrgGatewayOrganizationId(model),
    );
    return (
      organizationId !== null &&
      requirement.organizationIds.includes(organizationId)
    );
  });
}

export function getRendererActiveWorkOwner(): WorkOwner | undefined {
  return currentActiveOwner;
}

export function setRendererActiveWorkOwner(
  owner: WorkOwner | undefined,
): boolean {
  if (sameOwner(currentActiveOwner, owner)) return false;
  currentActiveOwner = owner;
  recomputeOwnerFacts();
  bumpRendererModelFactsVersion();
  return true;
}
