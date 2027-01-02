import { homedir } from 'node:os';
import type {
  McpServerFile,
  McpServersIndexFile,
} from '@canopy/execution-engine/types/mcp-servers';
import type {
  HarnessCompatibility,
  HarnessCompatibilityHarness,
} from '@canopy/protocol/plugins';
import {
  MCP_INSTALL_HARNESSES,
  isMcpInstallHarness,
  mcpHarnessInstallTargets,
  type InstallMcpServerForHarnessesRequest,
  type McpHarnessInstallState,
  type McpServerHarnessInstalls,
  type RetryMcpServerHarnessInstallRequest,
} from '@canopy/protocol/mcp-servers';
import { buildCopilotMcpServers } from '@canopy/core-runtime/node/agent/providers/copilot';
import { cursorMcpCapabilities } from '@canopy/core-runtime/node/agent/providers/cursor';
import {
  getBundledBinDir,
  getEnhancedEnv,
} from '@canopy/execution-engine/pipelines/config-paths';
import {
  createPortableMcpHarnessStagers,
  HARNESS_LABELS,
  refusedMcpHarness,
  stageMcpHarness,
  stagedMcpServer,
  type McpHarnessStager,
  type StagedMcpServer,
} from '@canopy/desktop-shared/node/mcp/harness-stagers';
import {
  MCP_HARNESS_STAGING_FACTS_VERSION,
  type CatalogMcpHarnessInstallParams,
  type CatalogMcpHarnessResyncParams,
  type CatalogMcpHarnessRetryParams,
  type CatalogMcpHarnessStageParams,
  type CatalogMcpHarnessStageResult,
  type McpHarnessStagingFacts,
} from '@canopy/protocol/canopy-core';
import type { ConfirmedSetUpHarnesses } from '../lib/confirm-set-up-harnesses';

export { stagedMcpServer, type McpHarnessStager, type StagedMcpServer };

export function mainMcpHarnessStagingFacts(): McpHarnessStagingFacts {
  const capabilities = cursorMcpCapabilities();
  return {
    version: MCP_HARNESS_STAGING_FACTS_VERSION,
    path:
      getEnhancedEnv({ includeCanopySecrets: false, environment: false })
        .PATH ?? '',
    bundledBinDir: getBundledBinDir(),
    cursor: {
      http: capabilities.http === true,
      sse: capabilities.sse === true,
    },
  };
}

function portable(
  harness: 'claude' | 'codex' | 'cursor' | 'opencode',
): McpHarnessStager {
  return (server) =>
    createPortableMcpHarnessStagers(mainMcpHarnessStagingFacts(), homedir())[
      harness
    ](server);
}

export const MCP_HARNESS_STAGERS: Record<
  HarnessCompatibilityHarness,
  McpHarnessStager
> = {
  claude: portable('claude'),
  codex: portable('codex'),
  cursor: portable('cursor'),
  copilot: ({ name, definition }) => {
    const servers = buildCopilotMcpServers({
      definitions: { [name]: definition },
      cwd: homedir(),
    });
    if (!Object.prototype.hasOwnProperty.call(servers, name))
      throw refusedMcpHarness(
        'copilot',
        'Copilot reserves this server name for a built-in server.',
      );
  },
  opencode: portable('opencode'),
};

export { McpHarnessInstallsNewerError } from '@canopy/core-runtime/node/catalog/harness-install-record-store';

export interface McpHarnessInstallRecords {
  list(): Promise<Record<string, McpServerHarnessInstalls>>;
  install(
    request: Omit<CatalogMcpHarnessInstallParams, '_meta'>,
  ): Promise<McpServerHarnessInstalls | null>;
  retry(
    request: Omit<CatalogMcpHarnessRetryParams, '_meta'>,
  ): Promise<McpServerHarnessInstalls>;
  resync(
    request: Omit<CatalogMcpHarnessResyncParams, '_meta'>,
  ): Promise<McpServerHarnessInstalls | null>;
  forget(serverId: string): Promise<boolean>;
}

export type { ConfirmedSetUpHarnesses };

