import type {
  HarnessCompatibility,
  HarnessCompatibilityHarness,
} from '../plugins/harness-compatibility';
import type { HarnessInstallMode } from '../plugins/harness-installs';

export const MCP_INSTALL_HARNESSES: readonly HarnessCompatibilityHarness[] = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'opencode',
];

export const MCP_SERVER_HARNESS_INSTALLS_VERSION = 1;

export const MCP_HARNESS_INSTALL_REASON_MAX_LENGTH = 300;

export type McpHarnessInstallState =
  | { readonly status: 'installed'; readonly updatedAt: string }
  | {
      readonly status: 'failed';
      readonly reason: string;
      readonly updatedAt: string;
    };

export interface McpServerHarnessInstalls {
  readonly version: number;
  readonly configId: string;
  readonly harnesses: Readonly<
    Partial<Record<HarnessCompatibilityHarness, McpHarnessInstallState>>
  >;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface InstallMcpServerForHarnessesRequest {
  readonly serverId: string;
  readonly configId: string;
  readonly harnesses: readonly HarnessCompatibilityHarness[];
  readonly pendingHarnesses?: readonly HarnessCompatibilityHarness[];
  readonly mode?: HarnessInstallMode;
}

export interface RetryMcpServerHarnessInstallRequest {
  readonly serverId: string;
  readonly harness: HarnessCompatibilityHarness;
}

export function isMcpInstallHarness(
  value: unknown,
): value is HarnessCompatibilityHarness {
  return MCP_INSTALL_HARNESSES.some((harness) => harness === value);
}

export function mcpServerLoadsOnHarness(
  compatibility: HarnessCompatibility | undefined,
  harness: HarnessCompatibilityHarness,
): boolean {
  const result = compatibility?.harnesses[harness];
  if (result === undefined) return true;
  switch (result.level) {
    case 'native':
    case 'full':
      return true;
    case 'partial':
      return !result.missing.includes('mcpServers');
    case 'unsupported':
      return false;
  }
}

export function mcpHarnessInstallTargets(
  setUp: readonly HarnessCompatibilityHarness[],
  compatibility: HarnessCompatibility | undefined,
): HarnessCompatibilityHarness[] {
  return MCP_INSTALL_HARNESSES.filter(
    (harness) =>
      setUp.includes(harness) &&
      mcpServerLoadsOnHarness(compatibility, harness),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function parseState(value: unknown): McpHarnessInstallState | undefined {
  if (!isRecord(value) || !isTimestamp(value.updatedAt)) return undefined;
  if (value.status === 'installed')
    return { status: 'installed', updatedAt: value.updatedAt };
  if (
    value.status === 'failed' &&
    typeof value.reason === 'string' &&
    value.reason.trim().length > 0
  )
    return {
      status: 'failed',
      reason: value.reason.slice(0, MCP_HARNESS_INSTALL_REASON_MAX_LENGTH),
      updatedAt: value.updatedAt,
    };
  return undefined;
}

export function parseMcpServerHarnessInstalls(
  value: unknown,
): McpServerHarnessInstalls | undefined {
  if (
    !isRecord(value) ||
    value.version !== MCP_SERVER_HARNESS_INSTALLS_VERSION ||
    typeof value.configId !== 'string' ||
    value.configId.length === 0 ||
    !isTimestamp(value.createdAt) ||
    !isTimestamp(value.updatedAt) ||
    !isRecord(value.harnesses)
  )
    return undefined;
  const harnesses: Partial<
    Record<HarnessCompatibilityHarness, McpHarnessInstallState>
  > = {};
  for (const harness of MCP_INSTALL_HARNESSES) {
    const state = parseState(value.harnesses[harness]);
    if (state !== undefined) harnesses[harness] = state;
  }
  return {
    version: MCP_SERVER_HARNESS_INSTALLS_VERSION,
    configId: value.configId,
    harnesses,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

export function mcpInstalledHarnesses(
  record: McpServerHarnessInstalls | undefined,
): HarnessCompatibilityHarness[] {
  return MCP_INSTALL_HARNESSES.filter(
    (harness) => record?.harnesses[harness]?.status === 'installed',
  );
}

export function mcpFailedHarnessInstalls(
  record: McpServerHarnessInstalls | undefined,
): { harness: HarnessCompatibilityHarness; reason: string }[] {
  return MCP_INSTALL_HARNESSES.flatMap((harness) => {
    const state = record?.harnesses[harness];
    return state?.status === 'failed'
      ? [{ harness, reason: state.reason }]
      : [];
  });
}
