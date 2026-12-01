// ---------------------------------------------------------------------------
// Generic transactional email service (CAN-1546 / G7).
//
// This is a billing-agnostic, server-only email enqueue surface. It is the
// single seam every domain sends transactional email through. The body is
// intentionally **logger-only** (no transport, no provider SDK, no network) —
// the real sender lands later behind this exact signature, so wiring done now
// (see each domain's typed wrapper, e.g. `billing/billing-email.ts`) needs no
// call-site change when the transport arrives.
//
// Genericity is by design: the service is generic over `TData` and keyed by a
// bare `string` template with zero domain knowledge. Each domain owns its own
// typed template map + a thin typed wrapper around `enqueueEmail`.
//
// SERVER-ONLY. Must NOT import `lib/billing/` (or any other domain module).
// ---------------------------------------------------------------------------

import { loggerFor } from '@/lib/logger';

const log = loggerFor('email');

/** A single email recipient. `name` is optional display name. */
export interface EmailRecipient {
  email: string;
  name?: string;
}

/**
 * A transactional email to enqueue. Supports **multiple** recipients (required
 * by e.g. the org payment-method-removed case, which notifies all co-admins).
 *
 * - `template` is a bare string key; each domain narrows it via its own map.
 * - `data` is the fully-typed payload for that template.
 * - `metadata` is optional flat string tagging for the future transport.
 */
export interface EmailMessage<TData = unknown> {
  template: string;
  to: EmailRecipient[];
  data: TData;
  metadata?: Record<string, string>;
}

/**
 * Enqueue a transactional email. **No-op transport today** — logs
 * `email.enqueued` and returns. This exact signature is what the real sender
 * replaces later; callers should not depend on any side effect beyond the log.
 */
export function enqueueEmail<TData>(message: EmailMessage<TData>): void {
  log.info('email.enqueued', {
    template: message.template,
    recipientCount: message.to.length,
    ...(message.metadata ? { metadata: message.metadata } : {}),
  });
}
