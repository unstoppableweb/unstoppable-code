import type {
  ChatHookAction,
  HookOverrides,
} from '../../workspace/workspace-config-types';

/** A chat hook action's stable overlay identity, as desktop-shared names it. */
export function chatHookActionOverlayKey(action: ChatHookAction): string {
  return `chat:${action.prompt.trim()}`;
}

/**
 * Binds each chat and pipeline action of `next` to an execution context. An
 * action that was already enabled in `previous` (the same pipeline, or the
 * same chat action) keeps the context it was bound to; a new one takes
 * `context`. A context the caller put on an action is always dropped first,
 * so a binding only ever comes from the host.
 */
export function bindHookExecutionContexts(
  next: HookOverrides | undefined,
  previous: HookOverrides | undefined,
  context: string | undefined,
): HookOverrides | undefined {
  if (next === undefined) return next;
  for (const [trigger, actions] of Object.entries(next)) {
    for (const action of actions ?? []) {
      if (action.type !== 'pipeline' && action.type !== 'chat') continue;
      const old = previous?.[trigger]?.find((candidate) => {
        if (candidate.type !== action.type) return false;
        return action.type === 'pipeline'
          ? candidate.type === 'pipeline' &&
              candidate.id === action.id &&
              candidate.source === action.source
          : candidate.type === 'chat' &&
              chatHookActionOverlayKey(candidate) ===
                chatHookActionOverlayKey(action);
      });
      delete action.executionContext;
      if (old?.type === action.type) {
        if (old.executionContext !== undefined)
          action.executionContext = old.executionContext;
      } else if (context !== undefined) action.executionContext = context;
    }
  }
  return next;
}
