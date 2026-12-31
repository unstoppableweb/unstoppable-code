import type { AgentActionErrorCode, AgentJson } from '@canopy/agent-actions';
import { botDecisionActionSchema } from '@canopy/agent-actions/families/bots/actions';
import { firstIssueMessage } from '@canopy/agent-actions/families/projects/actions';
import { CanopyOperationError } from '@canopy/core-runtime';
import { isRemoteBotDecisionAnswer } from '@canopy/core-runtime/node/bots/decisions';
import type { AppAdvisorActionResponse } from '@canopy/desktop-shared/types';
import type {
  BotDecisionChange,
  BotDecisionView,
} from '@canopy/protocol/canopy-core';
import { botIdForProjectId, type BotId } from '@canopy/protocol/chat-targets';
import { isBotDecisionsEnabled } from '../../bots/bot-decisions-rollout';
import {
  applyBotDecisionInDaemon,
  listBotDecisionsInDaemon,
} from '../../lib/daemon-bots-route';
import { logMainProcessWarn } from '../../lib/main-process-logging';
import type { ProjectDiscoveryCaller } from '../index';
import {
  markRemoteAnswerReader,
  type AnswerReaderChat,
} from './remote-answers';

type Response = Omit<AppAdvisorActionResponse, 'requestId'>;

const AGENT_LIST_LIMIT = 25;

interface DecisionCallContext {
  readonly chat: AnswerReaderChat;
  readonly requestKey?: string;
  readonly signal?: AbortSignal;
}

function failure(code: AgentActionErrorCode, message: string): Response {
  return { ok: false, error: { code, message } };
}

function decisionResult(decision: BotDecisionView): AgentJson {
  return {
    decisionId: decision.decisionId,
    state: decision.state,
    revision: decision.revision,
    content: decision.content,
    openedIn: decision.openedIn,
    openedAt: decision.openedAt,
    updatedAt: decision.updatedAt,
    closedAt: decision.closedAt,
    snoozedUntil: decision.snoozedUntil,
    replaces: decision.replaces,
    replacedBy: decision.replacedBy,
    withdrawReason: decision.withdrawReason,
    answers: decision.answers.map((entry) => ({
      answer: entry.answer,
      revision: entry.revision,
      answeredAt: entry.answeredAt,
    })),
    waitedMs: decision.waitedMs,
  };
}

async function markRemoteReader(
  reader: DecisionCallContext['chat'],
  decisions: readonly BotDecisionView[],
): Promise<boolean> {
  if (!decisions.some(({ answers }) => answers.some(isRemoteBotDecisionAnswer)))
    return true;
  return markRemoteAnswerReader(reader);
}

function reasonOf(error: CanopyOperationError): string | null {
  const details: unknown = error.payload.details;
  if (typeof details !== 'object' || details === null) return null;
  const reason: unknown = Reflect.get(details, 'reason');
  return typeof reason === 'string' ? reason : null;
}

async function mayShowRefusal(
  error: unknown,
  botId: BotId,
  decisionId: string | null,
  reader: DecisionCallContext['chat'],
): Promise<boolean> {
  if (!(error instanceof CanopyOperationError)) return true;
  const reason = reasonOf(error);
  if (reason !== 'not_open' && reason !== 'revision_conflict') return true;
  try {
    const { decisions } = await listBotDecisionsInDaemon({
      botId,
      status: 'all',
    });
    const refused = decisions.find((entry) => entry.decisionId === decisionId);
    return refused !== undefined && (await markRemoteReader(reader, [refused]));
  } catch (listError) {
    logMainProcessWarn(
      'Could not check where a refused decision was answered',
      listError,
    );
    return false;
  }
}

function operationFailure(error: unknown): Response {
  if (!(error instanceof CanopyOperationError))
    return failure('execution_failed', 'Bot decisions could not be saved.');
  const { kind, message } = error.payload;
  const reason = reasonOf(error);
  if (reason === 'open_limit') return failure('quota_exceeded', message);
  if (reason === 'experiment_off')
    return failure('unsupported_action', 'Bot decisions are unavailable.');
  switch (kind) {
    case 'not_found':
      return failure('not_found', message);
    case 'conflict':
    case 'failed_precondition':
    case 'invalid_argument':
      return failure('validation_failed', message);
    case 'capability_unavailable':
      return failure('unsupported_action', message);
    default:
      return failure('execution_failed', message);
  }
}

