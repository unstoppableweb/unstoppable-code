import { create } from 'zustand';
import { hydrateCursorModelCache } from '@/hooks/cursor-model-cache';
import type {
  AiGatewayCatalogStatus,
  GatewayRouteEntry,
  ModelHarness,
  ModelHarnessAssignmentSnapshot,
  ModelRegistrySnapshot,
} from '@canopy/desktop-shared/types';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  initAgentModels,
  initAiGatewayModels,
  initClaudeModels,
  initCursorModels,
  initCopilotModels,
  initAntigravityModels,
  initOpenCodeModels,
  initCodexModels,
  initModelAliases,
  initModelHarnessAssignments,
  initOllamaModels,
  omitModelFeatureFlags,
} from '@canopy/desktop-shared/types';
import {
  isModelBlocked,
  resolveModelPolicyIndex,
  type ModelPolicyIndex,
} from '@canopy/desktop-shared/lib/model-policy';
import {
  accountUsesDeviceModelGateway,
  localModelGatewayProjection,
  resolveModelGatewayIndex,
  type ModelGatewayIndex,
} from '@canopy/desktop-shared/lib/org-model-gateway';
import {
  initOrgGatewayModelAliases,
  type OrgGatewayModelAliases,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';
import { getSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { findOrganizationName } from '@/lib/organizationName';
import { replaceModelFamilyMetadata } from '@canopy/desktop-shared/model-config';
import { useChatStore } from './chatStore';
import type { WorktreeChatState } from './chat/types';
import { useAppAdvisorStore } from './appAdvisorStore';
import { useFeatureFlagsStore } from './featureFlagsStore';
import { useWorkspaceContextStore } from './workspaceContextStore';
import {
  bumpRendererModelFactsVersion,
  getRendererActiveWorkOwner,
  getRendererModelGatewayEnforced,
  getRendererModelGatewayRequirement,
  getRendererModelGatewayIndex,
  getRendererModelPolicy,
  setRendererActiveWorkOwner,
  setRendererModelGatewayIndex,
  setRendererModelPolicyIndex,
  setRendererModelPolicyReadAvailable,
} from './modelPolicyRuntime';

export type HarnessAssignmentsLoadState =
  | 'idle'
  | 'loading'
  | 'loaded'
  | 'error';

interface ModelCatalogState {
  snapshot: ModelRegistrySnapshot | null;
  policy: ReadonlySet<string>;
  policyIndex: ModelPolicyIndex;
  gatewayIndex: ModelGatewayIndex;
  activeOwner: WorkOwner | undefined;
  activeOrganizationName: string | undefined;
  modelGatewayEnforced: boolean;
  harnessAssignments: ModelHarnessAssignmentSnapshot | null;
  harnessAssignmentsLoadState: HarnessAssignmentsLoadState;
  harnessSaveFailed: boolean;
  aiGatewayCatalogStatus: AiGatewayCatalogStatus | null;
  hydrate: (snapshot: ModelRegistrySnapshot) => void;
  refreshPolicy: () => Promise<void>;
  syncActiveOwner: () => void;
  subscribe: (options?: {
    isTabInOwnerScope?: (
      projectId: string,
      executionContext: string | undefined,
      hasConversationContent: boolean,
    ) => boolean;
  }) => () => void;
  loadHarnessAssignments: () => Promise<void>;
  setModelHarness: (modelId: string, harness: ModelHarness) => Promise<void>;
  resetModelHarness: (modelId: string) => Promise<void>;
  dismissHarnessSaveError: () => void;
  retryAiGatewayCatalog: () => Promise<void>;
}

let harnessOpSeq = 0;
let latestHarnessOp = 0;
let pendingHarnessOps = 0;
let bufferedBroadcast: ModelHarnessAssignmentSnapshot | null = null;
let harnessMutationChain: Promise<void> = Promise.resolve();

function filterHarnessAssignments(
  snapshot: ModelHarnessAssignmentSnapshot,
  policy: ReadonlySet<string>,
): ModelHarnessAssignmentSnapshot {
  if (policy.size === 0) return snapshot;
  return {
    ...snapshot,
    assignments: snapshot.assignments.filter(
      ({ modelId }) => !isModelBlocked(modelId, policy),
    ),
  };
}

let applyingRegistrySnapshot = false;

function applyAuthoritativeAssignments(
  snapshot: ModelHarnessAssignmentSnapshot,
): void {
  const filtered = filterHarnessAssignments(
    snapshot,
    useModelCatalogStore.getState().policy,
  );
  initModelHarnessAssignments(filtered);
  useModelCatalogStore.setState({
    harnessAssignments: filtered,
    harnessAssignmentsLoadState: 'loaded',
  });
  if (applyingRegistrySnapshot) return;
  bumpRendererModelFactsVersion();
  void useChatStore.getState().syncActiveEmptyTabToDefaults();
}

function currentAssignmentsRevision(): number {
  return useModelCatalogStore.getState().harnessAssignments?.revision ?? -1;
}

function receiveAssignmentsSnapshot(
  snapshot: ModelHarnessAssignmentSnapshot,
): void {
  if (pendingHarnessOps > 0) {
    if (!bufferedBroadcast || snapshot.revision >= bufferedBroadcast.revision) {
      bufferedBroadcast = snapshot;
    }
    return;
  }
  if (snapshot.revision >= currentAssignmentsRevision()) {
    applyAuthoritativeAssignments(snapshot);
  }
}

function drainBufferedBroadcast(): void {
  if (pendingHarnessOps > 0 || !bufferedBroadcast) return;
  const buffered = bufferedBroadcast;
  bufferedBroadcast = null;
  if (buffered.revision >= currentAssignmentsRevision()) {
    applyAuthoritativeAssignments(buffered);
  }
}

function runHarnessMutation(
  modelId: string,
  execute: () => Promise<ModelHarnessAssignmentSnapshot>,
  optimisticHarness: ModelHarness | 'default',
): Promise<void> {
  const state = useModelCatalogStore.getState();
  const current = state.harnessAssignments;
  if (!current) return Promise.resolve();
  const row = current.assignments.find(
    (assignment) => assignment.modelId === modelId,
  );
  if (!row || !row.configurable) return Promise.resolve();

  const previousRow = { ...row };
  const opId = ++harnessOpSeq;
  latestHarnessOp = opId;
  pendingHarnessOps += 1;

  const nextHarness =
    optimisticHarness === 'default' ? row.defaultHarness : optimisticHarness;
  useModelCatalogStore.setState((prev) => {
    if (!prev.harnessAssignments) return prev;
    return {
      harnessSaveFailed: false,
      harnessAssignments: {
        revision: prev.harnessAssignments.revision,
        assignments: prev.harnessAssignments.assignments.map((assignment) =>
          assignment.modelId === modelId
            ? {
                ...assignment,
                harness: nextHarness,
                overridden:
                  optimisticHarness !== 'default' &&
                  nextHarness !== assignment.defaultHarness,
              }
            : assignment,
        ),
      },
    };
  });

  harnessMutationChain = harnessMutationChain.then(async () => {
    try {
      const snapshot = await execute();
      if (opId === latestHarnessOp) {
        applyAuthoritativeAssignments(snapshot);
      }
    } catch {
      if (opId === latestHarnessOp) {
        useModelCatalogStore.setState((prev) => {
          if (!prev.harnessAssignments) {
            return { harnessSaveFailed: true };
          }
          return {
            harnessSaveFailed: true,
            harnessAssignments: {
              revision: prev.harnessAssignments.revision,
              assignments: prev.harnessAssignments.assignments.map(
                (assignment) =>
                  assignment.modelId === modelId
                    ? { ...previousRow }
                    : assignment,
              ),
            },
          };
        });
      } else {
        useModelCatalogStore.setState({ harnessSaveFailed: true });
        try {
          const snapshot = await window.api.harnessAssignments.load();
          if (opId === latestHarnessOp) {
            applyAuthoritativeAssignments(snapshot);
          } else if (
            !bufferedBroadcast ||
            snapshot.revision >= bufferedBroadcast.revision
          ) {
            bufferedBroadcast = snapshot;
          }
        } catch {}
      }
    } finally {
      pendingHarnessOps -= 1;
      drainBufferedBroadcast();
    }
  });
  return harnessMutationChain;
}

const NO_POLICY: ReadonlySet<string> = new Set<string>();

let isTabInOwnerScope: (
  projectId: string,
  executionContext: string | undefined,
  hasConversationContent: boolean,
) => boolean = () => true;
let policyRefreshSeq = 0;

function gainedChatTabs(
  next: Record<string, WorktreeChatState>,
  previous: Record<string, WorktreeChatState>,
): boolean {
  for (const key in next) {
    const chat = next[key];
    const before = previous[key];
    if (!chat || chat === before || chat.tabs === before?.tabs) continue;
    if (!before) {
      if (chat.tabs.length > 0) return true;
      continue;
    }
    if (chat.tabs.length > before.tabs.length) return true;
    for (let index = 0; index < chat.tabs.length; index += 1) {
      if (chat.tabs[index]?.id !== before.tabs[index]?.id) return true;
    }
  }
  return false;
}

function gatewaySignature(snapshot: ModelRegistrySnapshot | null): string {
  return JSON.stringify([
    snapshot?.aiGatewayModels ?? [],
    snapshot?.gatewayRoutes ?? [],
    snapshot?.aiGatewayCatalogStatus ?? null,
  ]);
}
const EMPTY_POLICY_INDEX: ModelPolicyIndex = {
  byOrganization: new Map(),
  union: NO_POLICY,
};
const EMPTY_GATEWAY_INDEX: ModelGatewayIndex = {
  byOrganization: new Map(),
  accountUnavailable: false,
};

function ownerForContext(
  context: WorkspaceContext | undefined,
): WorkOwner | undefined {
  if (!context) return undefined;
  return context.kind === 'organization'
    ? { kind: 'organization', organizationId: context.organizationId }
    : { kind: 'personal' };
}

function navigationOwner(
  gatewayIndex: ModelGatewayIndex,
): WorkOwner | undefined {
  const context = getSidebarScopingContext();
  if (context) return ownerForContext(context);
  const workspace = useWorkspaceContextStore.getState();
  if (
    gatewayIndex.personalOrganizationId &&
    workspace.hydrated &&
    workspace.state.context.kind === 'personal'
  )
    return { kind: 'personal' };
  return undefined;
}

function organizationNameForOwner(
  owner: WorkOwner | undefined,
  gatewayIndex: ModelGatewayIndex,
): string | undefined {
  if (!owner) return undefined;
  const organizationId = normalizeUuid(
    owner.kind === 'personal'
      ? gatewayIndex.personalOrganizationId
      : owner.organizationId,
  );
  const fromAccount = organizationId
    ? gatewayIndex.byOrganization.get(organizationId)?.organizationName.trim()
    : undefined;
  if (fromAccount) return fromAccount;
  if (owner.kind === 'personal') return undefined;
  return (
    findOrganizationName(
      useWorkspaceContextStore.getState().state.organizations,
      owner.organizationId,
    ) ?? undefined
  );
}

function orgGatewayAliasesFromRoutes(
  routes: readonly GatewayRouteEntry[],
): OrgGatewayModelAliases {
  const aliases: Record<string, Record<string, string>> = {};
  for (const route of routes) {
    if (route.origin !== 'org-gateway' || !route.organizationId) continue;
    const suffix = `@${route.organizationId}`;
    const bare = route.modelId.endsWith(suffix)
      ? route.modelId.slice(0, -suffix.length)
      : route.modelId;
    const byOrganization = aliases[bare] ?? {};
    byOrganization[
      normalizeUuid(route.organizationId) ?? route.organizationId
    ] = route.modelId;
    aliases[bare] = byOrganization;
  }
  return aliases;
}

function foreignOrgGatewayModelIds(
  routes: readonly GatewayRouteEntry[],
  owner: WorkOwner | undefined,
  personalOrganizationId?: string,
): ReadonlySet<string> {
  const hidden = new Set<string>();
  if (!owner) return hidden;
  const ownerOrganizationId = normalizeUuid(
    owner.kind === 'personal' ? personalOrganizationId : owner.organizationId,
  );
  for (const route of routes) {
    if (route.origin !== 'org-gateway') continue;
    if (
      ownerOrganizationId === null ||
      normalizeUuid(route.organizationId) !== ownerOrganizationId
    ) {
      hidden.add(route.modelId);
    }
  }
  return hidden;
}

function applySnapshot(
  snapshot: ModelRegistrySnapshot,
  policyIndex: ModelPolicyIndex,
  policyFromAccountRead: boolean,
): void {
  setRendererModelPolicyIndex(policyIndex, policyFromAccountRead);
  const owner = getRendererActiveWorkOwner();
  const policy = getRendererModelPolicy();
  const routes = snapshot.gatewayRoutes ?? [];
  const personalOrganizationId =
    getRendererModelGatewayIndex().personalOrganizationId;
  const foreignGatewayIds = foreignOrgGatewayModelIds(
    routes,
    owner,
    personalOrganizationId,
  );
  initOrgGatewayModelAliases(
    orgGatewayAliasesFromRoutes(routes),
    personalOrganizationId,
  );
  replaceModelFamilyMetadata([...snapshot.claude, ...snapshot.codex]);
  if (snapshot.cursor !== undefined) {
    initCursorModels(snapshot.cursor);
    hydrateCursorModelCache(window.api, snapshot.cursor);
  }
  if (snapshot.copilot !== undefined) {
    initCopilotModels(snapshot.copilot);
  }
  if (snapshot.opencode !== undefined) {
    initOpenCodeModels(snapshot.opencode);
  }
  initAntigravityModels(snapshot.antigravity ?? []);
  initModelAliases(snapshot.aliases);
  initClaudeModels(omitModelFeatureFlags(snapshot.claude));
  initCodexModels(omitModelFeatureFlags(snapshot.codex));
  initAiGatewayModels(
    snapshot.aiGatewayModels ?? [],
    snapshot.gatewayRoutes ?? [],
  );
  initOllamaModels(__CANOPY_OLLAMA_ENABLED__ ? snapshot.ollama : []);
  initAgentModels(snapshot.agents ?? []);
  if (policy.size > 0 || foreignGatewayIds.size > 0) {
    const excluded = (modelId: string): boolean =>
      foreignGatewayIds.has(modelId) || isModelBlocked(modelId, policy);
    const claude = snapshot.claude.filter((entry) => !excluded(entry.id));
    const codex = snapshot.codex.filter((entry) => !excluded(entry.id));
    const agents = (snapshot.agents ?? []).filter(
      (entry) => !excluded(entry.id),
    );
    const gateway = (snapshot.aiGatewayModels ?? []).filter(
      (entry) => !excluded(entry.id),
    );
    const allowedRoutes = routes.filter((route) => !excluded(route.modelId));
    initClaudeModels(omitModelFeatureFlags(claude), undefined, true);
    initCodexModels(omitModelFeatureFlags(codex), undefined, true);
    initAiGatewayModels(gateway, allowedRoutes, true);
    initAgentModels(agents);
  }

  if (snapshot.harnessAssignments) {
    applyingRegistrySnapshot = true;
    try {
      receiveAssignmentsSnapshot(snapshot.harnessAssignments);
    } finally {
      applyingRegistrySnapshot = false;
    }
  }
  bumpRendererModelFactsVersion();
  const gatewayRequirement = getRendererModelGatewayRequirement();
  useChatStore.getState().reconcileModelRegistry(snapshot, policy, {
    owner,
    organizationName: organizationNameForOwner(
      owner,
      useModelCatalogStore.getState().gatewayIndex,
    ),
    gatewayEnforced: getRendererModelGatewayEnforced(),
    gatewayEnforcingOrganizationIds:
      gatewayRequirement.kind === 'enforced'
        ? gatewayRequirement.organizationIds
        : undefined,
    isTabInOwnerScope,
  });
  void useChatStore.getState().syncActiveEmptyTabToDefaults();
}

export const useModelCatalogStore = create<ModelCatalogState>((set, get) => ({
  snapshot: null,
  policy: NO_POLICY,
  policyIndex: EMPTY_POLICY_INDEX,
  gatewayIndex: EMPTY_GATEWAY_INDEX,
  activeOwner: undefined,
  activeOrganizationName: undefined,
  modelGatewayEnforced: false,
  harnessAssignments: null,
  harnessAssignmentsLoadState: 'idle',
  harnessSaveFailed: false,
  aiGatewayCatalogStatus: null,

  hydrate: (snapshot): void => {
    applySnapshot(snapshot, get().policyIndex, false);
    set({
      snapshot,
      aiGatewayCatalogStatus: snapshot.aiGatewayCatalogStatus ?? null,
    });
  },

  refreshPolicy: async (): Promise<void> => {
    const seq = ++policyRefreshSeq;
    let policyIndex: ModelPolicyIndex = EMPTY_POLICY_INDEX;
    let gatewayIndex: ModelGatewayIndex = EMPTY_GATEWAY_INDEX;
    let accountReadAvailable = false;
    try {
      const devicePromise = Promise.allSettled([
        window.api.localModelGateway.read(),
      ]);
      const account = await window.api.loadCanopyCloudAccount();
      const [device] = await devicePromise;
      if (seq !== policyRefreshSeq) return;
      accountReadAvailable =
        account.read === undefined || account.read === 'ok';
      policyIndex = resolveModelPolicyIndex(account);
      gatewayIndex = resolveModelGatewayIndex(
        account,
        localModelGatewayProjection(
          device.status === 'fulfilled' ? device.value?.gateway : undefined,
          device.status === 'fulfilled' ? device.value?.gatewayKind : undefined,
        ),
      );
      if (
        device.status === 'rejected' &&
        accountUsesDeviceModelGateway(account)
      ) {
        gatewayIndex = { ...gatewayIndex, personalUnavailable: true };
      }
    } catch {
      if (seq === policyRefreshSeq) setRendererModelPolicyReadAvailable(false);
      return;
    }
    const snapshot = get().snapshot;
    setRendererModelGatewayIndex(gatewayIndex);
    setRendererModelPolicyIndex(policyIndex, true);
    setRendererModelPolicyReadAvailable(accountReadAvailable);
    const owner = navigationOwner(gatewayIndex);
    setRendererActiveWorkOwner(owner);
    set({
      activeOwner: owner,
      policyIndex,
      gatewayIndex,
      policy: getRendererModelPolicy(),
      modelGatewayEnforced: getRendererModelGatewayEnforced(),
      activeOrganizationName: organizationNameForOwner(owner, gatewayIndex),
    });
    if (snapshot) {
      applySnapshot(snapshot, policyIndex, true);
      set({ snapshot: { ...snapshot } });
    }
  },

  syncActiveOwner: (): void => {
    const owner = navigationOwner(get().gatewayIndex);
    const changed = setRendererActiveWorkOwner(owner);
    const activeOrganizationName = organizationNameForOwner(
      owner,
      get().gatewayIndex,
    );
    if (!changed) {
      if (get().activeOrganizationName !== activeOrganizationName) {
        set({ activeOrganizationName });
      }
      return;
    }
    set({
      activeOwner: owner,
      activeOrganizationName,
      policy: getRendererModelPolicy(),
      modelGatewayEnforced: getRendererModelGatewayEnforced(),
    });
    const snapshot = get().snapshot;
    if (snapshot) {
      applySnapshot(snapshot, get().policyIndex, false);
      set({ snapshot: { ...snapshot } });
    }
  },

  subscribe: (options): (() => void) => {
    if (options?.isTabInOwnerScope) {
      isTabInOwnerScope = options.isTabInOwnerScope;
    }
    get().syncActiveOwner();
    void get().refreshPolicy();
    const unsubContext = useWorkspaceContextStore.subscribe(() => {
      get().syncActiveOwner();
    });
    const unsubFlags = useFeatureFlagsStore.subscribe(() => {
      get().syncActiveOwner();
    });
    const unsubRegistry = window.api.onModelRegistryUpdated(
      (snapshot: ModelRegistrySnapshot) => {
        const gatewayChanged =
          gatewaySignature(get().snapshot) !== gatewaySignature(snapshot);
        applySnapshot(snapshot, get().policyIndex, false);
        set({
          snapshot,
          aiGatewayCatalogStatus: snapshot.aiGatewayCatalogStatus ?? null,
        });
        if (gatewayChanged) void get().refreshPolicy();
        void window.api
          .loadPreferences()
          .then((prefs) => {
            const chat = useChatStore.getState();
            chat.applyModelDefaults(prefs);
            chat.applyDeferredToolsDefaults(prefs);
            useAppAdvisorStore.getState().applyPreferences(prefs);
            return chat.syncActiveEmptyTabToDefaults();
          })
          .catch(() => undefined);
      },
    );
    const unsubPolicy = window.api.onPreferencesChanged(() => {
      void get().refreshPolicy();
    });
    const unsubDeviceGateway = window.api.localModelGateway.onChanged(() => {
      void get().refreshPolicy();
    });
    const unsubLoadedChats = useChatStore.subscribe((state, previous) => {
      if (state.worktreeChats === previous.worktreeChats) return;
      if (gainedChatTabs(state.worktreeChats, previous.worktreeChats))
        state.reconcileLoadedTabsWithModelRegistry();
    });
    return (): void => {
      unsubContext();
      unsubFlags();
      unsubRegistry();
      unsubPolicy();
      unsubDeviceGateway();
      unsubLoadedChats();
    };
  },

  loadHarnessAssignments: async (): Promise<void> => {
    const hasSnapshot = get().harnessAssignments !== null;
    set({
      harnessAssignmentsLoadState: hasSnapshot ? 'loaded' : 'loading',
    });
    try {
      const snapshot = await window.api.harnessAssignments.load();
      receiveAssignmentsSnapshot(snapshot);
      set({ harnessAssignmentsLoadState: 'loaded' });
    } catch {
      set({
        harnessAssignmentsLoadState: get().harnessAssignments
          ? 'loaded'
          : 'error',
      });
    }
  },

  setModelHarness: (modelId, harness): Promise<void> =>
    runHarnessMutation(
      modelId,
      () => window.api.harnessAssignments.set({ modelId, harness }),
      harness,
    ),

  resetModelHarness: (modelId): Promise<void> =>
    runHarnessMutation(
      modelId,
      () => window.api.harnessAssignments.reset({ modelId }),
      'default',
    ),

  dismissHarnessSaveError: (): void => {
    set({ harnessSaveFailed: false });
  },

  retryAiGatewayCatalog: async (): Promise<void> => {
    try {
      await window.api.retryAiGatewayModelCatalog();
    } catch {}
  },
}));
