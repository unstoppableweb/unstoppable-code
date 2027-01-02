import { REPLY_READ_MARGIN_MINUTES } from '../../pipeline/host/step-artifacts';
import {
  parseWorkspaceContext,
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  abortReasonError,
  waitForAgentReplyTurn,
  type AgentReplyWaitDeps,
} from './agent-reply-wait';

export type ReplyRead =
  | {
      kind: 'reply';
      reply: {
        messageId: string;
        text: string;
        fullText: string;
        truncated: boolean;
      };
    }
  | { kind: 'not_settled' | 'no_reply' };

type Failure = {
  status: 'failure';
  failureReason: 'turn_failed' | 'reply_timed_out' | 'no_credits' | 'not_found';
  error: string;
  outputs: Record<string, string>;
  creditsRefusal?: {
    billingOwner: string;
    signInProvider?: 'claude' | 'codex';
  };
};
export type ReplyResult =
  | Failure
  | { status: 'success'; outputs: Record<string, string> };

export interface ReplyAttempt {
  chatId: string;
  messageId?: string;
  replyTimeoutMinutes: number;
  runOwner: WorkspaceContext;
  startedAt?: number;
  deadlineAt: number;
  signal: AbortSignal;
  pinnedTurnId?: string;
  pin(turnId: string): Promise<void>;
  read(turnId: string): Promise<ReplyRead>;
  writeReply(text: string): Promise<string>;
  billingOwner(): Promise<string>;
  recheckMs?: number;
}

const READ_RETRY_MS = 1_000;
const READ_COALESCE_MS = 250;
const STEP_BOUND_SLACK_MS = 60_000;

function failure(
  failureReason: Failure['failureReason'],
  error: string,
  outputs: Record<string, string>,
): Failure {
  return { status: 'failure', failureReason, error, outputs: { ...outputs } };
}

function timedOut(outputs: Record<string, string>, error: string): Failure {
  return failure('reply_timed_out', error, {
    ...outputs,
    reply_state: 'timed_out',
  });
}

function turnFailed(outputs: Record<string, string>): Failure {
  return failure(
    'turn_failed',
    "Couldn't get a reply from this chat. The agent's turn failed before a reply was sent.",
    outputs,
  );
}

function outOfCredits(
  outputs: Record<string, string>,
  billingOwner: string,
  signInProvider?: 'claude' | 'codex',
): Failure {
  return {
    ...failure(
      'no_credits',
      "Couldn't get a reply from this chat because it ran out of credits.",
      outputs,
    ),
    creditsRefusal: {
      billingOwner,
      ...(signInProvider === undefined ? {} : { signInProvider }),
    },
  };
}

function stepDeadlineMessage(chatId: string): string {
  return `No reply from chat \`${chatId}\` before the step deadline`;
}

function replyTimeoutMessage(chatId: string, minutes: number): string {
  return `No reply from chat \`${chatId}\` within ${minutes} minute${minutes === 1 ? '' : 's'}`;
}

async function creditRefusal(
  outputs: Record<string, string>,
  attempt: ReplyAttempt,
  refusal: {
    signInProvider?: 'claude' | 'codex';
    billingOwner?: string;
  } = {},
): Promise<Failure> {
  const { signInProvider } = refusal;
  const { runOwner } = attempt;
  const recorded =
    refusal.billingOwner === undefined
      ? null
      : parseWorkspaceContext(refusal.billingOwner);
  const billed =
    recorded === null
      ? await attempt.billingOwner()
      : serializeWorkspaceContext(recorded);
  outputs.billing_owner =
    billed === serializeWorkspaceContext(runOwner) ? billed : '';
  return outOfCredits(outputs, billed, signInProvider);
}

