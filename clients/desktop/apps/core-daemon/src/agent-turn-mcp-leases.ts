import { randomUUID } from 'node:crypto';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import type { TurnMcpServers } from './agent-host-in-process';

export const DAEMON_TURN_MCP_IDLE_MS = 10 * 60_000;

export interface DaemonTurnMcp extends TurnMcpServers {
  readonly marks?: ReadonlyMap<string, string>;
  hold(): () => void;
}

export interface DaemonTurnMcpLease {
  readonly leaseId: string;
  hold(): () => void;
  forget(): void;
  end(): void;
}

export interface DaemonTurnMcpLeases {
  of(
    scope: WorkerAgentTurnScope,
    lifetime?: 'turn' | 'chat',
  ): DaemonTurnMcpLease;
  trial(): DaemonTurnMcpLease;
}

interface ChatLease {
  readonly leaseId: string;
  holders: number;
  idle: ReturnType<typeof setTimeout> | undefined;
}

export function createDaemonTurnMcpLeases(options: {
  readonly release: (leaseId: string) => void;
  readonly idleMs?: number;
}): DaemonTurnMcpLeases {
  const idleMs = options.idleMs ?? DAEMON_TURN_MCP_IDLE_MS;
  const leases = new Map<string | symbol, ChatLease>();
  return {
    trial() {
      const leaseId = randomUUID();
      let open = true;
      const end = (): void => {
        if (!open) return;
        open = false;
        options.release(leaseId);
      };
      return { leaseId, hold: () => end, forget: end, end };
    },
    of({ workspaceId, worktreeId, chatId }, lifetime = 'chat') {
      const key =
        lifetime === 'turn'
          ? Symbol()
          : JSON.stringify([workspaceId, worktreeId, chatId]);
      const lease: ChatLease = leases.get(key) ?? {
        leaseId: randomUUID(),
        holders: 0,
        idle: undefined,
      };
      leases.set(key, lease);
      const drop = (): void => {
        clearTimeout(lease.idle);
        lease.idle = undefined;
        if (leases.get(key) === lease) leases.delete(key);
      };
      return {
        leaseId: lease.leaseId,
        hold: () => {
          clearTimeout(lease.idle);
          lease.idle = undefined;
          lease.holders += 1;
          let held = true;
          return () => {
            if (!held) return;
            held = false;
            lease.holders -= 1;
            if (lease.holders > 0 || leases.get(key) !== lease) return;
            if (lifetime === 'turn') {
              drop();
              options.release(lease.leaseId);
              return;
            }
            lease.idle = setTimeout(() => {
              drop();
              options.release(lease.leaseId);
            }, idleMs);
            lease.idle.unref?.();
          };
        },
        forget: drop,
        end: () => {
          if (leases.get(key) !== lease) return;
          drop();
          options.release(lease.leaseId);
        },
      };
    },
  };
}
