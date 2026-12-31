import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import type {
  STORAGE_OWNERSHIP,
  StorageOwnershipRow,
  StorageWriterPrincipal,
} from '@canopy/core-runtime/storage';
import {
  registeredCanopyDataRootResolver,
  registeredCanopySecureRootResolver,
} from './canopy-data-root-registration';

type OwnershipRow = (typeof STORAGE_OWNERSHIP)[number];

export type AdmittedStorageNamespace = Extract<
  OwnershipRow,
  { readonly admittedWriters: readonly string[] }
>['id'];

export interface AdmittedWriterTarget {
  readonly namespace: AdmittedStorageNamespace;
  readonly writer: StorageWriterPrincipal;
  readonly module: string;
  readonly ownership?: readonly StorageOwnershipRow[];
}

export const OWNERSHIP_OVERRIDE_NAMESPACE = 'pipeline_definitions';

const DATA_ROOT_FILES: ReadonlyMap<string, AdmittedStorageNamespace> = new Map([
  ['.app-advisor-home-migration-state', 'app_managed_home_migration_state'],
  ['.pipeline-editor-home-migration-state', 'app_managed_home_migration_state'],
  ['account-proxy-chat-pins.json', 'account_proxy_chat_pins'],
  ['agent-models.json', 'agent_models'],
  ['app-advisor-watchers.json', 'app_advisor_watchers'],
  ['automations.json', 'automations'],
  ['app-advisor-watchers-canonical.json', 'app_advisor_watchers_canonical'],
  ['claude-process-pids.json', 'claude_process_pids'],
  ['codex-app-server-pids.json', 'codex_app_server_pids'],
  ['cowork-migration.json', 'cowork_migration_map'],
  ['cowork-migration.last-good.json', 'cowork_migration_map'],
  ['data-dir-adopted.json', 'data_dir_adoption_marker'],
  ['external-project-imports.json', 'external_project_imports'],
  ['foreign-activity-ledger.json', 'foreign_activity_ledger'],
  ['github-refresh-ledger.json', 'github_refresh_ledger'],
  ['invocable-inventory-cache.json', 'invocable_inventory_cache'],
  ['notification-campaigns.json', 'served_campaign_config'],
  ['space-notification-policy', 'space_notification_policy'],
  ['preferences.json', 'preferences'],
  ['preferences.json.usage-data-denied.json', 'preferences'],
  ['preferences.last-good.json', 'preferences'],
  ['preferences.generation.json', 'preferences'],
  ['preference-outbox.json', 'preference_outbox'],
  ['panel-layout-mode-outbox.json', 'panel_layout_mode_outbox'],
  ['client-preferences.json', 'client_preferences'],
  ['client-preferences.last-good.json', 'client_preferences'],
  ['client-preferences.generation.json', 'client_preferences'],
  ['migrations.json', 'startup_migrations'],
  ['migrations.last-good.json', 'startup_migrations'],
  ['org-shared-multi-repo-creations', 'org_shared_multi_repo_creations'],
  ['personal-organization-upgrade.json', 'personal_organization_upgrade'],
  ['pipeline-plugin-preferences.json', 'pipeline_plugin_preferences'],
  ['pipeline-local-metadata.json', 'pipeline_local_metadata'],
  ['pipeline-package-dismissals.json', 'pipeline_package_dismissals'],
  ['pipeline-package-installs.json', 'pipeline_package_installs'],
  ['plugins-cache.json', 'plugins_cache'],
  ['plugin-cache-index.json', 'plugin_cache_index'],
  ['script-aliases.json', 'personal_script_aliases'],
  ['shared-run-comments.json', 'shared_run_comments'],
  ['usage-limited-chats.json', 'usage_limited_chats'],
  [
    'usage-limited-chats.json.authentication-grants.json',
    'usage_limit_resume_authorizations',
  ],
  [
    'usage-limited-chats.json.authentication-resume-claims.json',
    'usage_limit_resume_authorizations',
  ],
  ['resume-queue.json', 'resume_queue'],
  ['turn-feedback-outbox.json', 'turn_feedback_outbox'],
  ['worktree-data-purges.json', 'worktree_data_purges'],
]);

function isPluginCachePath(target: string, dataRoot: string | null): boolean {
  const parts = (
    dataRoot === null ? fold(target) : relative(fold(dataRoot), fold(target))
  ).split(sep);
  const index = dataRoot === null ? parts.indexOf('plugin-cache') : 0;
  return (
    index >= 0 &&
    parts[index] === 'plugin-cache' &&
    parts[index + 1] !== 'codex-compatibility'
  );
}
const CODEX_SEED_FILE = /^(?:[a-f0-9]{64}\.json|\.[a-f0-9]{64}\..+\.tmp)$/;
function isCodexSeedPath(target: string, dataRoot: string | null): boolean {
  const parts = (
    dataRoot === null ? fold(target) : relative(fold(dataRoot), fold(target))
  ).split(sep);
  const index =
    dataRoot === null ? parts.lastIndexOf('codex-reconstruction-seeds') : 0;
  if (index < 0 || parts[index] !== 'codex-reconstruction-seeds') return false;
  const rest = parts.slice(index + 1);
  return (
    rest.length === 0 ||
    (rest[0] === 'v1' &&
      (rest.length === 1 ||
        (rest.length === 2 && CODEX_SEED_FILE.test(rest[1] ?? ''))))
  );
}
const CLAUDE_WORKER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CLAUDE_WORKER_FILE =
  /^(?:.+-(?:settings|mcp|env)\.json|.+-(?:hook-callback|mcp-headers)\.(?:js|sh|cmd)|rtk-hook-wrapper\.(?:js|sh|cmd)|runtime\.json|transcript-cursor\.json|\..+\.tmp)$/;
