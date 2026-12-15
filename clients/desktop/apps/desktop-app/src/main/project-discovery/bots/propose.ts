import type { AgentActionErrorCode } from '@canopy/agent-actions';
import { firstIssueMessage } from '@canopy/agent-actions/families/projects/actions';
import {
  botsProposeActionSchema,
  type BotInstructionsEdit,
} from '@canopy/agent-actions/families/bots/actions';
import type { AppAdvisorActionResponse } from '@canopy/desktop-shared/types';
import {
  admitBotEffect,
  captureBotEffectAdmission,
  type BotEffectAdmission,
} from '../../bots/bot-effect-admission';
import {
  BotProposalError,
  parseBotProposalChange,
  type BotProposalChangeRequest,
  type BotProposalFailure,
  type BotProposer,
} from '@canopy/core-runtime/node/bots/proposal-store';
import { isBotsExperimentEnabled } from '../../bots/gate';
import { BotInstructionsChangeError } from '@canopy/core-runtime/node/bots/instructions-change';
import { isLocalPersonBotChatTurn } from '../../bots/memory-session';
import {
  BotIdSchema,
  botProposalSavedSentence,
} from '@canopy/protocol/canopy-core';
import { botIdForProjectId, type BotId } from '@canopy/protocol/chat-targets';
import { BOT_INSTRUCTIONS_MAX_LENGTH } from '@canopy/agent-actions/families/bots/actions';
import { DiscoveryError } from '../errors';
import type { ProjectDiscoveryCaller } from '../index';

type Response = Omit<AppAdvisorActionResponse, 'requestId'>;

const PROPOSE_ERRORS: Partial<
  Record<BotProposalFailure, { code: AgentActionErrorCode; message: string }>
> = {
  experiment_off: {
    code: 'unsupported_action',
    message: 'Bots are unavailable.',
  },
  unknown_bot: { code: 'unknown_bot', message: 'Bot was not found.' },
  name_conflict: {
    code: 'validation_failed',
    message: 'A Bot with that name already exists.',
  },
  unknown_project: {
    code: 'validation_failed',
    message: 'A pinned project is not available to this chat.',
  },
  default_bot_protected: {
    code: 'validation_failed',
    message: 'This change is not available for the default Bot.',
  },
  quota_exceeded: {
    code: 'quota_exceeded',
    message:
      'This chat already has 5 open Bot proposals. Wait for the person to answer them.',
  },
  idempotency_conflict: {
    code: 'idempotency_conflict',
    message: 'This tool call already proposed something else.',
  },
  instructions_changed: {
    code: 'validation_failed',
    message:
      "The text to replace or remove must appear exactly once in the Bot's instructions. Read them and try again.",
  },
  instructions_too_long: {
    code: 'validation_failed',
    message: `Instructions can be at most ${BOT_INSTRUCTIONS_MAX_LENGTH.toLocaleString('en-US')} characters.`,
  },
  // CAN-9960: as a stopped schedule change answers.
  turn_stopped: {
    code: 'authorization_conflict',
    message:
      'The turn stopped before this Bot change was saved, so nothing changed.',
  },
  // CAN-9816: wake checks.
  unknown_routine: {
    code: 'not_found',
    message:
      'That routine was not found, or it does not run on this computer. Read your routines with automation.list and try again. No proposal was recorded.',
  },
  not_own_routine: {
    code: 'validation_failed',
    message:
      "A Bot can propose a wake check only from its own chat, for a routine it made or that runs it. This routine isn't this Bot's. No proposal was recorded.",
  },
  wake_check_secret: {
    code: 'validation_failed',
    message:
      'The wake check holds what looks like a secret (a token, key or password), in some quoting. Reference it as an environment variable ($NAME), or call a script file that reads it. No proposal was recorded.',
  },
  wake_check_invisible: {
    code: 'validation_failed',
    message:
      'The wake check holds invisible or text-direction characters, so the person would not see the command that runs. Send it as plain visible text. No proposal was recorded.',
  },
  wake_check_unchanged: {
    code: 'validation_failed',
    message:
      'The routine already has that wake check (or has none to remove). No proposal was recorded.',
  },
};

