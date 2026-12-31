import type { AgentTranscriptReadPort } from '../port/transcript-read-port';
import type { AgentEnvironmentPort } from '../port/environment-port';
import type {
  AgentActionExecutionScope,
  AgentChatCreatePlacement,
} from './capabilities';

export interface AgentActionHostPortBinding {
  via: 'dispatcher' | 'retained';
  uses: readonly string[];
}

export interface AgentActionHostBinding {
  id: string;
  families: readonly string[];
  profiles: Readonly<
    Record<
      string,
      {
        executionScope: AgentActionExecutionScope;
        chatCreatePlacements: readonly AgentChatCreatePlacement[];
      }
    >
  >;
  transcriptReadPort?: Readonly<
    Record<keyof AgentTranscriptReadPort<unknown>, AgentActionHostPortBinding>
  >;
  environmentPort: Readonly<
    Record<keyof AgentEnvironmentPort<unknown>, AgentActionHostPortBinding>
  >;
}

export function defineAgentActionHost<const B extends AgentActionHostBinding>(
  binding: B,
): B {
  return binding;
}
