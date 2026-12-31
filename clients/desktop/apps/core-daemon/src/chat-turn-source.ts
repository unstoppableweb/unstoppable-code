import type { CoreChatTurnRunAudit } from '@canopy/protocol/canopy-core';
import type { ChatTab } from './chat-turn-dispatch-match';

const CONTINUATIONS: ReadonlySet<string> = new Set([
  'auto_resume',
  'deferred_tools_reload',
  'immediate_turn_restart',
  'watcher',
]);

export function knownNotByPerson(
  message: ChatTab['messages'][number] | undefined,
): boolean {
  const source = message?.userMessageSource;
  return (
    message?.watcherFired !== undefined ||
    source === 'watcher' ||
    chatTurnSource(message).turnSource === 'agent'
  );
}

export function chatTurnSource(
  message: ChatTab['messages'][number] | undefined,
  run: {
    readonly agentSend?: boolean;
    readonly automationRun?: boolean;
    readonly retry?: boolean;
  } = {},
): Pick<CoreChatTurnRunAudit, 'initiationSource' | 'turnSource'> {
  const source = message?.userMessageSource;
  if (
    run.agentSend === true ||
    (run.automationRun === true && message?.autoResume === undefined) ||
    message?.agentSent !== undefined ||
    source === 'agent'
  )
    return { initiationSource: 'automation', turnSource: 'agent' };
  if (source === 'hook')
    return { initiationSource: 'hook', turnSource: 'agent' };
  if (
    run.retry === true ||
    message?.watcherFired !== undefined ||
    message?.autoResume !== undefined ||
    (source !== undefined && CONTINUATIONS.has(source))
  )
    return { initiationSource: 'automation', turnSource: 'continuation' };
  return { initiationSource: 'user', turnSource: 'person' };
}
