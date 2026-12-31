import type { AgentHostRequestBroker } from '@canopy/core-runtime/node/agent/host-requests';
import {
  WorkerAgentTurnModelGatewayRequestSchema,
  type WorkerAgentTurnModelGatewayRequest,
  type WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import type { DaemonAgentWorker } from './agent-host-worker';
import { AgentTurnNotStartedError } from './agent-turn-not-started';
import { daemonTurnProvider } from './chat-turn-provider';

export const TURN_MODEL_GATEWAY_NO_APP =
  "The app isn't open, so your AI gateway settings couldn't be checked. Open it, then send your message again.";
export const TURN_MODEL_GATEWAY_UNCHECKED =
  "Couldn't check your AI gateway settings, so your message wasn't sent. Send it again.";
const TURN_MODEL_GATEWAY_DEADLINE_MS = 15_000;

export type DaemonTurnModelGatewayRequest = Omit<
  WorkerAgentTurnModelGatewayRequest,
  'kind'
>;

export type DaemonTurnModelGatewayCheck = (
  request: DaemonTurnModelGatewayRequest,
  signal: AbortSignal,
) => Promise<string | null>;

export async function raiseDaemonTurnModelGateway(
  broker: Pick<
    AgentHostRequestBroker,
    'ownerSubscribed' | 'onOwnerLost' | 'raise'
  >,
  request: DaemonTurnModelGatewayRequest,
  signal: AbortSignal,
): Promise<string | null> {
  if (!broker.ownerSubscribed()) return TURN_MODEL_GATEWAY_NO_APP;
  const parsed = WorkerAgentTurnModelGatewayRequestSchema.safeParse({
    kind: 'owner.turn.modelGateway',
    ...request,
  });
  if (!parsed.success) return TURN_MODEL_GATEWAY_UNCHECKED;
  const lost = new AbortController();
  const unsubscribe = broker.onOwnerLost(() => lost.abort());
  try {
    const result = await broker.raise(
      parsed.data,
      AbortSignal.any([signal, lost.signal]),
      { deadlineMs: TURN_MODEL_GATEWAY_DEADLINE_MS },
    );
    return result.status === 'turn.modelGateway'
      ? result.refusal
      : TURN_MODEL_GATEWAY_UNCHECKED;
  } catch {
    signal.throwIfAborted();
    return lost.signal.aborted
      ? TURN_MODEL_GATEWAY_NO_APP
      : TURN_MODEL_GATEWAY_UNCHECKED;
  } finally {
    unsubscribe();
  }
}

export async function assertTurnModelGatewayAllowed(
  check: DaemonTurnModelGatewayCheck,
  params: Pick<WorkerAgentTurnRunParams, 'model' | 'providerId' | 'scope'>,
  signal: AbortSignal,
): Promise<void> {
  const provider = daemonTurnProvider(params);
  if (provider === 'claude' || provider === 'codex') return;
  if (provider === undefined)
    throw new AgentTurnNotStartedError(TURN_MODEL_GATEWAY_UNCHECKED);
  if (params.model === null) return;
  const { workspaceId, worktreeId, chatId } = params.scope;
  const refusal = await check(
    {
      projectId: workspaceId,
      worktreeId,
      chatId,
      provider,
      model: params.model,
    },
    signal,
  );
  if (refusal !== null) throw new AgentTurnNotStartedError(refusal);
}

export function withTurnModelGatewayCheck<
  T extends Pick<DaemonAgentWorker, 'bindTurn'>,
>(worker: T, check: DaemonTurnModelGatewayCheck): T {
  return {
    ...worker,
    bindTurn: async (params, attempt, signal, sink) => {
      await assertTurnModelGatewayAllowed(check, params, signal);
      return worker.bindTurn(params, attempt, signal, sink);
    },
  };
}