const CLAUDE_WORKER_BIN_FILE = /^(?:caffeinate|\.caffeinate\..+\.tmp)$/;
function isClaudeWorkerRuntimePath(
  target: string,
  dataRoot: string | null,
): boolean {
  const parts = (
    dataRoot === null ? fold(target) : relative(fold(dataRoot), fold(target))
  ).split(sep);
  const index = dataRoot === null ? parts.lastIndexOf('claude-workers') : 0;
  if (index < 0 || parts[index] !== 'claude-workers') return false;
  const rest = parts.slice(index + 1);
  if (rest.length === 0) return true;
  if (!CLAUDE_WORKER_ID.test(rest[0] ?? '')) return false;
  const inside = rest.slice(1);
  return (
    inside.length === 0 ||
    (inside.length === 1 &&
      (inside[0] === 'bin' || CLAUDE_WORKER_FILE.test(inside[0] ?? ''))) ||
    (inside.length === 2 &&
      inside[0] === 'bin' &&
      CLAUDE_WORKER_BIN_FILE.test(inside[1] ?? ''))
  );
}
const SPOOL_RUN_DIR = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SPOOL_FILE = /^\..+\.tmp$/;
function isDelegationTranscriptSpoolPath(
  target: string,
  dataRoot: string | null,
): boolean {
  const parts = (
    dataRoot === null ? fold(target) : relative(fold(dataRoot), fold(target))
  ).split(sep);
  const index =
    dataRoot === null ? parts.lastIndexOf('delegation-transcript-spools') : 0;
  if (index < 0 || parts[index] !== 'delegation-transcript-spools')
    return false;
  const rest = parts.slice(index + 1);
  if (rest.length === 0) return true;
  if (!SPOOL_RUN_DIR.test(rest[0] ?? '')) return false;
  return (
    rest.length === 1 || (rest.length === 2 && SPOOL_FILE.test(rest[1] ?? ''))
  );
}
function isChatPluginsPath(target: string, dataRoot: string | null): boolean {
  const parts = (
    dataRoot === null ? fold(target) : relative(fold(dataRoot), fold(target))
  ).split(sep);
  const index = dataRoot === null ? parts.lastIndexOf('chat-plugins') : 0;
  if (index < 0 || parts[index] !== 'chat-plugins') return false;
  const rest = parts.slice(index + 1);
  if (rest.some((part) => part === '' || part === '..')) return false;
  if (rest.length <= 3) return true;
  switch (rest[3]) {
    case 'skills':
      return rest.length <= 5;
    case '.claude-plugin':
      return (
        rest.length === 4 || (rest.length === 5 && rest[4] === 'plugin.json')
      );
    case 'projected-plugins':
      return true;
    default:
      return false;
  }
}
const PREFERENCES_BACKUP = /^preferences\.backup-.+\.json$/;
const CLIENT_PREFERENCES_BACKUP = /^client-preferences\.backup-.+\.json$/;
const MIGRATIONS_DAMAGED = /^migrations\.damaged-.+\.json$/;
const COWORK_MIGRATION_DAMAGED = /^cowork-migration\.damaged-.+\.json$/;
const PIPELINE_PREFERENCES_DAMAGED =
  /^pipeline-plugin-preferences\.json\.damaged-.+$/;
const PREFERENCE_OUTBOX_DAMAGED = /^preference-outbox\.json\.damaged-.+$/;
const PIPELINE_PACKAGE_INSTALLS_COPY =
  /^pipeline-package-installs\.json\.(?:unreadable-.+|v1-.+\.bak)$/;
const DATA_ROOT_TEMP_FILE =
  /^\.(account-proxy-chat-pins|claude-process-pids|codex-app-server-pids|external-project-imports|foreign-activity-ledger|github-refresh-ledger|shared-run-comments|turn-feedback-outbox)\.json\..+\.tmp$/;
const DATA_ROOT_TEMP_ROWS: Readonly<Record<string, AdmittedStorageNamespace>> =
  {
    'account-proxy-chat-pins': 'account_proxy_chat_pins',
    'claude-process-pids': 'claude_process_pids',
    'codex-app-server-pids': 'codex_app_server_pids',
    'external-project-imports': 'external_project_imports',
    'foreign-activity-ledger': 'foreign_activity_ledger',
    'github-refresh-ledger': 'github_refresh_ledger',
    'shared-run-comments': 'shared_run_comments',
    'turn-feedback-outbox': 'turn_feedback_outbox',
  };
