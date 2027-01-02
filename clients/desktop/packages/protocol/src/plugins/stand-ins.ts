import type {
  HarnessCompatibility,
  HarnessCompatibilityHarness,
} from './harness-compatibility';

const HARNESSES: readonly HarnessCompatibilityHarness[] = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'opencode',
];

export const PLUGIN_STAND_IN_LINK_VERSION = 1;

export const PLUGIN_STAND_IN_NAME_MAX_LENGTH = 80;

const ENDPOINT_MAX_LENGTH = 2048;

const KEY_MAX_LENGTH = 200;

export const CHATGPT_APP_ONLY = 'ChatGPT app only.';

export interface PluginStandInCandidate {
  readonly endpoint: string;
  readonly name: string;
  readonly curatedKey?: string;
}

export interface PluginStandInLink {
  readonly version: number;
  readonly candidate: PluginStandInCandidate;
  readonly harnesses: readonly HarnessCompatibilityHarness[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ItemHarnessStandIn {
  readonly name: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function shortText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : undefined;
}

export function standInEndpoint(value: unknown): string | undefined {
  const text = shortText(value, ENDPOINT_MAX_LENGTH);
  if (text === undefined) return undefined;
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' || url.hostname === '') return undefined;
    if (url.username !== '' || url.password !== '') return undefined;
    return text;
  } catch {
    return undefined;
  }
}

export function standInEndpointHost(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    return url.hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

export function parsePluginStandInCandidate(
  value: unknown,
): PluginStandInCandidate | undefined {
  if (!isRecord(value)) return undefined;
  const endpoint = standInEndpoint(value.endpoint);
  const name = shortText(value.name, PLUGIN_STAND_IN_NAME_MAX_LENGTH);
  if (endpoint === undefined || name === undefined) return undefined;
  const curatedKey = shortText(value.curatedKey, KEY_MAX_LENGTH);
  return {
    endpoint,
    name,
    ...(curatedKey !== undefined ? { curatedKey } : {}),
  };
}

export function parsePluginStandInLink(
  value: unknown,
): PluginStandInLink | undefined {
  if (
    !isRecord(value) ||
    value.version !== PLUGIN_STAND_IN_LINK_VERSION ||
    !isTimestamp(value.createdAt) ||
    !isTimestamp(value.updatedAt) ||
    !Array.isArray(value.harnesses)
  )
    return undefined;
  const candidate = parsePluginStandInCandidate(value.candidate);
  if (candidate === undefined) return undefined;
  const listed: readonly unknown[] = value.harnesses;
  return {
    version: PLUGIN_STAND_IN_LINK_VERSION,
    candidate,
    harnesses: HARNESSES.filter((harness) => listed.includes(harness)),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

export function parseItemHarnessStandIn(
  value: unknown,
): ItemHarnessStandIn | undefined {
  if (!isRecord(value)) return undefined;
  const name = shortText(value.name, PLUGIN_STAND_IN_NAME_MAX_LENGTH);
  return name === undefined ? undefined : { name };
}

export function chatGptAppMissingHarnesses(
  compatibility: HarnessCompatibility | undefined,
): HarnessCompatibilityHarness[] {
  return HARNESSES.filter((harness) => {
    const result = compatibility?.harnesses[harness];
    if (result === undefined) return false;
    if (result.level === 'unsupported') return result.reason === 'app_only';
    return result.level === 'partial' && result.missing.includes('apps');
  });
}

function harnessName(harness: HarnessCompatibilityHarness): string {
  switch (harness) {
    case 'claude':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'cursor':
      return 'Cursor';
    case 'copilot':
      return 'Copilot';
    case 'opencode':
      return 'OpenCode';
  }
}

export function standInSentence(
  name: string,
  harness: HarnessCompatibilityHarness,
): string {
  return `Uses the ${name} MCP server in ${harnessName(harness)}.`;
}