function decisionChange(
  request: ReturnType<typeof botDecisionActionSchema.parse>,
  openedIn: DecisionCallContext['chat'],
): BotDecisionChange | null {
  switch (request.type) {
    case 'bots.decision.open':
      return { kind: 'open', openedIn, content: request.decision };
    case 'bots.decision.replace':
      return {
        kind: 'open',
        openedIn,
        content: request.decision,
        replaces: request.decisionId,
      };
    case 'bots.decision.update':
      return {
        kind: 'update',
        decisionId: request.decisionId,
        ...(request.expectedRevision !== undefined && {
          expectedRevision: request.expectedRevision,
        }),
        patch: request.patch,
      };
    case 'bots.decision.withdraw':
      return {
        kind: 'withdraw',
        decisionId: request.decisionId,
        ...(request.reason !== undefined && { reason: request.reason }),
      };
    default:
      return null;
  }
}

function callerBotId(
  caller: ProjectDiscoveryCaller,
  context: DecisionCallContext,
): BotId | null {
  return caller.kind === 'app_advisor'
    ? botIdForProjectId(context.chat.projectId)
    : null;
}

export async function dispatchBotDecisionAction(
  action: unknown,
  caller: ProjectDiscoveryCaller,
  context: DecisionCallContext,
): Promise<Response> {
  const botId = callerBotId(caller, context);
  if (botId === null)
    return failure(
      'unsupported_action',
      'Decisions are available only to a Bot, for its own decisions.',
    );
  if (!isBotDecisionsEnabled())
    return failure('unsupported_action', 'Bot decisions are unavailable.');
  const parsed = botDecisionActionSchema.safeParse(action);
  if (!parsed.success)
    return failure(
      'invalid_payload',
      firstIssueMessage(parsed.error, 'Invalid decision action'),
    );
  const request = parsed.data;
  try {
    if (request.type === 'bots.decision.list') {
      const { decisions } = await listBotDecisionsInDaemon({
        botId,
        status: request.status,
      });
      const shown = decisions.slice(0, AGENT_LIST_LIMIT);
      if (!(await markRemoteReader(context.chat, shown)))
        return failure(
          'execution_failed',
          "The decisions couldn't be read. Try again.",
        );
      return {
        ok: true,
        result: {
          decisions: shown.map(decisionResult),
          more: decisions.length > shown.length,
        },
      };
    }
    const change = decisionChange(request, context.chat);
    if (change === null)
      return failure('unsupported_action', 'Unknown decision action.');
    if (context.requestKey === undefined)
      return failure(
        'execution_failed',
        "This decision change has no tool call ID, so it wasn't made. Try again.",
      );
    if (context.signal?.aborted === true)
      return failure(
        'execution_failed',
        "The turn stopped, so the decision change wasn't made.",
      );
    const applied = await applyBotDecisionInDaemon({
      botId,
      requestKey: context.requestKey,
      change,
    });
    const { decision, replaced } = applied;
    if (
      !(await markRemoteReader(
        context.chat,
        replaced === null ? [decision] : [decision, replaced],
      ))
    )
      return failure(
        'execution_failed',
        "The decision change was saved, but its result couldn't be read. Don't make the change again. Check bots.decision.list.",
      );
    return {
      ok: true,
      result: {
        decision: decisionResult(decision),
        ...(request.type === 'bots.decision.replace' && {
          replaced: replaced === null ? null : decisionResult(replaced),
        }),
      },
    };
  } catch (error) {
    const decisionId = 'decisionId' in request ? request.decisionId : null;
    if (!(await mayShowRefusal(error, botId, decisionId, context.chat)))
      return failure(
        'execution_failed',
        "The decision change wasn't made. Try again.",
      );
    return operationFailure(error);
  }
}