const PID_FILE_SET_ASIDE =
  /^(claude-process-pids|codex-app-server-pids)\.json\.set-aside-.+$/;
const PIPELINE_DEFINITION_FILE =
  /^(?:index\.json|index\.json\.damaged-\d+|[a-z0-9_-]+\.yaml)$/;
const PROJECT_SHARE_LINKS_FILE = '.project-share-links.json';
const VAULT_DATABASE_FILE = /^vault\.sqlite(?:-wal|-shm)?$/;
const GITHUB_CREDENTIAL_FENCE_FILE = 'github-pat-fence.json';
const WORKFLOW_VAULT_KEYS_CONFLICT_FILE = 'workflow-vault-keys.conflict';
const SECRET_PROTECTION_SELECTION_FILE =
  /^(?:vault-protection\.json|\.vault-protection\.json\..+\.tmp)$/;
const SERVER_KEY_FOLDER = 'vault-key';
const SERVER_KEY_FILE =
  /^(?:[a-z0-9][a-z0-9-]{0,63}\.key|\.[a-z0-9][a-z0-9-]{0,63}\.key\.[a-f0-9]{16}\.tmp)$/;
const NATIVE_ARTIFACT_FILES = new Set([
  'owner.json',
  'core-secret-protection.node',
]);
const APPROVALS_FILE = 'approvals.json';
const WORK_ENTRIES_FILE = 'work-entries.json';
const APPROVALS_ROOTS = ['workspaces', 'app-workspaces'];
const WORKSPACE_FILES: ReadonlyMap<string, AdmittedStorageNamespace> = new Map([
  [APPROVALS_FILE, 'workspace_approvals'],
  [WORK_ENTRIES_FILE, 'work_entries'],
  ['derived', 'workspace_derived'],
]);
const TERMINAL_RECORD_FILE =
  /^(terminal-state|terminal-replay-witness\.[a-z0-9_-]+)\.json(?:\.damaged-[^/]+)?$/;
const DAEMON_TERMINAL_RECORD_FILE =
  /^(?:(?:record|import-source|tombstone)\.json|(?:record|legacy-terminal-state)\.json\.damaged-[^/]+)$/;
const TERMINAL_RECORD_OUTBOX_FILE =
  /^terminal-record-outbox(?:\.run-[^/]+)?\.json(?:\.damaged-[^/]+)?$/;

function terminalRecordsRoot(targetPath: string): string | undefined {
  const target = resolve(targetPath);
  const name = basename(target);
  return DAEMON_TERMINAL_RECORD_FILE.exec(name.toLowerCase())?.[0] ===
    name.toLowerCase()
    ? dirname(dirname(dirname(target)))
    : undefined;
}

function terminalRecordCanonicalFile(targetPath: string): string {
  const target = resolve(targetPath);
  const name = basename(target).replace(
    /^(?:record|import-source|tombstone|legacy-terminal-state)\.json(?:\.damaged-)?/i,
    (prefix): string => prefix.toLowerCase(),
  );
  return resolve(dirname(target), name);
}

function sameFileIdentity(
  left: { dev: number; ino: number },
  right: { dev: number; ino: number },
): boolean {
  return left.ino !== 0 && left.dev === right.dev && left.ino === right.ino;
}

function terminalRecordNameMatches(
  target: string,
  resolvePath?: (path: string) => string,
): boolean {
  const canonical = terminalRecordCanonicalFile(target);
  if (resolve(target) === canonical) return true;
  try {
    return (
      resolvePath !== undefined &&
      resolvePath(target) === resolvePath(canonical)
    );
  } catch {
    return false;
  }
}

function terminalRecordRow(
  target: string,
  dataRoot: string | null,
  resolvePath?: (path: string) => string,
): AdmittedStorageNamespace | undefined {
  const recordsRoot = terminalRecordsRoot(target);
  if (
    recordsRoot === undefined ||
    !terminalRecordNameMatches(target, resolvePath)
  )
    return undefined;
  const registeredRoot =
    dataRoot === null
      ? resolve(dirname(recordsRoot), 'terminal-records')
      : resolve(dataRoot, 'terminal-records');
  if (recordsRoot === registeredRoot) return 'terminal_record';
  try {
    if (
      resolvePath !== undefined &&
      resolvePath(recordsRoot) === resolvePath(registeredRoot)
    )
      return 'terminal_record';
  } catch {}
  return undefined;
}

function mcpRow(
  target: string,
  dataRoot: string | null,
): AdmittedStorageNamespace | undefined {
  const parts = (
    dataRoot === null ? fold(target) : relative(fold(dataRoot), fold(target))
  ).split(sep);
  if (
    parts.some(
      (part, index) =>
        (dataRoot === null || index === 0) &&
        part === 'mcp-servers' &&
        parts[index + 1] === 'removal-evidence',
    )
  )
    return 'mcp_removal_evidence';
  if (dataRoot !== null && parts.length !== 2) return undefined;
  if (parts[parts.length - 2] !== 'mcp-servers') return undefined;
  const name = parts[parts.length - 1] ?? '';
  if (name === 'index.json') return 'mcp_servers_index';
  if (
    name.startsWith('server-') &&
    name.endsWith('.json') &&
    name.length > 'server-.json'.length
  )
    return 'mcp_server_configs';
  return undefined;
}

