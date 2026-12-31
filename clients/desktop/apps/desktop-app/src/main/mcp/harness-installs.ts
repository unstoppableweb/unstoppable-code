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

// ---------------------------------------------------------------------------
// One Add for every harness (CAN-6815, behind the `customize-discovery` Labs
// experiment; the renderer only calls this while it is on).
//
// Canopy keeps one standalone server and one sign-in per configuration, and
// each harness's adapter builds its own MCP table from that install when a
// session starts. Installing for a harness stages the server through that
// harness's own adapter, exactly as a session would hand it over, and records
// whether the harness accepted it. The record lives in its own file: the
// index, the server file, its ids and its sign-in are never rewritten, and
// older app versions keep using the install as before.
//
// The desktop stage/commit path runs only Copilot in main. The existing IPC
// handlers still stage all targets here through the shared adapters.
//
// Staging never reads or copies a credential: it hands each adapter the
// server's URL or command alone, without headers or tokens.
// ---------------------------------------------------------------------------

export { stagedMcpServer, type McpHarnessStager, type StagedMcpServer };

/**
 * Non-secret host facts for Cursor and OpenCode include the login-shell
 * PATH without secrets or environment overlays, the bundled binary directory
 * and the transports the last Cursor session advertised.
 */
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

/** The adapters every harness session uses for standalone servers. */
export const MCP_HARNESS_STAGERS: Record<
  HarnessCompatibilityHarness,
  McpHarnessStager
> = {
  claude: portable('claude'),
  codex: portable('codex'),
  cursor: portable('cursor'),
  // Copilot stays in main (CAN-9911 T14): its builder needs main's runtime.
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

// ---------------------------------------------------------------------------
// Records: `mcp-servers/harness-installs.json`. The core is its one writer
// (CAN-3166 S14); main reaches it through `McpHarnessInstallRecords`, the
// daemon operations that fail closed when the service is unavailable.
// ---------------------------------------------------------------------------

/** The core's own class, so a newer-file refusal is one type on every host. */
export { McpHarnessInstallsNewerError } from '@canopy/core-runtime/node/catalog/harness-install-record-store';

/** The record writer: reads the file and commits what main staged. */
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

// ---------------------------------------------------------------------------
// Main plans the install. The daemon owns the record for both staging paths.
// ---------------------------------------------------------------------------

export type { ConfirmedSetUpHarnesses };

export interface McpHarnessInstallDeps {
  readonly records: McpHarnessInstallRecords;
  readonly loadServer: (serverId: string) => Promise<McpServerFile | undefined>;
  readonly compatibility: (
    file: McpServerFile,
  ) => Promise<HarnessCompatibility | undefined>;
  readonly stagers: Record<HarnessCompatibilityHarness, McpHarnessStager>;
  readonly now: () => string;
  /**
   * Harnesses this process checks on its own. Confirmed ones join the
   * renderer's list, and ones whose check did not answer join its pending
   * list, so a harness whose renderer probe is still pending at Add is never
   * left out.
   */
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

/**
 * Resolve setup and compatibility once for both staging paths. Preserve
 * the start time across every await so a concurrent removal wins.
 */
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

/** Stages each harness in turn in this process, re-checking after each. */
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

/**
 * Stages a saved server for each set-up harness that can load it, one at a
 * time, then has the core commit the record. A harness that refuses it keeps
 * its reason; the others stay installed. No harness to install for writes
 * nothing. A removal after this started discards it.
 */
export async function installMcpServerForHarnesses(
  deps: McpHarnessInstallDeps,
  request: InstallMcpServerForHarnessesRequest,
  admission?: McpHarnessInstallAdmission,
): Promise<McpServerHarnessInstalls | null> {
  const { server, base } = await planInstall(deps, request, admission);
  // The core drops what a catch-up's record already lists; staging is a
  // check with no effect, so every target is staged.
  const states = await stageInMain(deps, base.targets, server, admission);
  const record = await deps.records.install({ ...base, states });
  admission?.assertCurrent();
  return record;
}

/** Stages one harness of an earlier install again and has the core record it. */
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

/**
 * The daemon binds a single-use lease to the server file it staged.
 * Neither call falls back to local staging or record writes.
 */
export interface McpHarnessStagingOnCore {
  stage(
    request: Omit<CatalogMcpHarnessStageParams, '_meta'>,
  ): Promise<CatalogMcpHarnessStageResult>;
  commit(
    lease: string,
    assertCurrent?: () => void,
  ): Promise<McpServerHarnessInstalls | null>;
}

/** A keyed Add stays bound to its original account and saved configuration. */
export interface McpHarnessInstallAdmission {
  readonly file: McpServerFile;
  readonly assertCurrent: () => void;
  /** Re-reads the server file and checks its save receipt again. */
  readonly revalidate?: () => Promise<void>;
}

/**
 * Main stages Copilot and delegates the other targets to the daemon.
 * For a keyed Add, check the original account before and after the receipt
 * reread. A failed check after publication cannot undo the commit.
 */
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

/** Retry one installed target. Copilot still needs the main process. */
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

/**
 * After the user saves a server (CAN-6817): stages every harness its record
 * lists with the saved definition, so each harness's adapter is checked
 * against what its sessions now get. A harness changed while this ran keeps
 * that newer state; a server or configuration that is gone keeps its record
 * as it is. Resolves the record written, or `undefined` when there was
 * nothing to sync.
 */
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

/**
 * Removing a server removes it from every harness it was installed for, and
 * its record with it (CAN-6817): checks still running discard their results,
 * and a removal the disk refuses is retried; until it lands every read leaves
 * the record out. Resolves whether it is off the disk.
 */
export function forgetMcpServerHarnessInstalls(
  records: McpHarnessInstallRecords,
  serverId: string,
): Promise<boolean> {
  return records.forget(serverId);
}

/**
 * Adds each device row's record to the index it serves. A record whose
 * configuration is gone, or whose server is not on this device, is left out.
 */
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