/** What a refused direct instructions change or undo tells the agent. */
function instructionsChangeFailure(
  error: BotInstructionsChangeError,
  operation: 'save' | 'undo',
): Response {
  switch (error.reason) {
    case 'text_not_found':
      return failure(
        'validation_failed',
        "That text isn't in the Bot's instructions. Read them and try again; nothing was saved.",
      );
    case 'text_ambiguous':
      return failure(
        'validation_failed',
        "That text appears more than once in the Bot's instructions. Include more of it so it matches once; nothing was saved.",
      );
    case 'too_long':
      return failure(
        'validation_failed',
        `Instructions can be at most ${BOT_INSTRUCTIONS_MAX_LENGTH.toLocaleString('en-US')} characters; this change would make them ${(error.length ?? 0).toLocaleString('en-US')}. Nothing was saved.`,
      );
    case 'changed':
      return failure(
        'validation_failed',
        operation === 'save'
          ? "The Bot's instructions changed while saving, or can't be edited here; nothing was saved. Tell the person they can edit them in Bot settings."
          : "The Bot's instructions changed since this change was made, so it wasn't undone. Tell the person they can edit them in Bot settings.",
      );
    case 'unknown_change':
      return failure(
        'validation_failed',
        "That change can't be undone here: it wasn't saved from this chat since the app started. Tell the person they can edit the instructions in Bot settings.",
      );
    case 'idempotency_conflict':
      return failure(
        'idempotency_conflict',
        'This tool call already asked for a different change.',
      );
    case 'unknown_bot':
      return failure('unknown_bot', 'Bot was not found.');
  }
}

/**
 * Whether an instructions change saves without a card (CAN-8696): it is
 * for the calling chat's own Bot, and the chat's running turn answers only
 * what the person at this computer typed there. Read from main's record of
 * the turn, never from the payload; anything unknown asks with a card.
 */
function personAskedInOwnChat(
  botId: string,
  chat: { projectId: string; chatId: string },
): boolean {
  return isLocalPersonBotChatTurn({
    botId,
    projectId: chat.projectId,
    chatId: chat.chatId,
  });
}

function failure(code: AgentActionErrorCode, message: string): Response {
  return { ok: false, error: { code, message } };
}

/**
 * A name, description or avatar change proposed over a revision the Bot has
 * moved past (CAN-8702): nothing is recorded, and the agent hears the
 * current revision so it can read the Bot again and propose in this turn.
 */
function staleRevision(currentRevision: number): Response {
  return failure(
    'validation_failed',
    `This Bot changed since you read it; its revision is now ${currentRevision}. Read it again with bots.get, check the change still fits, and propose again with expectedRevision ${currentRevision}. No proposal was recorded.`,
  );
}

/**
 * bots.propose for an agent chat. The caller and its chat come from the
 * host, never from the payload. Records a proposal; changes no Bot.
 */
export async function dispatchBotProposeAction(
  action: unknown,
  caller: ProjectDiscoveryCaller,
  context: {
    /** The calling chat's full address, from the trusted host. */
    chat: { projectId: string; worktreeId: string; chatId: string };
    /** The host's tool call id, so a retried call returns its proposal. */
    requestKey?: string;
    /** CAN-9960: the turn's Stop; a stopped turn saves no Bot change. */
    signal?: AbortSignal;
  },
): Promise<Response> {
  // A proposal needs a chat to answer it; pipeline runs have none.
  if (caller.kind === 'pipeline')
    return failure(
      'unsupported_action',
      "bots.propose isn't available to pipelines.",
    );
  // Bots off: nothing is read or written.
  if (!isBotsExperimentEnabled())
    return failure('unsupported_action', 'Bots are unavailable.');
  // The shared Bot-effect admission: the access checked here is checked again
  // just before the proposal is written.
  let admission: BotEffectAdmission;
  try {
    admission = await captureBotEffectAdmission({ caller });
  } catch (error) {
    if (error instanceof DiscoveryError)
      return failure(error.code, error.message);
    return failure('execution_failed', 'Bot access could not be checked.');
  }
  const parsed = botsProposeActionSchema.safeParse(action);
  if (!parsed.success)
    return failure(
      'invalid_payload',
      firstIssueMessage(parsed.error, 'Invalid Bot proposal'),
    );
  const proposer: BotProposer = { kind: caller.kind, ...context.chat };
  const { type, ...fields } = parsed.data;
  void type;
  if (fields.kind === 'undo_instructions' || fields.kind === 'instructions') {
    const botId = BotIdSchema.safeParse(fields.botId);
    if (!botId.success) return failure('unknown_bot', 'Bot was not found.');
    const direct = personAskedInOwnChat(botId.data, context.chat);
    if (fields.kind === 'undo_instructions' && !direct)
      return failure(
        'unsupported_action',
        "Only the person can undo an instructions change, from their own message in this Bot's chat.",
      );
    if (direct)
      return dispatchDirectInstructionsChange(
        fields.kind === 'instructions'
          ? { kind: 'save', botId: botId.data, edit: fields.edit }
          : {
              kind: 'undo',
              botId: botId.data,
              changeId: fields.changeId,
            },
        admission,
        context,
      );
  }
  let change: BotProposalChangeRequest | null;
  if (fields.kind === 'wake_check') {
    // CAN-9816: the Bot is the calling chat's own, never the payload's.
    const botId = botIdForProjectId(context.chat.projectId);
    if (botId === null)
      return failure(
        'unsupported_action',
        "Only a Bot's own chat can propose a wake check, for a routine that Bot owns.",
      );
    change = {
      kind: 'wake_check',
      botId,
      automationId: fields.automationId,
      ifCommand: fields.ifCommand,
    };
  } else {
    // The action takes any opaque Bot ID; one the registry can't hold is unknown.
    change = parseBotProposalChange(fields);
  }
  if (change === null) return failure('unknown_bot', 'Bot was not found.');
  try {
    const { createBotProposalInDaemon } =
      await import('../../lib/daemon-bots-route');
    const result = await admitBotEffect(admission, (assertCurrent) =>
      createBotProposalInDaemon(
        {
          proposer,
          change,
          ...(context.requestKey ? { requestKey: context.requestKey } : {}),
        },
        {
          assertCurrent,
          ...(context.signal ? { signal: context.signal } : {}),
        },
      ),
    );
    // CAN-9953: applied at once when the person's Always allow covers it;
    // otherwise the card waits for them.
    return {
      ok: true,
      result:
        result.applied === null
          ? {
              proposalId: result.proposalId,
              ...(result.savedPart
                ? { savedPart: botProposalSavedSentence(result.savedPart) }
                : {}),
            }
          : {
              proposalId: result.proposalId,
              applied: true,
              revision: result.applied.revision,
            },
    };
  } catch (error) {
    // Access lost after the first check: the same refusal that check gives.
    if (error instanceof DiscoveryError)
      return failure(error.code, error.message);
    if (
      error instanceof BotProposalError &&
      error.reason === 'revision_conflict' &&
      error.currentRevision !== null
    )
      return staleRevision(error.currentRevision);
    const mapped =
      error instanceof BotProposalError
        ? PROPOSE_ERRORS[error.reason]
        : undefined;
    return mapped
      ? failure(mapped.code, mapped.message)
      : failure('execution_failed', 'The Bot proposal could not be saved.');
  }
}

