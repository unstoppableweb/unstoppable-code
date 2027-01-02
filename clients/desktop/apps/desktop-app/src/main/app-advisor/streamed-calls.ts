export type AppAdvisorCallTransport =
  | 'streamed'
  | 'buffered-abort-on-close'
  | 'buffered';

const ABORTED_ON_CLOSE_WRITES: ReadonlySet<unknown> = new Set([
  'shared_run.comment.create',
  'shared_run.comment.reply',
  'shared_run.comment.update',
  'slack.send_message',
]);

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
  if (type === 'worktree.set_base_branch') return 'streamed';
  if (admittedTurn && ABORTED_ON_CLOSE_WRITES.has(type))
    return 'buffered-abort-on-close';
  return 'buffered';
}
