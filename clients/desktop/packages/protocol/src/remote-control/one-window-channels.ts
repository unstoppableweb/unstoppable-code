import { isCodexSpeed } from '../automations';
import { PersistedToolOutputReferenceSchema } from '../canopy-core/core/chat/transcript';
import { CoreChatVisualReferenceSchema } from '../canopy-core/core/chat/visual';
import { isChatThinkingLevel } from '../thinking';
import { isAuthorityQualifiedId } from '../authority-qualified-id';
import {
  RemoteControlDelegationBlocksRequestSchema,
  RemoteControlDelegationContentRequestSchema,
  RemoteControlDelegationPageRequestSchema,
} from './delegation-reads';
import {
  isBotProjectId,
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  STANDALONE_CHAT_PROJECT_ID,
} from '../chat-targets';
import { MUTATION_FENCE_RESERVED_WORKSPACE_IDS } from '../canopy-core/core/mutationFence/registry';
import {
  PLAN_EXIT_APPROVAL_MESSAGE,
  PLAN_PROPOSAL_APPROVAL_MESSAGE,
  TrackedPlanImplementationInputSchema,
} from '../canopy-core/chat-plan-review';
import { isRemoteControlPlanReviewSource } from './shell';
import {
  isHostedAnswers,
  isHostedId,
  isHostedPluginSelections,
} from './hosted-channels';
import {
  isSidebarItemGroupColor,
  isSidebarItemGroupId,
  SIDEBAR_ITEM_GROUP_NAME_LIMIT,
} from '../sidebar/sidebar-item-groups';
import {
  isDeliveryEditToken,
  type ChatInputDeliveryAction,
} from './shell/input-delivery';
import {
  DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION,
  DESKTOP_ONE_WINDOW_MODE,
  type HelloParams,
  type HelloResult,
  type RemoteVersion,
} from './session';

/**
 * The reviewed channels a desktop controller in one-window mode may use
 * (CAN-7758): the main window of one computer showing the tasks and chats of
 * several paired computers, which update at different times. Such a
 * controller is admitted from a version floor instead of an exact protocol
 * match (`DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION`), so the host serves it
 * these channels and nothing else: invokes, sends, push forwarding and bridge
 * replay. The separate window per computer keeps the exact match and every
 * `tunnel` channel. See docs/remote-control-protocol.md, "One-window desktop
 * controllers".
 *
 * The list is a security boundary: once the separate window is removed
 * (CAN-7792) it is everything another desktop can reach on this computer.
 * Each group is a capability the host announces in
 * `HelloResult.features.oneWindow.capabilities`, so a controller can switch a
 * feature off for a computer that lacks it. The rules:
 *
 * - A channel joins in its own reviewed change, under a new capability when
 *   the feature it serves is new, so an older host simply does not announce
 *   it. Never move a channel between capabilities.
 * - A channel that changes anything joins only with an exact allowlist of the
 *   fields it may carry, checked on the host before replay.
 * - A channel leaves only when the floor is raised past every host that
 *   serves it, with the reason beside the floor.
 * - New features go to core operations with per-operation versions, not
 *   here, once the core route exists for them.
 * - Every entry's capability, field allowlist and types are recorded
 *   (CAN-7763): after a change, run
 *   `pnpm run remote-control:controller-shapes:write`, and follow
 *   `check:remote-control-controller-shapes` for a change an older computer
 *   would see.
 *
 * The `sidebar`, `chats`, `composer` and `approvals` capabilities are
 * read-only: what the desktop chat backend (`stores/chat/backend.ts`) and the
 * sidebar read and follow (CAN-7758). So is `pluginCatalog`, whose read names
 * only its project (CAN-8379), and `changes`, whose reads name a path and
 * are held to their fields (CAN-7777). The `createChat`, `send`,
 * `answerApprovals`, `answerQuestions`, `settings`, `readState`, `modes`,
 * `queue`, `queueEdit`, `queueRunNow`, `planResolution` and `summaryRefresh` capabilities change things, and every call in them
 * carries only the fields of its allowlist
 * (`ONE_WINDOW_REQUEST_FIELDS`, `ONE_WINDOW_CHAT_COMMAND_FIELDS`; CAN-7854,
 * CAN-7865, CAN-7866, CAN-8142, CAN-8532); a call that changes anything and has no allowlist is
 * refused. Comments name the backend member each
 * channel serves.
 */
