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
  // Another device's send refused because it would move a started chat to
  // another provider, for a controller that doesn't read `refusedSend`
  // (CAN-8169). Fixed copy, so the instruction survives stable conversion.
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
  // Another device's send to the Pipeline Editor, which takes messages only
  // on this computer (CAN-7877). Fixed copy, so the reason survives stable
  // conversion.
  'input.remote_pipeline_editor_refused': {
    kind: 'input',
    recovery: 'fix_first',
    copy: {
      title: 'The Pipeline Editor takes messages only on this computer.',
      description: 'Open the Pipeline Editor on that computer to use it.',
    },
    summary: 'Remote send to the Pipeline Editor refused',
  },
  // Another device's edit of a queued message that would run with this
  // computer's trust: a terminal's retained input, which keeps its agent's
  // attribution, or an automation row carrying a write grant (CAN-8585).
  // Fixed copy, so the reason survives stable conversion.
  'input.remote_edit_refused': {
    kind: 'input',
    recovery: 'fix_first',
    copy: {
      title: "This message can't be edited from another computer.",
      description: 'Edit it on that computer.',
    },
    summary: 'Remote edit that would run with local trust refused',
  },
  // Another device's sidebar edit whose pairing ended before it committed
  // (CAN-8093). Fixed copy, so the reason survives stable conversion.
  'input.remote_sidebar_change_refused': {
    kind: 'input',
    recovery: 'fix_first',
    copy: {
      title: 'The paired session no longer authorizes this change.',
      description: 'Pair with that computer again, then make the change.',
    },
    summary: 'Remote sidebar change refused after its pairing ended',
  },
  // Another device's tracked plan update or delete whose pairing ended before
  // it was written (CAN-8632).
  'input.remote_plan_change_refused': {
    kind: 'input',
    recovery: 'fix_first',
    copy: {
      title: 'The paired session no longer authorizes this change.',
      description: 'Pair with that computer again, then make the change.',
    },
    summary: 'Remote plan change refused after its pairing ended',
  },
  // Another device's Summary Refresh whose pairing ended before its run was
  // scheduled here (CAN-8903).
  'input.remote_summary_refresh_refused': {
    kind: 'input',
    recovery: 'fix_first',
    copy: {
      title: 'The paired session no longer authorizes this change.',
      description: 'Pair with that computer again, then make the change.',
    },
    summary: 'Remote summary refresh refused after its pairing ended',
  },
  // Another device's diff of a file Git ignores on this computer, such as a
  // local .env (CAN-8685). Fixed copy, so the reason survives stable
  // conversion.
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
  // Another device's resend, edit or draft of a message an agent, automation
  // or watcher on this computer sent (CAN-8710). Fixed copy, so the reason
  // survives stable conversion.
  'input.remote_delivery_change_refused': {
    kind: 'input',
    recovery: 'fix_first',
    copy: {
      title: 'An agent or workflow on that computer sent this message.',
      description: 'Change or resend it on that computer.',
    },
    summary: "Remote change to a message this computer's agent sent refused",
  },
  // Worktree create refusals (CAN-9854): fixed copy that never repeats the
  // branch or a path. `WorktreeCreationRefusedError` picks the code.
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
  // CAN-9084: the local loopback between the harness and the app's gateway
  // proxy closed mid-stream. Shown on web transcripts too, so the copy names
  // the computer running the chat, not "this computer".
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
  // CAN-10317: a model gateway refused a request body over its size limit,
  // usually a chat's images and files. Resending the same history fails the
  // same way, so the recovery is a new chat. Names no payer: the limit is the
  // same for AI Credits and an organization's own AI gateway.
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
  // Only for a change refused before sending. A lost reply proves less.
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
  // CAN-7137: a write refused because the background service (Core) is
  // unavailable for the rest of this run. Only a relaunch reconnects it, so
  // the copy says Restart instead of the generic Reload.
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
  // CAN-10254: the paired computer's background service refused a call from
  // this controller. Only a relaunch there reconnects it, so the copy sends
  // the person to that computer and this one offers no Restart app.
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
  // A delivery row changed since the revision an action named (CAN-8921):
  // the one refusal that moves a controller's editor base. Its copy is the
  // host's own text, so it reads the same over Remote Control.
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
  // A delivery row another action is changing right now (CAN-8921). Unlike
  // `external.state_changed`, the row may not have changed, so an editor
  // keeps its base.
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
  // A project save main sent without a definite answer, or one whose later
  // part failed after an earlier part committed (CAN-10226). Refresh first:
  // the same change made again could apply twice.
  'external.project_change_maybe_saved': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: 'This project change may have been saved.',
      description: 'Check the project before trying again.',
    },
    summary: 'Project change may have been saved',
  },
  // A branch rename main sent to the daemon without a definite answer
  // (CAN-10399). Check first: it may already have renamed the branch.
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
  // CAN-10101: a Bot's start refused by its work limit (CAN-10092).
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
  // MCP reference rewrite failures (CAN-8603), routed from their operation
  // codes by `operation-codes.ts`. Never Try again: the rewrite may have moved
  // some references, and its retry directive is always `never`.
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
  // A device MCP server delete that a step stopped (CAN-8607, CAN-10242).
  // Kept as fix_first: the delete's retry directive is `never`. The daemon
  // removes the server before main clears its sign-ins, so
  // `sign_in_not_cleared` means "removed; sign-in not cleared".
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
  // Expected share-install refusals (CAN-10090), classified by main's IPC
  // rejection mapping. Nothing was installed. The pinned-version copy joined
  // equals the sentence the importer throws (SHARED_PLUGIN_PIN_UNAVAILABLE).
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
  // A file comment change main refused for good (CAN-9927), routed from its
  // operation code by `operation-codes.ts`. Nothing was written.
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
  // A paired computer that stayed connected but didn't answer a call in time
  // (CAN-8536). A change may still have been made there.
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
  // A provider's browser sign-in ended without a session, before any
  // deadline: the CLI exited on its own, or the person stopped partway
  // (CAN-8343).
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
  // A local `file:` page opened from the in-app browser. CAN-9149's copy:
  // the page opens in the default web browser, never the file's own handler.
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
  // Linux snap browsers get a bounded copy of the page's folder; a smaller
  // folder fixes this, a different default browser does not.
  'external.local_page_folder_too_large': {
    kind: 'external',
    recovery: 'fix_first',
    copy: {
      title: "This page's folder is too large to open in your web browser.",
      description: 'Move the page to a smaller folder, then try again.',
    },
    summary: 'Local page folder exceeded the snap browser copy limits',
  },
  // OpenCode's sign-in program is installed separately, so the copy must not
  // assume the app ships the program (CAN-6895).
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
  // CAN-10731: the background service refused to start a provider login
  // before anything launched (its route, owner connection or host channel
  // wasn't ready). Nothing to fix by hand; a new attempt may start.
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
  // CAN-4731: the daemon's push refuses while the vault holding the saved
  // GitHub token is locked, rather than push under another identity.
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
  // CAN-10730: main refuses a daemon Git request before sending it when its
  // own environment exceeds the host execution limits. The fix is on the
  // computer running Git, so the code stays out of the remote display set,
  // and the copy never names a variable or value.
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
  // Provider connection outcomes (CAN-7884). A provider row shows only the
  // title, so each title names the outcome on its own. The provider-neutral
  // codes fit any device-code sign-in; the Copilot ones name its plan,
  // policy and runtime.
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

