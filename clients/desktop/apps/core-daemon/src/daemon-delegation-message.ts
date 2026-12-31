import type { DelegationActorHost } from '@canopy/core-runtime/node/agent/delegation-actor/actor-host';
import type {
  CoreDelegationLocalRuntime,
  DelegationMessageDeliveryOutcome,
} from '@canopy/core-runtime/node/agent/delegation-control';
import type { AgentDelegationError } from '@canopy/protocol/delegation';
import {
  daemonParentOwner,
  type DaemonDelegationChatTarget,
  type DaemonDelegationParents,
} from './daemon-parent-delegation';
import {
  DAEMON_CHILD_NEEDS_TURN,
  DAEMON_CHILD_TURN_WITHOUT_DELEGATES,
} from './delegated-child-policy';

export type DaemonDelegationMessages = Required<
  Pick<CoreDelegationLocalRuntime, 'message'>
>;

type Refusal = Extract<
  Extract<DelegationMessageDeliveryOutcome, { kind: 'result' }>['result'],
  { ok: false }
>;

const refused = (
  code: Refusal['code'],
  error: string,
): DelegationMessageDeliveryOutcome => ({
  kind: 'result',
  result: { ok: false, code, error },
});

const NOT_FOUND = 'The delegation was not found in this chat.';
const NEVER_STARTED = 'This delegate never started. Start a new delegate.';
const BEFORE_CONTINUING =
  "This delegate was started by a version that couldn't continue delegates. Start a new delegate.";

function refusalCode(code: AgentDelegationError['code']): Refusal['code'] {
  switch (code) {
    case 'capacity_exceeded':
      return 'busy';
    case 'invalid_request':
      return 'invalid_request';
    case 'parent_unavailable':
      return 'parent_unavailable';
    default:
      return 'failed';
  }
}

export function createDaemonDelegationMessages(options: {
  readonly brokers: Pick<DelegationActorHost, 'existingActor'>;
  readonly chatTurn: DaemonDelegationParents['chatTurn'];
  readonly turnWithoutDelegates: (
    target: DaemonDelegationChatTarget,
  ) => boolean;
}): DaemonDelegationMessages {
  return {
    message: async ({
      projectId,
      worktreeId,
      chatId,
      delegationId,
      operation,
      message,
      operationId,
      expectedStore,
    }) => {
      const target = { projectId, worktreeId, chatId };
      const actor = await options.brokers.existingActor(target);
      const turn = options.chatTurn(target);
      if (!actor || actor === 'closing' || (!turn && operation !== 'interrupt'))
        return refused(
          'parent_unavailable',
          options.turnWithoutDelegates(target)
            ? DAEMON_CHILD_TURN_WITHOUT_DELEGATES
            : DAEMON_CHILD_NEEDS_TURN,
        );
      const { broker } = actor;
      const toolCallId = `user-message:${operationId}`;
      const parent = {
        ...daemonParentOwner(target, turn?.harness),
        turnId: turn?.turnId ?? toolCallId,
        toolCallId,
        controlAuthor: 'user' as const,
        ...(turn && { userMessageId: turn.messageId }),
      };
      const known = broker.inspect(parent, delegationId);
      if (!known) return refused('not_found', NOT_FOUND);
      if (known.workspaceDiscarded)
        return refused('discarded', 'The delegate workspace was discarded.');
      if (broker.recordStore(parent, delegationId) !== expectedStore)
        return refused('busy', 'The delegate has just changed. Try again.');
      if (
        operation !== 'interrupt' &&
        known.status !== 'pending' &&
        known.status !== 'running' &&
        !known.routeSnapshot?.capabilities.includes('resume')
      )
        return refused(
          'failed',
          known.routeSnapshot ? BEFORE_CONTINUING : NEVER_STARTED,
        );
      const result = await broker.message(
        parent,
        operation === 'interrupt'
          ? { delegationId, operation }
          : { delegationId, operation, message },
        operationId,
      );
      return result.ok
        ? { kind: 'result', result: { ok: true, snapshot: result.value } }
        : refused(refusalCode(result.error.code), result.error.message);
    },
  };
}