export const ONE_WINDOW_CAPABILITY_CHANNELS = {
  /** The sidebar's projects, tasks and chats with their live state. */
  sidebar: [
    // The session snapshot the sidebar renders, and its stale signal.
    'desktop:session-snapshot',
    'desktop:session-snapshot-stale',
  ],
  /**
   * A task's chat list, transcript, queue and live events. Reading a chat's
   * state runs the host's own chat recovery for it, as it does for this
   * computer's windows and for browser and phone controllers, which call the
   * same handlers: it settles state that is already this computer's and
   * resumes only work someone already queued here, never new work.
   */
  chats: [
    // chat.loadTabs and chat.activeSessions: a worktree's chats and which run.
    'chat:load-tabs',
    'chat:active-sessions',
    // chat.getState, chat.onStateChanged, chat.setStateScopes: chat state for
    // the scopes the window declares, and its pushes for those scopes only.
    // The declaration only filters this session's own pushes.
    'chat:get-state',
    'chat:state-changed',
    'chat:set-state-scopes',
    // chat.getTranscriptPage and chat.onChatEvent: the transcript and its live
    // events; chat:set-interest limits text deltas to the chats on screen.
    'chat:get-transcript-page',
    'chat:event',
    'chat:set-interest',
    // chat.getChatQueueSnapshot and chat.onChatQueueUpdated: the queue, read.
    'chat:queue-get-snapshot',
    'chat:queue-updated',
  ],
  /** What the composer shows: the model catalog and the approval mode. */
  composer: [
    // The model catalog the picker lists, read without options: `probe`
    // and `recheck` start provider discovery, so they are refused.
    'model-registry:get',
    // approvals.getResolvedDefault: the chat's approval mode, read only.
    'approval:resolved-default',
  ],
  /** Tool approval requests, shown on the controlling computer. */
  approvals: [
    // approvals.onRequest, onCancelled, onAutoResolved and pendingRequests.
    // Answering them is its own capability, `answerApprovals`.
    'approval:request',
    'approval:cancelled',
    'approval:auto-resolved',
    'approval:pending-requests',
  ],
  /** Start a new chat on the host with that computer's defaults (CAN-7907). */
  createChat: ['chat:command'],
  /** Send and stop (CAN-7854). */
  send: [
    // chat.command for the store's typed commands, each held to its
    // reviewed fields. A send is its chat.send_message, which takes the
    // session, model and settings from this computer's saved chat, as a
    // hosted controller's send does. The older chat:send-message stays off:
    // it takes them from the caller, so a send without them would start the
    // provider conversation over.
    'chat:command',
    // chat.cancel: Stop of the named turn, which ends only the running
    // turn and sends no input. Its pairing re-check after the session's
    // lock, and the release of the next queued message when that turn ends,
    // move with the queue's writes and dispatches to CAN-7877. The queue's
    // own actions are the `queue` capability (CAN-8532).
    'chat:cancel',
  ],
  /**
   * Answer or dismiss a chat's tool approval (CAN-7865). The host settles a
   * remote response only for an approval that belongs to a chat, builds a
   * "for this session" rule from the request itself, never from the caller,
   * and refuses project and global rules and any allow of a secret prompt.
   */
  answerApprovals: [
    // approvals.respond: Allow or Deny, once or for this session.
    'approval:respond',
    // approvals.dismiss: Deny once, with no message.
    'approval:dismiss',
  ],
  /**
   * Answer a chat's question (CAN-7865): chat.answer_question, held to the
   * hosted answer's bounds. A blocking answer commits only while the
   * session's pairing holds (CAN-7877), and the host refuses a remote answer
   * to a secret or person-only question. Its dismissal stays off (CAN-7767).
   */
  answerQuestions: ['chat:command'],
  /**
   * A chat's model, Auto and plugin selections (CAN-7868). The host takes a
   * started chat's harness lock from the saved chat for every remote caller
   * and moves it to another provider only on `providerSwitchConfirmed`; it
   * refuses a remote Auto for a started chat Auto would move to another
   * provider; and a patch's selections, which can't carry this computer's
   * MCP auth routes, keep the saved ones.
   */
  settings: ['chat:model-change', 'chat:command'],
  // The approval mode (approval:mode-set) stays off: it writes this
  // computer's default for every chat.
  /**
   * A chat's unread and attention markers (CAN-7866): chat.mark_read,
   * chat.mark_unread and chat.dismiss_attention. A read or attention
   * acknowledgement names what it saw of the chat: its marker revision
   * (`attentionVersion`), which the host moves at every raise of either
   * marker, and its committed transcript revision (`transcriptRevision`).
   * The host clears only when both still match, so a late acknowledgement
   * never clears a marker raised after it, and a raise the marker misses
   * fails closed. Each commits only while the session's pairing holds.
   */
  readState: ['chat:command'],
  /**
   * A chat's thinking level and Codex speed (CAN-8142), as a
   * chat.patch_tab_settings that sets exactly one of them. The host runs it
   * through the same settings host as this computer's own setters: under the
   * chat's settings lock, committed only while the session's pairing holds,
   * then applied to the live session. It refuses both for a chat whose Claude
   * terminal, visible or auto-mode, has a live process (it takes them only
   * by relaunching), and a speed for a chat not on Codex. The thinking and
   * speed setter channels themselves stay off. Plan mode stays off until its
   * terminal launch state is designed (CAN-8360).
   */
  modes: ['chat:command'],
  /**
   * The sidebar's groups and pins on that computer (CAN-8093): the main
   * window shows them as that computer has them, and edits made there go
   * to it. Each call carries only the fields of its reviewed shape
   * (`oneWindowOrganizeAllowed`), checked here before replay: a project
   * scope only, never the App Advisor's; that computer's group ids; names
   * within the group name limit; its colors. Positions are refused, so a
   * move appends and a group's order stays that computer's: the main window
   * edits from menus, never by drag. Creating and editing a group are
   * `organizeGroups`, below.
   */
  organize: [
    // Ungroup deletes the group and keeps its tasks.
    'sidebar-item-groups:ungroup',
    // Into a group, or out of one with a null group.
    'sidebar-item-groups:move-item',
    // A task's pin and hidden flag.
    'worktree:set-pinned',
    'worktree:set-hidden',
  ],
  /**
   * Creating and editing that computer's groups (CAN-8400): its own
   * capability, since a host built with only `organize` (#11333) refuses
   * both. A controller offers New group, Edit group and a collapse written
   * to that computer only where its host announces this; elsewhere a
   * paired group collapses in this window only. Held to the same reviewed
   * shapes (`oneWindowOrganizeAllowed`): names within the group name limit,
   * bounded before they are split; its colors; booleans for the flags.
   */
  organizeGroups: [
    // Create; and rename, recolor, collapse, the label and keep-when-empty.
    'sidebar-item-groups:create',
    'sidebar-item-groups:update',
  ],
  /**
   * A chat's queued messages on that computer (CAN-8532): steer one into the
   * running turn (chat.steer_queued_message), move one
   * (chat.move_queued_message) and cancel it. Each names a row by the entry
   * id that computer's own queue gave it. Each commits only while the
   * session's pairing holds (CAN-7877, CAN-7947), and a call that isn't
   * applied, such as one naming a row that's gone, is refused. Editing a
   * row and its hold are `queueEdit` (CAN-8586), Run now is `queueRunNow`
   * (CAN-9145), and a delivery row's actions are
   * `deliveryActions` (CAN-8457): this one never grows.
   */
  queue: ['chat:command', 'chat:queue-cancel'],
  /**
   * A chat's delivery list on that computer (CAN-8532): resend a delivered,
   * steered or refused message, or edit and save it
   * (chat.input_delivery_action), naming the row and the revision the
   * controller saw. Each commits only while the session's pairing holds
   * (CAN-8457). Re-queueing, cancelling a steer on its way and dismissing a
   * row stay on that computer, and it refuses another computer's edit of a
   * message on its way or of one an agent or automation there sent.
   */
  deliveryActions: ['chat:command'],
  /**
   * Edit a chat's queued message on that computer (CAN-8586): hold it while
   * the person edits (chat.set_queued_message_edit_lock), then save its text
   * (chat.edit_queued_message) at the revision the controller saw, or
   * release it. Text only, within a send's bound, by that computer's own
   * entry id. The hold belongs to this session: only it saves under it or
   * releases it, and it goes when the session ends (CAN-8548). That computer
   * refuses an edit of a row someone else holds, of a retained input or of a
   * row that runs with its own trust (CAN-8585). Run now gets its own
   * capability.
   */
  queueEdit: ['chat:command'],
  /**
   * Run a chat's queued message on that computer now (CAN-9145): send it at
   * once, interrupting the running turn (chat.force_queued_message), by that
   * computer's own entry id and the revision the controller saw. It never
   * releases a hold: that computer refuses a row someone is editing, with
   * its reason (CAN-7947).
   */
  queueRunNow: ['chat:command'],
  /**
   * A delivery row's edit session (CAN-8815): the same delivery actions
   * carrying the `editToken` this computer minted at Edit, so that computer
   * refuses a draft, Save or Close from an editor it has since reopened.
   * Without it, a controller sends no token and saves only on Save or Close.
   */
  deliveryEditTokens: ['chat:command'],
  /**
   * That computer's plugin, skill, collection and MCP catalog for a paired
   * chat's Plugins picker (CAN-8379), read only, for one project id. The
   * host strips marketplace source URLs, provenance and plugin MCP URLs from
   * it for every remote controller. Saving the chat's choice is a settings
   * patch under `settings`; its own capability keeps hosts that announce
   * `settings` without this read closed.
   */
  pluginCatalog: ['plugin-catalog:list'],
  /**
   * Resolve a paired chat's waiting plan (CAN-8569): the resolution patch
   * guarded by the request it reviewed, as the shared `resolvePlanExit`
   * sends it, held to its values. The tracked plan's write and the
   * implementation send are `planReview`'s. The host holds the patch to the
   * session's pairing as for any settings patch. Plan mode stays off
   * (CAN-8360).
   */
  planResolution: ['chat:command'],
  /**
   * The rest of a paired plan approval (CAN-8569 part 3a-2), after
   * `planResolution`'s decision, as the shared `resolvePlanExit` sends it:
   * the tracked plan's approval write, bound to the revision, source and
   * pending review it read (CAN-8678), and the implementation send linked
   * to that revision with the fixed approval text. The host admits the
   * write only after the chat's own decision for that plan and revision has
   * committed, and the send only for a plan approved at that revision
   * (CAN-8704 keeps it out of a terminal-driven chat).
   */
  planReview: ['tracked-plans:update', 'chat:command'],
  /**
   * The host makes a send while a chat's Codex proposal waits ask for a new
   * proposal, as that computer's own composer does (CAN-8901). It serves no
   * new call: a paired window revises with an ordinary send. A paired Codex
   * plan offers Approve and its revise row only where this is announced, so
   * a revision can't be answered in prose and leave the old plan approvable.
   */
  planRevise: ['chat:command'],
  /**
   * A typed send may ask to steer the turn the window saw running
   * (CAN-10289): `sendWhileRunning: 'steer'` with that turn's
   * `steerTurnId`, in that shape only. The host's queue decides as for a
   * send typed on that computer, and otherwise queues it. It serves no new
   * call; a controlling side sends it only with `send`, and main sends the
   * fields only where this is announced.
   */
  steerIntent: ['chat:command'],
  /**
   * The host's plan approval write takes an Antigravity plan (CAN-8904). It
   * serves no call of its own: the approval's calls stay `planReview`'s. A
   * paired Antigravity plan offers Approve, and sends its approval, only
   * where this is announced, since an older host would commit the chat's
   * approval and then refuse the plan write, leaving it approved but not
   * started.
   */
  planAntigravity: [],
  /**
   * What a task's Activity reads from that computer (CAN-7777): its
   * summary, its tracked plans and its chats' live background tasks, with
   * their pushes, read only. Each read names exactly the task's own ids
   * (`oneWindowActivityReadAllowed`); its pushes are received, never
   * called. Refreshing a summary is a write with its own capability
   * (`summaryRefresh`, CAN-8903). Stopping a process, the output reads that
   * name a path or push every task's output, and every plan write stay off
   * (CAN-8580), and so does a plan's own read, which gets its own capability
   * (CAN-8751). A process's output is read by its task's ids alone, under
   * `backgroundOutput` (CAN-8752).
   */
  activityReads: [
    'worktree-summary:load',
    'worktree-summary:updated',
    'worktree-summary:generating',
    'tracked-plans:list',
    'tracked-plans:updated',
    'activity:list-live-bg-tasks',
    'activity:live-bg-tasks-changed',
  ],
  /**
   * A task's changed files and their diffs, read only (CAN-7777): what its
   * Activity's Changed Files and the diff panel show. Each read is held to
   * its reviewed fields (`oneWindowChangesReadAllowed`): that computer's own
   * ids, never a synthetic workspace; a relative path with no `..` segment;
   * a known diff source. The host's own validation still runs, and it
   * withholds a diff of a file holding agent secret values whole, as for
   * every reader. Reading the changed files starts that computer's throttled
   * automatic fetch, as its own window's read does. Reverting a file stays
   * off (CAN-8580). A turn's snapshot diff joins under its own capability
   * once the host binds it to a recorded turn.
   */
  changes: ['activity:changed-files', 'activity:file-diff'],
  /**
   * A task's pull request, read only (CAN-7778): the refreshes that ask that
   * computer to look it up with its own GitHub credentials, and the status
   * push its pull request section shows (checks, reviews, comments). Each
   * refresh names exactly the task's own ids
   * (`oneWindowPullRequestReadAllowed`), and the push reaches this window
   * only for a task's own ids. Every Git and GitHub write stays off until
   * its own capability, and so does the merge queue read, which names a
   * repository rather than a task (CAN-8996).
   */
  pullRequestReads: [
    'github:request-refresh',
    'github:request-fast-refresh',
    'github:request-known-pr-fast-refresh',
    'github:pr-status-event',
  ],
  /**
   * A task's own shells on that computer (CAN-7779): open one, type, resize,
   * end, list and pull its output by offset, each held to its reviewed
   * fields and the task's own ids (`oneWindowTerminalAllowed`). Never a
   * command, a path, another task's or a Claude terminal; the host checks
   * again. The classic terminal channels, every terminal push and scripts
   * stay off.
   */
  terminal: [
    'terminal:task-spawn',
    'terminal:task-write',
    'terminal:task-resize',
    'terminal:task-kill',
    'terminal:task-list',
    'terminal:task-read-output',
  ],
  /**
   * A chat's workflow run, read only (CAN-8572): what its workflow card shows.
   * Each read names ids only, that computer's own task, chat and `wf_` run
   * (`oneWindowWorkflowRunReadAllowed`); the host finds the run in that
   * chat's own launch receipt, so no path crosses. The path-based
   * `activity:read-workflow-run` and a run agent's transcript stay off.
   */
  workflowRuns: ['activity:read-chat-workflow-run'],
  /**
   * A chat's workflow agent's transcript, read only (CAN-9219): what the
   * card's agent row opens. Each read names ids only, as `workflowRuns`
   * does, plus a safe agent id (`oneWindowWorkflowAgentTranscriptAllowed`);
   * the host opens the agent's file only inside the run its chat's receipt
   * names. Its own capability, so a host announcing only `workflowRuns`
   * leaves the row inert.
   */
  workflowAgentTranscripts: ['activity:read-chat-workflow-agent-transcript'],
  /**
   * A tool result's full output, read only (CAN-9186): what its Show full
   * output opens. Each read names ids only, that computer's own task, chat,
   * message and tool call, and the reference that tool result carries
   * (`oneWindowToolOutputAllowed`); the host reads it only when that tool
   * result in that chat owns the reference. Archived and standalone history
   * stay off.
   */
  toolOutput: ['chat:read-tool-output', 'chat:cancel-tool-output'],
  /**
   * A tool result's visual, read only (CAN-9383): what its card renders.
   * Each read names ids only, as `toolOutput` does, plus the visual's
   * reference and a byte range (`oneWindowVisualReadAllowed`); the host reads
   * it only when that tool result in that chat owns the reference. Archived
   * and standalone history stay off.
   */
  chatVisuals: ['chat:read-visual'],
  /**
   * A chat's saved image, read only by ids and a block position (CAN-9186,
   * `oneWindowImageBlockReadAllowed`). No path crosses.
   */
  images: ['chat:read-image-block'],
  /**
   * A task's Summary Refresh (CAN-8903): that computer regenerates the
   * task's summary, a model run there on its own credits, as its own
   * Refresh does, and the summary push under `activityReads` brings it back.
   * A write: the call names exactly the task's own ids
   * (`ONE_WINDOW_REQUEST_FIELDS`), and the host starts the run only while
   * the pairing holds, checked as the call arrives and again as the run is
   * scheduled.
   */
  summaryRefresh: ['worktree-summary:refresh'],
  /**
   * A delegated agent's transcript, read only (CAN-9185): what its card in a
   * paired chat shows, as the local card reads it. A stream run's pages and a
   * logged run's snapshot, each naming only that computer's own task, chat
   * and delegation ids (`oneWindowDelegationReadAllowed`). An archived or
   * standalone chat's never cross, and nothing is stopped or sent.
   */
  delegationReads: [
    'managed-delegation:transcript-page',
    'managed-delegation:transcript',
  ],
  /**
   * A delegated agent's child transcript, read only (CAN-9185): the pages,
   * bodies and block pages its card in a paired chat opens, as web Remote
   * Control reads them (bounded, CAN-7432). Each read names that computer's
   * own task and chat and a delegation of that chat
   * (`oneWindowDelegationPageAllowed`); an archived container never crosses.
   */
  delegationPages: [
    'chat:read-delegation-page',
    'chat:read-delegation-content',
    'chat:read-delegation-blocks',
  ],
  /**
   * A background process's output, read only (CAN-8752), the one exception
   * to CAN-8580's: named by its task's ids alone
   * (`oneWindowTaskOutputReadAllowed`), never a path. The host reads only
   * the file its own provider recorded for that task, in bounded slices the
   * controller pulls. Stopping a process, output polling, the path reads
   * and the output push stay off.
   */
  backgroundOutput: ['activity:read-task-output'],
} as const satisfies Readonly<Record<string, readonly string[]>>;

