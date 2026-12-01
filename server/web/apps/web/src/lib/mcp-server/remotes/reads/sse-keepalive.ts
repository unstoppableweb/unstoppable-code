/**
 * Comment-frame heartbeat cadence shared by the portal SSE streams (browser
 * events + desktop commands). Both streams poll internally for up to 25s per
 * frame, and an intermediary (CDN/LB) that idle-kills or finalizes a quiet
 * response tears the stream down after every batch — the client then
 * reconnects per batch (~40 connects/min under load, CAN-2358) or, on the
 * desktop, trips the 3-strike fallback into sticky long-polling (CAN-2359).
 * Periodic keepalive bytes keep the connection visibly alive end to end;
 * comment frames are invisible to SSE consumers.
 *
 * Kept in its own dependency-free module so the command stream does not pull
 * the browser event service (and its Prisma import) into its module graph.
 *
 * Note: `lib/realtime/sse-core.ts` has its own keepalive at 25s for the cloud
 * chat streams. 10s here is deliberately tighter — the portal streams are the
 * ones with a measured intermediary kill (CAN-2358), and 10s also pairs with
 * the client's SSE_MIN_HEALTHY_STREAM_LIFETIME_MS so a keepalive-protected
 * stream always outlives the churn threshold. If the cloud streams show the
 * same churn, unify there too.
 */
export const SSE_KEEPALIVE_INTERVAL_MS = 10_000;
