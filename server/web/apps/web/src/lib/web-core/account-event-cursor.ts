/**
 * The cursor epoch of the web core's account-wide events (CAN-6113): its
 * sequence is a realtime row id, so the browser resumes from the realtime
 * cursor its projection was listed at. Browser-safe.
 */
export const ACCOUNT_EVENTS_CURSOR_EPOCH = 'web-core-realtime-1';