export type OneWindowCapability = keyof typeof ONE_WINDOW_CAPABILITY_CHANNELS;

function isOneWindowCapability(name: string): name is OneWindowCapability {
  return Object.prototype.hasOwnProperty.call(
    ONE_WINDOW_CAPABILITY_CHANNELS,
    name,
  );
}

/** Every capability this build serves, sorted; a host announces all of them. */
export const ONE_WINDOW_CAPABILITIES: readonly OneWindowCapability[] =
  Object.keys(ONE_WINDOW_CAPABILITY_CHANNELS)
    .filter(isOneWindowCapability)
    .sort();

/** The whole reviewed list, sorted and without repeats, for fingerprinting. */
export const ONE_WINDOW_CONTROLLER_CHANNELS: readonly string[] = Array.from(
  new Set<string>(Object.values(ONE_WINDOW_CAPABILITY_CHANNELS).flat()),
).sort();

const ONE_WINDOW_CHANNEL_SET: ReadonlySet<string> = new Set(
  ONE_WINDOW_CONTROLLER_CHANNELS,
);

/**
 * Whether a one-window controller may use `channel` on a host of this build.
 * Anything not on the list is refused, unknown channels included. The host
 * still requires the channel's `tunnel` disposition as well.
 */
export function oneWindowChannelAllowed(channel: string): boolean {
  return ONE_WINDOW_CHANNEL_SET.has(channel);
}

const ONE_WINDOW_MODEL_REGISTRY_CHANNEL = 'model-registry:get';
const ONE_WINDOW_PLUGIN_CATALOG_CHANNEL = 'plugin-catalog:list';
const ONE_WINDOW_CHAT_COMMAND_CHANNEL = 'chat:command';

const ONE_WINDOW_PLUGIN_CATALOG_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
]);

/** The read-only capabilities' channels: they carry no field allowlist. */
const ONE_WINDOW_READ_CHANNELS: ReadonlySet<string> = new Set<string>([
  ...ONE_WINDOW_CAPABILITY_CHANNELS.sidebar,
  ...ONE_WINDOW_CAPABILITY_CHANNELS.chats,
  ...ONE_WINDOW_CAPABILITY_CHANNELS.composer,
  ...ONE_WINDOW_CAPABILITY_CHANNELS.approvals,
  ...ONE_WINDOW_CAPABILITY_CHANNELS.pluginCatalog,
]);

const ONE_WINDOW_APPROVAL_RESPOND_CHANNEL = 'approval:respond';

/** A field's check, or the one value it may hold. */
type ShapeValue = ((value: unknown) => boolean) | string | boolean | null;

/** The resolution patch `resolvePlanExit` commits, every key and value. */
const PLAN_RESOLUTION_PATCH: Readonly<Record<string, ShapeValue>> = {
  pendingPlanExit: null,
  pendingPlanExitRequestId: null,
  planMode: false,
  proposalMode: 'optional',
  trackedPlanReviewStatus: 'approved',
  hasOutstandingProposal: false,
};

/** Every key of `shape` and no other; a function checks its value. */
function matchesShape(
  value: unknown,
  shape: Readonly<Record<string, ShapeValue>>,
): boolean {
  if (!isRecord(value)) return false;
  const entries = Object.entries(shape);
  return (
    Object.keys(value).length === entries.length &&
    entries.every(
      ([key, expected]) =>
        Object.prototype.hasOwnProperty.call(value, key) &&
        (typeof expected === 'function'
          ? expected(value[key])
          : value[key] === expected),
    )
  );
}

/** Whether a settings patch is a plan approval's resolution patch. */
function isPlanResolutionPatch(patch: unknown): boolean {
  return matchesShape(patch, PLAN_RESOLUTION_PATCH);
}

const ONE_WINDOW_PLAN_WRITE_CHANNEL = 'tracked-plans:update';
const ONE_WINDOW_SUMMARY_REFRESH_CHANNEL = 'worktree-summary:refresh';

/** A source the shared approval serves; OpenCode approves by its own send. */
function isApprovablePlanSource(value: unknown): boolean {
  return isRemoteControlPlanReviewSource(value) && value !== 'opencode';
}

/**
 * An ISO time with its offset, as the approval stamps it, within the plan
 * schema's 64 characters.
 */
function isApprovalTime(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length <= 64 &&
    TrackedPlanImplementationInputSchema.shape.startedAt.safeParse(value)
      .success
  );
}

/**
 * The tracked plan's approval write `resolvePlanExit` sends under
 * `planReview`, every key and value: bound to the revision, source and
 * pending review it read (CAN-8678).
 */
const PLAN_APPROVAL_WRITE: Readonly<Record<string, ShapeValue>> = {
  projectId: isHostedId,
  worktreeId: isHostedId,
  planId: isHostedId,
  chatId: isHostedId,
  expectedRevision: (value) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1,
  expectedSource: isApprovablePlanSource,
  expectedReviewStatus: 'pending',
  initiationSource: 'user',
  reviewStatus: 'approved',
  approvedAt: isApprovalTime,
  dismissedAt: null,
};

const ONE_WINDOW_PLAN_WRITE_FIELDS: ReadonlySet<string> = new Set(
  Object.keys(PLAN_APPROVAL_WRITE),
);

/**
 * The implementation send `resolvePlanExit` links to the approved revision,
 * under `planReview`: the fixed approval text, and a link naming the send's
 * own message.
 */
function isPlanImplementationSend(command: Record<string, unknown>): boolean {
  return matchesShape(command, {
    type: 'chat.send_message',
    chatId: isHostedId,
    userMessageId: isHostedId,
    text: (value) =>
      value === PLAN_EXIT_APPROVAL_MESSAGE ||
      value === PLAN_PROPOSAL_APPROVAL_MESSAGE,
    trackedPlanImplementation: (value) =>
      TrackedPlanImplementationInputSchema.safeParse(value).success &&
      isRecord(value) &&
      isHostedId(value.planId) &&
      isApprovalTime(value.startedAt) &&
      value.userMessageId === command.userMessageId,
  });
}

function hasSteerIntentField(command: Record<string, unknown>): boolean {
  return (
    Object.prototype.hasOwnProperty.call(command, 'sendWhileRunning') ||
    Object.prototype.hasOwnProperty.call(command, 'steerTurnId')
  );
}

/**
 * A send's steer request in its one shape (CAN-10289): Steer, naming the
 * running turn by an ID-sized id. Queue is the default, so it is never sent.
 */
function isOneWindowSteerIntent(command: Record<string, unknown>): boolean {
  return (
    command.sendWhileRunning === 'steer' && isHostedId(command.steerTurnId)
  );
}

/**
 * What a request field may hold: an ID-sized string, one that may be left
 * out, or exactly `true` or nothing (a confirmation, never `false`).
 */
type OneWindowFieldValue = 'id' | 'optionalId' | 'optionalTrue' | 'text';

/**
 * The fields of each call that changes something, each taking one request
 * object (CAN-7854), with what each may hold. An approval answer's values
 * are checked on their own (`oneWindowApprovalResponseAllowed`). Stop names
 * the exact turn (`expectedUserMessageId`), as for a hosted controller:
 * without it the host's plain Stop ends whatever turn runs when the request
 * lands, and can keep queue state for a chat that does not exist.
 *
 * A dismissal (CAN-7865) is a Deny once and names only the request and its
 * chat.
 *
 * A model change (CAN-7868) names the chat, the model and optionally its
 * harness. It never names the harness lock (`lockedHarness`,
 * `lockedProvider`), which the host takes from the saved chat, or a
 * `notice`, which would write a line into the chat's transcript. Moving a
 * started chat to another provider takes `providerSwitchConfirmed`.
 */
const ONE_WINDOW_QUEUE_ENTRY: Readonly<Record<string, OneWindowFieldValue>> = {
  projectId: 'id',
  worktreeId: 'id',
  chatId: 'id',
  entryId: 'id',
};

const ONE_WINDOW_REQUEST_VALUES: ReadonlyMap<
  string,
  Readonly<Record<string, OneWindowFieldValue>>
> = new Map<string, Readonly<Record<string, OneWindowFieldValue>>>([
  [
    'chat:cancel',
    {
      projectId: 'id',
      worktreeId: 'id',
      chatId: 'id',
      expectedUserMessageId: 'id',
    },
  ],
  [
    'approval:dismiss',
    { requestId: 'id', projectId: 'id', worktreeId: 'id', chatId: 'id' },
  ],
  [
    'chat:model-change',
    {
      projectId: 'id',
      worktreeId: 'id',
      chatId: 'id',
      model: 'id',
      executionHarness: 'optionalId',
      providerSwitchConfirmed: 'optionalTrue',
    },
  ],
  // A queued message's cancel (CAN-8532), named by the entry id that
  // computer gave it.
  ['chat:queue-cancel', ONE_WINDOW_QUEUE_ENTRY],
  // A task's Summary Refresh (CAN-8903), named by the task's own ids.
  [ONE_WINDOW_SUMMARY_REFRESH_CHANNEL, { projectId: 'id', worktreeId: 'id' }],
]);

/**
 * The only request fields a one-window controller may send on each call
 * that changes something (CAN-7854).
 *
 * An approval answer (CAN-7865) names the request and its chat, and its
 * decision carries only `behavior`, `scope` (once or this session),
 * `message` and `stopTurn`, the last two only on a Deny. An Allow names the
 * policy revision of the card it answers, which the host requires. It never carries a
 * rule target: the host builds a session rule from the request it settles.
 */
export const ONE_WINDOW_REQUEST_FIELDS: ReadonlyMap<
  string,
  ReadonlySet<string>
> = new Map([
  ...Array.from(
    ONE_WINDOW_REQUEST_VALUES,
    ([channel, fields]): [string, ReadonlySet<string>] => [
      channel,
      new Set(Object.keys(fields)),
    ],
  ),
  [
    ONE_WINDOW_APPROVAL_RESPOND_CHANNEL,
    new Set([
      'requestId',
      'projectId',
      'worktreeId',
      'chatId',
      'decision',
      'policyRevision',
    ]),
  ],
  [ONE_WINDOW_PLAN_WRITE_CHANNEL, ONE_WINDOW_PLAN_WRITE_FIELDS],
]);

/** The capability a host must announce for each allowlisted request channel. */
const ONE_WINDOW_REQUEST_CAPABILITY: Readonly<
  Record<string, OneWindowCapability>