export interface McpHarnessInstallDeps {
  readonly records: McpHarnessInstallRecords;
  readonly loadServer: (serverId: string) => Promise<McpServerFile | undefined>;
  readonly compatibility: (
    file: McpServerFile,
  ) => Promise<HarnessCompatibility | undefined>;
  readonly stagers: Record<HarnessCompatibilityHarness, McpHarnessStager>;
  readonly now: () => string;
  readonly confirmedSetUpHarnesses?: () => Promise<ConfirmedSetUpHarnesses>;
}

function stage(
  deps: McpHarnessInstallDeps,
  harness: HarnessCompatibilityHarness,
  server: StagedMcpServer,
): Promise<McpHarnessInstallState> {
  return stageMcpHarness(deps.stagers[harness], server, deps.now);
}

async function requireServer(
  deps: McpHarnessInstallDeps,
  serverId: string,
  configId: string,
  snapshot?: McpServerFile,
): Promise<{ file: McpServerFile; server: StagedMcpServer }> {
  const file = snapshot ?? (await deps.loadServer(serverId));
  if (file === undefined) throw new Error('This MCP server is not installed.');
  const server = stagedMcpServer(file, configId);
  if (server === undefined)
    throw new Error('This MCP server has no configuration to install.');
  return { file, server };
}

async function planInstall(
  deps: McpHarnessInstallDeps,
  request: InstallMcpServerForHarnessesRequest,
  admission: McpHarnessInstallAdmission | undefined,
): Promise<{
  server: StagedMcpServer;
  base: Omit<CatalogMcpHarnessInstallParams, '_meta' | 'states'>;
}> {
  const startedAt = deps.now();
  const { file, server } = await requireServer(
    deps,
    request.serverId,
    request.configId,
    admission?.file,
  );
  admission?.assertCurrent();
  const checked: ConfirmedSetUpHarnesses =
    (await deps.confirmedSetUpHarnesses?.()) ?? {
      confirmed: [],
      pending: [],
    };
  admission?.assertCurrent();
  const compatibility = await deps.compatibility(file);
  admission?.assertCurrent();
  const targets = mcpHarnessInstallTargets(
    [...request.harnesses, ...checked.confirmed].filter(isMcpInstallHarness),
    compatibility,
  );
  const pending = mcpHarnessInstallTargets(
    [...(request.pendingHarnesses ?? []), ...checked.pending].filter(
      isMcpInstallHarness,
    ),
    compatibility,
  ).filter((harness) => !targets.includes(harness));
  return {
    server,
    base: {
      serverId: request.serverId,
      configId: request.configId,
      ...(request.mode !== undefined ? { mode: request.mode } : {}),
      startedAt,
      targets,
      pending,
    },
  };
}

async function stageInMain(
  deps: McpHarnessInstallDeps,
  harnesses: readonly HarnessCompatibilityHarness[],
  server: StagedMcpServer,
  admission: McpHarnessInstallAdmission | undefined,
): Promise<
  Partial<Record<HarnessCompatibilityHarness, McpHarnessInstallState>>
> {
  const states: Partial<
    Record<HarnessCompatibilityHarness, McpHarnessInstallState>
  > = {};
  for (const harness of harnesses) {
    states[harness] = await stage(deps, harness, server);
    admission?.assertCurrent();
  }
  return states;
}

export async function installMcpServerForHarnesses(
  deps: McpHarnessInstallDeps,
  request: InstallMcpServerForHarnessesRequest,
  admission?: McpHarnessInstallAdmission,
): Promise<McpServerHarnessInstalls | null> {
  const { server, base } = await planInstall(deps, request, admission);
  const states = await stageInMain(deps, base.targets, server, admission);
  const record = await deps.records.install({ ...base, states });
  admission?.assertCurrent();
  return record;
}

export async function retryMcpServerHarnessInstall(
  deps: McpHarnessInstallDeps,
  request: RetryMcpServerHarnessInstallRequest,
): Promise<McpServerHarnessInstalls> {
  if (!isMcpInstallHarness(request.harness))
    throw new Error('Unknown harness.');
  const startedAt = deps.now();
  const existing = (await deps.records.list())[request.serverId];
  if (existing?.harnesses[request.harness] === undefined)
    throw new Error(
      `This server was not installed for ${HARNESS_LABELS[request.harness]}.`,
    );
  const { server } = await requireServer(
    deps,
    request.serverId,
    existing.configId,
  );
  const state = await stage(deps, request.harness, server);
  return deps.records.retry({
    serverId: request.serverId,
    harness: request.harness,
    configId: existing.configId,
    startedAt,
    state,
  });
}

