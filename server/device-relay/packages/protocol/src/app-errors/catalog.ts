import type { AppErrorCopy, AppErrorRecovery } from './primitives';

export type AppErrorDefinition = {
  readonly copy: Readonly<AppErrorCopy>;
  readonly summary: string;
  readonly status?: string | number;
} & (
  | { kind: 'defect'; recovery?: never }
  | { kind: 'input' | 'external'; recovery: AppErrorRecovery }
);

export const APP_ERROR_CATALOG = {
  'app.unexpected': {
    kind: 'defect',
    copy: {
      title: 'Something went wrong.',
      description: 'Reload to get back to a working state.',
    },
    summary: 'Unexpected application failure',
  },
  'input.not_accepted': {
    kind: 'input',
    recovery: 'fix_first',
    copy: { title: 'Check what you entered.' },
    summary: 'Input was not accepted',
  },
  'input.remote_provider_move_refused': {
    kind: 'input',
    recovery: 'fix_first',
    copy: {
      title: 'This send would move this chat to another provider.',
      description:
        'Change the model or Auto on that computer, or start a new chat.',
    },
    summary: 'Remote send would move a started chat to another provider',
  },
  'input.remote_pipeline_editor_refused': {
    kind: 'input',
    recovery: 'fix_first',
    copy: {
      title: 'The Pipeline Editor takes messages only on this computer.',
      description: 'Open the Pipeline Editor on that computer to use it.',
    },
    summary: 'Remote send to the Pipeline Editor refused',
  },
  'input.remote_edit_refused': {
    kind: 'input',
    recovery: 'fix_first',
    copy: {
      title: "This message can't be edited from another computer.",
      description: 'Edit it on that computer.',
    },
    summary: 'Remote edit that would run with local trust refused',
  },
  'input.remote_sidebar_change_refused': {
    kind: 'input',
    recovery: 'fix_first',
    copy: {
      title: 'The paired session no longer authorizes this change.',
      description: 'Pair with that computer again, then make the change.',
    },
    summary: 'Remote sidebar change refused after its pairing ended',
  },
  'input.remote_plan_change_refused': {
    kind: 'input',
    recovery: 'fix_first',
    copy: {
      title: 'The paired session no longer authorizes this change.',
      description: 'Pair with that computer again, then make the change.',
    },
    summary: 'Remote plan change refused after its pairing ended',
  },
  'input.remote_summary_refresh_refused': {
    kind: 'input',
    recovery: 'fix_first',
    copy: {
      title: 'The paired session no longer authorizes this change.',
      description: 'Pair with that computer again, then make the change.',
    },
    summary: 'Remote summary refresh refused after its pairing ended',
  },
  'input.remote_ignored_file_refused': {
    kind: 'input',
    recovery: 'fix_first',
    copy: {
      title: "This file isn't shown on another computer.",
      description:
        'Git ignores it on that computer, so its contents stay there.',
    },
    summary: 'Remote diff of an ignored file refused',
  },
  'input.remote_delivery_change_refused': {
    kind: 'input',
    recovery: 'fix_first',
    copy: {
      title: 'An agent or workflow on that computer sent this message.',
      description: 'Change or resend it on that computer.',
    },
    summary: "Remote change to a message this computer's agent sent refused",
  },
  'input.worktree_branch_name_invalid': {
    kind: 'input',
    recovery: 'fix_first',
    copy: {
      title: "Git doesn't accept this branch name.",
      description: 'Pick another name.',
    },
    summary: 'Worktree create refused an invalid branch name',
  },
  'app.runtime_unreachable': {
    kind: 'defect',
    copy: {
      title: "Couldn't connect to the agent runtime.",
      description: 'Retry, or switch to another model.',
    },
    summary: 'Bundled agent runtime unreachable',
  },
  'external.runtime_unreachable': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't reach the agent runtime.",
      description: 'Start it or check its connection settings.',
    },
    summary: 'Agent runtime unreachable',
  },
  'external.sync_paused': {
    kind: 'external',
    recovery: 'wait',
    copy: {
      title: 'Sync is paused.',
      description: 'Your work is saved on this device and syncs later.',
    },
    summary: 'Activity sync paused',
  },
  'external.ai_credits_required': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "You're out of credits",
      description: 'Buy more credits to keep going.',
    },
    summary: 'AI Credits billing source unavailable',
    status: 402,
  },
  'external.ai_credits_budget_exhausted': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: 'This chat reached its credits limit.',
      description: 'A new chat starts with a fresh one.',
    },
    summary: 'AI Credits session budget exhausted',
    status: 402,
  },
  'external.ai_credits_access_required': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: 'Chat stopped.',
      description: 'This model is not available for this request.',
    },
    summary: 'AI Credits model access required',
    status: 403,
  },
  'external.ai_credits_owner_unavailable': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "You're no longer in this organization.",
      description:
        "Its credits can't pay for this chat. Ask an org admin to add you back.",
    },
    summary: 'AI Credits work owner membership required',
    status: 403,
  },
  'external.offline': {
    kind: 'external',
    recovery: 'try_again',
    copy: {
      title: "Couldn't reach the network.",
      description: 'Check your connection, then try again.',
    },
    summary: 'Network unavailable',
  },
  'external.local_connection_interrupted': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't receive the full response.",
      description:
        'A proxy, VPN, or security app on the computer running this chat closed the connection. Allow localhost (127.0.0.1) through it.',
    },
    summary: 'Local connection to the model gateway interrupted',
  },
  'external.request_too_large': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: 'This chat is too large to send.',
      description:
        'Its history, including images and files, is over the size limit for one request. Continue in a new chat.',
    },
    summary: 'Model gateway request over the size limit',
  },
  'external.preference_change_unsent': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't save this change.",
      description: 'Refresh your settings before trying again.',
    },
    summary: 'Preference change refused before sending',
  },
  'external.service_unavailable': {
    kind: 'external',
    recovery: 'try_again',
    copy: {
      title: "The service didn't respond.",
      description: 'It may be busy; try again in a moment.',
    },
    summary: 'Service unavailable',
    status: 503,
  },
  'external.background_service_unavailable': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Something's stuck in the background.",
      description:
        "Restart the app to get things working again. Until then, you can't add or change projects.",
    },
    summary: 'Background service unavailable',
  },
  'external.remote_background_service_unavailable': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Something's stuck in the background on the paired computer.",
      description:
        "Restart the app on the paired computer. Until then, you can't add or change projects there.",
    },
    summary: 'Paired computer background service unavailable',
  },
  'external.rate_limited': {
    kind: 'external',
    recovery: 'wait',
    copy: {
      title: 'Too many requests for now.',
      description: 'Wait a little before continuing.',
    },
    summary: 'Rate limited',
    status: 429,
  },
  'external.sign_in_required': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: 'Your sign-in has expired.',
      description: 'Sign in again to continue.',
    },
    summary: 'Authentication required',
    status: 401,
  },
  'external.message_changed': {
    kind: 'external',
    recovery: 'start_over',
    copy: {
      title: 'The message changed.',
      description: 'Review its current status before trying again.',
    },
    summary: 'Delivery row changed since the action began',
    status: 409,
  },
  'external.message_action_in_progress': {
    kind: 'external',
    recovery: 'try_again',
    copy: {
      title: 'Another change to this message is in progress.',
      description: 'Try again in a moment.',
    },
    summary: 'Message action refused while another runs',
    status: 409,
  },
  'external.state_changed': {
    kind: 'external',
    recovery: 'start_over',
    copy: {
      title: 'Something changed since this started.',
      description: 'Refresh and start this step again.',
    },
    summary: 'State changed',
    status: 409,
  },
  'external.project_change_maybe_saved': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: 'This project change may have been saved.',
      description: 'Check the project before trying again.',
    },
    summary: 'Project change may have been saved',
  },
  'external.worktree_branch_rename_maybe_done': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: 'The branch rename may have finished.',
      description: 'Check the branch before trying again.',
    },
    summary: 'Branch rename may have finished',
  },
  'external.worktree_branch_name_taken': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: 'This branch name is already taken.',
      description: 'Pick another name.',
    },
    summary: 'Worktree create refused a branch name that already exists',
  },
  'external.worktree_branch_in_use': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: 'Another worktree has this branch checked out.',
      description: 'Pick another branch, or remove that worktree.',
    },
    summary: 'Worktree create refused a branch checked out elsewhere',
  },
  'external.worktree_branch_not_found': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't find the branch or base you picked.",
      description: 'Check that it still exists, or pick another one.',
    },
    summary: 'Worktree create refused a missing branch or base',
  },
  'external.bot_work_limit': {
    kind: 'external',
    recovery: 'wait',
    copy: {
      title: 'This Bot is already running as many tasks as it can at once.',
      description: 'It can start another when one finishes.',
    },
    summary: "A Bot's start was refused at its work limit",
  },
  'external.bot_work_limit_unreadable': {
    kind: 'external',
    recovery: 'try_again',
    copy: {
      title: "Couldn't check this Bot's running tasks.",
      description: 'Try again in a moment.',
    },
    summary:
      "A Bot's start was refused because its running tasks could not be read",
  },
  'external.worktree_origin_unchecked': {
    kind: 'external',
    recovery: 'try_again',
    copy: {
      title: "Couldn't check the branch on origin.",
      description: 'Try again when origin is reachable.',
    },
    summary:
      "Worktree create or repair refused a branch whose origin couldn't be checked",
  },
  'external.worktree_branch_changed': {
    kind: 'external',
    recovery: 'start_over',
    copy: {
      title: "Couldn't remove this worktree.",
      description:
        'Its branch changed after you confirmed. Check the branch, then confirm again.',
    },
    summary: 'Worktree branch changed',
    status: 409,
  },
  'external.worktree_recovery_required': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't remove this worktree.",
      description: 'The previous removal needs review.',
    },
    summary: 'Worktree recovery required',
  },
  'external.worktree_recovery_retryable': {
    kind: 'external',
    recovery: 'try_again',
    copy: {
      title: "Couldn't remove this worktree.",
      description: "The previous removal didn't finish.",
    },
    summary: 'Worktree recovery retryable',
  },
  'external.worktree_recovery_cleanup': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't remove this worktree.",
      description: "The archive was saved, but cleanup didn't finish.",
    },
    summary: 'Worktree recovery cleanup',
  },
  'external.worktree_recovery_unreadable': {
    kind: 'external',
    recovery: 'fix_first',
    copy: { title: "Couldn't check the previous removal." },
    summary: 'Worktree recovery unreadable',
  },
  'external.disk_full': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "There isn't enough disk space.",
      description: 'Free up space, then continue.',
    },
    summary: 'Disk full',
    status: 'ENOSPC',
  },
  'external.removal_not_permitted': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't remove the remaining files.",
      description:
        'Check file permissions or immutable flags, then try again. The remaining files were kept.',
    },
    summary: 'File removal not permitted by the operating system',
    status: 'EPERM',
  },
  'external.chat_history_link_outside': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't delete this chat history.",
      description:
        "One of its files links outside the app's data folder. Remove the link, then try again.",
    },
    summary: 'Chat history file links outside the data folder',
  },
  'external.mcp_server_removal_refused': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't remove this MCP server safely, so nothing changed.",
      description: 'Use Repair to check it, then remove it.',
    },
    summary: 'MCP server removal refused before any change',
  },
  'external.mcp_refs_move_incomplete': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't move every project and chat to the new MCP server.",
      description:
        'Some may still use the old one. Check them before you change it again.',
    },
    summary: 'MCP reference move incomplete',
  },
  'external.mcp_server_retirement_incomplete': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't finish removing the old MCP server.",
      description:
        "Projects and chats now use the new one. Use Repair to check what's left.",
    },
    summary: 'Old MCP server removal incomplete after its references moved',
  },
  'external.mcp_server_sign_in_not_cleared': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Deleted this MCP server, but couldn't clear its saved sign-in.",
      description: 'Its saved sign-in may still be stored on this computer.',
    },
    summary: 'MCP server deleted; its sign-ins were not cleared after it',
  },
  'external.mcp_server_delete_incomplete': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't finish deleting this MCP server.",
      description: "Use Repair to check what's left.",
    },
    summary: 'MCP server delete stopped before it finished',
  },
  'external.shared_plugin_version_unavailable': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "This plugin isn't installed.",
      description: "The version the share names couldn't be downloaded.",
    },
    summary: 'Shared plugin pinned version unavailable',
  },
  'external.shared_plugin_not_installed': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "This share uses a plugin that isn't installed here.",
      description: 'Install the share to add it.',
    },
    summary: 'Shared preset plugin not installed locally',
  },
  'external.file_comment_unchangeable': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't change the comments on this file.",
      description:
        "Comments on a file outside the project's folders can't be changed.",
    },
    summary: 'File comment change refused for a file outside the project',
  },
  'external.worktree_combine_unavailable': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Worktrees can't be combined from another computer.",
      description:
        'Your chats stay where they are. Combine the worktrees on the computer that has them.',
    },
    summary: 'Worktree Combine refused for a Remote Control controller',
  },
  'external.chat_message_saved_not_sent': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: 'Your message is in this chat but was not sent.',
      description: 'Send it as a new message.',
    },
    summary: 'Chat message was saved but never reached the agent',
  },
  'external.chat_message_not_sent': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: 'Your message was not sent.',
      description: 'It is not in this chat. Send it as a new message.',
    },
    summary: 'Chat message was held back and never reached the agent',
  },
  'external.chat_message_delivery_unknown': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't confirm whether your message was sent.",
      description: 'Check the chat before sending it again.',
    },
    summary: 'Chat message may have reached the agent',
  },
  'external.chat_unread': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "This chat couldn't be read just now.",
      description: "Your message wasn't sent to the agent. Try again.",
    },
    summary: 'Chat send refused while the stored chat is unreadable',
  },
  'external.chat_history_owed': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title:
        "This chat's earlier messages can't go to its new agent while its tools are off.",
      description:
        "Nothing was sent. Turn the chat's tools on, then send again.",
    },
    summary: 'Tools-off chat send refused while its history is owed',
  },
  'external.chat_history_owed_until_back': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title:
        "This chat's earlier messages can't go to its new agent while its tools are off.",
      description:
        "Nothing was sent. Turn the chat's tools on, or switch back to its earlier agent.",
    },
    summary: 'Tools-off chat send refused until the chat switches back',
  },
  'external.chat_plugins_unread': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "This chat's plugins couldn't be read just now.",
      description: 'Nothing was saved. Try again.',
    },
    summary: 'Chat plugin save refused while the stored plugins are unreadable',
  },
  'external.worktree_message_queued': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: 'A chat in this worktree has a queued message.',
      description: 'Send or remove it, then try again.',
    },
    summary: 'Worktree change refused while a chat has a queued message',
  },
  'external.worktree_chats_unchecked': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't check whether chats are still running in this worktree.",
      description: 'Try again.',
    },
    summary: 'Worktree change refused without an answer about its chats',
  },
  'external.remote_request_timed_out': {
    kind: 'external',
    recovery: 'try_again',
    copy: {
      title: "The other computer didn't answer in time.",
      description: 'Check that it is awake, then try again.',
    },
    summary: 'Paired computer call timed out',
  },
  'external.sign_in_timed_out': {
    kind: 'external',
    recovery: 'try_again',
    copy: {
      title: 'Sign-in timed out.',
      description: "It wasn't finished in your browser in time.",
    },
    summary: 'Browser sign-in timed out',
  },
  'external.sign_in_incomplete': {
    kind: 'external',
    recovery: 'try_again',
    copy: {
      title: "Sign-in didn't finish.",
      description: 'Try again, and finish every step in your browser.',
    },
    summary: 'Browser sign-in ended without signing in',
  },
  'external.browser_unavailable': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't open a web browser.",
      description:
        'Set a default browser in your system settings, then try again.',
    },
    summary: 'System browser could not be opened',
  },
  'external.local_page_browser_unavailable': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't open this file in a web browser.",
      description:
        'Set a default web browser in your system settings, then try again.',
    },
    summary: 'Local page could not be opened in the default web browser',
  },
  'external.local_page_folder_too_large': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "This page's folder is too large to open in your web browser.",
      description: 'Move the page to a smaller folder, then try again.',
    },
    summary: 'Local page folder exceeded the snap browser copy limits',
  },
  'external.sign_in_launch_failed': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't start the sign-in program.",
      description:
        'Security software may have blocked it, or it may be missing. Allow or reinstall it, then try again.',
    },
    summary: 'Sign-in program failed to launch',
  },
  'external.sign_in_start_unavailable': {
    kind: 'external',
    recovery: 'try_again',
    copy: {
      title: "Couldn't start the login.",
      description:
        "The app's background service couldn't start it. Try again in a moment.",
    },
    summary: 'Login refused before it started',
  },
  'external.github_token_locked': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't read your saved GitHub token.",
      description:
        "Your system's credential store is locked. Unlock it, then push again.",
    },
    summary: 'Saved GitHub token locked',
  },
  'external.git_environment_too_large': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't run this Git action.",
      description:
        "The app's environment variables are too many or too large to pass to Git, so nothing ran. Remove unused ones or shorten long values, then restart the app.",
    },
    summary: 'Git environment over the host execution limits',
  },
  'external.sign_in_declined': {
    kind: 'external',
    recovery: 'try_again',
    copy: {
      title: 'Sign-in was declined.',
      description: 'Connect again and approve access to continue.',
    },
    summary: 'Device sign-in declined',
  },
  'external.sign_in_code_expired': {
    kind: 'external',
    recovery: 'try_again',
    copy: {
      title: 'The sign-in code expired.',
      description: 'Connect again to get a new code.',
    },
    summary: 'Device sign-in code expired',
  },
  'external.setup_in_progress': {
    kind: 'external',
    recovery: 'wait',
    copy: {
      title: 'Another connection change is in progress.',
      description: 'Wait for it to finish, or cancel it, then try again.',
    },
    summary: 'Provider connection change refused while another runs',
    status: 409,
  },
  'external.credential_store_unavailable': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "Couldn't save the sign-in on this device.",
      description:
        "Your system's credential store is unavailable or locked. Unlock it, then try again.",
    },
    summary: 'Sign-in could not be saved to the credential store',
  },
  'external.copilot_access_required': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "This GitHub account doesn't have Copilot access.",
      description:
        'Connect an account with a Copilot plan, or choose another provider.',
    },
    summary: 'GitHub account has no Copilot access',
  },
  'external.copilot_policy_blocked': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: 'An organization policy blocks Copilot CLI for this account.',
      description:
        "Ask an organization owner to enable Copilot CLI in the organization's Copilot policies, then connect again.",
    },
    summary: 'Copilot CLI blocked by organization policy',
  },
  'external.copilot_unavailable': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "GitHub Copilot isn't available on this device.",
      description: 'Choose another provider.',
    },
    summary: 'Copilot runtime or sign-in not offered on this device',
  },
} as const satisfies Record<string, AppErrorDefinition>;