> = {
  'chat:cancel': 'send',
  [ONE_WINDOW_APPROVAL_RESPOND_CHANNEL]: 'answerApprovals',
  'approval:dismiss': 'answerApprovals',
  'chat:model-change': 'settings',
  'chat:queue-cancel': 'queue',
  [ONE_WINDOW_PLAN_WRITE_CHANNEL]: 'planReview',
  [ONE_WINDOW_SUMMARY_REFRESH_CHANNEL]: 'summaryRefresh',
};

function fieldValueAllowed(kind: OneWindowFieldValue, value: unknown): boolean {
  switch (kind) {
    case 'id':
      return isHostedId(value);
    case 'optionalId':
      return value === undefined || isHostedId(value);
    case 'optionalTrue':
      return value === undefined || value === true;
    case 'text':
      return isOneWindowText(value);
  }
}

/** An approval answer's decision fields: never a rule target (CAN-7865). */
export const ONE_WINDOW_APPROVAL_DECISION_FIELDS: ReadonlySet<string> = new Set(
  ['behavior', 'scope', 'message', 'stopTurn'],
);

/**
 * The `chat:command` commands a one-window controller may send, each with
 * the only fields it may carry: a new chat, a send and a settings patch.
 * They follow the hosted controller's reviewed
 * commands and value checks (`HOSTED_CHAT_COMMAND_FIELDS`, CAN-5985 and
 * CAN-7445), narrower, and are kept here so neither profile widens the
 * other. A send carries its text only: the host takes the chat's model and
 * settings from its saved chat, so a send cannot change them, and this
 * controller's settings setters stay off (see `ONE_WINDOW_CAPABILITY_CHANNELS`).
 * `chat:command`
 * is a generic dispatcher, so every other command is refused, unknown ones
 * included, until a reviewed change adds it:
 *
 * - archive, restore, fork, reset, close, reorder, file tabs, seeded tabs,
 *   approval mode, plan exit and dismissals (CAN-7767, one at a time);
 * - a plan's approval only under `planResolution` (CAN-8569): the exact
 *   resolution patch with `expectedPendingPlanExitRequestId`;
 * - a question's dismissal (CAN-7767); its answer is allowed (CAN-7865);
 * - read and attention state is allowed (CAN-7866): an acknowledgement
 *   (`chat.mark_read`, `chat.dismiss_attention`) must name the marker
 *   and transcript revisions it saw, which the host checks, and a mark
 *   unread carries only
 *   the user's explicit `manual`;
 * - `chat.set_model`, which takes the provider from its caller, never;
 *   a model change is `chat:model-change` (see `ONE_WINDOW_REQUEST_FIELDS`);
 * - in a settings patch (`chat.patch_tab_settings`), every key but Auto
 *   (`modelSelectionMode`: 'auto' or null) and plugin selections in the
 *   hosted shape (CAN-7868), or, under `modes`, exactly one of a
 *   `modelConfig.thinkingLevel` or a `modelConfig.speed` (CAN-8142), never
 *   mixed with the others; the rest are this computer's own (titles,
 *   archive, plan review);
 * - a queued message's Run now (`chat.force_queued_message`), cancel and
 *   edit as commands: under `queue` cancel is `chat:queue-cancel` with its
 *   reviewed fields (CAN-8532); edit is `queueEdit` (CAN-8586) and Run now
 *   `queueRunNow` (CAN-9145);
 * - a delivery row's re-queue, cancel or dismissal (under `deliveryActions`
 *   only Resend and the editor's actions are, CAN-8532);
 *
 * Values are checked here as for a hosted controller (IDs, bounded text,
 * booleans), so nothing larger or of another type reaches the host; its own
 * validation still checks every value.
 */
export const ONE_WINDOW_CHAT_COMMAND_FIELDS: ReadonlyMap<
  string,
  ReadonlySet<string>
> = new Map([
  [
    'chat.create_tab',
    new Set(['type', 'tabId', 'model', 'planMode', 'pluginSelections']),
  ],
  // A send's implementation link is `planReview`'s (CAN-8569 part 3a-2),
  // and its steer request `steerIntent`'s (CAN-10289).
  [
    'chat.send_message',
    new Set([
      'type',
      'chatId',
      'userMessageId',
      'text',
      'trackedPlanImplementation',
      'sendWhileRunning',
      'steerTurnId',
    ]),
  ],
  [
    'chat.answer_question',
    new Set(['type', 'chatId', 'questionId', 'answers']),
  ],
  // The guard names the plan request a `planResolution` resolution reviewed.
  [
    'chat.patch_tab_settings',
    new Set(['type', 'tabId', 'patch', 'expectedPendingPlanExitRequestId']),
  ],
  [
    'chat.mark_read',
    new Set(['type', 'chatId', 'attentionVersion', 'transcriptRevision']),
  ],
  ['chat.mark_unread', new Set(['type', 'chatId', 'manual'])],
  [
    'chat.dismiss_attention',
    new Set(['type', 'chatId', 'attentionVersion', 'transcriptRevision']),
  ],
  // A queued message, by that computer's entry id (CAN-8532).
  ['chat.steer_queued_message', new Set(['type', 'chatId', 'queuedMessageId'])],
  [
    'chat.move_queued_message',
    new Set(['type', 'chatId', 'queuedMessageId', 'beforeQueuedMessageId']),
  ],
  // A queued message's edit and its hold, by that computer's entry id
  // (CAN-8586): the edit names the revision it saw.
  [
    'chat.edit_queued_message',
    new Set([
      'type',
      'chatId',
      'queuedMessageId',
      'text',
      'queuedMessageRevision',
    ]),
  ],
  [
    'chat.set_queued_message_edit_lock',
    new Set(['type', 'chatId', 'queuedMessageId', 'locked', 'acquisitionId']),
  ],
  // A queued message's Run now, at the revision seen (CAN-9145).
  [
    'chat.force_queued_message',
    new Set(['type', 'chatId', 'queuedMessageId', 'queuedMessageRevision']),
  ],
  // A delivery row, by its id and the revision seen (CAN-8532).
  [
    'chat.input_delivery_action',
    new Set([
      'type',
      'chatId',
      'rowId',
      'rowRevision',
      'action',
      'text',
      'editToken',
    ]),
  ],
]);

/** The keys a one-window settings patch may set, at least one (CAN-7868). */
const ONE_WINDOW_TAB_PATCH_FIELDS: ReadonlySet<string> = new Set([
  'modelSelectionMode',
  'pluginSelections',
]);

/**
 * The keys a one-window patch under `modes` may set: a modelConfig of exactly
 * one setting, and none of {@link ONE_WINDOW_TAB_PATCH_FIELDS} with it
 * (CAN-8142).
 */
const ONE_WINDOW_MODE_PATCH_FIELDS: ReadonlySet<string> = new Set([
  'modelConfig',
]);

/** The `modelConfig` keys a `modes` patch may set, exactly one. */
const ONE_WINDOW_MODE_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  'thinkingLevel',
  'speed',
]);

/** Whether a settings patch is a `modes` patch: thinking or speed. */
export function isOneWindowModesPatch(patch: unknown): boolean {
  return (
    isRecord(patch) &&
    Object.keys(patch).length > 0 &&
    onlyFields(patch, ONE_WINDOW_MODE_PATCH_FIELDS)
  );
}

/**
 * Exactly one setting per patch: a modelConfig of exactly one of
 * thinkingLevel or speed. Each remote call then makes one live change, so
 * none is applied against a value read before another one's change.
 */
function oneWindowModesPatchAllowed(patch: Record<string, unknown>): boolean {
  if (Object.keys(patch).length !== 1) return false;
  const config = patch.modelConfig;
  return (
    isRecord(config) &&
    Object.keys(config).length === 1 &&
    onlyFields(config, ONE_WINDOW_MODE_CONFIG_FIELDS) &&
    (config.thinkingLevel === undefined ||
      isChatThinkingLevel(config.thinkingLevel)) &&
    (config.speed === undefined || isCodexSpeed(config.speed))
  );
}

/** The capability a host must announce for each allowlisted `chat:command` type. */
export const ONE_WINDOW_CHAT_COMMAND_CAPABILITY: Readonly<
  Record<string, OneWindowCapability>
> = {
  'chat.create_tab': 'createChat',
  'chat.send_message': 'send',
  'chat.answer_question': 'answerQuestions',
  'chat.patch_tab_settings': 'settings',
  'chat.mark_read': 'readState',
  'chat.mark_unread': 'readState',
  'chat.dismiss_attention': 'readState',
  'chat.steer_queued_message': 'queue',
  'chat.move_queued_message': 'queue',
  'chat.input_delivery_action': 'deliveryActions',
  'chat.edit_queued_message': 'queueEdit',
  'chat.set_queued_message_edit_lock': 'queueEdit',
  'chat.force_queued_message': 'queueRunNow',
};

/** The command types of {@link ONE_WINDOW_CHAT_COMMAND_FIELDS}, sorted. */
export const ONE_WINDOW_CHAT_COMMANDS: readonly string[] = Array.from(
  ONE_WINDOW_CHAT_COMMAND_FIELDS.keys(),
).sort();

/**
 * `chat:command` envelope fields: the desktop envelope without `origin`,
 * which only the host sets, and without the revision guards
 * (`expectedRevision`, `expectedTabRevision`): the host checks them on none
 * of these commands from this caller, so a request naming one would look
 * guarded and not be. A command that needs one joins with it.
 */
export const ONE_WINDOW_CHAT_ENVELOPE_FIELDS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'commandId',
  'projectId',
  'worktreeId',
  'command',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function onlyFields(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

/** The longest message a one-window send carries, as for a hosted one. */
const ONE_WINDOW_MAX_TEXT_LENGTH = 200_000;

/**
 * The delivery list's actions another computer may take (CAN-8532); a paired
 * chat's delivery list offers only these.
 */
export const ONE_WINDOW_DELIVERY_ACTIONS: ReadonlySet<ChatInputDeliveryAction> =
  new Set<ChatInputDeliveryAction>([
    'resend',
    'resend-original',
    'edit',
    'save-draft',
    'save',
    'close-editor',
  ]);

/** A message's text, as a send carries it: not empty and within the bound. */
function isOneWindowText(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= ONE_WINDOW_MAX_TEXT_LENGTH
  );
}

function optionalId(value: unknown): boolean {
  return value === undefined || isHostedId(value);
}

