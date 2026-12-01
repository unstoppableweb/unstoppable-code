import { createHmac, timingSafeEqual } from 'node:crypto';

/** Better Call signs cookie values using HMAC-SHA256 with padded base64. */
export function readSignedAuthCookie(
  value: string,
  secret: string,
): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return null;
  }
  const split = decoded.lastIndexOf('.');
  if (split < 1) return null;
  const identifier = decoded.slice(0, split);
  const expected = createHmac('sha256', secret)
    .update(identifier)
    .digest('base64');
  const signature = decoded.slice(split + 1);
  const receivedBytes = Buffer.from(signature);
  const expectedBytes = Buffer.from(expected);
  if (
    receivedBytes.length !== expectedBytes.length ||
    !timingSafeEqual(receivedBytes, expectedBytes)
  )
    return null;
  return identifier;
}

export function emittedCookie(headers: Headers, name: string): string | null {
  const values = headers
    .getSetCookie()
    .filter((value) => value.startsWith(`${name}=`));
  const last = values.at(-1);
  return last ? last.slice(name.length + 1).split(';')[0] : null;
}
