import { createHash } from 'crypto';
import {
  MAX_SHARED_AGENT_BYTES,
  serializedByteLength,
  serializeSharedAgentForHash,
  validateSharedAgentDocument,
  type SharedAgentDocument,
} from '@canopy/protocol/agents';
import {
  SHARED_AGENT_READER_VERSION,
  SHARED_AGENT_READER_VERSION_HEADER,
} from '@canopy/protocol/canopy-core';
import {
  getShareablePluginRefKey,
  normalizePinnedShareablePluginRef,
  normalizeShareablePluginRef,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';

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
  const { document } = result;
  let plugins: SharedAgentDocument['plugins'];
  try {
    plugins = document.plugins.map((ref) =>
      normalizePinnedShareablePluginRef(ref),
    );
  } catch {
    throw new AgentParseError(
      'Agent plugins must all be shareable plugin refs.',
    );
  }
  const agent: SharedAgentDocument = {
    version: document.version,
    id: document.id,
    name: document.name.trim(),
    baseModel: document.baseModel,
    instructions: document.instructions,
    plugins,
  };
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

export function agentReaderVersion(request: Request): number {
  const value = request.headers.get(SHARED_AGENT_READER_VERSION_HEADER);
  if (value === null || !/^[1-9][0-9]{0,8}$/.test(value)) return 1;
  return Math.min(Number(value), SHARED_AGENT_READER_VERSION);
}

export function servedAgentDocument(
  agent: SharedAgentDocument,
  readerVersion: number,
): SharedAgentDocument {
  if (readerVersion >= SHARED_AGENT_READER_VERSION) return agent;
  if (!agent.plugins.some((ref) => 'revision' in ref)) return agent;
  return { ...agent, plugins: agent.plugins.map(unpinned) };
}

export function pluginPinsKey(stored: unknown): string {
  const plugins: unknown =
    typeof stored === 'object' && stored !== null && 'plugins' in stored
      ? stored.plugins
      : undefined;
  if (!Array.isArray(plugins)) return '';
  const pins: string[] = [];
  for (const ref of plugins) {
    try {
      const pinned = normalizePinnedShareablePluginRef(ref);
      if (
        (pinned.type === 'plugin' || pinned.type === 'claude_plugin') &&
        pinned.revision !== undefined
      )
        pins.push(`${getShareablePluginRefKey(pinned)}@${pinned.revision}`);
    } catch {}
  }
  return pins.sort().join('\n');
}

function unpinned(ref: ShareablePluginRef): ShareablePluginRef {
  return 'revision' in ref ? normalizeShareablePluginRef(ref) : ref;
}