/**
 * Saves or undoes an instructions change the person asked for (CAN-8696).
 * Admission, the Bot's existence and the turn's origin are checked again
 * just before the write; a change already decided against stores nothing.
 */
async function dispatchDirectInstructionsChange(
  request:
    | {
        kind: 'save';
        botId: BotId;
        edit: BotInstructionsEdit;
      }
    | { kind: 'undo'; botId: BotId; changeId: string },
  admission: BotEffectAdmission,
  context: {
    chat: { projectId: string; worktreeId: string; chatId: string };
    requestKey?: string;
    signal?: AbortSignal;
  },
): Promise<Response> {
  const { getBotInstructionsChatChanges } =
    await import('../../lib/daemon-bots-route');
  const changes = getBotInstructionsChatChanges();
  // The service checks the Bot is still live; this checks the caller.
  const beforeWrite = (): Promise<void> =>
    admitBotEffect(admission, (assertCurrent) => {
      assertCurrent();
      if (!isBotsExperimentEnabled())
        throw new BotProposalError('experiment_off');
      if (context.signal?.aborted === true)
        throw new BotProposalError('turn_stopped');
      // The person's turn may have ended, or another input steered into it.
      if (!personAskedInOwnChat(request.botId, context.chat))
        throw new DirectChangeWithdrawn();
    });
  const shared = {
    chat: context.chat,
    botId: request.botId,
    beforeWrite,
    ...(context.requestKey ? { requestKey: context.requestKey } : {}),
  };
  try {
    if (request.kind === 'undo') {
      await changes.undo({ ...shared, changeId: request.changeId });
      return { ok: true, result: { undone: true } };
    }
    const { changeId } = await changes.save({ ...shared, edit: request.edit });
    return { ok: true, result: { saved: true, changeId } };
  } catch (error) {
    if (error instanceof DiscoveryError)
      return failure(error.code, error.message);
    if (error instanceof BotInstructionsChangeError)
      return instructionsChangeFailure(error, request.kind);
    if (error instanceof DirectChangeWithdrawn)
      return failure(
        'unsupported_action',
        'This turn no longer answers only the person, so nothing was saved. Ask them to say it again.',
      );
    const mapped =
      error instanceof BotProposalError
        ? PROPOSE_ERRORS[error.reason]
        : undefined;
    return mapped
      ? failure(mapped.code, mapped.message)
      : failure(
          'execution_failed',
          "The instructions may not have been saved. Read them before trying again, so the change isn't applied twice.",
        );
  }
}

/** The turn stopped being only the person's before the write. */
class DirectChangeWithdrawn extends Error {
  constructor() {
    super('direct_change_withdrawn');
    this.name = 'DirectChangeWithdrawn';
  }
}
