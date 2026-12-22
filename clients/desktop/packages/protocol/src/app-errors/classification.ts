import type { AppErrorCode } from './catalog';
import type { AppErrorCopy } from './primitives';

const marker = Symbol.for('canopy.appErrorClassification');

type ClassificationOptions<Code extends AppErrorCode> = {
  source?: string;
} & (Code extends 'input.not_accepted'
  ? { copy?: AppErrorCopy }
  : { copy?: never }) &
  (Code extends 'external.rate_limited'
    ? { retryAt?: number }
    : { retryAt?: never });

export interface ErrorClassification {
  code: AppErrorCode;
  source?: string;
  retryAt?: number;
  copy?: AppErrorCopy;
}

/** Mark at the trusted source, without replacing or enumerably changing it. */
export function classifyError<ErrorValue, Code extends AppErrorCode>(
  error: ErrorValue,
  code: Code,
  options?: ClassificationOptions<Code>,
): ErrorValue {
  try {
    if (
      (typeof error === 'object' && error !== null) ||
      typeof error === 'function'
    ) {
      Object.defineProperty(error, marker, {
        value: { ...options, code },
        enumerable: false,
        configurable: true,
      });
    }
  } catch {
    // Frozen objects and hostile proxies still propagate unchanged.
  }
  return error;
}

/** Outermost usable marker wins; inspect the value and at most four causes.
 * Validation belongs to the consumer so this module never loads the catalog
 * or Zod into runtime-light protocol entrypoints. */
export function readErrorClassification(
  error: unknown,
  usable: (
    value: unknown,
  ) => value is ErrorClassification = usableClassification,
): ErrorClassification | undefined {
  const visited = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth <= 4; depth++) {
    if (
      (typeof current !== 'object' || current === null) &&
      typeof current !== 'function'
    )
      break;
    if (visited.has(current)) break;
    visited.add(current);
    try {
      const candidate: unknown = Reflect.get(current, marker);
      if (usable(candidate)) return candidate;
    } catch {
      // An unusable marker does not hide a usable cause.
    }
    try {
      current = Reflect.get(current, 'cause');
    } catch {
      break;
    }
  }
  return undefined;
}

// Exhaustive, type-checked code membership without loading the runtime catalog.
const classificationCodes: Record<AppErrorCode, true> = {
  'app.unexpected': true,
  'app.runtime_unreachable': true,
  'input.not_accepted': true,
  'input.remote_provider_move_refused': true,
  'input.remote_pipeline_editor_refused': true,
  'input.remote_edit_refused': true,
  'input.remote_sidebar_change_refused': true,
  'input.remote_plan_change_refused': true,
  'input.remote_summary_refresh_refused': true,
  'input.remote_ignored_file_refused': true,
  'input.remote_delivery_change_refused': true,
  'input.worktree_branch_name_invalid': true,
  'external.ai_credits_required': true,
  'external.ai_credits_budget_exhausted': true,
  'external.ai_credits_access_required': true,
  'external.ai_credits_owner_unavailable': true,
  'external.local_connection_interrupted': true,
  'external.request_too_large': true,
  'external.offline': true,
  'external.preference_change_unsent': true,
  'external.service_unavailable': true,
  'external.background_service_unavailable': true,
  'external.remote_background_service_unavailable': true,
  'external.rate_limited': true,
  'external.sign_in_required': true,
  'external.state_changed': true,
  'external.project_change_maybe_saved': true,
  'external.worktree_branch_rename_maybe_done': true,
  'external.message_action_in_progress': true,
  'external.message_changed': true,
  'external.disk_full': true,
  'external.removal_not_permitted': true,
  'external.runtime_unreachable': true,
  'external.sync_paused': true,
  'external.worktree_branch_name_taken': true,
  'external.worktree_branch_in_use': true,
  'external.bot_work_limit': true,
  'external.bot_work_limit_unreadable': true,
  'external.sign_in_start_unavailable': true,
  'external.worktree_branch_not_found': true,
  'external.worktree_branch_changed': true,
  'external.worktree_recovery_required': true,
  'external.worktree_recovery_retryable': true,
  'external.worktree_recovery_cleanup': true,
  'external.worktree_recovery_unreadable': true,
  'external.chat_history_link_outside': true,
  'external.mcp_server_removal_refused': true,
  'external.mcp_refs_move_incomplete': true,
  'external.mcp_server_retirement_incomplete': true,
  'external.mcp_server_delete_incomplete': true,
  'external.mcp_server_sign_in_not_cleared': true,
  'external.shared_plugin_version_unavailable': true,
  'external.shared_plugin_not_installed': true,
  'external.file_comment_unchangeable': true,
  'external.remote_request_timed_out': true,
  'external.sign_in_timed_out': true,
  'external.sign_in_incomplete': true,
  'external.browser_unavailable': true,
  'external.local_page_browser_unavailable': true,
  'external.local_page_folder_too_large': true,
  'external.sign_in_launch_failed': true,
  'external.github_token_locked': true,
  'external.git_environment_too_large': true,
  'external.sign_in_declined': true,
  'external.sign_in_code_expired': true,
  'external.setup_in_progress': true,
  'external.credential_store_unavailable': true,
  'external.copilot_access_required': true,
  'external.copilot_policy_blocked': true,
  'external.copilot_unavailable': true,
};

function usableClassification(value: unknown): value is ErrorClassification {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('code' in value) ||
    typeof value.code !== 'string' ||
    !Object.prototype.hasOwnProperty.call(classificationCodes, value.code)
  )
    return false;
  if (
    'source' in value &&
    value.source !== undefined &&
    (typeof value.source !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value.source))
  )
    return false;
  if (
    'retryAt' in value &&
    value.retryAt !== undefined &&
    (value.code !== 'external.rate_limited' ||
      typeof value.retryAt !== 'number' ||
      !Number.isFinite(value.retryAt) ||
      value.retryAt <= 0 ||
      value.retryAt > Number.MAX_SAFE_INTEGER)
  )
    return false;
  if ('copy' in value && value.copy !== undefined) {
    if (
      value.code !== 'input.not_accepted' ||
      typeof value.copy !== 'object' ||
      value.copy === null ||
      !('title' in value.copy) ||
      typeof value.copy.title !== 'string' ||
      value.copy.title.length < 1 ||
      value.copy.title.length > 256
    )
      return false;
    if (
      'description' in value.copy &&
      value.copy.description !== undefined &&
      (typeof value.copy.description !== 'string' ||
        value.copy.description.length < 1 ||
        value.copy.description.length > 1024)
    )
      return false;
  }
  return Object.keys(value).every((key): boolean =>
    ['code', 'source', 'retryAt', 'copy'].includes(key),
  );
}

export function validRetryAt(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= Number.MAX_SAFE_INTEGER
    ? Math.round(value)
    : undefined;
}
