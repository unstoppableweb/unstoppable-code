import { getCurrentFeedbackPrincipal } from '@/lib/feedback/feedback-principal';
import { validateFeedbackReportBody } from '@/lib/feedback/feedback-contracts';
import { createFeedbackReport } from '@/lib/feedback/feedback-service';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

const MAX_REPORT_REQUEST_BYTES = 256 * 1024;

async function readReportJson(request: Request): Promise<unknown> {
  if (Number(request.headers.get('content-length')) > MAX_REPORT_REQUEST_BYTES)
    throw new Error('Report too large');
  if (!request.body) throw new Error('Report body missing');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_REPORT_REQUEST_BYTES) {
        await reader.cancel();
        throw new Error('Report too large');
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

/**
 * Files a first-class feedback report as a Linear issue. Accepts any
 * authenticated Canopy Cloud user, including guests (no UD link required).
 */
export const POST = v1Route(
  'feedback/reports',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentFeedbackPrincipal(request);
    if (!auth.ok) {
      return Response.json({ error: auth.error }, { status: auth.status });
    }

    let body: unknown;
    try {
      body = await readReportJson(request);
    } catch {
      return Response.json(
        { error: 'Invalid or oversized feedback body.' },
        { status: 400 },
      );
    }

    const validation = validateFeedbackReportBody(body);
    if (!validation.ok) {
      return Response.json({ error: validation.error }, { status: 400 });
    }

    const result = await createFeedbackReport({
      reporter: {
        externalId: auth.user.externalId,
        email: auth.user.email,
      },
      request: validation.value,
    });
    if (!result.ok) {
      return Response.json(
        {
          error: result.error,
          ...(result.code ? { code: result.code } : {}),
          ...(result.submissionId ? { submissionId: result.submissionId } : {}),
        },
        { status: result.status },
      );
    }

    return Response.json(result.value);
  },
);
