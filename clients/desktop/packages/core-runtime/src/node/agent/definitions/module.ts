import {
  CORE_AGENT_DEFINITIONS_GRANTS,
  CORE_AGENT_DEFINITIONS_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_DEFINITIONS_QUERY_DEFINITIONS,
  CORE_AGENT_DEFINITIONS_STREAM_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreAgentDefinitionsEventsItem,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import {
  createAgentDefinitionsStore,
  createDefaultProbeRequirement,
  defaultProbeRequirement,
  evaluatePublicAgentImportReadiness,
  evaluateSharedAgentImportReadiness,
  type AgentDefinitionChangeEvent,
  type AgentDefinitionsStore,
  type AgentDefinitionsStoreOptions,
  type RequirementProbe,
} from './store';
import type { PlatformOperatingSystem } from '../../../platform/platform-services';

/** Every `core.agentDefinitions.*` operation served by the module. */
export const CORE_AGENT_DEFINITIONS_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_AGENT_DEFINITIONS_QUERY_DEFINITIONS),
  ...Object.keys(CORE_AGENT_DEFINITIONS_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_AGENT_DEFINITIONS_STREAM_DEFINITIONS),
];

/** Grants held by the launching desktop's proven peer to read and mutate local Agent definitions. */
export const CORE_AGENT_DEFINITIONS_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_AGENT_DEFINITIONS_GRANTS.read, CORE_AGENT_DEFINITIONS_GRANTS.write];

export interface CoreAgentDefinitionsModuleOptions extends Omit<
  AgentDefinitionsStoreOptions,
  'onChange'
> {
  readonly probeRequirement?: RequirementProbe;
  readonly os?: PlatformOperatingSystem;
  readonly onChange?: (event: AgentDefinitionChangeEvent) => void;
}

export interface CoreAgentDefinitionsModuleResult {
  readonly module: RuntimeModule;
  readonly store: AgentDefinitionsStore;
  readonly notifyChanged: (event: CoreAgentDefinitionsEventsItem) => void;
}

export function createCoreAgentDefinitionsModule(
  options: CoreAgentDefinitionsModuleOptions,
): CoreAgentDefinitionsModuleResult {
  const listeners = new Set<(item: CoreAgentDefinitionsEventsItem) => void>();

  const publish = (item: CoreAgentDefinitionsEventsItem): void => {
    for (const listener of Array.from(listeners)) {
      try {
        listener(item);
      } catch {
        // A failing stream listener must never block sibling subscribers.
      }
    }
  };

  const store = createAgentDefinitionsStore({
    ...options,
    onChange: (event): void => {
      options.onChange?.(event);
      publish(event);
    },
  });
  const probe =
    options.probeRequirement ??
    (options.os !== undefined
      ? createDefaultProbeRequirement(options.os)
      : defaultProbeRequirement);

  const module = defineRuntimeModule({
    name: 'core.agentDefinitions',
    plane: 'core',
    definitions: {
      queries: CORE_AGENT_DEFINITIONS_QUERY_DEFINITIONS,
      instructions: CORE_AGENT_DEFINITIONS_INSTRUCTION_DEFINITIONS,
      streams: CORE_AGENT_DEFINITIONS_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.agentDefinitions.list': async (params) => ({
          agents: await store.list({
            resourceContextEnabled: params.resourceContextEnabled,
          }),
        }),
        'core.agentDefinitions.get': async (params) => ({
          agent: await store.get(params.id, {
            resourceContextEnabled: params.resourceContextEnabled,
          }),
        }),
        'core.agentDefinitions.detectPublic': async (params) => ({
          agent: await store.detectPublic(params),
        }),
        'core.agentDefinitions.importReadiness': (params) =>
          evaluateSharedAgentImportReadiness(params, probe),
        'core.agentDefinitions.publicImportReadiness': (params) =>
          evaluatePublicAgentImportReadiness(params, probe),
      },
      instructions: {
        'core.agentDefinitions.save': async (params) => ({
          agent: await store.save(params),
        }),
        'core.agentDefinitions.delete': (params) => store.delete(params),
        'core.agentDefinitions.importPublic': (params) =>
          store.importPublic(params),
        'core.agentDefinitions.uninstallPublic': (params) =>
          store.uninstallPublic(params),
      },
      streams: {
        'core.agentDefinitions.events': (
          _params,
          _context,
          sink,
        ): Promise<(() => void) | void> => {
          const listener = (item: CoreAgentDefinitionsEventsItem): void => {
            if (sink.emit(item) === null) {
              listeners.delete(listener);
            }
          };
          listeners.add(listener);
          return Promise.resolve(() => {
            listeners.delete(listener);
          });
        },
      },
    },
  });

  return {
    module,
    store,
    notifyChanged: publish,
  };
}
