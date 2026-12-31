import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { canopyApiRefusal } from '@/lib/canopy-api-refusal';
import { v1Route } from '@/lib/observability/api-route';
import { prisma } from '@/lib/prisma';
import {
  SESSION_EXPORT_METADATA_SELECT,
  toSessionExportApiItem,
} from '@/lib/session-exports/session-export-api';
import { isUuid } from '@/lib/uuid';

function jsonError(status: number, error: string) {
  return Response.json({ error }, { status });
}

async function getSessionExport(
  request: Request,
  { params }: { params: Promise<{ sessionExportId: string }> },
) {
  const authResult = await getCurrentCanopyApiUser(request);

  if (!authResult.ok) {
    return canopyApiRefusal(authResult);
  }

  const { sessionExportId } = await params;

  if (!isUuid(sessionExportId)) {
    return jsonError(404, 'Session export not found');
  }

  const sessionExport = await prisma.sessionExport.findFirst({
    where: {
      externalId: sessionExportId,
      ownerUserId: authResult.user.id,
    },
    select: SESSION_EXPORT_METADATA_SELECT,
  });

  if (!sessionExport) {
    return jsonError(404, 'Session export not found');
  }

  return Response.json(toSessionExportApiItem(sessionExport));
}

async function deleteSessionExport(
  request: Request,
  { params }: { params: Promise<{ sessionExportId: string }> },
) {
  const authResult = await getCurrentCanopyApiUser(request);

  if (!authResult.ok) {
    return canopyApiRefusal(authResult);
  }

  const { sessionExportId } = await params;

  if (!isUuid(sessionExportId)) {
    return jsonError(404, 'Session export not found');
  }

  const result = await prisma.sessionExport.deleteMany({
    where: {
      externalId: sessionExportId,
      ownerUserId: authResult.user.id,
    },
  });

  if (result.count === 0) {
    return jsonError(404, 'Session export not found');
  }

  return new Response(null, { status: 204 });
}

export const GET = v1Route(
  'canopy/session-exports/[sessionExportId]',
  getSessionExport,
);
export const DELETE = v1Route(
  'canopy/session-exports/[sessionExportId]',
  deleteSessionExport,
);