/** A marker revision: a whole number, never negative. */
function isRevision(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function optionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

/** One reviewed command's values, after its field names are checked. */
function oneWindowCommandValuesAllowed(
  command: Record<string, unknown>,
): boolean {
  switch (command.type) {
    case 'chat.create_tab':
      return (
        isHostedId(command.tabId) &&
        optionalId(command.model) &&
        optionalBoolean(command.planMode) &&
        (command.pluginSelections === undefined ||
          isHostedPluginSelections(command.pluginSelections))
      );
    case 'chat.patch_tab_settings': {
      const patch = command.patch;
      // A plan approval's resolution, guarded by the request it reviewed.
      if (isPlanResolutionPatch(patch))
        return (
          isHostedId(command.tabId) &&
          isHostedId(command.expectedPendingPlanExitRequestId)
        );
      if (command.expectedPendingPlanExitRequestId !== undefined) return false;
      if (isHostedId(command.tabId) && isOneWindowModesPatch(patch))
        return isRecord(patch) && oneWindowModesPatchAllowed(patch);
      return (
        isHostedId(command.tabId) &&
        isRecord(patch) &&
        Object.keys(patch).length > 0 &&
        onlyFields(patch, ONE_WINDOW_TAB_PATCH_FIELDS) &&
        (patch.modelSelectionMode === undefined ||
          patch.modelSelectionMode === 'auto' ||
          patch.modelSelectionMode === null) &&
        (patch.pluginSelections === undefined ||
          isHostedPluginSelections(patch.pluginSelections))
      );
    }
    case 'chat.send_message':
      if (command.trackedPlanImplementation !== undefined)
        return isPlanImplementationSend(command);
      return (
        isHostedId(command.chatId) &&
        isHostedId(command.userMessageId) &&
        isOneWindowText(command.text) &&
        (!hasSteerIntentField(command) || isOneWindowSteerIntent(command))
      );
    case 'chat.answer_question':
      return (
        isHostedId(command.chatId) &&
        isHostedId(command.questionId) &&
        isHostedAnswers(command.answers)
      );
    // An acknowledgement always names both revisions it saw.
    case 'chat.mark_read':
    case 'chat.dismiss_attention':
      return (
        isHostedId(command.chatId) &&
        isRevision(command.attentionVersion) &&
        isRevision(command.transcriptRevision)
      );
    case 'chat.mark_unread':
      return (
        isHostedId(command.chatId) &&
        (command.manual === undefined || command.manual === true)
      );
    case 'chat.steer_queued_message':
      return isHostedId(command.chatId) && isHostedId(command.queuedMessageId);
    case 'chat.input_delivery_action':
      return (
        isHostedId(command.chatId) &&
        isHostedId(command.rowId) &&
        isRevision(command.rowRevision) &&
        Number(command.rowRevision) >= 1 &&
        [...ONE_WINDOW_DELIVERY_ACTIONS].some(
          (action) => action === command.action,
        ) &&
        (command.text === undefined ||
          (typeof command.text === 'string' &&
            command.text.length <= ONE_WINDOW_MAX_TEXT_LENGTH)) &&
        (command.editToken === undefined ||
          isDeliveryEditToken(command.editToken))
      );
    case 'chat.move_queued_message':
      return (
        isHostedId(command.chatId) &&
        isHostedId(command.queuedMessageId) &&
        (command.beforeQueuedMessageId === null ||
          isHostedId(command.beforeQueuedMessageId))
      );
    case 'chat.edit_queued_message':
      return (
        isHostedId(command.chatId) &&
        isHostedId(command.queuedMessageId) &&
        isOneWindowText(command.text) &&
        isRevision(command.queuedMessageRevision) &&
        Number(command.queuedMessageRevision) >= 1
      );
    case 'chat.set_queued_message_edit_lock':
      return (
        isHostedId(command.chatId) &&
        isHostedId(command.queuedMessageId) &&
        typeof command.locked === 'boolean' &&
        optionalId(command.acquisitionId)
      );
    case 'chat.force_queued_message':
      return (
        isHostedId(command.chatId) &&
        isHostedId(command.queuedMessageId) &&
        (command.queuedMessageRevision === undefined ||
          (isRevision(command.queuedMessageRevision) &&
            Number(command.queuedMessageRevision) >= 1))
      );
    default:
      return false;
  }
}

/**
 * An approval answer's values (CAN-7865): Allow or Deny, once or for this
 * session, a Deny's optional message and stop, and the revision it saw.
 */
function oneWindowApprovalResponseAllowed(
  request: Record<string, unknown>,
): boolean {
  const { decision, policyRevision } = request;
  if (
    !isHostedId(request.requestId) ||
    !isHostedId(request.projectId) ||
    !isHostedId(request.worktreeId) ||
    !isHostedId(request.chatId) ||
    (policyRevision !== undefined &&
      !(Number.isSafeInteger(policyRevision) && Number(policyRevision) >= 0)) ||
    !isRecord(decision) ||
    !onlyFields(decision, ONE_WINDOW_APPROVAL_DECISION_FIELDS) ||
    (decision.scope !== 'once' && decision.scope !== 'session')
  )
    return false;
  // The host refuses an Allow without the revision of the card it answers.
  if (decision.behavior === 'allow')
    return (
      policyRevision !== undefined &&
      decision.message === undefined &&
      decision.stopTurn === undefined
    );
  return (
    decision.behavior === 'deny' &&
    (decision.message === undefined ||
      (typeof decision.message === 'string' &&
        decision.message.length <= ONE_WINDOW_MAX_TEXT_LENGTH)) &&
    optionalBoolean(decision.stopTurn)
  );
}

/** The capability a reviewed `chat:command` needs, decided by its values. */
function oneWindowChatCommandCapability(
  command: Record<string, unknown>,
): OneWindowCapability | undefined {
  if (command.type === 'chat.patch_tab_settings') {
    // Thinking and speed are their own capability (CAN-8142), and so is a
    // plan approval's resolution (CAN-8569).
    if (isOneWindowModesPatch(command.patch)) return 'modes';
    if (isPlanResolutionPatch(command.patch)) return 'planResolution';
  }
  // A delivery action naming its edit session needs that session's
  // capability (CAN-8815); without the token it's a plain delivery action.
  if (
    command.type === 'chat.input_delivery_action' &&
    command.editToken !== undefined
  )
    return 'deliveryEditTokens';
  // A send linked to a plan's approval is the approval's (CAN-8569).
  if (
    command.type === 'chat.send_message' &&
    command.trackedPlanImplementation !== undefined
  )
    return 'planReview';
  // A send asking to steer the running turn (CAN-10289); it needs `send` too.
  if (command.type === 'chat.send_message' && hasSteerIntentField(command))
    return 'steerIntent';
  return typeof command.type === 'string'
    ? ONE_WINDOW_CHAT_COMMAND_CAPABILITY[command.type]
    : undefined;
}

/** One reviewed `chat:command` with only its reviewed fields and values. */
function oneWindowChatCommandAllowed(
  args: readonly unknown[],
  capabilities?: ReadonlySet<string>,
): boolean {
  const request = args[0];
  if (
    args.length !== 1 ||
    !isRecord(request) ||
    !onlyFields(request, ONE_WINDOW_CHAT_ENVELOPE_FIELDS) ||
    request.schemaVersion !== 1 ||
    !isHostedId(request.commandId) ||
    !isHostedId(request.projectId) ||
    !isHostedId(request.worktreeId)
  )
    return false;
  const command = request.command;
  if (!isRecord(command) || typeof command.type !== 'string') return false;
  const requiredCapability = oneWindowChatCommandCapability(command);
  if (
    capabilities !== undefined &&
    (requiredCapability === undefined || !capabilities.has(requiredCapability))
  ) {
    return false;
  }
  if (
    capabilities !== undefined &&
    requiredCapability === 'steerIntent' &&
    !capabilities.has('send')
  )
    return false;
  // A new chat's plugin selections are a setting: a host that serves new
  // chats but not settings has no reviewed handling for them.
  if (
    capabilities !== undefined &&
    command.type === 'chat.create_tab' &&
    command.pluginSelections !== undefined &&
    !capabilities.has('settings')
  )
    return false;
  const fields = ONE_WINDOW_CHAT_COMMAND_FIELDS.get(command.type);
  return (
    fields !== undefined &&
    onlyFields(command, fields) &&
    oneWindowCommandValuesAllowed(command)
  );
}

/**
 * An id as that computer knows it. A qualified id names another authority
 * (CAN-7757): a computer is only ever sent its own ids.
 */
function isOwnId(value: unknown): boolean {
  return (
    isHostedId(value) &&
    typeof value === 'string' &&
    !isAuthorityQualifiedId(value)
  );
}

/** A project's scope; the App Advisor's scope is never a one-window target. */
function isProjectScope(value: unknown): boolean {
  return (
    isRecord(value) &&
    onlyFields(value, new Set(['workspaceLocalId'])) &&
    isOwnId(value.workspaceLocalId)
  );
}

/**
 * A group name as the host stores it: at most the limit in code points, as
 * `normalizeSidebarItemGroupName` counts, with no control characters. An
 * update may send `''`, which the host turns back into the default name.
 */
function isGroupName(value: unknown, { blank = false } = {}): boolean {
  // A code point is at most two UTF-16 units: a longer string is refused
  // before it is split, however long a controller sends it.
  if (
    typeof value !== 'string' ||
    value.length > SIDEBAR_ITEM_GROUP_NAME_LIMIT * 2
  )
    return false;
  const characters = [...value];
  return (
    (value.trim().length > 0 || (blank && value === '')) &&
    characters.length <= SIDEBAR_ITEM_GROUP_NAME_LIMIT &&
    !characters.some((character) => {
      const code = character.charCodeAt(0);
      return code < 0x20 || code === 0x7f;
    })
  );
}

const isGroupRename = (value: unknown): boolean =>
  isGroupName(value, { blank: true });

function isOptional(
  value: unknown,
  check: (value: unknown) => boolean,
): boolean {
  return value === undefined || check(value);
}

const isBoolean = (value: unknown): boolean => typeof value === 'boolean';

/**
 * The Pipeline Editor's sentinel scope (desktop-shared's ids): this id for
 * both. A real project may take the same slug with its own worktree ids.
 */
const PIPELINE_EDITOR_SENTINEL_ID = 'pipeline-editor';

/**
 * A task's worktree on that computer: its own ids, never a synthetic
 * workspace such as the shared-container viewer, which reads this computer's
 * own view, the Pipeline Editor's sentinel scope, the legacy standalone
 * alias, which resolves to a Cowork home's records, or a Bot's home, the
 * default Bot's or a custom one's: none is a task. The one check every task
 * read and push shares.
 */
export function isOwnWorktree(request: Record<string, unknown>): boolean {
  const { projectId, worktreeId } = request;
  return (
    isOwnId(projectId) &&
    isOwnId(worktreeId) &&
    typeof projectId === 'string' &&
    !MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(projectId) &&
    // The Pipeline Editor's sentinel scope, and a workflow assistant's
    // sealed one under it, current or legacy, are not tasks (CAN-9469). A
    // real project slugged like the sentinel keeps its own worktrees.
    !(
      projectId === PIPELINE_EDITOR_SENTINEL_ID &&
      typeof worktreeId === 'string' &&
      (worktreeId === PIPELINE_EDITOR_SENTINEL_ID ||
        isWorkflowAssistantScopeId(worktreeId) ||
        isLegacyWorkflowArchiveScopeId(worktreeId))
    ) &&
    projectId !== STANDALONE_CHAT_PROJECT_ID &&
    !isBotProjectId(projectId)
  );
}

const ONE_WINDOW_ACTIVITY_CHANNELS: ReadonlySet<string> = new Set(
  ONE_WINDOW_CAPABILITY_CHANNELS.activityReads,
);

/** The `activityReads` reads; its other channels are pushes (CAN-7777). */
export const ONE_WINDOW_ACTIVITY_READ_CHANNELS: ReadonlySet<string> = new Set([
  'worktree-summary:load',
  'tracked-plans:list',
  'activity:list-live-bg-tasks',
]);

const ONE_WINDOW_TASK_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
]);