function isAutomationRunsPath(
  target: string,
  dataRoot: string | null,
): boolean {
  const parts = (
    dataRoot === null ? fold(target) : relative(fold(dataRoot), fold(target))
  ).split(sep);
  const name = parts[parts.length - 1] ?? '';
  return (
    (dataRoot === null || parts.length === 2) &&
    parts[parts.length - 2] === 'automation-runs' &&
    name.endsWith('.jsonl') &&
    name.length > '.jsonl'.length
  );
}

const COLLECTION_CONFIG_FILE = /^\.?collection-.+\.json(?:-.+\.tmp)?$/;
const COLLECTIONS_INDEX_FILE =
  /^(?:index\.json(?:\..+-.+)?|\.index\.json-.+\.tmp)$/;

function collectionsRow(
  target: string,
  dataRoot: string | null,
): AdmittedStorageNamespace | undefined {
  const parts = (
    dataRoot === null ? fold(target) : relative(fold(dataRoot), fold(target))
  ).split(sep);
  const name = parts[parts.length - 1] ?? '';
  if (name === 'collections' && (dataRoot === null || parts.length === 1))
    return 'collections_root';
  if (dataRoot !== null && parts.length !== 2) return undefined;
  if (parts[parts.length - 2] !== 'collections') return undefined;
  if (COLLECTIONS_INDEX_FILE.test(name)) return 'collections_index';
  if (COLLECTION_CONFIG_FILE.test(name)) return 'collection_configs';
  return undefined;
}

function isDelegationRecordsPath(
  target: string,
  dataRoot: string | null,
): boolean {
  const parts = (
    dataRoot === null ? fold(target) : relative(fold(dataRoot), fold(target))
  ).split(sep);
  const name = parts[parts.length - 1] ?? '';
  const runs =
    name === 'runs'
      ? parts.length - 1
      : name.endsWith('.json') && name.length > '.json'.length
        ? parts.length - 2
        : -1;
  const container = runs - 5;
  return (
    container >= 0 &&
    (dataRoot === null || container === 0) &&
    parts[runs] === 'runs' &&
    parts[runs - 1] === 'delegation' &&
    (parts[runs - 2] ?? '') !== '' &&
    parts[runs - 3] === 'worktree-data' &&
    (parts[runs - 4] ?? '') !== '' &&
    APPROVALS_ROOTS.includes(parts[container] ?? '')
  );
}

function codeReviewRow(
  target: string,
  dataRoot: string | null,
): AdmittedStorageNamespace | undefined {
  const normalized = fold(target).replace(/\\/g, '/');
  const root =
    dataRoot === null
      ? null
      : fold(dataRoot).replace(/\\/g, '/').replace(/\/$/, '');
  if (root !== null && !normalized.startsWith(`${root}/`)) return undefined;
  const tail = root === null ? normalized : normalized.slice(root.length);
  if (
    root === null
      ? /\/(?:code-review-chats|\.code-review-namespace-custody)(?:\/.*)?$/.test(
          tail,
        )
      : /^\/(?:code-review-chats|\.code-review-namespace-custody)(?:\/.*)?$/.test(
          tail,
        )
  )
    return 'code_review_chats_legacy';
  const prefix = root === null ? '(?:^|/)' : '^/';
  if (
    new RegExp(
      `${prefix}(?:app-workspaces|workspaces)/code-review-chat/chats/registry\\.json$`,
    ).test(tail)
  )
    return 'code_review_registry';
  if (
    new RegExp(
      `${prefix}(?:app-workspaces|workspaces)/code-review-chat/chats$`,
    ).test(tail)
  )
    return 'code_review_chats_dir';
  if (
    new RegExp(
      `${prefix}(?:app-workspaces|workspaces)/[^/]+/worktree-data/[^/]+/code-review\\.json$`,
    ).test(tail)
  )
    return 'code_review_state';
  return undefined;
}

const fold = (path: string): string => resolve(path).toLowerCase();

function isBotMemoryPath(target: string, dataRoot: string | null): boolean {
  const parts = (
    dataRoot === null ? fold(target) : relative(fold(dataRoot), fold(target))
  ).split(sep);
  return parts.some(
    (part, index) =>
      (dataRoot === null || index === 0) &&
      part === 'bots' &&
      (parts[index + 1] ?? '') !== '' &&
      parts[index + 2] === 'memory',
  );
}

function isNativeArtifactPath(
  target: string,
  dataRoot: string | null,
): boolean {
  const parent = dirname(target);
  const root =
    dataRoot === null ? null : fold(resolve(dataRoot, 'native-artifacts'));
  const isRoot = (candidate: string): boolean =>
    root === null
      ? basename(candidate).toLowerCase() === 'native-artifacts'
      : fold(candidate) === root;
  return (
    isRoot(target) ||
    isRoot(parent) ||
    (NATIVE_ARTIFACT_FILES.has(basename(target).toLowerCase()) &&
      isRoot(dirname(parent)))
  );
}

