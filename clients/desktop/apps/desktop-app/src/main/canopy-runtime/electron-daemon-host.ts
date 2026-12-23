import { LEDGER_E2E_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core/core/ledger/e2e-operations';
import { prepareCanopySecureStorage } from '@canopy/desktop-shared/node/build-storage-startup';
import { resolveInheritedProviderHomes } from '@canopy/desktop-shared/node/cursor/inherited-roots';
import { onInternalRootTrusteesAccepted } from '@canopy/core-platform/build-storage-startup';
import { processUserDefaultOwner } from '@canopy/core-platform/default-owner';
import {
  ELECTRON_MIGRATION_ROLE,
  createElectronMigrationLaunch,
  probeRoleOffMigration,
} from './migration-channel';
import { noteSecurityPolicyLaunchHost } from './security-policy-block';
import {
  createMigrationDeviceKeySource,
  REMOTE_CONTROL_DEVICE_ID_RECORD,
} from '../remote-control/remote-access-store';
import { asksSpawnServerProof } from './spawn-seed-server-proof';
import { getDataDir } from '../lib/paths';
import { getSecretStoragePolicy } from '../lib/secure-storage-policy';
import { mkdir, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { selectElectronOwnedChildAddon } from '../w5-commit-log/confinement-addon';
import { createDaemonStartDiagnostics } from './daemon-start-diagnostics';
import {
  type AcceptedPathRole,
  reportAcceptedForeignTrustees,
} from './accepted-foreign-trustees';
import { app } from 'electron';
import { BRAND } from '@canopy/brand/current';
import {
  CanopyClientError,
  type CanopyClient,
  type CanopyClientOptions,
} from '@canopy/core-client';
import {
  canopyEndpointRepairRequiredError,
  canopyLaunchDetails,
  connectCanopyClient,
  type CanopyLaunchDetails,
  createCanopyDaemonHostLaunch,
  createDaemonOwnerCredential,
  createRecoverableCanopyStartupClaim,
  waitForCanopyFileLockRetry,
  type CanopyConnectOptions,
  type CanopyDaemonBeforeSpawn,
} from '@canopy/core-client/node';
import {
  createOwnedChildServices,
  deriveLocalAuthorityIdentity,
  createPlatformEndpointServices,
  hostLocalAuthorityObservation,
  hostPlatformOperatingSystem,
  hostPlatformServices,
  WINDOWS_PROCESS_FILE,
  windowsPrincipalObserver,
  type PeerIdentityServices,
} from '@canopy/core-platform';
import {
  REMOTE_CONTROL_DEVICE_ID_FILE,
  REMOTE_CONTROL_DEVICE_KEY_FILE,
  type MigrationDaemonExpectation,
} from '@canopy/core-runtime/node/vault';
import type {
  PlatformOwnedChildServices,
  PlatformPermissionResult,
} from '@canopy/core-runtime';
import {
  createCanopyStartupClaimPort,
  type CanopyStartupClaimPort,
} from '@canopy/core-transport/node';
import { reportStartupGuardRecovered } from './daemon-startup-guard-telemetry';
import {
  CanopyEndpointRepairRequiredError,
  recoverStaleCanopyDaemonEndpoint,
} from '@canopy/core-runtime/node';
import { resolveSecureDataDir } from '@canopy/core-runtime/node/secure-data-dir';
import { daemonName, type CanopyRuntimeMode } from '@canopy/protocol/brand';
import {
  CanopyRuntimeDescriptorSchema,
  CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS,
  CORE_CONFIG_QUERY_DEFINITIONS,
  CORE_HOOK_CONFIG_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_CONFIG_QUERY_DEFINITIONS,
  CORE_RUNTIME_CLAIM_OWNER_CODES,
  CORE_SEARCH_INSTRUCTION_DEFINITIONS,
  CORE_SEARCH_QUERY_DEFINITIONS,
  CORE_RUNTIME_OWNER_INSTRUCTIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS,
  CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS,
  CORE_ACTIVITY_INSTRUCTION_DEFINITIONS,
  CORE_ACTIVITY_QUERY_DEFINITIONS,
  CORE_ACTIVITY_STREAM_DEFINITIONS,
  CORE_CLONE_JOB_INSTRUCTION_DEFINITIONS,
  CORE_CLONE_JOB_QUERY_DEFINITIONS,
  CORE_CLONE_JOB_STREAM_DEFINITIONS,
  CORE_PANEL_LAYOUT_INSTRUCTION_DEFINITIONS,
  CORE_PANEL_LAYOUT_QUERY_DEFINITIONS,
  CORE_SCRIPT_ACTIONS_INSTRUCTION_DEFINITIONS,
  CORE_SCRIPT_ACTIONS_QUERY_DEFINITIONS,
  CORE_SCRIPT_ACTIONS_STREAM_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_REF_INSTRUCTION_DEFINITIONS,
  CORE_APPROVAL_RULES_INSTRUCTION_DEFINITIONS,
  CORE_APPROVAL_RULES_QUERY_DEFINITIONS,
  CORE_AGENT_SHARING_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_SHARING_QUERY_DEFINITIONS,
  CORE_AGENT_SHARING_STREAM_DEFINITIONS,
  CORE_AGENT_DEFERRED_TOOLS_QUERY_DEFINITIONS,
  CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_DEFERRED_TOOLS_RELOAD_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_DEFERRED_TOOLS_HOST_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_DEFERRED_TOOLS_HOST_STREAM_DEFINITIONS,
  CORE_AGENT_PROCESS_PIDS_QUERY_DEFINITIONS,
  CORE_CLAUDE_TERMINAL_QUERY_DEFINITIONS,
  CORE_AGENT_PROCESS_PIDS_INSTRUCTION_DEFINITIONS,
  CORE_CLAUDE_TERMINAL_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_PROVIDER_QUERY_DEFINITIONS,
  BOT_GMAIL_QUERY_DEFINITIONS,
  WORKER_AGENT_PROVIDER_USAGE_QUERY_DEFINITIONS,
  WORKER_AGENT_PROVIDER_USAGE_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_USAGE_LIMITS_QUERY_DEFINITIONS,
  BOT_GMAIL_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_USAGE_LOCK_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_USAGE_LIMITS_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_PROVIDER_FACTS_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_REPO_RULES_INSTRUCTIONS,
  CORE_WORKSPACE_REPO_RULES_QUERIES,
  CORE_PULL_REQUEST_REFERENCE_PREVIEW_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  getResolvedCanopyDataDir,
  getCanopyRuntimeMode,
} from '@canopy/desktop-shared/canopy-paths';
import {
  getBundledBinDir,
  getEnhancedEnv,
} from '@canopy/desktop-shared/pipelines/config-paths';
import { reportContainedFailure } from '../observability/contained-failure-reporter';
import type {
  ElectronDaemonOwnerClient,
  ELECTRON_DAEMON_OWNER_DEFINITIONS,
} from './electron-daemon-owner';
import {
  ELECTRON_DAEMON_BASE_DEFINITIONS,
  ELECTRON_DAEMON_BASE_STREAMS,
  ELECTRON_DAEMON_RUNTIME_READS_QUERIES,
  ELECTRON_DAEMON_CHAT_READ_QUERIES,
  ELECTRON_DAEMON_CHAT_INSTRUCTIONS,
  ELECTRON_DAEMON_CHAT_EVENTS_STREAMS,
  ELECTRON_DAEMON_CHAT_LIFECYCLE_INSTRUCTIONS,
  ELECTRON_DAEMON_CHAT_SCOPE_INSTRUCTIONS,
  ELECTRON_DAEMON_DELEGATION_CONTROL_INSTRUCTIONS,
  ELECTRON_DAEMON_MEMORY_TOOLS_DEFINITIONS,
  ELECTRON_DAEMON_MEMORY_CONSOLIDATION_RUN_INSTRUCTIONS,
  ELECTRON_DAEMON_CATALOG_AND_AGENT_QUERIES,
  ELECTRON_DAEMON_CATALOG_AND_PR_INSTRUCTIONS,
  type ElectronDaemonWorkspaceRepositoryAddInstructions,
  ELECTRON_DAEMON_WORKSPACE_REPOSITORY_ADD_INSTRUCTIONS,
  ELECTRON_DAEMON_WORKSPACE_PLUGINS_AND_SCRIPTS_INSTRUCTIONS,
  ELECTRON_DAEMON_WORKSPACE_SETTINGS_INSTRUCTIONS,
} from './electron-daemon-definitions/electron-daemon-lanes';

declare const __CANOPY_WINDOWS_PROCESS_SOURCE_PATH__: string | undefined;

type ElectronDaemonBaseStreams = typeof ELECTRON_DAEMON_BASE_STREAMS;
/**
 * Worker-plane agent provider platform support on core-daemon (CAN-9909).
 * Composed through a named type so the client's definition type stays serializable (TS7056).
 */
const ELECTRON_DAEMON_AGENT_PROVIDER_QUERIES = {
  'worker.agent.provider.platform.get':
    WORKER_AGENT_PROVIDER_QUERY_DEFINITIONS[
      'worker.agent.provider.platform.get'
    ],
  // The provider registry's list, from main's published facts (CAN-9909).
  'worker.agent.provider.list':
    WORKER_AGENT_PROVIDER_QUERY_DEFINITIONS['worker.agent.provider.list'],
};
type ElectronDaemonBaseDefinitions = typeof ELECTRON_DAEMON_BASE_DEFINITIONS;
type ElectronDaemonMemoryToolsDefinitions =
  typeof ELECTRON_DAEMON_MEMORY_TOOLS_DEFINITIONS;
export const ELECTRON_DAEMON_DEFINITIONS: {
  readonly queries: ElectronDaemonBaseDefinitions['queries'] &
    typeof CORE_APPROVAL_RULES_QUERY_DEFINITIONS &
    typeof CORE_HOOK_CONFIG_QUERY_DEFINITIONS &
    typeof CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS &
    typeof CORE_CONFIG_QUERY_DEFINITIONS &
    typeof CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS &
    typeof CORE_SEARCH_QUERY_DEFINITIONS &
    typeof ELECTRON_DAEMON_CHAT_READ_QUERIES &
    typeof CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS &
    typeof CORE_ACTIVITY_QUERY_DEFINITIONS &
    typeof CORE_CLONE_JOB_QUERY_DEFINITIONS &
    typeof CORE_PANEL_LAYOUT_QUERY_DEFINITIONS &
    typeof CORE_SCRIPT_ACTIONS_QUERY_DEFINITIONS &
    typeof CORE_AGENT_SHARING_QUERY_DEFINITIONS &
    typeof CORE_AGENT_DEFERRED_TOOLS_QUERY_DEFINITIONS &
    typeof CORE_AGENT_PROCESS_PIDS_QUERY_DEFINITIONS &
    typeof CORE_CLAUDE_TERMINAL_QUERY_DEFINITIONS &
    typeof CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS &
    typeof ELECTRON_DAEMON_CATALOG_AND_AGENT_QUERIES &
    typeof ELECTRON_DAEMON_RUNTIME_READS_QUERIES &
    typeof CORE_WORKSPACE_REPO_RULES_QUERIES &
    typeof CORE_PULL_REQUEST_REFERENCE_PREVIEW_QUERY_DEFINITIONS &
    ElectronDaemonMemoryToolsDefinitions['queries'] &
    typeof ELECTRON_DAEMON_AGENT_PROVIDER_QUERIES &
    typeof BOT_GMAIL_QUERY_DEFINITIONS &
    typeof WORKER_AGENT_PROVIDER_USAGE_QUERY_DEFINITIONS &
    typeof WORKER_AGENT_USAGE_LIMITS_QUERY_DEFINITIONS;
  readonly instructions: ElectronDaemonBaseDefinitions['instructions'] &
    typeof CORE_AGENT_SHARING_INSTRUCTION_DEFINITIONS &
    typeof CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS &
    typeof CORE_AGENT_DEFERRED_TOOLS_RELOAD_INSTRUCTION_DEFINITIONS &
    typeof CORE_AGENT_DEFERRED_TOOLS_HOST_INSTRUCTION_DEFINITIONS &
    typeof CORE_AGENT_PROCESS_PIDS_INSTRUCTION_DEFINITIONS &
    typeof CORE_CLAUDE_TERMINAL_INSTRUCTION_DEFINITIONS &
    typeof ELECTRON_DAEMON_CHAT_INSTRUCTIONS &
    typeof ELECTRON_DAEMON_DELEGATION_CONTROL_INSTRUCTIONS &
    typeof CORE_APPROVAL_RULES_INSTRUCTION_DEFINITIONS &
    typeof CORE_HOOK_CONFIG_INSTRUCTION_DEFINITIONS &
    typeof CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS &
    typeof CORE_CATALOG_MCP_SERVER_REF_INSTRUCTION_DEFINITIONS &
    typeof ELECTRON_DAEMON_WORKSPACE_SETTINGS_INSTRUCTIONS &
    ElectronDaemonWorkspaceRepositoryAddInstructions &
    typeof ELECTRON_DAEMON_WORKSPACE_PLUGINS_AND_SCRIPTS_INSTRUCTIONS &
    typeof ELECTRON_DAEMON_CATALOG_AND_PR_INSTRUCTIONS &
    ElectronDaemonMemoryToolsDefinitions['instructions'] &
    typeof ELECTRON_DAEMON_MEMORY_CONSOLIDATION_RUN_INSTRUCTIONS &
    typeof ELECTRON_DAEMON_CHAT_LIFECYCLE_INSTRUCTIONS &
    typeof ELECTRON_DAEMON_CHAT_SCOPE_INSTRUCTIONS &
    typeof CORE_SEARCH_INSTRUCTION_DEFINITIONS &
    typeof CORE_WORKSPACE_REPO_RULES_INSTRUCTIONS &
    typeof CORE_PANEL_LAYOUT_INSTRUCTION_DEFINITIONS &
    typeof CORE_SCRIPT_ACTIONS_INSTRUCTION_DEFINITIONS &
    typeof CORE_ACTIVITY_INSTRUCTION_DEFINITIONS &
    typeof CORE_CLONE_JOB_INSTRUCTION_DEFINITIONS &
    typeof LEDGER_E2E_INSTRUCTION_DEFINITIONS &
    typeof WORKER_AGENT_PROVIDER_USAGE_INSTRUCTION_DEFINITIONS &
    typeof WORKER_AGENT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS &
    typeof BOT_GMAIL_INSTRUCTION_DEFINITIONS &
    typeof WORKER_AGENT_USAGE_LOCK_INSTRUCTION_DEFINITIONS &
    typeof WORKER_AGENT_USAGE_LIMITS_INSTRUCTION_DEFINITIONS &
    typeof WORKER_AGENT_PROVIDER_FACTS_INSTRUCTION_DEFINITIONS;
  readonly streams: ElectronDaemonBaseStreams &
    typeof CORE_AGENT_SHARING_STREAM_DEFINITIONS &
    typeof CORE_AGENT_DEFERRED_TOOLS_HOST_STREAM_DEFINITIONS &
    ElectronDaemonMemoryToolsDefinitions['streams'] &
    typeof ELECTRON_DAEMON_CHAT_EVENTS_STREAMS &
    typeof CORE_SCRIPT_ACTIONS_STREAM_DEFINITIONS &
    typeof CORE_ACTIVITY_STREAM_DEFINITIONS &
    typeof CORE_CLONE_JOB_STREAM_DEFINITIONS;
} = {
  queries: {
    ...ELECTRON_DAEMON_BASE_DEFINITIONS.queries,
    // Approval rules list and default-mode resolution (CAN-3166).
    ...CORE_APPROVAL_RULES_QUERY_DEFINITIONS,
    ...CORE_HOOK_CONFIG_QUERY_DEFINITIONS,
    ...CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
    // CAN-3166: read-only `core.config.get` routed on macOS, Linux, and
    // Windows via daemon-config-read-route.ts; `CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS`
    // supports `daemon-preferences-route.ts` once CAN-8422 activates.
    ...CORE_CONFIG_QUERY_DEFINITIONS,
    ...CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS,
    // Chat search query served by the daemon chat host once CAN-7085 flips agent-host ownership (CAN-9913 7.9h).
    ...CORE_SEARCH_QUERY_DEFINITIONS,
    ...ELECTRON_DAEMON_CHAT_READ_QUERIES,
    // Read-only worktree activity entities (plans, scripts, hooks, workflows, summary) (CAN-9912).
    ...CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS,
    // Activity background-task queries and clone-job list on core-daemon (CAN-9912).
    ...CORE_ACTIVITY_QUERY_DEFINITIONS,
    ...CORE_CLONE_JOB_QUERY_DEFINITIONS,
    // Default panel layout templates and per-worktree layout mode reads (CAN-9905).
    ...CORE_PANEL_LAYOUT_QUERY_DEFINITIONS,
    // Script actions sole writer & scanner reads (CAN-9910).
    ...CORE_SCRIPT_ACTIONS_QUERY_DEFINITIONS,
    // Shared custom Agent queries on core-daemon (CAN-9909).
    ...CORE_AGENT_SHARING_QUERY_DEFINITIONS,
    // Deferred tools search query on core-daemon (CAN-9909).
    ...CORE_AGENT_DEFERRED_TOOLS_QUERY_DEFINITIONS,
    // Electron main's Claude CLI and Codex app-server PID records (CAN-9909).
    ...CORE_AGENT_PROCESS_PIDS_QUERY_DEFINITIONS,
    ...CORE_CLAUDE_TERMINAL_QUERY_DEFINITIONS,
    // Add-repository local reads (CAN-9912).
    ...CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS,
    ...ELECTRON_DAEMON_CATALOG_AND_AGENT_QUERIES,
    ...ELECTRON_DAEMON_RUNTIME_READS_QUERIES,
    // Repository rules reads, and the apply instruction that writes
    // workspace_repo_rules (CAN-9912).
    ...CORE_WORKSPACE_REPO_RULES_QUERIES,
    // GitHub reference previews (CAN-9912).
    ...CORE_PULL_REQUEST_REFERENCE_PREVIEW_QUERY_DEFINITIONS,
    ...ELECTRON_DAEMON_MEMORY_TOOLS_DEFINITIONS.queries,
    ...ELECTRON_DAEMON_AGENT_PROVIDER_QUERIES,
    // The provider usage snapshot behind provider-usage:load (CAN-9909).
    ...BOT_GMAIL_QUERY_DEFINITIONS,
    ...WORKER_AGENT_PROVIDER_USAGE_QUERY_DEFINITIONS,
    // The passive usage-limits snapshot behind provider-usage:limits-get (CAN-9909).
    ...WORKER_AGENT_USAGE_LIMITS_QUERY_DEFINITIONS,
  },
  instructions: {
    ...ELECTRON_DAEMON_BASE_DEFINITIONS.instructions,
    // Shared custom Agent mutations and host-request responses on core-daemon (CAN-9909).
    ...CORE_AGENT_SHARING_INSTRUCTION_DEFINITIONS,
    // Deferred tools load, reload controls and host-request responses on core-daemon (CAN-9909 / CAN-9908).
    ...CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS,
    ...CORE_AGENT_DEFERRED_TOOLS_RELOAD_INSTRUCTION_DEFINITIONS,
    ...CORE_AGENT_DEFERRED_TOOLS_HOST_INSTRUCTION_DEFINITIONS,
    // Electron main's PID record replaces (CAN-9909).
    ...CORE_AGENT_PROCESS_PIDS_INSTRUCTION_DEFINITIONS,
    ...CORE_CLAUDE_TERMINAL_INSTRUCTION_DEFINITIONS,
    ...ELECTRON_DAEMON_CHAT_INSTRUCTIONS,
    ...ELECTRON_DAEMON_DELEGATION_CONTROL_INSTRUCTIONS,
    // Approval rule mutations and per-chat mode transitions (CAN-3166).
    ...CORE_APPROVAL_RULES_INSTRUCTION_DEFINITIONS,
    ...CORE_HOOK_CONFIG_INSTRUCTION_DEFINITIONS,
    ...CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS,
    ...CORE_CATALOG_MCP_SERVER_REF_INSTRUCTION_DEFINITIONS,
    ...ELECTRON_DAEMON_WORKSPACE_SETTINGS_INSTRUCTIONS,
    ...ELECTRON_DAEMON_WORKSPACE_REPOSITORY_ADD_INSTRUCTIONS,
    ...ELECTRON_DAEMON_WORKSPACE_PLUGINS_AND_SCRIPTS_INSTRUCTIONS,
    ...ELECTRON_DAEMON_CATALOG_AND_PR_INSTRUCTIONS,
    ...ELECTRON_DAEMON_MEMORY_TOOLS_DEFINITIONS.instructions,
    ...ELECTRON_DAEMON_MEMORY_CONSOLIDATION_RUN_INSTRUCTIONS,
    ...ELECTRON_DAEMON_CHAT_LIFECYCLE_INSTRUCTIONS,
    ...ELECTRON_DAEMON_CHAT_SCOPE_INSTRUCTIONS,
    // The chat search index refresh and delete (CAN-9199 B1).
    ...CORE_SEARCH_INSTRUCTION_DEFINITIONS,
    ...CORE_WORKSPACE_REPO_RULES_INSTRUCTIONS,
    // Default panel layout templates and per-worktree layout mode writes (CAN-9905).
    ...CORE_PANEL_LAYOUT_INSTRUCTION_DEFINITIONS,
    // Script actions sole writer & scanner mutations and lifecycle (CAN-9910).
    ...CORE_SCRIPT_ACTIONS_INSTRUCTION_DEFINITIONS,
    // Activity output polling, background task stop, and clone-job controls (CAN-9912).
    ...CORE_ACTIVITY_INSTRUCTION_DEFINITIONS,
    ...CORE_CLONE_JOB_INSTRUCTION_DEFINITIONS,
    // The Ledger E2E seeder's hand-back (CAN-9905 LG-3b2); only an E2E
    // daemon serves it, and the protocol barrel does not carry it.
    ...LEDGER_E2E_INSTRUCTION_DEFINITIONS,
    // Main publishes the provider usage snapshot (CAN-9909).
    ...WORKER_AGENT_PROVIDER_USAGE_INSTRUCTION_DEFINITIONS,
    // Main runs Copilot connection attempts the daemon admits (CAN-9909).
    ...WORKER_AGENT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS,
    // Main publishes the passive usage-limits snapshot (CAN-9909).
    ...BOT_GMAIL_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_USAGE_LOCK_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_USAGE_LIMITS_INSTRUCTION_DEFINITIONS,
    // Main publishes the provider facts behind the provider list (CAN-9909).
    ...WORKER_AGENT_PROVIDER_FACTS_INSTRUCTION_DEFINITIONS,
  },
  streams: {
    ...ELECTRON_DAEMON_BASE_STREAMS,
    // Shared custom Agent reverse host-request stream on core-daemon (CAN-9909).
    ...CORE_AGENT_SHARING_STREAM_DEFINITIONS,
    // Deferred tools reverse host-request stream on core-daemon (CAN-9909).
    ...CORE_AGENT_DEFERRED_TOOLS_HOST_STREAM_DEFINITIONS,
    ...ELECTRON_DAEMON_MEMORY_TOOLS_DEFINITIONS.streams,
    ...ELECTRON_DAEMON_CHAT_EVENTS_STREAMS,
    // Script actions live change and add-discovery stream (CAN-9910).
    ...CORE_SCRIPT_ACTIONS_STREAM_DEFINITIONS,
    // Activity output polling and clone-job live event streams (CAN-9912).
    ...CORE_ACTIVITY_STREAM_DEFINITIONS,
    ...CORE_CLONE_JOB_STREAM_DEFINITIONS,
  },
};
type D = typeof ELECTRON_DAEMON_DEFINITIONS;
export type ElectronDaemonClient = CanopyClient<
  D['queries'],
  D['instructions'],
  D['streams']
>;
type ConnectOptions = CanopyConnectOptions &
  Omit<
    CanopyClientOptions<D['queries'], D['instructions'], D['streams']>,
    'connection'
  >;
/** An ordinary connection's calls for taking over a dead owner's daemon (CAN-6986). */
export const ELECTRON_DAEMON_CLAIM_DEFINITIONS = {
  queries: CORE_TRANSPORT_QUERY_DEFINITIONS,
  instructions: CORE_RUNTIME_OWNER_INSTRUCTIONS,
  streams: {},
};
type C = typeof ELECTRON_DAEMON_CLAIM_DEFINITIONS;
export type ElectronDaemonClaimClient = CanopyClient<
  C['queries'],
  C['instructions'],
  C['streams']
>;
/** The takeover connection's options (CAN-6986); it never carries a proof. */
export type ClaimConnectOptions = CanopyConnectOptions &
  Omit<
    CanopyClientOptions<C['queries'], C['instructions'], C['streams']>,
    'connection' | 'ownerProof' | 'definitions'
  >;
type O = typeof ELECTRON_DAEMON_OWNER_DEFINITIONS;
/** The owner session's connect options; the proof comes from this launch's credential. */
export type OwnerConnectOptions = CanopyConnectOptions &
  Omit<
    CanopyClientOptions<O['queries'], O['instructions'], O['streams']>,
    'connection' | 'ownerProof'
  >;
export interface ElectronDaemonHostInputs {
  /** Trusted main composition only; no renderer fields. */
  readonly dataRoot?: string;
  readonly runtimeMode?: CanopyRuntimeMode;
  readonly executable?: string;
  readonly ownedChildNativePath?: string;
  readonly windowsProcessPath?: string;
  readonly diagnosticsDirectory?: string;
  /**
   * The flip launch (CAN-5543): every spawn opens the W5 host, after
   * `beforeSpawn` off Windows; the launcher refuses one there until L7a.
   */
  readonly w5?: { readonly beforeSpawn?: CanopyDaemonBeforeSpawn };
  /**
   * Trusted composition only (CAN-9055): what a migration launch
   * authenticates the daemon by, from packagedDaemonMigration(); none means
   * no migration launch.
   */
  readonly migration?: {
    readonly peerIdentity: PeerIdentityServices;
    readonly expected: MigrationDaemonExpectation;
  };
}

/** Host composition: `migration` is required so a caller that drops it fails to compile. */
export type ElectronDaemonHostComposition = ElectronDaemonHostInputs & {
  readonly migration: ElectronDaemonHostInputs['migration'];
};
const unavailable = (
  message: string,
  details?: Readonly<Record<string, string | number>>,
): CanopyClientError =>
  new CanopyClientError({
    kind: 'failed_precondition',
    message,
    retry: { kind: 'never' },
    ...(details && Object.keys(details).length > 0 ? { details } : {}),
  });

const CHECK_FAILED = 'check failed: ';
/** Windows sharing violations a scanner or writer can hold briefly (CAN-7137). */
const LOCKED_CHECK_REASONS: ReadonlySet<string> = new Set(
  ['EPERM', 'EBUSY', 'EACCES'].map((code) => `${CHECK_FAILED}${code}`),
);

/**
 * The allowlisted errno a `check failed: <ERRNO>` reason names, or else the
 * closed cause; never the reason text, which can name a SID. A failed check
 * keeps its errno only, so its step stays the wrapper's (CAN-7137).
 */
const permissionCheckDetails = (
  result: Extract<PlatformPermissionResult, { readonly reason: string }>,
): CanopyLaunchDetails =>
  result.reason.startsWith(CHECK_FAILED)
    ? canopyLaunchDetails({ errno: result.reason.slice(CHECK_FAILED.length) })
    : result.cause
      ? { privacy: result.cause }
      : {};

/** Fixed install or build location only; empty when neither is defined. */
export function selectWindowsProcessPath(
  inputs: ElectronDaemonHostInputs,
): string {
  if (inputs.windowsProcessPath !== undefined) return inputs.windowsProcessPath;
  if (app.isPackaged)
    return join(process.resourcesPath, 'bin', WINDOWS_PROCESS_FILE);
  return typeof __CANOPY_WINDOWS_PROCESS_SOURCE_PATH__ === 'string'
    ? __CANOPY_WINDOWS_PROCESS_SOURCE_PATH__
    : '';
}

/** Fixed packaged or checkout-staged owned-child addon, selected strictly from `app.isPackaged`. */
export function selectOwnedChildNativePath(
  inputs: ElectronDaemonHostInputs = {},
): string | undefined {
  return (
    inputs.ownedChildNativePath ?? selectElectronOwnedChildAddon(app.isPackaged)
  );
}

function e2eCloudAccountEnvironment(
  os: string,
): Readonly<Record<string, string>> {
  const bus = process.env.DBUS_SESSION_BUS_ADDRESS;
  const fixture = process.env.CANOPY_E2E_DAEMON_CLOUD_ACCOUNT === '1';
  return {
    // The E2E Claude executable is a Node script. Keep the harness's Node
    // lookup, isolated macOS security stub and Linux HOME comparison intact.
    ...(process.env.CLAUDE_CODE_EXECUTABLE && {
      ...(process.env.PATH && { PATH: process.env.PATH }),
      ...(process.env.XDG_CONFIG_HOME && {
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      }),
      ...(process.env.CANOPY_E2E_ENV_PROBE_SESSION_HOME && {
        CANOPY_E2E_ENV_PROBE_SESSION_HOME:
          process.env.CANOPY_E2E_ENV_PROBE_SESSION_HOME,
      }),
    }),
    // CAN-9908 fix round 1 (I3): the daemon runs the startup stream repair;
    // its E2E build honours this opt-in (delegation-repair-host.ts).
    ...(process.env.CANOPY_E2E_STARTUP_STREAM_REPAIR === '1'
      ? { CANOPY_E2E_STARTUP_STREAM_REPAIR: '1' }
      : {}),
    ...(fixture ? { CANOPY_E2E_DAEMON_CLOUD_ACCOUNT: '1' } : {}),
    ...(process.env.CANOPY_E2E_CLOUD_BASE_URL
      ? { CANOPY_E2E_CLOUD_BASE_URL: process.env.CANOPY_E2E_CLOUD_BASE_URL }
      : {}),
    // CAN-9905: the daemon runs the feature flag evaluator, so E2E flag
    // overrides, the local LaunchDarkly fixture and the local-only and
    // self-host profile selectors reach it. Non-secret.
    ...(process.env.CANOPY_E2E_LOCAL_ONLY === '1'
      ? { CANOPY_E2E_LOCAL_ONLY: '1' }
      : {}),
    ...(process.env.CANOPY_E2E_SELF_HOST === '1'
      ? { CANOPY_E2E_SELF_HOST: '1' }
      : {}),
    ...(process.env.CANOPY_E2E_CLIENT_FEATURE_FLAGS
      ? {
          CANOPY_E2E_CLIENT_FEATURE_FLAGS:
            process.env.CANOPY_E2E_CLIENT_FEATURE_FLAGS,
        }
      : {}),
    ...(process.env.CANOPY_E2E_LABS_EXPERIMENTS
      ? { CANOPY_E2E_LABS_EXPERIMENTS: process.env.CANOPY_E2E_LABS_EXPERIMENTS }
      : {}),
    ...(process.env.CANOPY_E2E_LAUNCHDARKLY_BASE_URL
      ? {
          CANOPY_E2E_LAUNCHDARKLY_BASE_URL:
            process.env.CANOPY_E2E_LAUNCHDARKLY_BASE_URL,
        }
      : {}),
    ...(process.env.CANOPY_LINEAR_API_BASE_URL
      ? {
          CANOPY_LINEAR_API_BASE_URL: process.env.CANOPY_LINEAR_API_BASE_URL,
        }
      : {}),
    ...(process.env.CANOPY_MOCK_LLM_BASE_URL
      ? {
          CANOPY_MOCK_LLM_BASE_URL: process.env.CANOPY_MOCK_LLM_BASE_URL,
        }
      : {}),
    ...(process.env.CANOPY_MOCK_API_KEY
      ? {
          CANOPY_MOCK_API_KEY: process.env.CANOPY_MOCK_API_KEY,
        }
      : {}),
    ...(process.env.CANOPY_E2E_SCRIPT_ALIAS_HOME &&
    process.env.CANOPY_E2E_SCRIPT_ALIAS_HOME.length <= 4096 &&
    !Array.from(process.env.CANOPY_E2E_SCRIPT_ALIAS_HOME).some((ch) => {
      const code = ch.charCodeAt(0);
      return code <= 0x1f || code === 0x7f;
    })
      ? {
          CANOPY_E2E_SCRIPT_ALIAS_HOME:
            process.env.CANOPY_E2E_SCRIPT_ALIAS_HOME,
        }
      : {}),
    ...(fixture &&
    os === 'linux' &&
    bus &&
    bus.length <= 4096 &&
    /^unix:path=\/[a-zA-Z0-9_./%+-]+(?:,guid=[a-fA-F0-9]{32})?$/.test(bus)
      ? { DBUS_SESSION_BUS_ADDRESS: bus }
      : {}),
  };
}

/** CAN-6986: the daemon answered a takeover with a refusal, so it changed nothing. */
function claimRefused(error: unknown): boolean {
  const codes: readonly unknown[] = Object.values(
    CORE_RUNTIME_CLAIM_OWNER_CODES,
  );
  return (
    error instanceof CanopyClientError && codes.includes(error.payload.code)
  );
}

/** A desktop consumer of a daemon stream or lease eviction threw (CAN-7116). */
function reportDaemonListenerError(error: unknown): void {
  reportContainedFailure('core_client.listener', error);
}

let startDiagnostics:
  | ReturnType<typeof createDaemonStartDiagnostics>
  | undefined;

/**
 * Trusted main only, on macOS and Linux; also records handoff failures before
 * any spawn. Windows has no stderr capture (CAN-10181).
 */
export function getDaemonStartDiagnostics(
  directory?: string,
): ReturnType<typeof createDaemonStartDiagnostics> | undefined {
  const os = hostPlatformOperatingSystem();
  if (os !== 'linux' && os !== 'darwin') return undefined;
  if (!startDiagnostics) {
    startDiagnostics = createDaemonStartDiagnostics({
      os,
      directory: directory ?? app.getPath('logs'),
      appVersion: app.getVersion(),
      home: homedir(),
      warn: (facts): void =>
        logMainProcessWarn('Background-service start diagnostics', facts),
    });
    // Both before-quit and will-quit are cancellable.
    app.once('quit', disposeDaemonStartDiagnostics);
  }
  return startDiagnostics;
}

export function disposeDaemonStartDiagnostics(): void {
  startDiagnostics?.dispose();
}

/**
 * CAN-10397: on macOS, why a migration launch would be declined here, probed
 * with the role off once per app version, after startup goes
 * interaction-idle (startup-background-tasks.ts). Its once-per-version marker
 * sits beside the start diagnostics. Never throws.
 */
export function runRoleOffMigrationProbe(): Promise<void> {
  if (hostPlatformOperatingSystem() !== 'darwin') return Promise.resolve();
  return probeRoleOffMigration({
    appVersion: app.getVersion(),
    probed: async (version) =>
      (await getDaemonStartDiagnostics()?.migrationProbed(version)) ?? false,
    recordProbed: async (version) => {
      await getDaemonStartDiagnostics()?.recordMigrationProbe(version);
    },
    // Recorded only once background-service.log has the line (CAN-10397 R1).
    report: async (found) => {
      logMainProcessInfo('Background service migration probe', found);
      return (
        (await getDaemonStartDiagnostics()?.migrationProbe(found)) ?? false
      );
    },
  });
}

/** The key file and public record Remote Control's store uses (electron-remote-control.ts). */
function deviceKeySource(): ReturnType<typeof createMigrationDeviceKeySource> {
  const dataDir = getDataDir();
  return createMigrationDeviceKeySource({
    identityPath: join(dataDir, REMOTE_CONTROL_DEVICE_KEY_FILE),
    secretStorage: getSecretStoragePolicy(),
    deviceIdRecord: {
      enabled: REMOTE_CONTROL_DEVICE_ID_RECORD.enabled,
      path: join(dataDir, REMOTE_CONTROL_DEVICE_ID_FILE),
    },
  });
}

let userDefaultOwnerLogged = false;

/**
 * CAN-10357: main.log's record of the startup default-owner change, once per
 * launch. Content-free, so feedback bundles may copy it. Nothing to say on
 * client Windows, where the user already owns new files, or off Windows.
 */
function logUserDefaultOwner(): void {
  if (userDefaultOwnerLogged) return;
  userDefaultOwnerLogged = true;
  const outcome = processUserDefaultOwner();
  if (outcome?.state === 'set')
    logMainProcessInfo('Made the user the default owner of new files', {
      previous: outcome.previous,
    });
  else if (outcome?.state === 'failed')
    logMainProcessWarn(
      'Could not make the user the default owner of new files',
      {
        stage: outcome.stage,
        ...(outcome.win32 !== undefined && { win32: outcome.win32 }),
      },
    );
}

/** Uses the H1 shared launch policy and the staged opaque native ownership adapter. */
export async function createElectronDaemonHost(
  inputs: ElectronDaemonHostComposition,
): Promise<{
  authorityId: string;
  /** The realpath of the data root the daemon serves; revisions hash it. */
  canonicalDataRoot: string;
  launch: ReturnType<typeof createCanopyDaemonHostLaunch>;
  /** CAN-8315: revalidate publication after quit, without preparing a runtime. */
  quitReads: {
    descriptor: { read(signal: AbortSignal): Promise<unknown> };
    supervisor: Pick<
      ReturnType<typeof createCanopyDaemonHostLaunch>['ports']['supervisor'],
      'inspectProcess'
    >;
  };
  connect: (options: ConnectOptions) => Promise<ElectronDaemonClient>;
  /**
   * Aborts runtime preparation and waits for any in-flight `prepareRuntime`
   * call to settle so teardown never races a late directory creation.
   */
  dispose: () => Promise<void>;
  /** CAN-5771: the daemon owner credential and its checks. Trusted main only. */
  owner: {
    /** Whether the published daemon is the one this launch spawned last. */
    isSpawnedDaemon(signal: AbortSignal): Promise<boolean>;
    /** Whether this launch has spawned a daemon at all. */
    hasSpawned(): boolean;
    /** `connect` with `ownerProof` over this launch's credential. */
    connect(options: OwnerConnectOptions): Promise<ElectronDaemonOwnerClient>;
    /**
     * CAN-6986: takes over the published daemon from its dead owner. `send`
     * hands the daemon a fresh secret over an ordinary connection; once it
     * accepts, this launch owns that daemon. Throws `send`'s refusal. Absent
     * where this launch cannot take over: no identity of its own.
     */
    readonly claim?: (
      signal: AbortSignal,
      send: (secret: string) => Promise<void>,
    ) => Promise<void>;
    /** CAN-6986: an ordinary connection offering only the takeover; with `claim`. */
    readonly connectClaim?: (
      options: ClaimConnectOptions,
    ) => Promise<ElectronDaemonClaimClient>;
  };
}> {
  const os = hostPlatformOperatingSystem();
  logUserDefaultOwner();
  // Import-time startup checks hold their accepted nodes until this sink exists.
  onInternalRootTrusteesAccepted(({ path, role, acceptance }) =>
    reportAcceptedForeignTrustees(path, role, acceptance),
  );
  // One selection serves process inspection, authority principal, and owned child services.
  const windowsProcessPath =
    os === 'win32' ? selectWindowsProcessPath(inputs) : undefined;
  const ownedChildPath = selectOwnedChildNativePath(inputs);
  const platform = hostPlatformServices(createPlatformEndpointServices(os), {
    ...(windowsProcessPath !== undefined && { windowsProcessPath }),
    ...(ownedChildPath !== undefined && { ownedChildPath }),
  });
  const runtimeMode =
    inputs.runtimeMode ?? (app.isPackaged ? getCanopyRuntimeMode() : 'dev');
  const requestedRoot = resolve(
    inputs.dataRoot ?? getResolvedCanopyDataDir(runtimeMode).path,
  );
  if (inputs.dataRoot === undefined) await prepareCanopySecureStorage();
  await mkdir(requestedRoot, { recursive: true, mode: 0o700 });
  const { authorityId, canonicalDataRoot: dataRoot } =
    await deriveLocalAuthorityIdentity(
      { brandId: BRAND.id, dataRoot: requestedRoot },
      hostLocalAuthorityObservation(
        windowsProcessPath
          ? windowsPrincipalObserver(windowsProcessPath, ownedChildPath)
          : undefined,
      ),
    );
  const runtimeDirectory = platform.paths.runtimeDirectory({ dataRoot });
  const name = `${daemonName(BRAND)}${os === 'win32' ? '.exe' : ''}`;
  const executable =
    inputs.executable ??
    (app.isPackaged
      ? join(getBundledBinDir(), name)
      : resolve('dist/core-daemon', name));
  // Tells a security policy's launch block from other failures, and names
  // the daemon in Copy details for IT.
  noteSecurityPolicyLaunchHost({
    platform: os,
    executable,
    // The e2e build's staged daemon copy stands in for the bundled one.
    bundled:
      (app.isPackaged || __CANOPY_E2E__) && inputs.executable === undefined,
  });
  /** The last refusal logged, so each read before a latch adds no line. */
  let loggedRefusal: string | undefined;
  /** CAN-7915: only the data root, `runtime/` and its files admit other accounts. */
  const acceptedPathRole = (
    path: string,
    kind: 'file' | 'directory',
  ): AcceptedPathRole | undefined => {
    if (kind === 'file')
      return dirname(path) === runtimeDirectory ? 'runtime_file' : undefined;
    if (path === dataRoot) return 'data_root';
    return path === runtimeDirectory ? 'runtime' : undefined;
  };
  const hostDispose = new AbortController();
  const inFlightPrepares = new Set<Promise<void>>();
  const assertActive = (signal?: AbortSignal): void => {
    signal?.throwIfAborted();
    hostDispose.signal.throwIfAborted();
  };
  const activeSignal = (signal: AbortSignal): AbortSignal =>
    AbortSignal.any([signal, hostDispose.signal]);
  async function privatePath(
    path: string,
    kind: 'file' | 'directory',
    signal: AbortSignal,
    action: 'restrict' | 'verify' = kind === 'directory'
      ? 'restrict'
      : 'verify',
  ): Promise<void> {
    let details: CanopyLaunchDetails = {};
    const role = acceptedPathRole(path, kind);
    for (let attempt = 1; attempt <= 3; attempt++) {
      signal.throwIfAborted();
      const result = await platform.secureFiles.permissions({
        path,
        kind,
        action,
        mode: 'owner-only',
        foreignTrustees: role ? 'accept' : 'refuse',
      });
      signal.throwIfAborted();
      if (result.state === 'private') {
        if (role && result.accepted)
          reportAcceptedForeignTrustees(path, role, result.accepted);
        return;
      }
      if (kind === 'file' && result.reason === 'check failed: ENOENT')
        throw Object.assign(new Error('Core runtime file is absent.'), {
          code: 'ENOENT',
        });
      details = permissionCheckDetails(result);
      // A Windows file lock retries inside the same three attempts, on
      // core-client's shared private-file lock backoff.
      if (
        os === 'win32' &&
        kind === 'file' &&
        LOCKED_CHECK_REASONS.has(result.reason)
      ) {
        if (attempt < 3) await waitForCanopyFileLockRetry(attempt, signal);
        continue;
      }
      if (
        kind !== 'file' ||
        ![
          'path changed while opening',
          'path changed during permission check',
        ].includes(result.reason)
      )
        break;
    }
    signal.throwIfAborted();
    // Feedback bundles copy main.log: it gets the path and closed cause, never
    // the reason, which can name a SID (CAN-7917).
    const refusal = `${kind}\0${path}\0${details.privacy ?? ''}`;
    if (refusal !== loggedRefusal) {
      loggedRefusal = refusal;
      logMainProcessWarn('Core runtime permissions are not private', {
        path,
        kind,
        cause: details.privacy ?? 'unknown',
      });
    }
    throw unavailable('Core runtime permissions are not private.', details);
  }
  const prepareRuntime = async (signal: AbortSignal): Promise<void> => {
    const effectiveSignal = activeSignal(signal);
    assertActive(effectiveSignal);
    const pending = (async (): Promise<void> => {
      try {
        assertActive(effectiveSignal);
        await mkdir(dataRoot, { recursive: true, mode: 0o700 });
        assertActive(effectiveSignal);
        const canonicalDataRootPath = await realpath(dataRoot);
        assertActive(effectiveSignal);
        if (canonicalDataRootPath !== dataRoot)
          throw unavailable('Core data root is not canonical.');
        await privatePath(dataRoot, 'directory', effectiveSignal);
        assertActive(effectiveSignal);
        await mkdir(runtimeDirectory, { recursive: true, mode: 0o700 });
        assertActive(effectiveSignal);
        const canonicalRuntimePath = await realpath(runtimeDirectory);
        assertActive(effectiveSignal);
        if (canonicalRuntimePath !== runtimeDirectory)
          throw unavailable('Core runtime directory is not canonical.');
        await privatePath(runtimeDirectory, 'directory', effectiveSignal);
        assertActive(effectiveSignal);
        observeSecureStorageTrustees(effectiveSignal);
        await prepareEndpoint(effectiveSignal);
        assertActive(effectiveSignal);
      } catch (error) {
        assertActive(effectiveSignal);
        throw error;
      }
    })();
    inFlightPrepares.add(pending);
    try {
      await pending;
    } finally {
      inFlightPrepares.delete(pending);
    }
  };
  let secureStorageObserved = false;
  /**
   * Warn-only, once per launch: the daemon's vault checks `secure-storage/`
   * itself and has no local log. Never awaited and never refuses (CAN-7915).
   */
  const observeSecureStorageTrustees = (signal: AbortSignal): void => {
    if (os !== 'win32' || secureStorageObserved) return;
    if (signal.aborted || hostDispose.signal.aborted) return;
    secureStorageObserved = true;
    const path = resolveSecureDataDir({
      dataRoot,
      environment: process.env,
    }).path;
    void platform.secureFiles
      .permissions({
        path,
        kind: 'directory',
        mode: 'owner-only',
        action: 'verify',
        foreignTrustees: 'accept',
      })
      .then((result) => {
        if (
          !signal.aborted &&
          !hostDispose.signal.aborted &&
          result.state === 'private' &&
          result.accepted
        )
          reportAcceptedForeignTrustees(
            path,
            'secure_storage',
            result.accepted,
          );
      })
      .catch(() => undefined);
  };
  /** A long data root's socket alias, checked before every connect (CAN-5694). */
  const prepareEndpoint = async (signal: AbortSignal): Promise<void> => {
    assertActive(signal);
    if (platform.endpoints.semantics !== 'filesystem-socket') return;
    const endpoints = platform.endpoints;
    await endpoints
      .prepare(endpoints.address({ dataRoot, endpointName: 'core' }))
      .catch(() => {
        assertActive(signal);
        throw unavailable('Core endpoint alias is not private.');
      });
    assertActive(signal);
  };
  const address = platform.endpoints.address({
    dataRoot,
    endpointName: 'core',
  });
  // CAN-5771 D19: every spawn, Windows included, gets a fresh owner secret on
  // its private stdin pipe.
  const ownerCredential = createDaemonOwnerCredential();
  // CAN-6986: this process's identity goes with the owner secret, so a
  // reopened desktop can take over the daemon once this process is gone.
  // Windows sends it too; its daemon authorizes the takeover by pipe token.
  // Reused below by the startup claim port so macOS startup does not fork
  // redundant `/bin/ps` calls for this process's own immutable PID (CAN-9913).
  const ownerSelf = await platform.supervision.inspectProcess({
    pid: process.pid,
  });
  const ownerHandover =
    ownerSelf.state === 'running'
      ? {
          process: { pid: process.pid, startIdentity: ownerSelf.startIdentity },
        }
      : undefined;
  let claims: Promise<CanopyStartupClaimPort> | undefined;
  const claimPort = (): Promise<CanopyStartupClaimPort> => {
    claims ??= (async (): Promise<CanopyStartupClaimPort> => {
      const self =
        ownerSelf.state === 'running'
          ? ownerSelf
          : await platform.supervision.inspectProcess({
              pid: process.pid,
            });
      if (self.state !== 'running')
        throw unavailable('Core launcher process identity is unverifiable.');
      return createCanopyStartupClaimPort({
        dataRoot,
        owner: { pid: process.pid, startIdentity: self.startIdentity },
        inspectProcess: async (pid, signal) => {
          signal?.throwIfAborted();
          if (pid === process.pid)
            return { kind: 'alive', startIdentity: self.startIdentity };
          const state = await platform.supervision.inspectProcess({
            pid,
            signal,
          });
          return state.state === 'running'
            ? { kind: 'alive', startIdentity: state.startIdentity }
            : { kind: state.state === 'absent' ? 'dead' : 'unknown' };
        },
        onGuardRecovered: reportStartupGuardRecovered,
      });
    })();
    void claims.catch(() => {
      claims = undefined;
    });
    return claims;
  };
  const beforeSpawn = inputs.w5?.beforeSpawn;
  const ownedChildren = createOwnedChildServices({
    os,
    nativePath: ownedChildPath ?? '',
  });
  const diagnostics = getDaemonStartDiagnostics(inputs.diagnosticsDirectory);
  const migration = createElectronMigrationLaunch(
    ELECTRON_MIGRATION_ROLE.enabled && inputs.migration
      ? {
          enabled: true,
          children: ownedChildren,
          // CAN-9055 B3: its channel spawn is diagnosed as spawn is (CAN-10181).
          ...(diagnostics && {
            diagnose: (services): PlatformOwnedChildServices =>
              diagnostics.wrap(services),
          }),
          ...inputs.migration,
          deviceKey: deviceKeySource(),
          // CAN-9055: closed codes only, so a failed launch says which step.
          report: (outcome): void => {
            if (outcome.stage === 'done' || outcome.stage === 'declined')
              logMainProcessInfo(
                'Background service migration launch',
                outcome,
              );
            else
              logMainProcessWarn(
                'Background service migration launch',
                outcome,
              );
            // A kept launch's daemon names its side only on stderr: keep that
            // tail in background-service.log instead of dropping it at commit.
            if (outcome.stage !== 'done' && outcome.stage !== 'aborted')
              diagnostics?.migrationDeclined({
                stage: outcome.stage,
                ...('reason' in outcome && { reason: outcome.reason }),
              });
          },
        }
      : { enabled: false },
  );
  diagnostics?.endpoint({
    endpointSelection:
      address.kind === 'unix-socket' && address.alias ? 'alias' : 'direct',
    socketPathBytes: Buffer.byteLength(address.path),
    bindSiblingBytes: Buffer.byteLength(
      join(dirname(address.path), '.000000000000'),
    ),
  });
  // The core-client descriptor reader pins the runtime inode and validates
  // the file, endpoint and token reference. Reuse it for quit with a private
  // signal per read so no other caller can opt out of host cancellation.
  const quitReadSignals = new WeakSet<AbortSignal>();
  const verifyExistingRuntime = async (signal: AbortSignal): Promise<void> => {
    for (const path of [dataRoot, runtimeDirectory]) {
      signal.throwIfAborted();
      if ((await realpath(path)) !== path)
        throw unavailable('Core runtime path is not canonical.');
      await privatePath(path, 'directory', signal, 'verify');
    }
  };
  const launch = createCanopyDaemonHostLaunch({
    secureStorageLayout: 'nested-v1',
    ...(migration && { migration }),
    dataRoot,
    runtimeMode,
    executable,
    platform: os,
    supervision: __CANOPY_E2E__
      ? {
          ...platform.supervision,
          // The ordinary child filter deliberately strips product settings.
          // Only this test build may add these non-secret fixture inputs
          // after filtering; neither an upstream key nor the rest of env passes.
          childEnvironment: (request): Readonly<Record<string, string>> => ({
            ...platform.supervision.childEnvironment(request),
            ...e2eCloudAccountEnvironment(os),
          }),
        }
      : platform.supervision,
    ownedChildren: diagnostics
      ? diagnostics.wrap(ownedChildren)
      : ownedChildren,
    // CAN-9855: disposeElectronDaemonConnections stops a retained child at quit.
    retainStartingDaemon: true,
    ...(inputs.w5 && { w5Host: true }),
    ...(beforeSpawn && {
      beforeSpawn: {
        timeoutMs: beforeSpawn.timeoutMs,
        run: async (signal, protection): Promise<void> => {
          await protection.assertHeld();
          const claims = await claimPort();
          await recoverStaleCanopyDaemonEndpoint({
            dataRoot,
            claims,
            claimHandle: protection.claimHandle,
            recoveredEndpointBind: protection.recoveredEndpointBind,
            signal,
            platform: {
              ...platform,
              endpoints: createPlatformEndpointServices(os, {
                validateStartupClaim: async (claim): Promise<boolean> => {
                  signal.throwIfAborted();
                  const held = await claims.verify(claim);
                  signal.throwIfAborted();
                  return held;
                },
              }),
            },
          }).catch((error: unknown): never => {
            // The daemon's own exit-69 refusal, so the notice names the repair
            // command (CAN-7061); other failures stay generic.
            if (error instanceof CanopyEndpointRepairRequiredError)
              throw canopyEndpointRepairRequiredError();
            throw error;
          });
          await protection.assertHeld();
          await beforeSpawn.run(signal, protection);
        },
      },
    }),
    environmentSource: {
      ...getEnhancedEnv({
        includeCanopySecrets: false,
        environment: false,
      }),
    },
    // CAN-9909: the daemon reads exactly the provider folders main reads.
    providerHomes: resolveInheritedProviderHomes(),
    prepareRuntime: (signal) =>
      quitReadSignals.has(signal)
        ? verifyExistingRuntime(signal)
        : prepareRuntime(signal),
    expectedEndpoint: {
      kind: address.kind === 'unix-socket' ? 'socket' : 'pipe',
      path: address.path,
    },
    verifyPrivateFile: async (path, signal): Promise<void> => {
      if (quitReadSignals.has(signal)) return privatePath(path, 'file', signal);
      const effectiveSignal = activeSignal(signal);
      assertActive(effectiveSignal);
      await privatePath(path, 'file', effectiveSignal);
      assertActive(effectiveSignal);
    },
    // Windows too since CAN-10274: the token rides the owner stdin payload.
    claim: createRecoverableCanopyStartupClaim(claimPort),
    ownerCredential,
    ...(ownerHandover && { ownerHandover }),
  });
  /** Verifies the runtime around one connection; closes it when the second check fails. */
  async function verifiedConnect<
    C extends { readonly signal: AbortSignal; close(): Promise<void> },
  >(signal: AbortSignal, open: () => Promise<C>): Promise<C> {
    const effectiveSignal = activeSignal(signal);
    await launch.verifyRuntime(effectiveSignal);
    // A W5 recovery or host dispose that began meanwhile aborted the signal:
    // open nothing.
    assertActive(effectiveSignal);
    const client = await open();
    try {
      await launch.verifyRuntime(effectiveSignal);
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }
  return {
    authorityId,
    canonicalDataRoot: dataRoot,
    launch,
    quitReads: {
      descriptor: {
        read(signal): Promise<unknown> {
          const readSignal = AbortSignal.any([signal]);
          quitReadSignals.add(readSignal);
          return launch.ports.descriptor.read(readSignal);
        },
      },
      supervisor: {
        inspectProcess: (pid, signal) =>
          launch.ports.supervisor.inspectProcess(pid, signal),
      },
    },
    async dispose(): Promise<void> {
      if (!hostDispose.signal.aborted)
        hostDispose.abort(
          new CanopyClientError({
            kind: 'cancelled',
            message: 'Core daemon host is disposed.',
            retry: { kind: 'never' },
          }),
        );
      while (inFlightPrepares.size > 0) {
        await Promise.allSettled(Array.from(inFlightPrepares));
      }
    },
    connect(options): Promise<ElectronDaemonClient> {
      return verifiedConnect(
        options.signal ?? new AbortController().signal,
        () => {
          // CAN-5865, CAN-10604: asks on the route's own sealed-entry
          // condition, so the route never seeds a session without the proof.
          // Only a spawn-origin credential yields one; owner and claim
          // connects never ask.
          const serverIdentity = asksSpawnServerProof(os)
            ? ownerCredential.spawnServerIdentity(launch.dataRootHash)
            : undefined;
          return connectCanopyClient({
            onListenerError: reportDaemonListenerError,
            ...options,
            desktopPeerProof: ownerCredential.peerProof(launch.dataRootHash),
            ...(serverIdentity && { serverIdentity }),
          });
        },
      );
    },
    owner: {
      async isSpawnedDaemon(signal): Promise<boolean> {
        const spawned = ownerCredential.spawnedPid();
        if (spawned === null) return false;
        const parsed = CanopyRuntimeDescriptorSchema.safeParse(
          await launch.ports.descriptor.read(signal),
        );
        if (!parsed.success || parsed.data.pid !== spawned) return false;
        const observed = await platform.supervision.inspectProcess({
          pid: spawned,
          signal,
        });
        return (
          observed.state === 'running' &&
          observed.startIdentity === parsed.data.startIdentity
        );
      },
      hasSpawned(): boolean {
        return ownerCredential.spawnedPid() !== null;
      },
      // CAN-6986: Windows too; its daemon reads the claimant from the pipe
      // client's token, as POSIX reads the socket's kernel credentials.
      ...(ownerHandover && {
        async claim(signal, send): Promise<void> {
          const parsed = CanopyRuntimeDescriptorSchema.safeParse(
            await launch.ports.descriptor.read(signal),
          );
          if (!parsed.success)
            throw unavailable('The background service is not running.');
          try {
            await send(ownerCredential.candidate());
          } catch (error) {
            // A typed refusal means the daemon kept its owner; anything else
            // may have been accepted, so the candidate is kept for the retry.
            if (claimRefused(error)) ownerCredential.discardCandidate();
            throw error;
          }
          ownerCredential.adoptCandidate({ pid: parsed.data.pid });
        },
        connectClaim(options): Promise<ElectronDaemonClaimClient> {
          return verifiedConnect(
            options.signal ?? new AbortController().signal,
            () =>
              connectCanopyClient({
                onListenerError: reportDaemonListenerError,
                ...options,
                definitions: ELECTRON_DAEMON_CLAIM_DEFINITIONS,
              }),
          );
        },
      }),
      connect(options): Promise<ElectronDaemonOwnerClient> {
        return verifiedConnect(
          options.signal ?? new AbortController().signal,
          () =>
            connectCanopyClient({
              onListenerError: reportDaemonListenerError,
              ...options,
              ownerProof: (connectionId) =>
                ownerCredential.prove(connectionId, launch.dataRootHash),
            }),
        );
      },
    },
  };
}
