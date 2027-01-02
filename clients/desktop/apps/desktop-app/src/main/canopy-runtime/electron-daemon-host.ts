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
import { noteDaemonTakeover } from './daemon-takeovers';
import { createPrivateDirectoryMemory } from './private-directory-memory';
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
  CORE_RUNTIME_STOP_INSTRUCTION_DEFINITIONS,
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
  CORE_VAULT_COPILOT_CONNECTION_QUERY_DEFINITIONS,
  CORE_VAULT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_COPILOT_IMPORT_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_COPILOT_RECIPIENT_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_COPILOT_RECIPIENT_STREAM_DEFINITIONS,
  WORKER_AGENT_USAGE_LIMITS_QUERY_DEFINITIONS,
  BOT_GMAIL_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_USAGE_LOCK_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_USAGE_LIMITS_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_PROVIDER_FACTS_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_REPO_RULES_INSTRUCTIONS,
  CORE_WORKSPACE_REPO_RULES_QUERIES,
  CORE_PULL_REQUEST_PICKER_QUERY_DEFINITIONS,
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
const ELECTRON_DAEMON_AGENT_PROVIDER_QUERIES = {
  'worker.agent.provider.platform.get':
    WORKER_AGENT_PROVIDER_QUERY_DEFINITIONS[
      'worker.agent.provider.platform.get'
    ],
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
    Omit<
      typeof CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS,
      'core.workspace.localRepository.config.read'
    > &
    typeof ELECTRON_DAEMON_CATALOG_AND_AGENT_QUERIES &
    typeof ELECTRON_DAEMON_RUNTIME_READS_QUERIES &
    typeof CORE_WORKSPACE_REPO_RULES_QUERIES &
    typeof CORE_PULL_REQUEST_PICKER_QUERY_DEFINITIONS &
    typeof CORE_PULL_REQUEST_REFERENCE_PREVIEW_QUERY_DEFINITIONS &
    ElectronDaemonMemoryToolsDefinitions['queries'] &
    typeof ELECTRON_DAEMON_AGENT_PROVIDER_QUERIES &
    typeof BOT_GMAIL_QUERY_DEFINITIONS &
    typeof WORKER_AGENT_PROVIDER_USAGE_QUERY_DEFINITIONS &
    typeof WORKER_AGENT_USAGE_LIMITS_QUERY_DEFINITIONS &
    typeof CORE_VAULT_COPILOT_CONNECTION_QUERY_DEFINITIONS;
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
    typeof CORE_RUNTIME_STOP_INSTRUCTION_DEFINITIONS &
    typeof CORE_ACTIVITY_INSTRUCTION_DEFINITIONS &
    typeof CORE_CLONE_JOB_INSTRUCTION_DEFINITIONS &
    typeof LEDGER_E2E_INSTRUCTION_DEFINITIONS &
    typeof WORKER_AGENT_PROVIDER_USAGE_INSTRUCTION_DEFINITIONS &
    typeof WORKER_AGENT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS &
    typeof CORE_VAULT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS &
    typeof CORE_VAULT_COPILOT_IMPORT_INSTRUCTION_DEFINITIONS &
    typeof CORE_AGENT_COPILOT_RECIPIENT_INSTRUCTION_DEFINITIONS &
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
    typeof CORE_CLONE_JOB_STREAM_DEFINITIONS &
    typeof CORE_AGENT_COPILOT_RECIPIENT_STREAM_DEFINITIONS;
} = {
  queries: {
    ...ELECTRON_DAEMON_BASE_DEFINITIONS.queries,
    ...CORE_APPROVAL_RULES_QUERY_DEFINITIONS,
    ...CORE_HOOK_CONFIG_QUERY_DEFINITIONS,
    ...CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
    ...CORE_CONFIG_QUERY_DEFINITIONS,
    ...CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS,
    ...CORE_SEARCH_QUERY_DEFINITIONS,
    ...ELECTRON_DAEMON_CHAT_READ_QUERIES,
    ...CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS,
    ...CORE_ACTIVITY_QUERY_DEFINITIONS,
    ...CORE_CLONE_JOB_QUERY_DEFINITIONS,
    ...CORE_PANEL_LAYOUT_QUERY_DEFINITIONS,
    ...CORE_SCRIPT_ACTIONS_QUERY_DEFINITIONS,
    ...CORE_AGENT_SHARING_QUERY_DEFINITIONS,
    ...CORE_AGENT_DEFERRED_TOOLS_QUERY_DEFINITIONS,
    ...CORE_AGENT_PROCESS_PIDS_QUERY_DEFINITIONS,
    ...CORE_CLAUDE_TERMINAL_QUERY_DEFINITIONS,
    'core.workspace.localRepository.cloneDestination.probe':
      CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS[
        'core.workspace.localRepository.cloneDestination.probe'
      ],
    'core.workspace.localRepository.defaultDirectory.get':
      CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS[
        'core.workspace.localRepository.defaultDirectory.get'
      ],
    'core.workspace.localRepository.list':
      CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS[
        'core.workspace.localRepository.list'
      ],
    'core.workspace.localRepository.selection.resolve':
      CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS[
        'core.workspace.localRepository.selection.resolve'
      ],
    'core.workspace.import.check':
      CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS[
        'core.workspace.import.check'
      ],
    'core.workspace.startPage.resolve':
      CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS[
        'core.workspace.startPage.resolve'
      ],
    ...ELECTRON_DAEMON_CATALOG_AND_AGENT_QUERIES,
    ...ELECTRON_DAEMON_RUNTIME_READS_QUERIES,
    ...CORE_WORKSPACE_REPO_RULES_QUERIES,
    ...CORE_PULL_REQUEST_PICKER_QUERY_DEFINITIONS,
    ...CORE_PULL_REQUEST_REFERENCE_PREVIEW_QUERY_DEFINITIONS,
    ...ELECTRON_DAEMON_MEMORY_TOOLS_DEFINITIONS.queries,
    ...ELECTRON_DAEMON_AGENT_PROVIDER_QUERIES,
    ...BOT_GMAIL_QUERY_DEFINITIONS,
    ...WORKER_AGENT_PROVIDER_USAGE_QUERY_DEFINITIONS,
    ...WORKER_AGENT_USAGE_LIMITS_QUERY_DEFINITIONS,
    ...CORE_VAULT_COPILOT_CONNECTION_QUERY_DEFINITIONS,
  },
  instructions: {
    ...ELECTRON_DAEMON_BASE_DEFINITIONS.instructions,
    ...CORE_AGENT_SHARING_INSTRUCTION_DEFINITIONS,
    ...CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS,
    ...CORE_AGENT_DEFERRED_TOOLS_RELOAD_INSTRUCTION_DEFINITIONS,
    ...CORE_AGENT_DEFERRED_TOOLS_HOST_INSTRUCTION_DEFINITIONS,
    ...CORE_AGENT_PROCESS_PIDS_INSTRUCTION_DEFINITIONS,
    ...CORE_CLAUDE_TERMINAL_INSTRUCTION_DEFINITIONS,
    ...ELECTRON_DAEMON_CHAT_INSTRUCTIONS,
    ...ELECTRON_DAEMON_DELEGATION_CONTROL_INSTRUCTIONS,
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
    ...CORE_SEARCH_INSTRUCTION_DEFINITIONS,
    ...CORE_WORKSPACE_REPO_RULES_INSTRUCTIONS,
    ...CORE_PANEL_LAYOUT_INSTRUCTION_DEFINITIONS,
    ...CORE_SCRIPT_ACTIONS_INSTRUCTION_DEFINITIONS,
    ...CORE_RUNTIME_STOP_INSTRUCTION_DEFINITIONS,
    ...CORE_ACTIVITY_INSTRUCTION_DEFINITIONS,
    ...CORE_CLONE_JOB_INSTRUCTION_DEFINITIONS,
    ...LEDGER_E2E_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_PROVIDER_USAGE_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS,
    ...CORE_VAULT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS,
    ...CORE_VAULT_COPILOT_IMPORT_INSTRUCTION_DEFINITIONS,
    ...CORE_AGENT_COPILOT_RECIPIENT_INSTRUCTION_DEFINITIONS,
    ...BOT_GMAIL_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_USAGE_LOCK_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_USAGE_LIMITS_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_PROVIDER_FACTS_INSTRUCTION_DEFINITIONS,
  },
  streams: {
    ...ELECTRON_DAEMON_BASE_STREAMS,
    ...CORE_AGENT_SHARING_STREAM_DEFINITIONS,
    ...CORE_AGENT_DEFERRED_TOOLS_HOST_STREAM_DEFINITIONS,
    ...ELECTRON_DAEMON_MEMORY_TOOLS_DEFINITIONS.streams,
    ...ELECTRON_DAEMON_CHAT_EVENTS_STREAMS,
    ...CORE_SCRIPT_ACTIONS_STREAM_DEFINITIONS,
    ...CORE_ACTIVITY_STREAM_DEFINITIONS,
    ...CORE_CLONE_JOB_STREAM_DEFINITIONS,
    ...CORE_AGENT_COPILOT_RECIPIENT_STREAM_DEFINITIONS,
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
export type ClaimConnectOptions = CanopyConnectOptions &
  Omit<
    CanopyClientOptions<C['queries'], C['instructions'], C['streams']>,
    'connection' | 'ownerProof' | 'definitions'
  >;
type O = typeof ELECTRON_DAEMON_OWNER_DEFINITIONS;
export type OwnerConnectOptions = CanopyConnectOptions &
  Omit<
    CanopyClientOptions<O['queries'], O['instructions'], O['streams']>,
    'connection' | 'ownerProof'
  >;
export interface ElectronDaemonHostInputs {
  readonly dataRoot?: string;
  readonly runtimeMode?: CanopyRuntimeMode;
  readonly executable?: string;
  readonly ownedChildNativePath?: string;
  readonly windowsProcessPath?: string;
  readonly w5?: { readonly beforeSpawn?: CanopyDaemonBeforeSpawn };
  readonly migration?: {
    readonly peerIdentity: PeerIdentityServices;
    readonly expected: MigrationDaemonExpectation;
  };
}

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
const LOCKED_CHECK_REASONS: ReadonlySet<string> = new Set(
  ['EPERM', 'EBUSY', 'EACCES'].map((code) => `${CHECK_FAILED}${code}`),
);

const permissionCheckDetails = (
  result: Extract<PlatformPermissionResult, { readonly reason: string }>,
): CanopyLaunchDetails =>
  result.reason.startsWith(CHECK_FAILED)
    ? canopyLaunchDetails({ errno: result.reason.slice(CHECK_FAILED.length) })
    : result.cause
      ? { privacy: result.cause }
      : {};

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

export function selectOwnedChildNativePath(
  inputs: ElectronDaemonHostInputs = {},
): string | undefined {
  return (
    inputs.ownedChildNativePath ?? selectElectronOwnedChildAddon(app.isPackaged)
  );
}

function e2eCloudAccountEnvironment(): Readonly<Record<string, string>> {
  const fixture = process.env.CANOPY_E2E_DAEMON_CLOUD_ACCOUNT === '1';
  const codexFixture = process.env.CODEX_EXECUTABLE;
  return {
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
    ...(process.env.CANOPY_E2E_STARTUP_STREAM_REPAIR === '1'
      ? { CANOPY_E2E_STARTUP_STREAM_REPAIR: '1' }
      : {}),
    ...(fixture ? { CANOPY_E2E_DAEMON_CLOUD_ACCOUNT: '1' } : {}),
    ...(process.env.CANOPY_E2E_CLOUD_BASE_URL
      ? { CANOPY_E2E_CLOUD_BASE_URL: process.env.CANOPY_E2E_CLOUD_BASE_URL }
      : {}),
    ...(process.env.CANOPY_E2E_LOCAL_ONLY === '1'
      ? { CANOPY_E2E_LOCAL_ONLY: '1' }
      : {}),
    ...(process.env.CANOPY_E2E_ALLOW_TEMP_PROJECT_IMPORT === '1'
      ? { CANOPY_E2E_ALLOW_TEMP_PROJECT_IMPORT: '1' }
      : {}),
    ...(process.env.CANOPY_CLAUDE_DESKTOP_DATA_DIR
      ? {
          CANOPY_CLAUDE_DESKTOP_DATA_DIR:
            process.env.CANOPY_CLAUDE_DESKTOP_DATA_DIR,
        }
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
    ...(process.env.CANOPY_JIRA_API_BASE_URL
      ? {
          CANOPY_JIRA_API_BASE_URL: process.env.CANOPY_JIRA_API_BASE_URL,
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
    ...(process.env.CANOPY_E2E_CODEX_STATE_PATH && codexFixture
      ? { CODEX_EXECUTABLE: codexFixture }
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
  };
}

function claimRefused(error: unknown): boolean {
  const codes: readonly unknown[] = Object.values(
    CORE_RUNTIME_CLAIM_OWNER_CODES,
  );
  return (
    error instanceof CanopyClientError && codes.includes(error.payload.code)
  );
}

function reportDaemonListenerError(error: unknown): void {
  reportContainedFailure('core_client.listener', error);
}

let startDiagnostics:
  | ReturnType<typeof createDaemonStartDiagnostics>
  | undefined;

export function getDaemonStartDiagnostics():
  | ReturnType<typeof createDaemonStartDiagnostics>
  | undefined {
  const os = hostPlatformOperatingSystem();
  if (os !== 'linux' && os !== 'darwin' && os !== 'win32') return undefined;
  if (!startDiagnostics) {
    startDiagnostics = createDaemonStartDiagnostics({
      os,
      directory: app.getPath('logs'),
      appVersion: app.getVersion(),
      home: homedir(),
      warn: (facts): void =>
        logMainProcessWarn('Background-service start diagnostics', facts),
    });
    app.once('quit', disposeDaemonStartDiagnostics);
  }
  return startDiagnostics;
}

export function disposeDaemonStartDiagnostics(): void {
  startDiagnostics?.dispose();
}

export function runRoleOffMigrationProbe(): Promise<void> {
  if (hostPlatformOperatingSystem() !== 'darwin') return Promise.resolve();
  return probeRoleOffMigration({
    appVersion: app.getVersion(),
    probed: async (version) =>
      (await getDaemonStartDiagnostics()?.migrationProbed(version)) ?? false,
    recordProbed: async (version) => {
      await getDaemonStartDiagnostics()?.recordMigrationProbe(version);
    },
    report: async (found) => {
      logMainProcessInfo('Background service migration probe', found);
      return (
        (await getDaemonStartDiagnostics()?.migrationProbe(found)) ?? false
      );
    },
  });
}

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

export async function createElectronDaemonHost(
  inputs: ElectronDaemonHostComposition,
): Promise<{
  authorityId: string;
  canonicalDataRoot: string;
  launch: ReturnType<typeof createCanopyDaemonHostLaunch>;
  quitReads: {
    descriptor: { read(signal: AbortSignal): Promise<unknown> };
    supervisor: Pick<
      ReturnType<typeof createCanopyDaemonHostLaunch>['ports']['supervisor'],
      'inspectProcess'
    >;
  };
  connect: (options: ConnectOptions) => Promise<ElectronDaemonClient>;
  dispose: () => Promise<void>;
  owner: {
    isSpawnedDaemon(signal: AbortSignal): Promise<boolean>;
    hasSpawned(): boolean;
    connect(options: OwnerConnectOptions): Promise<ElectronDaemonOwnerClient>;
    readonly claim?: (
      signal: AbortSignal,
      send: (secret: string) => Promise<void>,
    ) => Promise<void>;
    readonly connectClaim?: (
      options: ClaimConnectOptions,
    ) => Promise<ElectronDaemonClaimClient>;
  };
}> {
  const os = hostPlatformOperatingSystem();
  logUserDefaultOwner();
  onInternalRootTrusteesAccepted(({ path, role, acceptance }) =>
    reportAcceptedForeignTrustees(path, role, acceptance),
  );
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
  noteSecurityPolicyLaunchHost({
    platform: os,
    executable,
    bundled:
      (app.isPackaged || __CANOPY_E2E__) && inputs.executable === undefined,
  });
  let loggedRefusal: string | undefined;
  const acceptedPathRole = (
    path: string,
    kind: 'file' | 'directory',
  ): AcceptedPathRole | undefined => {
    if (kind === 'file')
      return dirname(path) === runtimeDirectory ? 'runtime_file' : undefined;
    if (path === dataRoot) return 'data_root';
    return path === runtimeDirectory ? 'runtime' : undefined;
  };
  const privateDirectories =
    os === 'darwin' ? createPrivateDirectoryMemory() : undefined;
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
    if (privateDirectories && kind === 'directory') {
      const isPrivate = await privateDirectories.isPrivate(path, () =>
        platform.secureFiles.permissions({
          path,
          kind,
          action: 'verify',
          mode: 'owner-only',
          foreignTrustees: role ? 'accept' : 'refuse',
        }),
      );
      signal.throwIfAborted();
      if (isPrivate) return;
    }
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
  const ownerCredential = createDaemonOwnerCredential();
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
  const diagnostics = getDaemonStartDiagnostics();
  const migration = createElectronMigrationLaunch(
    ELECTRON_MIGRATION_ROLE.enabled && inputs.migration
      ? {
          enabled: true,
          children: ownedChildren,
          ...(diagnostics && {
            diagnose: (services): PlatformOwnedChildServices =>
              diagnostics.wrap(services),
          }),
          ...inputs.migration,
          deviceKey: deviceKeySource(),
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
          childEnvironment: (request): Readonly<Record<string, string>> => ({
            ...platform.supervision.childEnvironment(request),
            ...e2eCloudAccountEnvironment(),
          }),
        }
      : platform.supervision,
    ownedChildren: diagnostics
      ? diagnostics.wrap(ownedChildren)
      : ownedChildren,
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
    claim: createRecoverableCanopyStartupClaim(claimPort),
    ownerCredential,
    ...(ownerHandover && { ownerHandover }),
  });
  async function verifiedConnect<
    C extends { readonly signal: AbortSignal; close(): Promise<void> },
  >(signal: AbortSignal, open: () => Promise<C>): Promise<C> {
    const effectiveSignal = activeSignal(signal);
    await launch.verifyRuntime(effectiveSignal);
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
            if (claimRefused(error)) ownerCredential.discardCandidate();
            throw error;
          }
          ownerCredential.adoptCandidate({ pid: parsed.data.pid });
          noteDaemonTakeover();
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
