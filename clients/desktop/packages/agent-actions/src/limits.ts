export const AGENT_ACTION_LIMITS = {
  perParentTurn: 5,
  perUserPerHour: 20,
  maxDepth: 2,
} as const;

export interface AgentActionLimitValues {
  perParentTurn: number;
  perUserPerHour: number;
  maxDepth: number;
}

export type AgentActionLimitKind =
  | 'installed_items.set_status'
  | 'installed_items.uninstall'
  | 'chat.create'
  | 'chat.send_message'
  | 'fork'
  | 'experiments.set_enabled'
  | 'inventory_sync.set_enabled'
  | 'pipeline.run'
  | 'chat.interrupt'
  | 'chat.cancel'
  | 'chat.archive'
  | 'schedule_wakeup'
  | 'save_memory';

export type AgentActionLimitReason = 'per_turn' | 'per_hour' | 'depth';

export interface AgentActionLimitRequest {
  kind: AgentActionLimitKind;
  turnKey: string;
  actorKey: string;
  parentChatId: string;
  parentDepth: number;
  idempotencyKey: string;
  attemptId: string;
}

export type AgentActionLimitReservation =
  | {
      ok: true;
      ownerAttemptId: string;
      commit(): Promise<void>;
      markUncertain(): Promise<void>;
      release(): Promise<void>;
    }
  | { ok: false; reason: AgentActionLimitReason; limit: number };

export interface AgentActionLimitsPort {
  reserve(
    request: AgentActionLimitRequest,
  ): Promise<AgentActionLimitReservation>;
}

const HOUR_MS = 60 * 60 * 1000;

export const AGENT_ACTION_TURN_RETENTION_MS = 24 * HOUR_MS;

export const AGENT_ACTION_TURNS_KEPT_PER_CHAT = 200;

export function isAgentSpawnKind(kind: AgentActionLimitKind): boolean {
  return kind === 'chat.create' || kind === 'fork';
}

interface InMemoryClaim {
  owner: string;
  committed: boolean;
  uncertain: boolean;
  free(): void;
  settle(mark: (claim: InMemoryClaim) => void): void;
}

interface InMemoryHourlyEntry {
  actorKey: string;
  heldKey: string;
  at: number;
  claim: InMemoryClaim;
}

function heldReservationKey(request: AgentActionLimitRequest): string {
  return JSON.stringify([request.actorKey, request.idempotencyKey]);
}

interface InMemoryTurn {
  keys: Map<string, InMemoryClaim>;
  lastAt: number;
}

function reservationOf(
  claim: InMemoryClaim,
  attemptId: string,
): AgentActionLimitReservation {
  return {
    ok: true,
    ownerAttemptId: claim.owner,
    commit: (): Promise<void> => {
      claim.settle((live) => {
        live.committed = true;
      });
      return Promise.resolve();
    },
    markUncertain: (): Promise<void> => {
      claim.settle((live) => {
        live.uncertain = true;
      });
      return Promise.resolve();
    },
    release: (): Promise<void> => {
      if (claim.owner === attemptId && !claim.committed && !claim.uncertain) {
        claim.free();
      }
      return Promise.resolve();
    },
  };
}

export function createInMemoryAgentActionLimits(
  options: {
    limits?: AgentActionLimitValues;
    now?: () => number;
  } = {},
): AgentActionLimitsPort {
  const limits = options.limits ?? AGENT_ACTION_LIMITS;
  const now = options.now ?? ((): number => Date.now());
  const chats = new Map<string, Map<string, InMemoryTurn>>();
  let hourly: InMemoryHourlyEntry[] = [];

  const refusal = (
    reason: AgentActionLimitReason,
    limit: number,
  ): Promise<AgentActionLimitReservation> =>
    Promise.resolve({ ok: false, reason, limit });

  return {
    reserve: (request): Promise<AgentActionLimitReservation> => {
      const at = now();
      hourly = hourly.filter((entry) => at - entry.at < HOUR_MS);
      const heldKey = heldReservationKey(request);
      const chat =
        chats.get(request.parentChatId) ?? new Map<string, InMemoryTurn>();
      chat.forEach((candidate, turnKey) => {
        if (at - candidate.lastAt >= AGENT_ACTION_TURN_RETENTION_MS) {
          chat.delete(turnKey);
        }
      });
      const known = chat.get(request.turnKey);
      const heldClaim =
        known?.keys.get(heldKey) ??
        hourly.find((entry) => entry.heldKey === heldKey)?.claim;
      if (heldClaim) {
        if (!heldClaim.committed) heldClaim.owner = request.attemptId;
        return Promise.resolve(reservationOf(heldClaim, request.attemptId));
      }
      const turn: InMemoryTurn = known ?? { keys: new Map(), lastAt: at };
      if (
        isAgentSpawnKind(request.kind) &&
        request.parentDepth + 1 > limits.maxDepth
      ) {
        return refusal('depth', limits.maxDepth);
      }
      if (turn.keys.size >= limits.perParentTurn) {
        return refusal('per_turn', limits.perParentTurn);
      }
      if (
        hourly.filter((entry) => entry.actorKey === request.actorKey).length >=
        limits.perUserPerHour
      ) {
        return refusal('per_hour', limits.perUserPerHour);
      }
      turn.lastAt = at;
      chat.delete(request.turnKey);
      chat.set(request.turnKey, turn);
      while (chat.size > AGENT_ACTION_TURNS_KEPT_PER_CHAT) {
        const oldest = chat.keys().next();
        if (oldest.done) break;
        chat.delete(oldest.value);
      }
      chats.set(request.parentChatId, chat);
      const parentChatId = request.parentChatId;
      const turnKey = request.turnKey;
      const actorKey = request.actorKey;
      const claim: InMemoryClaim = {
        owner: request.attemptId,
        committed: false,
        uncertain: false,
        free: (): void => {
          turn.keys.delete(heldKey);
          hourly = hourly.filter((candidate) => candidate.claim !== claim);
        },
        settle: (mark): void => {
          mark(claim);
          const live = turn.keys.get(heldKey);
          if (live && live !== claim) {
            mark(live);
          } else if (!live) {
            turn.keys.set(heldKey, claim);
          }
          const chatTurns =
            chats.get(parentChatId) ?? new Map<string, InMemoryTurn>();
          if (!chatTurns.has(turnKey)) chatTurns.set(turnKey, turn);
          chats.set(parentChatId, chatTurns);
          const hourlyLive = hourly.find(
            (candidate) => candidate.heldKey === heldKey,
          );
          if (hourlyLive && hourlyLive.claim !== claim) {
            mark(hourlyLive.claim);
          } else if (!hourlyLive) {
            hourly.push({ actorKey, heldKey, at, claim });
          }
        },
      };
      turn.keys.set(heldKey, claim);
      hourly.push({ actorKey: request.actorKey, heldKey, at, claim });
      return Promise.resolve(reservationOf(claim, request.attemptId));
    },
  };
}
