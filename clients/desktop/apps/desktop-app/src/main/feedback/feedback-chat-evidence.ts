import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { scanDeltaJournalFrames } from '../lib/chat-delta-journal/format';
import { readAntigravityVerification } from '@canopy/protocol/session-recovery';

const BLOCK_FIELD = 'antigravityVerification';
const EVENT_FIELD = 'canopy_antigravity_verification';

function mayContainVerification(bytes: Buffer): boolean {
  return (
    bytes.includes(`"${BLOCK_FIELD}"`) ||
    bytes.includes(`"${EVENT_FIELD}"`) ||
    bytes.includes('\\u00')
  );
}

function hasPartialVerificationMember(bytes: Buffer): boolean {
  if (!mayContainVerification(bytes)) return false;
  const text = bytes
    .toString('latin1')
    .replace(/\\u00([a-fA-F0-9]{2})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
  return /"(?:antigravityVerification|canopy_antigravity_verification)"\s*:/.test(
    text,
  );
}

function checkRecord(bytes: Buffer): 'clean' | 'sensitive' | 'unreadable' {
  if (!mayContainVerification(bytes)) return 'clean';
  let sensitive = false;
  try {
    JSON.parse(bytes.toString('utf8'), (key: string, value: unknown) => {
      if (
        (key === BLOCK_FIELD || key === EVENT_FIELD) &&
        readAntigravityVerification(value)?.url !== undefined
      ) {
        sensitive = true;
      }
      return value;
    });
    return sensitive ? 'sensitive' : 'clean';
  } catch {
    return 'unreadable';
  }
}

export async function chatEvidenceHasVerification(
  bytes: Buffer,
  path: string,
): Promise<boolean> {
  if (!hasPartialVerificationMember(bytes)) return false;
  if (bytes.subarray(0, 4).equals(Buffer.from('CDJ1'))) {
    try {
      const { frames, validEnd } = await scanDeltaJournalFrames(bytes);
      return (
        frames.some(({ payload }) => checkRecord(payload) !== 'clean') ||
        hasPartialVerificationMember(bytes.subarray(validEnd))
      );
    } catch {
      return true;
    }
  }

  if (!path.endsWith('.jsonl')) {
    const result = checkRecord(bytes);
    if (result !== 'unreadable') return result === 'sensitive';
    if (path.endsWith('.json')) return true;
  }
  for (let start = 0; start < bytes.length;) {
    const newline = bytes.indexOf(10, start);
    const end = newline === -1 ? bytes.length : newline;
    const row = bytes.subarray(start, end);
    const result = checkRecord(row);
    if (
      result === 'sensitive' ||
      (result === 'unreadable' && hasPartialVerificationMember(row))
    )
      return true;
    start = end + 1;
  }
  return false;
}

export async function chatEvidenceFileHasVerification(
  path: string,
): Promise<boolean> {
  if ((await stat(path)).size <= 64 * 1024 * 1024)
    return chatEvidenceHasVerification(await readFile(path), path);

  let encodedTail = '';
  let normalizedTail = '';
  let member = false;
  let challenge = false;
  for await (const chunk of createReadStream(path, { encoding: 'latin1' })) {
    const raw = encodedTail + chunk;
    encodedTail = /\\(?:u[\da-fA-F]{0,3})?$/.exec(raw)?.[0] ?? '';
    const decoded = raw
      .slice(0, raw.length - encodedTail.length)
      .replace(/\\u00([\da-fA-F]{2})/g, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      )
      .replace(/\\\//g, '/');
    const text = (normalizedTail + decoded).replace(/\s+/g, ' ');
    member ||=
      /"(?:antigravityVerification|canopy_antigravity_verification)" *:/.test(
        text,
      );
    challenge ||=
      /"url" *: *"https:\/\/accounts\.google\.com\/v3\/signin\/continue(?:\?|")/.test(
        text,
      );
    if (member && challenge) return true;
    normalizedTail = text.slice(-128);
  }
  return false;
}
