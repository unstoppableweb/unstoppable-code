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

/** The storage rows whose `admittedWriters` the shared writer enforces. */
export type AdmittedStorageNamespace = Extract<
  OwnershipRow,
  { readonly admittedWriters: readonly string[] }
>['id'];

/** A write by an admitted module, abbreviated as in the manifest. */
export interface AdmittedWriterTarget {
  readonly namespace: AdmittedStorageNamespace;
  readonly writer: StorageWriterPrincipal;
  readonly module: string;
  /**
   * The rows that decide the write in place of the compiled ones (CAN-5092).
   * Whoever passes them decides the write, so only trusted composition may:
   * tests now, the daemon at the flip. check:daemon-writer-boundary refuses
   * any other production source that sets them, and the writer refuses them
   * for any namespace but pipeline_definitions.
   */
  readonly ownership?: readonly StorageOwnershipRow[];
}

/** The one namespace whose writes may carry their own ownership rows. */
export const OWNERSHIP_OVERRIDE_NAMESPACE = 'pipeline_definitions';

// Mirrors the rows' patterns in storage-ownership.yaml; a test compares them.
const DATA_ROOT_FILES: ReadonlyMap<string, AdmittedStorageNamespace> = new Map([
  ['.app-advisor-home-migration-state', 'app_managed_home_migration_state'],
  ['.pipeline-editor-home-migration-state', 'app_managed_home_migration_state'],
  // The account proxy pin state (CAN-9913): core-daemon's pin store alone.
  ['account-proxy-chat-pins.json', 'account_proxy_chat_pins'],
  // The Agent models file (CAN-9909): core-runtime's definitions store alone.
  ['agent-models.json', 'agent_models'],
  ['app-advisor-watchers.json', 'app_advisor_watchers'],
  ['automations.json', 'automations'],
  ['app-advisor-watchers-canonical.json', 'app_advisor_watchers_canonical'],
  // core-daemon's PID files (CAN-9909): process-pid-files.ts alone writes them.
  ['claude-process-pids.json', 'claude_process_pids'],
  ['codex-app-server-pids.json', 'codex_app_server_pids'],
  ['cowork-migration.json', 'cowork_migration_map'],
  ['cowork-migration.last-good.json', 'cowork_migration_map'],
  ['data-dir-adopted.json', 'data_dir_adoption_marker'],
  // The external project imports ledger (CAN-9912): core-daemon's store alone.
  ['external-project-imports.json', 'external_project_imports'],
  // The foreign activity carryover ledger (CAN-9912 L6): core-daemon's store alone.
  ['foreign-activity-ledger.json', 'foreign_activity_ledger'],
  // The PR watcher's refresh ledger (CAN-9912): core-daemon's store alone.
  ['github-refresh-ledger.json', 'github_refresh_ledger'],
  ['invocable-inventory-cache.json', 'invocable_inventory_cache'],
  // CAN-9905 S2: core-daemon's notification stores (core-runtime writers).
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
  // Shared multi-repo creation journals (CAN-9912): core-daemon's alone.
  ['org-shared-multi-repo-creations', 'org_shared_multi_repo_creations'],
  ['personal-organization-upgrade.json', 'personal_organization_upgrade'],
  ['pipeline-plugin-preferences.json', 'pipeline_plugin_preferences'],
  ['pipeline-local-metadata.json', 'pipeline_local_metadata'],
  ['pipeline-package-dismissals.json', 'pipeline_package_dismissals'],
  ['pipeline-package-installs.json', 'pipeline_package_installs'],
  ['plugins-cache.json', 'plugins_cache'],
  ['plugin-cache-index.json', 'plugin_cache_index'],
  // Personal shell-alias preferences (CAN-9910): core-daemon's service alone.
  ['script-aliases.json', 'personal_script_aliases'],
  // The shared-run comments registry (CAN-10301 A2): core-daemon's alone.
  ['shared-run-comments.json', 'shared_run_comments'],
  // The usage-limited chats registry and its resume grants and claims
  // (CAN-9909): core-daemon's usage-limited chats store alone.
  ['usage-limited-chats.json', 'usage_limited_chats'],
  [
    'usage-limited-chats.json.authentication-grants.json',
    'usage_limit_resume_authorizations',
  ],
  [
    'usage-limited-chats.json.authentication-resume-claims.json',
    'usage_limit_resume_authorizations',
  ],
  // The durable resume queue (CAN-9909 / #15032): core-daemon's resume-queue
  // store alone.
  ['resume-queue.json', 'resume_queue'],
  // The turn feedback outbox (CAN-9905 / CAN-4171): core-daemon's alone.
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
/** A seed file or its writer's temporary file in `v1` (CAN-9909 P4a). */
const CODEX_SEED_FILE = /^(?:[a-f0-9]{64}\.json|\.[a-f0-9]{64}\..+\.tmp)$/;
/**
 * `<data>/codex-reconstruction-seeds`, its `v1` directory and the seed files
 * in it: core-daemon's seed writer alone. Without a data root only that
 * shape matches, so a folder of the same name elsewhere claims nothing else.
 */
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
/**
 * The files a Claude worker launch stages (claude-terminal-settings.ts) and
 * its transcript cursor, with the writer's temporary files beside them.
 */
const CLAUDE_WORKER_FILE =
  /^(?:.+-(?:settings|mcp|env)\.json|.+-hook-callback\.(?:js|sh|cmd)|rtk-hook-wrapper\.(?:js|sh|cmd)|runtime\.json|transcript-cursor\.json|\..+\.tmp)$/;
const CLAUDE_WORKER_BIN_FILE = /^(?:caffeinate|\.caffeinate\..+\.tmp)$/;
/**
 * `<data>/claude-workers`, a worker's folder and the files a launch stages in
 * it: core-daemon's Claude worker runtime writer alone (CAN-9909 W-a1').
 * Without a data root only that shape matches, so a folder of the same name
 * elsewhere claims nothing else.
 */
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
/** A spool file: FieldSpool's `.{uuid}.tmp`. */
const SPOOL_FILE = /^\..+\.tmp$/;
/**
 * `<data>/delegation-transcript-spools`, a run generation's random directory
 * and its spool files: core-daemon's command output spools alone (CAN-9909).
 * Without a data root only that shape matches, so a folder of the same name
 * elsewhere claims nothing else.
 */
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
/**
 * `<data>/chat-plugins` and its generated shapes: `{projectId}/{worktreeKey}/
 * {chatId}`, a chat's `skills/<name>` links, its `.claude-plugin/plugin.json`
 * and its `projected-plugins/` copies (whole plugin trees). Core-daemon's chat
 * plugin writer alone (CAN-9911). Without a data root only that shape
 * matches, so a folder of the same name elsewhere claims nothing else.
 */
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
/**
 * The package install ledger's set-aside copies (CAN-9910): an unreadable
 * ledger moved aside, and the verified v1 backup kept beside it at cutover.
 */
const PIPELINE_PACKAGE_INSTALLS_COPY =
  /^pipeline-package-installs\.json\.(?:unreadable-.+|v1-.+\.bak)$/;
/**
 * Temporary files (`.<file>.<id>.tmp`) of the account proxy pin state
 * (CAN-9913), the PID files' writer (CAN-9909),
 * the external project imports ledger and refresh ledger stores (CAN-9912),
 * the shared-run comments registry (CAN-10301 A2) and the turn feedback
 * outbox (CAN-9905 / CAN-4171).
 */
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
const PIPELINE_DEFINITION_FILE =
  /^(?:index\.json|index\.json\.damaged-\d+|[a-z0-9_-]+\.yaml)$/;
const PROJECT_SHARE_LINKS_FILE = '.project-share-links.json';
const VAULT_DATABASE_FILE = /^vault\.sqlite(?:-wal|-shm)?$/;
const GITHUB_CREDENTIAL_FENCE_FILE = 'github-pat-fence.json';
const WORKFLOW_VAULT_KEYS_CONFLICT_FILE = 'workflow-vault-keys.conflict';
// CAN-10781: the headless server key file and its install-time selection.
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
// Files directly in a `<data>/{workspaces,app-workspaces}/{}` container.
const WORKSPACE_FILES: ReadonlyMap<string, AdmittedStorageNamespace> = new Map([
  [APPROVALS_FILE, 'workspace_approvals'],
  [WORK_ENTRIES_FILE, 'work_entries'],
  // The Cowork derived folder (CAN-9912 L6): core-daemon's
  // cowork-derived-dir.ts alone creates it once the agent host rows flip.
  ['derived', 'workspace_derived'],
]);
// `terminal-presentation.json` left these rows (CAN-9905): no module writes
// it: the drawer layout is the daemon terminal record's.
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
  // Keep the opaque damaged-copy suffix; only the protected prefix is folded.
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
    // A case variant without proven file identity remains allowed.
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
  } catch {
    // Unknown identity is not proof of ownership; preserve formerly allowed writes.
  }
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

/** `<data>/automation-runs/{}.jsonl`, one archive per activity (CAN-9910). */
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

// The local Collection store (CAN-9911 T02): configs, the index, its
// damaged or newer copies and the store's own temporary files.
const COLLECTION_CONFIG_FILE = /^\.?collection-.+\.json(?:-.+\.tmp)?$/;
const COLLECTIONS_INDEX_FILE =
  /^(?:index\.json(?:\..+-.+)?|\.index\.json-.+\.tmp)$/;

/** `<data>/collections` and the files directly in it (CAN-9911 T02). */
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

/**
 * A worktree's `delegation/runs` and the record files in it (CAN-9909):
 * `{workspaces,app-workspaces}/{}/worktree-data/{}/delegation/runs[/{}.json]`
 * by native path segments, directly under `dataRoot` when it is given.
 */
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

// macOS and Windows data roots are case-insensitive.
const fold = (path: string): string => resolve(path).toLowerCase();

/**
 * A Bot's memory folder, `<data>/bots/{}/memory`, and everything beneath it
 * (CAN-7379). `{}` is any one segment: the resolver validates the Bot ID.
 * A `null` root matches the shape under any folder.
 */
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
  const match = DATA_ROOT_TEMP_FILE.exec(name);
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

/** The later messaging channels' conversations record (CAN-9039). */
function isMessagingConversationsPath(
  target: string,
  dataRoot: string | null,
): boolean {
  return isAppAdvisorFile(target, dataRoot, 'messaging-conversations.json');
}

/**
 * A Code Graph acceptance record, `<data>/repo-shadows/accepted/{}.json`
 * (CAN-9912): core-daemon alone writes it, so no other writer can forge one.
 */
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

/**
 * The Agent Ledger store and its intent journals, `<data>/ledger/{ledger.sqlite,
 * guest-rebind-intents.json,lifecycle-intents.json}` (CAN-9905 LG-2a): the
 * daemon's store custody alone writes them.
 */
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

/**
 * The live-share host's grant list, `<data>/live-share/host-grants.json`
 * (CAN-10120), and beside it the ended shares still owed a web delete,
 * `<data>/live-share/ended-shares.json` (CAN-10455): the daemon's host grant
 * store alone writes both.
 */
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

/**
 * The Remote Control host list of a computer without the desktop app,
 * `<data>/remote-control/host.json` (CAN-10761): core-daemon's host store
 * alone writes it.
 */
function isRemoteControlHostPath(
  target: string,
  dataRoot: string | null,
): boolean {
  if (basename(target).toLowerCase() !== 'host.json') return false;
  const parent = fold(dirname(target));
  return dataRoot === null
    ? basename(parent) === 'remote-control'
    : parent === fold(resolve(dataRoot, 'remote-control'));
}

// The diagnostics log folders (CAN-9905 S1): core-daemon's diagnostics log
// alone appends, prunes and purges them and their `{}.jsonl` day files.
const DIAGNOSTICS_FOLDERS: ReadonlyMap<string, AdmittedStorageNamespace> =
  new Map([
    ['app-events', 'observability_app_events'],
    ['session-events', 'observability_session_events'],
  ]);

/**
 * `<data>/agent-observability/diagnostics/{app-events,session-events}` and
 * their `{}.jsonl` day files; a `null` root: under any data folder.
 */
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

/**
 * A chat's live share comments, `<data>/live-share/comments/<digest>.json`
 * (CAN-10119): the daemon's comment store alone writes them.
 */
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

// The Labs store files (CAN-9905): core-runtime's Labs store alone writes them.
const LABS_FILES: ReadonlyMap<string, [string, AdmittedStorageNamespace]> =
  new Map([
    ['choices.json', ['labs-experiments', 'labs_experiment_choices']],
    ['pending-sync.json', ['labs-experiments', 'labs_experiment_pending_sync']],
    [
      'labs-experiments-cache.json',
      ['feature-flags', 'labs_experiment_availability_cache'],
    ],
  ]);

/** `<data>/{labs-experiments,feature-flags}/<file>`; a `null` root: any parent. */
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

/**
 * The external project imports ledger's cross-process lock file,
 * `<data>/.external-project-imports-locks/external-project-imports.json.lock`
 * (CAN-9912): core-daemon's store alone writes it.
 */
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

/**
 * Workspace script review metadata, `<data>/workspaces/{}/script-actions.json`
 * (CAN-9910): core-daemon's script-actions service alone writes it.
 */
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

/** Whether `targetPath` has a curated row's file name; no data root needed. */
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

/**
 * The curated row `targetPath` belongs to under the data or secure root.
 * A `null` root matches the rows' shapes under any folder. A path that
 * reaches a terminal row through an alias needs the writer's identity check.
 */
export function admittedStorageRowForPath(
  targetPath: string,
  dataRoot: string | null,
  secureDataRoot?: string | null,
  resolvePath?: (path: string) => string,
): AdmittedStorageNamespace | undefined {
  // Bot memory is checked last, so a file shape another row already claims
  // keeps its row and its shape-only refusal in the synchronous writer.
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
  // After the root files: one of their names keeps its shape-only check
  // (a record file is `<delegationId>.json`).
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

/**
 * Legacy shape checks, with root-bound terminal, bot-memory and collection
 * rows. The synchronous writer supplies its native canonical-path port; JS
 * realpath preserves APFS casing.
 */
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
  // Do not extend legacy shape-only refusals to user files named like the new
  // terminal rows, a `bots/<name>/memory` folder, a `collections` folder, an
  // `automations.json` or `automation-runs/*.jsonl` (CAN-9910) file, a
  // `delegation/runs` record (CAN-9909), or `turn-feedback-outbox.json`
  // (CAN-9905), which a user's checkout may well contain: those rows bind to
  // the registered data root. Before canopy-paths registers a root, preserve
  // their prior unfenced behavior; the writer still validates explicit owner
  // claims.
  const dataRoot = registeredCanopyDataRootResolver()?.();
  return dataRoot === undefined
    ? undefined
    : admittedStorageRowForPath(targetPath, dataRoot, undefined, resolvePath);
}

// Loaded on the first candidate write: many suites mock canopy-paths with
// factories that cannot run while atomic-file loads.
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

/** {@link admittedStorageRowForPath} under the resolved Canopy storage roots. */
export async function admittedStorageRowForWrite(
  targetPath: string,
): Promise<AdmittedStorageNamespace | undefined> {
  if (!isAdmittedStorageCandidate(targetPath)) return undefined;
  const loading = (dataRootResolver ??= loadDataRootResolver());
  let roots: StorageRoots;
  try {
    roots = await loading;
  } catch (error) {
    // Refuses this write; a later one retries once canopy-paths registers.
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
    } catch {
      // Unresolved identity must not fence a formerly allowed write.
    }
  }
  return undefined;
}
