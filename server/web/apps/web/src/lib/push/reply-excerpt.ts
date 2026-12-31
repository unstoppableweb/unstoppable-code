import { isBotSilenceText } from '@canopy/agent-transcript/lib/bot-silence';
import { redactSecrets } from '@canopy/protocol/secret-redaction';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { projectTranscriptTurns } from '@/lib/telemetry/transcript-projection';

const logger = loggerFor('push-reply-excerpt');

export const REPLY_EXCERPT_MAX_CHARS = 180;
export const REPLY_EXCERPT_TIMEOUT_MS = 3_000;

export function plainTextExcerpt(
  markdown: string,
  maxChars: number = REPLY_EXCERPT_MAX_CHARS,
): string | null {
  const text = redactSecrets(markdown)
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+(.*?[^.:!?\s])\s*$/gm, '$1:')
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, '')
    .replace(/(\*\*|__|~~)(\S(?:.*?\S)?)\1/g, '$2')
    .replace(/(?<![\w*])([*_])(\S(?:.*?\S)?)\1(?![\w*])/g, '$2')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length === 0 || isBotSilenceText(text)) return null;
  if (text.length <= maxChars) return text;
  const clipped = text.slice(0, maxChars - 1);
  const wordEnd = clipped.lastIndexOf(' ');
  return `${(wordEnd > maxChars / 2 ? clipped.slice(0, wordEnd) : clipped).trimEnd()}…`;
}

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
    const messages = projected?.messages ?? [];
    const last = messages.findLast((message) => message.role !== 'system');
    return last?.role === 'assistant' ? plainTextExcerpt(last.text) : null;
  } catch (error) {
    logger.warn('Push reply excerpt unavailable', { turnId, error });
    return null;
  }
}
