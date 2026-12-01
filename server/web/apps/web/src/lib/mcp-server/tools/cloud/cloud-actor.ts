import type { CloudChatActor } from '@/lib/cloud/cloud-chat-actor';
import { getCanopyApiUserById } from '@/lib/plans/plan-web-session';
import { prisma } from '@/lib/prisma';
import {
  ProductActivitySurface,
  ProductActivitySurfaceSource,
} from '../../../../../generated/client';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';

export async function resolveCloudApiActor(
  context: ServerAuthorizedToolContext,
): Promise<
  { ok: true; actor: CloudChatActor } | { ok: false; error: ToolError }
> {
  const db = context.db ?? prisma;
  const connection = await db.agentConnection.findFirst({
    where: {
      externalId: context.connection.externalId,
      userId: context.user.id,
      status: 'ACTIVE',
    },
    select: { brand: true },
  });
  if (connection === null) {
    return {
      ok: false,
      error: toolError('unavailable', 'The connection is no longer active.'),
    };
  }
  const brand = await db.brand.findUnique({
    where: { key: connection.brand },
    select: { key: true },
  });
  if (brand === null) {
    return {
      ok: false,
      error: toolError('unavailable', 'The application is unavailable.'),
    };
  }
  const user = await getCanopyApiUserById(context.user.id);
  if (user === null || user.externalId !== context.user.externalId) {
    return {
      ok: false,
      error: toolError('not_found', 'The owner could not be found.'),
    };
  }
  return {
    ok: true,
    actor: {
      kind: 'api',
      user,
      catalogBrand: brand.key,
      client: {
        surface: ProductActivitySurface.OTHER,
        surfaceSource: ProductActivitySurfaceSource.INFERRED,
        clientVersion: null,
      },
    },
  };
}