/**
 * Codes a paired computer's failure may show here with this computer's copy
 * (CAN-8365). Deny by default: any other code, including one added to the
 * catalog later, arrives as that computer's text with no code.
 *
 * Before adding a code, check two things across the desktop renderer,
 * `ui-app`, `app-state`, `ui-shared`, `app-core`, `ipc-canopy-client` and
 * `apps/web`:
 * - Handlers. Nothing may act on this computer for the code beyond showing
 *   it, or rerunning the caller's own call (StatusBlocks' Try again and
 *   Start over), which goes back to the paired computer. The one code-keyed
 *   local action today is Restart app for
 *   `external.background_service_unavailable` (DesktopErrorBanner,
 *   AddRepoModal, ChatProjectSettingsModal): it would relaunch this computer
 *   for the other one's outage, so the controlling desktop's main shows that
 *   code as `external.remote_background_service_unavailable` instead.
 * - Copy. It must read true on either computer. "Sign in again", "Buy more
 *   credits", "Check your connection", "Free up space", "Set a default
 *   browser" and "Reload" all point at the computer showing them, so the
 *   sign-in, credits, offline, disk, browser and defect codes stay text.
 */
const REMOTE_DISPLAY_APP_ERROR_CODES: ReadonlySet<string> =
  new Set<AppErrorCode>([
    // Written for the controller: "on that computer", "pair again".
    'input.remote_provider_move_refused',
    'input.remote_pipeline_editor_refused',
    'input.remote_sidebar_change_refused',
    'input.remote_plan_change_refused',
    'input.remote_summary_refresh_refused',
    'input.remote_ignored_file_refused',
    'input.remote_delivery_change_refused',
    // Mapped here from the host's `external.background_service_unavailable`,
    // whose Restart app would act on this computer (CAN-10254).
    'external.remote_background_service_unavailable',
    // About the request; branch rename reads it as a name conflict.
    'input.not_accepted',
    // About the shared state or service; Start over or Try again reruns the
    // remote call. No `retryAt` crosses, so rate limiting shows no countdown.
    'external.state_changed',
    'external.message_action_in_progress',
    'external.message_changed',
    'external.service_unavailable',
    'external.rate_limited',
    // About the paired computer's worktree or chat files shown here.
    'external.worktree_branch_changed',
    'external.worktree_recovery_required',
    'external.worktree_recovery_retryable',
    'external.worktree_recovery_cleanup',
    'external.worktree_recovery_unreadable',
    'external.removal_not_permitted',
    'external.chat_history_link_outside',
    // The paired computer's MCP retire; the move flow re-sends it on this
    // code (CAN-10706), and its copy matches the host's text.
    'external.mcp_server_retirement_incomplete',
  ]);

/** A paired computer's app error code this computer may show, if it is one. */
export function remoteDisplayAppErrorCode(
  value: unknown,
): AppErrorCode | undefined {
  return isAppErrorCode(value) && REMOTE_DISPLAY_APP_ERROR_CODES.has(value)
    ? value
    : undefined;
}
