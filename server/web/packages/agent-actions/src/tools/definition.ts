import type { AgentJson } from '../response';

export type AgentJsonSchema = { [key: string]: AgentJson };

export interface AgentActionToolDefinition<TKey extends string = string> {
  key: TKey;
  name: string;
  description: string;
  inputSchema: AgentJsonSchema;
}

export interface AgentActionToolResult {
  text: string;
  isError?: boolean;
  imageDataUrl?: string;
}

export function invalidAgentActionArguments(
  toolName: string,
  details?: readonly string[],
): AgentActionToolResult {
  return {
    text: [
      `Invalid arguments for ${toolName}.`,
      ...(details?.map((detail) => `- ${detail}`) ?? []),
    ].join('\n'),
    isError: true,
  };
}
