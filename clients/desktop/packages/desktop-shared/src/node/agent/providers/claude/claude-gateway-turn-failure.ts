import {
  GATEWAY_TURN_FAILED_EVENT_TYPE,
  type GatewayTurnFailedEventData,
} from '@canopy/desktop-shared/types';
import type { GatewayTurnDelivery } from '@canopy/protocol/llm-gateway';
import {
  claudeResultErrorMessage,
  isClaudeAuthenticationFailureMessage,
  isClaudeTurnLimitMessage,
  readClaudeApiErrorStatus,
} from '@canopy/agent-transcript/lib/provider-errors';
import { getChatTurnAuditStatus } from '@canopy/desktop-shared/node/lib/chat-turn-audit';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type {
  CodexGatewayProxyService,
  GatewayTurnEvidence,
} from '@canopy/core-runtime/node/agent/providers/codex';

export type ClaudeGatewayRouteIdentity = Pick<
  GatewayTurnFailedEventData,
  'gatewayOrganizationId' | 'gatewayName'
>;

interface DispatchedGatewayTurn<Prompt extends object> {
  prompt: Prompt;
  deliveryUuid: string | undefined;
  route: ClaudeGatewayRouteIdentity;
  uncertain: boolean;
}

export class ClaudeGatewayTurnTracker<Prompt extends object> {
  private readonly dispatched = new WeakMap<
    Prompt,
    DispatchedGatewayTurn<Prompt>
  >();
  private active: DispatchedGatewayTurn<Prompt> | undefined;

  constructor(
    private readonly sessionId: string,
    private readonly broker: Pick<
      CodexGatewayProxyService,
      'startGatewayTurnEvidence' | 'takeGatewayTurnEvidence'
    >,
  ) {}

  start(
    prompt: Prompt,
    deliveryUuid: string | undefined,
    route: ClaudeGatewayRouteIdentity,
    uncertain: boolean,
  ): void {
    this.markUncertain();
    const tracked = {
      prompt,
      deliveryUuid,
      route,
      uncertain: uncertain || this.active !== undefined,
    };
    this.broker.startGatewayTurnEvidence(this.sessionId);
    this.active = tracked;
    this.dispatched.set(prompt, tracked);
  }

  markUncertain(): void {
    if (this.active) this.active.uncertain = true;
  }

  take(
    result: Record<string, unknown>,
    runningPrompt: Prompt | undefined,
    autonomous: boolean,
  ):
    | {
        prompt: Prompt;
        route: ClaudeGatewayRouteIdentity;
        evidence: GatewayTurnEvidence | undefined;
      }
    | undefined {
    const uuids = Array.isArray(result.user_message_uuids)
      ? result.user_message_uuids
      : [];
    const explicit =
      typeof result.user_message_uuid === 'string' || uuids.length > 0;
    const running = runningPrompt && this.dispatched.get(runningPrompt);
    const matches = (
      candidate: DispatchedGatewayTurn<Prompt> | undefined,
    ): boolean =>
      candidate !== undefined &&
      (explicit && candidate.deliveryUuid !== undefined
        ? result.user_message_uuid === candidate.deliveryUuid ||
          uuids.includes(candidate.deliveryUuid)
        : running === candidate);
    const tracked = autonomous
      ? undefined
      : matches(running)
        ? running
        : matches(this.active)
          ? this.active
          : undefined;
    if (!tracked) {
      this.markUncertain();
      return undefined;
    }
    this.dispatched.delete(tracked.prompt);
    let evidence: GatewayTurnEvidence | undefined;
    if (tracked === this.active) {
      this.active = undefined;
      evidence = this.broker.takeGatewayTurnEvidence(this.sessionId);
    } else {
      this.markUncertain();
    }
    return {
      prompt: tracked.prompt,
      route: tracked.route,
      evidence: tracked.uncertain ? undefined : evidence,
    };
  }
}

function classifyDelivery(evidence?: GatewayTurnEvidence): GatewayTurnDelivery {
  const failure = evidence?.failure;
  if (failure?.stage === 'before-dispatch' && evidence) {
    return { ...failure, nothingSent: evidence.dispatchedAttempts === 0 };
  }
  if (failure?.stage === 'gateway-response' || failure?.stage === 'transport') {
    return { ...failure, nothingSent: false };
  }
  return { stage: 'unknown', nothingSent: false };
}

export function modelGatewayCredentialRejectionStatus(
  value: unknown,
): 401 | 403 | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of ['api_error_status', 'status', 'statusCode'] as const) {
    const status = value[key];
    if (status === 401 || status === 403) return status;
  }
  return undefined;
}

export function buildClaudeGatewayTurnFailure(
  route: ClaudeGatewayRouteIdentity,
  turnUserMessageId: string,
  result: Record<string, unknown>,
  evidence?: GatewayTurnEvidence,
): GatewayTurnFailedEventData | undefined {
  if (
    result.type !== 'result' ||
    result.is_error !== true ||
    result.parent_tool_use_id != null ||
    getChatTurnAuditStatus(result) !== 'failure' ||
    result.subtype === 'error_max_turns' ||
    result.terminal_reason === 'max_turns' ||
    evidence?.failure?.status === 401 ||
    readClaudeApiErrorStatus(result) === 401 ||
    modelGatewayCredentialRejectionStatus(result) !== undefined
  )
    return undefined;
  const message = claudeResultErrorMessage(result);
  if (
    isClaudeAuthenticationFailureMessage(message) ||
    isClaudeTurnLimitMessage(message)
  )
    return undefined;
  return {
    type: GATEWAY_TURN_FAILED_EVENT_TYPE,
    turnUserMessageId,
    ...route,
    ...classifyDelivery(evidence),
  };
}
