import { createHash } from 'crypto';
import {
  MAX_SHARED_AGENT_BYTES,
  serializedByteLength,
  serializeSharedAgentForHash,
  validateSharedAgentDocument,
  type SharedAgentDocument,
} from '@canopy/protocol/agents';

export interface ParsedSharedAgent {
  agent: SharedAgentDocument;
  contentHash: string;
}

export class AgentParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentParseError';
  }
}

export function hashSharedAgent(agent: SharedAgentDocument): string {
  return createHash('sha256')
    .update(serializeSharedAgentForHash(agent))
    .digest('hex');
}

export function parseSharedAgent(value: unknown): ParsedSharedAgent {
  const result = validateSharedAgentDocument(value);
  if (!result.ok) {
    throw new AgentParseError(result.error);
  }
  const agent = JSON.parse(
    serializeSharedAgentForHash(result.document),
  ) as SharedAgentDocument;
  if (serializedByteLength(agent) > MAX_SHARED_AGENT_BYTES) {
    throw new AgentParseError(
      `Shared Agent document exceeds ${String(MAX_SHARED_AGENT_BYTES)} bytes.`,
    );
  }
  return {
    agent,
    contentHash: hashSharedAgent(agent),
  };
}
