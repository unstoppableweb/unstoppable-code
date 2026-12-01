import {
  normalizeChatDetail,
  type AccountAppearance,
  type ChatDetail,
} from '@canopy/protocol/chat-detail';
import { prisma } from '@/lib/prisma';

/**
 * Account → Appearance, shared by the session route
 * (`/api/account/appearance`) and the chat page, which reads the level on the
 * server when it loads.
 */
export async function getAccountAppearance(user: {
  id: number;
}): Promise<AccountAppearance> {
  const row = await prisma.user.findUnique({
    where: { id: user.id },
    select: { chatDetail: true },
  });
  // Null (never chosen) or an unknown stored value reads as the default.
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
