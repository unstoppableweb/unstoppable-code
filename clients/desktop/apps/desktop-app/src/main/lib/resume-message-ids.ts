import { createHash } from 'node:crypto';

const MAX_RESUME_IDS = 30;

export function deterministicResumeMessageId(claim: string): string {
  const digest = createHash('sha256').update(claim, 'utf8').digest('hex');
  const variant = (
    (Number.parseInt(digest[16] ?? '0', 16) & 0x3) |
    0x8
  ).toString(16);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export function resumeSendIds(firstId: string): string[] {
  const ids = [firstId];
  for (let n = 1; n < MAX_RESUME_IDS; n += 1)
    ids.push(
      deterministicResumeMessageId(
        JSON.stringify(['resume-again', firstId, n]),
      ),
    );
  return ids;
}
