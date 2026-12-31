import {
  CanopyOperationError,
  canopyCancelledError,
} from '@canopy/core-runtime';
import type { WorkerAgentTurnRunParams } from '@canopy/protocol/canopy-core';
import type { DaemonAgentWorker } from './agent-host-worker';
import {
  hiddenTurnReason,
  type DaemonSecretHiding,
} from './agent-secret-turn-guard';
import { AgentTurnNotStartedError } from './agent-turn-not-started';
import { isOllamaTurn } from './chat-turn-provider';
import type { DaemonTurnLeaseHold } from './chat-turn-credentials';
import type { DaemonOllama } from './ollama';
import { ollamaModelName } from './preference-model-facts';

export const OLLAMA_TURN_MODEL_MISSING = 'Invalid Ollama model ID';
export const OLLAMA_TURN_UNAVAILABLE =
  "The app's background service can't reach Ollama right now. Try again in a moment.";

export interface OllamaTurnInvocation {
  readonly leaseId: string;
  readonly port: number;
  readonly model: string;
  readonly claudeEnv: Readonly<Record<string, string>>;
}

interface PreparedTurn {
  readonly invocation: OllamaTurnInvocation;
  readonly holds: Set<symbol>;
  readonly release: () => void;
  ended: boolean;
}

export interface DaemonOllamaTurns {
  invocation(turnRunId: string): OllamaTurnInvocation | undefined;
  holdLease(turnRunId: string): DaemonTurnLeaseHold | undefined;
  wrap<T extends Pick<DaemonAgentWorker, 'bindTurn'>>(
    billed: T,
    unbilled: Pick<DaemonAgentWorker, 'bindTurn'>,
  ): T;
}

export function claudeCompatibleOllamaEnv(
  port: number,
): Record<string, string> {
  return {
    ANTHROPIC_AUTH_TOKEN: 'ollama',
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${String(port)}`,
  };
}

export function createDaemonOllamaTurns(options: {
  readonly ollama: () => Pick<DaemonOllama, 'prepareForTurn'> | undefined;
  readonly hiding?: (
    scope: WorkerAgentTurnRunParams['scope'],
  ) => DaemonSecretHiding;
}): DaemonOllamaTurns {
  const turns = new Map<string, PreparedTurn>();
  const settle = (turnRunId: string, turn: PreparedTurn): void => {
    if (!turn.ended || turn.holds.size > 0) return;
    if (turns.get(turnRunId) === turn) turns.delete(turnRunId);
    turn.release();
  };
  const prepare = async (
    params: WorkerAgentTurnRunParams,
    signal: AbortSignal,
  ): Promise<PreparedTurn> => {
    const model = ollamaModelName(params.model ?? '').trim();
    if (model === '')
      throw new AgentTurnNotStartedError(OLLAMA_TURN_MODEL_MISSING);
    const service = options.ollama();
    if (!service) throw new AgentTurnNotStartedError(OLLAMA_TURN_UNAVAILABLE);
    let server: Awaited<ReturnType<DaemonOllama['prepareForTurn']>>;
    try {
      server = await service.prepareForTurn({
        api: params.providerId === 'codex' ? 'responses' : 'anthropic',
        model,
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw canopyCancelledError();
      const hide =
        options.hiding?.(params.scope) ??
        ((value): { value: unknown } => ({ value }));
      throw new AgentTurnNotStartedError(
        error instanceof CanopyOperationError
          ? hiddenTurnReason(hide, error.payload.message)
          : OLLAMA_TURN_UNAVAILABLE,
        error,
      );
    }
    return {
      invocation: {
        leaseId: `ollama:${String(server.port)}`,
        port: server.port,
        model,
        claudeEnv: claudeCompatibleOllamaEnv(server.port),
      },
      holds: new Set(),
      release: () => server.release(),
      ended: false,
    };
  };
  return {
    invocation: (turnRunId) => turns.get(turnRunId)?.invocation,
    holdLease: (turnRunId) => {
      const turn = turns.get(turnRunId);
      if (!turn) return undefined;
      const hold = Symbol(turnRunId);
      turn.holds.add(hold);
      return {
        release: (): void => {
          if (turn.holds.delete(hold)) settle(turnRunId, turn);
        },
        onLost: () => undefined,
      };
    },
    wrap: (billed, unbilled) => ({
      ...billed,
      bindTurn: async (params, attempt, signal, sink) => {
        if (!isOllamaTurn(params))
          return billed.bindTurn(params, attempt, signal, sink);
        if (turns.has(params.turnRunId))
          throw new AgentTurnNotStartedError(OLLAMA_TURN_UNAVAILABLE);
        const turn = await prepare(params, signal);
        turns.set(params.turnRunId, turn);
        const end = (): void => {
          turn.ended = true;
          settle(params.turnRunId, turn);
        };
        try {
          const bound = await unbilled.bindTurn(params, attempt, signal, sink);
          void bound.result.then(end, end);
          return bound;
        } catch (error) {
          end();
          throw error;
        }
      },
    }),
  };
}