function dataRootTempFile(name: string): AdmittedStorageNamespace | undefined {
  const match = DATA_ROOT_TEMP_FILE.exec(name) ?? PID_FILE_SET_ASIDE.exec(name);
  return match?.[1] === undefined ? undefined : DATA_ROOT_TEMP_ROWS[match[1]];
}

function dataRootFile(name: string): AdmittedStorageNamespace | undefined {
  return (
    DATA_ROOT_FILES.get(name) ??
    (TERMINAL_RECORD_OUTBOX_FILE.exec(name)?.[0] === name
      ? 'terminal_record_outbox'
      : PREFERENCES_BACKUP.test(name)
        ? 'preferences'
        : CLIENT_PREFERENCES_BACKUP.test(name)
          ? 'client_preferences'
          : MIGRATIONS_DAMAGED.test(name)
            ? 'startup_migrations'
            : COWORK_MIGRATION_DAMAGED.test(name)
              ? 'cowork_migration_map'
              : PIPELINE_PREFERENCES_DAMAGED.test(name)
                ? 'pipeline_plugin_preferences'
                : PREFERENCE_OUTBOX_DAMAGED.test(name)
                  ? 'preference_outbox'
                  : PIPELINE_PACKAGE_INSTALLS_COPY.test(name)
                    ? 'pipeline_package_installs'
                    : dataRootTempFile(name))
  );
}

function isSlackConversationsPath(
  target: string,
  dataRoot: string | null,
): boolean {
  return isAppAdvisorFile(target, dataRoot, 'slack-conversations.json');
}

function isMessagingConversationsPath(
  target: string,
  dataRoot: string | null,
): boolean {
  return isAppAdvisorFile(target, dataRoot, 'messaging-conversations.json');
}

function isRepoShadowAcceptancePath(
  target: string,
  dataRoot: string | null,
): boolean {
  if (!basename(target).toLowerCase().endsWith('.json')) return false;
  const parent = fold(dirname(target));
  return dataRoot === null
    ? basename(parent) === 'accepted' &&
        basename(dirname(parent)) === 'repo-shadows'
    : parent === fold(resolve(dataRoot, 'repo-shadows', 'accepted'));
}

const LEDGER_FILES: ReadonlyMap<string, AdmittedStorageNamespace> = new Map([
  ['ledger.sqlite', 'ledger_database'],
  ['guest-rebind-intents.json', 'ledger_guest_rebind_intents'],
  ['lifecycle-intents.json', 'ledger_lifecycle_intents'],
]);

function ledgerRow(
  target: string,
  dataRoot: string | null,
): AdmittedStorageNamespace | undefined {
  const row = LEDGER_FILES.get(basename(target).toLowerCase());
  if (row === undefined) return undefined;
  const parent = fold(dirname(target));
  return (
    dataRoot === null
      ? basename(parent) === 'ledger'
      : parent === fold(resolve(dataRoot, 'ledger'))
  )
    ? row
    : undefined;
}

const LIVE_SHARE_HOST_GRANT_FILES: ReadonlySet<string> = new Set([
  'host-grants.json',
  'ended-shares.json',
]);

function isLiveShareHostGrantsPath(
  target: string,
  dataRoot: string | null,
): boolean {
  if (!LIVE_SHARE_HOST_GRANT_FILES.has(basename(target).toLowerCase()))
    return false;
  const parent = fold(dirname(target));
  return dataRoot === null
    ? basename(parent) === 'live-share'
    : parent === fold(resolve(dataRoot, 'live-share'));
}

function isRemoteControlHostPath(
  target: string,
  dataRoot: string | null,
): boolean {
  if (
    !['host.json', 'chats.json', 'name.json'].includes(
      basename(target).toLowerCase(),
    )
  )
    return false;
  const parent = fold(dirname(target));
  return dataRoot === null
    ? basename(parent) === 'remote-control'
    : parent === fold(resolve(dataRoot, 'remote-control'));
}

const DIAGNOSTICS_FOLDERS: ReadonlyMap<string, AdmittedStorageNamespace> =
  new Map([
    ['app-events', 'observability_app_events'],
    ['session-events', 'observability_session_events'],
  ]);

function diagnosticsLogRow(
  target: string,
  dataRoot: string | null,
): AdmittedStorageNamespace | undefined {
  const name = basename(target).toLowerCase();
  const folder = DIAGNOSTICS_FOLDERS.has(name)
    ? target
    : name.endsWith('.jsonl')
      ? dirname(target)
      : undefined;
  if (folder === undefined) return undefined;
  const row = DIAGNOSTICS_FOLDERS.get(basename(folder).toLowerCase());
  if (row === undefined) return undefined;
  const parent = fold(dirname(folder));
  return (
    dataRoot === null
      ? basename(parent) === 'diagnostics' &&
        basename(dirname(parent)) === 'agent-observability'
      : parent === fold(resolve(dataRoot, 'agent-observability', 'diagnostics'))
  )
    ? row
    : undefined;
}

