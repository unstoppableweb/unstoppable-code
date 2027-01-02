import {
  CORE_CLIENT_TOOL_INSTRUCTION_DEFINITIONS,
  CORE_CLIENT_TOOLS_REGISTER,
  CORE_CLIENT_TOOLS_UNREGISTER,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  composeCanopyInstructionRegistries,
  composeCanopyQueryRegistries,
  composeCanopyStreamRegistries,
  type CanopyCallerDescriptor,
  type CanopyInstructionDefinitionMap,
  type CanopyQueryDefinitionMap,
  type CanopyStreamDefinitionMap,
} from '@canopy/protocol/canopy-core';
import {
  CANOPY_RUNTIME_QUERY_DEFINITIONS,
  CANOPY_RUNTIME_STREAM_DEFINITIONS,
} from '@canopy/core-runtime/kernel/canopy-runtime';
import type { CanopyFramedConnection } from '@canopy/core-transport/types';
import { DESKTOP_INSTRUCTION_DEFINITIONS } from '../desktop-instruction-definitions';
import { DESKTOP_QUERY_DEFINITIONS } from '../desktop-query-definitions';
import { DESKTOP_STREAM_DEFINITIONS } from '../desktop-stream-definitions';

export const CAPABILITIES_REGISTER = 'core.client.capabilities.register';
export const TOOLS_REGISTER = CORE_CLIENT_TOOLS_REGISTER;
export const TOOLS_UNREGISTER = CORE_CLIENT_TOOLS_UNREGISTER;

export interface RelayDefinitions {
  readonly queries: CanopyQueryDefinitionMap;
  readonly instructions: CanopyInstructionDefinitionMap;
  readonly streams: CanopyStreamDefinitionMap;
}

export const RELAY_DEFINITIONS: RelayDefinitions = {
  queries: composeCanopyQueryRegistries(
    DESKTOP_QUERY_DEFINITIONS,
    CANOPY_RUNTIME_QUERY_DEFINITIONS,
  ),
  instructions: composeCanopyInstructionRegistries(
    DESKTOP_INSTRUCTION_DEFINITIONS,
    {
      [CAPABILITIES_REGISTER]:
        CORE_TRANSPORT_INSTRUCTION_DEFINITIONS[CAPABILITIES_REGISTER],
      ...CORE_CLIENT_TOOL_INSTRUCTION_DEFINITIONS,
    },
  ),
  streams: composeCanopyStreamRegistries(
    DESKTOP_STREAM_DEFINITIONS,
    CANOPY_RUNTIME_STREAM_DEFINITIONS,
  ),
};

export interface RelayBindingConnection extends CanopyFramedConnection {
  releaseStream?(subscriptionId: string): void;
}

export type RelayBindingProvider = (input: {
  caller: CanopyCallerDescriptor;
  webContentsId: number;
  signal: AbortSignal;
}) => Promise<RelayBindingConnection>;
