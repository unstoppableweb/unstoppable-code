import { redactSecrets } from '@canopy/protocol/secret-redaction';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { projectTranscriptTurns } from '@/lib/telemetry/transcript-projection';

const logger = loggerFor('push-reply-excerpt');

/** About two lines on a phone lock screen. */
export const REPLY_EXCERPT_MAX_CHARS = 180;
/** A slow archive read sends the push without an excerpt, inside the sweep's budget. */
export const REPLY_EXCERPT_TIMEOUT_MS = 3_000;

/**
 * Markdown read as plain text: code blocks dropped, link and emphasis markers
 * removed, whitespace collapsed. Good enough for a notification line, not a
 * renderer.
 */
export function plainTextExcerpt(
  markdown: string,
  maxChars: number = REPLY_EXCERPT_MAX_CHARS,
): string | null {
  const text = redactSecrets(markdown)
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // A heading reads as a lead-in to the text after it.
    .replace(/^\s{0,3}#{1,6}\s+(.*?[^.:!?\s])\s*$/gm, '$1:')
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, '')
    // Paired emphasis only, so snake_case and `a * b` survive.
    .replace(/(\*\*|__|~~)(\S(?:.*?\S)?)\1/g, '$2')
    .replace(/(?<![\w*])([*_])(\S(?:.*?\S)?)\1(?![\w*])/g, '$2')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length === 0) return null;
  if (text.length <= maxChars) return text;
  const clipped = text.slice(0, maxChars - 1);
  const wordEnd = clipped.lastIndexOf(' ');
  return `${(wordEnd > maxChars / 2 ? clipped.slice(0, wordEnd) : clipped).trimEnd()}…`;
}

/**
 * The start of the agent's last reply in one turn, for a push body. The turn
 * body exists only when the sender's transcript sharing allowed it, and a push
 * goes only to that turn's owner, so this adds no new reader. The excerpt does
 * travel through APNs and FCM and shows on the lock screen, as an attention
 * push's question detail already does; that is a deliberate product decision
 * (docs/push-notifications.md). Null when the turn has no body, no reply text,
 * or cannot be read: the push then falls back to the task status and never
 * fails over it, nor waits on it past REPLY_EXCERPT_TIMEOUT_MS.
 */
export async function turnReplyExcerpt(turnId: number): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      logger.warn('Push reply excerpt timed out', { turnId });
      resolve(null);
    }, REPLY_EXCERPT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([readTurnReplyExcerpt(turnId), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

async function readTurnReplyExcerpt(turnId: number): Promise<string | null> {
  try {
    const turn = await prisma.transcriptTurn.findUnique({
      where: { id: turnId },
      select: {
        externalId: true,
        encryptedBody: true,
        bodyArchiveKey: true,
        keyVersion: true,
        provider: true,
        status: true,
        ownerType: true,
        ownerUserId: true,
        ownerOrganizationTeamId: true,
        ownerOrganizationId: true,
      },
    });
    if (
      turn === null ||
      (turn.encryptedBody === null && turn.bodyArchiveKey === null)
    ) {
      return null;
    }
    const [projected] = await projectTranscriptTurns([turn], {
      chatId: 'push',
      onUnavailable: 'report',
      log: {
        logger,
        decryptFailed: 'Push reply excerpt decryption failed',
        projectFailed: 'Push reply excerpt projection failed',
      },
    });
    // Only the turn's last message counts, past trailing system rows. The
    // desktop clamps a large body from the end, so an earlier reply could be
    // a stale mid-turn line; a body that ends on a tool call quotes nothing.
    const messages = projected?.messages ?? [];
    const last = messages.findLast((message) => message.role !== 'system');
    return last?.role === 'assistant' ? plainTextExcerpt(last.text) : null;
  } catch (error) {
    logger.warn('Push reply excerpt unavailable', { turnId, error });
    return null;
  }
}