function isLiveShareCommentsPath(
  target: string,
  dataRoot: string | null,
): boolean {
  if (!basename(target).toLowerCase().endsWith('.json')) return false;
  const parent = fold(dirname(target));
  return dataRoot === null
    ? basename(parent) === 'comments' &&
        basename(dirname(parent)) === 'live-share'
    : parent === fold(resolve(dataRoot, 'live-share', 'comments'));
}

function isAppAdvisorFile(
  target: string,
  dataRoot: string | null,
  name: string,
): boolean {
  if (basename(target).toLowerCase() !== name) return false;
  const parent = fold(dirname(target));
  return dataRoot === null
    ? basename(parent) === 'app-advisor' &&
        basename(dirname(parent)) === 'app-workspaces'
    : parent === fold(resolve(dataRoot, 'app-workspaces', 'app-advisor'));
}

const LABS_FILES: ReadonlyMap<string, [string, AdmittedStorageNamespace]> =
  new Map([
    ['choices.json', ['labs-experiments', 'labs_experiment_choices']],
    ['pending-sync.json', ['labs-experiments', 'labs_experiment_pending_sync']],
    [
      'labs-experiments-cache.json',
      ['feature-flags', 'labs_experiment_availability_cache'],
    ],
  ]);

function labsFileRow(
  target: string,
  dataRoot: string | null,
): AdmittedStorageNamespace | undefined {
  const [folder, row] = LABS_FILES.get(basename(target).toLowerCase()) ?? [];
  if (folder === undefined) return undefined;
  const parent = fold(dirname(target));
  return (
    dataRoot === null
      ? basename(parent) === folder
      : parent === fold(resolve(dataRoot, folder))
  )
    ? row
    : undefined;
}

const EXTERNAL_PROJECT_IMPORTS_LOCK_DIR = '.external-project-imports-locks';
const EXTERNAL_PROJECT_IMPORTS_LOCK_FILE = 'external-project-imports.json.lock';

function isExternalProjectImportsLockPath(
  target: string,
  dataRoot: string | null,
): boolean {
  if (basename(target).toLowerCase() !== EXTERNAL_PROJECT_IMPORTS_LOCK_FILE)
    return false;
  const parent = fold(dirname(target));
  return dataRoot === null
    ? basename(parent) === EXTERNAL_PROJECT_IMPORTS_LOCK_DIR
    : parent === fold(resolve(dataRoot, EXTERNAL_PROJECT_IMPORTS_LOCK_DIR));
}

const SCRIPT_ACTIONS_FILE = 'script-actions.json';

function isWorkspaceScriptActionsPath(
  target: string,
  dataRoot: string | null,
): boolean {
  if (basename(target).toLowerCase() !== SCRIPT_ACTIONS_FILE) return false;
  const workspaceDir = dirname(target);
  const container = fold(dirname(workspaceDir));
  if (basename(workspaceDir) === '' || container === fold(workspaceDir))
    return false;
  return dataRoot === null
    ? basename(container) === 'workspaces'
    : container === fold(resolve(dataRoot, 'workspaces'));
}

export function isAdmittedStorageCandidate(targetPath: string): boolean {
  const target = resolve(targetPath);
  const name = basename(target).toLowerCase();
  return (
    mcpRow(target, null) !== undefined ||
    collectionsRow(target, null) !== undefined ||
    isAutomationRunsPath(target, null) ||
    codeReviewRow(target, null) !== undefined ||
    isDelegationRecordsPath(target, null) ||
    terminalRecordsRoot(target) !== undefined ||
    isSlackConversationsPath(target, null) ||
    isMessagingConversationsPath(target, null) ||
    isRepoShadowAcceptancePath(target, null) ||
    labsFileRow(target, null) !== undefined ||
    ledgerRow(target, null) !== undefined ||
    isLiveShareHostGrantsPath(target, null) ||
    isRemoteControlHostPath(target, null) ||
    diagnosticsLogRow(target, null) !== undefined ||
    isLiveShareCommentsPath(target, null) ||
    isExternalProjectImportsLockPath(target, null) ||
    isWorkspaceScriptActionsPath(target, null) ||
    dataRootFile(name) !== undefined ||
    isPluginCachePath(target, null) ||
    isCodexSeedPath(target, null) ||
    isClaudeWorkerRuntimePath(target, null) ||
    isDelegationTranscriptSpoolPath(target, null) ||
    isChatPluginsPath(target, null) ||
    WORKSPACE_FILES.has(name) ||
    TERMINAL_RECORD_FILE.test(name) ||
    isBotMemoryPath(target, null) ||
    name === GITHUB_CREDENTIAL_FENCE_FILE ||
    name === WORKFLOW_VAULT_KEYS_CONFLICT_FILE ||
    SECRET_PROTECTION_SELECTION_FILE.test(name) ||
    name === SERVER_KEY_FOLDER ||
    (basename(dirname(target)).toLowerCase() === SERVER_KEY_FOLDER &&
      SERVER_KEY_FILE.test(name)) ||
    isNativeArtifactPath(target, null) ||
    name === 'vault' ||
    (basename(dirname(target)).toLowerCase() === 'vault' &&
      VAULT_DATABASE_FILE.test(name)) ||
    name === 'pipelines' ||
    (basename(dirname(target)).toLowerCase() === 'pipelines' &&
      (PIPELINE_DEFINITION_FILE.test(name) ||
        name === PROJECT_SHARE_LINKS_FILE))
  );
}

