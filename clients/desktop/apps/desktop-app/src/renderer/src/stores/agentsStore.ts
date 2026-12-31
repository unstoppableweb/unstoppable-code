import {
  artifactInventoryScope,
  clearArtifactAgentRemovals,
  recordArtifactAgentRemoval,
} from './agentArtifactInventoryStore';
import { useWorkspaceContextStore } from './workspaceContextStore';
import { create } from 'zustand';
import type {
  AgentModelDefinition,
  ImportSharedAgentRequest,
  ImportSharedAgentResponse,
  SaveAgentModelRequest,
} from '@canopy/execution-engine/types/agent-models';
import { extractIpcErrorMessage } from '@/lib/errors';
import { organizationProjectsAvailable } from '@/hooks/useCanopyOrgProjectsEnabled';

interface AgentsState {
  agents: AgentModelDefinition[];
  loading: boolean;
  loaded: boolean;
  inventoryComplete: boolean;
  inventoryGeneration: number | null;
  error: string | null;
  load: () => Promise<void>;
  save: (request: SaveAgentModelRequest) => Promise<AgentModelDefinition>;
  remove: (id: string) => Promise<void>;
  importShared: (
    request: ImportSharedAgentRequest,
  ) => Promise<ImportSharedAgentResponse>;
  subscribe: () => () => void;
}

let loadSequence = 0;

export const useAgentsStore = create<AgentsState>((set, get) => ({
  agents: [],
  loading: false,
  loaded: false,
  inventoryComplete: false,
  inventoryGeneration: null,
  error: null,

  load: async (): Promise<void> => {
    const sequence = ++loadSequence;
    const contextEnabled = organizationProjectsAvailable();
    const generation = useWorkspaceContextStore.getState().appliedGeneration;
    const artifactScope = artifactInventoryScope();
    const contextChanged =
      contextEnabled && get().inventoryGeneration !== generation;
    set({
      loading: true,
      ...(contextChanged
        ? {
            agents: [],
            loaded: false,
            error: null,
            inventoryGeneration: generation,
            inventoryComplete: false,
          }
        : {}),
    });
    try {
      const response = await window.agents.list();
      if (
        sequence !== loadSequence ||
        (contextEnabled &&
          generation !== useWorkspaceContextStore.getState().appliedGeneration)
      )
        return;
      clearArtifactAgentRemovals(response.agents.map((agent) => agent.id));
      set({
        inventoryComplete: artifactScope.complete,
        inventoryGeneration: artifactScope.generation,
        agents: response.agents,
        loading: false,
        loaded: true,
        error: null,
      });
    } catch (err: unknown) {
      if (
        sequence !== loadSequence ||
        (contextEnabled &&
          generation !== useWorkspaceContextStore.getState().appliedGeneration)
      )
        return;
      set({
        loading: false,
        loaded: true,
        error: extractIpcErrorMessage(err),
      });
    }
  },

  save: async (
    request: SaveAgentModelRequest,
  ): Promise<AgentModelDefinition> => {
    const scope = artifactInventoryScope();
    const saved = await window.agents.save(request);
    if (
      !scope.complete &&
      scope.generation !== artifactInventoryScope().generation
    )
      return saved;
    clearArtifactAgentRemovals([saved.id]);
    set((state) => {
      const sameScope =
        scope.complete || state.inventoryGeneration === scope.generation;
      const agents = sameScope ? state.agents : [];
      return {
        agents: [...agents.filter((agent) => agent.id !== saved.id), saved],
        inventoryGeneration: scope.generation,
        inventoryComplete: sameScope && state.inventoryComplete,
        loaded: sameScope && state.loaded,
      };
    });
    await get().load();
    return saved;
  },

  remove: async (id: string): Promise<void> => {
    const scope = artifactInventoryScope();
    await window.agents.delete({ id });
    if (
      !scope.complete &&
      scope.generation !== artifactInventoryScope().generation
    )
      return;
    recordArtifactAgentRemoval(id);
    set((state) => ({
      agents: state.agents.filter((agent) => agent.id !== id),
    }));
    await get().load();
  },

  importShared: async (
    request: ImportSharedAgentRequest,
  ): Promise<ImportSharedAgentResponse> => {
    const imported = await window.agents.importShared(request);
    await get().load();
    return imported;
  },

  subscribe: (): (() => void) => {
    const changed = window.agents.onChanged(() => {
      void get().load();
    });
    const context = useWorkspaceContextStore.subscribe((state, previous) => {
      if (
        state.appliedGeneration !== previous.appliedGeneration &&
        organizationProjectsAvailable()
      )
        void get().load();
    });
    return (): void => {
      changed();
      context();
    };
  },
}));
