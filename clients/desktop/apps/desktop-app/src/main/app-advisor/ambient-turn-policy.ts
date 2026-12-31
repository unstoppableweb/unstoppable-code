// ---------------------------------------------------------------------------
// The ambient Slack turn policy (CAN-9801).
//
// An ambient turn answers someone other than this computer's owner: their
// untagged message in a Slack thread the owner's agent replied in. Its text
// is untrusted, so the turn is held to a read-only allowlist in the tool
// routing, not only in its prompt:
//
// - Orchestrator tools: SearchActions and DispatchAction, held to the
//   actions below, and GetGitHubPullRequestStatus. Everything else (files,
//   worktree contents, memory, MCP tools, other chats, the browser, watchers,
//   questions) is refused by `runAppAdvisorTool`.
// - Actions: the Slack thread and its files, and project and task names.
//   Nothing that starts work (task creation, sends to other chats, workflow
//   runs, automations) is on it.
// - Claude's own tools: the PreToolUse gate refuses every tool but the three
//   Orchestrator tools above (and ToolSearch, which only loads their
//   schemas), before Full Access is considered.
// - Approvals: a check that would ask the owner is denied at once; the owner
//   is never prompted.
// - Harnesses: only Claude routes every tool through those gates. Any other
//   harness refuses the turn (`SLACK_AMBIENT_UNAVAILABLE_REFUSAL`).
//
// A turn is ambient when its message ID carries the ambient prefix the web
// derives (`isSlackAmbientMessageId`). The Orchestrator dispatch records
// each chat's current turn here before the provider sees it; a reload of the
// same turn keeps its ID, an automatic resume of an ambient turn is refused,
// and a resume never makes an ambient turn's chat unrestricted. Anything this
// module can't decide reads as restricted.
// ---------------------------------------------------------------------------

import {
  APP_ADVISOR_TOOL_REGISTRY,
  type AppAdvisorToolKey,
} from '@canopy/execution-engine/lib/app-advisor-tools';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';

export { isSlackAmbientMessageId };

/** One Orchestrator chat. */
export interface AmbientTurnChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

/** The Orchestrator tools an ambient turn may call. */
export const AMBIENT_TURN_TOOL_KEYS: ReadonlySet<AppAdvisorToolKey> =
  new Set<AppAdvisorToolKey>([
    'search_actions',
    'dispatch_action',
    'get_github_pull_request_status',
  ]);

/** The actions an ambient turn may search for and dispatch: reads only. */
export const AMBIENT_TURN_ACTION_TYPES: ReadonlySet<string> = new Set([
  'slack_thread.read',
  'slack_thread.open_file',
  'projects.list',
  'projects.list_tasks',
]);

/**
 * Claude's own tools an ambient turn may call besides the Orchestrator
 * tools: ToolSearch only loads deferred tool schemas.
 */
const AMBIENT_TURN_CLAUDE_TOOLS: ReadonlySet<string> = new Set(['ToolSearch']);

/** What a refused tool or action answers in an ambient turn. */
export const AMBIENT_TURN_TOOL_REFUSAL =
  "Not available while answering someone else's Slack message. This turn can only read the Slack thread, GitHub status, and project and task names.";

/** What a check that would ask the owner answers in an ambient turn. */
export const AMBIENT_TURN_APPROVAL_DENIAL =
  "Denied: this turn answers someone else's Slack message, so nothing that needs an approval runs and the owner isn't asked.";

/**
 * Chats whose current Orchestrator turn is ambient. An entry lasts until the
 * chat's next ordinary turn, or the app quits: a deleted or archived chat's
 * entry stays, which only keeps a chat no one can send to restricted. It
 * holds one short key per chat whose latest turn was ambient, like the Bot
 * memory turn record, so it isn't pruned on deletion.
 */
const ambientChats = new Set<string>();

function chatKey(chat: AmbientTurnChat): string {
  return `${chat.projectId}\u0000${chat.worktreeId}\u0000${chat.chatId}`;
}

/**
 * Records the turn an Orchestrator dispatch is starting in `chat`, before the
 * provider sees its message. `resumes` marks a resume of the chat's previous
 * turn: it never makes an ambient chat unrestricted.
 */
export function recordOrchestratorTurn(
  chat: AmbientTurnChat,
  userMessageId: string,
  options: { readonly resumes?: boolean } = {},
): void {
  const key = chatKey(chat);
  if (isSlackAmbientMessageId(userMessageId)) {
    ambientChats.add(key);
    return;
  }
  if (options.resumes === true) return;
  ambientChats.delete(key);
}