export function admittedStorageRowForPath(
  targetPath: string,
  dataRoot: string | null,
  secureDataRoot?: string | null,
  resolvePath?: (path: string) => string,
): AdmittedStorageNamespace | undefined {
  return (
    fileRowForPath(targetPath, dataRoot, secureDataRoot, resolvePath) ??
    (isBotMemoryPath(resolve(targetPath), dataRoot) ? 'bot_memory' : undefined)
  );
}

function fileRowForPath(
  targetPath: string,
  dataRoot: string | null,
  secureDataRoot?: string | null,
  resolvePath?: (path: string) => string,
): AdmittedStorageNamespace | undefined {
  const target = resolve(targetPath);
  const name = basename(target).toLowerCase();
  const parent = fold(dirname(target));
  const mcp = mcpRow(target, dataRoot);
  if (mcp !== undefined) return mcp;
  const collections = collectionsRow(target, dataRoot);
  if (collections !== undefined) return collections;
  if (isAutomationRunsPath(target, dataRoot)) return 'automation_runs';
  const review = codeReviewRow(target, dataRoot);
  if (review !== undefined) return review;
  const record = terminalRecordRow(target, dataRoot, resolvePath);
  if (record !== undefined) return record;
  if (isSlackConversationsPath(target, dataRoot))
    return 'app_advisor_slack_conversations';
  if (isMessagingConversationsPath(target, dataRoot))
    return 'app_advisor_messaging_conversations';
  if (isPluginCachePath(target, dataRoot)) return 'plugin_cache';
  if (isCodexSeedPath(target, dataRoot)) return 'codex_reconstruction_seeds';
  if (isClaudeWorkerRuntimePath(target, dataRoot))
    return 'claude_worker_runtime';
  if (isDelegationTranscriptSpoolPath(target, dataRoot))
    return 'delegation_transcript_spools';
  if (isChatPluginsPath(target, dataRoot)) return 'chat_plugins';
  if (isRepoShadowAcceptancePath(target, dataRoot))
    return 'repo_shadow_acceptance';
  const labs = labsFileRow(target, dataRoot);
  if (labs !== undefined) return labs;
  const ledger = ledgerRow(target, dataRoot);
  if (ledger !== undefined) return ledger;
  if (isLiveShareHostGrantsPath(target, dataRoot))
    return 'live_share_host_grants';
  if (isRemoteControlHostPath(target, dataRoot)) return 'remote_control_host';
  const diagnostics = diagnosticsLogRow(target, dataRoot);
  if (diagnostics !== undefined) return diagnostics;
  if (isLiveShareCommentsPath(target, dataRoot)) return 'live_share_comments';
  if (isExternalProjectImportsLockPath(target, dataRoot))
    return 'external_project_imports';
  if (isWorkspaceScriptActionsPath(target, dataRoot))
    return 'script_action_preferences';
  const secureRoot =
    secureDataRoot === undefined && dataRoot === null ? null : secureDataRoot;
  if (isNativeArtifactPath(target, dataRoot))
    return 'daemon_native_artifact_snapshots';
  if (
    secureRoot !== undefined &&
    name === GITHUB_CREDENTIAL_FENCE_FILE &&
    (secureRoot === null || parent === fold(secureRoot))
  )
    return 'daemon_github_credential_fence';
  if (
    secureRoot !== undefined &&
    name === WORKFLOW_VAULT_KEYS_CONFLICT_FILE &&
    (secureRoot === null || parent === fold(secureRoot))
  )
    return 'daemon_workflow_vault_keys_conflict';
  if (
    secureRoot !== undefined &&
    SECRET_PROTECTION_SELECTION_FILE.test(name) &&
    (secureRoot === null || parent === fold(secureRoot))
  )
    return 'vault_protection_selection';
  if (
    secureRoot !== undefined &&
    ((name === SERVER_KEY_FOLDER &&
      (secureRoot === null || parent === fold(secureRoot))) ||
      (SERVER_KEY_FILE.test(name) &&
        (secureRoot === null
          ? basename(parent) === SERVER_KEY_FOLDER
          : parent === fold(resolve(secureRoot, SERVER_KEY_FOLDER)))))
  )
    return 'daemon_vault_key_file';
  if (
    secureRoot !== undefined &&
    ((name === 'vault' &&
      (secureRoot === null || parent === fold(secureRoot))) ||
      (VAULT_DATABASE_FILE.test(name) &&
        (secureRoot === null
          ? basename(parent) === 'vault'
          : parent === fold(resolve(secureRoot, 'vault')))))
  )
    return 'daemon_vault_store';
  if (
    (name === 'pipelines' &&
      (dataRoot === null || parent === fold(dataRoot))) ||
    (PIPELINE_DEFINITION_FILE.test(name) &&
      (dataRoot === null
        ? basename(parent) === 'pipelines'
        : parent === fold(resolve(dataRoot, 'pipelines'))))
  )
    return 'pipeline_definitions';
  if (
    name === PROJECT_SHARE_LINKS_FILE &&
    (dataRoot === null
      ? basename(parent) === 'pipelines'
      : parent === fold(resolve(dataRoot, 'pipelines')))
  )
    return 'pipeline_project_share_links';
  const rootFile = dataRootFile(name);
  if (
    rootFile !== undefined &&
    (dataRoot === null || parent === fold(dataRoot))
  )
    return rootFile;
  if (isDelegationRecordsPath(target, dataRoot)) return 'delegation_records';
  const terminalFile = TERMINAL_RECORD_FILE.exec(name);
  if (terminalFile) {
    const worktreeData = dirname(parent);
    const workspace = dirname(worktreeData);
    const containers = dirname(workspace);
    const matches =
      basename(worktreeData) === 'worktree-data' &&
      (dataRoot === null
        ? APPROVALS_ROOTS.includes(basename(containers))
        : APPROVALS_ROOTS.some(
            (folder) => containers === fold(resolve(dataRoot, folder)),
          ));
    return matches
      ? terminalFile[1] === 'terminal-state'
        ? 'terminal_state'
        : 'terminal_replay_witness'
      : undefined;
  }
  const workspaceFile = WORKSPACE_FILES.get(name);
  if (workspaceFile === undefined) return undefined;
  const container = dirname(parent);
  const matches =
    dataRoot === null
      ? APPROVALS_ROOTS.includes(basename(container))
      : APPROVALS_ROOTS.some(
          (folder) => container === fold(resolve(dataRoot, folder)),
        );
  return matches ? workspaceFile : undefined;
}

