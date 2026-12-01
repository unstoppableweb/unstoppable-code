import { z } from 'zod';
import type { RemoteInventoryResult } from '@canopy/protocol/portable-tasks';
import type { ResolvedRemote } from '../remotes/types';
import type { ListedHost } from '../hosts';
import type { ServerAuthorizedToolContext } from '../types';
import { safeDisplayName } from '../display-name';
import { hostIdSchema, hostOsSchema, hostStatusSchema } from './index';

export const hostSummarySchema = z.strictObject({
  host: hostIdSchema,
  os: hostOsSchema,
  status: hostStatusSchema,
  name: z.string().optional(),
});
export type HostSummary = z.infer<typeof hostSummarySchema>;

export const hostListResultSchema = z.strictObject({
  hosts: z.array(hostSummarySchema),
  nextCursor: z.uuid().nullable(),
});
export type HostListResult = z.infer<typeof hostListResultSchema>;

export const hostCapabilitySchema = z.strictObject({
  tool: z.string(),
  supported: z.boolean(),
  reason: z.enum(['host_unsupported', 'needs_update']).optional(),
});
export type HostCapability = z.infer<typeof hostCapabilitySchema>;

export const hostGetResultSchema = hostSummarySchema.extend({
  lastSeenAt: z.iso.datetime().nullable(),
  capabilities: z.array(hostCapabilitySchema),
  limits: z
    .strictObject({
      tasksPerHour: z.number().int(),
      aiCreditCeiling: z.string().nullable(),
    })
    .optional(),
});
export type HostGetResult = z.infer<typeof hostGetResultSchema>;

export const hostInventoryResultSchema = z.strictObject({
  host: hostIdSchema,
  items: z
    .array(
      z.strictObject({
        host: hostIdSchema,
        itemId: z.uuid(),
        kind: z.enum(['plugin', 'skill', 'collection', 'mcp_server']),
        name: z.string().min(1).max(255),
        version: z.string().max(128).nullable(),
      }),
    )
    .max(100),
  nextCursor: z.uuid().nullable(),
  source: z.enum(['cached', 'live']),
  observationKind: z.enum([
    'authority',
    'server_held',
    'host_rebuilt',
    'host_rpc',
    'host_cache',
    'relay_registry',
  ]),
  observedAt: z.iso.datetime().nullable(),
  repliedAt: z.iso.datetime().nullable(),
});
export type HostInventoryResult = z.infer<typeof hostInventoryResultSchema>;

export function hostStatus(
  connection: ResolvedRemote['connection'],
): HostSummary['status'] {
  switch (connection) {
    case 'active':
      return 'online';
    case 'reconnecting':
      return 'reconnecting';
    case 'inactive':
      return 'offline';
  }
}

export function projectHostSummary(
  context: ServerAuthorizedToolContext,
  host: ListedHost,
): HostSummary {
  if (host.kind === 'managed')
    return { host: host.host, os: 'linux', status: 'online' };
  return {
    host: host.host,
    os: host.remote.os,
    status: hostStatus(host.remote.connection),
    ...(context.policy.hosts.exposeNames
      ? { name: safeDisplayName(host.remote.name) }
      : {}),
  };
}

export function projectHostInventory(
  result: RemoteInventoryResult,
  host: string,
): HostInventoryResult {
  const observationKind =
    result.observationKind === 'desktop_rebuilt'
      ? 'host_rebuilt'
      : result.observationKind === 'desktop_rpc'
        ? 'host_rpc'
        : result.observationKind === 'desktop_cache'
          ? 'host_cache'
          : result.observationKind;
  return hostInventoryResultSchema.parse({
    ...result,
    host,
    observationKind,
    items: result.items.map((item) => ({ ...item, host })),
  });
}
