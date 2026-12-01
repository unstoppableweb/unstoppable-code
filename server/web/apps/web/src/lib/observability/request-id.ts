// ---------------------------------------------------------------------------
// Request correlation id (generic; reused across API surfaces).
//
// Prefer GCP's inbound trace id so a Canopy request correlates with the same
// request in Cloud Logging / Trace: the `X-Cloud-Trace-Context` header has the
// shape `TRACE_ID/SPAN_ID;o=1` — we keep only the leading `TRACE_ID`. When the
// header is absent (local dev, non-GCP callers) fall back to a random uuid.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';

const CLOUD_TRACE_HEADER = 'x-cloud-trace-context';

// The reused trace id is stamped on every log line for this request, so it must
// be bounded and free of control characters — the inbound header is untrusted
// (any caller can set it). GCP trace ids are 32 hex chars; we allow a slightly
// wider `[A-Za-z0-9-]` shape with a hard length cap and fall back to a random
// uuid on anything else, so a hostile header cannot inject log content or
// unbounded length.
const SAFE_TRACE_ID = /^[A-Za-z0-9-]{1,128}$/;

/**
 * Derive a correlation id for `request`. Reuses the GCP
 * `X-Cloud-Trace-Context` trace id (`TRACE_ID/SPAN_ID;o=1` → `TRACE_ID`) when
 * present and it matches the safe pattern, otherwise mints a
 * `crypto.randomUUID()`.
 */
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
