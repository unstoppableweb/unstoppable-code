import type { AgentActionErrorCode } from '@canopy/agent-actions';
import { firstIssueMessage } from '@canopy/agent-actions/families/projects/actions';
import { botsProposeActionSchema } from '@canopy/agent-actions/families/bots/actions';
import type { AppAdvisorActionResponse } from '@canopy/desktop-shared/types';
import {
  admitBotEffect,
  captureBotEffectAdmission,
  type BotEffectAdmission,
} from '../../bots/bot-effect-admission';
import { isBotsExperimentEnabled } from '../../bots/gate';
import {
  BotProposalError,
  type BotProposalFailure,
  type BotProposer,
  parseBotProposalChange,
} from '../../bots/proposal-store';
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
};

function failure(code: AgentActionErrorCode, message: string): Response {
  return { ok: false, error: { code, message } };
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
  // The action takes any opaque Bot ID; one the registry can't hold is unknown.
  const change = parseBotProposalChange(fields);
  if (change === null) return failure('unknown_bot', 'Bot was not found.');
  try {
    const { getBotProposalService } = await import('../../bots/proposals-host');
    const result = await admitBotEffect(admission, (assertCurrent) =>
      getBotProposalService().propose({
        proposer,
        change,
        assertCurrent,
        ...(context.requestKey ? { requestKey: context.requestKey } : {}),
      }),
    );
    return { ok: true, result: { proposalId: result.proposalId } };
  } catch (error) {
    // Access lost after the first check: the same refusal that check gives.
    if (error instanceof DiscoveryError)
      return failure(error.code, error.message);
    const mapped =
      error instanceof BotProposalError
        ? PROPOSE_ERRORS[error.reason]
        : undefined;
    return mapped
      ? failure(mapped.code, mapped.message)
      : failure('execution_failed', 'The Bot proposal could not be saved.');
  }
}
