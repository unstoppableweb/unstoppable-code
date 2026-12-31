import { MAX_TELEMETRY_INGEST_REQUEST_BYTES } from '@canopy/protocol/telemetry';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { canopyApiRefusal } from '@/lib/canopy-api-refusal';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import {
  ingestTelemetry,
  serializeTelemetryError,
} from '@/lib/telemetry/telemetry-service';
import {
  RequestBodyTooLargeError,
  readBoundedRequestText,
} from '@/lib/read-bounded-request-text';

interface TelemetryIngestRouteContext {
  params: Promise<{ brandNamespace: string }>;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export const POST = v1Route(
  '[brandNamespace]/telemetry/ingest',
  async (
    request: Request,
    { params }: TelemetryIngestRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return canopyApiRefusal(authResult);
    }

    try {
      const bodyText = await readBoundedRequestText(
        request,
        MAX_TELEMETRY_INGEST_REQUEST_BYTES,
      );
      return Response.json(await ingestTelemetry(authResult.user, bodyText), {
        status: 200,
      });
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return jsonError(413, 'Telemetry ingest payload is too large');
      }
      const response = serializeTelemetryError(error);
      if (response) return response;
      throw error;
    }
  },
);