function nextChange(
  deps: AgentReplyWaitDeps,
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortReasonError(signal));
      return;
    }
    let unsubscribe = (): void => undefined;
    let coalescing = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (): void => {
      clearTimeout(timer);
      unsubscribe();
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      done();
      reject(abortReasonError(signal));
    };
    const settle = (): void => {
      done();
      resolve();
    };
    unsubscribe = deps.onChange(() => {
      if (coalescing) return;
      coalescing = true;
      clearTimeout(timer);
      timer = setTimeout(settle, Math.min(ms, READ_COALESCE_MS));
    });
    if (!coalescing) timer = setTimeout(settle, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function replyDeadlineFailure(
  outputs: Record<string, string>,
  chatId: string,
): Failure {
  return timedOut(outputs, stepDeadlineMessage(chatId));
}

export function replyTimeoutFailure(
  outputs: Record<string, string>,
  chatId: string,
  minutes: number,
): Failure {
  return timedOut(outputs, replyTimeoutMessage(chatId, minutes));
}

export async function answerReplyWait(
  inputs: ReplyAttempt,
  waitDeps: AgentReplyWaitDeps,
  outputs: Record<string, string>,
): Promise<ReplyResult> {
  const { signal, pinnedTurnId, chatId } = inputs;
  if (pinnedTurnId !== undefined) outputs.turn_id = pinnedTurnId;
  const now = Date.now();
  const replyDeadline =
    (inputs.startedAt ?? now) + inputs.replyTimeoutMinutes * 60_000;
  const stepBound = inputs.deadlineAt - REPLY_READ_MARGIN_MINUTES * 60_000;
  const deadlineAt = Math.min(
    replyDeadline,
    stepBound > now ? stepBound : inputs.deadlineAt,
  );
  const result = await waitForAgentReplyTurn(waitDeps, {
    ...(inputs.messageId !== undefined ? { messageId: inputs.messageId } : {}),
    ...(pinnedTurnId !== undefined ? { pinnedTurnId } : {}),
    deadlineAt,
    signal,
    onPinned: async (turnId) => {
      signal.throwIfAborted();
      outputs.turn_id = turnId;
      await inputs.pin(turnId);
    },
    ...(inputs.recheckMs !== undefined && { recheckMs: inputs.recheckMs }),
  });
  const refusalOf = async (
    turnId: string,
  ): Promise<{
    signInProvider?: 'claude' | 'codex';
    billingOwner?: string;
  }> => {
    const signInProvider = await waitDeps.refusalSignInProvider?.(turnId);
    const billingOwner = await waitDeps.refusalBillingOwner?.(turnId);
    return {
      ...(signInProvider === undefined ? {} : { signInProvider }),
      ...(billingOwner === undefined ? {} : { billingOwner }),
    };
  };
  switch (result.kind) {
    case 'unknown_message':
      return failure(
        'not_found',
        `Message \`${inputs.messageId ?? ''}\` isn't in chat \`${chatId}\`. Pass message_id from send-agent-message.`,
        outputs,
      );
    case 'never_ran':
      outputs.reply_state = 'cancelled';
      return { status: 'success', outputs: { ...outputs } };
    case 'credit_refused':
      outputs.turn_id = result.turnId;
      outputs.reply_state = 'failed';
      return await creditRefusal(
        outputs,
        inputs,
        await refusalOf(result.turnId),
      );
    case 'none':
      outputs.reply_state = 'none';
      return { status: 'success', outputs: { ...outputs } };
    case 'timed_out':
      outputs.turn_id = result.turnId ?? outputs.turn_id;
      return timedOut(
        outputs,
        deadlineAt >= replyDeadline - STEP_BOUND_SLACK_MS
          ? replyTimeoutMessage(chatId, inputs.replyTimeoutMinutes)
          : stepDeadlineMessage(chatId),
      );
    case 'settled':
      outputs.reply_state = result.state;
      outputs.turn_id = result.turnId;
      if (result.state === 'failed') {
        if ((await waitDeps.creditRefused?.(result.endedTurnId)) !== true)
          return turnFailed(outputs);
        return await creditRefusal(
          outputs,
          inputs,
          await refusalOf(result.endedTurnId),
        );
      }
      break;
  }

  const readReplyBound = replyDeadline + REPLY_READ_MARGIN_MINUTES * 60_000;
  for (;;) {
    signal.throwIfAborted();
    if (Date.now() >= inputs.deadlineAt)
      return timedOut(outputs, stepDeadlineMessage(chatId));
    if (Date.now() >= readReplyBound)
      return replyTimeoutFailure(outputs, chatId, inputs.replyTimeoutMinutes);
    const turnReply = await inputs.read(result.endedTurnId);
    signal.throwIfAborted();
    switch (turnReply.kind) {
      case 'reply': {
        const file = await inputs.writeReply(turnReply.reply.fullText);
        signal.throwIfAborted();
        outputs.reply_message_id = turnReply.reply.messageId;
        outputs.reply_text = turnReply.reply.text;
        outputs.reply_truncated = String(turnReply.reply.truncated);
        outputs.reply_file = file;
        return { status: 'success', outputs: { ...outputs } };
      }
      case 'no_reply':
        return { status: 'success', outputs: { ...outputs } };
      case 'not_settled':
        await nextChange(waitDeps, READ_RETRY_MS, signal);
    }
  }
}