export function admittedStorageRowForSyncWrite(
  targetPath: string,
  resolvePath?: (path: string) => string,
): AdmittedStorageNamespace | undefined {
  const row = admittedStorageRowForPath(targetPath, null);
  if (
    row !== undefined &&
    row !== 'terminal_record' &&
    row !== 'terminal_record_outbox' &&
    row !== 'bot_memory' &&
    row !== 'collections_root' &&
    row !== 'collections_index' &&
    row !== 'collection_configs' &&
    row !== 'automations' &&
    row !== 'automation_runs' &&
    row !== 'delegation_records' &&
    row !== 'turn_feedback_outbox'
  )
    return row;
  if (row === undefined && terminalRecordsRoot(targetPath) === undefined)
    return row;
  const dataRoot = registeredCanopyDataRootResolver()?.();
  return dataRoot === undefined
    ? undefined
    : admittedStorageRowForPath(targetPath, dataRoot, undefined, resolvePath);
}

interface StorageRoots {
  readonly dataRoot: () => string;
  readonly secureRoot?: () => string;
}
let dataRootResolver: Promise<StorageRoots> | undefined;

function isModuleNotFound(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    error.code === 'ERR_MODULE_NOT_FOUND'
  );
}

async function loadDataRootResolver(): Promise<StorageRoots> {
  try {
    const paths = await import('../../canopy-paths');
    return {
      dataRoot: paths.getCanopyDataDir,
      secureRoot: paths.getCanopySecureDataDir,
    };
  } catch (error) {
    const registered = registeredCanopyDataRootResolver();
    if (registered === undefined || !isModuleNotFound(error)) throw error;
    return {
      dataRoot: registered,
      secureRoot: registeredCanopySecureRootResolver(),
    };
  }
}

export async function admittedStorageRowForWrite(
  targetPath: string,
): Promise<AdmittedStorageNamespace | undefined> {
  if (!isAdmittedStorageCandidate(targetPath)) return undefined;
  const loading = (dataRootResolver ??= loadDataRootResolver());
  let roots: StorageRoots;
  try {
    roots = await loading;
  } catch (error) {
    if (dataRootResolver === loading) dataRootResolver = undefined;
    throw error;
  }
  const dataRoot = roots.dataRoot();
  const row = admittedStorageRowForPath(
    targetPath,
    dataRoot,
    roots.secureRoot?.(),
  );
  if (row !== undefined) return row;
  const recordsRoot = terminalRecordsRoot(targetPath);
  if (recordsRoot !== undefined) {
    try {
      const canonical = terminalRecordCanonicalFile(targetPath);
      if (
        resolve(targetPath) !== canonical &&
        !sameFileIdentity(await stat(targetPath), await stat(canonical))
      )
        return undefined;
      if (
        (await realpath(recordsRoot)) ===
          (await realpath(resolve(dataRoot, 'terminal-records'))) ||
        sameFileIdentity(
          await stat(recordsRoot),
          await stat(resolve(dataRoot, 'terminal-records')),
        )
      )
        return 'terminal_record';
    } catch {}
  }
  return undefined;
}