/** One `activityReads` read: a task's own ids and nothing else. */
function oneWindowActivityReadAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const request = args[0];
  return (
    ONE_WINDOW_ACTIVITY_READ_CHANNELS.has(channel) &&
    args.length === 1 &&
    isRecord(request) &&
    onlyFields(request, ONE_WINDOW_TASK_FIELDS) &&
    isOwnWorktree(request)
  );
}

const ONE_WINDOW_PULL_REQUEST_CHANNELS: ReadonlySet<string> = new Set(
  ONE_WINDOW_CAPABILITY_CHANNELS.pullRequestReads,
);

/** The `pullRequestReads` refreshes; the status is a push (CAN-7778). */
export const ONE_WINDOW_PULL_REQUEST_READ_CHANNELS: ReadonlySet<string> =
  new Set([
    'github:request-refresh',
    'github:request-fast-refresh',
    'github:request-known-pr-fast-refresh',
  ]);

const ONE_WINDOW_FAST_REFRESH_CHANNEL = 'github:request-fast-refresh';
const ONE_WINDOW_FAST_REFRESH_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'skipIfFresh',
]);

/**
 * One `pullRequestReads` refresh: a task's own ids and nothing else, plus a
 * fast refresh's `skipIfFresh` flag (CAN-7778).
 */
function oneWindowPullRequestReadAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const request = args[0];
  if (
    !ONE_WINDOW_PULL_REQUEST_READ_CHANNELS.has(channel) ||
    args.length !== 1 ||
    !isRecord(request) ||
    !isOwnWorktree(request)
  )
    return false;
  if (channel !== ONE_WINDOW_FAST_REFRESH_CHANNEL)
    return onlyFields(request, ONE_WINDOW_TASK_FIELDS);
  return (
    onlyFields(request, ONE_WINDOW_FAST_REFRESH_FIELDS) &&
    (request.skipIfFresh === undefined ||
      typeof request.skipIfFresh === 'boolean')
  );
}

/**
 * A one-window push as the controller receives it (CAN-7778): a task's pull
 * request status leaves without its merge queue, which stays on this
 * computer (CAN-8996). Every other push is unchanged.
 */
export function oneWindowPushArgs(
  channel: string,
  args: readonly unknown[],
): readonly unknown[] {
  const event = args[0];
  if (
    channel !== 'github:pr-status-event' ||
    !isRecord(event) ||
    !isRecord(event.status) ||
    !Array.isArray(event.status.repos)
  )
    return args;
  const repos: unknown[] = event.status.repos.map((repo: unknown) => {
    if (!isRecord(repo) || !isRecord(repo.status)) return repo;
    const { mergeQueue: _mergeQueue, ...status } = repo.status;
    void _mergeQueue;
    return { ...repo, status };
  });
  return [{ ...event, status: { ...event.status, repos } }, ...args.slice(1)];
}

/**
 * Whether a one-window controller may receive this push. An `activityReads`
 * or `pullRequestReads` push names its task, and reaches the controller only
 * for a task's own ids, as its reads do: never a Bot's home or a synthetic
 * scope (CAN-7777, CAN-7778). Every other channel's push is unchanged.
 */
export function oneWindowPushAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  if (
    !ONE_WINDOW_ACTIVITY_CHANNELS.has(channel) &&
    !ONE_WINDOW_PULL_REQUEST_CHANNELS.has(channel)
  )
    return true;
  const event = args[0];
  return isRecord(event) && isOwnWorktree(event);
}

/**
 * The `organize` channels, each held to its own typed shape rather than
 * the ID-only `ONE_WINDOW_REQUEST_FIELDS` (CAN-8093).
 */
export const ONE_WINDOW_ORGANIZE_CHANNELS: ReadonlySet<string> = new Set([
  ...ONE_WINDOW_CAPABILITY_CHANNELS.organize,
  ...ONE_WINDOW_CAPABILITY_CHANNELS.organizeGroups,
]);

const ONE_WINDOW_ORGANIZE_GROUPS_CHANNELS: ReadonlySet<string> = new Set(
  ONE_WINDOW_CAPABILITY_CHANNELS.organizeGroups,
);

/** The capability a host announces to serve one organize channel. */
function organizeCapabilityFor(channel: string): OneWindowCapability {
  return ONE_WINDOW_ORGANIZE_GROUPS_CHANNELS.has(channel)
    ? 'organizeGroups'
    : 'organize';
}

/**
 * One `organize` call with only its reviewed fields and values (CAN-8093).
 * The host's own handler still validates every value.
 */
function oneWindowOrganizeAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const request = args[0];
  if (args.length !== 1 || !isRecord(request)) return false;
  const has = (fields: readonly string[]): boolean =>
    onlyFields(request, new Set(fields));
  switch (channel) {
    case 'sidebar-item-groups:create':
      return (
        has(['scope', 'itemId', 'name', 'color', 'labelHidden']) &&
        isProjectScope(request.scope) &&
        isOwnId(request.itemId) &&
        isOptional(request.name, isGroupName) &&
        isOptional(request.color, isSidebarItemGroupColor) &&
        isOptional(request.labelHidden, isBoolean)
      );
    case 'sidebar-item-groups:update': {
      const patch = [
        'name',
        'color',
        'collapsed',
        'labelHidden',
        'keepWhenEmpty',
      ] as const;
      return (
        has(['scope', 'groupId', ...patch]) &&
        isProjectScope(request.scope) &&
        isSidebarItemGroupId(request.groupId) &&
        patch.some((field) => request[field] !== undefined) &&
        isOptional(request.name, isGroupRename) &&
        isOptional(request.color, isSidebarItemGroupColor) &&
        isOptional(request.collapsed, isBoolean) &&
        isOptional(request.labelHidden, isBoolean) &&
        isOptional(request.keepWhenEmpty, isBoolean)
      );
    }
    case 'sidebar-item-groups:ungroup':
      return (
        has(['scope', 'groupId']) &&
        isProjectScope(request.scope) &&
        isSidebarItemGroupId(request.groupId)
      );
    case 'sidebar-item-groups:move-item':
      return (
        has(['scope', 'itemId', 'groupId']) &&
        'groupId' in request &&
        isProjectScope(request.scope) &&
        isOwnId(request.itemId) &&
        (request.groupId === null || isSidebarItemGroupId(request.groupId))
      );
    case 'worktree:set-pinned':
      return (
        has(['projectId', 'worktreeId', 'pinned']) &&
        isOwnId(request.projectId) &&
        isOwnId(request.worktreeId) &&
        isBoolean(request.pinned)
      );
    case 'worktree:set-hidden':
      return (
        has(['projectId', 'worktreeId', 'hidden']) &&
        isOwnId(request.projectId) &&
        isOwnId(request.worktreeId) &&
        isBoolean(request.hidden)
      );
    default:
      return false;
  }
}

/** The `changes` reads, each held to its own fields (CAN-7777). */
export const ONE_WINDOW_CHANGES_CHANNELS: ReadonlySet<string> = new Set(
  ONE_WINDOW_CAPABILITY_CHANNELS.changes,
);

const ONE_WINDOW_DIFF_SOURCES: ReadonlySet<unknown> = new Set([
  'uncommitted',
  'committed',
  'combined',
]);

/** The longest repository-relative path a `changes` read names. */
const ONE_WINDOW_MAX_PATH_LENGTH = 4096;

/**
 * A path inside the task's repository: relative, bounded, with no `..`
 * segment, NUL or drive letter. The host's `validateFilePath` checks it
 * again.
 */
function isRepoRelativePath(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= ONE_WINDOW_MAX_PATH_LENGTH &&
    !value.includes('\0') &&
    !/^([\\/]|[A-Za-z]:)/.test(value) &&
    !value.split(/[\\/]+/).includes('..')
  );
}

/** One `changes` read with only its reviewed fields and values (CAN-7777). */
function oneWindowChangesReadAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const request = args[0];
  if (args.length !== 1 || !isRecord(request) || !isOwnWorktree(request))
    return false;
  const has = (fields: readonly string[]): boolean =>
    onlyFields(request, new Set(['projectId', 'worktreeId', ...fields]));
  switch (channel) {
    case 'activity:changed-files':
      return has([]);
    case 'activity:file-diff':
      return (
        has(['filePath', 'source', 'repoId']) &&
        isRepoRelativePath(request.filePath) &&
        ONE_WINDOW_DIFF_SOURCES.has(request.source) &&
        isOptional(request.repoId, isOwnId)
      );
    default:
      return false;
  }
}

/** The `terminal` calls, each held to its own fields (CAN-7779). */
const ONE_WINDOW_TERMINAL_CHANNELS: ReadonlySet<string> = new Set(
  ONE_WINDOW_CAPABILITY_CHANNELS.terminal,
);
/** A terminal's size, as `worker.terminal.create` and `resize` bound it. */
const isTerminalSize = (value: unknown): boolean =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 1 &&
  value <= 1000;
const TERMINAL_PROFILES: ReadonlySet<unknown> = new Set([
  'default',
  'zsh',
  'bash',
  'cmd',
  'powershell',
  'git-bash',
]);
/** A terminal's id as the host mints it: a plain token, never a path. */
const ONE_WINDOW_TERMINAL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** The most a terminal write carries: 64 KiB, so at most 64 Ki code units. */
const ONE_WINDOW_MAX_TERMINAL_WRITE = 64 * 1024;

/**
 * One `terminal` call with only its reviewed fields and values (CAN-7779):
 * a task's own ids, and never a command or a path.
 */
function oneWindowTerminalAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const request = args[0];
  if (args.length !== 1 || !isRecord(request) || !isOwnWorktree(request))
    return false;
  const has = (fields: readonly string[]): boolean =>
    onlyFields(request, new Set(['projectId', 'worktreeId', ...fields])) &&
    (!fields.includes('terminalId') ||
      (typeof request.terminalId === 'string' &&
        ONE_WINDOW_TERMINAL_ID.test(request.terminalId)));
  switch (channel) {
    case 'terminal:task-spawn':
      return (
        has([
          'selectedRepoId',
          'relativeCwd',
          'terminalProfileId',
          'cols',
          'rows',
        ]) &&
        isOptional(request.selectedRepoId, isOwnId) &&
        isOptional(request.relativeCwd, isRepoRelativePath) &&
        isOptional(request.terminalProfileId, (profile) =>
          TERMINAL_PROFILES.has(profile),
        ) &&
        isTerminalSize(request.cols) &&
        isTerminalSize(request.rows)
      );
    case 'terminal:task-write':
      return (
        has(['terminalId', 'data', 'idempotencyKey']) &&
        typeof request.data === 'string' &&
        request.data.length <= ONE_WINDOW_MAX_TERMINAL_WRITE &&
        isOptional(request.idempotencyKey, isOwnId)
      );
    case 'terminal:task-resize':
      return (
        has(['terminalId', 'cols', 'rows']) &&
        isTerminalSize(request.cols) &&
        isTerminalSize(request.rows)
      );
    case 'terminal:task-kill':
      return has(['terminalId']);
    case 'terminal:task-list':
      return has([]);
    case 'terminal:task-read-output':
      return (
        has(['terminalId', 'fromSeq']) &&
        typeof request.fromSeq === 'number' &&
        Number.isSafeInteger(request.fromSeq) &&
        request.fromSeq >= 0
      );
    default:
      return false;
  }
}

