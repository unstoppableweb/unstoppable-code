import {
  normalizeChatDetail,
  type AccountAppearance,
  type ChatDetail,
} from '@canopy/protocol/chat-detail';
import { prisma } from '@/lib/prisma';

export async function getAccountAppearance(user: {
  id: number;
}): Promise<AccountAppearance> {
  const row = await prisma.user.findUnique({
    where: { id: user.id },
    select: { chatDetail: true },
  });
  return { chatDetail: normalizeChatDetail(row?.chatDetail) };
}

export async function updateAccountChatDetail(
  user: { id: number },
  chatDetail: ChatDetail,
): Promise<AccountAppearance> {
  const row = await prisma.user.update({
    where: { id: user.id },
    data: { chatDetail },
    select: { chatDetail: true },
  });
  return { chatDetail: normalizeChatDetail(row.chatDetail) };
}
