// "Allow in cloud chats" (CAN-6176, D26): the desktop records one of its own
// MCP servers as a DESKTOP connection of the signed-in user, served by the
// desktop key that recorded it. The row holds no credential and its upstream
// is never fetched; the proxy forwards its requests to that desktop.

import { desktopServerKey } from './desktop-server-key';
import 'server-only';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { desktopUpstreamUrl } from './host-requests';

export const desktopServerSchema = z.strictObject({
  serverId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  configId: z.string().regex(/^[a-zA-Z0-9._-]{1,128}$/),
  displayName: z.string().trim().min(1).max(120),
  /** The tools the person allowed; null allows every tool the server lists. */
  enabledTools: z.array(z.string().min(1).max(256)).max(1000).nullable(),
});

export type DesktopServerInput = z.output<typeof desktopServerSchema>;

export class DesktopConnectionError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
  }
}

/**
 * Records (or updates) `input` as the user's DESKTOP connection served by
 * the desktop key `apiKeyId`, made under the brand keyed `brandKey`. Its
 * server key names that desktop, so two desktops of one user keep separate
 * rows. A connection of another kind under the same key is never taken
 * over.
 */
export async function upsertDesktopConnection(
  user: { readonly id: number },
  caller: { readonly apiKeyId: number; readonly brandKey: string },
  input: DesktopServerInput,
): Promise<{ readonly id: string; readonly serverKey: string }> {
  const [hostKey, brand] = await Promise.all([
    prisma.userApiKey.findUnique({
      where: { id: caller.apiKeyId },
      select: { id: true, externalId: true },
    }),
    prisma.brand.findUnique({
      where: { key: caller.brandKey },
      select: { id: true },
    }),
  ]);
  if (hostKey === null) throw new DesktopConnectionError('unauthorized', 401);
  const brandId = brand?.id ?? null;
  const serverKey = desktopServerKey(hostKey.externalId, input.serverId);
  const scope = { userId: user.id, serverKey, configId: input.configId };
  const existing = await prisma.mcpConnection.findUnique({
    where: { userId_serverKey_configId: scope },
    select: { kind: true, hostApiKeyId: true },
  });
  if (
    existing !== null &&
    (existing.kind !== 'DESKTOP' || existing.hostApiKeyId !== hostKey.id)
  )
    throw new DesktopConnectionError('connection_busy', 409);
  const upstreamUrl = desktopUpstreamUrl(
    hostKey.externalId,
    input.serverId,
    input.configId,
  );
  const now = new Date();
  const fields = {
    displayName: input.displayName,
    enabledTools:
      input.enabledTools === null ? Prisma.DbNull : input.enabledTools,
    status: 'CONNECTED' as const,
    enabled: true,
    lastError: null,
  };
  const row = await prisma.mcpConnection.upsert({
    where: { userId_serverKey_configId: scope },
    create: {
      ...scope,
      ...fields,
      ...(brandId === null ? {} : { brandId }),
      kind: 'DESKTOP',
      authMode: 'NONE',
      upstreamUrl,
      resourceUrl: upstreamUrl,
      hostApiKeyId: hostKey.id,
      routeId: randomBytes(16).toString('base64url'),
      connectedAt: now,
      version: 1,
    },
    update: { ...fields, version: { increment: 1 } },
    select: { externalId: true, serverKey: true },
  });
  return { id: row.externalId, serverKey: row.serverKey };
}

/**
 * The connections the list route answers: every kind but `DESKTOP`
 * (CAN-6176). Clients parse the list against `CURATED | CUSTOM` and refuse
 * the whole list on any other kind, so a desktop's own server stays out of
 * it; the capability catalog lists it, and the connection delete still
 * removes it by id.
 */
export function connectionsForClients<
  Connection extends { readonly kind: string },
>(connections: readonly Connection[]): Connection[] {
  return connections.filter((connection) => connection.kind !== 'DESKTOP');
}