const ONE_WINDOW_WORKFLOW_RUN_CHANNEL = 'activity:read-chat-workflow-run';
const ONE_WINDOW_WORKFLOW_RUN_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'runId',
]);

/** One chat workflow run read: a task's own ids, its chat's and a `wf_` run id. */
function oneWindowWorkflowRunReadAllowed(args: readonly unknown[]): boolean {
  const request = args[0];
  return (
    args.length === 1 &&
    isRecord(request) &&
    onlyFields(request, ONE_WINDOW_WORKFLOW_RUN_FIELDS) &&
    isOwnWorktree(request) &&
    isOwnId(request.chatId) &&
    typeof request.runId === 'string' &&
    /^wf_[A-Za-z0-9_-]{1,128}$/.test(request.runId)
  );
}

const ONE_WINDOW_TASK_OUTPUT_CHANNEL = 'activity:read-task-output';
const ONE_WINDOW_TASK_OUTPUT_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'taskId',
  'fromOffset',
  'generation',
]);
/** A provider's task id, as the host's `validateTaskId` takes it, bounded. */
const ONE_WINDOW_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * One `backgroundOutput` read (CAN-8752): a task's own ids, its chat and
 * task, and an optional byte offset; never a path.
 */
function oneWindowTaskOutputReadAllowed(args: readonly unknown[]): boolean {
  const request = args[0];
  return (
    args.length === 1 &&
    isRecord(request) &&
    onlyFields(request, ONE_WINDOW_TASK_OUTPUT_FIELDS) &&
    isOwnWorktree(request) &&
    isOwnId(request.chatId) &&
    typeof request.taskId === 'string' &&
    ONE_WINDOW_TASK_ID.test(request.taskId) &&
    isOptional(
      request.fromOffset,
      (offset) =>
        typeof offset === 'number' &&
        Number.isSafeInteger(offset) &&
        offset >= 0,
    ) &&
    // The output file the offset came from (CAN-9783).
    isOptional(
      request.generation,
      (generation) =>
        typeof generation === 'string' && /^[0-9a-f]{16}$/.test(generation),
    )
  );
}

const ONE_WINDOW_WORKFLOW_AGENT_CHANNEL =
  'activity:read-chat-workflow-agent-transcript';
const ONE_WINDOW_WORKFLOW_AGENT_FIELDS: ReadonlySet<string> = new Set([
  ...ONE_WINDOW_WORKFLOW_RUN_FIELDS,
  'agentId',
]);

/** One chat workflow agent's transcript: a run read's ids and a safe agent id. */
function oneWindowWorkflowAgentTranscriptAllowed(
  args: readonly unknown[],
): boolean {
  const request = args[0];
  if (args.length !== 1 || !isRecord(request)) return false;
  const { agentId, ...run } = request;
  return (
    onlyFields(request, ONE_WINDOW_WORKFLOW_AGENT_FIELDS) &&
    typeof agentId === 'string' &&
    /^[A-Za-z0-9_-]{1,128}$/.test(agentId) &&
    oneWindowWorkflowRunReadAllowed([run])
  );
}

const ONE_WINDOW_DELEGATION_PAGE_CHANNEL = 'managed-delegation:transcript-page';
const ONE_WINDOW_DELEGATION_READ_CHANNELS: ReadonlySet<string> = new Set(
  ONE_WINDOW_CAPABILITY_CHANNELS.delegationReads,
);
const ONE_WINDOW_DELEGATION_READ_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'delegationId',
  'runGeneration',
]);
const ONE_WINDOW_DELEGATION_PAGE_FIELDS: ReadonlySet<string> = new Set([
  ...ONE_WINDOW_DELEGATION_READ_FIELDS,
  'beforeSequence',
  'limit',
  'sinceRevision',
]);
/** The most items one paired page asks for: the host's own default page. */
const ONE_WINDOW_DELEGATION_PAGE_LIMIT = 100;

function isPositiveCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/**
 * One delegated agent's transcript read (CAN-9185): that computer's own
 * task, chat and delegation ids, its run, and for a page only its bounds.
 */
function oneWindowDelegationReadAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const request = args[0];
  if (args.length !== 1 || !isRecord(request)) return false;
  const page = channel === ONE_WINDOW_DELEGATION_PAGE_CHANNEL;
  const { runGeneration, limit, beforeSequence, sinceRevision } = request;
  return (
    onlyFields(
      request,
      page
        ? ONE_WINDOW_DELEGATION_PAGE_FIELDS
        : ONE_WINDOW_DELEGATION_READ_FIELDS,
    ) &&
    isOwnWorktree(request) &&
    isOwnId(request.chatId) &&
    isOwnId(request.delegationId) &&
    // A page may name no run (its latest); the snapshot names its run.
    ((page && runGeneration === undefined) || isPositiveCount(runGeneration)) &&
    (limit === undefined ||
      (isPositiveCount(limit) &&
        Number(limit) <= ONE_WINDOW_DELEGATION_PAGE_LIMIT)) &&
    (beforeSequence === undefined || isRevision(beforeSequence)) &&
    (sinceRevision === undefined || isRevision(sinceRevision))
  );
}

interface DelegationPageSchema {
  readonly safeParse: (
    value: unknown,
  ) =>
    | { readonly success: true; readonly data: DelegationPageRead }
    | { readonly success: false };
}

const ONE_WINDOW_DELEGATION_PAGE_SCHEMAS: ReadonlyMap<
  string,
  DelegationPageSchema
> = new Map<string, DelegationPageSchema>([
  ['chat:read-delegation-page', RemoteControlDelegationPageRequestSchema],
  ['chat:read-delegation-content', RemoteControlDelegationContentRequestSchema],
  ['chat:read-delegation-blocks', RemoteControlDelegationBlocksRequestSchema],
]);

interface DelegationPageRead {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly archivedContainerId?: string | undefined;
  readonly messageId?: string;
  readonly target: { readonly delegationId: string };
}

/**
 * One delegated agent's child transcript read (CAN-9185): its channel's own
 * request shape, naming that computer's own task, chat, delegation and child
 * row, and no archived container.
 */
function oneWindowDelegationPageAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const schema = ONE_WINDOW_DELEGATION_PAGE_SCHEMAS.get(channel);
  if (schema === undefined || args.length !== 1) return false;
  const parsed = schema.safeParse(args[0]);
  if (!parsed.success) return false;
  const read = parsed.data;
  return (
    read.archivedContainerId === undefined &&
    isOwnWorktree({ projectId: read.projectId, worktreeId: read.worktreeId }) &&
    isOwnId(read.chatId) &&
    isOwnId(read.target.delegationId) &&
    (read.messageId === undefined || isOwnId(read.messageId))
  );
}

const ONE_WINDOW_TOOL_OUTPUT_READ_CHANNEL = 'chat:read-tool-output';
const ONE_WINDOW_TOOL_OUTPUT_CANCEL_CHANNEL = 'chat:cancel-tool-output';
const ONE_WINDOW_TOOL_OUTPUT_READ_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'messageId',
  'toolUseId',
  'requestId',
  'reference',
  'offset',
  'limit',
]);

/**
 * A read of one tool result's content: that computer's own task, chat,
 * message and tool call, the reference that tool result carries, and a byte
 * range the host also checks. Never a path, an archive or history.
 */
function isToolResultRead(
  request: Record<string, unknown>,
  isReference: (value: unknown) => boolean,
  maxLimit: number,
  minLimit: number,
): boolean {
  return (
    isOwnWorktree(request) &&
    isOwnId(request.chatId) &&
    isOwnId(request.messageId) &&
    isOwnId(request.toolUseId) &&
    isReference(request.reference) &&
    typeof request.offset === 'number' &&
    Number.isSafeInteger(request.offset) &&
    request.offset >= 0 &&
    typeof request.limit === 'number' &&
    Number.isSafeInteger(request.limit) &&
    request.limit >= minLimit &&
    request.limit <= maxLimit
  );
}

/**
 * A tool output read names a task's own ids, its chat, message and tool
 * call, and a reference; a cancel names its request only (CAN-9186).
 */
function oneWindowToolOutputAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const request = args[0];
  if (args.length !== 1 || !isRecord(request)) return false;
  if (channel === ONE_WINDOW_TOOL_OUTPUT_CANCEL_CHANNEL)
    return (
      onlyFields(request, new Set(['requestId'])) &&
      typeof request.requestId === 'string'
    );
  return (
    onlyFields(request, ONE_WINDOW_TOOL_OUTPUT_READ_FIELDS) &&
    typeof request.requestId === 'string' &&
    // The page range the host reads (`validateChatToolOutputRequest`).
    isToolResultRead(
      request,
      (value) => PersistedToolOutputReferenceSchema.safeParse(value).success,
      65_536,
      4,
    )
  );
}

const ONE_WINDOW_VISUAL_READ_CHANNEL = 'chat:read-visual';
const ONE_WINDOW_VISUAL_READ_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'messageId',
  'toolUseId',
  'reference',
  'offset',
  'limit',
]);

/**
 * A visual read names a task's own ids, its chat, message and tool call, the
 * visual's reference and a byte range, and nothing else (CAN-9383).
 */
function oneWindowVisualReadAllowed(args: readonly unknown[]): boolean {
  const request = args[0];
  return (
    args.length === 1 &&
    isRecord(request) &&
    onlyFields(request, ONE_WINDOW_VISUAL_READ_FIELDS) &&
    // The reference and range the host reads (`validateChatVisualReadRequest`).
    isToolResultRead(request, isVisualReference, 1_048_576, 1) &&
    isWithinVisual(request)
  );
}

/** A visual reference whose artifact id is the one its digest names. */
function isVisualReference(value: unknown): boolean {
  const reference = CoreChatVisualReferenceSchema.safeParse(value);
  return (
    reference.success &&
    reference.data.artifactId === `sha256-v1-${reference.data.sha256}`
  );
}

/** A read that starts within the visual it names. */
function isWithinVisual(request: Record<string, unknown>): boolean {
  const reference = CoreChatVisualReferenceSchema.safeParse(request.reference);
  return (
    reference.success &&
    typeof request.offset === 'number' &&
    request.offset <= reference.data.byteLength
  );
}

const ONE_WINDOW_IMAGE_BLOCK_CHANNEL = 'chat:read-image-block';
const ONE_WINDOW_IMAGE_BLOCK_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'messageId',
  'blockOrdinal',
]);

