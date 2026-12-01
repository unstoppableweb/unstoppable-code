import { isCanonicalUuid } from '@/lib/uuid';

/**
 * Invoice cursors are stateless: preserve the service's exact millisecond
 * window start in a UUID-shaped opaque value. The fixed namespace and UUID
 * version/variant consume 68 bits; the remaining 60 bits store
 * `BigInt(Unix milliseconds) + 2^59`, which covers every valid JavaScript Date
 * without persistence and can be reversed exactly. Invoice display IDs remain
 * date-based; this cursor is not the display ID and is owner-filtered by the
 * invoice service when the page is read.
 */
const INVOICE_CURSOR_NAMESPACE = '63616e6f-7079-5001';
const INVOICE_CURSOR_PREFIX = `${INVOICE_CURSOR_NAMESPACE}-8`;
const TIMESTAMP_BIAS = BigInt(1) << BigInt(59);
const MAX_CURSOR_PAYLOAD = (BigInt(1) << BigInt(60)) - BigInt(1);
const PAYLOAD_PATTERN = /^[0-9a-f]{15}$/;

/** Encode an exact canonical ISO instant from the invoice service. */
export function encodeInvoiceCursor(serviceCursor: string): string | null {
  const milliseconds = Date.parse(serviceCursor);
  if (!Number.isSafeInteger(milliseconds)) return null;

  const date = new Date(milliseconds);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== serviceCursor) {
    return null;
  }

  const payload = BigInt(milliseconds) + TIMESTAMP_BIAS;
  if (payload < BigInt(0) || payload > MAX_CURSOR_PAYLOAD) return null;

  const payloadHex = payload.toString(16).padStart(15, '0');
  if (payloadHex.length !== 15) return null;
  const cursor = `${INVOICE_CURSOR_PREFIX}${payloadHex.slice(0, 3)}-${payloadHex.slice(3)}`;
  return isCanonicalUuid(cursor) ? cursor : null;
}

/** Decode a canonical cursor, or return null for an invalid/foreign value. */
export function decodeInvoiceCursor(cursor: string): string | null {
  if (!isCanonicalUuid(cursor)) return null;

  const segments = cursor.split('-');
  if (
    segments.length !== 5 ||
    segments.slice(0, 3).join('-') !== INVOICE_CURSOR_NAMESPACE
  ) {
    return null;
  }

  const versionAndPayload = segments[3];
  const lastGroup = segments[4];
  if (
    versionAndPayload === undefined ||
    lastGroup === undefined ||
    versionAndPayload[0] !== '8'
  ) {
    return null;
  }

  const payloadHex = `${versionAndPayload.slice(1)}${lastGroup}`;
  if (!PAYLOAD_PATTERN.test(payloadHex)) return null;

  const payload = BigInt(`0x${payloadHex}`);
  if (payload > MAX_CURSOR_PAYLOAD) return null;
  const milliseconds = Number(payload - TIMESTAMP_BIAS);
  if (!Number.isSafeInteger(milliseconds)) return null;

  const date = new Date(milliseconds);
  if (Number.isNaN(date.getTime()) || date.getTime() !== milliseconds) {
    return null;
  }

  const serviceCursor = date.toISOString();
  return encodeInvoiceCursor(serviceCursor) === cursor ? serviceCursor : null;
}
