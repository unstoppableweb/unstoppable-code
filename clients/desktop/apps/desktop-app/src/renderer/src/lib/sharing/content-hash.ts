/**
 * The hex SHA-256 of text as UTF-8, the way the cloud hashes a shared
 * resource's raw bytes (a skill's SKILL.md), so the share panel can tell
 * whether the local copy differs from what was published (CAN-8228).
 */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}