/** One image block read: a task's own ids, its chat, message and position. */
function oneWindowImageBlockReadAllowed(args: readonly unknown[]): boolean {
  const request = args[0];
  return (
    args.length === 1 &&
    isRecord(request) &&
    onlyFields(request, ONE_WINDOW_IMAGE_BLOCK_FIELDS) &&
    isOwnWorktree(request) &&
    isOwnId(request.chatId) &&
    isOwnId(request.messageId) &&
    typeof request.blockOrdinal === 'number' &&
    Number.isSafeInteger(request.blockOrdinal) &&
    request.blockOrdinal >= 0
  );
}

/** The model catalog, read without the options that start discovery. */
function oneWindowModelRegistryReadAllowed(args: readonly unknown[]): boolean {
  if (args.length === 0) return true;
  const [request] = args;
  return (
    args.length === 1 &&
    (request === undefined ||
      (isRecord(request) && Object.keys(request).length === 0))
  );
}

/**
 * Whether a one-window controller may invoke or send on `channel` with these
 * arguments. A read-only channel's arguments only select what to read, so the
 * host's own handler validates them; the model catalog is read without
 * options. A call that changes anything must carry only the fields of its
 * allowlist (`ONE_WINDOW_REQUEST_FIELDS`, `ONE_WINDOW_CHAT_COMMAND_FIELDS`),
 * and one with no allowlist is refused.
 */
export function oneWindowInvocationAllowed(
  channel: string,
  args: readonly unknown[],
  capabilities?: ReadonlySet<string>,
): boolean {
  if (!oneWindowChannelAllowed(channel)) return false;
  if (channel === ONE_WINDOW_MODEL_REGISTRY_CHANNEL)
    return oneWindowModelRegistryReadAllowed(args);
  // A task's Activity reads name its own ids, only where the host announced
  // them; their pushes are never called (CAN-7777).
  if (ONE_WINDOW_ACTIVITY_CHANNELS.has(channel))
    return (
      (capabilities === undefined || capabilities.has('activityReads')) &&
      oneWindowActivityReadAllowed(channel, args)
    );
  // A task's pull request refreshes name its own ids, only where the host
  // announced them; its status push is never called (CAN-7778).
  if (ONE_WINDOW_PULL_REQUEST_CHANNELS.has(channel))
    return (
      (capabilities === undefined || capabilities.has('pullRequestReads')) &&
      oneWindowPullRequestReadAllowed(channel, args)
    );
  // The plugin catalog names its project and nothing else (CAN-8379).
  if (channel === ONE_WINDOW_PLUGIN_CATALOG_CHANNEL) {
    const request = args[0];
    return (
      args.length === 1 &&
      isRecord(request) &&
      onlyFields(request, ONE_WINDOW_PLUGIN_CATALOG_FIELDS) &&
      isHostedId(request.projectId)
    );
  }
  if (ONE_WINDOW_READ_CHANNELS.has(channel)) return true;
  // A task's own shells, where announced (CAN-7779).
  if (ONE_WINDOW_TERMINAL_CHANNELS.has(channel))
    return (
      (capabilities === undefined || capabilities.has('terminal')) &&
      oneWindowTerminalAllowed(channel, args)
    );
  // A task's changes name a path, so each read is held to its fields, and
  // only where the host announced them (CAN-7777).
  if (ONE_WINDOW_CHANGES_CHANNELS.has(channel))
    return (
      (capabilities === undefined || capabilities.has('changes')) &&
      oneWindowChangesReadAllowed(channel, args)
    );
  // A chat's workflow run read names ids only, where the host announced it
  // (CAN-8572).
  if (channel === ONE_WINDOW_WORKFLOW_RUN_CHANNEL)
    return (
      (capabilities === undefined || capabilities.has('workflowRuns')) &&
      oneWindowWorkflowRunReadAllowed(args)
    );
  // A process's output, by its task's ids, where announced (CAN-8752).
  if (channel === ONE_WINDOW_TASK_OUTPUT_CHANNEL)
    return (
      (capabilities === undefined || capabilities.has('backgroundOutput')) &&
      oneWindowTaskOutputReadAllowed(args)
    );
  if (channel === ONE_WINDOW_WORKFLOW_AGENT_CHANNEL)
    return (
      (capabilities === undefined ||
        capabilities.has('workflowAgentTranscripts')) &&
      oneWindowWorkflowAgentTranscriptAllowed(args)
    );
  // A delegated agent's transcript names ids only, where the host announced
  // it (CAN-9185).
  if (ONE_WINDOW_DELEGATION_READ_CHANNELS.has(channel))
    return (
      (capabilities === undefined || capabilities.has('delegationReads')) &&
      oneWindowDelegationReadAllowed(channel, args)
    );
  // A delegated agent's child transcript, where the host announced it
  // (CAN-9185).
  if (ONE_WINDOW_DELEGATION_PAGE_SCHEMAS.has(channel))
    return (
      (capabilities === undefined || capabilities.has('delegationPages')) &&
      oneWindowDelegationPageAllowed(channel, args)
    );
  // A tool result's full output names ids and its reference only, where
  // the host announced it (CAN-9186).
  if (
    channel === ONE_WINDOW_TOOL_OUTPUT_READ_CHANNEL ||
    channel === ONE_WINDOW_TOOL_OUTPUT_CANCEL_CHANNEL
  )
    return (
      (capabilities === undefined || capabilities.has('toolOutput')) &&
      oneWindowToolOutputAllowed(channel, args)
    );
  // A tool result's visual names ids and its reference only, where the host
  // announced it (CAN-9383).
  if (channel === ONE_WINDOW_VISUAL_READ_CHANNEL)
    return (
      (capabilities === undefined || capabilities.has('chatVisuals')) &&
      oneWindowVisualReadAllowed(args)
    );
  // A chat's saved image, where the host announced it (CAN-9186).
  if (channel === ONE_WINDOW_IMAGE_BLOCK_CHANNEL)
    return (
      (capabilities === undefined || capabilities.has('images')) &&
      oneWindowImageBlockReadAllowed(args)
    );
  if (channel === ONE_WINDOW_CHAT_COMMAND_CHANNEL)
    return oneWindowChatCommandAllowed(args, capabilities);
  if (ONE_WINDOW_ORGANIZE_CHANNELS.has(channel))
    // Only for a session whose host announced the channel's capability:
    // `organize` (CAN-8093), or `organizeGroups` to create or edit a group
    // (CAN-8400).
    return (
      (capabilities === undefined ||
        capabilities.has(organizeCapabilityFor(channel))) &&
      oneWindowOrganizeAllowed(channel, args)
    );
  const fields = ONE_WINDOW_REQUEST_FIELDS.get(channel);
  const requiredCapability = ONE_WINDOW_REQUEST_CAPABILITY[channel];
  if (
    capabilities !== undefined &&
    (requiredCapability === undefined || !capabilities.has(requiredCapability))
  )
    return false;
  const request = args[0];
  if (
    fields === undefined ||
    args.length !== 1 ||
    !isRecord(request) ||
    !onlyFields(request, fields)
  )
    return false;
  if (channel === ONE_WINDOW_APPROVAL_RESPOND_CHANNEL)
    return oneWindowApprovalResponseAllowed(request);
  if (channel === ONE_WINDOW_PLAN_WRITE_CHANNEL)
    return matchesShape(request, PLAN_APPROVAL_WRITE);
  // That computer's own task: never a synthetic workspace (CAN-8903).
  if (channel === ONE_WINDOW_SUMMARY_REFRESH_CHANNEL && !isOwnWorktree(request))
    return false;
  const values = ONE_WINDOW_REQUEST_VALUES.get(channel);
  return (
    values !== undefined &&
    Object.entries(values).every(([field, kind]) =>
      fieldValueAllowed(kind, request[field]),
    )
  );
}

/**
 * Whether a one-window controller may send (`ipc.send`, no reply) on
 * `channel` with these arguments. Every call that changes something is an
 * invoke on this computer, so a send of one would be dropped without a
 * reply; it is refused instead, and only the read-only channels may be sent.
 */
export function oneWindowSendAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  return (
    ONE_WINDOW_READ_CHANNELS.has(channel) &&
    oneWindowInvocationAllowed(channel, args)
  );
}

/**
 * The channels a host serves to this controller, from the capabilities it
 * announced: what the controlling side may call on that computer. Names this
 * build does not know are ignored, so a newer host never widens an older
 * controller's list.
 */
export function oneWindowChannelsFor(
  capabilities: readonly string[],
): ReadonlySet<string> {
  const channels = new Set<string>();
  for (const name of capabilities) {
    if (!isOneWindowCapability(name)) continue;
    for (const channel of ONE_WINDOW_CAPABILITY_CHANNELS[name])
      channels.add(channel);
  }
  return channels;
}

/**
 * The `session.hello.controller` a desktop sends to connect in one-window
 * mode: the oldest protocol it works with, and the mode. Without it a
 * desktop controller is the separate window, held to the exact match.
 */
export function oneWindowControllerProfile(): NonNullable<
  HelloParams['controller']
> {
  return {
    kind: 'desktop',
    minVersion: DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION,
    mode: DESKTOP_ONE_WINDOW_MODE,
  };
}

/**
 * What a one-window controller may call on a host, from the host's answer to
 * its hello; null when it may call nothing but the core operations, so the
 * host (or this computer) needs an update first.
 *
 * - A host that admitted the mode announces its capabilities: their channels.
 * - A host released before the mode, on this computer's exact protocol,
 *   serves the full tunnel, so the read-only capabilities read the same on
 *   both sides. It offers none of the calls that change something: it has
 *   no field allowlists or one-window checks to hold them to (CAN-7854).
 * - Any other host, below the floor or on another protocol without the mode,
 *   serves nothing.
 */
const ONE_WINDOW_READ_CAPABILITIES: readonly OneWindowCapability[] = [
  'approvals',
  'chats',
  'composer',
  'sidebar',
];

/**
 * The known one-window capabilities a host serves to this controller, from its
 * hello. Kept distinct from channel membership so capabilities that share a
 * multiplexed channel (such as `send` and `createChat` on `chat:command`)
 * negotiate independently with older hosts.
 */
export function oneWindowHostCapabilitySet(
  hello: HelloResult,
  local: RemoteVersion,
): ReadonlySet<OneWindowCapability> | null {
  const hostVersion = hello.version?.protocolVersion;
  if (
    hostVersion === undefined ||
    hostVersion < DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION
  )
    return null;
  const announced = hello.features?.oneWindow;
  if (announced !== undefined) {
    return new Set(announced.capabilities.filter(isOneWindowCapability));
  }
  return hostVersion === local.protocolVersion
    ? new Set(ONE_WINDOW_READ_CAPABILITIES)
    : null;
}

export function oneWindowHostChannels(
  hello: HelloResult,
  local: RemoteVersion,
): ReadonlySet<string> | null {
  const capabilities = oneWindowHostCapabilitySet(hello, local);
  if (!capabilities) return null;
  return oneWindowChannelsFor(Array.from(capabilities));
}