export interface McpHarnessStagingOnCore {
  stage(
    request: Omit<CatalogMcpHarnessStageParams, '_meta'>,
  ): Promise<CatalogMcpHarnessStageResult>;
  commit(
    lease: string,
    assertCurrent?: () => void,
  ): Promise<McpServerHarnessInstalls | null>;
}

export interface McpHarnessInstallAdmission {
  readonly file: McpServerFile;
  readonly assertCurrent: () => void;
  readonly revalidate?: () => Promise<void>;
}

export async function installMcpServerForHarnessesOnCore(
  deps: McpHarnessInstallDeps,
  core: McpHarnessStagingOnCore,
  facts: () => McpHarnessStagingFacts,
  request: InstallMcpServerForHarnessesRequest,
  admission?: McpHarnessInstallAdmission,
): Promise<McpServerHarnessInstalls | null> {
  const { server, base } = await planInstall(deps, request, admission);
  const mainStates = await stageInMain(
    deps,
    base.targets.filter((harness) => harness === 'copilot'),
    server,
    admission,
  );
  const staged = await core.stage({
    kind: 'install',
    ...base,
    mainStates,
    facts: facts(),
  });
  admission?.assertCurrent();
  await admission?.revalidate?.();
  admission?.assertCurrent();
  const record = await core.commit(staged.lease, admission?.assertCurrent);
  admission?.assertCurrent();
  return record;
}

export async function retryMcpServerHarnessInstallOnCore(
  deps: McpHarnessInstallDeps,
  core: McpHarnessStagingOnCore,
  facts: () => McpHarnessStagingFacts,
  request: RetryMcpServerHarnessInstallRequest,
): Promise<McpServerHarnessInstalls> {
  if (!isMcpInstallHarness(request.harness))
    throw new Error('Unknown harness.');
  if (request.harness === 'copilot')
    return retryMcpServerHarnessInstall(deps, request);
  const startedAt = deps.now();
  const existing = (await deps.records.list())[request.serverId];
  if (existing?.harnesses[request.harness] === undefined)
    throw new Error(
      `This server was not installed for ${HARNESS_LABELS[request.harness]}.`,
    );
  const staged = await core.stage({
    kind: 'retry',
    serverId: request.serverId,
    configId: existing.configId,
    startedAt,
    targets: [request.harness],
    pending: [],
    mainStates: {},
    facts: facts(),
  });
  const record = await core.commit(staged.lease);
  if (record === null) throw new Error('This server was removed.');
  return record;
}

export async function resyncMcpServerHarnessInstalls(
  deps: McpHarnessInstallDeps,
  serverId: string,
): Promise<McpServerHarnessInstalls | undefined> {
  const startedAt = deps.now();
  const existing = (await deps.records.list())[serverId];
  if (existing === undefined) return undefined;
  const file = await deps.loadServer(serverId);
  const server =
    file === undefined ? undefined : stagedMcpServer(file, existing.configId);
  if (server === undefined) return undefined;
  const fresh: Partial<
    Record<HarnessCompatibilityHarness, McpHarnessInstallState>
  > = {};
  for (const harness of MCP_INSTALL_HARNESSES)
    if (existing.harnesses[harness] !== undefined)
      fresh[harness] = await stage(deps, harness, server);
  return (
    (await deps.records.resync({
      serverId,
      configId: existing.configId,
      startedAt,
      states: fresh,
    })) ?? undefined
  );
}

export function forgetMcpServerHarnessInstalls(
  records: McpHarnessInstallRecords,
  serverId: string,
): Promise<boolean> {
  return records.forget(serverId);
}

export function withMcpHarnessInstalls(
  index: McpServersIndexFile,
  records: Readonly<Record<string, McpServerHarnessInstalls>>,
): McpServersIndexFile {
  if (Object.keys(records).length === 0) return index;
  return {
    ...index,
    servers: index.servers.map((entry) => {
      const record = Object.prototype.hasOwnProperty.call(records, entry.id)
        ? records[entry.id]
        : undefined;
      if (
        record === undefined ||
        entry.scope === 'account' ||
        entry.accountConnection !== undefined ||
        !entry.configs.some((config) => config.id === record.configId)
      )
        return entry;
      return { ...entry, harnessInstalls: record };
    }),
  };
}