/**
 * Whether `chat` is in an ambient turn: its recorded turn, or the provider's
 * own turn message ID when the caller has it.
 */
export function isAmbientTurnActive(
  chat: AmbientTurnChat,
  turnUserMessageId?: string,
): boolean {
  return (
    ambientChats.has(chatKey(chat)) ||
    isSlackAmbientMessageId(turnUserMessageId)
  );
}

/** Whether an ambient turn may call an Orchestrator tool. */
export function isAmbientTurnToolAllowed(key: AppAdvisorToolKey): boolean {
  return AMBIENT_TURN_TOOL_KEYS.has(key);
}

/** Whether an ambient turn may search for or dispatch an action. */
export function isAmbientTurnActionAllowed(type: string): boolean {
  return AMBIENT_TURN_ACTION_TYPES.has(type);
}

/**
 * Whether an ambient turn may call a tool by its Claude name: exactly the
 * Orchestrator tools' registered names, so a plugin server that imitates
 * their prefix is never allowed.
 */
export function isAmbientTurnClaudeToolAllowed(toolName: string): boolean {
  if (AMBIENT_TURN_CLAUDE_TOOLS.has(toolName)) return true;
  for (const key of AMBIENT_TURN_TOOL_KEYS) {
    if (APP_ADVISOR_TOOL_REGISTRY[key].claudeToolName === toolName) return true;
  }
  return false;
}

/** The action type a raw DispatchAction call names, or null. */
function dispatchedActionType(rawArgs: unknown): string | null {
  if (typeof rawArgs !== 'object' || rawArgs === null) return null;
  const action: unknown = Reflect.get(rawArgs, 'action');
  if (typeof action !== 'object' || action === null) return null;
  const type: unknown = Reflect.get(action, 'type');
  return typeof type === 'string' ? type : null;
}

/**
 * The tool routing's gate on an Orchestrator tool call: the refusal for a
 * call an ambient turn may not make, or null. A DispatchAction call is read
 * before anything about it is resolved; one whose action can't be read is
 * refused. The tool routes carry no turn message ID, so this reads the
 * chat's record; Claude, the only harness that runs ambient turns, also
 * holds every call to the same allowlist against its own turn message ID
 * (`ambientTurnClaudeToolRefusal`).
 */
export function ambientTurnToolRefusal(
  chat: AmbientTurnChat,
  key: AppAdvisorToolKey,
  rawArgs: unknown,
): string | null {
  if (!isAmbientTurnActive(chat)) return null;
  if (!isAmbientTurnToolAllowed(key)) return AMBIENT_TURN_TOOL_REFUSAL;
  if (key === 'dispatch_action') {
    const type = dispatchedActionType(rawArgs);
    if (type === null || !isAmbientTurnActionAllowed(type)) {
      return AMBIENT_TURN_TOOL_REFUSAL;
    }
  }
  return null;
}

/**
 * Claude's PreToolUse gate on any tool call, its own tools included, before
 * every mode: the refusal for a call an ambient turn may not make, or null.
 * It reads the provider's own turn message ID as well as the chat's record,
 * and holds a DispatchAction call to the read-only actions itself, so a
 * still-running ambient turn stays held even after a newer dispatch has
 * recorded the chat's next turn.
 */
export function ambientTurnClaudeToolRefusal(
  chat: AmbientTurnChat,
  turnUserMessageId: string | undefined,
  toolName: string,
  toolInput: unknown,
): string | null {
  if (!isAmbientTurnActive(chat, turnUserMessageId)) return null;
  if (!isAmbientTurnClaudeToolAllowed(toolName)) {
    return AMBIENT_TURN_TOOL_REFUSAL;
  }
  if (toolName === APP_ADVISOR_TOOL_REGISTRY.dispatch_action.claudeToolName) {
    const type = dispatchedActionType(toolInput);
    if (type === null || !isAmbientTurnActionAllowed(type)) {
      return AMBIENT_TURN_TOOL_REFUSAL;
    }
  }
  return null;
}

/**
 * Whether the chat's latest user message is an ambient Slack message: an
 * automatic retry or resume never replays it.
 */
export function isLatestUserMessageAmbient(
  messages: readonly { readonly role: string; readonly id: string }[],
): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user') return isSlackAmbientMessageId(message.id);
  }
  return false;
}