for (const definition of Object.values(APP_ERROR_CATALOG)) {
  Object.freeze(definition.copy);
  Object.freeze(definition);
}
Object.freeze(APP_ERROR_CATALOG);

export type AppErrorCode = keyof typeof APP_ERROR_CATALOG;
export const APP_ERROR_CODES: readonly AppErrorCode[] = Object.freeze(
  Object.keys(APP_ERROR_CATALOG).filter(isAppErrorCode),
);

export function isAppErrorCode(value: unknown): value is AppErrorCode {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(APP_ERROR_CATALOG, value)
  );
}

export function getAppErrorDefinition(code: AppErrorCode): AppErrorDefinition {
  return APP_ERROR_CATALOG[code];
}

const REMOTE_DISPLAY_APP_ERROR_CODES: ReadonlySet<string> =
  new Set<AppErrorCode>([
    'input.remote_provider_move_refused',
    'input.remote_pipeline_editor_refused',
    'input.remote_sidebar_change_refused',
    'input.remote_plan_change_refused',
    'input.remote_summary_refresh_refused',
    'input.remote_ignored_file_refused',
    'input.remote_delivery_change_refused',
    'external.remote_background_service_unavailable',
    'input.not_accepted',
    'external.state_changed',
    'external.message_action_in_progress',
    'external.message_changed',
    'external.service_unavailable',
    'external.rate_limited',
    'external.worktree_branch_changed',
    'external.worktree_recovery_required',
    'external.worktree_recovery_retryable',
    'external.worktree_recovery_cleanup',
    'external.worktree_recovery_unreadable',
    'external.removal_not_permitted',
    'external.chat_history_link_outside',
    'external.mcp_server_retirement_incomplete',
  ]);

export function remoteDisplayAppErrorCode(
  value: unknown,
): AppErrorCode | undefined {
  return isAppErrorCode(value) && REMOTE_DISPLAY_APP_ERROR_CODES.has(value)
    ? value
    : undefined;
}
