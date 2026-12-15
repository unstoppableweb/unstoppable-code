/**
 * How an App Advisor call's MCP HTTP reply travels (CAN-10157 S6c):
 * - `streamed`: the call waits on a question asked in its chat. A buffered
 *   reply sends its headers only when the call ends, and the MCP client
 *   (undici) drops it at its 5-minute `headersTimeout`.
 * - `buffered-abort-on-close`: buffered, and a client that gives up ends the
 *   call (CAN-4169, CAN-9654).
 * - `buffered`: buffered; only a stopped turn ends the call.
 */
export type AppAdvisorCallTransport =
  | 'streamed'
  | 'buffered-abort-on-close'
  | 'buffered';

const SHARED_RUN_COMMENT_WRITES: ReadonlySet<unknown> = new Set([
  'shared_run.comment.create',
  'shared_run.comment.reply',
  'shared_run.comment.update',
]);

/**
 * The ONE rule for an App Advisor call's transport. The MCP proxy reads it
 * for a direct call, and RunApprovedAction for the call it replays, so a
 * replay travels as a direct call of its stored action would.
 */
export function appAdvisorCallTransport(
  key: string | null | undefined,
  args: unknown,
  admittedTurn: boolean,
): AppAdvisorCallTransport {
  if (key === 'set_project_work_entry_auto_delete')
    return 'buffered-abort-on-close';
  if (key === 'set_work_entry_auto_delete') return 'buffered-abort-on-close';
  if (key !== 'dispatch_action' || typeof args !== 'object' || args === null)
    return 'buffered';
  const action: unknown = Reflect.get(args, 'action');
  const type: unknown =
    typeof action === 'object' && action !== null
      ? Reflect.get(action, 'type')
      : undefined;
  // SetBaseBranch asks about an open pull request in the chat (CAN-6024).
  if (type === 'worktree.set_base_branch') return 'streamed';
  // A shared run comment waits on its approval card. Only with a turn: a
  // call without one stays unsignalled, so the port refuses its write.
  if (admittedTurn && SHARED_RUN_COMMENT_WRITES.has(type))
    return 'buffered-abort-on-close';
  return 'buffered';
}
