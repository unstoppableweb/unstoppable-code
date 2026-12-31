import { randomUUID } from 'node:crypto';

const CLOUD_TRACE_HEADER = 'x-cloud-trace-context';

const SAFE_TRACE_ID = /^[A-Za-z0-9-]{1,128}$/;

export function newRequestId(request: Request): string {
  const header = request.headers.get(CLOUD_TRACE_HEADER);
  if (header) {
    const traceId = header.split('/')[0]?.trim();
    if (traceId && SAFE_TRACE_ID.test(traceId)) {
      return traceId;
    }
  }
  return randomUUID();
}
