import { createHash } from 'node:crypto';
import { AgentConnectionEventType } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  AUDIT_DURATION_MAX_MS,
  recordConnectionEvent,
  type AgentAuditTarget,
  type AuditOutcomeCode,
  type McpCallRoute,
  type McpProtocolVersion,
} from '@/lib/oauth-server/audit-events';
import type { ToolAccess, ToolGroup } from '@/lib/oauth-server/contract';

export type ToolCallAudit = {
  connectionId: number;
  connectionRevision: number;
  userExternalId: string;
  clientId: string;
  toolName: string;
  group: ToolGroup;
  access: ToolAccess;
  /** Resolved server-side targets of the call; empty when it has none. */
  targets: AgentAuditTarget[];
  /** `toolArgumentDigest` of the presented arguments. */
  argumentDigest: string;
  /** Canonical UUID of this call. */
  requestId: string;
  protocolVersion: McpProtocolVersion;
  outcomeCode: AuditOutcomeCode;
  durationMs: number;
  /** How the call's connected host was reached; omitted without one. */
  route?: McpCallRoute;
  coarseIp?: string;
};

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** SHA-256 hex of the arguments in canonical key order; never the arguments themselves. */
export function toolArgumentDigest(args: unknown): string {
  return createHash('sha256')
    .update(canonicalJson(args ?? {}), 'utf8')
    .digest('hex');
}

/**
 * One bounded event per tool call outcome. Arguments, results and
 * credentials are never recorded; only their digest.
 */
export async function recordToolCall(audit: ToolCallAudit): Promise<void> {
  await recordConnectionEvent(prisma, {
    agentConnectionId: audit.connectionId,
    eventType: AgentConnectionEventType.MCP_CALL_COMPLETED,
    revision: audit.connectionRevision,
    toolName: audit.toolName,
    details: {
      userId: audit.userExternalId,
      clientId: audit.clientId,
      toolGroup: audit.group,
      access: audit.access,
      targets: audit.targets,
      argumentDigest: audit.argumentDigest,
      durationMs: Math.min(
        Math.max(Math.round(audit.durationMs), 0),
        AUDIT_DURATION_MAX_MS,
      ),
      requestId: audit.requestId,
      protocolVersion: audit.protocolVersion,
      ...(audit.route === undefined ? {} : { route: audit.route }),
      ...(audit.coarseIp === undefined ? {} : { coarseIp: audit.coarseIp }),
      outcomeCode: audit.outcomeCode,
    },
  });
}
